# Antigravity 的 NMG 插件

[English](README.md)

插件将 NMG 记忆／状态 MCP 工具、常驻规则（`rules/AGENTS.md`）、`nmg-memory`
Skill 以及 Antigravity 原生生命周期 hook（`SessionStart`、`PreInvocation`、
`PostToolUse`、`Stop`）打包为一个独立单元。需要本机 `PATH` 中包含 Node.js
24+，并已启动兼容的 NMG daemon；打包产物运行时不依赖此源码仓库或
`node_modules`。

## 构建与安装

在仓库根目录执行：

```text
npm run antigravity:build -- --output ./releases/antigravity
```

将生成的 `./releases/antigravity/plugin/` 目录复制到
`~/.gemini/config/plugins/nmg/`（或使用
`npm run antigravity:package -- --output ./releases/antigravity` 打成 `.tgz`）。
Antigravity 会自动发现根目录下的 `plugin.json`、`hooks.json`、`mcp_config.json`、
`rules/AGENTS.md` 与 `skills/nmg-memory/SKILL.md`。

## 生命周期行为

- `SessionStart`：若存在延续的 `ag` 工作状态，则注入启动系统消息。
- `PreInvocation`：仅在 `invocationNum === 0` 时触发（同一轮多次调工具不会重复注入），
  读取 `ag` 状态、执行自动召回并使用 `prepareContextSurface` 合成上下文，按需附加
  黑板与代码提交提醒。
- `PostToolUse`：按 `toolCall.id` 去重观察原生工具调用与 `error`。
- `Stop`：正常结束（`NO_TOOL_CALL`）时对 `transcriptPath` 做有界尾部读取以记录
  答案归因；用户取消或报错时丢弃本轮 trace；启用协作且 `continuationActive !== true`
  时，可对未投递的黑板条目触发一次 `decision: "continue"`。

## 与 Magpie 共存

如果你同时把 Magpie 作为网关管理面板与补充工具分发器：

- 可以在 Magpie Library 中继续为其它缺少原生插件的 harness 分发 NMG；若希望
  Antigravity 直接走本插件自带的 `mcp_config.json`，在 Magpie Library 里取消勾选
  Antigravity 的 NMG MCP 即可避免工具重复。
- 若 Antigravity 流量经过加载了 `plugins/magpie` 的网关，请在 Magpie 的插件选项中配置
  `nativeCapabilities`，避免网关 hook 与本地原生 hook 重复触发自动召回。
