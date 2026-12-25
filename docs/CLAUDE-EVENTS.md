# Claude Code 结构化提问与审批

在手机的 **设置 → Claude Code 接入 → 结构化提问与审批** 中确认开启。默认关闭，与额度接入分别控制。**从 2.7.0 升级时，原有的只读 Hook 继续只读。** 点击「启用手机作答」并确认后，新的请求才可以直接在对话页回答。旧版开关或旧客户端不会自动获得回传权限。

<img src="./claude-events.webp" alt="开启结构化提问与审批前的确认说明" width="390">

继续在 tmux 中启动普通交互式 Claude Code。电脑端可以随时作答，无需专用启动器、Agent SDK、Channels 或新的登录。Claude Code 是否热加载设置取决于版本和信任设置。验证时建议在开启后新建一个会话，已经出现的问题不会补发。

## 如何作答

| 交互 | 手机操作 |
| --- | --- |
| 选择题 | 同一张卡片支持单选、多选和自填。多道题填完后一起提交。 |
| 计划 | 查看计划后批准，或填入修改意见并要求修改。要求修改会拒绝本次计划并把意见交给 Claude。 |
| Bash、Edit、Write | 核对命令或文件改动后允许一次或拒绝。长期授权、自动模式等操作请在终端处理。 |
| 未支持的工具、请求已过期、服务刚重启或 Hook 未开启 | 有等待记录时显示 `WAIT`。点击「打开终端」直接操作，终端标签始终可用。 |

官方 [PermissionRequest](https://code.claude.com/docs/en/hooks#permissionrequest-decision-control) 在等待用户时运行。每次调用通过本机私有 Unix 套接字保持一条独立连接，手机提交的决定只会返回这次调用。选择题由服务端按原选项整理答案，脚本将其与原始问题一同写入 `decision.updatedInput`。批准计划时返回原始工具输入。DodoMux 不授予持久权限，也不会把回答转成 tmux 按键。

提交时复核窗格、进程代际、原生会话、等待时间戳与当前连接。脚本输出前再次核验进程和等待状态。电脑和手机都可以先答，最终以 Claude 接受的决定为准。连接关闭、重复提交、请求变更时不再转发。DodoMux 退出、脚本超时或未收到明确回答时不会自动允许或拒绝。回传窗口最多 10 分钟，之后仍可在终端回答。

## 设置、数据和通知

- 启用后向 Claude Code 用户设置追加 `UserPromptSubmit`、`PermissionRequest`、`Stop` 和 `SessionEnd`，保留其他 Hook 和状态栏。默认文件为 `~/.claude/settings.json`。若使用 `CLAUDE_CONFIG_DIR`，服务、CLI 和卸载命令应使用相同目录。关闭或卸载时移除 DodoMux 添加的注册与脚本。
- 用户级脚本只处理可核验的 tmux 交互进程，忽略子代理。配对设备可查看问题、计划、待审批命令和文件改动，它们可能含有敏感信息。脚本不会根据计划路径自行读取文件。服务只在内存中保留最多 128 项，回传请求最多 10 分钟，旧版只读预览最多 30 分钟。新一轮输入、停止、会话结束、关闭或重启时清理。事件正文不写入日志和推送。
- Hook 唤醒状态刷新。即使关闭 Hook，仍可通过已验证的进程记录判断忙碌和等待，回复完成仍需核对会话记录。进程记录缺失或不匹配时，只用可验证的会话记录和真实终端。旧版 CLI 可能无法报告所有等待状态。
- 列表、对话、通知和回答均不解析终端屏幕。只有终端视图需要原始输出。Codex 继续使用共享 app-server。

## 可选的 Channels 审批原型

普通开关不会安装或开启 Channels。旧版只读 Hook 配合单独注册的 Channels 原型仍可测试 Bash 的单次允许或拒绝。存在直接回传的 Hook 时优先使用 Hook。它通过标准输入输出提供 MCP 服务，需单独注册到允许使用自定义 Channel 的测试会话。参考 [Claude Channels 权限转发](https://code.claude.com/docs/en/channels-reference#relay-permission-prompts) 和[预览期限制](https://code.claude.com/docs/en/channels#research-preview)。

在符合组织策略的本地开发环境，可将下面的 MCP 配置单独保存为测试文件。把示例主目录改为实际的绝对路径。不要把本机路径提交到项目。

```json
{
  "mcpServers": {
    "dodomux": {
      "command": "/home/example/.dodomux/claude-events/observe.sh",
      "args": ["--channel"]
    }
  }
}
```

按官方开发预览方式，仅在明确允许测试开发中 Channel 的环境内启动一次性测试会话。

```bash
claude --mcp-config /path/to/test-mcp.json --dangerously-load-development-channels server:dodomux --
```

出现 `Channels are not currently available` 时，继续用普通终端方式。命令预览须与当前等待事件里的原始 Bash 命令完全一致。预览被折叠、脱敏、截断或无法解析时不启用协议审批。原型连接最多等待两分钟，断线、重复或过期的回答不能改发为终端按键。手机发出决定后以 Claude 的界面和任务状态为准，电脑端也可以先回答。

## 验证范围

- 本地 Claude Code 2.1.358、隔离 HOME、独立 tmux、真实 DodoMux API 和模拟模型响应。验证单题、多题多选、计划批准和退回修改、Bash、Edit、Write。电脑先答后手机重放返回 409。
- 390 × 844 浏览器视口和模拟接口，验证只读模式升级确认、表单刷新、自填和计划反馈。自动化测试覆盖连接断开、旧请求、身份变化和只读降级。
- Channels 仅做本地协议回放。未验证真实模型、真实账号 Channels 或手机锁屏推送投递。
