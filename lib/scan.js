/**
 * Read-only scanning: the answer to "which sessions are broken right now, and
 * why" without writing a single byte.
 *
 * @module dsh-session-doctor/scan
 */
import { listLogs, readLog, ageSeconds, defaultSessionRoot } from "./storage.js";
import { diagnose, contentCounts } from "./rules.js";
import { loadHarnessValidators, validateWithHarness } from "./repair.js";

/**
 * Inspect one artifact.
 * @param {{path: string, project: string, dirId: string, compressed: boolean}} artifact - descriptor.
 * @param {object} [validators] - from {@link loadHarnessValidators}; loaded on demand when omitted.
 * @returns {Promise<object>} a read-only report.
 */
export async function inspectArtifact(artifact, validators) {
  const report = {
    path: artifact.path,
    project: artifact.project,
    id: artifact.dirId,
    state: null,
    healthy: null,
    error: null,
    findings: [],
    messages: 0,
    turns: 0,
    openTurn: null,
    pendingCalls: 0,
    renames: 0,
    tornTail: null,
    ageSeconds: Math.round(ageSeconds(artifact.path)),
    harnessVerdict: null,
  };
  let decoded;
  try {
    decoded = readLog(artifact);
  } catch (failure) {
    report.state = "broken";
    report.healthy = false;
    report.error = failure instanceof Error ? failure.message : String(failure);
    return report;
  }
  if (decoded.error !== null) {
    report.state = "broken";
    report.healthy = false;
    report.error = decoded.error;
    return report;
  }
  report.id = decoded.header?.id ?? artifact.dirId;
  report.tornTail = decoded.tornStart;
  const diagnosis = diagnose(decoded.header, decoded.events);
  report.findings = [...diagnosis.findings];
  if (decoded.tornStart !== null) {
    report.findings.push({
      rule: "torn-tail",
      detail: `the compressed artifact ends mid-frame at byte ${decoded.tornStart}; ${decoded.events.length} committed event(s) survive`,
      repairable: true,
    });
  }
  report.openTurn = diagnosis.openTurn;
  report.pendingCalls = diagnosis.pendingCalls;
  report.renames = diagnosis.renames;
  report.turns = diagnosis.turns;
  report.messages = contentCounts(decoded.events).messages;
  const resolved = validators ?? (await loadHarnessValidators());
  const verdict = validateWithHarness(resolved, decoded.header, decoded.events);
  report.harnessVerdict = verdict;
  // A loadable log that the harness rejects is broken; one with pending findings
  // but no harness verdict (validators unavailable) is merely undecided.
  if (verdict.ok) report.state = "healthy";
  else if (resolved.catalog === null || resolved.format === null || resolved.session === null) report.state = "undecided";
  else report.state = "broken";
  report.healthy = report.state === "healthy" ? true : (report.state === "undecided" ? null : false);
  return report;
}

/**
 * Inspect every artifact under a root.
 * @param {string} [root] - session root.
 * @param {{ids?: string[], validators?: object}} [options] - restrict to these session ids,
 *   and/or pass validators already loaded from an installation.
 * @returns {Promise<{root: string, scanned: number, healthy: number, broken: number, unknown: number, reports: Array<object>}>}
 */
export async function scanAll(root = defaultSessionRoot(), options = {}) {
  const artifacts = listLogs(root);
  const wanted = Array.isArray(options.ids) && options.ids.length > 0 ? new Set(options.ids) : null;
  const validators = options.validators ?? (await loadHarnessValidators());
  const reports = [];
  for (const artifact of artifacts) {
    if (wanted !== null && !wanted.has(artifact.dirId) && !wanted.has(artifact.dirId.replace(/^session-/, ""))) continue;
    reports.push(await inspectArtifact(artifact, validators));
  }
  return {
    root,
    scanned: reports.length,
    healthy: reports.filter((report) => report.healthy === true).length,
    broken: reports.filter((report) => report.healthy === false).length,
    unknown: reports.filter((report) => report.healthy === null).length,
    reports,
  };
}
