# Remote Control Bridge

English | [简体中文](README.zh-CN.md)

> **Nothing to install on the remote — if you can SSH to it, your AI agent can use it.**

The usual way to give a CLI coding agent access to a remote server is to install something there first: a daemon, an agent runtime, an MCP host. That is invasive — it must match the server's OS and libraries, often wants root, leaves software behind, and simply fails on locked-down, shared, or legacy machines.

**Remote Control Bridge** never touches the remote. The entire bridge is one zero-native-addon Node process on your machine; the server only ever sees ordinary SSH/SFTP traffic. You connect once in a local browser cockpit and flip a per-host Agent switch; your local agent (Codex, Qoder, or any CLI skill) talks only to a constrained loopback HTTP API via a single bundled client — enforced authorization, path confinement, bounded output, fast resumable SFTP, and an on-demand reverse proxy for offline hosts.

## Highlights

- **Non-invasive by design: zero install on the remote.** Works with any SSH server you can reach — no daemon, no agent runtime, no OS/libc compatibility matrix, no root, nothing to uninstall later. Delete one local folder and every trace is gone.
- **You own the SSH session, not the agent.** Log in through the browser cockpit and authorize hosts one by one; the agent can never open its own SSH connection, never sees a password or private key, and cannot enumerate hosts you left switched off.
- **Hardened through 27+ independent adversarial review rounds.** Separate public, internal, and agent API surfaces, strict route whitelisting, `Origin`/`Sec-Fetch-Site` CSRF guards, `HttpOnly` browser recovery cookies for session mutations, path confinement, and default-off SSH key auth — with honest boundaries documented up front.
- **Pipelined, resumable SFTP up to ~6× faster than stock streams.** Sliding-window transfers (32 KiB × 24 in flight) reach ~6 MB/s up and ~3 MB/s down over 30–50 ms links (vs ~1 MB/s stop-and-wait), with automatic offset resume, `--dir` sync, `--verify`, stall watchdogs, and no HTTP timeout cutoff on multi-hour transfers.
- **Extras that earn their keep.** An on-demand SOCKS5 reverse proxy lets internet-isolated hosts `pip install`, `git push`, or complete account logins through your local network (`socks5h` local DNS, SSRF-guarded, closed right after use); opt-in Windows DPAPI (`CurrentUser`) remember-password restores dropped or restarted hosts in one cockpit click.

## Trust boundary at a glance

| Capability | Human (browser cockpit) | Bridge daemon (`127.0.0.1:8877`) | Local AI agent (`bridge-client.mjs`) |
| --- | --- | --- | --- |
| Enter / save / delete SSH passwords | Yes (opt-in Windows DPAPI) | Encrypts/decrypts via DPAPI (`CurrentUser`) on connect only | **Never** (no routes, no access to `node-data/`) |
| Open or close SSH sessions | Yes (manual or 1-click saved reconnect) | Owns live `ssh2` transports | **Never** |
| Toggle per-host Agent authorization | Yes (`HttpOnly` recovery-cookie gated) | Enforces scoped per-host grants | **Never** (agent-disabled hosts are hidden) |
| Run jobs, monitor GPUs, transfer files, open `--proxy` | Monitor-only cockpit | Enforces path rules, output bounds, SSRF filter | Authorized hosts only, via bundled client |

## Architecture

One Node.js process listening on `127.0.0.1:8877` only (IPv4 loopback):

```
Browser (cockpit UI)          Local agent (CLI client)
        │  /  + /api/v1               │  /api/v1/agent/*
        │  Origin/CSRF-guarded        │  per-host agent grants
        ▼                             ▼
┌─────────────────────────────────────────────────┐
│              sessiond.mjs (port 8877)           │
│  static cockpit · public API · internal API     │
│  (session-key guarded) · in-process auth plane  │
└────────────────────┬────────────────────────────┘
                     │ ssh2 (single client per host)
                     ▼
             SSH/SFTP servers (any host)
```

