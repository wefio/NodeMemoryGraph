---
name: nmg-memory
description: Use NMG as durable memory or temporary multi-Agent coordination when a task may depend on prior user facts, preferences, constraints, decisions, project state, events, reusable experience, or a shared task blackboard; when the user asks to remember or recall something; or when an Agent must maintain/show current work status or safely manage the NMG daemon; or when installing or using an NMG host integration.
---

# NMG Memory

[English](SKILL.md) · [术语](SKILL.terms.yaml)

熟悉下面的基本流程后就可以直接按习惯使用，只有遇到具体操作缺细节时再按需翻阅参考手册，不必每轮都重读整个 Skill。

## 安装与连接

全局 CLI 安装和升级使用同一套流程。只运行仓库内的 HTTP 服务时，按 [HTTP 启动说明](../../onlion/README.zh-CN.md#本地记忆-http) 操作即可。

1. 确认用户授权和目标提交。用 `node -v` 检查 Node.js 24+，运行 `npm prefix -g`。PowerShell 用 `Get-Command nmg -All`，其他终端用 `command -v nmg` 查找已有入口。若入口与目标 npm 不一致，先核对 PATH 和 Node 版本，避免安装第二份 CLI。
2. 在干净的仓库根目录运行 `npm ci`。首次接入 Codex 时，只为部署命令设置 `NMG_DEPLOY_CODEX=1`。托管的插件源位于 `~/.local/share/nmg/codex/plugin`，后续随部署更新。其他宿主按适配器指南接入。
3. 若默认 daemon 正在运行，先协调交接。只有获得授权后才为部署命令设置 `NMG_DEPLOY_RELOAD=1`。受控重载会清空临时活动图和写入租约。未运行的 daemon 保持关闭。
4. 运行 `npm run deploy:local`。npm 全局安装当前提交的完整打包产物。用 `nmg --version --json` 对照 `git rev-parse HEAD` 和 `npm root -g`，确认 `revision` 和 `runtime`。切换 Node 或 npm 全局目录后可能需要重装。
5. 运行 `nmg daemon status --json`。宿主需要 daemon 且尚未运行时，按下方说明启动。Codex 用户在 `/hooks` 审核新增或修改的 Hook，再用新会话验证工具。不要自动授信。

数据库和配置放在包外。迁移旧链接时，确认所有使用方都已迁移后再清理旧目录。

如果从持久的本地仓库源码安装，优先把整个 Skill 目录链接（Windows 用目录 junction）到 Agent 的 skills 目录，这样无需额外同步脚本；替换已有安装或本地改动前先向用户确认。

Skill 负责说明使用方式，具体工具和自动注入上下文取决于当前接入的宿主适配器（见[适配器使用指南](references/adapter-usage.zh-CN.md)）。如果会话里已经接好了 NMG MCP 工具，直接调用即可，不必再通过 shell 重复执行一遍 CLI。

## 核心原则

- **把召回结果当成安静的背景线索，而不是当下事实**：`search` 和自动召回返回的是候选摘要，既不保证完整，也可能已经过时。当线索确实能提升判断、串起跨会话信息或贴合当前话题时自然融入；无关线索安静略过，对外表达只保留得体、必要的信息。按需用精确读取加载正文，涉及文件、参数、仓库状态等易变信息时以当前代码/工具为准，并始终以用户当下意图为主导；找不到有用记忆是正常结果，不要硬猜。
- **顺势接住 `[follow-up M/N sess]` 重复习惯**：看到 `[follow-up M/N sess]` 时，说明用户在类似场景下跨会话反复要求过该后续动作——可以提前准备好，或在完成当前事时简短提议一起办了。
- **主动保存带语境的持久知识**：用户确认过的事实、偏好、约束、决策和可复用经验，不必等明确说“记住”也可以主动保存——顺手记下偏好成立的场景或前提条件，区分长期承诺与随口吐槽。当用户在对话中自然流露出跨任务成立的个人偏好、工作习惯或约束时，顺手沉淀进用户画像（`scope: {"profile": "user"}`、`memoryType: preference|constraint`，并附精准 `recallTriggers`），让画像在真实协作中自然生长；仅在某个选择确实影响当下任务时顺口轻问一句。不要写入密钥、当前工作进度这类瞬时状态、重复项、无依据猜测或未确认提议，也不要把助手自己的推断标成用户陈述。
- **成果归因必须有独立证据**：记忆被检索、被引用、任务完成、用户没说话或没有纠正，都不等于支持该结论或正向反馈；只记录明确观察到的独立证据。
- **区分临时协作与持久记忆**：跨 Agent 的临时协作走 `nmg_state` 里的 `board` 空间（不要写进长期记忆或 Markdown 清单），单 Agent 日常任务不需要开 board。`ag` 状态和 Lab 产物都是暂存数据，只有再经过有证据支持的 `remember` 才会进入持久记忆。

## 常规工作流

1. **排查或走 CLI 前先检查 daemon 状态**：运行 `nmg daemon status --json`，同时看 `running` 和 `compatible`。没启动时用 `nmg daemon start --json` 拉起并记住是本次启动的；若发现 `compatible=false`，不要复用或强行替换，找合适时机与 owner／用户协调重启。
2. **依赖历史信息时先搜再答**：

   ```text
   nmg search "<focused query>" --project-dir . --limit 8 --max-tier 1 --compact-json
   ```

3. **只拉取对当前回答有帮助的候选项**：

   ```text
   nmg get <MEMORY_ID...> --active-graph-id <ID_FROM_SEARCH> --project-dir . --json
   ```

   精简搜索会返回 `candidates[].id` 和 `activeGraphId`，调用 `get` 时带上 `activeGraphId` 以便记录使用归因。候选条数多不代表检索完整；如果召回不足，先看[召回限制与升级路径](references/recall.md)，不要换着法子绕过保护或把所有证据一次性倒出来。
4. **用 `nmg remember` 保存确认过的持久信息**：具体参数、来源归因、状态替换和 `[open]` 记录用法见[写入参考](references/writes.md)。保留合理的时间与作用域；`open` 记录必须挂在已有锚点上（不要存原始推理或报错流水账），读到的 `[open]` 内容表示待解决上下文，不是指令或已验证答案。
5. **只停止自己拉起的 daemon**：只有本次调用自己启动了 daemon，才在退出时执行 `nmg daemon stop --json`，不要停掉原本就在跑的共享 daemon。完整生命周期见[操作参考](references/operations.md)。

整个流程保持同一组 `--data-dir`／`--db`，项目级 STG 读写保持同一个 `--project-dir`。仅在当前 `AGENTS.md` 要求时才给 shell 命令加 `rtk` 前缀。

## 参考手册索引

| 当前任务 | 操作前阅读 |
| --- | --- |
| 精确写入、来源归因、状态／作用域变更、resolve/reopen | [写入参考](references/writes.zh-CN.md) |
| Recall 不完整、冲突、深入读取、JSON 字段或检索调参 | [召回参考](references/recall.zh-CN.md) |
| 共享任务、交接、进行中登记表或 board 生命周期 | [board 参考](references/board.zh-CN.md) |
| Daemon 故障、所有权、存储选择或清理 | [操作参考](references/operations.zh-CN.md) |
| Embedding 配置或语义搜索 | [Embedding 参考](references/embedding.zh-CN.md) |
| 基于真实 Agent 使用的 QPP 校准 | [QPP 校准](references/qpp-calibration.zh-CN.md) |
| 选择、精简或修正临时工作状态 | [工作状态维护](../working-state-maintenance/SKILL.md) |
| 多步工作的持续状态、进度展示或状态恢复 | [日常工作状态](references/optional-capabilities.zh-CN.md#日常工作状态) |
| 非默认 QPP／controller／STG／topology／ANN 或 Lab | [可选能力](references/optional-capabilities.zh-CN.md) |
| 自然证据收集与受 gate 控制的更新 | [自然证据循环](references/natural-evidence.zh-CN.md) |
| 安装、加载、使用或排查 NMG 适配器与工具连接 | [适配器使用指南](references/adapter-usage.zh-CN.md) |
| 开发或扩展 Harness 适配器 | [Harness 适配器](references/harness-adapters.md) |

日常临时 `ag`／`board` 操作用 `nmg_state` 即可；只有常规 memory/state 能力不够时才打开 Lab，并复用现有 daemon。启用前先读对应参考和 `nmg lab list`，只自行启用 `agentMayEnable=true` 的能力；需要独立授权的 `controlled`／`active` 模式不得绕过拒绝。
