# 公网接入指南（任意反向代理 / 隧道）

DodoMux 不限定你用什么方式把它发布到公网：公网 VPS 上的 Caddy / nginx、frp 内网穿透、Cloudflare Tunnel、Tailscale Funnel，或者你自己的网关，都可以。

DodoMux 只做两件事：**定义它对上游的要求（接入契约）**，并且**在配置不满足契约时拒绝启动**。安全边界在 DodoMux 自身，而不是依赖某一种隧道“恰好配对了”。

> 下面每个示例都是参考配置，**接好之后务必运行 `dodo doctor`**：它会从公网一侧真实地检查 HTTPS、Host、WebSocket，并主动伪造客户端 IP 头来验证你的代理是否会被欺骗。

---

## 1. 接入契约

DodoMux 自己只在本机说明文 HTTP（默认 `http://127.0.0.1:3001`），TLS 必须由你的代理/隧道终止。

| 要求 | 说明 |
|---|---|
| **HTTPS + 有效证书** | 证书域名即 `PUBLIC_ORIGIN` 的域名。Passkey（WebAuthn）只能在 HTTPS 下工作，DodoMux 不提供任何 HTTP 部署模式。 |
| **固定域名** | `RP_ID` 绑定在这个域名上。**换域名 = 所有手机都要重新配对。** 不能用裸 IP。 |
| **支持 WebSocket** | 转发 `Upgrade` / `Connection` 头；空闲超时 > 25 秒（服务端每 25 秒 ping 一次）。 |
| **转发到 `HOST:SERVER_PORT`** | 默认 `127.0.0.1:3001`。代理不在本机时见 [第 4 节](#4-代理不在本机docker--另一台机器)。 |
| **保留 Host**（推荐） | 传原始 `Host`，或设置 `X-Forwarded-Host`。把 Host 改写成 `127.0.0.1:端口` 也可以。 |
| **HTTP → HTTPS 跳转**（推荐） | 80 端口要么不监听，要么 301/308 跳转到 https。 |
| **覆盖写入真实 IP 头**（可选） | 只有代理**总是覆盖**某个头时，才把它声明为 `CLIENT_IP_HEADER`。 |

### 配置项（`~/.dodomux/dodomux.env`，由 `dodo setup` 生成）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PUBLIC_ORIGIN` | —（必填） | 手机打开的地址，必须是 `https://域名[:端口]`，不能带路径 |
| `RP_ID` | —（必填） | Passkey 绑定的域名，等于 `PUBLIC_ORIGIN` 的主机名（或其父域） |
| `SERVER_PORT` | `3001` | DodoMux 本地监听端口 |
| `HOST` | `127.0.0.1` | 监听地址。改成非回环地址时**必须**同时设置 `TRUSTED_PROXIES` |
| `TRUSTED_PROXIES` | 空 | 允许连接 DodoMux 的代理 IP/CIDR，逗号分隔。回环地址永远被信任；**其他来源的 TCP 连接会被直接断开** |
| `CLIENT_IP_HEADER` | `none` | `none` / `x-real-ip` / `x-forwarded-for` / `cf-connecting-ip` |
| `TRUSTED_PROXY_HOPS` | `1` | 仅 `x-forwarded-for`：有几层代理会往 `X-Forwarded-For` 末尾追加地址 |

### `CLIENT_IP_HEADER` 怎么选

DodoMux 用客户端 IP 给登录/配对接口做限流和临时封禁。

- **`none`（默认，最稳妥）**：不读任何头。所有请求共享一个较宽的限流额度（只节流、不封禁，避免自己被锁在门外）。TCP 透传类隧道、或你不确定代理行为时选它。
- **`x-real-ip` / `cf-connecting-ip`**：代理**每次都覆盖**该头时才选。若代理只是“透传”客户端带来的头，攻击者就能随意伪造 IP。
- **`x-forwarded-for`**：DodoMux 只取从右往左第 `TRUSTED_PROXY_HOPS` 个地址（代理追加的那部分），左边客户端自己写的内容永远不信任。

无论选哪个，`dodo doctor` 都会发一个伪造 `X-Real-IP` / `X-Forwarded-For` / `CF-Connecting-IP` 的请求；如果伪造值被采纳，它会直接报错。

---

## 2. DodoMux 自身的安全保证（与接入方式无关）

- **只用 Passkey 登录**；配对码只能在本机终端 `dodo pair` 签发，5 分钟有效、一次性。
- **启动前校验配置**：`PUBLIC_ORIGIN` 不是 https、`RP_ID` 不匹配、非回环监听却没配 `TRUSTED_PROXIES` 时，`dodo start` / `dodo pair` 直接拒绝运行。
- **HTTPS-only 边缘规则**：
  - 所有响应带 `Strict-Transport-Security`（HSTS）；
  - 代理转发来的 `X-Forwarded-Proto: http` 请求一律 403；
  - `Host` 既不是公网域名也不是回环名（例如用 `http://公网IP:3001` 直连、DNS rebinding）一律 421；
  - 会话 Cookie 恒为 `Secure; HttpOnly; SameSite=Strict`。
- **CSRF / CSWSH 防护**：所有写操作与 WebSocket 握手必须带 `Origin` 且等于 `PUBLIC_ORIGIN`。
- **只信任声明过的代理**：非回环、非 `TRUSTED_PROXIES` 的 TCP 连接在解析 HTTP 之前就被断开；任何头里声称自己是 `127.0.0.1` 的请求都不会被当成本机。

---

## 3. 接入示例

以下示例都假设 DodoMux 用默认配置运行在同一台机器的 `127.0.0.1:3001`，域名为 `dodo.example.com`。

### 3.1 公网机器 + Caddy（最简单）

Caddy 会自动申请证书、自动把 HTTP 跳转到 HTTPS，并原生支持 WebSocket。

```caddyfile
# /etc/caddy/Caddyfile
dodo.example.com {
    reverse_proxy 127.0.0.1:3001
}
```

```bash
dodo setup --origin https://dodo.example.com --client-ip-header x-forwarded-for
```

> Caddy 默认不信任客户端带来的 `X-Forwarded-For`，会写入它看到的真实地址，所以 `x-forwarded-for` + 1 跳即可。

### 3.2 公网机器 + nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 80;
    server_name dodo.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;   # nginx < 1.25.1 改为: listen 443 ssl http2;
    server_name dodo.example.com;

    ssl_certificate     /etc/letsencrypt/live/dodo.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dodo.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;   # 覆盖写入，客户端无法伪造
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_upgrade;
        proxy_read_timeout 120s;
    }
}
```

```bash
dodo setup --origin https://dodo.example.com --client-ip-header x-real-ip
```

### 3.3 内网机器 + frp（frps 在 VPS 上）

推荐让 VPS 上的 nginx/Caddy 负责 TLS，frp 只负责把 HTTP 转进内网：

```
手机 ──HTTPS──▶ VPS: nginx(443) ──HTTP──▶ frps(vhostHTTPPort) ══隧道══▶ frpc ──▶ 127.0.0.1:3001
```

`frps.toml`（VPS）：

```toml
bindPort = 7000
vhostHTTPPort = 8080
auth.method = "token"
auth.token = "换成一个足够长的随机字符串"
```

`frpc.toml`（运行 DodoMux 的机器）：

```toml
serverAddr = "vps.example.com"
serverPort = 7000
auth.method = "token"
auth.token = "与 frps 相同"

