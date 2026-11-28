#!/usr/bin/env node
/**
 * Standalone CLI: diagnose and repair Harness session logs without starting the
 * desktop app.
 *
 * Outside the harness the `@deepseek-ai/*` validators are unavailable, so the
 * CLI falls back to structural validation and says so. When `DSH_INSTALL_DIR`
 * points at an installation's `dsh` directory, the CLI imports the harness
 * modules from disk and validates exactly as the app would.
 *
 * @module dsh-session-doctor/bin
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { defaultSessionRoot, backupRoot } from "../lib/storage.js";

const USAGE = `dsh-session-doctor — repair DeepSeek Harness session logs

Usage:
  dsh-session-doctor scan    [--root <dir>] [--json]
  dsh-session-doctor repair  [--root <dir>] [--dry-run] [--force] [--id <uuid>]… [--backups <dir>] [--json]
  dsh-session-doctor --help

Options:
  --root <dir>      Session artifact root (default: $DSH_HOME/sessions).
  --backups <dir>   Backup directory (default: <root sibling>/session-repair-backups).
  --id <uuid>       Restrict to one session; repeatable.
  --dry-run         Report planned repairs without writing.
  --force           Repair even a log written within the quiet window.
  --quiet <seconds> Quiet window in seconds (default 180).
  --json            Machine-readable output.
`;

/**
 * Parse argv into a command and options.
 * @param {string[]} argv - arguments after the executable.
 * @returns {{verb: string, options: object, json: boolean}} parsed request.
 */
function parseArguments(argv) {
  const options = { ids: [] };
  let verb = "scan";
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    switch (argument) {
      case "scan":
      case "repair":
        verb = argument;
        break;
      case "--help":
      case "-h":
        verb = "help";
        break;
      case "--json":
        json = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--force":
        options.force = true;
        break;
      case "--root":
        options.root = argv[++index];
        break;
      case "--backups":
        options.backups = argv[++index];
        break;
      case "--id":
        options.ids.push(argv[++index]);
        break;
      case "--quiet":
        options.quietSeconds = Number(argv[++index]);
        break;
      default:
        throw new Error(`unknown argument "${argument}"`);
    }
  }
  return { verb, options, json };
}

/**
 * Import the harness validators from an installation directory when one is known.
 * @param {string | undefined} installDir - `DSH_INSTALL_DIR` (`…/dsh/node_modules/@deepseek-ai/dsh`).
 * @returns {Promise<object | undefined>} validators, or undefined when unavailable.
 */
async function validatorsFromInstall(installDir) {
  if (typeof installDir !== "string" || installDir.length === 0) return undefined;
  const base = path.resolve(installDir, "..");
  const load = async (packageName) => {
    const entry = path.join(base, packageName, "lib", "index.js");
    if (!fs.existsSync(entry)) throw new Error(`missing ${entry}`);
    return import(pathToFileURL(entry).href);
  };
  try {
    const [catalog, format, session] = await Promise.all([
      load("dsh-session-format-catalog"),
      load("dsh-session-format-v3-to-v4"),
      load("dsh-session"),
    ]);
    return { catalog, format, session };
  } catch (failure) {
    process.stderr.write(`warning: harness validators unavailable (${failure instanceof Error ? failure.message : String(failure)}); validating structurally only\n`);
    return undefined;
  }
}

/** Human-readable one-line summary of a scan report. */
function describeScan(report) {
  if (report.healthy === true) return `ok        ${report.id}  ${report.messages} msg  ${report.turns} turn(s)`;
  const label = report.healthy === null ? "UNDECIDED" : "BROKEN   ";
  const why = report.error !== null
    ? report.error
    : report.findings.map((finding) => `${finding.rule}: ${finding.detail}`).join(" | ") || report.harnessVerdict?.detail || "no diagnosis";
  return `${label} ${report.id}  ${why}`;
}

/** Human-readable one-line summary of a repair report. */
function describeRepair(report) {
  const reasons = report.reasons.join("; ");
  return `${report.action.toUpperCase().padEnd(12)}${report.id}  ${reasons}`;
}

async function main() {
  let parsed;
  try {
    parsed = parseArguments(process.argv.slice(2));
  } catch (failure) {
    process.stderr.write(`${failure instanceof Error ? failure.message : String(failure)}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (parsed.verb === "help") {
    process.stdout.write(USAGE);
    return;
  }
  const root = parsed.options.root ?? defaultSessionRoot();
  const { scanAll } = await import("../lib/scan.js");
  const { repairAll } = await import("../lib/repair.js");
  const validators = await validatorsFromInstall(process.env.DSH_INSTALL_DIR);
  const base = { root, ...parsed.options, validators };
  const result = parsed.verb === "scan"
    ? await scanAll(root, { ids: parsed.options.ids, validators })
    : await repairAll(root, {
      ...base,
      dryRun: parsed.options.dryRun === true,
      backups: parsed.options.backups ?? backupRoot(root),
    });
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (parsed.verb === "scan") {
    process.stdout.write(`root: ${result.root}\nscanned ${result.scanned}: ${result.healthy} healthy, ${result.broken} broken, ${result.unknown} undecided\n\n`);
    for (const report of result.reports) process.stdout.write(`${describeScan(report)}\n`);
    return;
  }
  process.stdout.write(`root: ${result.root}\nscanned ${result.scanned}: ${result.repaired} repaired, ${result.failed} failed, ${result.skipped} skipped\n\n`);
  for (const report of result.reports.filter((item) => item.action !== "none")) {
    process.stdout.write(`${describeRepair(report)}\n`);
    if (report.backup !== null) process.stdout.write(`          backup: ${report.backup}\n`);
  }
  if (result.failed > 0) process.exitCode = 1;
}

await main().catch((failure) => {
  process.stderr.write(`${failure instanceof Error ? failure.stack ?? failure.message : String(failure)}\n`);
  process.exitCode = 1;
});
