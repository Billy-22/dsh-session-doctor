# dsh-session-doctor

[简体中文](README.md)

A DeepSeek Harness bundle that finds conversations which no longer load — and repairs them.

Session logs are the only source of truth in DSH. When a log stops satisfying the loader's
relationships, the conversation can still exist on disk but nothing renders: the sidebar row
opens empty, or a subagent's history never appears. `dsh-session-doctor` scans the session
root, names the defect, and rewrites the log so the harness accepts it again.

## What it repairs

| Defect | Symptom | Repair |
| --- | --- | --- |
| **Reused `retryId` across policy chains** | Loader throws `llm/retry must keep one retryId per policy chain`; the conversation never renders | Gives each chain a fresh id, renaming its `llm/retry` **and** the matching `llm/retry-started` |
| **Open tail turn** | The log ends mid-turn, so the transcript cannot replay | Appends the closers the harness's own crash recovery would append (`step/end`, `turn/end` with reason `interrupted`, plus "outcome unknown" results for unanswered tool calls) |
| **Torn Zstandard tail** | The artifact ends mid-frame | Keeps every committed frame, drops the fragment, re-encodes cleanly |

It also detects and reports — without touching — plaintext logs, non-contiguous sequence
numbers, and malformed headers.

## What it never does

- **Never invents tool outcomes.** If a tail turn still has unanswered tool calls, the repair
  adds the harness's "outcome unknown" result events rather than pretending the calls failed or
  succeeded; if the plan cannot be validated, it refuses the whole rewrite.
- **Never races a live session.** A log written within `quietSeconds` (default 180) is skipped
  unless you pass `force`.
- **Never writes without a backup.** Every rewrite copies the artifact into
  `<session root sibling>/session-repair-backups/` first.
- **Never trusts itself.** The rewritten bytes are re-read and handed to the harness's own strict
  loader (`createRestore` → `decodeRow` → `assertReleasedV4Relationships`); a repair that the
  loader still rejects is reported as failed instead of being written.

## Install

**From GitHub** (both the market and the CLI accept the `github:` prefix; no npm package needed):

```
dsh plugin --profile desktop add github:Billy-22/dsh-session-doctor
```

**From the release tarball** (same result, skips git):

```
dsh plugin --profile desktop add -w https://github.com/Billy-22/dsh-session-doctor/releases/latest/download/dsh-session-doctor-0.1.1.tgz
```

`plugin_manager install_bundle` pointed at the package directory also works while developing. This
bundle ships its own `cordis.patch.yml`, so the profile's `cordis.patch.yml` gains **no** row —
`dsh-session-doctor` appearing in `dsh.profile.bundles` is what says it installed. The config shape
it inserts is:

```yaml
- insert:
    - id: session-doctor
      name: dsh-session-doctor
      config:
        scanOnStart: true
        autoRepair: true
        quietSeconds: 180
```

## Use

**Automatically.** On mount it runs one pass after `startDelayMs`, and again every
`scanIntervalMinutes` if you set that above zero. Defaults: start-up pass on, repairs allowed,
once.

**From a conversation.** The `session_doctor` tool:

```
session_doctor action=scan
session_doctor action=repair ids=["session-bf156a5f-…"]
session_doctor action=repair force=true          # only for a session you know is closed
```

**From a command.** `/session-doctor scan`, `/session-doctor repair`, `/session-doctor report`
(the last repeats the previous pass’s summary without rescanning).

**From a terminal.** The package ships a standalone CLI that works with or without the app:

```bash
npx dsh-session-doctor scan
npx dsh-session-doctor repair --dry-run
npx dsh-session-doctor repair --id bf156a5f-… --backups ./backups
```

Set `DSH_INSTALL_DIR` to the installation's `dsh/node_modules/@deepseek-ai/dsh` directory and the
CLI validates with the real harness loader instead of structural checks only.

## Config

| Key | Default | Meaning |
| --- | --- | --- |
| `sessionRoot` | `$DSH_HOME/sessions` | Where session artifacts live |
| `backupRoot` | sibling of the session root | Where pre-repair copies go |
| `scanOnStart` | `true` | Run a pass when the plugin mounts |
| `startDelayMs` | `6000` | Wait before that pass, so the harness finishes booting |
| `autoRepair` | `true` | Whether passes may write; `false` turns them into dry runs |
| `quietSeconds` | `180` | Skip logs written more recently than this |
| `scanIntervalMinutes` | `0` | Repeat every N minutes; `0` disables |
| `maxReportItems` | `12` | Per-session lines in one tool result |

## After a repair

A repaired conversation must be reopened to replay the rewritten log — refresh the affected
conversation in the GUI, or start a new session with it. A repair never edits an already-open
conversation's in-memory state.

## Limits

- Rewriting a log that a live writer owns is unsafe; `force` is your explicit override, and the
  plugin will not do it on its own.
- Plaintext (`compression: none`) logs are diagnosed but not rewritten in this version.
- The `retryId` leak this plugin repairs is caused by `dsh-unlimited-retry` ≤ 3.1.0; 3.2.0 and
  later clear the id at every step boundary. Repairing logs fixes the past; upgrading that plugin
  fixes the future.

## License

MIT
