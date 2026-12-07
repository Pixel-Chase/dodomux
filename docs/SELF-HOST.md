# 自托管运维说明

安装、升级、回滚与卸载的操作步骤见 [INSTALL.md](INSTALL.md)，公网接入见 [DEPLOY.md](DEPLOY.md)。本文记录这些操作背后的约定。

## 发布物

每个版本在 GitHub Releases 发布三个文件：

| 文件 | 说明 |
|---|---|
| `dodomux-server-<版本>-linux-x64-node24.tar.gz` | 服务端发布包：前端、编译后的服务端，以及 Linux x64 / Node 24 的原生模块 |
| `dodomux-server-<版本>-linux-x64-node24.tar.gz.sha256` | 发布包的 SHA-256 |
| `install.sh` | 安装器 |

发布包只由 `.github/workflows/release.yml` 在 `main` 上构建（Ubuntu 22.04 / glibc 2.35），发布前会在 Ubuntu 22.04 与 24.04 上用 `install.sh` 真实安装、启动并检查 `/health`。不要在 GitHub 网页上手动创建或发布 Release：它没有发布包，却会成为 Latest，导致 `install.sh` 和 `dodo update` 下载失败。`.github/workflows/release-guard.yml` 会把这样的 Release 改回草稿。npm 仓库、容器镜像、源码目录都不是发布物。

## 零侵入约定

- 共享 Codex 任务由服务用户的 Codex 后台管理，终端会话由 `tmux` 管理。DodoMux 停止、重启、升级、卸载都**不会**结束 tmux 中的任务。
- DodoMux 启动的 tmux 会话放在独立的 `systemd-run --user --scope` 中，不属于 `dodomux.service` 的 cgroup，因此 `systemctl --user stop dodomux` 不会波及它们。

## 升级与回滚

- 每个版本解压到 `~/.dodomux/releases/<版本>` 后不再修改；`~/.dodomux/current` 通过 `rename` 原子切换。
- `dodomux.service` 通过 `current` 启动，所以升级只需重启服务（`install.sh` 会自动完成）。
- 回滚 = 用 `DODOMUX_VERSION` 重新运行 `install.sh`。注意：如果新版本做过数据库迁移，回到旧版本前请先备份数据库。

## 备份

需要备份的只有：

```bash
~/.dodomux/dodomux.env    # 配置
~/.dodomux/dodomux.db*    # 数据库（含已绑定设备与会话签名密钥）
```

在服务停止时复制，或使用 `sqlite3 ~/.dodomux/dodomux.db ".backup /path/to/backup.db"`。备份文件包含签名密钥，请按密码同等级别保管。

## 迁移到另一台机器

1. 新机器运行 `install.sh`；
2. 复制上面两个备份文件到新机器的 `~/.dodomux/`（权限 700/600）；
3. 把反向代理指向新机器，`dodo doctor` 确认通过。

只要 `RP_ID`（域名）不变，手机上已有的 Passkey 可以继续使用。
