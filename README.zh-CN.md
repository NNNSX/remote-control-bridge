# Remote Control Bridge

[English](README.md) | 简体中文 | [更新日志 (v1.2.1)](CHANGELOG.md)

让本地 AI 代理（Codex、Qoder 或其他命令行工具）通过普通 SSH 使用远程服务器——看 GPU、跑命令、传文件，远端什么都不用装。

常见的做法要么得先在服务器上装守护进程或运行时（要管系统版本和依赖，经常要 root，在共享或受限机器上根本装不了），要么得把 SSH 密钥直接交给代理。Remote Control Bridge 只在你自己电脑上跑一个纯 JS 的 Node.js 进程（支持 **Windows / Linux / macOS**），对远端来说就是普通的 SSH 和 SFTP 客户端。

你自己在本地浏览器打开 `http://127.0.0.1:8877`（或在无桌面 SSH 终端里运行 `node node/cockpit-cli.mjs` / `rcb`）登录服务器，想给代理用哪台，就把哪台的 Agent 开关打开。之后代理只通过内置命令行脚本调本地接口：它拿不到密码或私钥，不能自己发起 SSH 连接，也没法看到你没开开关的主机。

主要能做的事：

- 只要能 SSH 连上的机器就能用，远端零安装，删掉本地目录也不会在服务器上留东西。
- 原生支持 **Windows / Linux / macOS** 三端，提供 **网页驾驶舱** 与 **无桌面 SSH 终端驾驶舱（`cockpit-cli.mjs`）** 双入口。
- **系统原生弹窗一键授权浏览器**：首次使用点一下按钮即可弹出系统确认窗（Windows 原生弹窗 / Linux `zenity` / macOS 对话框）核对 6 位码，点「允许绑定」一次永久生效，彻底告别找文件复制令牌（无桌面可用 `rcb approve <6位码>`）。
- 传大文件和目录默认支持并发流水线和断点续传（30–50 ms 链路上上传约 6 MB/s，可选 SHA-256 校验，长传输不会超时断开）。
- 离线服务器加一个 `--proxy` 参数就能借用本机网络跑 `pip install`、`git push` 或账号登录。
- 命令输出默认做头尾截断、退出码规范，不会因为远端刷屏把代理终端卡死。
- Windows / Linux / macOS 均可按需开启本机加密记住密码（Windows 用 DPAPI，Linux / macOS 用 `AES-256-GCM` + `HKDF-SHA256` 绑定机器标识与 UID），服务重启或网络断线后在网页或终端一键重连。
- 路径限制、Cookie 校验和逐主机授权都由服务端强制拦截，而不是靠提示词约束；代码做过 27 轮以上安全审查，能防什么、防不了什么都在下面写清楚了。

## 架构

单个 Node.js 进程，仅监听 `127.0.0.1:8877`（IPv4 回环）：

```
网页驾驶舱 (/)            终端驾驶舱 (TTY)            本地代理 (CLI)
  │ /api/v1                │ /internal/v1              │ /api/v1/agent/*
  │ Origin/CSRF + 令牌     │ 会话密钥 + 交互 TTY 门禁   │ 逐主机 Agent 授权
  ▼                        ▼                           ▼
┌────────────────────────────────────────────────────────────────────┐
│                    sessiond.mjs（端口 8877）                        │
│  静态驾驶舱 · 系统原生弹窗配对 · 公共/内部 API ·                      │
│  三端加密凭据库 · 进程内授权控制面                                   │
└──────────────────────────────────┬─────────────────────────────────┘
                                   │ ssh2（每主机单客户端）
                                   ▼
                      SSH/SFTP 服务器（任意主机）
```

- **网页驾驶舱**（`/`）：浅色单屏仪表盘——逐主机 GPU/CPU/内存状态、一键系统弹窗授权横幅、连接抽屉、一键重连胶囊与 Agent 开关。
- **终端驾驶舱**（`node/cockpit-cli.mjs`）：无桌面/纯 SSH 场景下的人类专用交互式 TUI/CLI（强校验交互 TTY、无回显输密码、TOFU 指纹确认、`rcb reconnect all`、`rcb approve`）。
- **公共 API**（`/api/v1`）：`Origin`/`Sec-Fetch-Site`/`Content-Type` 三重防护 + 路由白名单。
- **内部 API**（`/internal/v1`）：共享密钥防护（`node-data/sessiond.key`，永不离开本机）。
- **控制面**（`node/lib/control-plane.mjs`）：进程内授权存储，管理逐主机 Agent 授权（`node-data/control_grants.json`）。

## 传输能力

