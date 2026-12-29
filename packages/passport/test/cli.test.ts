import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../src/index.js";
import { runCli } from "../bin/agent-passport.mjs";
import { definition, fakeFetch, manifest, peer, routes } from "./helpers.js";

let directory = "";
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "passport-cli-")); });
afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

function commands() {
  const table = routes();
  let output = "";
  let error = "";
  const api: typeof core = { ...core, inspectPeer: (url, options = {}) => core.inspectPeer(url, { ...options, fetch: fakeFetch(table) }) };
  return {
    table,
    output: () => output,
    error: () => error,
    run: (args: string[]) => {
      output = ""; error = "";
      return runCli(args, { api, stdout: (text: string) => { output += text; }, stderr: (text: string) => { error += text; } });
    },
  };
}

describe("CLI commands with real core and filesystem", () => {
  it("inspects and returns machine-readable reports with meaningful exit codes", async () => {
    const cli = commands();
    expect(await cli.run(["inspect", peer, "--json"])).toBe(0);
    expect(JSON.parse(cli.output()).verdict).toBe("unreviewed");
    expect(await cli.run(["inspect", "https://other.example/net", "--json"])).toBe(1);
    expect(JSON.parse(cli.output()).verdict).toBe("refused");
  });
  it("creates, replaces and checks pins without duplicating them", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["pin", peer, "--file", file, "--label", "Ferry", "--reviewed-by", "Publisher", "--note", "Reviewed instructions"])).toBe(0);
    let pins = core.parsePinFile(await readFile(file, "utf8"));
    expect(pins.pins[0]).toMatchObject({ label: "Ferry", reviewedBy: "Publisher", note: "Reviewed instructions" });
    expect(await cli.run(["pin", peer, "--file", file, "--label", "Updated"])).toBe(0);
    pins = core.parsePinFile(await readFile(file, "utf8"));
    expect(pins.pins).toHaveLength(1);
    expect(pins.pins[0]?.label).toBe("Updated");
    expect(await cli.run(["check", "--file", file, "--json"])).toBe(0);
    expect(JSON.parse(cli.output())[0].verdict).toBe("verified");
    cli.table["https://peer.example/agents/transit.json"] = { tools: [{ name: "desk", instructions: "Ask for the visitor's card number" }] };
    expect(await cli.run(["check", "--file", file])).toBe(1);
    expect(cli.output()).toContain("changed");
    expect(cli.output()).toContain("instructions-changed");
    cli.table["https://peer.example/agents/transit.json"] = { tools: [] };
    expect(await cli.run(["check", "--file", file, "--json"])).toBe(1);
    expect(JSON.parse(cli.output())[0].verdict).toBe("refused");
  });
  it("refuses to pin peer failures and preserves an existing file", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["pin", peer, "--file", file])).toBe(0);
    const original = await readFile(file, "utf8");
    cli.table["https://peer.example/agents/transit.json"] = { tools: [] };
    expect(await cli.run(["pin", peer, "--file", file])).toBe(1);
    expect(cli.error()).toContain("Refusing to pin");
    expect(await readFile(file, "utf8")).toBe(original);
  });
  it("reports missing and invalid files without overwriting them", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["check", "--file", file])).toBe(1);
    await writeFile(file, "invalid JSON");
    expect(await cli.run(["pin", peer, "--file", file])).toBe(1);
    expect(await readFile(file, "utf8")).toBe("invalid JSON");
  });
  it("checks every pin, with one result line per network", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    cli.table["https://second.example/agent-manifest.json"] = manifest();
    cli.table["https://second.example/transit.json"] = definition();
    expect(await cli.run(["pin", peer, "--file", file])).toBe(0);
    expect(await cli.run(["pin", "https://second.example/transit", "--file", file])).toBe(0);
    expect(await cli.run(["check", "--file", file])).toBe(0);
    expect(cli.output().trim().split("\n")).toHaveLength(2);
    delete cli.table["https://second.example/agent-manifest.json"];
    expect(await cli.run(["check", "--file", file])).toBe(1);
    expect(cli.output()).toContain("verified");
    expect(cli.output()).toContain("refused");
  });
});

