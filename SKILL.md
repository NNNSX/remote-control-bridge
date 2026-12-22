---
name: remote-control-bridge
description: Use the existing user-authorized Remote Control Bridge (loopback 127.0.0.1:8877, single merged service) for remote SSH session status, read-only host monitoring, remote command jobs, and file upload/download on a training/GPU server. Trigger whenever a task mentions the remote server, the training server, GPU status, remote training progress, remote logs, checkpoints, /data0 paths, the bridge, port 8877, or moving files to/from the server. Never use direct ssh/scp/sftp or hand-written curl/PowerShell HTTP calls to the bridge; always use the bundled Node client script.
---

# Remote Control Bridge

Skill manifest for the loopback-only Remote Control Bridge. The bridge owns the SSH session and all remote permissions; the agent must never create a second SSH connection.

## Service ownership (since 2026-12-07)

The bridge service lives in THIS skill. The former three services (bridge-api 8877 / sessiond 8879 / bridge-control 8878) are MERGED into one process:

- `node/sessiond.mjs` — THE single loopback service on port 8877: static web workspace, public `/api/v1/*` (Origin/Sec-Fetch-Site/Content-Type guarded), internal `/internal/v1/*` (session-key guarded), SSH/SFTP sessions, optional tus uploads (off by default); the authorization control plane runs in-process via `node/lib/control-plane.mjs` (grants persisted in `node-data/control_grants.json`, file unchanged)
- `node/node_modules/` — dependencies (ssh2, @tus/server, tus-js-client), installed via `npm install` in `node/`; not tracked in the repo
- `node-data/` — sessiond.key, control_signing.key, control_grants.json, known_hosts, credentials.v1.json, credential_vault.key (Linux/macOS), cockpit.token (auth material; never print contents; credentials.v1.json holds encrypted saved passwords — Windows DPAPI or Linux/macOS AES-256-GCM local key — metadata routes exist, blob routes do not)
- `assets/` — web workspace static files served at `http://127.0.0.1:8877`
- `node/cockpit-cli.mjs` — human-only interactive Terminal Cockpit (TTY-gated, no `--password` flag) for headless/SSH workflows without a desktop browser; agents must NEVER invoke it
- `node/bridge-api.mjs`, `node/bridge-control.mjs`, `node/lib/control-client.mjs` were removed by the merge; do not recreate them

Runtime: Node.js >= 20 (a standalone install or any recent `node` on PATH works; verified on v26).

Start / stop / status (from the skill root):

```text
node node\manage-services-node.mjs status Server --data-dir <skill-root>\node-data
node node\manage-services-node.mjs start  Server --data-dir <skill-root>\node-data
node node\manage-services-node.mjs stop   Server --data-dir <skill-root>\node-data
```

Always pass `--data-dir <skill-root>\node-data` explicitly (it is also the default, but be explicit anyway). The single port defaults to 8877; override with `--port <n>`. SSH key authentication (`auth_method: "key"` connections) is DISABLED by default; enable only deliberately with `--enable-ssh-key-auth` or `RCB_ENABLE_SSH_KEY_AUTH=1` — never enable it just to work around a connect failure. Service output appends to `node-data/node-server.stderr.log` and `node-data/node-server.stdout.log`.

**Starting services from the agent sandbox (WMI rule)**: the agent shell kills its own process tree when a command ends, so services started directly die with it. Start them detached via WMI. The skill root is all-ASCII on purpose (no Chinese chars in the path), so a plain ASCII `.ps1` works:

```powershell
$node = '<node.exe>'
$mjs  = '<skill-root>\node\manage-services-node.mjs'
$data = '<skill-root>\node-data'
$cmdLine = '"{0}" "{1}" start Server --data-dir "{2}"' -f $node, $mjs, $data
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmdLine }
```

