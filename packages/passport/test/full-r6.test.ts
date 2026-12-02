// Findings from the full-repository review (round 6) in the library's own code.
import { describe, expect, it } from "vitest";
import { inspectPeer } from "../src/index.js";
import { fetchArtifact } from "../src/fetch.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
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
});

