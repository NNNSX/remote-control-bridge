# Remote Control Bridge — Operational Playbook

> Last verified against code: 2026-12-08
> Companion to `SKILL.md`. Read `SKILL.md` first for CLI syntax, WMI startup, and hard security rules; read THIS playbook before large/batch transfers, multi-host operations, or failure triage.

## 1. Transfer Decision Tree & Hard Limits

Decision table — pick by size, file count, and interruptibility:

| Scenario | Action | Before you start |
| --- | --- | --- |
| Single file < 50 MiB | `upload`/`download` direct | Nothing special |
| Single large file (checkpoint, model weight) | direct (add `--verify` for final checkpoints) | Estimate time from the rate table below; report it to the user |
| Small/medium directory (< ~2k files) | `--dir` (+ `--dry-run` first) | Review the dry-run plan |
| Larger directory (2k–20k files) | `--dir --parallel 3` in sub-batches | `--dry-run`; warn: latency-bound, ~0.2–0.3 s/file |
| Huge dataset (> 20k files or depth > 16) | Do NOT `--dir` the whole tree — walk truncates at 20k | Split into < 20k sub-batches, or ask the user about remote-side `tar` packing first (check remote free space) |

Hard limits at a glance (2026-12-08):

- **Paths**: POSIX slashes only; `..`, `\`, NUL rejected; sensitive segments (`.ssh`, `.git`, `.env*`) blocked. Relative paths anchor at `$HOME`; POSIX absolute paths (`/data0/...`) pass straight through to SFTP. Uploads auto-create parent dirs (needs write permission); downloads/reads fail with "No such file" if the path is missing.
- **Directory walk**: max 20,000 files, depth 16, symlinks skipped; over the cap it warns `remote walk truncated` and proceeds with the partial list.
- **Concurrency**: `--parallel` 1–6 (default 3); the server pools 4 SFTP channels per session — more workers queue.
- **Stalls and parts**: 60 s of zero progress aborts a transfer (client auto-retries); remote `.rcb-part-*` files are kept 7 days for upload resume; local `.rcbpart` sidecars < 50 MiB are discarded on interrupt, ≥ 50 MiB kept.
- **Measured rates** (remote host over a 30-50 ms RTT link, while training jobs run): upload ~6.5 MB/s, download ~2.9 MB/s; many-small-files is latency-bound at ~0.2–0.3 s/file. Estimate duration BEFORE starting big jobs and report it.
- Huge datasets: native tar-stream mode does not exist yet. For > 20k small files, split sub-batches, or (with user approval) pack remotely with `tar` and transfer as one resumable file, then clean the temp archive per `SKILL.md` deletion rules.

## 2. Transfer Execution: Resume, Verify, Retries, Exit Codes

- **Resume is on by default.** After any interruption, rerun the SAME command — it continues from the server-tracked offset (upload) or the local `.rcbpart` + Range request (download). Changed source (size/mtime) invalidates old parts automatically. Use `--no-resume` only for throwaway targets where a fresh start is cleaner.
- **Conflict policy (`--dir`)**: default `update` (transfers when size differs, or the source mtime is newer by ≥ 1 s; mtime preserved both directions — rolling back a same-size older file needs `overwrite`), `overwrite` always transfers, `skip` never touches existing targets. Always `--dry-run` first on real data.
- **`--verify` discipline**: on for critical single large files (final checkpoints, delivered archives). OFF for multi-file `--dir` runs — each file spawns a remote `sha256sum` job, slow on busy training hosts and it competes with training IO.
- **Retry boundary**: network errors, stalls, 408/409/5xx auto-retry 3× (2/4/8 s backoff, offset re-probed). 400/401/403/404, `ENOSPC`/`EACCES`/`ENOENT`, size mismatch fail immediately — do not retry these; diagnose.
- **Exit code contract**: `0` success; `1` failed or batch partially failed or wait timeout — always read the stdout JSON (`failures[]`, `wait_timeout`) before acting; `2` usage error — fix the arguments, do not retry as-is; `130` interrupted — parts are kept, rerun the same command to resume.

## 3. Failure Triage & Recovery

| Signal | Meaning | Action |
| --- | --- | --- |
| `HTTP 403: no Agent-authorized SSH session...` | Service is HEALTHY; no authorized session exists (after restart, or Agent toggle off) | WAITING STATE — never restart the service. Ask the user to reconnect at `http://127.0.0.1:8877` or re-enable Agent |
| `401 cockpit_token_required` | This browser has not been authorized yet (fresh browser profile, cleared localStorage, or a recent `Token rotate`) | User action only: click **One-click authorize** in the cockpit (pops an OS-native Allow dialog), or approve the 6-digit code via `rcb approve <code>` / `manage-services-node.mjs Token open` (agents never run it, read, or relay the token). Binding persists across restarts |
| `bridge unavailable` / `ECONNREFUSED` | Service process down | `manage-services-node.mjs status`; if `stopped`, start via WMI per `SKILL.md`, then user reconnects |
| Transfer retries exhausted (transient) | Link hiccup mid-stream | Check for partial progress, rerun the same command (resumes); if it keeps breaking, lower `--parallel` or split the job |
| Fatal transfer error (`ENOSPC`/`EACCES`/`ENOENT`/400/size mismatch) | Real constraint hit | Stop; read-only diagnostics first (remote disk space, path, permissions), then report |