Run it with `powershell -NoProfile -ExecutionPolicy Bypass -File <script.ps1>`; expect `ReturnValue: 0` and a PID. The service then runs as an orphan under WmiPrvSE and survives shell exits. Note: the manage process stays alive as the service's console anchor, so never wait on a WMI-started `start` command — submit it and move on. Restart procedure = `stop Server` via a direct Bash call (it exits quickly), then `start Server` via WMI only. `start-services.cmd` in the skill root is the idempotent direct start for interactive/Startup use — its console is the anchor, so closing that window stops the bridge.

Backups of this skill live OUTSIDE it, in a backups root of your choosing (one timestamped directory per change, each with a BACKUP.md). Do not create `backups/` inside the skill.

## SSH session lifecycle (hard rule)

- The SSH session is created ONLY by the user through the web workspace at `http://127.0.0.1:8877` or the human-only interactive terminal cockpit (`node node/cockpit-cli.mjs`, strictly TTY-gated). Passwords are never stored in plaintext: with the cockpit's opt-in remember-password checkbox (off by default), a successful connect stores an encrypted copy in `node-data/credentials.v1.json` (Windows DPAPI `CurrentUser` on Windows; `AES-256-GCM` + `HKDF-SHA256` using a `0600` local key `node-data/credential_vault.key` bound to machine ID, UID, and target host on Linux/macOS); only the web/terminal cockpit can then reconnect a saved host in one click (reconnect chips / reconnect-all after a drop or restart). The agent must never attempt to establish, self-connect, re-create, or request reconnect of an SSH session, must never invoke `node/cockpit-cli.mjs` (or its `rcb` shortcut), must not touch `/api/v1/credentials*` or `/internal/v1/*`, and must not modify remote `authorized_keys`. Neither DPAPI nor a local `0600` key protects against malware running as the same OS user — that boundary is documented, not assumed away.
- Session creation, credential, and host-key-trust routes additionally require the cockpit token (`node-data/cockpit.token`). Un-bootstrapped browsers show a one-click authorization button that pops an OS-native confirmation dialog (Windows MessageBox / Linux zenity / macOS osascript) with a 6-digit verification code — clicking **Allow** binds the browser automatically without copying any file. On headless hosts without a desktop, the user approves the 6-digit code via `rcb approve <code>` (or `manage-services-node.mjs Token open`). Binding is a human-only action that must never involve the agent (never invoke `cockpit-cli.mjs`, `approve`, or read `node-data/`). Token rotation is a USER decision: `Token status` is safe to run (no secrets), but never run `Token rotate` without the user explicitly asking — it logs out every browser until they re-authorize.
- The session lives inside the single merged service process (port 8877): ANY restart of the service — or losing the SSH transport — drops the SSH session. After such a loss, ask the user to reconnect on the web page, then verify with `status`.
- If the client cannot reach the bridge: run `node node\manage-services-node.mjs status Server --data-dir <skill-root>\node-data`, and if it reports stopped, `start Server` (via the WMI pattern above) — this skill OWNS the service, so starting it is local service management, not a client bypass. Only if the service is healthy but no Agent-authorized session exists, ask the user to reconnect at `http://127.0.0.1:8877`.
- Before restarting the service, troubleshooting 403/unreachable errors, or working across multiple connected hosts, read `PLAYBOOK.md` §3–§4 (failure triage, multi-host routing, restart discipline).

## Runtime boundary

- Use only the existing bridge at `http://127.0.0.1:8877`.
- Do not run `ssh`, `scp`, `sftp`, or a new bridge service from the sandbox.
- Do not hand-write `curl`, PowerShell `Invoke-RestMethod`, or ad-hoc HTTP calls. Use the bundled client, always by ABSOLUTE path (parallel shell calls share cwd state; a relative path breaks when the cwd moves):

```text
node <skill-root>\scripts\bridge-client.mjs <operation> ...
```

- In git-bash, prefix remote `/data0/...` paths with `MSYS_NO_PATHCONV=1` so MSYS does not rewrite them as Windows paths.
- If the bridge is unreachable or reports no Agent access, follow the recovery flow in *SSH session lifecycle*; never hand-write HTTP calls to work around the client.
- Never put passwords, private keys, tokens, cookies, or remote runtime state in output or files.

