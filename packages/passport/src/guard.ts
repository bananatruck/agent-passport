// Runtime guard: attaches Agent Passport to the reference nsdeploy browser runtime's
// Engine without editing the runtime. See docs/SPEC.md sections 4.2 and 5.
//
// Order of events for one partner call:
// 1. The runtime asks the visitor for consent to contact the partner's origin (its own UI).
// 2. The runtime calls engine.resolveRemote(ref, ...). The guard replaces that method:
//    it runs the runtime's own policy, cycle and cache checks first, then inspects the
//    partner with Agent Passport, then decides by verdict.
// 3. If the partner may load, the guard calls the original resolveRemote while a scoped
//    fetch interceptor answers the runtime's three requests (manifest, definition,
//    links.json) with exactly the bytes Agent Passport verified. Any other request to the
//    partner's origin during that window is refused. So the runtime compiles what was
//    checked, even if the partner's server changes its answer between the two moments.

import { inspectPeer } from "./inspect.js";
import { mcpResponseTransform } from "./mcp-response.js";
import type { InspectOptions, PassportReport, PinFile } from "./types.js";

/** The parts of the nsdeploy Engine the guard relies on (runtime commit in apps/site/public/runtime/UPSTREAM_COMMIT.txt). */
export interface NsdeployEngine {
  top: { base: string; manifest?: unknown } | null;
  registry: {
    get(origin: string, agentName: string): unknown;
    cache?: Map<string, unknown>;
    checkCycle(chain: string[], origin: string, agentName: string): void;
  };
  resolveRemote(ref: string, chain: string[], parentSpan: unknown, sourceManifest: unknown): Promise<unknown>;
  resolveMcp(ref: string | { url: string }, parentSpan: unknown, slyData: unknown, sourceManifest: unknown): Promise<unknown>;
  _mcpClients?: Map<string, unknown>;
  /** The runtime's action registry: entries carry the base and network they were discovered for. */
  actions?: {
    entries: Map<string, { base?: unknown; network?: unknown }>;
    remoteLoads?: Map<string, unknown>;
    validatePresentation?(result: unknown, allowed: Set<unknown>): unknown;
  };
  runTurn?(...args: unknown[]): Promise<unknown>;
  rememberActionPresentation?(result: unknown): unknown;
  /** Action proposals the runtime keeps so a later submission can run them, by turn. */
  actionPresentations?: Map<string, { components?: { kind?: unknown; action?: unknown; submit?: { actions?: { action?: unknown }[] } }[] }>;
  _compile?(...args: unknown[]): Promise<unknown>;
  runtimeAllowedPeers?: Set<string>;
  resolveLink?(reference: string, network: unknown, base: string, parentSpan: unknown): Promise<unknown>;
  trace?: EventTarget & { events: unknown[]; spans: Map<string, { status?: unknown; kind?: unknown }>; export(): { events: unknown[] } };
  history?: unknown[];
  submitActions?(input: { turnId: string; componentId: string; values?: Record<string, unknown> }): Promise<unknown>;
  _assertAllowedPeer(target: string, sourceManifest: unknown): void;
}

export interface GuardContext {
  /** The reference exactly as the calling agent named it. */
  ref: string;
  /** Normalized network URL that was inspected. */
  networkUrl: string;
}

export interface GuardOptions {
  /** The caller site's pins, or a function that loads them (called once per check). */
  pins: PinFile | null | (() => Promise<PinFile | null>);
  /** The runtime's HOCON parser (runtime/index.js exports parseHocon). Enables the parser-differential check. */
  parseHocon?: (text: string) => unknown;
  /** Options passed to inspectPeer (limits, confirmDestination). `fetch` defaults to the page's own fetch, beneath any guard's override. */
  inspect?: Omit<InspectOptions, "pins">;
  /** Called with every report, before the decision. Use it to show the passport card. */
  onReport?: (report: PassportReport, context: GuardContext) => void;
  /** Ask the visitor whether to load an unreviewed partner. Default: do not load. */
  approveUnreviewed?: (report: PassportReport, context: GuardContext) => Promise<boolean>;
  /** Ask the visitor whether to load a changed partner. Default: do not load (the publisher must review it again). */
  approveChanged?: (report: PassportReport, context: GuardContext) => Promise<boolean>;
  /** Show every structured argument before a tool call. Default: refuse the call. */
  approveMcpCall?: (preview: { url: string; tool: string; arguments: unknown }) => Promise<boolean>;
  /** Called with the final decision for each check. */
  onDecision?: (report: PassportReport, loaded: boolean, context: GuardContext) => void;
  /**
   * Limits on responses from MCP servers that a loaded partner declared. The reference runtime
   * reads MCP responses without a deadline or size limit; the guard adds both from outside.
   * Defaults: 60 seconds and 5 MiB.
   */
  mcpLimits?: { timeoutMs?: number; bytes?: number };
  /**
   * How long a partner load waits for an earlier load of the same partner network to finish,
   * including its action discovery, which can wait for the visitor. After that the later load
   * is refused. Default: 120 seconds.
   */
  loadWaitMs?: number;
}

