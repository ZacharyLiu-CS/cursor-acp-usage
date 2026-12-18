# cursor-acp-usage

给 Zed 里的 Cursor 官方 ACP agent 补上上下文用量显示。

## 这是什么

Zed 的 External Agent 注册表里，Cursor 使用的是 Cursor 官方实现：`cursor-agent acp`。当前官方 ACP **不会发送 `usage_update`**，`session/prompt` 响应里也没有 usage，所以 Zed 里看不到上下文占用。

Cursor CLI 自己（交互式终端界面）会把上下文用量写进本地会话库：

```text
~/.cursor/acp-sessions/<sessionId>/store.db
```

这个项目是一个很薄的 ACP 代理：

1. 启动并透传官方 `cursor-agent acp` 的所有 ACP 消息；
2. 从本机会话库读取 Cursor 自己记录的 `token_details`（`used_tokens` / `max_tokens`）；
3. 向客户端（Zed）补发标准 ACP `usage_update` 通知。

它不 fork、不替换 Cursor 的 ACP 实现，因此会话恢复、权限确认、模型选择、subagent 等行为仍然由官方 CLI 处理。

## 工作原理

```text
Zed  <-- ACP NDJSON -->  cursor-acp-usage  <-- ACP NDJSON -->  cursor-agent acp
                              |
                              | 只读读取
                              v
              ~/.cursor/acp-sessions/<sessionId>/store.db
```

`store.db` 里的数据链路：

1. `meta` 表的值是 hex 编码的 JSON，`latestRootBlobId` 指向 `blobs` 表中的 root blob；
2. root blob 是 protobuf `ConversationStateStructure`；
3. 第 5 个字段 `token_details` 里：
   - field 1：`used_tokens`
   - field 2：`max_tokens`

代理在以下时机读取并向 Zed 发送：

```json
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "...",
    "update": {
      "sessionUpdate": "usage_update",
      "used": 70223,
      "size": 500000
    }
  }
}
```

- `session/load` 响应后发一次，恢复已有线程的上下文环；
- 每轮 `session/prompt` 结束后强制读取一次；
- prompt 执行期间默认每 500ms 轮询一次 `latestRootBlobId`，变化时更新（和 Cursor 终端界面一致）；
- 如果官方 ACP 后续自己发送 `usage_update`，代理会识别并避免重复发送。

## 前置条件

- Node.js **>= 22.5**（使用内置 `node:sqlite`，无原生依赖）
- 已安装并登录 Cursor CLI：

```bash
cursor-agent --version
cursor-agent login
```

- Zed 支持 `usage_update`（1.10+ 已支持，界面会显示上下文环，80% 时告警）

## 安装

### 从 GitHub 全局安装（推荐）

```bash
npm install -g github:ZacharyLiu-CS/cursor-acp-usage
cursor-acp-usage --version
```

### 本地克隆安装

```bash
git clone git@github.com:ZacharyLiu-CS/cursor-acp-usage.git
cd cursor-acp-usage
npm link
cursor-acp-usage --help
```

也可以不执行 `npm link`，直接运行：

```bash
node /path/to/cursor-acp-usage/bin/cursor-acp-usage.js
```

## 配置 Zed

打开命令面板，执行 `zed: open settings`，在 `settings.json` 中加入自定义 agent：

```json
{
  "agent_servers": {
    "cursor-usage": {
      "type": "custom",
      "command": "cursor-acp-usage",
      "args": [],
      "env": {}
    }
  }
}
```

也可以在 Agent Settings → External Agents → Add Agent → Add Custom Agent 中添加。

说明：

- 保留 ACP Registry 里的官方 `Cursor` 作为回退；
- 在 Agent Panel 新建线程时选择 `cursor-usage`；
- 仓库中的示例配置见 [`examples/zed-settings.json`](examples/zed-settings.json)。

### 从桌面图标启动 Zed 时找不到命令

macOS/Linux 桌面环境启动的 Zed 往往不会加载 shell 的 `PATH`。如果出现 agent 启动失败，给 `command` 和 `args` 写绝对路径：