## Client usage

```text
node <skill-root>\scripts\bridge-client.mjs status
node <skill-root>\scripts\bridge-client.mjs sessions
node <skill-root>\scripts\bridge-client.mjs run --command "hostname; nvidia-smi --query-gpu=index,utilization.gpu,memory.used --format=csv,noheader" --timeout-seconds 30
node <skill-root>\scripts\bridge-client.mjs proxy status|open|close
node <skill-root>\scripts\bridge-client.mjs run --proxy --command "pip install some-package" --timeout-seconds 120
node <skill-root>\scripts\bridge-client.mjs wait --job-id <job-id>
node <skill-root>\scripts\bridge-client.mjs cancel --job-id <job-id>
node <skill-root>\scripts\bridge-client.mjs ls --path /data0/some/dir
node <skill-root>\scripts\bridge-client.mjs tail --path /data0/some/log.txt --lines 50
node <skill-root>\scripts\bridge-client.mjs preview --path /absolute-or-bridge-relative-path
node <skill-root>\scripts\bridge-client.mjs upload --local <local-file> --remote /data0/.../file
node <skill-root>\scripts\bridge-client.mjs download --remote /data0/.../file --local <local-file>
node <skill-root>\scripts\bridge-client.mjs upload  --dir --local <local-dir>  --remote /data0/.../dir [--exclude '*.log'] [--dry-run]
node <skill-root>\scripts\bridge-client.mjs download --dir --remote /data0/.../dir --local <local-dir> [--on-conflict update|overwrite|skip]
```

`run` = submit + wait in one call — prefer it for short read-only commands. `--session <id-prefix>` targets a specific session when several hosts are connected (default routes to the newest Agent-authorized session). Upload/download of remote state are MUTATING operations: follow the mutating-work rules first.

SOCKS reverse proxy: `run`/`submit --proxy` opens an SSH-reverse-forwarded SOCKS5 listener on the remote loopback and injects `ALL_PROXY/HTTP_PROXY/HTTPS_PROXY/PIP_PROXY=socks5h://127.0.0.1:<port>` into that job only — DNS resolves on the local machine, so a host without outbound internet can `pip install`, `git` push/pull, or complete token-based account logins through this machine's network. `proxy status|open|close` manages the forward manually (open is idempotent). The forward stays open after the job — always run `proxy close` when done: the listener is unauthenticated and on multi-user hosts other local users could use the tunnel. Python tooling on the remote needs PySocks/socksio for `socks5h://`; big files/datasets do NOT go through the tunnel — transfer them with `upload`/`download`. Details: `PLAYBOOK.md` §4–§5.

Transfer behavior (since 2026-12-07, requires the transfer-upgrade service build): transfers run on raw `node:http` requests (no undici 300s timeout) through the server's SFTP pipelined engine (32 KiB chunks x 24 concurrency) — roughly 3-6x faster than the old stop-and-wait path on 30-50 ms RTT links (~6 MB/s upload vs ~1 MB/s stock). Uploads and downloads are resumable by default: uploads track a deterministic upload id and a remote `.rcb-part-<id>` file (offset re-probed via upload-status; `--no-resume` disables); downloads keep a local `<file>.rcbpart` sidecar and issue an HTTP `Range` request on retry. Transient failures auto-retry (default 3, `--retries N`, backoff 2/4/8 s) with offset re-probe; fatal errors (401/403/404, ENOSPC/EACCES/ENOENT, size mismatch) fail immediately. Interrupting (Ctrl-C) keeps resumable parts and exits 130 — rerun the same command to continue. `--verify` compares local sha256 against remote `sha256sum` (Linux remotes; one run job per file). Batch mode (`--dir`) walks the source tree recursively, mirrors the structure into the target, supports `--parallel 1-6` (default 3), `--on-conflict update|overwrite|skip` (default update: transfer when size or mtime differs), repeatable `--exclude <glob>`, and `--dry-run`. Uploads preserve the local mtime on the remote file; downloads apply the remote mtime locally. Before transferring large files (> 50 MiB), directories (`--dir`), datasets, or handling transfer errors/retries, read `PLAYBOOK.md` §1–§2 and §5 (decision tree, hard limits, exit codes, quick fixes).

