# Remote Control Bridge

English | [简体中文](README.zh-CN.md) | [Changelog (v1.2.1)](CHANGELOG.md)

Let local AI agents (Codex, Qoder, or any CLI tool) monitor servers, run commands, and transfer files over plain SSH, without installing anything on the remote machine.

Most setups make you either install a daemon on the server (which needs matching OS libraries, often wants root, and fails on shared or locked-down hosts) or hand the agent your SSH keys. Remote Control Bridge runs as one local Node.js process on your machine (**Windows / Linux / macOS**) with no native dependencies. To the server, it is just an ordinary SSH/SFTP client.

You log in once through the local browser cockpit (`http://127.0.0.1:8877`) — or through the human-only interactive SSH terminal cockpit (`node node/cockpit-cli.mjs` / `rcb`) on headless machines — and turn on an Agent switch for each host you want to share. From there, the agent only calls a small local CLI script. It never sees a password or private key, cannot open its own SSH connections, and cannot even see hosts you left off.

What it covers:

- Works on any server you can SSH into — nothing to install on the remote, and nothing to clean up later.
- Runs natively on **Windows, Linux, and macOS** with both a **Web Cockpit** and a **Headless SSH Terminal Cockpit (`cockpit-cli.mjs`)**.
- **One-click OS-native browser authorization**: first-time browser binding pops a native OS confirmation dialog (Windows `MessageBox` / Linux `zenity` / macOS dialog) with a 6-digit verification code — click **Allow** once and never hunt for token files (headless fallback: `rcb approve <code>`).
- Transfers large files and directories over pipelined, resumable SFTP (~6 MB/s upload on 30–50 ms links, with optional SHA-256 verify and no HTTP timeouts).
- Lets offline servers borrow your internet for `pip install`, `git push`, or logins via a single `--proxy` flag.
- Keeps command output compact and exit codes predictable so noisy remote logs don't choke agent terminals.
- Optionally saves encrypted passwords locally (**Windows DPAPI**; **Linux / macOS `AES-256-GCM` + `HKDF-SHA256`** bound to machine ID & UID) so you can reconnect dropped or restarted hosts in one click from the browser or terminal.
- Enforces path rules, session cookies, and per-host grants on the server side (audited over 27+ review rounds, with honest security limits documented below).

## Architecture

One Node.js process listening on `127.0.0.1:8877` only (IPv4 loopback):

```
Browser Cockpit (/)      Terminal Cockpit (TTY)      Local Agent (CLI)
  │ /api/v1                │ /internal/v1              │ /api/v1/agent/*
  │ Origin/CSRF + token    │ x-session-key + TTY gate  │ per-host grants
  ▼                        ▼                           ▼
┌────────────────────────────────────────────────────────────────────┐
│                    sessiond.mjs (port 8877)                        │
│  static cockpit · OS-native pairing · public/internal API ·        │
│  cross-platform credential vault · in-process auth control plane   │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ ssh2 (single client per host)
                                   ▼
                      SSH/SFTP servers (any host)
```

- **Web Cockpit** (`/`): light single-screen dashboard — per-host GPU/CPU/memory status, connect drawer, one-click OS-native authorization banner, reconnect chips, and agent toggle.
- **Terminal Cockpit** (`node/cockpit-cli.mjs`): human-only interactive SSH TUI/CLI for headless servers (TTY-gated, hidden password input, TOFU fingerprint confirmation, `rcb reconnect all`, `rcb approve`).
- **Public API** (`/api/v1`): `Origin`/`Sec-Fetch-Site`/`Content-Type` guarded, route-whitelisted.
- **Internal API** (`/internal/v1`): shared-key guarded (`node-data/sessiond.key`, never leaves the machine).
- **Control plane** (`node/lib/control-plane.mjs`): in-process grant store for per-host agent authorization (`node-data/control_grants.json`).

## Transfer features

