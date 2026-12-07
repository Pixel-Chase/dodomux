# 安装 DodoMux

## 前置条件

| 项目 | 要求 |
|---|---|
| 系统 | Linux x86_64，glibc ≥ 2.35（Ubuntu 22.04+ / Debian 12+ / Fedora 36+ 等）。Windows 请在 **WSL2** 中安装 |
| 工具 | `curl`、`tar`、`sha256sum`（绝大多数发行版自带）、`tmux` |
| 公网入口 | 一个域名 + 一种 HTTPS 接入方式（VPS 上的 Caddy/nginx、frp、Cloudflare Tunnel、Tailscale Funnel……），见 [DEPLOY.md](DEPLOY.md) |
| 不需要 | root 权限、Node.js、npm、编译器、Docker |

安装器会下载官方 Node.js 24（校验 `SHASUMS256.txt`）放进 `~/.dodomux/runtime/`，**不会改动系统里的 Node.js**；之后切换 nvm/fnm/系统 Node 也不会影响 DodoMux。

## 1. 安装

```bash
curl -fsSL https://github.com/Pixel-Chase/dodomux/releases/latest/download/install.sh | sh
```

安装器会：

1. 下载最新发布包与 `.sha256`，校验通过后解压到 `~/.dodomux/releases/<版本>`；
2. 把 `~/.dodomux/current` 原子切换到该版本；
3. 创建 `~/.local/bin/dodo` 命令。

如果提示 `~/.local/bin` 不在 `PATH` 中，按提示把它加入 `~/.bashrc` / `~/.zshrc`。

### 想先审阅脚本再执行

```bash
VERSION=2.0.0   # 换成要安装的版本
curl -fsSLo dodomux-install.sh \
  "https://github.com/Pixel-Chase/dodomux/releases/download/v$VERSION/install.sh"
less dodomux-install.sh
DODOMUX_VERSION="$VERSION" sh dodomux-install.sh
```

## 2. 配置

```bash
dodo setup
```

交互式向导会依次询问：

1. **公网 HTTPS 地址**（如 `dodo.example.com`）→ 写入 `PUBLIC_ORIGIN` 与 `RP_ID`；
2. **本地端口**（默认 3001）；
3. **反向代理在哪里**：本机（推荐）或容器/另一台机器（需要填写允许连接的代理地址）；
4. **哪个请求头携带真实客户端 IP**：不确定就选 `none`；
5. 是否安装为 **systemd 用户服务**（开机/登录后自动运行）。

配置写入 `~/.dodomux/dodomux.env`（权限 600）。任何不安全的组合（例如 `http://` 地址、对外监听却没有代理白名单）都会被拒绝，不会写入。

也可以非交互执行，适合脚本化部署：

```bash
dodo setup --yes --origin https://dodo.example.com --client-ip-header x-real-ip --service
```

## 3. 接入公网并自检

按 [DEPLOY.md](DEPLOY.md) 把你的 HTTPS 代理或隧道指向 `http://127.0.0.1:3001`，然后：

```bash
dodo doctor
```

## 4. 绑定手机

```bash
dodo pair
```

终端显示一次性二维码（5 分钟有效、用一次即作废）。手机扫码后用 FaceID / 指纹创建 Passkey 即完成绑定。之后可以在浏览器里“添加到主屏幕”作为 PWA 使用。

---

## 日常运维

```bash
dodo status                    # 配置、服务状态、已绑定设备数
dodo doctor                    # 端到端自检
dodo service status|restart|logs [-f]
dodo devices list              # 已绑定的 Passkey 设备
dodo devices revoke <id>       # 吊销设备并让所有会话立即失效
```

### 手机通知

在手机上打开 DodoMux 并开启推送后，**所有** Claude Code / Codex 会话的“回复完成”“需要你处理（审批、提问）”都会推送到手机。推送开关就是总开关；如需改为逐个会话手动关注，在配置中设置 `DODOMUX_NOTIFY_ALL_SESSIONS=0`。iOS 需要先“添加到主屏幕”，以 PWA 方式打开才能接收推送。