Client output behavior: `wait`/`run` are silent while polling (stderr heartbeat at most every 5 s) and print ONE compact terminal summary (status, exit status, one-line command, stdout/stderr truncated head+tail, default 12,000 chars stdout / 2,000 stderr with `stdout_truncated`/`stderr_truncated` flags). `submit` prints only `{job_id, terminal_id, status}`. Optional flags: `--full` (raw JSON once), `--max-chars N`, `--max-wait S` (default 1800, 0 = unlimited), `--quiet`. Terminal states include `timeout`/`timed_out` — treat them as incomplete, not as success. Do not poll raw job JSON by hand; it echoes the command and duplicates stdout.

## Windows / Git Bash shell traps (read before scripting)

- Parallel Bash tool calls share cwd state: always invoke `bridge-client.mjs` (and any helper) by absolute path.
- PowerShell 5.1 reads no-BOM UTF-8 `.ps1` as GBK: keep `.ps1` files ASCII (or save with UTF-8 BOM, or construct non-ASCII characters via `[char]` codepoints). For nested quoting (remote python -c etc.), write a command file and run it instead of inline quotes.
- Remote `tr '\r' '\n'` before grep/tail on tqdm progress logs, or carriage returns break line matching.

## Read-only monitoring workflow

1. `status` to confirm the bridge and active session.
2. `submit --command "..." --timeout-seconds N` for a short, read-only remote command; save the `job_id`.
3. `wait --job-id <id>` until a terminal state is returned. Do not treat `queued` or `running` as a result.
4. Report the command timestamp, terminal status, and only the relevant output. Preserve uncertainty when a parser or command failed.

Keep the REMOTE output small too — client truncation is a safety net, not a license to dump: prefer `grep -c`, `tail -n 20`, `head -c`, `find ... | wc -l`, `awk` aggregation; never `cat` whole logs; use the exact interpreter path recorded for the remote project instead of assuming `python` is on `PATH`.

## Mutating work

- Monitoring, log inspection, checkpoint hashing, GPU/process inspection, and bounded file listing are read-only.
- Do not stop, restart, reconfigure, overwrite, delete, upload, or modify remote state unless the user explicitly requests that exact change and its effect has been explained.
- Before source, training, evaluation, dependency, or server-configuration changes, follow your project’s backup rules first. The bridge does not replace those rules.
- Do not cancel a remote job merely because local observation stopped. Cancel only on explicit authorization.
- See `PLAYBOOK.md` §4 for the approval matrix (safe auto-actions vs actions requiring explicit user confirmation).

### Remote stop / cleanup safety (hard rules)

- Never match processes for killing by a raw path substring: the kill command's own shell contains those paths and will terminate itself mid-script.
- Collect target PIDs with a read-only listing first, then kill explicit PID numbers; sweep leftovers with self-safe patterns such as `pgrep -f "[t]rain_x.py"` (the bracket prevents self-match).
- Verify processes are gone and GPU memory is released BEFORE `rm -rf` of any run directory.
- For deletions, count matching files first, assert the expected count, delete, then re-count; abort on any mismatch.

## Output discipline

Always distinguish:

- bridge/session availability;
- job submission versus job completion;
- command failure versus empty output;
- remote log evidence versus an independently evaluated metric.

Keep a single tool output under roughly 10 KB; persist larger detail remotely and summarize. For training/evaluation results, state which metric definitions were used and whether values come from a training log or an independent evaluation run. Never present a failed parser as a successful status read.
