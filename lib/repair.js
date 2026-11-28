/**
 * The repair engine: diagnose a session log, then repair the defects that only
 * a writer can fix, and verify the result through the harness's own strict
 * loader before it is written back.
 *
 * Design rules that keep this safe to run against live installations:
 *  - a log younger than `quietSeconds` is skipped unless `force` is set, because
 *    an active writer owns the artifact and a rewrite would race it;
 *  - a log whose tail still has unanswered tool calls is never closed: the
 *    repair cannot know those outcomes, and inventing them would corrupt the
 *    conversation;
 *  - the rewrite is validated twice (planned bytes, then re-read bytes) and
 *    refused when the harness still rejects the result;
 *  - a backup is taken before any rewrite.
 *
 * @module dsh-session-doctor/repair
 */
import crypto from "node:crypto";
import { readLog, writeLog, backupLog, ageSeconds, listLogs, defaultSessionRoot, backupRoot } from "./storage.js";
import { diagnose, retryConflicts, retrySpanKey, sequenceViolations, tailClosers } from "./rules.js";

/**
 * Load the harness's own validation modules.
 *
 * They are only importable inside the running harness (its two-anchor module
 * interception resolves `@deepseek-ai/*` from the installation). Outside it,
 * `null` means "validate structurally only" — the standalone CLI still refuses
 * the defects whose semantics are unambiguous.
 * @returns {Promise<{catalog: object|null, format: object|null, session: object|null}>}
 */
export async function loadHarnessValidators() {
  try {
    const [catalog, format, session] = await Promise.all([
      import("@deepseek-ai/dsh-session-format-catalog"),
      import("@deepseek-ai/dsh-session-format-v3-to-v4"),
      import("@deepseek-ai/dsh-session"),
    ]);
    return { catalog, format, session };
  } catch {
    return { catalog: null, format: null, session: null };
  }
}

/**
 * Validate a decoded log with the harness's strict loader when it is available.
 * @param {{catalog: object|null, format: object|null, session: object|null}} validators - from {@link loadHarnessValidators}.
 * @param {object} header - parsed header.
 * @param {Array<object>} events - decoded events.
 * @returns {{ok: boolean, detail: string}} the verdict.
 */
export function validateWithHarness(validators, header, events) {
  const { catalog, format, session } = validators;
  if (catalog === null || format === null || session === null) return { ok: false, detail: "harness validators unavailable (running outside a DSH host)" };
  try {
    const restore = catalog.sessionFormatCatalog.createRestore(header, { recovery: "strict", validation: "transformed" });
    for (const event of events) restore.decodeRow(event);
    format.assertReleasedV4Relationships(restore.finish(), session.KNOWN_SESSION_EVENT_TYPES);
    return { ok: true, detail: "strict loader accepted the log" };
  } catch (failure) {
    return { ok: false, detail: failure instanceof Error ? failure.message : String(failure) };
  }
}

/**
 * Apply the retry-id renames planned by {@link diagnose}.
 *
 * `llm/retry` carries the policy coordinates; `llm/retry-started` carries only
 * `retryId`, `turn`, `step`, so both are matched on the span key.
 * @param {Array<object>} events - decoded events, mutated in place.
 * @param {Map<string, string>} plan - span key → replacement marker.
 * @returns {{renames: number, ids: Map<string, string>}} count and marker → real id map.
 */
function applyRenames(events, plan) {
  const ids = new Map();
  let renames = 0;
  for (const event of events) {
    if (event.type !== "llm/retry" && event.type !== "llm/retry-started") continue;
    const data = event.data ?? {};
    const span = retrySpanKey(data.retryId, data.turn, data.step);
    if (!plan.has(span)) continue;
    let replacement = ids.get(span);
    if (replacement === undefined) {
      replacement = crypto.randomUUID();
      ids.set(span, replacement);
      renames += 1;
    }
    data.retryId = replacement;
  }
  return { renames, ids };
}

/**
 * Plan a repair for one decoded log without touching the file.
 * @param {{header: object, events: Array<object>, tornStart: number|null, error: string|null}} decoded - from {@link readLog}.
 * @returns {{action: string, reasons: Array<string>, events: Array<object>, renames: number, closers: number, blocked: string|null}}
 */
export function planRepair(decoded) {
  const reasons = [];
  if (decoded.error !== null) return { action: "skip", reasons: [decoded.error], events: [], renames: 0, closers: 0, blocked: decoded.error };
  if (decoded.header === null) return { action: "skip", reasons: ["no header"], events: [], renames: 0, closers: 0, blocked: "no header" };
  const events = decoded.events.map((event) => structuredClone(event));
  const report = diagnose(decoded.header, decoded.events);
  const renamed = applyRenames(events, retryConflicts(decoded.events).plan);
  if (renamed.renames > 0) reasons.push(`${renamed.renames} llm/retry chain(s) reused an id already spent by another chain`);
  if (decoded.tornStart !== null) reasons.push(`torn Zstandard tail at byte ${decoded.tornStart} (compressed artifact cut mid-frame)`);
  const closers = report.openTurn === null ? [] : tailClosers(decoded.events);
  if (report.openTurn !== null) {
    reasons.push(report.pendingCalls > 0
      ? `turn ${report.openTurn} never closed and ${report.pendingCalls} tool call(s) have no durable result`
      : `turn ${report.openTurn} never closed`);
  }
  events.push(...closers.map((closer) => structuredClone(closer)));
  const gaps = sequenceViolations(events);
  if (gaps.length > 0) return { action: "skip", reasons: [...reasons, ...gaps], events: [], renames: 0, closers: 0, blocked: `sequence is not contiguous: ${gaps[0]}` };
  if (reasons.length === 0 && decoded.tornStart === null) return { action: "none", reasons: ["already healthy"], events: [], renames: 0, closers: 0, blocked: null };
  return {
    action: "repair",
    reasons,
    events,
    renames: renamed.renames,
    closers: closers.length,
    writtenHeader: decoded.headerLine,
    blocked: null,
  };
}

