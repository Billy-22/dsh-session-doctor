/**
 * Diagnosis rules for a decoded DeepSeek Harness session log.
 *
 * Each rule mirrors a check the released V4 loader performs, so a finding here
 * means the harness itself would refuse — or mis-render — the same log. Rules
 * never rewrite: they report what is wrong and what a repair would change.
 *
 * @module dsh-session-doctor/rules
 */

/**
 * Split plaintext log text into its header line and decoded events.
 * @param {string} text - inflated log plaintext.
 * @returns {{header: object, headerLine: string, events: Array<object>}}
 * @throws {Error} when the header line is missing or unparseable.
 */
export function parseLog(text) {
  const lines = text.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("empty or header-less session log");
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch (failure) {
    throw new Error(`the first line is not a JSON session header: ${String(failure)}`);
  }
  const events = [];
  for (const [index, line] of lines.slice(1).entries()) {
    try {
      events.push(JSON.parse(line));
    } catch (failure) {
      throw new Error(`event line ${index + 1} is not JSON: ${String(failure)}`);
    }
  }
  return { header, headerLine: lines[0], events };
}

/**
 * Report whether the header looks like a harness session header.
 * @param {object} header - parsed first line.
 * @returns {string[]} violations, empty when acceptable.
 */
export function headerViolations(header) {
  if (typeof header !== "object" || header === null || Array.isArray(header)) return ["the header line is not a JSON object"];
  const violations = [];
  if (header.type !== "session") violations.push(`header type is ${JSON.stringify(header.type)}, expected "session"`);
  if (!Number.isSafeInteger(header.createdAt) || header.createdAt < 0) violations.push("header createdAt is not a non-negative safe integer");
  if (typeof header.id !== "string" || header.id.length === 0) violations.push("header id is not a non-empty string");
  if (!Number.isSafeInteger(header.delegationDepth) || header.delegationDepth < 0) violations.push("header delegationDepth is not a non-negative safe integer");
  if (typeof header.isSeeded !== "boolean") violations.push("header isSeeded is not a boolean");
  return violations;
}

/** Chain identity of a retry policy: one policy per turn/step/provider/key. */
export function chainKey(data) {
  return JSON.stringify([data.turn, data.step, data.provider, data.policyKey]);
}

/** Coordinates shared by a scheduled retry and its `llm/retry-started` partner. */
export function retrySpanKey(retryId, turn, step) {
  return `${retryId}|${turn}|${step}`;
}

/**
 * Find `llm/retry` chains that reuse a retry id already spent by another chain.
 *
 * The released loader enforces one retry id per policy chain and treats a
 * fresh chain that presents a used id as corruption, so every replay of that
 * log fails. `llm/retry-started` carries no provider and policy key, so a
 * renaming pass has to reach it through `retryId|turn|step`.
 * @param {Array<object>} events - decoded events.
 * @returns {{violations: Array<{seq: number, retryId: string, turn: number, step: number}>,
 *   plan: Map<string, string>}} violations and the span-key → fresh-id rename map
 *   (fresh ids are placeholder markers; the writer substitutes real UUIDs).
 */
export function retryConflicts(events) {
  const owner = new Map();
  const violations = [];
  const plan = new Map();
  for (const event of events) {
    if (event.type !== "llm/retry") continue;
    const data = event.data ?? {};
    const chain = chainKey(data);
    const span = retrySpanKey(data.retryId, data.turn, data.step);
    if (plan.has(span)) continue;
    const holder = owner.get(data.retryId);
    if (holder === undefined) {
      owner.set(data.retryId, chain);
      continue;
    }
    if (holder === chain) continue;
    violations.push({ seq: event.seq, retryId: data.retryId, turn: data.turn, step: data.step });
    plan.set(span, `fresh:${data.retryId}:${data.turn}:${data.step}`);
  }
  return { violations, plan };
}

/**
 * Walk the turn/step lifecycle and collect the open tail, matching the
 * harness's own `ToolCallRecovery` bookkeeping.
 * @param {Array<object>} events - decoded events.
 * @returns {{openTurn: number|null, openStep: number|null, pendingCalls: Array<{callId: string, turn: number, step: number}>,
 *   lastTurn: number|null, turns: number}}
 */
export function walkTurns(events) {
  let openTurn = null;
  let openStep = null;
  let lastTurn = null;
  let turns = 0;
  const pending = new Map();
  for (const event of events) {
    switch (event.type) {
      case "turn/start":
        openTurn = event.data.turn;
        openStep = null;
        pending.clear();
        turns += 1;
        lastTurn = event.data.turn;
        break;
      case "turn/end":
        openTurn = null;
        openStep = null;
        pending.clear();
        break;
      case "step/start":
        openStep = event.data.step;
        break;
      case "step/end":
        openStep = null;
        pending.clear();
        break;
      case "assistant/message":
        for (const block of event.data?.message?.content ?? []) {
          if (block.type === "tool-call") pending.set(block.id, { callId: block.id, turn: event.data.turn, step: event.data.step });
        }
        break;
      case "tool/result": {
        const callId = event.data?.message?.source?.callId;
        const entry = pending.get(callId);
        if (event.surfaceOp === "append" && entry !== undefined && entry.turn === event.data.turn && entry.step === event.data.step) pending.delete(callId);
        break;
      }
      default:
        break;
    }
  }
  return { openTurn, openStep, pendingCalls: [...pending.values()], lastTurn, turns };
}

