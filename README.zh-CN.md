# Remote Control Bridge

[English](README.md) | 简体中文

> **远端零安装——只要你能 SSH 上去，你的 AI 代理就能用。**

让命令行 AI 代理访问远程服务器，常见做法是先往远端装点什么：守护进程、Agent 运行时、MCP 宿主。这是侵入式的——要匹配服务器的操作系统与库版本，往往还要 root，会在远端留下软件，在受管控、共享或老旧机器上直接没戏。

**Remote Control Bridge** 完全不碰远端。整个桥只是你机器上的一个零原生扩展 Node 进程；服务器看到的只有普通 SSH/SFTP 流量。你在本地浏览器驾驶舱连接一次、逐主机开启 Agent 开关，本地代理（Codex、Qoder 或任意 CLI 技能）就能通过内置客户端访问受限的本机回环 HTTP API——授权校验、路径约束、输出限界、高速可续传 SFTP 与离线主机按需反向代理全部由服务端完成。

## 核心亮点

- **非侵入式设计：远端零安装。** 只要能 SSH 上去的主机都能用——不装守护进程、不装 Agent 运行时、没有操作系统/库版本兼容矩阵、不需要 root、日后无需卸载。删掉本地一个目录，痕迹全无。
- **SSH 会话由你持有，而非代理。** 在浏览器驾驶舱登录并逐主机授权；代理永远无法自行建立 SSH 连接、永远接触不到密码或私钥，也无法枚举你未开启授权的主机。
- **历经 27 轮以上独立对抗式审查加固。** 公共/内部/代理三面 API 隔离、严格路由白名单、`Origin`/`Sec-Fetch-Site` 防护、会话级变更的 `HttpOnly` 恢复 Cookie 校验、路径约束与默认关闭 SSH 密钥认证——并在文档中如实写明每一层边界能防什么、不能防什么。
- **流水线可续传 SFTP，上传提速约 6 倍。** 滑动窗口传输（32 KiB × 24 并发）在 30–50 ms 链路上实测约 6 MB/s 上传 / 3 MB/s 下载（对比原生停等流约 1 MB/s），默认支持断点续传、`--dir` 批量同步、`--verify` 校验与停滞看门狗，数小时传输不被 HTTP 超时切断。
- **锦上添花的能力。** 按需 SOCKS5 反向代理让无外网主机借用本机网络执行 `pip install`、`git push` 或账号登录（`socks5h` 本机解析 DNS、SSRF 仅放行公网目标、用完即关）；可选 Windows DPAPI（`CurrentUser`）记住密码让你在掉线或重启后于驾驶舱一键恢复连接。

## 信任边界一览

| 能力 | 用户（浏览器驾驶舱） | 桥接守护进程（`127.0.0.1:8877`） | 本地 AI 代理（`bridge-client.mjs`） |
| --- | --- | --- | --- |
| 输入 / 保存 / 删除 SSH 密码 | 可以（可选 Windows DPAPI 加密） | 仅在建连时通过 DPAPI（`CurrentUser`）加解密 | **绝不允许**（无接口、禁止访问 `node-data/`） |
| 建立或断开 SSH 会话 | 可以（手动或一键重连） | 持有活跃 `ssh2` 连接 | **绝不允许** |
| 切换逐主机 Agent 授权 | 可以（`HttpOnly` 恢复 Cookie 门控） | 执行带作用域的逐主机授权 | **绝不允许**（未授权主机不可枚举） |
| 运行任务、监控 GPU、传输文件、开启 `--proxy` | 仅监控 | 执行路径规则、输出限界、SSRF 过滤 | 仅限已授权主机，且只经内置客户端 |

## 架构

单个 Node.js 进程，仅监听 `127.0.0.1:8877`（IPv4 回环）：

```
浏览器（驾驶舱 UI）            本地代理（CLI 客户端）
        │  / 与 /api/v1                │  /api/v1/agent/*
        │  Origin/CSRF 防护             │  逐主机 Agent 授权
        ▼                             ▼
┌─────────────────────────────────────────────────┐
│              sessiond.mjs（端口 8877）           │
│  静态驾驶舱 · 公共 API · 内部 API                │
│  （会话密钥防护）· 进程内授权控制面               │
└────────────────────┬────────────────────────────┘
                     │ ssh2（每主机单客户端）
                     ▼
                SSH/SFTP 服务器（任意主机）
```

- **驾驶舱 UI**（`/`）：浅色单屏仪表盘——逐主机 GPU/CPU/内存状态、连接抽屉、Agent 开关。只读。
- **公共 API**（`/api/v1`）：`Origin`/`Sec-Fetch-Site`/`Content-Type` 三重防护 + 路由白名单。
- **内部 API**（`/internal/v1`）：共享密钥防护（`node-data/sessiond.key`，永不离开本机）。
- **控制面**（`node/lib/control-plane.mjs`）：进程内授权存储，管理逐主机 Agent 授权（`node-data/control_grants.json`）。

## 传输能力