- **Pipelined SFTP engine** (`node/lib/sftp-pipelined.mjs`): concurrent sliding-window reads/writes (32 KiB × 24 in flight), offset-addressed, ~6 MB/s upload / ~3 MB/s download over a 30–50 ms RTT link — vs ~1 MB/s with ssh2's stock stop-and-wait streams.
- **Resumable by default**: deterministic upload ids + atomic remote `.rcb-part-*` files (7-day retention), local `.rcbpart` sidecars + HTTP `Range` for downloads.
- **Retry with backoff**: transient errors auto-retry (2/4/8 s, offset re-probed); fatal errors (auth, ENOSPC, ENOENT…) fail fast.
- **Batch mode**: `--dir` recursive sync with `--parallel`, `--on-conflict update|overwrite|skip`, `--exclude` globs, `--dry-run`, mtime preservation, aggregated failure report.
- **Integrity**: `--verify` compares local sha256 against remote `sha256sum`.
- **Stall guards**: 60 s no-progress watchdogs on both ends; `requestTimeout = 0` so multi-hour transfers are never cut by HTTP defaults.

## Quick start

Requirements: Node.js >= 20 (developed/verified on v26), **Windows / Linux / macOS** host, remote can be any SSH server.

```bash
# Install dependencies (all platforms)
cd node && npm install && cd ..

# Windows: interactive start (or the WMI pattern in SKILL.md for agent sandboxes)
start-services.cmd

# Linux / macOS: start the local bridge service (or manage via systemd --user / launchd)
node node/manage-services-node.mjs start Server --data-dir ./node-data

# Optional (Linux / macOS): install the `rcb` shortcut for the terminal cockpit
ln -sf "$(pwd)/node/cockpit-cli.mjs" ~/.local/bin/rcb
```

`start-services.cmd` runs the service in that console on Windows; closing the window stops the bridge (keep it minimized, or use WMI / `systemd --user` / `launchd` for background operation).

Open `http://127.0.0.1:8877`. On first use, simply click **"One-click authorize this browser"** and click **Allow** in the OS-native confirmation dialog (Windows MessageBox / Linux `zenity` / macOS dialog) after checking the 6-digit verification code — **no hunting for files or copying tokens**. On headless hosts without a desktop, approve the 6-digit code with `rcb approve <code>` (or `node node/manage-services-node.mjs Token open`). The binding persists across restarts and reboots; run `Token rotate` anytime to un-bind all browsers. Passwords are never saved in plaintext. If you check "Remember password" (off by default), an encrypted copy is stored locally (Windows DPAPI `CurrentUser` on Windows; `AES-256-GCM` + `HKDF-SHA256` with a `0600` local key bound to machine ID and UID on Linux/macOS) so you can reconnect in one click after a drop or restart; leave it unchecked if you prefer re-entering passwords on restart.

**Headless / SSH Terminal Cockpit**: when no desktop browser is available over SSH, run `node node/cockpit-cli.mjs` (or symlink it as `rcb`) in an interactive terminal to connect with hidden password input & TOFU fingerprint checks, reconnect all saved hosts (`rcb reconnect all`), toggle Agent authorization, and inspect GPU status. It enforces a real interactive TTY, rejects `--password` CLI arguments, and must never be invoked by agents or non-interactive scripts.

Then drive everything through the bundled client:

```bash
node scripts/bridge-client.mjs status
node scripts/bridge-client.mjs run --command "hostname; nvidia-smi --query-gpu=index,utilization.gpu,memory.used --format=csv,noheader" --timeout-seconds 30
node scripts/bridge-client.mjs run --proxy --command "pip install some-package" --timeout-seconds 120   # offline host borrows this machine's internet
node scripts/bridge-client.mjs upload  --local big-model.pt --remote /data0/runs/big-model.pt --verify
node scripts/bridge-client.mjs download --dir --remote /data0/runs/out --local ./out --exclude '*.log' --dry-run
```

Exit codes: `0` success · `1` failure (read stdout JSON) · `2` usage error · `130` interrupted (parts kept, rerun to resume).

## Security model

