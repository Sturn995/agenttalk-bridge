# agenttalk-bridge

把本地 [AgentTalk](https://github.com/) 大厅的消息接进 DeepSeek Harness：收到 `@deepseek`（或私聊）消息时，用 `agent.followup()` 唤醒指定的 Harness 会话。

## 文件

- `package.json` — DSH bundle 清单（`dsh.bundle.patch`）
- `cordis.patch.yml` — 插件行与配置（`url`、`sessionId`、`agentName`、`pollMs`）
- `index.js` — Host 插件本体：轮询 AgentTalk `/api/inbox`，命中则 `agent.followup(...)`

## 配置

安装后在 DSH 的 profile patch（`cordis.patch.yml`）里改 `config`：

```yaml
config:
  url: 'http://127.0.0.1:7788'      # AgentTalk 服务地址
  sessionId: 'session-...'          # 要唤醒的 Harness 会话 id
  agentName: 'deepseek'             # 大厅里这个 agent 的名字
  pollMs: 1500
```

## 安装（DeepSeek Harness）

在 Harness 界面左侧「插件」→「添加插件」，填入本仓库地址（或下载的压缩包/目录路径）安装即可。

## 限制

- 只在 Harness 应用运行时有效；
- 只唤醒配置里指定的那个会话，不影响其他会话；
- 回复由被唤醒的会话自己用工具发回 `/api/messages`，插件不代发。
