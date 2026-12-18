# cursor-acp-usage

给 Zed 里的 Cursor 官方 ACP agent 补上上下文用量显示。

## 这是什么

Zed 的 External Agent 注册表里，Cursor 使用的是 Cursor 官方实现：`agent acp`（兼容旧命令名 `cursor-agent acp`）。当前官方 ACP **不会发送 `usage_update`**，`session/prompt` 响应里也没有 usage，所以 Zed 里看不到上下文占用。

Cursor CLI 自己（交互式终端界面）会把上下文用量写进本地会话库：

```text
~/.cursor/acp-sessions/<sessionId>/store.db
```

这个项目是一个很薄的 ACP 代理：

1. 启动并透传官方 Cursor CLI（`agent acp` / `cursor-agent acp`）的所有 ACP 消息；
2. 从本机会话库读取 Cursor 自己记录的 `token_details`（`used_tokens` / `max_tokens`）；
3. 向客户端（Zed）补发标准 ACP `usage_update` 通知。

它不 fork、不替换 Cursor 的 ACP 实现，因此会话恢复、权限确认、模型选择、subagent 等行为仍然由官方 CLI 处理。

## Cursor 在 Zed 中怎么配置

先给结论：**两种方式都可以，而且共用同一套 Cursor 登录态和会话库。**

- **方式 A（推荐）**：继续用 Zed 的 External Agents / ACP Registry 安装 Cursor，不需要手动安装 `agent` / `cursor-agent`。代理会自动找到 Zed 下载的 Cursor 官方二进制。
- **方式 B**：手动安装 Cursor CLI，不需要在 Zed 里再装一遍 Cursor External Agent。代理会从 `PATH` 或 `~/.local/bin` 找到 `agent`（主命令）或 `cursor-agent`（兼容旧名）。

无论哪种方式，都需要额外添加一个自定义 agent `cursor-usage`，因为 Zed 的 Registry 条目不能改启动命令（后文解释）。

### 方式 A：继续使用 Zed 的 External Agents（推荐）

1. 在 Zed 打开命令面板，执行 `zed: acp registry`；或打开 Agent Settings → External Agents → Add Agent → Install from Registry，选择 **Cursor** 并安装。
2. Zed 会从 Cursor 官方下载二进制到自己的目录，不需要你手动安装 `agent` / `cursor-agent`：

```text
# Linux
~/.local/share/zed/external_agents/registry/cursor/v_<version>_<hash>/dist-package/cursor-agent

# macOS
~/Library/Application Support/Zed/external_agents/registry/cursor/v_<version>_<hash>/dist-package/cursor-agent

# Windows
%LOCALAPPDATA%\Zed\external_agents\registry\cursor\v_<version>_<hash>\dist-package\cursor-agent.cmd
```

如果设置了 `XDG_DATA_HOME`，Linux 下是 `$XDG_DATA_HOME/zed/external_agents/...`。

3. 登录 Cursor。以下任一方式都可以，登录结果都会写入 `~/.cursor`，两边共用：
   - 新建一个官方 `Cursor` 线程，按 Zed 提示完成登录；
   - 或者在终端执行 `agent login`（如果你同时有手动安装的 CLI；`cursor-agent login` 是兼容旧名）。