/**
 * Report sequence gaps in the event prefix.
 * @param {Array<object>} events - decoded events.
 * @returns {Array<string>} violations, empty when the prefix is contiguous.
 */
export function sequenceViolations(events) {
  const violations = [];
  for (const [index, event] of events.entries()) {
    if (event.seq !== index) {
      violations.push(`event ${index} carries seq ${event.seq} (expected ${index})`);
      if (violations.length >= 8) {
        violations.push("…");
        break;
      }
    }
  }
  return violations;
}

/**
 * Count model-visible messages, for reporting how much history a repair rescues.
 * @param {Array<object>} events - decoded events.
 * @returns {{messages: number, user: number, assistant: number, toolResults: number}}
 */
export function contentCounts(events) {
  let user = 0;
  let assistant = 0;
  let toolResults = 0;
  for (const event of events) {
    if (event.type === "user/message") user += 1;
    else if (event.type === "assistant/message") assistant += 1;
    else if (event.type === "tool/result") toolResults += 1;
  }
  return { messages: user + assistant, user, assistant, toolResults };
}

/**
 * Diagnose one decoded log without changing it.
 * @param {object} header - parsed header.
 * @param {Array<object>} events - decoded events.
 * @returns {{findings: Array<{rule: string, detail: string, repairable: boolean}>, openTurn: number|null,
 *   openStep: number|null, pendingCalls: number, renames: number}}
 */
export function diagnose(header, events) {
  const findings = [];
  for (const detail of headerViolations(header)) findings.push({ rule: "header", detail, repairable: false });
  for (const detail of sequenceViolations(events)) findings.push({ rule: "sequence", detail, repairable: false });
  const retry = retryConflicts(events);
  for (const violation of retry.violations) {
    findings.push({
      rule: "retry-chain",
      detail: `llm/retry at seq ${violation.seq} reuses retryId ${violation.retryId} for a new policy chain (turn ${violation.turn} step ${violation.step})`,
      repairable: true,
    });
  }
  const turns = walkTurns(events);
  if (turns.openTurn !== null) {
    findings.push({
      rule: "open-turn",
      detail: `turn ${turns.openTurn}${turns.openStep === null ? "" : ` step ${turns.openStep}`} never closed; the log ends mid-lifecycle, which leaves that conversation unable to replay`,
      repairable: true,
    });
    if (turns.pendingCalls.length > 0) {
      findings.push({
        rule: "pending-tools",
        detail: `${turns.pendingCalls.length} tool call(s) never received a durable result (${turns.pendingCalls.map((call) => call.callId).slice(0, 4).join(", ")}); they are closed with explicit unknown-outcome errors`,
        repairable: true,
      });
    }
  }
  return { findings, openTurn: turns.openTurn, openStep: turns.openStep, pendingCalls: turns.pendingCalls.length, renames: retry.violations.length, turns: turns.turns };
}

/**
 * Build the synthetic closers that balance an open tail turn, mirroring the
 * harness's `interruptedTurnClosers`: error tool results first, then
 * `step/end`, then `turn/end` with reason `interrupted`.
 * @param {Array<object>} events - decoded events ending inside an open turn.
 * @returns {Array<object>} closer events to append.
 */
export function tailClosers(events) {
  const turns = walkTurns(events);
  const last = events.at(-1);
  if (turns.openTurn === null || last === undefined) return [];
  const closers = [];
  const time = last.time;
  let seq = last.seq + 1;
  for (const call of turns.pendingCalls) {
    closers.push({
      type: "tool/result",
      seq: seq++,
      time,
      surfaceOp: "append",
      data: {
        turn: call.turn,
        step: call.step,
        message: {
          id: `interrupted-tool-result-${call.callId}-${seq}`,
          role: "tool",
          toolCallId: call.callId,
          isError: true,
          source: { kind: "tool", callId: call.callId },
          content: [
            {
              type: "text",
              text: "The tool call was interrupted after it was recorded, but no result was durably recorded. Its outcome is unknown. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.",
            },
          ],
        },
        error: { name: "ToolOutcomeUnknownError", code: "TOOL_OUTCOME_UNKNOWN" },
      },
    });
  }
  if (turns.openStep !== null) {
    closers.push({ type: "step/end", seq: seq++, time, data: { turn: turns.openTurn, step: turns.openStep } });
  }
  closers.push({ type: "turn/end", seq: seq++, time, data: { turn: turns.openTurn, reason: { kind: "interrupted" } } });
  return closers;
}
