# 声明驱动的适配器能力装配

[English](adapter-capability-assembly.md) · [术语](adapter-capability-assembly.terms.yaml)

**Status:** current
**Authority:** [Harness 集成](harness-integration.zh-CN.md)

## 目的与范围

此装配机制让薄适配器通过提供可执行的宿主绑定和选择能力，获得共享 NMG 行为，
解决工具注册漏接、生命周期编排重复及适配器清单遗漏。
下述初始切片运行于既有插件入口，没有新增调度器或插件加载器。
更广泛的组合设计及名称仍保留调整空间。

## 可执行装配

每个公开入口有一份 [JSON 能力清单](../../../src/integration/adapter-manifests)。
[`adapter-capability-catalog.ts`](../../../src/integration/adapter-capability-catalog.ts)
用共享 JSON Schema 校验清单，Schema 的能力名与可执行注册表一致。各入口通过
[`assembleAdapterCapabilities`](../../../src/integration/adapter-capability-assembly.ts)
消费声明并提供可执行的原生绑定。该目录描述装配覆盖情况，
[宿主矩阵](../harness-capability-matrix.zh-CN.md)继续负责整体宿主覆盖情况。

共享模块装配记忆工具（search、get、remember）、状态及 Lab 工具、召回准备、
Owner 状态投影、工具结果观察、诊断归因、黑板投递及被动完成提醒。
各入口只选择已实现的绑定。Kimi 当前装配共享提醒，其旧黑板轮询仍是本地代码。
MCP 装配显式工具。Codex 包按每次原生请求绑定共享工具服务，装配上下文、状态、观察与
prompt 时黑板 hook。[插件指南](../../../plugins/codex/README.zh-CN.md)负责安装及会话代次。
Magpie 保持独立目标。

装配器在注册前检查全部必需绑定。缺工具、缺生命周期绑定及重复能力会使启动失败。
禁用模块有明确状态，不执行绑定。
安装函数可返回原生清理函数或 Promise，异步宿主等待 `ready`。
失败会释放已接受的注册，卸载后才被接受的注册也会清理。
`dispose()` 只释放一次，`describe()` 报告 pending、assembled、disabled、failed、disposed。
这些是装配状态，不证明真实 hook 已激活或功能已启用。
端点方法、会话所有权和 writer 栅栏继续由既有操作路径检查。

`state.ag` 和 `state.board` 装配为一个 `nmg_state`。
[`state-tool.ts`](../../../src/integration/state-tool.ts) 统一定义输入 schema、
操作校验、RPC 参数、写入栅栏、黑板读取效果及结果呈现。
宿主注册一次共享定义，提供会话身份、传输、黑板身份以及支持的读取效果。
关闭协作时，注册工具仅展示 AG 空间及其操作。
`lab` 通过同一原生绑定注册，共用 [Lab 定义](../../../src/integration/lab-tool.ts)
的 schema、校验、调用及备用命令参数。
[`get-tool.ts`](../../../src/integration/get-tool.ts) 负责精确读取、披露去重、
呈现和备用命令参数。宿主提供项目范围和原生归因或观测绑定。
[共享 Search 工具](../../../src/integration/search-tool.ts) 统一显式检索输入、披露、
降级提示和候选呈现。宿主绑定回合预算及排序策略，并按需观察结果。
[共享 Remember 工具](../../../src/integration/remember-tool.ts) 统一校验和处理持久写入、
记忆生命周期操作、反馈及声明结果。Pi 可以从原生历史绑定精确证据。DSH 和 MCP 可以记录
独立任务的结果，OpenCode 的工具不注册声明结果操作。
备用命令能携带所需的证据来源时，共享工具才提供命令参数。宿主负责实际传输。
可选推理便笺和 daemon 健康检查也走同一注册入口。Pi 的推理便笺需显式启用，
DSH 提供健康检查输出所需的原生 daemon 地址。

工具注册取原生绑定和 daemon `hello.methods` 的交集。端点提供
`hello.searchParameters` 时，工具据此筛选检索字段。
`nmg_remember` 动作枚举由同一方法列表派生。同步注册的宿主可以读取
本地 daemon 租约中发布的目录。旧版 daemon 或离线启动无法提供端点目录时，
使用宿主声明。请求仍由 daemon 验证参数和会话所有权。

运行 `nmg status --json`，查看 `rpcRejections` 可以定位到达 daemon 后被拒绝的调用。
统计按 RPC 方法、协议错误码和已知参数名聚合，并保留最后发生时间。
`<数据库路径>.rpc-rejections.sqlite` 跨重启保存统计。文件仅含统计字段和聚合结果，
未知方法名合用一个计数。客户端本地的 schema 校验发生在发送请求之前。

原生准入、取消、截止时间、代次栅栏、已提交答案边界及入队回执仍由适配器负责。
Pi／OpenCode／DSH 在转换原生事件后调用同一份装配后的工具观察实现，
DSH 保留会话队列及端点存活检查。准备不会写入投递回执，也不会授权记忆声明。

