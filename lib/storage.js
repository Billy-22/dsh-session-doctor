/**
 * Filesystem access for session artifacts: discovery, atomic rewrite, and
 * backups.
 *
 * The layout mirrors the JSONL backend: `<root>/<project-key>/<encoded-id>/session.v4.jsonl.zstd`.
 * The library never guesses the root — callers pass the persistence root they
 * composed, and the harness default is `$DSH_HOME/sessions`.
 *
 * @module dsh-session-doctor/storage
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateLog, inflateLog } from "./zstd.js";
import { parseLog } from "./rules.js";

/** Artifact base name of a session log, as the JSONL backend writes it. */
export const LOG_BASENAME = "session.v4.jsonl.zstd";
/** Plaintext variant, for a composition configured with `compression: none`. */
export const PLAIN_BASENAME = "session.v4.jsonl";

/**
 * Resolve the default session root (`$DSH_HOME/sessions`).
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @returns {string} absolute directory.
 */
export function defaultSessionRoot(env = process.env) {
  const home = env.DSH_HOME?.trim();
  const base = home !== undefined && home.length > 0 ? home : path.join(os.homedir(), ".dsh");
  return path.join(base, "sessions");
}

/**
 * Resolve the directory used for repair backups.
 * @param {string} sessionRoot - configured session root.
 * @param {string} [override] - explicit backup directory.
 * @returns {string} absolute directory.
 */
export function backupRoot(sessionRoot, override) {
  if (typeof override === "string" && override.trim().length > 0) return path.resolve(override);
  return path.join(path.dirname(sessionRoot), "session-repair-backups");
}

/**
 * List every session artifact under a root.
 * @param {string} root - session root directory.
 * @returns {Array<{path: string, project: string, dirId: string, compressed: boolean}>} artifacts.
 */
export function listLogs(root) {
  const found = [];
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const projectDir = path.join(root, project.name);
    let sessions;
    try {
      sessions = fs.readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const sessionDir = path.join(projectDir, session.name);
      for (const [basename, compressed] of [[LOG_BASENAME, true], [PLAIN_BASENAME, false]]) {
        const candidate = path.join(sessionDir, basename);
        try {
          if (fs.statSync(candidate).isFile()) found.push({ path: candidate, project: project.name, dirId: session.name, compressed });
        } catch {
          /* not this encoding */
        }
      }
    }
  }
  return found;
}

/**
 * Read and decode one artifact.
 *
 * A torn physical tail yields the committed prefix: every complete frame is
 * decoded and handed back with `tornStart` set, so the caller can rewrite the
 * artifact without the fragment.
 * @param {{path: string, compressed: boolean}} artifact - artifact descriptor.
 * @param {{limit?: number}} [options] - plaintext ceiling.
 * @returns {{header: object|null, headerLine: string, events: Array<object>, text: string,
 *   spans: Array<{start: number, end: number}>, tornStart: number|null, bytes: number, error: string|null}}
 */
export function readLog(artifact, options = {}) {
  const bytes = fs.readFileSync(artifact.path);
  if (!artifact.compressed) {
    const text = bytes.toString("utf8");
    const parsed = parseLog(text);
    return { ...parsed, text, spans: [], tornStart: null, bytes: bytes.length, error: null };
  }
  const inflated = inflateLog(bytes, options.limit);
  if (inflated.text === null) {
    return {
      header: null,
      headerLine: "",
      events: [],
      text: "",
      spans: inflated.spans,
      tornStart: inflated.tornStart,
      bytes: bytes.length,
      error: inflated.error ?? "the log has no complete frame",
    };
  }
  const parsed = parseLog(inflated.text);
  return { ...parsed, text: inflated.text, spans: inflated.spans, tornStart: inflated.tornStart, bytes: bytes.length, error: null };
}

/**
 * Copy an artifact into the backup directory before any rewrite.
 * @param {{path: string, project: string, dirId: string}} artifact - artifact descriptor.
 * @param {string} backups - backup root directory.
 * @param {string} [stamp] - file-name suffix; defaults to a timestamp.
 * @returns {string} the backup path.
 */
export function backupLog(artifact, backups, stamp) {
  const suffix = stamp ?? `.bak-${Date.now()}`;
  const target = path.join(backups, artifact.project, artifact.dirId);
  fs.mkdirSync(target, { recursive: true });
  const destination = path.join(target, path.basename(artifact.path) + suffix);
  fs.copyFileSync(artifact.path, destination);
  return destination;
}

/**
 * Atomically replace one artifact with freshly encoded bytes.
 * @param {{path: string, compressed: boolean}} artifact - artifact descriptor.
 * @param {string} headerLine - header line to write.
 * @param {Array<object>} events - events to write.
 * @returns {{bytes: number}} written size.
 */
export function writeLog(artifact, headerLine, events) {
  const payload = artifact.compressed
    ? deflateLog(headerLine, events)
    : Buffer.from(headerLine + "\n" + events.map((event) => JSON.stringify(event) + "\n").join(""), "utf8");
  const temp = `${artifact.path}.doctor-${process.pid}.tmp`;
  fs.writeFileSync(temp, payload);
  try {
    fs.renameSync(temp, artifact.path);
  } catch (failure) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* best effort */
    }
    throw failure;
  }
  return { bytes: payload.length };
}

/**
 * Read the artifact's modification age in seconds.
 * @param {string} file - path.
 * @returns {number} seconds since the last write, or `Infinity` when unknown.
 */
export function ageSeconds(file) {
  try {
    return (Date.now() - fs.statSync(file).mtimeMs) / 1000;
  } catch {
    return Infinity;
  }
}
