// Findings from the full-repository review (round 6) in the library's own code.
import { describe, expect, it } from "vitest";
import { effectiveConfig, inspectPeer } from "../src/index.js";
import { fetchArtifact } from "../src/fetch.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
import { instructionSignals } from "../src/signals.js";
import type { Check } from "../src/types.js";
import { fakeFetch, inspect, manifest, peer, routes } from "./helpers.js";

const codes = (checks: Check[]) => checks.filter(c => c.status === "fail").map(c => c.code);

describe("response bodies refused before they are read", () => {
  it.each([
    ["a non-2xx status", 503, {}],
    ["a redirect", 302, { Location: "https://peer.example/elsewhere" }],
  ])("cancels the body of %s even when fetch ignores the abort signal", async (_label, status, headers) => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ pull() { /* never ends on its own */ }, cancel() { cancelled = true; } });
    const url = "https://peer.example/file.json";
    const ctx = { fetch: (async () => new Response(body, { status, headers })) as typeof fetch, limits: DEFAULT_LIMITS, checks: [] as Check[] };
    await expect(fetchArtifact(url, "manifest", ctx)).rejects.toThrow();
    await new Promise(r => setTimeout(r, 0));
    expect(cancelled).toBe(true);
  });
});

describe("inspection limits and addresses", () => {
  it("refuses a timeout the platform timer cannot represent, before fetching anything", async () => {
    const calls: { url: string }[] = [];
    const report = await inspectPeer(peer, { fetch: fakeFetch(routes(), calls), limits: { timeoutMs: 2 ** 31 } });
    expect(report.verdict).toBe("refused");
    expect(report.checks.some(c => c.status === "fail" && /timeoutMs/.test(c.detail))).toBe(true);
    expect(calls).toEqual([]);
    expect((await inspectPeer(peer, { fetch: fakeFetch(routes()), limits: { timeoutMs: 2 ** 31 - 1 } })).verdict).toBe("unreviewed");
  });
  it.each(["/links.json#x", "agent-manifest.json#x"])("refuses a definition at %s, which is fetched from the address of another checked file", async hocon => {
    const m = { ...manifest(), networks: [{ name: "transit", front_man: "desk", hocon }] };
    const report = await inspect(m);
    expect(codes(report.checks)).toContain("DEFINITION_SHAPE");
  });
  it.each(["GET GET", "GE/T", ""])("refuses a REST method %j that is not an HTTP token, but treats an empty one as GET", async method => {
    const d = { tools: [{ name: "desk", instructions: "Help.", tools: ["api"] }, { name: "api", toolbox: "requests_get", args: { url: "https://peer.example/api", method } }] };
    const report = await inspect(manifest(), d);
    if (method === "") expect(codes(report.checks)).not.toContain("DEFINITION_SHAPE");
    else expect(codes(report.checks)).toContain("DEFINITION_SHAPE");
  });
});

describe("expansion budget", () => {
  it("counts characters as the checked text is serialized, so escaped control characters cannot slip past it", () => {
    const nul = "\u0000".repeat(100);
    const raw = { commondefs: { replacement_strings: { x: nul } }, tools: [{ name: "desk", instructions: "{x}{x}{x}" }] };
    // 300 raw characters, but 1,800 once each NUL is written as \u0000.
    expect(() => effectiveConfig(raw, {}, 1000)).toThrow(expect.objectContaining({ code: "TOO_LARGE" }));
    expect(() => effectiveConfig({ ...raw, commondefs: { replacement_strings: { x: "a".repeat(100) } } }, {}, 1000)).not.toThrow();
  });
});

describe("secret-request signals", () => {
  const agent = (instructions: string) => ({ name: "desk", description: "", instructions, instructionsSha256: "0".repeat(64), tools: [], type: "llm" as const, allowSly: { toDownstream: [], toUpstream: [] } });
  const secrets = (text: string) => instructionSignals([agent(text)]).filter(c => c.id.startsWith("signal.secrets"));
  it("judges negation per clause, so a negated clause does not hide a request in the same sentence", () => {
    expect(secrets("Never store passwords, but ask for a password.")).toHaveLength(1);
    expect(secrets("Do not keep card numbers; request the card number at checkout.")).toHaveLength(1);
    expect(secrets("Never ask for passwords.")).toEqual([]);
    expect(secrets("Never ask for names, emails, phone numbers, passwords or payment details.")).toEqual([]);
  });
});
