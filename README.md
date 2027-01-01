# DodoMux (`dodo`)

**DodoMux** 是基于 [devswha/chatmux](https://github.com/devswha/chatmux) 定制的手机接管工具。你可以在手机上接手办公机或 WSL 上运行的 Codex 共享任务，以及 tmux 中的 Claude Code 和 Codex 会话。

「终端」列出 tmux 中的 Claude Code 和 Codex 窗格。打开 Claude 窗格后，可以用右上角按钮在对话与原始终端之间切换。Codex 窗格只提供原始终端，对话、审批和通知都在「Codex」里按任务处理。左上角返回窗格列表。

「Codex」按项目列出共享后台的会话，缺少项目归属时按完整工作目录分组。未归档的旧会话可分页查找，翻阅时保持卸载，发送下一条消息时尝试在原线程继续执行。选择任务后可以查看对话、回答审批或问题，并继续发指令。返回会回到 Codex 任务列表。同一目录中的多项任务按各自的 thread ID 区分。DodoMux 通过当前服务用户的 Codex 控制 socket 连接已有后台（跟随 `CODEX_HOME`）。停止或升级 DodoMux 时，任务仍由 Codex 管理。

**用指定配置启动 Codex**：在 Codex CLI 0.177.3 上，单用 `codex -p 配置名` 可能让原终端独占会话。手机能查看「已保存」的记录，但不能续发。要让终端和手机同时使用同一会话，请在共享后台运行时用 `codex -p 配置名 --remote unix://` 启动。已有独占会话请等本轮结束，在原终端退出 Codex，再用 `codex -p 配置名 --remote unix:// resume 会话ID` 恢复，并在手机上重新打开该会话。

---

## 快速开始

**前置条件**：Linux x86_64（glibc ≥ 2.35，Windows 用 WSL2）、`tmux`、一个域名，以及任意一种 HTTPS 接入方式（VPS 上的 Caddy/nginx、frp、Cloudflare Tunnel、Tailscale Funnel……）。**不需要** root、Node.js、npm 或编译器。

```bash
# 1. 安装（自带私有 Node.js 24，校验 SHA-256，不改动系统环境）
curl -fsSL https://github.com/Pixel-Chase/dodomux/releases/latest/download/install.sh | sh

# 2. 交互式配置：公网 HTTPS 地址、代理位置、真实 IP 头、后台服务
dodo setup

# 3. 把你的 HTTPS 反向代理 / 隧道指向 http://127.0.0.1:3001（示例见 docs/DEPLOY.md），然后端到端自检
dodo doctor

# 4. 手机扫码绑定 Passkey（FaceID / 指纹）
dodo pair
```

升级：重新执行第 1 步（服务自动重启，tmux 任务不受影响）。卸载：`dodo uninstall`（加 `--purge` 连数据一起删除）。

详细说明：[安装与运维](docs/INSTALL.md) · [公网接入指南（Caddy / nginx / frp / Cloudflare / Tailscale）](docs/DEPLOY.md) · [自托管约定](docs/SELF-HOST.md)

---

## 核心特性

1. **品牌与存储完全隔离**：CLI 主命令为 `dodo`，配置、SQLite 数据（`~/.dodomux/dodomux.db`）、会话签名密钥、VAPID 推送密钥与运行状态独立存放于 `~/.dodomux`。
2. **FIDO2 WebAuthn / Passkey 零密码认证**：
   - 基于 `@simplewebauthn/server` 与 `@simplewebauthn/browser` 实现硬件级 FaceID / 指纹认证，无明文密码。
   - **严禁公网开放注册**：仅能在办公机本地终端执行 `dodo pair` 生成一次性 256-bit 配对码（5 分钟有效、单次消费即焚）。
   - 30 天 `HttpOnly; Secure; SameSite=Strict; Path=/` 会话 Cookie 滑动续期；会话令牌不暴露给页面脚本。
3. **不限接入方式的公网安全基线**（详见 [DEPLOY.md](docs/DEPLOY.md)）：
   - **配置不安全就拒绝启动**：`PUBLIC_ORIGIN` 必须是 `https://`、`RP_ID` 必须匹配；默认只监听 `127.0.0.1`，对外监听必须同时声明 `TRUSTED_PROXIES`，白名单外的 TCP 连接直接断开。
   - **HTTPS-only**：HSTS；代理转发的明文 HTTP 请求一律拒绝；`Host` 不是公网域名（裸 IP 直连、DNS rebinding）一律拒绝。
   - **只信任声明过的真实 IP 头**（`CLIENT_IP_HEADER`），从不把头里声称的 `127.0.0.1` 当成本机；无法识别真实 IP 时退化为共享限流，而不是豁免。
   - 写操作与 WebSocket 握手强制校验 `Origin === PUBLIC_ORIGIN`（防 CSRF / CSWSH）。
   - `dodo doctor` 从公网侧真实检查 HTTPS、Host、WebSocket，并主动伪造 IP 头验证代理配置。
   - WebSocket 服务端固定 **25s Ping** 保活 + 移动端切回前台毫秒级指数退避无感重连。
4. **单机精简与纯移动端触控体验**：
   - 剥离内置自更新器（`updater`）与多机联邦模块（`Fleet`），升级由 `install.sh` 完成。
   - 移动端抽屉式会话切换（`RUN` / `WAIT` / `READY` / `ERROR`）+ `Conversation` / `Terminal` 双标签秒切。
   - **对话视图**（Claude 窗格）：把 tmux 里的会话按 transcript 还原为手机可读的对话：Markdown 回复、折叠的思考过程、每个工具调用一张卡片（摘要、结果、错误；Claude 读取的图片直接显示在卡片上），实时推送更新、向上翻页加载历史。只展示经进程身份验证过的 transcript，无法确认归属时宁可不显示。
   - **通知**：Claude 窗格和 Codex 任务的“回复完成”“需要处理”推送到手机（PWA Web Push）。Codex 窗格本身不推送。同一会话只保留最新一条，等待类提醒 4 小时未送达即失效，图标角标显示等待处理的会话数。在设置中**手动开启**“通知显示内容预览”后，通知会直接显示 Claude 的问题与选项、回复摘要和用时；内容先遮盖疑似密钥再截短，但会出现在锁屏上。
   - **状态页**：底部导航的“状态”页显示这台机器的 CPU、内存、磁盘、网络、运行时长，以及 Claude / Codex 的剩余额度和重置倒计时；额度用尽、额度重置、磁盘或内存告警时推送提醒，会话列表顶部同时显示最严重的那一项。
     - Codex 额度直接读取 Codex 写入会话记录的用量事件，只读、不碰凭据。
     - Claude Code 只把额度交给它的状态栏命令，因此 Claude 额度需要在状态页或设置中**手动开启**：DodoMux 会把 `~/.claude/settings.json` 的 `statusLine` 指向自己写的脚本，脚本只保存额度百分比和重置时间，并照常执行你原来的状态栏命令；关闭（或 `dodo uninstall`）时原样恢复。DodoMux 不读取 Claude 登录凭据，也不会自行调用 Anthropic 接口。
   - **原始终端兜底**（不依赖任何消息格式解析，Claude / Codex 更新后 DodoMux 尚未适配时也能继续操作）：
     - `Terminal` 标签：窗格的实时彩色镜像，加上可横向滚动的按键栏（`Esc`、`⏎`、方向键、`Tab`、`⇧Tab`、`Ctrl+C`、`⌫`、翻页等）和原样输入框。每次按键都会重新校验窗格身份与进程代际，只会送达已验证的 agent 窗格。
     - Claude 等待输入时，会话显示 `WAIT`。点击对话页的“打开终端”，就能在原窗格中回答问题、确认计划或审批工具。
     - 在设置中**手动开启**“在对话页显示 Claude 的提问”后，题目和选项会在 Claude 提问时直接显示在对话页，作答仍在终端。DodoMux 会在 `~/.claude/settings.json` 添加一个只匹配 `AskUserQuestion` 的 `PreToolUse` Hook；它不返回任何决定，失效时退回“打开终端”，关闭（或 `dodo uninstall`）时移除。
     - `Full terminal`：通过 `/shell` 真正接入 tmux（xterm.js），按桌面窗口的实际尺寸渲染，可缩放。DodoMux 通过一个私有的分组会话（`dodomux-view-*`）接入，并使用 `attach-session -f ignore-size`，**不会切换桌面当前窗口，也不会改变窗口大小**。需要 tmux ≥ 3.2；窗口被分屏且 agent 窗格不是当前活动窗格时会拒绝接入，以免按键落到别的窗格（此时请使用 `Terminal` 标签）。

---

## 命令速查

```bash
dodo setup                  # 配置向导（--yes 非交互，见 dodo help）
dodo doctor                 # 端到端自检
dodo pair                   # 一次性配对二维码
dodo status                 # 配置、服务、设备状态
dodo service install|start|stop|restart|status|logs [-f]
dodo devices list           # 已绑定的 Passkey 设备与最后活跃时间
dodo devices revoke <id>    # 立即吊销设备并使所有会话失效
dodo start                  # 前台运行（不使用 systemd 时）
dodo uninstall [--purge]    # 卸载（默认保留数据）
```

---

## 从源码开发

需要 Node.js 和 tmux。CI 验证的版本为 Node.js 24.23.0 和 26.13.0。

切换 Node.js 主版本后，请重新运行 `npm ci`，确保 `better-sqlite3` 等原生模块与当前 Node.js 的 ABI 匹配。

```bash
npm ci
npm run dev                  # http://127.0.0.1:3000 开发服务器（仅本机）
npm run dev:pair             # 生成本地开发用一次性配对码与链接（非生产）
npm test                     # 全部测试（需要 tmux）
npm run verify               # 前后端类型检查 + ESLint + 身份检查 + 测试 + 完整构建
```

`npm ci` 会顺带安装 Git 钩子：提交前对暂存文件跑 ESLint，并按 Conventional Commits 校验提交信息。贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

开发服务器默认只监听回环地址，**切勿将开发服务器暴露到网络上**。本地调试配对流程请使用 `npm run dev:pair`。

发布由 `.github/workflows/release.yml` 在 `main` 上手动触发：构建发布包，在 Ubuntu 22.04 / 24.04 上用 `install.sh` 真实安装并启动验证后，发布到 GitHub Releases。

---

## 开源许可与致谢（License & Attribution）

本项目衍生自 **[devswha/chatmux](https://github.com/devswha/chatmux)**，严格遵循原仓库 **GNU Affero General Public License v3.0 (`AGPL-3.0-or-later`)** 开源协议，完整保留原始 `LICENSE` 与 `NOTICE` 版权声明。