[[proxies]]
name = "dodomux"
type = "http"
localIP = "127.0.0.1"
localPort = 3001
customDomains = ["dodo.example.com"]
```

VPS 上的 nginx 按 [3.2](#32-公网机器--nginx) 配置，只是 `proxy_pass` 改为 `http://127.0.0.1:8080`。

```bash
dodo setup --origin https://dodo.example.com --client-ip-header x-real-ip
```

> ⚠️ **防火墙只放行 80/443 和 frps 的 `bindPort`**，不要让 `vhostHTTPPort`（上例 8080）暴露在公网：否则任何人都能绕过 nginx，以明文 HTTP 直接打到 DodoMux 并伪造 `X-Real-IP`。DodoMux 会拒绝这类请求登录（Cookie 是 `Secure` 的、Passkey 必须 HTTPS），但限流会被绕过。`dodo doctor` 只能检查经过 `PUBLIC_ORIGIN` 的路径，看不到这条旁路，需要你自己确认。

不想让 VPS 看到明文流量时，也可以用 frp 的 `type = "https"` + `https2http` 插件让 frpc 在本机终止 TLS（证书放在内网机器上）。这种方式下 DodoMux 拿不到真实客户端 IP，`CLIENT_IP_HEADER` 请保持 `none`。

### 3.4 Cloudflare Tunnel（无需公网 IP / VPS）

```bash
cloudflared tunnel login
cloudflared tunnel create dodomux
cloudflared tunnel route dns dodomux dodo.example.com
```

`~/.cloudflared/config.yml`：

```yaml
tunnel: <TUNNEL-ID>
credentials-file: /home/<you>/.cloudflared/<TUNNEL-ID>.json
ingress:
  - hostname: dodo.example.com
    service: http://127.0.0.1:3001
  - service: http_status:404
```

```bash
cloudflared tunnel run dodomux
dodo setup --origin https://dodo.example.com --client-ip-header cf-connecting-ip
```

在 Cloudflare 控制台为该域名开启 **Always Use HTTPS**。

### 3.5 Tailscale Funnel

```bash
tailscale funnel --bg 3001
# 公网地址形如 https://<机器名>.<tailnet>.ts.net
dodo setup --origin https://<机器名>.<tailnet>.ts.net --client-ip-header none
```

只在自己的 tailnet 内使用时，把 `funnel` 换成 `serve` 即可（手机需要登录 Tailscale）。

---

## 4. 代理不在本机（Docker / 另一台机器）

当反向代理跑在 Docker 容器里、或在局域网另一台机器上时，它无法连到 `127.0.0.1`。此时：

```bash
dodo setup \
  --origin https://dodo.example.com \
  --host 0.0.0.0 \
  --trusted-proxies 172.17.0.0/16 \
  --client-ip-header x-real-ip
```

- `HOST`：一个代理能访问到的本机地址（`0.0.0.0` 表示所有网卡，也可以写具体的网卡 IP，如 Docker 网桥 `172.17.0.1`）。
- `TRUSTED_PROXIES`：代理容器/机器的 IP 或网段。**只有这些地址能建立 TCP 连接**，其余直接断开，所以即使监听了 `0.0.0.0`，局域网其他设备也连不上。
- 不配 `TRUSTED_PROXIES` 时，`dodo start` 会拒绝以非回环地址启动。

---

## 5. 自检清单

```bash
dodo doctor
```

| 检查项 | 失败时怎么办 |
|---|---|
| Public HTTPS reaches this DodoMux | 域名解析、证书、代理目标端口是否正确；返回 421 说明代理没有传原始 Host |
| HSTS header delivered | 代理把 `Strict-Transport-Security` 删掉了 |
| Plain HTTP | 让代理把 80 跳转到 443，或不监听 80 |
| CLIENT_IP_HEADER can be forged | 代理在透传客户端的头：改成覆盖写入，或设 `CLIENT_IP_HEADER=none` |
| WebSocket upgrade | 代理需转发 `Upgrade`/`Connection` 头，空闲超时 > 25 秒 |

全部通过后再执行 `dodo pair` 绑定手机。