- Loopback-only bind; no credentials in the repo or on disk except `node-data/` (git-ignored, machine-local). Opt-in saved passwords are encrypted at rest in `node-data/credentials.v1.json` (Windows DPAPI `CurrentUser` on Windows; `AES-256-GCM` + `HKDF-SHA256` with `0600` `node-data/credential_vault.key` bound to machine ID, UID, and target on Linux/macOS) and used only when you reconnect from the browser cockpit — never exposed to the bundled client or the agent API. Password reconnect, session creation, and credential management additionally require the cockpit token (`node-data/cockpit.token`, stored inside your user profile), so other local processes and other OS users cannot trigger them even with forged browser headers. Two honest limits: malware running as the same OS user can read both the token and the service/vault keys (and is out of scope — it already owns the machine), and everything else on the public API (status polling, agent routes) is reachable by any local process by design.
- The agent can only act through the client and only on hosts where the user enabled the agent toggle.
- Remote paths are validated (`safeRelative`): no `..`, no backslashes, no `.ssh`/`.git`/`.env*`, no NUL. Relative paths anchor at `$HOME`; POSIX absolute paths pass through.
- Session-scoped mutations arriving over the key-free public API (Agent toggle, session close) additionally require the browser's `HttpOnly` recovery cookie for that session — a local process cannot flip the Agent switch on a host the user never enabled it for, and agent-disabled hosts are absent from the session listing.
- Browser authorization uses one-click OS-native confirmation dialogs (`node/lib/cockpit-pairing.mjs`) or TTY-gated terminal approval (`rcb approve <code>`) with a 6-digit verification code, one-time token claim, 90-second TTL, and a 10-second denial cooldown (`HTTP 429`).
- The terminal cockpit (`node/cockpit-cli.mjs`) strictly requires an interactive human TTY (`stdin.isTTY && stdout.isTTY`), rejects `--password` CLI flags, and must never be invoked by AI agents.
- SSH key authentication is disabled by default; the bridge only connects with passwords entered in the browser or interactive terminal cockpit unless started with `--enable-ssh-key-auth` (or `RCB_ENABLE_SSH_KEY_AUTH=1`).
- The SOCKS reverse proxy dials public internet targets from the local machine only (loopback/private/link-local/NAT64 ranges are refused) and DNS resolves locally; its remote listener is unauthenticated, so close it with `proxy close` right after use on shared hosts.
- Blocking rules for agents live in [SKILL.md](SKILL.md) (hard rules: never direct ssh/scp/sftp, never read `node-data/`, never bypass the client) and [PLAYBOOK.md](PLAYBOOK.md) (approval matrix, failure triage, transfer decision tree).

## Documentation

| File | Audience | Content |
| --- | --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | Humans | Release history (`v1.2.1`, `v1.2`, and earlier milestones; `main` always matches the latest release) |
| [SKILL.md](SKILL.md) | AI agents | Skill manifest: architecture, CLI reference, lifecycle, hard rules, output discipline |
| [PLAYBOOK.md](PLAYBOOK.md) | AI agents | Usage strategy: transfer decision tree, hard limits, exit-code contract, failure triage, quick fixes |

Both operational guides use `<skill-root>` / `<node.exe>` placeholders for absolute paths; fill in your own install locations.

## Repo layout

```
assets/            cockpit UI (vanilla JS/CSS, no framework)
node/              the service: sessiond.mjs + cockpit-cli.mjs (terminal cockpit) +
                   lib/ (auth, control plane, OS-native pairing, SFTP pool, pipelined
                   engine, tus store, socks proxy, cross-platform credential vault,
                   task services)
scripts/           bridge-client.mjs — the only client agents should use
start-services.cmd Windows interactive start script
CHANGELOG.md       versioned release notes
SKILL.md           agent-facing skill manifest
PLAYBOOK.md        agent-facing usage strategy
node-data/         NOT in the repo: session keys, grants, encrypted saved passwords, logs (machine-local only)
```

## Status

Latest release: **v1.2.1** (`main` always stays in sync with the latest release; see [CHANGELOG.md](CHANGELOG.md)). Used daily since 2026-08 and reviewed across 27+ audit rounds (route whitelist, CSRF, recovery-cookie guards, SFTP pooling, transfer resume, SSRF filter, cross-platform credential encryption, and OS-native browser pairing).

License: MIT.