没有 systemd 用户服务的环境（例如未启用 systemd 的 WSL2），可以把 DodoMux 放进一个 tmux 会话里运行：

```bash
tmux new-session -d -s dodomux 'dodo start'
```

WSL2 启用 systemd：在 `/etc/wsl.conf` 中加入以下内容，然后在 Windows 里执行 `wsl --shutdown` 重启 WSL：

```ini
[boot]
systemd=true
```

## 升级

直接运行内置更新命令即可：

```bash
dodo update              # 自动检查并升级到最新版本
dodo update --check      # 仅检查是否有新版本，不安装
```

也可以重新运行安装脚本原地升级：

```bash
curl -fsSL https://github.com/Pixel-Chase/dodomux/releases/latest/download/install.sh | sh
```

新版本解压到新目录，`current` 原子切换，已安装的服务会自动重启。**tmux 中正在运行的 Agent 会话不受影响**。旧版本目录会保留，用于回滚。

## 回滚

```bash
dodo update <旧版本号>
```

或通过安装脚本指定版本：

```bash
curl -fsSL https://github.com/Pixel-Chase/dodomux/releases/latest/download/install.sh | DODOMUX_VERSION=<旧版本号> sh
```

已经解压过的版本会直接复用，不会重新下载。

## 卸载

```bash
dodo uninstall           # 移除服务、dodo 命令、已安装的版本与私有 Node；保留数据
dodo uninstall --purge   # 连同配置、数据库、已绑定设备与密钥一起删除
```

卸载从不触碰 tmux 会话。如果在状态页开启过 Claude 额度接入，卸载会先把 `~/.claude/settings.json` 里的 `statusLine` 恢复成开启前的样子。

## 文件位置

| 路径 | 内容 |
|---|---|
| `~/.dodomux/dodomux.env` | 配置（`dodo setup` 生成，权限 600） |
| `~/.dodomux/dodomux.db` | SQLite 数据库：已绑定设备、会话签名密钥等 |
| `~/.dodomux/releases/<版本>` | 校验过的发布包（不可变） |
| `~/.dodomux/current` | 指向当前版本的符号链接 |
| `~/.dodomux/runtime/` | 私有 Node.js 24 |
| `~/.dodomux/claude-statusline/` | 仅在开启 Claude 额度接入后存在：状态栏脚本、开启前的 `statusLine` 备份、额度快照（只有百分比和重置时间） |
| `~/.local/bin/dodo` | 命令入口 |
| `~/.config/systemd/user/dodomux.service` | 用户级服务（`dodo service install` 生成） |

安装器可用的环境变量：`DODOMUX_VERSION`（指定版本）、`DODOMUX_INSTALL_ROOT`（安装目录）、`DODOMUX_BIN_DIR`（`dodo` 命令目录）、`DODOMUX_NODE`（自带 Node.js 24 时使用）。

## 故障排查

| 现象 | 处理 |
|---|---|
| `dodo start` 提示 “not configured for a safe public deployment” | 运行 `dodo setup`；DodoMux 不会在缺少 HTTPS 配置时启动 |
| 手机打开页面显示 421 | 反向代理没有转发原始 `Host`：nginx 加 `proxy_set_header Host $host;` |
| 页面显示 “DodoMux only serves HTTPS” | 代理把 HTTP 请求转发了进来：让 80 端口跳转到 443 |
| 页面能打开但实时内容不更新 | 代理不支持 WebSocket，见 [DEPLOY.md](DEPLOY.md) 的 `Upgrade`/`Connection` 配置 |
| 换了域名后无法登录 | Passkey 绑定在 `RP_ID` 上，换域名后需要重新 `dodo pair` |
| 退出登录后服务停止 | `sudo loginctl enable-linger $USER` |
| 服务日志 | `dodo service logs -f` |