入口合同测试发现约定目录下的公开插件入口，解析 Pi 清单包装入口，
并将 DSH／MCP 入口与能力目录核对，同时检查各入口消费自己的声明。
受控宿主和 MCP 回归测试执行实际工具及上下文行为。
Pi、OpenCode、Codex MCP、Claude MCP 和 DSH 用各自注册的状态工具运行同一份
[`agentActivity` 合同测试](../../../tests/helpers/agent-activity-contract.ts)。
五个宿主也运行相同的 [Search](../../../tests/helpers/search-tool-contract.ts)、
[Get](../../../tests/helpers/get-tool-contract.ts) 和
[Remember](../../../tests/helpers/remember-tool-contract.ts) 合同。
[原生复验](../../experiments/runtime/native-plugin-capabilities-2026-11-12.zh-CN.md#2026-11-13-能力装配复验)
使用已安装的 DSH 服务及私有 OpenCode HTTP 宿主和回环模型，覆盖延迟工具转换及压缩恢复。
尚未覆盖完整 DSH Agent 执行、生产 provider 或真实空闲唤醒。

共享层提供工具／动作合同、Agent Surface、`SessionRecallFlow`、`RecallBudget`、
上下文准备及端点／会话绑定。宿主转换原生注册和生命周期信号。
`HarnessConnection` 协商服务方法和能力。上下文注入需要宿主提供原生绑定。

## 三层职责

| 所有者 | 声明与可执行职责 |
| --- | --- |
| NMG 共享能力 | 一份实现，定义所需端口、服务操作、生命周期语义、输出／预算规则及合同检查 |
| 宿主薄适配器 | 对实际实现的原生工具注册、回合准入、上下文投递、最终工具结果、完成与唤醒接口提供带版本的绑定 |
| 已绑定会话 | 根据宿主绑定及端点解析可用能力，再应用配置中的启用状态，按操作选择一个效果所有者 |

例如新增共享能力后，已有绑定满足要求的适配器应能获得该能力，不必再复制一份功能编排。
宿主缺少端口时仍需实现绑定，布尔声明本身不能产生原生 hook。

声明或配置变更可以激活已安装的实现。新增共享运行时代码仍需加载兼容版本，
只更新 daemon 的能力声明不会自动更新随包交付的 DSH 插件或已经运行的 OpenCode 插件。

| 示例能力 | 所需绑定形状 | 保留的语义区别 |
| --- | --- | --- |
| 显式记忆／状态工具 | 工具注册、认证端点与会话绑定 | 工具可用不等于自动上下文承载 |
| 自动召回 | 合适的准入信号、上下文插入与作用域绑定 | 网关请求不一定是新的用户回合 |
| 工作状态承载 | Owner 状态读取与完整正文的准入上下文路径 | 准备与最终投递不同 |
| 工具观察与答案归因 | 绑定后的最终结果／已提交答案事件 | 执行前提醒不是最终工具结果或声明见证 |
| 黑板投递 | 本地黑板访问与受支持的宿主入队 | 下一条 prompt 投递和空闲唤醒是不同能力 |

绑定可示意为 `tools.register`、`turn.admit`、`context.prepare`、`tool.result`、
`execution.end`。NMG 将既有共享流程挂到这些端口，发布解析后的工具／能力面。
这些名称只是示例，不是今天可调用的新 API。先使用小型绑定对象和普通函数，
不引入通用工作流引擎或另一套调度器。

## 根据实际装配解析行为

能力描述可以分别记录声明支持、装配完成、会话启用和验证证据。
缺绑定、版本不兼容、端点不可用或宿主关闭 hook 时，说明能力不可用的原因。
声明或装配完成不等于已经测试或启用。

共同检查服务声明的方法和宿主实际安装的绑定，在新会话代次或重连时重新解析。
描述符不授予认证、writer 权限或 hook 信任。例如，Codex 宿主支持插件，
与已经验证 NMG Codex hook 插件包是两件不同的事；NMG 交付缺口不是宿主限制。

保留既有提供方能力并集。原生插件、MCP、事件 hook、CLI 和 Magpie 可以贡献端口，
前提是可信映射能连接到同一获准会话／作用域。选择一个提供方不删除其他插件的完整实现。
映射无法建立时保留明确缺口，不静默共用 AG ID、重复效果，或把请求时通知描述为空闲唤醒。

## 清单、使用指引与检查

目录提供声明及机器可读装配诊断，整体能力矩阵的自动生成仍是目标。
生成的能力摘要应链接到已有宿主操作说明和范围明确的验证证据。
安装命令及宿主特有注意项仍由各自 owner 维护，不能从能力名推断出来。

检查可覆盖缺少必需端口、服务方法不兼容、声明工具未出现在宿主目录、事件未激活、
取消／迟到准备、会话代次错误及提供方效果所有权重复。
真实宿主激活仍不同于描述符／类型验证。未登记适配器应成为清单错误，
不能因为作者忘记一列就从能力矩阵消失。

后续工作包括跨提供方会话组合、按操作选择效果所有者、自动生成矩阵，以及迁移
Kimi 黑板轮询等旧本地策略。这些不能由单入口装配推断出来。
继续迁移前保留适配器可用，并提供范围明确的等价性证据。
当前[使用指南](../../../skills/nmg-memory/references/adapter-usage.zh-CN.md)
描述的是实际接入路径。
