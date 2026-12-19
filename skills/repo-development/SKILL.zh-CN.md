---
name: repo-development
description: 安全地修改、测试并提交本仓库。用于任何 NMG 代码、测试、CI、打包或仓库工具改动。
---

# 仓库开发

[English](SKILL.md) · [使用的术语](SKILL.terms.yaml)

保持工作流程精简、以证据为基础，并兼顾并行 Agent。代码和逻辑应易于维护。

## 仓库治理

- 将仓库视为 Agent 的工作环境。重复任务难以路由或验证时，应改进其现有 owner、路由或 Skill，而不是添加私有变通方案或另一事实来源。
- 将 Agent 的完成声明视为提案。定向测试、独立验证、干净 CI，以及（当改动跨越外部边界时）真实集成运行，决定改动是否成立。每项证明只适用于它实际测量的范围。
- 只通过明确的生命周期操作推进工作、PR、决策、防护规则和发布。不要从“完成了”或“发出去”等说法推断状态转移，也不要绕过前置条件。
- 积极发现熵：过时临时工作、过期防护规则、重复测试、未使用的兼容层和被取代的抽象。只自动移除生成物、缓存或明确设有过期时间的材料；删除源码、历史、公共接口、issue 或 pull request 前，先提出可审查的候选项。
- 限制仓库开销：除非任务明确要求，否则绝不调用 live LLM、embedding 或完整 benchmark 工作负载。
- 每项事实只设一个权威写入者。通过 GitHub、Contracts、仓库状态、验证 receipts 和 NMG memory 各自的 owner interface 观察或引用，不要复制到相互竞争的存储中。
- 在共享或并行 Agent worktree 中，提交前先隔离。先运行 `git status --short`：其他 Agent 的未提交改动或在你操作期间移动的 HEAD 都表示这是共享树。不要在共享树运行 `git add -A` 或 `git commit -a`；只暂存自己负责的路径。worktree 正在被共享时，优先用专用 `git worktree add` 承载自己的改动，只提交自己的文件，并通过只还原自己相对于 HEAD 的文件把共享树交还。悄悄吞并其他 Agent 工作树内容的提交属于协作失败，不是合并。改动落地或放弃后，移除专用 worktree 及其分支（`git worktree remove <path>`，然后 `git branch -D <name>`），避免废弃 worktree 累积。

## 选择开发路径

### 公共路径优先

任务入口不等于实现边界。

在新增、修改或优化能力之前，识别实际涉及的计算、数据、状态和业务语义，检查其他入口及业务是否存在相同职责或共同瓶颈。

- 已有公共机制时，优先复用或改进其权威实现。
- 存在等价的私有机制时，判断能否通过共享、替换或组合减少重复维护。
- 具有业务特异性的行为，保留在业务内部，不强制公共化。
- 性能优化应优先作用于能够覆盖所有适用消费者的公共路径，而不是仅优化发现问题的入口。

验证改动的实际收益范围，检查其他消费者是否受益或发生退化。不要为了扩大共享范围而引入不必要的抽象，也不要在缺乏语义等价证据时强制合并。

业务保持私有，能力按需共享，通用优化尽可能全局生效。

### 正常开发