## 4. Multi-Host Routing & Restart Discipline

- Always run `sessions` first; with two hosts online pass `--session <id-prefix>` explicitly on every command. Session prefixes CHANGE after any restart/reconnect — re-derive them, never reuse remembered prefixes.
- Restarting the service drops ALL host sessions at once (saved-password hosts reconnect in one click from the cockpit's saved-host chips or reconnect-all; session id prefixes still change) and invalidates every session id. Never restart to fix a single-host issue — check the triage table above first.
- Approval matrix:
  - **Just do it**: read-only queries (status/ls/tail/preview/run of read-only commands), `--dry-run`, `proxy status`, `proxy close`, WMI start when `status` already confirms `stopped`.
  - **Explain impact, get approval first**: uploads/downloads that write remote/local data, overwriting existing files, `proxy open` / `run --proxy` / `submit --proxy` (opens an unauthenticated SOCKS listener on the remote loopback — close it right after), service stop/restart, remote packing/cleanup, stopping training processes.
  - **Never**: direct `ssh`/`scp`/`sftp`, hand-written HTTP bypassing the client, reading or listing anything under `node-data/`, killing processes by name substring, invoking `node/cockpit-cli.mjs` / `rcb`, calling `/api/v1/credentials*` or initiating saved-password reconnects (reconnect is human-cockpit-only via browser or interactive TTY; the agent never sees or triggers stored credentials).

## 5. Symptom → Cause → Fix

| Symptom | Cause | Fix |
| --- | --- | --- |
| `path must be a safe relative POSIX path` | Git Bash rewrote a leading-slash argument into a Windows path | Retry with `MSYS_NO_PATHCONV=1` prefix |
| `403 no Agent-authorized SSH session` | Not connected / Agent toggle off / stale `--session` prefix after reconnect | Run `sessions`; ask user to reconnect; never restart |
| `remote walk truncated at 20000 files` | Directory over the walk cap | Sub-batch < 20k, or approved remote `tar` packing |
| `download --dir` → `remote directory not found` | Remote path typo or missing (download does not auto-create) | `ls` the parent first |
| `--exclude 'logs/'` misses `sub/logs/a.txt` | Trailing `/` matches only the top-level prefix | Use `--exclude '**/logs/**'` |
| `--dir --verify` extremely slow | One remote `sha256sum` job per file | Drop `--verify`; verify only key files individually |
| Batch of thousands of small files far slower than bandwidth math | Per-file RTT latency dominates (~0.2–0.3 s each) | `--parallel 3–4`, sub-batch, or approved packing |
| Leftover `.rcbpart` / `.rcbpart.meta` after interrupt | ≥ 50 MiB parts kept on purpose | Rerun the same command to resume, or add `--no-resume` to start over |
| `--proxy` job fails with "Missing dependencies for SOCKS support" | Remote Python stack lacks PySocks/socksio (curl/git work natively without it) | Upload the wheels and `pip install --no-index`; or stick to curl/git for proxied access |
| Proxied site unreachable while the local browser reaches it | The tunnel dials from the local machine via raw TCP and ignores the Windows system proxy | Enable TUN mode on the local VPN/proxy client for those sites |
| Proxy CONNECT refused for a target you expected to work | Target resolved to loopback/private/link-local/NAT64 ranges | Working as designed (SSRF guard) — only public internet destinations are dialable |

## 6. Maintenance Rules

- Size cap: keep this file under ~150 lines (hard ceiling 180). Over that means implementation detail or SKILL.md duplication crept in — cut, do not append.
- Sync triggers: changed `bridge-client.mjs` (retry rules, exit codes, defaults, exclude semantics, proxy commands) → re-check §2 and §5. Changed `sessiond.mjs` (walk cap, pool size, path rules, part retention, proxy lifecycle) → re-check §1 and §5. New transfer mode (e.g. future tar stream) or a significant rate change → update §1 decision tree and the verified date. Service architecture / WMI / CLI basics changes go to `SKILL.md` only.
- The "Last verified against code" line records only dates confirmed by measurement or review — no changelog.