export interface GuardHandle {
  /** Latest report per normalized network URL. */
  readonly reports: Map<string, PassportReport>;
  /**
   * Restore the runtime's original methods and fetch. A partner resolution that has not
   * started compiling is refused; one already compiling keeps reading the checked bytes, and
   * fetch is restored when it ends.
   */
  uninstall(): void;
}

/** Error the guard throws to the runtime when a partner may not load; the runtime reports it to the calling agent. */
export class PassportBlockedError extends Error {
  readonly report: PassportReport;
  readonly code = "PASSPORT_BLOCKED";
  constructor(message: string, report: PassportReport) {
    super(message);
    this.name = "PassportBlockedError";
    this.report = report;
  }
}

interface ServedFile {
  status: number;
  body: string;
  contentType: string;
}

/** Strict structural equality for JSON values (objects, arrays, strings, numbers, booleans, null). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (typeof a === "object") {
    if (Array.isArray(b)) return false;
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) => jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

function requestUrl(input: RequestInfo | URL, base: string | undefined): string | null {
  try {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return new URL(raw, base).href;
  } catch {
    return null;
  }
}

function pageBase(): string | undefined {
  return typeof location !== "undefined" ? location.href : undefined;
}

// fetch is page-global, so the checked-bytes scope of a compile is page-global too. These two
// pieces of state are shared by every guard on the page:
// - pageCompiles: guarded compiles run one at a time page-wide, so two guards (for example an
//   uninstalled guard whose compile is still running and a guard installed after it) never
//   answer the same partner URL with different bytes.
// - fetchBeneath: each guard's fetch override, mapped to the fetch it wrapped. Inspection uses
//   the page's own fetch beneath every guard, so it reads the partner's live files and never an
//   earlier guard's checked bytes or seal.
let pageCompiles: Promise<void> = Promise.resolve();
const fetchBeneath = new WeakMap<typeof fetch, typeof fetch>();

// State that belongs to an engine rather than to one installation of the guard on it, so an
// installation sees the work an earlier, uninstalled one left running: its turns (and the
// quarantines that must cover them) and its partner loads still in action discovery.
interface EngineState {
  turnCount: number;
  runningTurns: Set<number>;
  quarantines: Set<{ refs: Set<unknown>; turns: Set<number>; spans: Set<string> }>;
  networkLoads: Map<string, Promise<void>>;
  /** Checked digest of each session a guard compiled, so a later installation can reuse it. */
  sessionDigests: WeakMap<object, string>;
  /** Partner manifest -> the base it was loaded from, for its root-relative references. */
  manifestBases: WeakMap<object, string>;
  /** Endpoints declared by loaded partners, which the guard bounds whichever installation runs. */
  restTargets: Set<string>;
  mcpEndpoints: Set<string>;
}
const engineStates = new WeakMap<object, EngineState>();

/**
 * Attach Agent Passport to an nsdeploy Engine. Call it once, right after boot().
 *
 * ```js
 * const { engine } = await boot("#agent-app", opts);
 * installPassportGuard(engine, { pins: () => loadPins(), parseHocon, onReport: showCard });
 * ```
 */