4. 保留 Registry 里的官方 `Cursor`。它负责下载和更新 Cursor 二进制，也可以作为没有上下文用量显示时的回退。
5. 按后文 [配置 Zed](#配置-zed) 添加 `cursor-usage` 自定义 agent。代理会自动发现 Zed 下载的 Cursor 二进制，不需要设置 `CURSOR_AGENT_BIN`。

> **为什么不能直接把 Registry 的 `cursor` 换成代理？**
>
> 从 Zed 源码看，Registry 条目的设置只支持 `env`、`default_mode`、`default_config_options`、`favorite_config_option_values`，不支持覆盖 `command` / `args`。
>
> 所以正确做法是：保留 `"cursor": { "type": "registry" }`，再添加一个 `"cursor-usage": { "type": "custom", ... }`，在 Agent Panel 里选择 `cursor-usage` 开线程。

### 方式 B：手动安装 Cursor CLI

macOS / Linux / WSL：

```bash
curl https://cursor.com/install -fsS | bash
agent --version
agent status
agent login
```

官方安装脚本当前会安装：

- `~/.local/bin/agent`：主命令
- `~/.local/bin/cursor-agent`：兼容旧名
- 两者都指向 `~/.local/share/cursor-agent/versions/<version>/cursor-agent`

如果 `~/.local/bin` 不在 `PATH` 里，按脚本提示把它加入 shell 配置。Windows 可以直接使用上面的方式 A，或按 Cursor 官方文档安装 CLI。

这种方式下不需要安装 Zed Registry 里的 Cursor，直接添加 `cursor-usage` 自定义 agent 即可。如果同时保留了 Registry 里的 Cursor 也没问题，代理会优先使用 `PATH` 上的手动 CLI。

### 两种方式的关系

| | 方式 A：Zed ACP Registry | 方式 B：手动 CLI |
|---|---|---|
| 是否需要手动装 Cursor CLI | 不需要 | 需要 |
| 是否需要保留 Zed 里的 Cursor | 建议保留（下载/更新二进制、回退） | 可选 |
| 登录态位置 | `~/.cursor` | `~/.cursor` |
| 代理如何找到二进制 | 自动发现 Zed Registry 目录 | 自动发现 `PATH` 或 `~/.local/bin` |
| 上下文用量 | 通过 `cursor-usage` 显示 | 通过 `cursor-usage` 显示 |

如果你在 Zed 里通过 `cursor-usage` 的登录按钮登录，代理会把 ACP `authenticate` 请求透传给官方 Cursor 进程，登录流程和官方 Cursor 线程一致。

## 工作原理

```text
Zed  <-- ACP NDJSON -->  cursor-acp-usage  <-- ACP NDJSON -->  Cursor CLI (agent acp)
                                |                                   ^
                                | 只读                              | 自动定位
                                v                                   |
            ~/.cursor/acp-sessions/<sessionId>/store.db   PATH / ~/.local/bin / Zed ACP Registry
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
- Cursor 官方 agent 二选一：Zed External Agents 中安装 Cursor，或手动安装 Cursor CLI（`agent` / `cursor-agent`）
- Zed 支持 `usage_update`（1.10+ 已支持，界面会显示上下文环，80% 时告警）

## 安装 cursor-acp-usage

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

打开命令面板，执行 `zed: open settings`，在 `settings.json` 中加入自定义 agent。

使用 Zed ACP Registry 里的 Cursor（方式 A）时，完整配置通常如下：

```json
{
  "agent_servers": {
    "cursor": {
      "type": "registry"
    },
    "cursor-usage": {
      "type": "custom",
      "command": "cursor-acp-usage",
      "args": [],
      "env": {}
    }
  }
}
```

如果使用手动安装的 Cursor CLI（方式 B），可以省略 `cursor` 这一项：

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

先执行 `which node` 确认绝对路径。使用手动安装的 Cursor CLI 时，如果 `PATH` 里找不到 `agent` / `cursor-agent`，可以在 `env` 里显式设置 `CURSOR_AGENT_BIN`。

## 修改上下文长度（256K / 500K）与模型参数

Zed 只会对内置 agent ID `cursor` 发送 `clientCapabilities._meta.parameterizedModelPicker = true`，对自定义的 `cursor-usage` 不会发送。Cursor ACP 收不到这个能力时会退回 `variants` 模式：模型列表里只显示一个预选好的 variant，看不到 `Context`、`Effort`、`Fast` 这些参数。

本代理会在 Zed 发来的 `initialize` 请求中自动补上：

```json
{
  "clientCapabilities": {
    "_meta": {
      "parameterizedModelPicker": true
    }
  }
}
```

原有 `clientCapabilities` 和 `_meta` 字段会保留；如果客户端已经显式设置了 `parameterizedModelPicker`，则尊重原值。这样 Cursor ACP 会返回完整的参数化配置项，Zed 的模型选择器里就能看到：

- `Model`
- `Context`（Grok 4.7 可选 `256K` / `500K`）
- `Effort`（Low / Medium / High / Extra High）
- `Fast`（Off / Fast）

操作步骤：

1. 更新 `cursor-acp-usage`，然后重启 Zed 或重新打开 `cursor-usage` 线程，让代理重新执行 `initialize`；
2. 在 Agent Panel 的模型选择器里选择 `Grok 4.7`；
3. 在 `Context` 中选择 `256K` 或 `500K`，`Effort` 和 `Fast` 同理。

选择结果会保存在 `~/.cursor/cli-config.json` 的 `selectedModel.parameters` 中；旧的 `~/.cursor/acp-config.json` variant 选择会在首次参数化会话时自动迁移。

如果需要调整注入行为，可以在 Zed 的 `env` 中设置：

```json
{
  "agent_servers": {
    "cursor-usage": {
      "type": "custom",
      "command": "cursor-acp-usage",
      "args": [],
      "env": {
        "CURSOR_ACP_USAGE_PARAMETERIZED_PICKER": "auto"
      }
    }
  }
}
```

- `auto`（默认）：只在 `clientInfo.name` 为 `zed` 时注入；
- `1` / `always`：对所有客户端注入；
- `0` / `never`：关闭注入。

## Cursor 二进制查找顺序

代理按以下顺序寻找 Cursor 官方二进制：

1. `--cursor-bin <path>` 或环境变量 `CURSOR_AGENT_BIN`
2. `PATH` 上的 `agent`（Cursor CLI 主命令）
3. `PATH` 上的 `cursor-agent`（兼容旧名）
4. `~/.local/bin/agent`（Cursor 安装脚本默认位置）
5. `~/.local/bin/cursor-agent`（兼容旧名）
6. Zed ACP Registry 下载的 Cursor 二进制（取最新版本）

开启 `--debug` 或 `CURSOR_ACP_USAGE_DEBUG=1` 时，stderr 会打印实际使用的二进制和来源：

```text
[cursor-acp-usage] using cursor binary: /home/you/.local/share/zed/external_agents/registry/cursor/v_2026.12.15_.../dist-package/cursor-agent (Zed ACP Registry 2026.12.15)
```

查看 Zed 下载的 Cursor 二进制路径：

```bash
# Linux
ls -d ~/.local/share/zed/external_agents/registry/cursor/v_*/dist-package/cursor-agent | sort -V | tail -1

# macOS
ls -d "$HOME/Library/Application Support/Zed/external_agents/registry/cursor"/v_*/dist-package/cursor-agent | sort -V | tail -1
```

如果需要强制使用某个二进制（例如同时装了手动 CLI 和 Zed Registry，但想固定用 Zed 那份），在 Zed 配置的 `env` 里设置：

```json
{
  "agent_servers": {
    "cursor-usage": {
      "type": "custom",
      "command": "cursor-acp-usage",
      "args": [],
      "env": {
        "CURSOR_AGENT_BIN": "/absolute/path/to/agent"
      }
    }
  }
}
```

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
[cursor-acp-usage] using cursor binary: .../dist-package/cursor-agent (Zed ACP Registry 2026.12.15)
[cursor-acp-usage] session 2afbdc36-...: usage used=70223 size=500000
```

## 命令行选项与环境变量

| 选项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `--cursor-bin <path>` | `CURSOR_AGENT_BIN` | 自动发现 | 强制指定 Cursor CLI 二进制 |
| `--poll-ms <ms>` | `CURSOR_ACP_USAGE_POLL_MS` | `500` | prompt 执行期间的轮询间隔；`0` 关闭轮询，只在轮次结束后更新 |
| `--debug` | `CURSOR_ACP_USAGE_DEBUG=1` | 关闭 | 向 stderr 输出诊断日志 |
| - | `CURSOR_ACP_USAGE_PARAMETERIZED_PICKER` | `auto` | 是否向 Cursor ACP 注入参数化模型选择能力：`auto`、`1`/`always`、`0`/`never` |
| `-- <args>` | - | - | 追加透传给 `agent acp` 的参数 |
| `-h` / `--help` | - | - | 显示帮助 |
| `-v` / `--version` | - | - | 显示版本 |

会话库路径解析与 Cursor CLI 保持一致：

1. `CURSOR_CONFIG_DIR`
2. 否则 `${XDG_CONFIG_HOME}/cursor`
3. 否则 `~/.cursor`

## 常见问题

**我已经在 Zed External Agents 里装了 Cursor，还需要手动安装 `agent` / `cursor-agent` 吗？**

不需要。代理会自动找到 Zed ACP Registry 下载的 Cursor 官方二进制。只要保证 Registry 里的 Cursor 保持安装，用来下载和更新二进制即可。

**我手动装了 Cursor CLI，还需要在 Zed 里装 Cursor 吗？**

不需要。直接添加 `cursor-usage` 自定义 agent 即可。代理会依次检查 `PATH` 和 `~/.local/bin` 上的 `agent` / `cursor-agent`。如果不想用 `cursor-usage` 时也能正常对话，可以再保留官方 Cursor。

**同时装了两种，代理用哪个？**

默认优先 `PATH` 上的 `agent`，其次是 `cursor-agent`，再是 `~/.local/bin/agent` / `~/.local/bin/cursor-agent`，最后才是 Zed Registry 下载的二进制。可以用 `--debug` 查看实际选择，或用 `CURSOR_AGENT_BIN` 强制指定。

**为什么不能把 Registry 的 Cursor 直接换成代理？**

Zed Registry 条目只支持 `env`、`default_mode`、`default_config_options` 等设置，不能修改 `command` / `args`。因此必须新增一个 `type: "custom"` 的 `cursor-usage` 条目去启动代理。

**之前能改 Grok 4.7 的 256K / 500K，现在模型菜单里看不到了？**

因为 Zed 只给内置 `cursor` agent 发送 `parameterizedModelPicker` 能力，自定义的 `cursor-usage` 不会收到。更新到最新 `cursor-acp-usage` 并重启 Zed/线程后，代理会自动补上这个能力，`Context`（256K / 500K）、`Effort`、`Fast` 会重新出现在模型选择器里。如果仍然看不到，可以在 `env` 里设置 `CURSOR_ACP_USAGE_PARAMETERIZED_PICKER=1` 后重试。

**看不到上下文用量**

1. 打开 `CURSOR_ACP_USAGE_DEBUG=1`，确认日志里找到了 Cursor 二进制；
2. 确认 Node.js >= 22.5：`node --version`；
3. 确认 Zed 版本较新（支持 `usage_update`）；
4. 确认 `~/.cursor/acp-sessions/<sessionId>/store.db` 存在；
5. 如果是桌面图标启动 Zed，检查 `PATH` 或改用绝对路径配置。

**`Cannot find module 'node:sqlite'`**

升级 Node.js 到 22.5 或更高版本。

**升级 Cursor CLI 后不再显示**

`store.db` 是 Cursor 的内部格式，不是公开 API。字段变化时代理会静默跳过，不影响正常对话；欢迎提交 issue 更新解析逻辑。

**会不会影响会话恢复或工具权限？**

代理透传原始 ACP 消息，额外只做两件事：在 Zed 的 `initialize` 请求中补充 `parameterizedModelPicker` 能力（保留已有字段），以及在轮次中追加 `session/update`（`usage_update`）通知。`session/new`、`session/load`、`session/prompt`、权限请求、终端和文件系统调用都原样透传。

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
- Cursor 二进制自动发现测试（PATH、`~/.local/bin`、Zed ACP Registry 的 Linux/macOS/Windows 路径）；
- 使用假 ACP agent 的端到端代理测试（`initialize`、`session/new`、`session/prompt`、`session/load`、轮询与最终 `usage_update`）；
- CLI 参数和错误处理测试。

已在 Node.js 24.6.0、`agent 2026.12.15-99da7c2`（`cursor-agent` 兼容名）、Zed ACP Registry 安装的 Cursor 上验证。

## License

[MIT](LICENSE)
