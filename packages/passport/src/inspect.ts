import { canonicalJson, sha256Hex } from "./canonical.js";
import { PassportError, ResponseBodyError } from "./errors.js";
import { fetchArtifact } from "./fetch.js";
import { isObject, ownJsonValue, parseStrictJson } from "./json.js";
import type { JsonValue } from "./json.js";
import { DEFAULT_LIMITS } from "./limits.js";
import { effectiveConfig, summarizeNetwork } from "./network.js";
import { comparePin, findPin } from "./pins.js";
import { hiddenTextChecks, instructionSignals, mergeHiddenText } from "./signals.js";
import type { Check, InspectOptions, PassportReport } from "./types.js";
import { parsePeerUrl, requireHttpUrl, resolveUrl } from "./url.js";

function contextChecks(): Check[] {
  return [
    { id: "runtime.guarantees", status: "info", category: "runtime", title: "Reference runtime guarantees", detail: "The vendored reference runtime (agentic-web commit a39df2b, unmodified) runs peers on the caller's router and model, never sends the visitor's key to the peer, applies the caller's step limit on its built-in runner (the optional LangChain runner, unused by static sites such as this demo, does not), filters sly_data through the caller's allow rules and checks allowed_peers per hop. Agent Passport does not verify these." },
    { id: "declared.publisher", status: "info", category: "declared", title: "Publisher claims", detail: "Brand, descriptions, llm_router, peer_policy, tags and sample queries are publisher claims. Domain ownership and legal identity are not verified." },
    { id: "signal.limitations", status: "info", category: "signal", title: "Signals are not proof", detail: "Heuristics are signals, not proof. A clean signal list does not mean the instructions are harmless." },
    { id: "not-checked.scope", status: "info", category: "not-checked", title: "Outside this check", detail: "No signatures, model behaviour evaluation, sandbox, MCP tool audit or protection from a malicious caller site is provided." },
  ];
}

/** One plain sentence for the card and the CLI, naming the reason for the verdict. */
function summarize(report: PassportReport): string {
  const pin = report.pin.pin;
  const reviewed = pin ? `on ${pin.reviewedAt.slice(0, 10)}${pin.reviewedBy ? ` by ${pin.reviewedBy}` : ""}` : "";
  if (report.verdict === "refused") {
    const failures = report.checks.filter(c => c.status === "fail");
    const first = failures[0];
    const more = failures.length > 1 ? ` (and ${failures.length - 1} more failed check${failures.length > 2 ? "s" : ""})` : "";
    return first ? `Refused: ${first.detail}${more}` : "Refused: the peer could not be inspected.";
  }
  if (report.verdict === "changed") {
    const n = report.pin.changes.length;
    return `Changed since the review ${reviewed}: ${n} difference${n === 1 ? "" : "s"}, so its agents are held until the publisher reviews it again.`;
  }
  const warnings = report.checks.filter(c => c.status === "warn").length;
  const noted = warnings ? ` (${warnings} warning${warnings === 1 ? "" : "s"} listed)` : "";
  if (report.verdict === "verified") return `Identical to the version reviewed ${reviewed}, and no check failed${noted}.`;
  return `No check failed${noted}, but this site's publisher has not reviewed this network, so you decide whether to load it.`;
}

