# Changelog

All notable changes to **Remote Control Bridge** are documented in this file. `main` always tracks the latest released version.

---

## [v1.2.1] — 2026-12-22

### Added
- **One-click OS-native browser authorization (`node/lib/cockpit-pairing.mjs`)**: replaces manual `node-data/cockpit.token` file copy-paste with native OS confirmation dialogs displaying a matching 6-digit verification code (`NNN-NNN`):
  - **Linux**: `zenity` (fallback `kdialog`)
  - **Windows**: native WinForms `MessageBox` (focused on Deny by default)
  - **macOS**: native `osascript` dialog (focused on Deny by default)
- **Headless terminal pairing commands (`rcb approve [code]` / `rcb deny` / menu `[p]`)**: approve or deny pending browser binding requests from an interactive SSH terminal when no desktop display is available.
- **Pairing endpoints & health status**: `/api/v1/health` now returns `cockpit_bound` and `native_approval_available`; added same-origin `/api/v1/cockpit/pair/{start,status,cancel}` and internal key-authenticated `/internal/v1/cockpit/pair/{pending,approve,deny}`.

### Changed
- **Non-intrusive unbound UX**: opening `http://127.0.0.1:8877` in a fresh browser no longer throws a blocking 401 token paste modal on load; displays a top authorization banner instead, with manual token paste collapsed under Advanced fallback.
- **Security hardening**: one-time token claim (immediately invalidated after retrieval), 90-second TTL, 10-second denial cooldown (`HTTP 429`), and automatic OS dialog cleanup on cancel/expiry.

---

## [v1.2] — 2026-12-22

### Added
- **Cross-platform encrypted credential vault (`node/lib/credential-vault.mjs`)**:
  - **Linux (`linux-aes256gcm-local-key`)** & **macOS (`macos-aes256gcm-local-key`)**: native Node.js `AES-256-GCM` + `HKDF-SHA256` encryption using an atomically created `0600` local key (`node-data/credential_vault.key`), bound to machine ID (`/etc/machine-id` on Linux, `IOPlatformUUID` via `ioreg` on macOS), current UID, and target `host|port|username` AAD. Works cleanly under headless `systemd --user` linger and `launchd` without keyring popups.
  - **Windows (`windows-dpapi-current-user`)**: preserved unchanged and 100% backwards-compatible.
- **Headless / SSH Terminal Cockpit (`node/cockpit-cli.mjs`)**: interactive menu and direct subcommands (`ls`, `connect`, `reconnect [target|all]`, `agent <target> on|off`, `status`, `disconnect`, `forget`) with masked TTY password entry and TOFU host key verification. Enforces a real interactive TTY (`stdin.isTTY && stdout.isTTY`) and rejects `--password` CLI flags.
- **Internal session listing route**: added `GET /internal/v1/sessions` (internal `x-session-key` auth only; never exposed on `/api/v1/*`).

### Changed
- Added `credential_vault_cipher` to `/api/v1/health` and updated cockpit UI labels per platform.
- Updated `SKILL.md`, `PLAYBOOK.md`, `README.md`, and `README.zh-CN.md` for Windows/Linux/macOS support and terminal cockpit boundaries.

---

## [Initial Public Releases] — 2026-12-08

- **Single merged loopback service (`node/sessiond.mjs`, port `8877`)**: consolidated static web cockpit, public `/api/v1/*`, internal `/internal/v1/*`, SSH/SFTP pool, and in-process control plane (`node/lib/control-plane.mjs`).
- **Opt-in Windows DPAPI credential vault & one-click reconnect chips** (`4b2abfa`), plus cockpit token bootstrap & rotation (`53ca2e1`, `3017ba6`).
- **Pipelined resumable SFTP engine** (`node/lib/sftp-pipelined.mjs`) with batch `--dir` sync, `--verify`, retry/backoff, and stall watchdogs.
- **SSH reverse SOCKS5 proxy** (`node/lib/socks-proxy.mjs`, `--proxy` flag) with SSRF private-range filtering (`04ef3d4`, `a29c010`).
- **Bilingual documentation** (`README.md`, `README.zh-CN.md`, `SKILL.md`, `PLAYBOOK.md`).