- **流水线 SFTP 引擎**（`node/lib/sftp-pipelined.mjs`）：并发滑动窗口读写（32 KiB × 24 在途），按偏移寻址，30–50 ms RTT 链路上约 6 MB/s 上传 / 3 MB/s 下载——对比 ssh2 原生停等流的约 1 MB/s。
- **默认可续传**：上传使用确定性上传 id + 远端原子 `.rcb-part-*` 文件（保留 7 天）；下载使用本地 `.rcbpart` 断点文件 + HTTP `Range`。
- **退避重试**：瞬时错误自动重试（2/4/8 秒，偏移重新探测）；致命错误（认证、ENOSPC、ENOENT 等）立即失败。
- **批量模式**：`--dir` 递归同步，支持 `--parallel`、`--on-conflict update|overwrite|skip`、`--exclude` 通配、`--dry-run`、mtime 保留与汇总失败报告。
- **完整性**：`--verify` 将本地 sha256 与远端 `sha256sum` 比对。
- **卡死检测**：两端超过 60 秒无数据传输自动中止；`requestTimeout = 0`，数小时级传输不会被 HTTP 默认超时切断。

## 快速开始

要求：Node.js >= 20（在 v26 上开发验证），支持 **Windows / Linux / macOS** 宿主，远端可为任意 SSH 服务器。

```bash
# 安装依赖（全平台通用）
cd node && npm install && cd ..

# Windows：交互式启动（Agent 沙箱环境请用 SKILL.md 中的 WMI 启动模式）
start-services.cmd

# Linux / macOS：启动本地服务（也可用 systemd --user / launchd 托管常驻）
node node/manage-services-node.mjs start Server --data-dir ./node-data

# 可选（Linux / macOS）：安装终端驾驶舱快捷命令 rcb
ln -sf "$(pwd)/node/cockpit-cli.mjs" ~/.local/bin/rcb
```

Windows 下 `start-services.cmd` 会在当前控制台运行服务，关掉窗口即停止桥（可最小化，或改用 WMI / `systemd --user` / `launchd` 后台常驻）。

打开 `http://127.0.0.1:8877`，首次使用只需点击页面顶部的 **「一键授权本机浏览器」**，在弹出的系统确认窗口（Windows 原生弹窗 / Linux `zenity` / macOS 系统对话框）中核对 6 位验证码并点 **「允许绑定」**，浏览器就会自动完成绑定，**全程无需找文件、无需复制粘贴令牌**。无桌面环境下，直接在终端运行 `rcb approve <6位核对码>`（或 `node node/manage-services-node.mjs Token open`）即可完成绑定。绑定跨重启、跨关机长期有效；想解绑所有浏览器时运行 `Token rotate` 即可。密码不会以明文保存；如果勾选「记住密码」（默认不勾选），连接成功后会在本机存一份加密副本（Windows 使用 DPAPI `CurrentUser`，Linux / macOS 使用 `0600` 本机密钥 + 机器标识/UID 绑定的 `AES-256-GCM`），掉线或重启后在网页里点一下就能重连，不勾选则重启后重新输入。

**无桌面 / 纯 SSH 终端方案**：如果在远程 SSH 里不方便打开浏览器，可以在交互终端运行 `node node/cockpit-cli.mjs`（或在 Linux/macOS 软链为 `rcb`）进入终端驾驶舱，支持隐蔽输入密码建连、TOFU 主机指纹确认、`rcb reconnect all` 一键重连全部已保存主机、切换 Agent 授权与查看 GPU 状态。该工具强制要求真实交互终端（TTY）且拒绝 `--password` 参数，严禁 Agent 或非交互脚本调用。

然后通过内置客户端执行一切操作：

```bash
node scripts/bridge-client.mjs status
node scripts/bridge-client.mjs run --command "hostname; nvidia-smi --query-gpu=index,utilization.gpu,memory.used --format=csv,noheader" --timeout-seconds 30
node scripts/bridge-client.mjs run --proxy --command "pip install some-package" --timeout-seconds 120   # 无外网主机借用本机网络
node scripts/bridge-client.mjs upload  --local big-model.pt --remote /data0/runs/big-model.pt --verify
node scripts/bridge-client.mjs download --dir --remote /data0/runs/out --local ./out --exclude '*.log' --dry-run
```

退出码：`0` 成功 · `1` 失败（读 stdout JSON）· `2` 参数错误 · `130` 中断（保留断点，重跑即续传）。

## 安全模型