- **Cockpit UI** (`/`): light single-screen dashboard — per-host GPU/CPU/memory status, connect drawer, agent toggle. Read-only.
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

Requirements: Node.js >= 20 (developed/verified on v26), Windows host recommended (WMI start pattern), remote can be any SSH server.

```cmd
cd node && npm install && cd ..
start-services.cmd        :: or the WMI pattern in SKILL.md for agent sandboxes
```

Open `http://127.0.0.1:8877`, add a host, and enter the SSH password in the browser. Passwords are never stored in plaintext — with the opt-in remember-password checkbox (off by default), a successful connect saves a Windows DPAPI (`CurrentUser`) encrypted copy that enables one-click reconnects from the cockpit after a drop or restart; without it, restarts require re-entering passwords.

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

- Loopback-only bind; no credentials in the repo or on disk except `node-data/` (git-ignored, machine-local). Opt-in saved passwords are DPAPI-encrypted (`CurrentUser`) at rest in `node-data/credentials.v1.json`, readable only by the cockpit's browser-only routes — never by the bundled client or the agent API. DPAPI protects against other Windows users and offline disk theft; it does not protect against malware running as the same Windows user.
- The agent can only act through the client and only on hosts where the user enabled the agent toggle.
- Remote paths are validated (`safeRelative`): no `..`, no backslashes, no `.ssh`/`.git`/`.env*`, no NUL. Relative paths anchor at `$HOME`; POSIX absolute paths pass through.
- Session-scoped mutations arriving over the key-free public API (Agent toggle, session close) additionally require the browser's `HttpOnly` recovery cookie for that session — a local process cannot flip the Agent switch on a host the user never enabled it for, and agent-disabled hosts are absent from the session listing.
- SSH key authentication is disabled by default; the bridge only connects with passwords entered in the browser unless started with `--enable-ssh-key-auth` (or `RCB_ENABLE_SSH_KEY_AUTH=1`).
- The SOCKS reverse proxy dials public internet targets from the local machine only (loopback/private/link-local/NAT64 ranges are refused) and DNS resolves locally; its remote listener is unauthenticated, so close it with `proxy close` right after use on shared hosts.
- Blocking rules for agents live in [SKILL.md](SKILL.md) (hard rules: never direct ssh/scp/sftp, never read `node-data/`, never bypass the client) and [PLAYBOOK.md](PLAYBOOK.md) (approval matrix, failure triage, transfer decision tree).

## Documentation

| File | Audience | Content |
| --- | --- | --- |
| [SKILL.md](SKILL.md) | AI agents | Skill manifest: architecture, CLI reference, WMI lifecycle, hard rules, output discipline |
| [PLAYBOOK.md](PLAYBOOK.md) | AI agents | Usage strategy: transfer decision tree, hard limits, exit-code contract, failure triage, quick fixes |

Both were written as living operational documents — absolute paths appear as `<skill-root>` / `<node.exe>` placeholders; fill in your own install locations.

## Repo layout

```
assets/            cockpit UI (vanilla JS/CSS, no framework)
node/              the service: sessiond.mjs + lib/ (auth, control plane, SFTP pool,
                   pipelined engine, tus store, socks proxy, DPAPI credential vault,
                   task services)
scripts/           bridge-client.mjs — the only client agents should use
start-services.cmd idempotent interactive start
SKILL.md           agent-facing skill manifest
PLAYBOOK.md        agent-facing usage strategy
node-data/         NOT in the repo: session keys, grants, DPAPI-encrypted saved passwords, logs (machine-local only)
```

## Status

Production-used daily since 2026-08; hardened through 27+ independent adversarial review rounds covering route whitelisting, CSRF, recovery-cookie session guards, SFTP channel pooling, transfer integrity, SSRF filtering, and DPAPI credential isolation. The cockpit UI, pipelined/resumable transfers, batch sync, SOCKS reverse proxy, and DPAPI saved-password reconnect shipped 2026-12-07/08.

License: MIT.
