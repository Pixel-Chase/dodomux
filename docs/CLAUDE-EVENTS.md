# Claude Code 结构化提问与审批

在手机的 **设置 → Claude Code 接入 → 结构化提问与审批** 中确认开启。默认关闭，和额度接入分别控制。照常在 tmux 里启动交互式 Claude Code 即可。无需交出会话控制权，无需执行 `claude -p` 或重新恢复会话。已打开的会话能否热加载设置取决于 Claude Code 版本和信任设置。新事件从启用后开始生效，已经打开的问题不会补发。

<img src="./claude-events.webp" alt="开启结构化提问与审批前的确认说明" width="390">

## 开启后会发生什么

- DodoMux 在 Claude Code 用户设置中追加四个命令 Hook，保留已有 Hook 和状态栏。默认文件为 `~/.claude/settings.json`。自定义 `CLAUDE_CONFIG_DIR` 时，服务、CLI 和卸载命令应使用相同的目录。关闭或卸载时只移除 DodoMux 添加的事件脚本及对应注册。
- 用户级 Hook 会在用户的 Claude 会话中运行。脚本只接受拥有匹配进程记录的交互式 tmux 会话，忽略子代理事件。服务离线时直接退出，脚本不等待手机、不返回任何审批决定。服务升级后会刷新脚本路径。
- `PermissionRequest` 采集题目、选项、计划正文、Bash 命令或编辑目标文件名。不会根据计划文件路径读文件。配对设备可以查看这些内容，注意命令和计划可能包含敏感信息。数据经本机私有 Unix 套接字传递，最多在内存保留 128 项、每项 30 分钟。新一轮输入、停止或会话结束事件会清除对应缓存。关闭功能或重启服务后缓存失效。
- `UserPromptSubmit`、`PermissionRequest`、`Stop` 和 `SessionEnd` 唤醒已有的刷新和通知流程。回复完成仍要核对会话记录，推送沿用原有订阅、去重和勿扰设置。事件正文不写入推送或日志。
- 即使关闭 Hook，DodoMux 也可只读使用已验证的 Claude 进程记录中的忙碌和等待状态。记录缺失、旧版本不提供字段、后台托管会话或身份对不上时，沿用原来的终端和会话记录判断。

## 手机回答

提问会核对问题文本、选项顺序及单选或多选类型。计划内容要能与当前屏幕对应。提交时核对窗格、进程代际、等待状态和菜单，仍由原来的终端输入逻辑执行。电脑先回答、请求发生变化或手机页面过期时，刷新后再操作。无法验证菜单时只显示可用的只读内容和“打开终端”入口。

## 可选的 Channels 审批原型

普通开关不会安装或开启 Channels。原型只支持已启用上述 Hook 的交互式 Claude Code 中的 Bash 单次允许或拒绝。它通过标准输入输出提供 MCP 服务，需单独注册到允许使用自定义 Channel 的测试会话。参考 [Claude Channels 权限转发](https://code.claude.com/docs/en/channels-reference#relay-permission-prompts) 和[预览期限制](https://code.claude.com/docs/en/channels#research-preview)。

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

- Claude Code 2.1.358、隔离 HOME 和独立 tmux，使用本地模拟模型响应。选择题、Bash 和带正文的退出计划模式均在回答前发出 `PermissionRequest`。选择题的等待原因为 `input needed`，后两者为 `permission prompt`。本版本的 `PermissionRequest` 不含工具调用 ID，因此以进程、会话和 `statusUpdatedAt` 关联本次等待。无需为每次工具调用都安装 `PreToolUse`。
- 390 × 844 浏览器视口，模拟登录状态，真实手机 API 和 tmux。选择题回答进入下一条审批，旧答案重放返回 409。验证了设置开关和计划卡片显示。
- Channels 已用本地 MCP 协议回放验证允许、拒绝、命令不符、重复和换轮。隔离环境的 Claude CLI 提示 Channels 不可用。未验证真实账号的 Channels、真实模型或手机锁屏推送投递。