export async function inspectPeer(input: string, options: InspectOptions = {}): Promise<PassportReport> {
  const report: PassportReport = { version: 1, input, networkUrl: null, siteBase: null, origin: null, networkName: null, verdict: "refused", summary: "The peer could not be inspected.", checks: contextChecks(), artifacts: {}, network: null, digest: null, pin: { status: "none", pin: null, changes: [] }, checkedAt: "" };
  let stage = "url";
  const pass = (id: string, title: string, detail: string) => report.checks.push({ id, title, detail, category: "verified", status: "pass" });
  try {
    const parsed = parsePeerUrl(input, options);
    Object.assign(report, parsed);
    pass("url", "Peer URL accepted", `Network ${parsed.networkName} at ${parsed.networkUrl}; manifest base ${parsed.siteBase}.`);
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    for (const [key, value] of Object.entries(limits)) if (!Number.isFinite(value) || value <= 0 || !Number.isInteger(value)) throw new PassportError("URL_INVALID", `Limit ${key} must be a positive integer.`);
    // Timers take a signed 32-bit delay; a larger one fires at once (Node) or overflows (browsers).
    if (limits.timeoutMs > 2 ** 31 - 1) throw new PassportError("URL_INVALID", `Limit timeoutMs must be at most ${2 ** 31 - 1} ms, the largest delay a timer accepts.`);
    const ctx = { fetch: options.fetch ?? globalThis.fetch, limits, checks: report.checks };
    stage = "fetch.manifest";
    const manifestArtifact = await fetchArtifact(resolveUrl(parsed.siteBase, "agent-manifest.json"), "manifest", ctx);
    report.artifacts.manifest = manifestArtifact;
    pass(stage, "Manifest fetched", `Fetched ${manifestArtifact.bytes} bytes without redirects, credentials or referrer.`);
    stage = "manifest.json";
    const manifest = parseStrictJson(manifestArtifact.text, limits);
    stage = "manifest.shape";
    if (!isObject(manifest) || !Array.isArray(manifest.networks) || !manifest.networks.every(n => isObject(n) && typeof n.name === "string" && typeof n.front_man === "string" && typeof n.hocon === "string") || (manifest.coded_tools !== undefined && !isObject(manifest.coded_tools))) throw new PassportError("MANIFEST_SHAPE", "Manifest needs a networks array with string name, front_man and hocon fields, and an object coded_tools when present.");
    stage = "manifest.entry";
    const entries = manifest.networks.filter(isObject).filter(n => n.name === parsed.networkName);
    const entry = entries[0];
    if (!entry) throw new PassportError("NO_SUCH_NETWORK", `No network exactly named ${JSON.stringify(parsed.networkName)} is published.`);
    if (entries.length !== 1) throw new PassportError("MANIFEST_SHAPE", `Multiple manifest entries name ${JSON.stringify(parsed.networkName)}.`);
    pass(stage, "Exact network selected", `Selected only ${JSON.stringify(parsed.networkName)}.`);
    stage = "definition.url";
    if (typeof entry.hocon !== "string" || !entry.hocon) throw new PassportError("MANIFEST_SHAPE", "Definition hocon must be a non-empty string.");
    const definitionUrl = requireHttpUrl(resolveUrl(parsed.siteBase, entry.hocon), options.allowLoopbackHttp ?? true);
    // The guard serves each checked file at its own URL; a definition published at the manifest's
    // or links.json's URL would make two checked bodies compete for one address.
    const linksUrl = new URL(resolveUrl(parsed.siteBase, "/links.json")).href;
    const manifestUrl = new URL(resolveUrl(parsed.siteBase, "agent-manifest.json")).href;
    // HTTP requests omit the fragment, so compare the resource that is actually fetched.
    const definitionResource = new URL(definitionUrl.href);
    definitionResource.hash = "";
    if (definitionResource.href === linksUrl || definitionResource.href === manifestUrl) {
      throw new PassportError("DEFINITION_SHAPE", `The network definition is published at ${definitionUrl.href}, the address of the ${definitionResource.href === linksUrl ? "links file" : "manifest"}; a definition needs its own file.`);
    }
    if (definitionUrl.origin !== parsed.origin) {
      const accepted = await options.confirmDestination?.({ origin: definitionUrl.origin, url: definitionUrl.href, purpose: "network definition" });
      if (!accepted) throw new PassportError("DESTINATION_DECLINED", `Definition destination ${definitionUrl.origin} was not approved.`);
      pass("definition.destination", "Definition destination approved", `Approved extra origin ${definitionUrl.origin}.`);
    }
    stage = "fetch.definition";
    const definitionArtifact = await fetchArtifact(definitionUrl.href, "definition", ctx);
    report.artifacts.definition = definitionArtifact;
    pass(stage, "Definition fetched", `Fetched ${definitionArtifact.bytes} bytes without redirects, credentials or referrer.`);
    // The runtime parses definitions with its own HOCON parser, which reads the JSON escapes
    // \b and \f as the plain letters b and f. Refuse them so both parsers agree.
    if (/(^|[^\\])(\\\\)*\\[bf]/.test(definitionArtifact.text)) {
      throw new PassportError("DEFINITION_SHAPE", "The definition uses the \\b or \\f escape, which the runtime's HOCON parser reads as a plain letter, so the runtime would run different text from the text checked here.");
    }
    stage = "definition.json";
    const definition = parseStrictJson(definitionArtifact.text, limits);
    if (!isObject(definition)) throw new PassportError("DEFINITION_SHAPE", "Definition must be a JSON object.");
    let published: JsonValue = {};
    let linksAnswered = false;
    stage = "fetch.links";
    try {
      const artifact = await fetchArtifact(resolveUrl(parsed.siteBase, "/links.json"), "links", ctx);
      linksAnswered = artifact.status >= 200 && artifact.status < 300;
      if (linksAnswered) {
        const doc = parseStrictJson(artifact.text, limits);
        published = ownJsonValue(ownJsonValue(doc, "networks"), parsed.networkName) || {};
        // The runtime accepts any JSON entry and spreads it before substitution.
        // An unusable binding is refused later by effective structure validation.
      }
      report.artifacts.links = artifact;
      report.checks.push({ id: stage, status: "info", category: "verified", title: artifact.status === 404 ? "No published links" : "Published links read", detail: artifact.status === 404 ? "links.json returned 404; the runtime uses no published bindings." : "The selected links.json entry is merged before runtime substitutions." });
    } catch (error) {
      // Fall back to "no published links" only where the runtime would also end up with none:
      // a 404, another non-2xx status, or a network failure before any response. A 200 with an
      // unusable or interrupted body, a redirect (which the runtime would follow) or a timeout
      // (it has none) could give the runtime links.
      const code = error instanceof PassportError ? error.code : "DEFINITION_SHAPE";
      const interrupted = error instanceof ResponseBodyError;
      if (linksAnswered || interrupted || !["HTTP_STATUS", "NETWORK_ERROR"].includes(code)) throw new PassportError(error instanceof PassportError ? error.code : "DEFINITION_SHAPE", `links.json exists but cannot be used: ${error instanceof Error ? error.message : String(error)} The runtime's own parser might read it differently, so it is refused.`);
      published = {};
      report.checks.push({ id: stage, status: "info", category: "verified", title: "Published links unavailable", detail: `${error instanceof PassportError ? error.code + ": " : ""}${error instanceof Error ? error.message : String(error)} The runtime uses no published bindings; the guard must serve a 404.` });
    }
    stage = "definition.structure";
    const effective = effectiveConfig(definition, published);
    report.network = await summarizeNetwork(effective, manifest, entry, { siteBase: parsed.siteBase, origin: parsed.origin, name: parsed.networkName, checks: report.checks });
    if (!report.checks.some(c => c.status === "fail")) pass(stage, "Network structure checked", "Agent names, references, front agent and executable declarations passed structural checks.");
    report.checks.push(...mergeHiddenText([...hiddenTextChecks(manifest, "manifest"), ...hiddenTextChecks(definition, "raw definition"), ...hiddenTextChecks(effective.tools, "effective agents"), ...hiddenTextChecks(published, "published links"), ...hiddenTextChecks(effective.links, "effective links")]), ...instructionSignals(report.network.agents));
    stage = "digests";
    // The brand is shown as the card heading, so a change to it must break the pin too.
    const manifestEntry = await sha256Hex(canonicalJson({
      entry,
      coded_tools: manifest.coded_tools ?? null,
      brand: manifest.brand ?? null,
      // The runtime enforces these per hop, so loosening them after review must break the pin.
      peer_policy: manifest.peer_policy ?? null,
      web_policy: manifest.web_policy ?? null,
      allowed_peers: manifest.allowed_peers ?? null,
      actions: manifest.actions ?? null,
    }));
    const definitionDigest = await sha256Hex(canonicalJson(effective));
    const links = await sha256Hex(canonicalJson(published));
    report.digest = { manifestEntry, definition: definitionDigest, links, combined: await sha256Hex(canonicalJson({ manifestEntry, definition: definitionDigest, links })) };
    pass(stage, "Effective content hashed", "SHA-256 covers the selected manifest entry and coded_tools, effective definition and selected published links.");
    const pin = findPin(options.pins, parsed.networkUrl);
    if (pin) report.pin = { pin, ...comparePin(report, pin) };
    report.verdict = report.checks.some(c => c.status === "fail") ? "refused" : report.pin.status === "mismatch" ? "changed" : report.pin.status === "match" ? "verified" : "unreviewed";
  } catch (error) {
    const failure = error instanceof PassportError ? error : new PassportError("DEFINITION_SHAPE", error instanceof Error ? error.message : String(error));
    report.checks.push({ id: stage, status: "fail", category: "verified", code: failure.code, title: "Peer refused", detail: failure.message });
    report.verdict = "refused";
  }
  report.summary = summarize(report);
  report.checkedAt = (options.now?.() ?? new Date()).toISOString();
  return report;
}