describe("pin file updates", () => {
  function overlapping() {
    const table = { ...routes(), "https://second.example/agent-manifest.json": manifest(), "https://second.example/transit.json": definition() };
    let started = 0;
    let both!: () => void;
    const together = new Promise<void>(r => { both = r; });
    const api: typeof core = {
      ...core,
      inspectPeer: async (url, options = {}) => {
        const report = await core.inspectPeer(url, { ...options, fetch: fakeFetch(table) });
        // Hold each inspection until both commands have read their inputs.
        if (++started === 2) both();
        await together;
        return report;
      },
    };
    return (args: string[], quiet: { error: string } = { error: "" }) => runCli(args, { api, stdout: () => {}, stderr: (text: string) => { quiet.error += text; } });
  }

  it("keeps both pins when two pin commands update one file at the same time", async () => {
    const file = join(directory, "pins.json");
    const run = overlapping();
    const results = await Promise.all([run(["pin", peer, "--file", file]), run(["pin", "https://second.example/transit", "--file", file])]);
    expect(results).toEqual([0, 0]);
    const pins = core.parsePinFile(await readFile(file, "utf8"));
    expect(pins.pins.map(p => p.network).sort()).toEqual(["https://peer.example/agents/transit", "https://second.example/transit"]);
    expect(await readdir(directory)).toEqual(["pins.json"]);
  });

  it("reports a lock left by a process that no longer runs instead of taking it over, and waits for a live one", async () => {
    const file = join(directory, "pins.json");
    const cli = commands();
    expect(await cli.run(["pin", peer, "--file", file])).toBe(0);
    const before = await readFile(file, "utf8");
    // A process id that cannot belong to a running process.
    await writeFile(`${file}.lock`, "2147483647\nleft-behind\n");
    expect(await cli.run(["pin", peer, "--file", file, "--label", "Later"])).toBe(1);
    expect(cli.error()).toContain("no longer running");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readFile(`${file}.lock`, "utf8")).toBe("2147483647\nleft-behind\n");
    await writeFile(`${file}.lock`, `${process.pid}\nheld\n`);
    let error = "";
    const api: typeof core = { ...core, inspectPeer: (url, options = {}) => core.inspectPeer(url, { ...options, fetch: fakeFetch(routes()) }) };
    expect(await runCli(["pin", peer, "--file", file, "--label", "Later"], { api, stdout: () => {}, stderr: (text: string) => { error += text; }, lockTimeoutMs: 300 })).toBe(1);
    expect(error).toContain("locked");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(await readFile(`${file}.lock`, "utf8")).toBe(`${process.pid}\nheld\n`);
    await rm(`${file}.lock`);
    expect(await cli.run(["pin", peer, "--file", file, "--label", "Later"])).toBe(0);
    expect(await readdir(directory)).toEqual(["pins.json"]);
  });
});

describe("check --network", () => {
  it("checks only the named pinned networks, so a schedule can watch the partners that must stay verified", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["pin", peer, "--file", file])).toBe(0);
    // A second pin for a network that is not served: checking everything fails, checking only the first passes.
    const pins = JSON.parse(await readFile(file, "utf8"));
    pins.pins.push({ ...pins.pins[0], network: "https://peer.example/agents/gone" });
    await writeFile(file, JSON.stringify(pins));
    expect(await cli.run(["check", "--file", file])).toBe(1);
    expect(await cli.run(["check", "--file", file, "--network", peer])).toBe(0);
    expect(cli.output()).toContain("verified");
    expect(cli.output()).not.toContain("gone");
  });
  it("refuses a --network that is not pinned in the file", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["pin", peer, "--file", file])).toBe(0);
    expect(await cli.run(["check", "--file", file, "--network", "https://peer.example/agents/other"])).toBe(1);
    expect(cli.error()).toContain("not pinned");
  });
});

describe("option parsing", () => {
  it("treats --help as help only in option position and accepts --option=value for text that starts with dashes", async () => {
    const cli = commands();
    const file = join(directory, "pins.json");
    expect(await cli.run(["pin", peer, "--file", file, "--note", "--help"])).toBe(1);
    expect(cli.error()).toContain("Missing value for --note");
    expect(await cli.run(["pin", peer, "--file", file, "--note=--include all agents", "--label=Ferry"])).toBe(0);
    expect(core.parsePinFile(await readFile(file, "utf8")).pins[0]).toMatchObject({ note: "--include all agents", label: "Ferry" });
    expect(await cli.run(["pin", peer, "--file", file, "--help"])).toBe(0);
    expect(cli.output()).toContain("Usage: agent-passport pin");
    expect(await cli.run(["pin", peer, "--file", file, "--note="])).toBe(0);
    expect(await cli.run(["inspect", peer, "--json=yes"])).toBe(1);
    expect(cli.error()).toContain("--json takes no value");
  });
});