- 仅绑定回环地址；仓库与本机磁盘上除 `node-data/`（git 忽略、仅限本机）外不含任何凭据。可选保存的密码经本机加密（Windows 使用 DPAPI `CurrentUser`，Linux / macOS 使用 `0600` `node-data/credential_vault.key` + 机器标识/UID/目标主机绑定的 `AES-256-GCM`）存放在 `node-data/credentials.v1.json`，仅在你通过驾驶舱重连时由服务端解密使用，内置客户端和 Agent API 永远接触不到。密码重连、建连和凭据管理还要求驾驶舱令牌（`node-data/cockpit.token`，存放在你的用户目录内），其他本地进程和其他系统用户即使伪造浏览器请求头也无法触发。两点如实说明：以同一系统用户身份运行的恶意程序能同时读到令牌和本机密钥（这类程序本已完全控制你的账户，不在防御范围）；公开 API 的其余部分（状态轮询、Agent 路由）按设计对本机所有进程开放。
- 代理只能通过客户端行动，且只能在用户开启 Agent 开关的主机上行动。
- 远端路径经校验（`safeRelative`）：禁止 `..`、反斜杠、`.ssh`/`.git`/`.env*`、NUL。相对路径锚定 `$HOME`；POSIX 绝对路径直接透传。
- 经免密公共 API 到达的会话级变更（Agent 开关、关闭会话）额外要求该会话的浏览器 `HttpOnly` 恢复 Cookie——本地进程无法对用户从未授权的主机翻转 Agent 开关，未授权主机也不会出现在会话列表中。
- 浏览器首次授权采用系统原生确认弹窗（`node/lib/cockpit-pairing.mjs`）或终端 TTY 核对码批准（`rcb approve <6位码>`），支持 6 位验证码双向核对、令牌一次性领取即毁、90 秒过期与拒绝后 10 秒防轰炸冷却（`HTTP 429`）。
- 终端驾驶舱（`node/cockpit-cli.mjs`）强制校验真实交互终端（`stdin.isTTY && stdout.isTTY`），拒绝 `--password` 参数，严禁 AI 代理或脚本调用。
- SSH 密钥认证默认关闭；除非以 `--enable-ssh-key-auth`（或 `RCB_ENABLE_SSH_KEY_AUTH=1`）启动，桥只使用你在浏览器或终端驾驶舱中输入的密码连接。
- SOCKS 反向代理仅从本机拨号公共互联网目标（回环/内网/链路本地/NAT64 网段一律拒绝），DNS 在本机解析；其远端监听免密，共享主机上用完请立即 `proxy close`。
- 给代理的硬规则写在 [SKILL.md](SKILL.md)（禁止直接 ssh/scp/sftp、禁止读 `node-data/`、禁止绕过客户端）与 [PLAYBOOK.md](PLAYBOOK.md)（审批矩阵、故障分诊、传输决策树）。

## 文档

| 文件 | 读者 | 内容 |
| --- | --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | 人类用户 | 版本更新日志（`v1.2.1`、`v1.2` 及历史里程碑；`main` 始终与最新版同步） |
| [SKILL.md](SKILL.md) | AI 代理 | 技能清单：架构、CLI 参考、生命周期、硬规则、输出纪律 |
| [PLAYBOOK.md](PLAYBOOK.md) | AI 代理 | 使用策略：传输决策树、硬边界、退出码契约、故障分诊、速查修复 |

实操文档中的绝对路径以 `<skill-root>` / `<node.exe>` 占位符出现，请替换为你自己的安装位置。

## 仓库结构

```
assets/            驾驶舱 UI（原生 JS/CSS，无框架）
node/              服务本体：sessiond.mjs + cockpit-cli.mjs（终端驾驶舱）+
                   lib/（认证、控制面、系统原生配对、SFTP 池、流水线引擎、tus 存储、
                   SOCKS 代理、三端加密凭据库、任务服务）
scripts/           bridge-client.mjs —— 代理应使用的唯一客户端
start-services.cmd Windows 交互式启动脚本
CHANGELOG.md       版本更新日志
SKILL.md           面向代理的技能清单
PLAYBOOK.md        面向代理的使用策略
node-data/         不入库：会话密钥、授权、加密后的已存密码、日志（仅限本机）
```

## 状态

当前最新版本：**v1.2.1**（`main` 分支始终与最新版保持一致，详见 [CHANGELOG.md](CHANGELOG.md)）。自 2026-08 起每天自用，做过 27 轮以上代码与安全审查（覆盖路由白名单、CSRF、Cookie 会话校验、SFTP 连接池、断点续传、SSRF 过滤、三端加密凭据库与系统原生弹窗配对）。

许可证：MIT。