/**
 * Repair one artifact.
 * @param {{path: string, project: string, dirId: string, compressed: boolean}} artifact - artifact descriptor.
 * @param {{
 *   dryRun?: boolean, force?: boolean, quietSeconds?: number,
 *   backups?: string, validators?: object, limit?: number
 * }} options - behaviour switches.
 * @returns {Promise<object>} a per-artifact report.
 */
export async function repairArtifact(artifact, options = {}) {
  const quietSeconds = options.quietSeconds ?? 180;
  const report = {
    path: artifact.path,
    project: artifact.project,
    id: artifact.dirId,
    action: "none",
    reasons: [],
    renames: 0,
    closers: 0,
    backup: null,
    bytesBefore: 0,
    bytesAfter: 0,
    messages: 0,
    validated: null,
    skipped: null,
  };
  if (!artifact.compressed) {
    report.action = "skip";
    report.reasons = ["plaintext log"];
    report.skipped = "plaintext logs are not rewritten by this version";
    return report;
  }
  const age = ageSeconds(artifact.path);
  if (age < quietSeconds && options.force !== true) {
    report.action = "skip";
    report.reasons = [`written ${Math.round(age)}s ago`];
    report.skipped = `log written ${Math.round(age)}s ago; an active session owns it (pass force to override)`;
    return report;
  }
  const decoded = readLog(artifact, { limit: options.limit });
  report.bytesBefore = decoded.bytes;
  report.id = decoded.header?.id ?? artifact.dirId;
  const plan = planRepair(decoded);
  report.action = plan.action;
  report.reasons = plan.reasons;
  if (plan.action === "skip") {
    report.skipped = plan.blocked;
    return report;
  }
  const validators = options.validators ?? (await loadHarnessValidators());
  const pre = validateWithHarness(validators, decoded.header, decoded.events);
  const post = plan.action === "repair" ? validateWithHarness(validators, decoded.header, plan.events) : pre;
  report.validated = { before: pre, after: post };
  if (plan.action === "repair" && validators.catalog !== null && post.ok === false) {
    report.skipped = `repair refused: the harness still rejects the repaired log (${post.detail})`;
    report.action = "skip";
    return report;
  }
  if (plan.action === "none") return report;
  report.renames = plan.renames;
  report.closers = plan.closers;
  if (options.dryRun === true) {
    report.action = "would-repair";
    return report;
  }
  const backups = options.backups ?? backupRoot(defaultSessionRoot());
  report.backup = backupLog(artifact, backups);
  const written = writeLog(artifact, decoded.headerLine, plan.events);
  report.bytesAfter = written.bytes;
  const reread = readLog(artifact, { limit: options.limit });
  const verified = validateWithHarness(validators, reread.header, reread.events);
  if (validators.catalog !== null && !verified.ok) {
    report.action = "failed";
    report.skipped = `rewritten log failed verification: ${verified.detail}`;
    return report;
  }
  report.action = "repaired";
  return report;
}

/**
 * Scan and repair every artifact under a session root.
 * @param {string} [root] - session root.
 * @param {object} [options] - behaviour switches forwarded to {@link repairArtifact},
 *   plus `ids` (restrict to these session ids).
 * @returns {Promise<{root: string, scanned: number, reports: Array<object>,
 *   repaired: number, failed: number, skipped: number}>}
 */
export async function repairAll(root = defaultSessionRoot(), options = {}) {
  const artifacts = listLogs(root);
  const wanted = Array.isArray(options.ids) && options.ids.length > 0 ? new Set(options.ids) : null;
  const reports = [];
  for (const artifact of artifacts) {
    if (wanted !== null && !wanted.has(artifact.dirId.replace(/^session-/, "")) && !wanted.has(artifact.dirId)) continue;
    try {
      reports.push(await repairArtifact(artifact, options));
    } catch (failure) {
      reports.push({
        path: artifact.path,
        project: artifact.project,
        id: artifact.dirId,
        action: "failed",
        reasons: [failure instanceof Error ? failure.message : String(failure)],
        renames: 0,
        closers: 0,
        backup: null,
        bytesBefore: 0,
        bytesAfter: 0,
        messages: 0,
        validated: null,
        skipped: failure instanceof Error ? failure.message : String(failure),
      });
    }
  }
  const repaired = reports.filter((report) => report.action === "repaired").length;
  const failed = reports.filter((report) => report.action === "failed").length;
  const skipped = reports.filter((report) => report.action === "skip").length;
  return { root, scanned: reports.length, reports, repaired, failed, skipped };
}
