/**
 * dsh-session-doctor — repairs DeepSeek Harness session logs that no longer
 * load or render, and reports on the ones that are merely at risk.
 *
 * Host-only bundle: it registers one tool (`session_doctor`, dry-run first),
 * one slash command (`/session-doctor`), and an optional start-up pass over the
 * configured session root. Every write is preceded by a backup, refused while
 * an active writer owns the artifact, and verified with the harness's own
 * strict loader afterwards.
 *
 * @module dsh-session-doctor
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { defaultSessionRoot, backupRoot } from "./storage.js";
import { repairAll } from "./repair.js";
import { scanAll } from "./scan.js";

export const name = "dsh-session-doctor";
export const inject = ["timer"];

/** Plugin configuration. */
export const Config = z.object({
  sessionRoot: z.string().default("").description("Session artifact root. Empty uses $DSH_HOME/sessions."),
  backupRoot: z.string().default("").description("Directory for pre-repair backups. Empty uses <session root sibling>/session-repair-backups."),
  scanOnStart: z.boolean().default(true).description("Run one repair pass when the plugin mounts."),
  startDelayMs: z.natural().default(6000).description("Delay before the start-up pass, so the harness finishes booting first."),
  autoRepair: z.boolean().default(true).description("Whether the start-up pass may rewrite logs. Off turns every pass into a dry run."),
  quietSeconds: z.natural().default(180).description("Skip a log written more recently than this: an active session owns it."),
  scanIntervalMinutes: z.natural().default(0).description("Repeat every N minutes; 0 disables the periodic pass."),
  maxReportItems: z.natural().default(12).description("How many per-session lines a tool result may contain."),
});

/** One-line title per repair state, so tool output reads like a status list. */
const ACTION_LABEL = {
  repaired: "REPAIRED",
  "would-repair": "WOULD REPAIR",
  none: "healthy",
  skip: "SKIPPED",
  failed: "FAILED",
};

/**
 * Root resolution shared by the tool, the command, and the start-up pass.
 * @param {{sessionRoot?: string}} config - plugin config.
 * @returns {string} absolute session root.
 */
function rootOf(config) {
  const configured = config.sessionRoot?.trim();
  return configured !== undefined && configured.length > 0 ? configured : defaultSessionRoot();
}

/**
 * Resolve repair options from plugin config.
 * @param {object} config - plugin config.
 * @param {{dryRun?: boolean, force?: boolean, ids?: string[]}} [overrides] - per-call overrides.
 * @returns {object} options for {@link repairAll}.
 */
function optionsOf(config, overrides = {}) {
  const root = rootOf(config);
  const backups = config.backupRoot?.trim();
  return {
    dryRun: overrides.dryRun ?? config.autoRepair !== true,
    force: overrides.force === true,
    quietSeconds: config.quietSeconds,
    backups: backups !== undefined && backups.length > 0 ? backups : backupRoot(root),
    ids: overrides.ids,
  };
}

/**
 * Summarize a repair pass as model-readable text.
 * @param {{scanned: number, repaired: number, failed: number, skipped: number, reports: Array<object>}} result - from {@link repairAll}.
 * @param {number} limit - maximum per-session lines.
 * @returns {string} the report body.
 */
function summarize(result, limit) {
  const interesting = result.reports.filter((report) => report.action !== "none");
  const lines = [`Scanned ${result.scanned} session log(s): ${result.repaired} repaired, ${result.failed} failed, ${result.skipped} skipped.`];
  for (const report of interesting.slice(0, limit)) {
    const label = ACTION_LABEL[report.action] ?? report.action;
    const reasons = report.reasons.length > 0 ? ` — ${report.reasons.join("; ")}` : "";
    lines.push(`- ${label} ${report.id}${reasons}`);
    if (report.backup !== null) lines.push(`  backup: ${report.backup}`);
    if (report.skipped !== null && report.action !== "repaired") lines.push(`  note: ${report.skipped}`);
  }
  if (interesting.length > limit) lines.push(`… ${interesting.length - limit} more session(s) not shown.`);
  const notes = [];
  for (const report of result.reports) {
    if (report.validated?.before?.ok === false && report.validated?.after?.ok === true) notes.push(`- ${report.id}: strict loader rejected the log before the repair and accepted it after.`);
  }
  if (notes.length > 0) lines.push("Loader verdicts:", ...notes.slice(0, limit));
  return lines.join("\n");
}