```json
{
  "agent_servers": {
    "cursor-usage": {
      "type": "custom",
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/cursor-acp-usage/bin/cursor-acp-usage.js"
      ],
      "env": {
        "PATH": "/absolute/path/to/node/bin:/usr/local/bin:/usr/bin:/bin"
      }
    }
  }
}
```

先执行 `which node` 和 `which cursor-agent` 确认绝对路径。`env.PATH` 需要能同时找到 `node` 和 `cursor-agent`。

## 验证

1. 在 Zed Agent Panel 新建一个 `cursor-usage` 线程；
2. 发送一条消息；
3. 一轮完成后应看到上下文用量环/百分比；达到 80% 时变为告警色。

开启调试日志：

```json
{
  "agent_servers": {
    "cursor-usage": {
      "type": "custom",
      "command": "cursor-acp-usage",
      "args": [],
      "env": {
        "CURSOR_ACP_USAGE_DEBUG": "1"
      }
    }
  }
}
```

此时 stderr 会输出类似：

```text
[cursor-acp-usage] session 2afbdc36-...: usage used=70223 size=500000
```

## 命令行选项与环境变量

| 选项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--cursor-bin <path>` | `CURSOR_AGENT_BIN` | `cursor-agent` | Cursor CLI 可执行文件 |
| `--poll-ms <ms>` | `CURSOR_ACP_USAGE_POLL_MS` | `500` | prompt 执行期间的轮询间隔；`0` 关闭轮询，只在轮次结束后更新 |
| `--debug` | `CURSOR_ACP_USAGE_DEBUG=1` | 关闭 | 向 stderr 输出诊断日志 |
| `-- <args>` | - | - | 追加透传给 `cursor-agent acp` 的参数 |
| `-h` / `--help` | - | - | 显示帮助 |
| `-v` / `--version` | - | - | 显示版本 |

路径解析与 Cursor CLI 保持一致：

1. `CURSOR_CONFIG_DIR`
2. 否则 `${XDG_CONFIG_HOME}/cursor`
3. 否则 `~/.cursor`

## 常见问题

**看不到上下文用量**

1. 确认 `cursor-agent acp` 本身能在 Zed 里正常使用；
2. 确认 Node.js >= 22.5：`node --version`；
3. 确认 Zed 版本较新（支持 `usage_update`）；
4. 确认 `~/.cursor/acp-sessions/<sessionId>/store.db` 存在；
5. 打开 `CURSOR_ACP_USAGE_DEBUG=1` 查看 stderr；
6. 如果是桌面图标启动 Zed，检查 `PATH` 或改用绝对路径配置。

**`Cannot find module 'node:sqlite'`**

升级 Node.js 到 22.5 或更高版本。

**升级 Cursor CLI 后不再显示**

`store.db` 是 Cursor 的内部格式，不是公开 API。字段变化时代理会静默跳过，不影响正常对话；欢迎提交 issue 更新解析逻辑。

**会不会影响会话恢复或工具权限？**

代理透明转发原始 ACP 消息，只额外追加 `session/update`（`usage_update`）通知。`session/new`、`session/load`、`session/prompt`、权限请求、终端和文件系统调用都原样透传。

## 已知限制

- 依赖 Cursor 本地 `store.db` 的内部 protobuf 结构，Cursor 升级可能改变；
- 只上报上下文 `used` / `size`，不上报费用（cost）和每轮输入/输出 token；
- 在 prompt 执行期间每 500ms 打开一次只读 SQLite 连接；如需关闭轮询，设置 `--poll-ms 0` 或 `CURSOR_ACP_USAGE_POLL_MS=0`；
- 官方 Cursor ACP 仍负责实际推理和计费，本代理不修改任何 Cursor 后端请求。

## 开发

```bash
npm test
```

测试使用 `node:test`，包含：

- protobuf 解码单元测试；
- `store.db` 读取与路径解析测试；
- 使用假 ACP agent 的端到端代理测试（`initialize`、`session/new`、`session/prompt`、`session/load`、轮询与最终 `usage_update`）；
- CLI 参数和错误处理测试。

已在 Node.js 24.6.0、`cursor-agent 2026.12.15-99da7c2` 上验证。

## License

[MIT](LICENSE)