- **流水线 SFTP 引擎**（`node/lib/sftp-pipelined.mjs`）：并发滑动窗口读写（32 KiB × 24 在途），按偏移寻址，30–50 ms RTT 链路上约 6 MB/s 上传 / 3 MB/s 下载——对比 ssh2 原生停等流的约 1 MB/s。
- **默认可续传**：上传使用确定性上传 id + 远端原子 `.rcb-part-*` 文件（保留 7 天）；下载使用本地 `.rcbpart` 边车 + HTTP `Range`。
- **退避重试**：瞬时错误自动重试（2/4/8 秒，偏移重新探测）；致命错误（认证、ENOSPC、ENOENT 等）立即失败。
- **批量模式**：`--dir` 递归同步，支持 `--parallel`、`--on-conflict update|overwrite|skip`、`--exclude` 通配、`--dry-run`、mtime 保留与汇总失败报告。
- **完整性**：`--verify` 将本地 sha256 与远端 `sha256sum` 比对。
- **停滞守护**：两端各设 60 秒无进展看门狗；`requestTimeout = 0`，数小时级传输不会被 HTTP 默认超时切断。

## 快速开始

要求：Node.js >= 20（在 v26 上开发验证），推荐 Windows 宿主（WMI 启动模式），远端可为任意 SSH 服务器。

```cmd
cd node && npm install && cd ..
start-services.cmd        :: Agent 沙箱环境请用 SKILL.md 中的 WMI 启动模式
```

打开 `http://127.0.0.1:8877`，添加主机并在浏览器中输入 SSH 密码。密码永不以明文存储——勾选「记住密码」（默认不勾选）后，连接成功即保存一份 Windows DPAPI（`CurrentUser`）加密副本，掉线或重启后可在驾驶舱一键重连；不勾选则每次重启需重新输入。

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

- 仅绑定回环地址；仓库与本机磁盘上除 `node-data/`（git 忽略、仅限本机）外不含任何凭据。可选保存的密码以 DPAPI（`CurrentUser`）加密存放于 `node-data/credentials.v1.json`，只能被驾驶舱的浏览器专属路由读取——内置客户端与 Agent API 永远无法接触。DPAPI 可防御其他 Windows 用户与离线磁盘窃取；**不能**防御以同一 Windows 用户身份运行的恶意程序。
- 代理只能通过客户端行动，且只能在用户开启 Agent 开关的主机上行动。
- 远端路径经校验（`safeRelative`）：禁止 `..`、反斜杠、`.ssh`/`.git`/`.env*`、NUL。相对路径锚定 `$HOME`；POSIX 绝对路径直接透传。
- 经免密公共 API 到达的会话级变更（Agent 开关、关闭会话）额外要求该会话的浏览器 `HttpOnly` 恢复 Cookie——本地进程无法对用户从未授权的主机翻转 Agent 开关，未授权主机也不会出现在会话列表中。
- SSH 密钥认证默认关闭；除非以 `--enable-ssh-key-auth`（或 `RCB_ENABLE_SSH_KEY_AUTH=1`）启动，桥只使用浏览器中输入的密码连接。
- SOCKS 反向代理仅从本机拨号公共互联网目标（回环/内网/链路本地/NAT64 网段一律拒绝），DNS 在本机解析；其远端监听免密，共享主机上用完请立即 `proxy close`。
- 代理的行为禁令见 [SKILL.md](SKILL.md)（硬规则：禁止直接 ssh/scp/sftp、禁止读 `node-data/`、禁止绕过客户端）与 [PLAYBOOK.md](PLAYBOOK.md)（审批矩阵、故障分诊、传输决策树）。

## 文档

| 文件 | 读者 | 内容 |
| --- | --- | --- |
| [SKILL.md](SKILL.md) | AI 代理 | 技能清单：架构、CLI 参考、WMI 生命周期、硬规则、输出纪律 |
| [PLAYBOOK.md](PLAYBOOK.md) | AI 代理 | 使用策略：传输决策树、硬边界、退出码契约、故障分诊、速查修复 |

两者均为持续维护的实操文档——绝对路径以 `<skill-root>` / `<node.exe>` 占位符出现，请替换为你自己的安装位置。

## 仓库结构

```
assets/            驾驶舱 UI（原生 JS/CSS，无框架）
node/              服务本体：sessiond.mjs + lib/（认证、控制面、SFTP 池、
                   流水线引擎、tus 存储、SOCKS 代理、DPAPI 凭据金库、
                   任务服务）
scripts/           bridge-client.mjs —— 代理应使用的唯一客户端
start-services.cmd 幂等的交互式启动脚本
SKILL.md           面向代理的技能清单
PLAYBOOK.md        面向代理的使用策略
node-data/         不入库：会话密钥、授权、DPAPI 加密的已存密码、日志（仅限本机）
```

## 状态

自 2026-08 起每日生产使用；历经 27 轮以上独立对抗式审查加固，覆盖路由白名单、CSRF、恢复 Cookie 会话防护、SFTP 通道池、传输完整性、SSRF 过滤与 DPAPI 凭据隔离。驾驶舱 UI、流水线/可续传传输、批量同步、SOCKS 反向代理与 DPAPI 记住密码一键重连于 2026-12-07/08 上线。

许可证：MIT。