按[公共路径优先](#公共路径优先)查找相关职责。归属不清时查[路由和能力](references/control-plane.zh-CN.md)。工具任务查相关[公共零件](../../docs/guides/parts.zh-CN.md)。确认最近的契约和数据责任方，做最小连贯改动。涉及共享契约、其他宿主、数据来源或配置边界时，沿该边界扩大查找。

新算法和仍在演化的业务可从局部实现、粗粒度算子或不透明适配器起步。需要组合或替换时，使用现有[计算边界](../../docs/design/unified-architecture/compute-engine.zh-CN.md#节点实现形态与渐进式能力声明)。系统不变量和权威数据沿原有入口处理。受支持的产品配置通过 L0/L1/L2 绑定。局部代码可以直接调用公共契约。

研究时记录假设、对照、基线和停止条件。独立对照与临时编排留在现有 Lab 或评测边界，遵循 [script-reuse](../script-reuse/SKILL.zh-CN.md)。研究结束时明确哪些实现继续维护、哪些作为可复现证据保留、哪些退役。保留有价值的负面证据。转产前确定产品契约、实际调用方、配置责任方和验证方式。

### 架构巩固

出现重复职责、跨业务同步修改、稳定的实验结论、抽象失效或维护成本增长时，检查受影响的调用链，判断是否值得巩固。同一系统不变量出现多个权威实现时，发现后及时处理。规模、节点数和时间可帮助定位检查对象，是否巩固取决于实际影响。

比较语义、职责和变化原因。区分算法选择、策略选择、参数值、实现细节和所有调用方必须遵守的不变量。公共能力需要清楚的输入、输出、约束和副作用边界。实际的复用、优化或统一治理价值要足以覆盖整体维护成本。实现形状不同也要比较行为和调用方。

选择能改善边界的最小改动。可抽取、合并、拆分、内联、替换、将公共能力退回局部或淘汰，并核对剩余调用方与迁移条件。能产生明确收益时，使用现有能力绑定、算子契约、递归子图及后端委托。一个阶段确实需要独立绑定、复用、调度、验证或下推时，再显式表达。外层契约足够时，内部循环和编排可以留在局部。扩展运行时能力前，根据计算契约核对副作用、适用条件、生命周期、结果身份和可移植性。

在现有决策记录或 PR 摘要留下简洁证据，说明责任方、调用方、不变量或差异、所选边界和剩余依赖。可靠的结构约束沿用现有检查，语义问题评审实际调用链。方法级门禁失败参照[复杂度 Skill](../complexity-reduction/SKILL.zh-CN.md)。

收敛算法能力时，用另一个真实算法或变体检查接入成本。按实际需要沿注册、状态管理、预算、候选组织、披露和评测追踪，指出算法自身改动、必要适配和仍在重复的共享机制。语义相同却仍要重写的机制属于未完成的收敛。调用链对照可以支持边界判断，实际投入下降需要另一次接入的证据。没有第二个使用方时，按当前需求设计，并记录待验证的复用边界。

## 编辑前

1. 根据[发现协议](../../AGENTS.md#find-the-context-for-the-next-action)定位目标及其 owning contract。所有权或检查不清时，使用 `npm run agent:context -- <target-path>`。其 owner paths 是查询候选，不要求通读整个文件。位置参数用于指定明确范围；`--changed` 会加入 Git dirty paths。Reconciliation `unknown` 表示缺少适用证据；`drifted` 表示应检查报告中的不一致。两种状态都不是架构结论。
2. 检查 `git status --short`；保留无关改动，只提交自己负责的文件。
3. 阅读适用的 owning design 部分和将要修改的准确代码。文档或流程改动遵循 [doc-maintenance](../doc-maintenance/SKILL.zh-CN.md)；脚本、分析工具、探针或维护自动化（包括保留入口和可续跑作业）遵循 [script-reuse](../script-reuse/SKILL.zh-CN.md)。
4. 说明可测试的结果。修复缺陷和生命周期问题时，先写失败行为测试。
5. 在第一次实质性文件写入之前，必须在 `repo-development` Task Board channel 登记一个开放的 in-flight goal。内容只能包含 `goal`、`approach` 和 `scope`；一个连贯任务只用一个条目，不按文件或步骤拆分。遵循 [`nmg-memory`](../nmg-memory/SKILL.zh-CN.md) 的 daemon 所有权规则，并保留返回的 entry ID：

   ```text
   nmg board put repo-development \
     "goal=<outcome>; approach=<intended method>; scope=<owned paths>" \
     --agent <stable-agent-id> --kind goal --ttl-seconds 86400 --json
   ```

   不要发布进度更新。Writer attribution 标记初始 worker；需要接手时，另一 Agent 可以 claim 同一个开放条目。如果由于本任务正在修复 NMG lifecycle 或 board code 而导致 board 不可用，报告此限制并继续，不要让仓库变得无法修复。

## 测试分类

先按要验证的行为[选择成本最低的可靠检查](../verification-traceability/SKILL.zh-CN.md#选择实际能失败的最低成本类别)，再确定测试的用途和阻塞级别。

- **Safety：** 防止数据损坏、泄漏、不安全删除或安全回归。阻塞 CI 且长期保留。
- **Contract：** 保护公共 API、协议、package、持久化或受支持的集成。阻塞 CI 且长期保留。
- **Guardrail：** 在设计修复期间暂时阻止已知回归。放在 `tests/guardrails/<id>/`，并带 `guardrail.yaml`；记录 `reason`、`review_after` 和 `exit_criteria`。
- **Characterization/research：** 测量当前行为或假设。不得重新定义产品正确性，并且在 CI 中不阻塞。

不要无意中把临时测试变成永久架构。满足其退出条件时，将其提升为 safety/contract 测试，或移除。

## 实现与验证

1. 做最小的连贯改动；可选基础设施放在窄接口 adapter 后。新增或修改环境 gate、mode flag 或非默认功能时，同次改动遵循[隐藏功能登记规则](../../docs/decisions/implemented/2026-09-07-register-hidden-features.zh-CN.md)。
2. 行为或流程变化时更新 owning design。非平凡改动还须在同次提交中新增或更新至少一条 `docs/decisions/` 记录。非平凡包括改变行为、跨文件或 package 共享的 contract、package/module 结构、流程/工具、测试策略或磁盘/wire/configuration 格式；格式调整、注释措辞、错字修正和无行为变化的依赖升级除外。遵循 [`doc-maintenance`](../doc-maintenance/SKILL.zh-CN.md)。
3. 先运行定向测试，可按[路由和验证深度](../../docs/design/ci-cd-and-quality/verification-tracks.zh-CN.md#何时运行测试)选择本地用例。再运行 `npm run agent:verify`。不带参数时，它会自动检测 Git 改动、选择路由、执行确切的阻塞检查，并用结构化证据覆盖 `.nmg/verification/latest.json`。共享 dirty worktree 中传入 `-- <owned-path>`，将无关改动排除在计划外。只有在有意承担研究或 chaos 成本时才使用 `--include-advisory`。
4. 仅在还有独立工作时后台执行长检查。记录被测工作树、进程和最终退出状态。验证前检查证据是否对应当前改动。Mutation sweep 改写文件期间暂停在同一工作树的读取、验证、编辑和暂存。运行、进度判定与恢复见[长检查决策](../../docs/decisions/implemented/2026-09-18-detached-long-checks.zh-CN.md)。
5. 研究 adapter 只用 `npm run test:research`；显式生命周期故障测试用 `npm run test:chaos`。两者都不能代替产品测试。
6. CI、打包或生成输出改动（见[构建与生成产物](references/builds.zh-CN.md)）应在干净 checkout 上验证，或在等价干净树中使用 `--require-clean`。CI 会在 push 和 pull request 时自动运行命名的 `verify:*` package contracts。
7. 一次提交只包含一个连贯改动和自己负责的文件。提交信息遵循仓库 conventional style（`type(scope): summary`，正文说明改变内容与原因；每次提交一个改动）。提交是提案，不是证明：验证证据（定向测试 + `agent:verify`）才让改动成立，所以没实际运行的检查不能写成已通过。证据没有第三种状态：不能复现的失败，要记录复现尝试和频率，或保持未解决——绝不能用“flaky”标签关闭一个尚无人回答的问题（[事后复盘 0004](../../docs/postmortem/0004-flaky-was-a-clock-boundary.zh-CN.md)）。
8. 按 [PR 模板](../../.github/pull_request_template.zh-CN.md)提供改动依据、验证证据和未验证范围，并核对适用项。
9. 任务完成或明确放弃后，resolve in-flight goal。Board 记录工作是否活跃，不记录逐步历史；Git 和验证证据仍是实际实现状态的来源。

## 何时阅读操作手册

上文是普通改动会走的路径。只有特定类型改动需要了解以下两个主题：

- 对 `agent:verify` 不覆盖的 RCP 操作（forge status、plan/compile、receipts、显式 reconcile、PR binding），以及默认不扫描超大树的规则：读[控制平面](references/control-plane.zh-CN.md)。
- 构建本仓库、重新生成输出、安装子 package 或处理 lockfile drift：读[构建与生成产物](references/builds.zh-CN.md)。
