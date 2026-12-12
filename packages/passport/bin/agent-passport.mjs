#!/usr/bin/env node
import { open, readFile, writeFile, rename, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = {
  inspect: "inspect <url> [--json]\nInspect a peer without loading it. Exit 1 for refused or changed peers.\nExamples:\n  agent-passport inspect https://peer.example/agents/transit\n  agent-passport inspect http://127.0.0.1:8080/transit --json",
  pin: "pin <url> --file <path> [--label <text>] [--reviewed-by <text>] [--note <text>]\nCreate or replace a reviewed pin. Refused peers cannot be pinned.\nWrite a value that starts with dashes as --note=<text>.\nExamples:\n  agent-passport pin https://peer.example/agents/transit --file passports.json --label Transit\n  agent-passport pin https://peer.example/agents/transit --file passports.json --reviewed-by Publisher --note Reviewed",
  check: "check --file <path> [--network <url> ...] [--json]\nInspect every pinned peer, or only the pinned peers named with --network (repeatable). Exit 0 only when every checked peer is verified.\nExamples:\n  agent-passport check --file passports.json\n  agent-passport check --file passports.json --network https://peer.example/agents/transit --json",
};

/** Human-readable lines for one report: verdict, summary, failed and flagged checks, changes. */
function describe(report, fallback) {
  const lines = [`${report.verdict} ${report.networkUrl ?? fallback}: ${report.summary}`];
  for (const c of report.checks) {
    if (c.status === "fail") lines.push(`  x ${c.title}: ${c.detail}`);
    else if (c.status === "warn") lines.push(`  ! ${c.title}: ${c.detail}`);
  }
  for (const change of report.pin.changes) lines.push(`  ~ ${change.kind}: ${change.detail}`);
  return lines.join("\n") + "\n";
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The process id recorded in a pin-file lock, and whether that process still runs. */
async function lockHolder(lock) {
  let text;
  try { text = await readFile(lock, "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return { gone: true }; throw error; }
  const first = text.split("\n", 1)[0];
  // A holder writes its process id right after creating the lock, so a lock without one yet
  // belongs to a command that is starting.
  if (!/^[1-9]\d*$/.test(first)) return { pid: null, running: true };
  const pid = Number(first);
  try { process.kill(pid, 0); return { pid, running: true }; }
  catch (error) { return { pid, running: error?.code !== "ESRCH" }; }
}

/**
 * Run `work` while holding an exclusive lock on `file`, so concurrent pin commands cannot
 * read the same pins and each replace the file with only their own change.
 * The lock is a sibling file created with O_EXCL that records the owner's process id and a
 * random token. Only its owner removes it: a lock left by a process that no longer runs is
 * reported, not taken over, because no file system offers an atomic check-and-remove and two
 * commands recovering it at once could both end up holding it.
 */
async function withFileLock(file, timeoutMs, work) {
  const lock = `${file}.lock`;
  const mine = `${process.pid}\n${randomUUID()}\n`;
  const deadline = Date.now() + timeoutMs;
  for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
    let handle;
    try { handle = await open(lock, "wx", 0o600); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
    if (handle) {
      try { await handle.writeFile(mine); await handle.close(); }
      catch (error) { await handle.close().catch(() => {}); await rm(lock, { force: true }); throw error; }
      break;
    }
    const holder = await lockHolder(lock);
    if (holder.gone) continue;
    if (!holder.running) throw new Error(`${lock} was left by process ${holder.pid}, which is no longer running. If no pin command is running, remove it and pin again.`);
    if (Date.now() >= deadline) throw new Error(`${file} is locked by another pin command (process ${holder.pid ?? "unknown"}). If none is running, remove ${lock}.`);
    await sleep(delay);
  }
  try { return await work(); }
  finally {
    // Remove the lock only while it is still this command's own.
    if (await readFile(lock, "utf8").catch(() => null) === mine) await rm(lock, { force: true });
  }
}

/**
 * Exercise command behaviour with the real core and local files.
 * @param {string[]} argv
 * @param {{ api?: typeof import("../src/index.js"), stdout?: (text: string) => void, stderr?: (text: string) => void, lockTimeoutMs?: number }} [options]
 */
export async function runCli(argv, { api, stdout = text => process.stdout.write(text), stderr = text => process.stderr.write(text), lockTimeoutMs = 30_000 } = {}) {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    stdout("Usage: agent-passport <inspect|pin|check>\nUse <command> --help for options.\nExamples:\n  agent-passport inspect https://peer.example/transit\n  agent-passport check --file passports.json\n");
    return 0;
  }
  if (!Object.hasOwn(usage, command)) { stderr(`Unknown command ${command}. Use agent-passport --help.\n`); return 1; }
  try {
    const flags = new Map();
    const positional = [];
    const networks = [];
    const allowed = command === "pin" ? ["--file", "--label", "--reviewed-by", "--note"] : command === "check" ? ["--file", "--json", "--network"] : ["--json"];
    // Options and their values: "--name value", or "--name=value" for a value that itself starts
    // with dashes. A separate word that starts with "--" is an option, never a value, so help is
    // recognised only in option position.
    for (let i = 0; i < args.length; i++) {
      const word = args[i];
      if (!word.startsWith("-")) { positional.push(word); continue; }
      if (word === "--help" || word === "-h") { stdout(`Usage: agent-passport ${usage[command]}\n`); return 0; }
      const equals = word.startsWith("--") ? word.indexOf("=") : -1;
      const arg = equals > 0 ? word.slice(0, equals) : word;
      const inline = equals > 0 ? word.slice(equals + 1) : undefined;
      if (!allowed.includes(arg)) throw new Error(`Unknown option ${arg}.`);
      if (arg === "--json") {
        if (inline !== undefined) throw new Error("--json takes no value.");
        if (flags.has(arg)) throw new Error(`Repeated option ${arg}.`);
        flags.set(arg, true);
        continue;
      }
      if (arg !== "--network" && flags.has(arg)) throw new Error(`Repeated option ${arg}.`);
      const value = inline ?? args[++i];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) throw new Error(`Missing value for ${arg}.`);
      if (arg === "--network") networks.push(value);
      else flags.set(arg, value);
    }
    if (positional.length !== (command === "check" ? 0 : 1)) throw new Error(command === "check" ? "check takes no URL argument." : "Supply exactly one peer URL.");
    const file = flags.get("--file");
    if (command !== "inspect" && !file) throw new Error("Missing required --file <path>.");
    const core = api ?? await import("../dist/index.js");
    if (command === "inspect") {
      const report = await core.inspectPeer(positional[0]);
      stdout(flags.has("--json") ? JSON.stringify(report, null, 2) + "\n" : describe(report, positional[0]));
      return report.verdict === "refused" || report.verdict === "changed" ? 1 : 0;
    }
    if (command === "pin") {
      const report = await core.inspectPeer(positional[0]);
      if (report.verdict === "refused") throw new Error(`Refusing to pin ${positional[0]}: ${report.checks.filter(c => c.status === "fail").map(c => `${c.code}: ${c.detail}`).join("; ")}`);
      const pin = core.createPin(report, { label: flags.get("--label"), reviewedBy: flags.get("--reviewed-by"), note: flags.get("--note") });
      // Read, merge and replace under one lock, after the inspection, so the merge starts from
      // the file as it is now and no concurrent pin command's change is lost.
      await withFileLock(file, lockTimeoutMs, async () => {
        let pins;
        try { pins = core.parsePinFile(await readFile(file, "utf8")); }
        catch (error) {
          if (error?.code === "ENOENT") pins = { version: 1, pins: [] };
          else throw error;
        }
        const previous = core.findPin(pins, pin.network);
        pins.pins = pins.pins.filter(p => p !== previous);
        pins.pins.push(pin);
        const temporary = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, core.serializePinFile(pins), { encoding: "utf8", flag: "wx", mode: 0o600 });
          await rename(temporary, file);
        } finally {
          await rm(temporary, { force: true });
        }
      });
      stdout(`Pinned ${pin.network} in ${file}\n`);
      return 0;
    }
    const pins = core.parsePinFile(await readFile(file, "utf8"));
    const selected = networks.length
      ? networks.map((url) => {
          const pin = core.findPin(pins, url);
          if (!pin) throw new Error(`${url} is not pinned in ${file}.`);
          return pin;
        })
      : pins.pins;
    const reports = [];
    for (const pin of selected) reports.push(await core.inspectPeer(pin.network, { pins }));
    stdout(flags.has("--json") ? JSON.stringify(reports, null, 2) + "\n" : reports.map(r => describe(r, r.input)).join(""));
    return reports.every(r => r.verdict === "verified") ? 0 : 1;
  } catch (error) {
    stderr(`${error instanceof Error ? error.message : String(error)}\nUsage: agent-passport ${usage[command]}\n`);
    return 1;
  }
}

// Compare real paths: an installed bin is a symlink, and import.meta.url names its target.
function isMain() {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}
if (isMain()) process.exitCode = await runCli(process.argv.slice(2));