/**
 * Mount the plugin.
 * @param {object} ctx - cordis host context.
 * @param {object} config - validated {@link Config} value.
 */
export function apply(ctx, config) {
  /** Last pass result, so `/session-doctor report` can show it without rescanning. */
  let lastRun = null;

  /**
   * Run one pass and remember it.
   * @param {object} overrides - per-call overrides.
   * @returns {Promise<object>} the pass result.
   */
  async function run(overrides) {
    const result = await repairAll(rootOf(config), optionsOf(config, overrides));
    lastRun = { at: Date.now(), ...result };
    return result;
  }

  ctx.inject(["tools"], (toolCtx) => {
    const dispose = toolCtx.tools.register(defineTool({
      name: "session_doctor",
      description: [
        "Diagnose and repair DeepSeek Harness session logs that fail to load or show no history.",
        "Repairs: a reused llm/retry retryId across policy chains, an open tail turn (closed the way the harness's crash recovery closes it), and a torn Zstandard tail.",
        "Use dryRun first on a live installation; a session whose log was written in the last quietSeconds is skipped unless force is true.",
        "Every rewrite is backed up and verified with the harness's own strict loader.",
      ].join(" "),
      parameters: {
        action: {
          type: "string",
          description: "scan: report only, never writes. repair: scan and fix. Requires a refresh of the affected conversation afterwards.",
          enum: ["scan", "repair"],
        },
        dryRun: {
          type: "boolean",
          description: "report what repair would change without writing. Defaults to true for action=scan and false for action=repair.",
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Restrict the pass to these session ids (the uuid, with or without the session- prefix). Omit for every session.",
        },
        force: {
          type: "boolean",
          description: "Repair even a log written within quietSeconds. Only for a session you know is closed; a live writer would race the rewrite.",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            root: { type: "string" },
            scanned: { type: "number" },
            repaired: { type: "number" },
            failed: { type: "number" },
            skipped: { type: "number" },
            report: { type: "string" },
          },
        },
        render(_args, value) {
          return [{ type: "text", text: value.report }];
        },
      },
      async execute(args) {
        const dryRun = typeof args.dryRun === "boolean" ? args.dryRun : args.action !== "repair";
        const result = await run({ dryRun, force: args.force === true, ids: args.ids });
        return {
          root: result.root,
          scanned: result.scanned,
          repaired: result.repaired,
          failed: result.failed,
          skipped: result.skipped,
          report: `${dryRun ? "Dry run" : "Repair pass"} over ${result.root}\n${summarize(result, config.maxReportItems)}`,
        };
      },
      isConcurrencySafe: false,
    }));
    return () => dispose();
  });

  ctx.inject(["commands"], (commandCtx) => {
    const dispose = commandCtx.commands.register({
      name: "session-doctor",
      description: "Diagnose broken Harness session logs; `/session-doctor repair` fixes them.",
      input: { hint: "scan | repair | report", recordInput: false },
      async handler(invocation) {
        const words = invocation.rawInput.trim().split(/\s+/).filter((word) => word.length > 0);
        const verb = words[0] ?? "scan";
        const force = words.includes("--force");
        if (verb === "report") {
          if (lastRun === null) return { kind: "error", text: "No session-doctor pass has run in this process yet. Run `/session-doctor scan` first." };
          return { kind: "success", text: summarize(lastRun, config.maxReportItems) };
        }
        if (verb !== "scan" && verb !== "repair") return { kind: "error", text: `Unknown argument "${verb}". Use scan, repair, or report.` };
        const result = await run({ dryRun: verb === "scan", force });
        return { kind: result.failed > 0 ? "error" : "success", text: summarize(result, config.maxReportItems) };
      },
    });
    return () => dispose();
  });

  if (config.scanOnStart === true) {
    ctx.inject(["timer"], (timerCtx) => {
      timerCtx.setTimeout(() => {
        run({ dryRun: config.autoRepair !== true }).catch((failure) => {
          ctx.logger?.warn?.(`session-doctor: start-up pass failed: ${String(failure)}`);
        });
      }, config.startDelayMs);
      return () => {};
    });
  }

  if (config.scanIntervalMinutes > 0) {
    ctx.inject(["timer"], (timerCtx) => {
      timerCtx.setInterval(() => {
        run({ dryRun: config.autoRepair !== true }).catch((failure) => {
          ctx.logger?.warn?.(`session-doctor: periodic pass failed: ${String(failure)}`);
        });
      }, config.scanIntervalMinutes * 60 * 1000);
      return () => {};
    });
  }
}