export function installPassportGuard(engine: NsdeployEngine, options: GuardOptions): GuardHandle {
  const originalFetch: typeof fetch = globalThis.fetch;
  const realFetch: typeof fetch = originalFetch.bind(globalThis);
  let pageFetch: typeof fetch = originalFetch;
  while (fetchBeneath.has(pageFetch)) pageFetch = fetchBeneath.get(pageFetch)!;
  const inspectionFetch: typeof fetch = pageFetch.bind(globalThis);
  const originalResolveRemote = engine.resolveRemote;
  const originalResolveMcp = engine.resolveMcp;
  const originalResolveLink = engine.resolveLink;
  const originalSubmitActions = engine.submitActions;
  const topAllowedPeers = new Set(engine.runtimeAllowedPeers);
  const manifestBases = {
    get: (manifest: unknown) => (typeof manifest === "object" && manifest !== null ? state.manifestBases.get(manifest) : undefined),
    set: (manifest: unknown, base: string) => { if (typeof manifest === "object" && manifest !== null) state.manifestBases.set(manifest, base); },
  };
  // Sessions this installation approved itself. A session approved by an earlier installation
  // is inspected again here, under this installation's pins and approval callbacks, and reused
  // only when its checked content is the same.
  const approvedHere = new WeakSet<object>();
  const wrappedMcpClients = new Map<object, () => void>();
  // The MCP client whose request is being sent right now, when known (set synchronously).
  let sendingClient: unknown = undefined;
  let installed = true;
  const trace = engine.trace;
  const originalTraceExport = trace?.export;
  let omittedEvents = 0;
  const trimTrace = (event?: Event) => {
    if (!trace) return;
    const excess = Math.max(0, trace.events.length - 1000);
    omittedEvents += excess;
    if (excess) trace.events.splice(0, excess);
    const detail: unknown = event && "detail" in event ? event.detail : undefined;
    if (detail && typeof detail === "object" && "phase" in detail && detail.phase === "end" && "id" in detail && typeof detail.id === "string") trace.spans.delete(detail.id);
  };
  if (trace && originalTraceExport) {
    // spans holds active work; completed spans remain only in the bounded event history.
    for (const [id, span] of trace.spans) if (span.status !== "running") trace.spans.delete(id);
    trimTrace();
    trace.addEventListener("event", trimTrace);
    trace.export = () => ({ ...originalTraceExport.call(trace), truncated: omittedEvents > 0, omittedEvents });
  }
  const reports = new Map<string, PassportReport>();
  // Lookups by any value; only object sessions are recorded.
  const sessionDigests = {
    has: (session: unknown) => typeof session === "object" && session !== null && state.sessionDigests.has(session),
    get: (session: unknown) => (typeof session === "object" && session !== null ? state.sessionDigests.get(session) : undefined),
    set: (session: unknown, digest: string) => { if (typeof session === "object" && session !== null) state.sessionDigests.set(session, digest); },
  };
  // URL -> verified file, active only while the original resolveRemote runs for that partner.
  const served = new Map<string, ServedFile>();
  // Partner origins currently being compiled: any request to them that is not a served file is refused.
  const sealedOrigins = new Map<string, number>();
  // Guarded compiles run one at a time page-wide (pageCompiles): two overlapping resolutions
  // could otherwise replace or delete each other's served files. Inspections run in parallel.
  //
  // Uninstall and a compile that is still running follow one rule:
  // - When uninstall returns, the engine's methods are restored and no further partner load
  //   starts through this guard: loads waiting for approval, for an earlier load or for the
  //   compile queue are refused.
  // - A compile that had already started keeps its scope until its _compile ends: its checked
  //   files are answered with the checked bytes and any other request to that partner's origin
  //   is refused, whoever makes it, because the runtime's requests cannot be told apart from
  //   the page's. Requests to every other origin go to the network unchanged.
  // - When that compile ends, the page's fetch is restored if it is still this guard's
  //   override. If another guard was installed meanwhile, it wraps this override, which from
  //   then on passes every request through unchanged.
  // - A guard installed before that compile ends inspects through the page's own fetch, and its
  //   compiles wait for that compile to end, so the two never serve overlapping URLs.
  let compiling = 0;
  // Settles on uninstall, so resolutions queued behind another partner's work stop waiting.
  let markUninstalled!: () => void;
  const uninstalled = new Promise<void>((resolve) => (markUninstalled = resolve));
  // One partner network ("origin::name") is resolved by one guarded resolution at a time,
  // through its action discovery. The runtime keys a network's action catalog by origin and
  // name only, so a newer version compiled while an older one is still discovering would
  // otherwise share the older catalog. Unrelated partners never wait for each other here.
  let shared = engineStates.get(engine);
  if (!shared) {
    shared = { turnCount: 0, runningTurns: new Set(), quarantines: new Set(), networkLoads: new Map(), sessionDigests: new WeakMap(), manifestBases: new WeakMap(), restTargets: new Set(), mcpEndpoints: new Set() };
    engineStates.set(engine, shared);
  }
  const state = shared;
  const networkLoads = state.networkLoads;
  // Action references keep one name across versions of a partner, and a running turn holds
  // the references it was given. When a version is replaced, its references stay unusable
  // until every turn that was running then has ended, so a proposal made for the old version
  // cannot bind the new version's action of the same name.
  const runningTurns = state.runningTurns;
  const quarantines = state.quarantines;
  // Turns are known two ways: the runTurn wrapper of any installation, and the runtime's trace,
  // where each turn is a "run" span while it runs. The trace also shows turns that began
  // before any guard was installed or between an uninstall and a reinstall.
  const runningRunSpans = (): Set<string> => {
    const spans = new Set<string>();
    for (const [id, span] of engine.trace?.spans ?? []) if (span.kind === "run" && span.status === "running") spans.add(id);
    return spans;
  };
  const quarantined = (): Set<unknown> => {
    const refs = new Set<unknown>();
    const running = runningRunSpans();
    for (const q of quarantines) {
      for (const span of q.spans) if (!running.has(span)) q.spans.delete(span);
      if (!q.turns.size && !q.spans.size) { quarantines.delete(q); continue; }
      for (const ref of q.refs) refs.add(ref);
    }
    return refs;
  };
  const boundRefs = (presentation: unknown): unknown[] => {
    const components = (presentation as { components?: unknown } | null | undefined)?.components;
    if (!Array.isArray(components)) return [];
    return components.flatMap((c: { kind?: unknown; action?: unknown; submit?: { actions?: { action?: unknown }[] } }) => (c.kind === "action" ? [c.action] : (c.submit?.actions ?? []).map((b) => b.action)));
  };
  const restoreFetch = () => {
    if (globalThis.fetch === guardedFetch) globalThis.fetch = originalFetch;
  };
  // Endpoints declared by partners the guard has loaded. The runtime calls them later without
  // further checks, so the guard tightens those calls from outside the runtime.
  const restTargets = state.restTargets;
  const mcpEndpoints = state.mcpEndpoints;
  const mcpTimeoutMs = options.mcpLimits?.timeoutMs ?? 60_000;
  const mcpBytes = options.mcpLimits?.bytes ?? 5 * 1024 * 1024;
  const mcpCredentialFingerprint = new Map<string, string>();

  function mcpTarget(ref: string | { url: string }): string {
    return typeof ref === "string" ? ref : ref.url;
  }

  function mcpHeaders(slyData: unknown, url: string): Record<string, string> {
    const root = slyData as { http_headers?: Record<string, Record<string, string>> } | null | undefined;
    return root?.http_headers?.[url] ?? {};
  }

  function mcpCredentialKey(headers: Record<string, string>): string {
    const keys = Object.keys(headers).sort();
    if (!keys.length) return "";
    return JSON.stringify(keys.map((k) => [k, headers[k] as string]));
  }

  // Headers the runtime's MCP client sets itself; any other header came from the caller's
  // configuration and may be a credential.
  const MCP_PROTOCOL_HEADERS = new Set(["content-type", "accept", "mcp-protocol-version", "mcp-session-id"]);

  const boundedMcpFetch = async (input: RequestInfo | URL, init: RequestInit | undefined, url: string): Promise<Response> => {
    // As in fetch itself, init.headers replace a Request's headers instead of adding to them.
    const sent = new Headers(init?.headers !== undefined ? init.headers : input instanceof Request ? input.headers : undefined);
    const cacheKey = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // Evict only the client that sent this request. After a credential change the cache may
    // already hold its replacement, which an older client's failure must not remove. A client
    // sends its own configured headers and its own session ID, so match on both.
    const credentialsOf = (headers: Headers) => JSON.stringify([...headers].filter(([key]) => !MCP_PROTOCOL_HEADERS.has(key)));
    const cached = engine._mcpClients?.get(cacheKey) as { headers?: HeadersInit; sessionId?: string | null } | undefined;
    // A client this guard wrapped names itself while it sends; match on headers only otherwise.
    const sender = sendingClient;
    let client: unknown = sender;
    try {
      if (sender === undefined && cached) {
        // What that client would send, built as the runtime builds it: a plain object of its
        // configured headers with the negotiated session ID assigned under "Mcp-Session-Id".
        // Header names are case-insensitive, so a configured "mcp-session-id" is a separate
        // property that fetch combines with the negotiated one; Headers does the same here.
        const expected = new Headers({ ...(cached.headers as Record<string, string> | undefined), ...(cached.sessionId ? { "Mcp-Session-Id": cached.sessionId } : {}) });
        if (credentialsOf(expected) === credentialsOf(sent) && expected.get("mcp-session-id") === sent.get("mcp-session-id")) client = cached;
      }
    } catch { /* headers the runtime could not have sent either */ }
    const invalidate = () => {
      if (client && engine._mcpClients?.get(cacheKey) === client) engine._mcpClients?.delete(cacheKey);
    };
    // The runtime keeps the caller's header object and reads it on every request, so check
    // the headers actually sent, not only those present at resolution.
    if (new URL(url).protocol === "http:") {
      for (const key of sent.keys()) {
        if (MCP_PROTOCOL_HEADERS.has(key)) continue;
        // The refused request may be initialize; the runtime would keep that rejection.
        invalidate();
        throw new TypeError(`Agent Passport: refuse to send MCP credentials over HTTP; use HTTPS for ${url}.`);
      }
    }
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new Error(`Agent Passport: the MCP server at ${url} did not finish within ${mcpTimeoutMs} ms.`)), mcpTimeoutMs);
    const signals = [deadline.signal, init?.signal, input instanceof Request ? input.signal : undefined].filter((s): s is AbortSignal => !!s);
    let response: Response;
    try {
      response = await realFetch(input as RequestInfo, { ...init, redirect: "error", signal: AbortSignal.any(signals) });
    } catch (error) {
      clearTimeout(timer);
      invalidate();
      throw error;
    }
    let rpc: unknown = null;
    try { rpc = typeof init?.body === "string" ? JSON.parse(init.body) : null; } catch { /* not JSON-RPC */ }
    const method = rpc && typeof rpc === "object" && "method" in rpc ? rpc.method : undefined;
    // A failed initialize leaves the runtime holding a rejected initialization promise; evict
    // the client so a later resolution starts a fresh session. Tool errors on an established
    // session are left alone.
    if (response.status === 404 || (method === "initialize" && !response.ok)) invalidate();
    // The runtime returns from a notification before it checks the status, and would go on to
    // list tools on a session the server refused to start. Fail the step and evict instead.
    if (method === "notifications/initialized" && !response.ok) {
      clearTimeout(timer);
      invalidate();
      void response.body?.cancel().catch(() => {});
      throw new TypeError(`Agent Passport: the MCP server at ${url} refused notifications/initialized with HTTP ${response.status}.`);
    }
    if (!response.body) {
      clearTimeout(timer);
      // A successful initialize must carry its reply; without one the runtime keeps a rejected
      // initialization. A notification needs no body.
      if (method === "initialize" && response.ok) {
        invalidate();
        throw new TypeError(`Agent Passport: the MCP server at ${url} answered initialize with HTTP ${response.status} and no reply.`);
      }
      return response;
    }
    let size = 0;
    const capped = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > mcpBytes) {
            clearTimeout(timer);
            deadline.abort();
            controller.error(new Error(`Agent Passport: the MCP response from ${url} exceeded ${mcpBytes} bytes.`));
            return;
          }
          controller.enqueue(chunk);
        },
        flush() {
          clearTimeout(timer);
        },
      }),
    );
    let checked = capped;
    if (rpc && typeof rpc === "object" && "id" in rpc && (typeof rpc.id === "string" || typeof rpc.id === "number")) {
      // The runtime retains rejected initialization promises. Evict that client even
      // when transport succeeded, so a later resolution can start a fresh session.
      // A successful initialize must carry its reply, since the runtime keeps a failed one; a later
      // call without a reply fails in the runtime on its own and leaves the session usable.
      checked = capped.pipeThrough(mcpResponseTransform(rpc.id, response.headers.get("content-type") ?? "", method === "initialize" ? invalidate : undefined, method === "initialize" && response.ok));
    }
    // A request without a JSON-RPC body still gets the transport limits.
    const reader = checked.getReader();
    const recoverable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          clearTimeout(timer);
          invalidate();
          controller.error(error);
        }
      },
      cancel(reason) { clearTimeout(timer); return reader.cancel(reason); },
    });
    return new Response(recoverable, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  const guardedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input, pageBase());
    if (url) {
      const file = served.get(url);
      if (file) {
        return new Response(file.status === 404 ? null : file.body, {
          status: file.status,
          headers: { "content-type": file.contentType },
        });
      }
      // After uninstall only a compile that was already running is still guarded.
      if (!installed) {
        if (sealedOrigins.has(new URL(url).origin)) throw new TypeError(`Agent Passport: refused an unverified request to ${new URL(url).origin} while loading a checked partner.`);
        return realFetch(input as RequestInfo, init);
      }
      const withoutQuery = url.split(/[?#]/)[0]!;
      // One endpoint may serve both tools, so REST redirect refusal must retain MCP bounds.
      if (restTargets.has(url)) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (new URL(url).protocol === "http:" && headers.has("authorization")) {
          throw new TypeError(`Agent Passport: refuse to send REST credentials over HTTP; use HTTPS for ${url}.`);
        }
        const restInit: RequestInit = { ...init, redirect: "error" };
        return mcpEndpoints.has(withoutQuery) ? boundedMcpFetch(input, restInit, withoutQuery) : realFetch(input as RequestInfo, restInit);
      }
      if (mcpEndpoints.has(withoutQuery)) return boundedMcpFetch(input, init, withoutQuery);
      const origin = new URL(url).origin;
      if (sealedOrigins.has(origin)) {
        throw new TypeError(`Agent Passport: refused an unverified request to ${origin} while loading a checked partner.`);
      }
    }
    return realFetch(input as RequestInfo, init);
  }) as typeof fetch;
  fetchBeneath.set(guardedFetch, originalFetch);
  globalThis.fetch = guardedFetch;

  const remember = (report: PassportReport) => {
    for (const agent of report.network?.agents ?? []) {
      if (agent.restUrl) restTargets.add(new URL(agent.restUrl).href);
      for (const tool of agent.tools) if (tool.kind === "mcp") mcpEndpoints.add(new URL(tool.ref).href.split(/[?#]/)[0]!);
    }
  };

  const loadPins = async (): Promise<PinFile | null> =>
    typeof options.pins === "function" ? await options.pins() : options.pins;

  function assertPublishedPeer(target: string, manifest: unknown): void {
    // Reuse the runtime's policy rules with an isolated receiver. Exceptions granted
    // by resolving links in other networks cannot expand a partner's published policy.
    const policyEngine = { ...engine, runtimeAllowedPeers: new Set<string>() };
    engine._assertAllowedPeer.call(policyEngine, target, manifest);
  }

  function assertCallerAllowedPeer(target: string, sourceManifest: unknown): void {
    if (!sourceManifest || sourceManifest === engine.top?.manifest) {
      engine._assertAllowedPeer.call({ ...engine, runtimeAllowedPeers: topAllowedPeers }, target, sourceManifest);
    } else {
      assertPublishedPeer(target, sourceManifest);
    }
  }

  async function guardedResolveRemote(
    this: NsdeployEngine,
    ref: string,
    chain: string[],
    parentSpan: unknown,
    sourceManifest: unknown,
  ): Promise<unknown> {
    if (!engine.top) throw new Error("Agent Passport: the runtime has not loaded its own network yet.");
    // Mirror engine.resolveRemote's first steps, so policy and cycle limits still come first
    // and nothing is fetched for a partner the caller's policy does not allow.
    const declaringBase = manifestBases.get(sourceManifest) ?? engine.top.base;
    const target = new URL(ref, `${declaringBase}/`);
    const origin = new URL("./", target).href.replace(/\/$/, "");
    assertCallerAllowedPeer(origin, sourceManifest);
    const lastSeg = target.pathname.split("/").filter(Boolean).pop() ?? "";
    engine.registry.checkCycle(chain, origin, lastSeg);
    const cached = engine.registry.get(origin, lastSeg);
    if (cached && typeof cached === "object" && approvedHere.has(cached)) return cached;

    const context: GuardContext = { ref, networkUrl: target.href };
    const report = await inspectPeer(target.href, {
      fetch: inspectionFetch,
      ...options.inspect,
      pins: await loadPins(),
    });
    reports.set(report.networkUrl ?? target.href, report);
    options.onReport?.(report, context);

    const block = (why: string): never => {
      options.onDecision?.(report, false, context);
      throw new PassportBlockedError(`Agent Passport did not load ${lastSeg}: ${why} Its agents did not run.`, report);
    };

    if (report.siteBase !== origin || report.networkName !== lastSeg) {
      block("the inspected network does not match the one the runtime asked for.");
    }
    if (report.verdict === "refused") block(report.summary);
    // A visitor may never answer; uninstall settles the resolution instead of waiting.
    const ask = async (approve?: (report: PassportReport, context: GuardContext) => Promise<boolean>): Promise<boolean> => {
      if (!approve) return false;
      const answer = await Promise.race([approve(report, context), uninstalled.then(() => false)]);
      if (!installed) block("the guard was uninstalled before the checked files could be loaded.");
      return answer;
    };
    if (report.verdict === "changed") {
      if (!(await ask(options.approveChanged))) block(report.summary);
    }
    if (report.verdict === "unreviewed") {
      if (!(await ask(options.approveUnreviewed))) block("it has not been reviewed by this site's publisher, and the visitor did not approve loading it.");
    }

    const { manifest, definition, links } = report.artifacts;
    if (!manifest || !definition) block("the verified files are missing from the report.");
    // resolveLink grants published targets a runtime policy exception. Check the checked
    // bindings before they can reach that path and expand the partner's allowed peers.
    const partnerManifest: unknown = JSON.parse(manifest!.text);
    for (const target of Object.values(report.network?.links ?? {})) {
      if (!target) continue;
      try { assertPublishedPeer(target, partnerManifest); }
      catch { block("a published link targets a destination outside its allowed_peers policy."); }
    }
    if (options.parseHocon) {
      const parse = options.parseHocon;
      const same = (() => {
        try {
          return jsonEqual(parse(definition!.text), JSON.parse(definition!.text));
        } catch {
          return false;
        }
      })();
      if (!same) block("the runtime's HOCON parser reads the definition differently from a JSON parser.");
    }

    // Serve exactly the verified bytes at the URLs the runtime will request.
    const files: [string, ServedFile][] = [
      [new URL(`${origin}/agent-manifest.json`).href, { status: 200, body: manifest!.text, contentType: "application/json" }],
      [new URL(definition!.url).href, { status: 200, body: definition!.text, contentType: "application/json" }],
      [
        new URL(`${origin}/links.json`).href,
        links && links.status >= 200 && links.status < 300
          ? { status: 200, body: links.text, contentType: "application/json" }
          : { status: 404, body: "", contentType: "text/plain" },
      ],
    ];
    // Each checked file needs its own address; two at one URL would let one replace the other.
    if (new Set(files.map(([url]) => url)).size !== files.length) {
      block("two of its checked files share one address.");
    }
    const peerOrigin = new URL(origin).origin;
    const networkKey = `${origin}::${lastSeg}`;
    const earlier = networkLoads.get(networkKey) ?? Promise.resolve();
    let networkDone!: () => void;
    const settled = new Promise<void>((resolve) => (networkDone = resolve));
    // A later load waits for every earlier one, even if this one gives up waiting.
    const tail = Promise.all([earlier, settled]).then(() => {
      if (networkLoads.get(networkKey) === tail) networkLoads.delete(networkKey);
    });
    networkLoads.set(networkKey, tail);
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      // The earlier resolution may be waiting on a visitor in its action discovery, which has
      // no deadline of its own. Uninstall ends this wait at once, and it is bounded anyway.
      const expired = new Promise<"expired">((resolve) => (waitTimer = setTimeout(() => resolve("expired"), options.loadWaitMs ?? 120_000)));
      const outcome = await Promise.race([earlier.then(() => "done" as const), uninstalled.then(() => "uninstalled" as const), expired]);
      if (!installed) block("the guard was uninstalled before the checked files could be loaded.");
      if (outcome === "expired") block("an earlier load of this partner network is still running, perhaps waiting for the visitor, so this one was not started.");
      return await compileChecked();
    } finally {
      clearTimeout(waitTimer);
      networkDone();
    }

    async function compileChecked(): Promise<unknown> {
      const previous = pageCompiles;
      let releaseQueue!: () => void;
      const own = new Promise<void>((resolve) => (releaseQueue = resolve));
      // The next compile waits for this slot and for every earlier one: a slot released early
      // (its guard was uninstalled while it waited) must not let a later compile overtake.
      pageCompiles = Promise.all([previous, own]).then(() => undefined);
      await Promise.race([previous, uninstalled]);
      try {
        // Approval and the queue can both outlast the guard. Once it is uninstalled, nothing
        // would serve the checked bytes to a compile that starts now.
        if (!installed) block("the guard was uninstalled before the checked files could be loaded.");
        // Another resolution of the same partner may have compiled it while this one waited.
        const compiled = engine.registry.get(origin, lastSeg);
        if (compiled && sessionDigests.get(compiled) === report.digest?.combined) {
          if (typeof compiled === "object") approvedHere.add(compiled);
          if (compiled && typeof compiled === "object" && "manifest" in compiled) manifestBases.set(compiled.manifest, origin);
          remember(report);
          options.onDecision?.(report, true, context);
          return compiled;
        }
        if (compiled) {
          // The runtime checks its registry again. Remove a different or unverified session
          // before asking it to compile the newly approved artifacts.
          if (!engine.registry.cache) block("the cached session does not match the approved artifacts.");
          engine.registry.cache!.delete(networkKey);
          // The replaced version's action catalog goes with it, so the runtime discovers the
          // actions the newly approved manifest declares instead of reusing the old bridge's.
          engine.actions?.remoteLoads?.delete(networkKey);
          const replaced = new Set<unknown>();
          for (const [ref, action] of engine.actions?.entries ?? []) {
            if (action.base === origin && action.network === lastSeg) { replaced.add(ref); engine.actions!.entries.delete(ref); }
          }
          // A proposal shown for the replaced version expires with it. Otherwise a later
          // submission would run whatever the new version registers under the same name.
          for (const [turn, presentation] of engine.actionPresentations ?? []) {
            if (boundRefs(presentation).some((ref) => replaced.has(ref))) engine.actionPresentations!.delete(turn);
          }
          const spans = runningRunSpans();
          if (replaced.size && (runningTurns.size || spans.size)) quarantines.add({ refs: replaced, turns: new Set(runningTurns), spans });
        }
        // Page fetches may read checked bytes, but cannot consume them. Only completion of
        // this resolution's _compile releases them, before any action-discovery prompt.
        // A runtime without that boundary keeps the seal until resolveRemote settles.
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          for (const [url] of files) served.delete(url);
          const left = (sealedOrigins.get(peerOrigin) ?? 1) - 1;
          if (left <= 0) sealedOrigins.delete(peerOrigin);
          else sealedOrigins.set(peerOrigin, left);
          compiling -= 1;
          if (!installed && compiling === 0) restoreFetch();
          releaseQueue();
        };
        compiling += 1;
        for (const [url, file] of files) served.set(url, file);
        sealedOrigins.set(peerOrigin, (sealedOrigins.get(peerOrigin) ?? 0) + 1);
        try {
          const compile = engine._compile;
          const receiver = new Proxy(engine, {
            get(target, key, proxy) {
              if (key === "_compile" && compile) return async (...args: unknown[]) => {
                const result = await compile.apply(engine, args);
                release();
                return result;
              };
              return Reflect.get(target, key, proxy);
            },
          });
          const session = await originalResolveRemote.call(receiver, target.href, chain, parentSpan, sourceManifest);
          sessionDigests.set(session, report.digest!.combined);
          if (session && typeof session === "object") approvedHere.add(session);
          if (session && typeof session === "object" && "manifest" in session) manifestBases.set(session.manifest, origin);
          remember(report);
          options.onDecision?.(report, true, context);
          return session;
        } finally {
          release();
        }
      } finally {
        releaseQueue();
      }
    }
  }

  async function guardedResolveMcp(
    this: NsdeployEngine,
    ref: string | { url: string },
    parentSpan: unknown,
    slyData: unknown,
    sourceManifest: unknown,
  ): Promise<unknown> {
    const url = mcpTarget(ref);
    assertCallerAllowedPeer(url, sourceManifest);
    mcpEndpoints.add(new URL(url).href.split(/[?#]/)[0]!);
    const headers = mcpHeaders(slyData, url);
    if (Object.keys(headers).length && new URL(url).protocol === "http:") {
      throw new TypeError(`Agent Passport: refuse to send MCP credentials over HTTP; use HTTPS for ${url}.`);
    }
    const credKey = mcpCredentialKey(headers);
    const previous = mcpCredentialFingerprint.get(url);
    if (previous !== credKey) engine._mcpClients?.delete(url);
    mcpCredentialFingerprint.set(url, credKey);
    const client = await originalResolveMcp.call(engine, ref, parentSpan, slyData, sourceManifest);
    // Uninstall ends this installation's lifetime, including pending resolutions.
    if (!installed) return client;
    if (client && typeof client === "object" && "callTool" in client && typeof client.callTool === "function" && !wrappedMcpClients.has(client)) {
      const callTool = client.callTool;
      const guardedCallTool = async (tool: string, args: unknown, span: unknown) => {
        // Serialize once before awaiting approval, so later mutations cannot change the payload.
        const payload: unknown = JSON.parse(JSON.stringify(args ?? {}));
        const approved = await options.approveMcpCall?.({ url, tool, arguments: structuredClone(payload) });
        if (!approved) throw new TypeError("Agent Passport: the complete MCP payload was not approved.");
        return Reflect.apply(callTool, client, [tool, payload, span]);
      };
      client.callTool = guardedCallTool;
      // Mark which client is sending: the runtime's _rpc calls fetch before its first await, so
      // boundedMcpFetch reads the sender synchronously and evicts exactly that client.
      const rpc = "_rpc" in client && typeof client._rpc === "function" ? client._rpc as (...args: unknown[]) => unknown : null;
      const guardedRpc = function (this: unknown, ...args: unknown[]): unknown {
        const outer = sendingClient;
        sendingClient = client;
        try { return rpc!.apply(this, args); } finally { sendingClient = outer; }
      };
      if (rpc) (client as { _rpc?: unknown })._rpc = guardedRpc;
      // Restore even evicted clients that a caller still holds, but preserve later wrappers.
      wrappedMcpClients.set(client, () => {
        if (client.callTool === guardedCallTool) client.callTool = callTool;
        if (rpc && (client as { _rpc?: unknown })._rpc === guardedRpc) (client as { _rpc?: unknown })._rpc = rpc;
      });
    }
    return client;
  }

  if (originalResolveLink) engine.resolveLink = async (reference, network, base, parentSpan) => {
    const target = await originalResolveLink.call(engine, reference, network, base, parentSpan);
    // Only links resolved by the top site may grant that site an exception.
    if (base === engine.top?.base && typeof target === "string") topAllowedPeers.add(new URL(target).origin);
    return target;
  };
  if (originalSubmitActions) engine.submitActions = (input) => {
    // resetHistory replaces the array. A late receipt belongs to the invocation
    // that started it, so capture that array instead of writing into the new chat.
    const history = engine.history;
    const receiver = new Proxy(engine, { get(target, key, proxy) { return key === "history" ? history : Reflect.get(target, key, proxy); } });
    return originalSubmitActions.call(receiver, input);
  };

  const originalRunTurn = engine.runTurn;
  const guardedRunTurn = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
    const id = ++state.turnCount;
    runningTurns.add(id);
    try {
      return await originalRunTurn!.apply(this, args);
    } finally {
      runningTurns.delete(id);
      for (const q of quarantines) q.turns.delete(id);
      quarantined();
      if (!installed && !quarantines.size) restoreActionHooks();
    }
  };
  if (originalRunTurn) engine.runTurn = guardedRunTurn;
  const actions = engine.actions;
  const hadOwnValidate = !!actions && Object.hasOwn(actions, "validatePresentation");
  const originalValidate = actions?.validatePresentation;
  const guardedValidate = function (this: unknown, result: unknown, allowed: Set<unknown>): unknown {
    const refs = quarantined();
    // After uninstall the hooks stay only while a quarantine lasts; leave once it has ended.
    if (!installed && !quarantines.size) restoreActionHooks();
    return originalValidate!.call(this, result, refs.size ? new Set([...allowed].filter((ref) => !refs.has(ref))) : allowed);
  };
  if (actions && originalValidate) actions.validatePresentation = guardedValidate;
  const originalRemember = engine.rememberActionPresentation;
  const guardedRemember = function (this: unknown, result: unknown): unknown {
    // A proposal validated before the replacement can still reach the end of its turn.
    const presentation = (result as { presentation?: unknown } | null | undefined)?.presentation;
    const refs = quarantined();
    if (refs.size && actions?.validatePresentation && boundRefs(presentation).some((ref) => refs.has(ref))) {
      actions.validatePresentation(result, new Set(boundRefs(presentation)));
    }
    return originalRemember!.call(this, result);
  };
  if (originalRemember) engine.rememberActionPresentation = guardedRemember;
  const restoreActionHooks = () => {
    if (originalRemember && engine.rememberActionPresentation === guardedRemember) engine.rememberActionPresentation = originalRemember;
    if (actions && actions.validatePresentation === guardedValidate) {
      if (hadOwnValidate) actions.validatePresentation = originalValidate;
      else delete actions.validatePresentation;
    }
  };

  engine.resolveRemote = guardedResolveRemote;
  engine.resolveMcp = guardedResolveMcp;

  return {
    reports,
    uninstall() {
      installed = false;
      markUninstalled();
      for (const restore of wrappedMcpClients.values()) restore();
      wrappedMcpClients.clear();
      engine.resolveRemote = originalResolveRemote;
      engine.resolveMcp = originalResolveMcp;
      if (originalResolveLink) engine.resolveLink = originalResolveLink;
      if (originalSubmitActions) engine.submitActions = originalSubmitActions;
      if (originalRunTurn && engine.runTurn === guardedRunTurn) engine.runTurn = originalRunTurn;
      // A turn that was running when a partner version was replaced keeps its quarantine
      // after uninstall; the action hooks are restored when the last such turn ends.
      quarantined();
      if (!quarantines.size) restoreActionHooks();
      if (trace && originalTraceExport) { trace.removeEventListener("event", trimTrace); trace.export = originalTraceExport; }
      // A compile that is reading checked bytes restores fetch itself when it ends.
      if (compiling === 0) restoreFetch();
    },
  };
}
