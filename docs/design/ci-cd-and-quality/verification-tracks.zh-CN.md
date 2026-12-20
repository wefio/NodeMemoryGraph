# 选择验证轨道与解释静态检查

[English](verification-tracks.md) · [使用的术语](verification-tracks.terms.yaml)

**Authority:** [所属范围](../ci-cd-and-quality.zh-CN.md).

## 执行轨道

按要验证的行为选择入口。产品正确性、研究表征和故障注入不是相互替代的证据；
运行了某条轨道，也不表示其他轨道已经运行。表中列出用途，精确命令集合由
`package.json` 拥有；CI 的触发与聚合条件见[CI 契约](../ci-cd-and-quality.zh-CN.md#ci-契约)。

### 何时运行测试

| 时机 | 选择 |
| --- | --- |
| 开发中 | 先运行能区分目标行为的最小用例。需要检查多个组件时，用下方命令逐层扩大范围。 |
| Agent 完成变更、提交前 | 按[开发流程](../../../skills/repo-development/SKILL.zh-CN.md#测试分类)执行定向测试和 `npm run agent:verify`，让路由决定验证门槛。 |
| 本地提交与推送 | [启用钩子](../../../skills/repo-development/references/builds.zh-CN.md)后，提交时格式化暂存范围内的 TypeScript 文件，推送更新时运行 `check` 和 `check:tests`。纯删除跳过推送检查。 |
| 向 main 提交 PR 或推送到 main | [CI](../ci-cd-and-quality.zh-CN.md#ci-契约)根据变更范围独立验证检出版本。性能、内存和真实数据集结论需单独运行相应基准。 |

开发时用 `npm run test:through -- <层级> [路由名 ...]`。省略路由名时，从 `test:product` 的全部文件中选择。指定路由时，取 [agent-context.yaml](../../../agent-context.yaml) 中对应 `tests` 的并集，与产品范围相交并去重。层级依次为 `unit`、`integration`、`e2e`，运行到指定层为止，单元层保留隔离检查。只运行有匹配文件的层，某层失败就停止。未知路由或任一路由在指定深度内无产品测试时，命令在执行前报错。

```sh
npm run test:through -- unit core-store
npm run test:through -- integration core-store board-coordination
npm run build
npm run test:through -- e2e daemon-cli
```

运行端到端测试前先构建。命令只提供本地反馈，不签发 RCP 回执，也不替代提交前验证。单独重跑某一层时使用[单层命令](../ci-cd-and-quality.zh-CN.md#测试分层)。

### 用 Bun 快速检查共享用例

首次运行前执行 `npm run build`。以下命令只在 `test:bun` 指定的 HTTP、JSON-RPC 和 SQLite 文件内选择测试。

```sh
bun run test:bun --changed=HEAD
bun run test:bun --seed=512 --rerun-each=2
bun run test:bun --timings=.nmg/bun-timings.json --update-timings
bun run test:bun --timings=.nmg/bun-timings.json --shard=1/2
bun run test:bun --timings=.nmg/bun-timings.json --shard=2/2
```

- `--changed=HEAD` 按工作区差异和导入关系选测。检查分支时改用 `--changed=origin/main`。零用例也能正常退出，报告时明确写“未执行用例”。配置、动态依赖及进程边界仍需按验证路由检查。
- 首次探索用 `--randomize`，记录种子并用 `--seed` 重放。`--rerun-each` 重复执行每个文件。要比较各层的逐例结果，用 `npm run test:flake`。
- 先记录本机耗时，再分别运行两个分片。单文件耗时波动会影响均衡。CI 仍跑完整的 `test:bun`。这些本地命令不提供 Node 单元层的进程隔离，也不替代 `agent:verify`。

### 何时使用分层场景

可从[完整示例](../../../skills/verification-traceability/references/layered-tests.ts.example)开始，按文件标记拆分。回归入口同样以 `.scenario.test.ts` 结尾，只导入普通函数。

多层验证同一行为且能共享输入时，可用 [scenario](../../../tests/helpers/scenario.ts)。普通测试继续使用 `test()`。在 `*.scenario.test.ts` 中为每个场景写一个顶层 `scenario("名称", { ... })`。名称是文件内唯一的字符串字面量。必须逐项声明 `unit`、`integration`、`e2e`，至少一层写内联回调。回调可以调用导入的普通函数，避免导入会注册测试的文件。

其余各层写内联豁免，例如 `e2e: { exempt: "服务调用前就已算出 ID，服务不参与计算。", evidence: "单元断言比较不同配置的 ID，并检查重复构造时 ID 一致。" }`。说明该层为什么没有额外的相关边界可跨，以及哪项断言替代验证了风险。静态检查要求两项均为非空白字符串字面量，证据是否充分由评审判断。参见[历史写入](../../../tests/cli/source-clock.scenario.test.ts)和[嵌入配置](../../../tests/core/embedding/embedding-contract.scenario.test.ts)。

可选的 `cases` 提供各层共用的非空输入列表。每项通过 `structuredClone` 独立复制，回调接收 `(input, t)`。省略列表时，每层执行一次，输入为 `undefined`。适合传入小型参数，在回调中创建和释放资源。文件在各层单独加载，顶层不要启动服务。`unit(input, t) { ... }` 是 `unit: { run(input, t) { ... } }` 的简写。两者都消费全部输入，无共享输入时均执行一次。只有提供了共享输入才能添加筛选器。

需要减少样例时可写 `integration: { cases: xs => xs.filter(x => x.kind === "at"), run(input, t) { ... } }`。只有选中的层会在注册测试前调用筛选器，必须从传入列表返回非空、无重复的子集。空结果会报错。用注释说明被省略的邻域为什么具有相同行为，或指出哪里验证了差异。筛选器保持纯函数，数据库和 CLI 夹具在执行回调内加载。[并发读取](../../../tests/core/scheduler/concurrent-reads.scenario.test.ts)保留了两个邻域值，因为不足一批的尾部请求可能影响结果隔离。

[整数输入生成器](../../../tests/helpers/boundaries.ts)也可用于普通测试。填写 `label`，按需指定 `domain`，默认 `integer`，也可选 `nonnegative-int` 或 `positive-int`。越界值会报错。时间输入显式写明 `unit`，偏移量使用同一单位，不自动换算。

- `boundary(16, { label: "requests", neighbors: [-1, 1] })` 按值排序、去重，并标记 `below`、`at`、`above`。省略邻域时只生成中心值。原有 `boundaries(...)` 保留相邻尺寸的生成行为。
- `range(0, 1024, { label: "turn", mode: "boundary+sample", max: 5 })` 保留两端，在预算内按步长索引均匀采样。需要遍历所有步长时用 `mode: "all"`。两种模式都包含终点，最后一步可以缩短。默认步长为 1，上限为 32，预算容不下必选输入时报错。关键邻域另行显式指定。

`npm run test:layers -- --scenarios` 静态列出声明。每个文件在所属的每层只运行一次。矩阵用 `yes` 标记回调，用 `exempt` 标记豁免并显示两项说明。豁免不注册跳过用例。单层和累计命令只注册对应层的回调，单元层照常隔离。直接用 `node --test` 或产品套件会注册全部回调。清单不能证明执行成功，全部跳过也不能作为已通过的证据。

### 选择测试或组合验证入口

| 命令 | 内容 | 用途 |
| --- | --- | --- |
| `npm run test:product` | core、CLI、adapter、docs、Skill、工具与 test support | 产品正确性 |
| `npm run test:coverage` | 与 product 相同的集合并生成覆盖率 | 阻塞 CI |
| `npm run test:bun` | Bun 下运行共享的 HTTP、JSON-RPC 和 SQLite 用例 | 阻塞 CI |
| `npm run test:research` | `tests/benchmarks`、`tests/evals`、`tests/official` | 非阻塞研究表征 |
| `npm run test:chaos` | Windows 故障注入与进程/文件锁生命周期 | 独立阻塞轨道 |
| `npm test` | 所有 `tests/**/*.test.ts` | 本地完整兼容入口 |
| `npm run verify:static` | build/package/type/牙齿锚点/lint/format/docs/context/complexity | 本地与 CI 共用 |
| `npm run verify:product-ci` | build + product coverage | 本地与 CI 共用 |

一次本地验证实际执行哪些 blocking/advisory 检查，以其计划和结果为准；不能从表中的
轨道名称推断所有检查均已执行。自动选路和失败处理见[验证流水线](../ci-cd-and-quality.zh-CN.md#ai-开发验证流水线)。

### 本地分析与自动修复

用 `npm run perf:profile` 查看检索热点，参见[报告解读](../../../skills/repo-development/references/builds.zh-CN.md#读取-bun-性能报告)。查看现有库的分段耗时用 `npm run perf:hotspots`，统计静态调用点用 `npm run hotspot:modules`，修复 lint 问题用 `npm run lint:fix`。

Bun 通过 `--no-script` 调用内置类型检查和 lint，避免递归执行同名脚本。两个 TypeScript 项目分别增量检查。提交钩子和格式检查共用 `bun fmt`。验证器每次收集实际退出状态。

### 判断 lint 与格式检查覆盖了哪里

`npm run lint` 根据 `bunfig.toml` 扫描
`src/ .pi/extensions/ plugins/ tests/ evals/ scripts/`。
解释结果时区分以下例外：

- `@typescript-eslint/no-unused-vars` 和 `no-useless-assignment` 两条活性规则都判断
  “值从未被读取”。在 `tests/`、`evals/`、`scripts/` 上，两者只报告 `warn`；
  在 `src/` 上仍为 error。其余规则对开发面与 `src/` 使用相同标准。
- 测试、研究 harness、脚本和仓库工具按设计打印，因此这些面的 `no-console` 关闭。

活性告警需要检查是否漏掉了消费或断言，不应只为消除告警而删掉线索。
`tests/core/graph-cycles.test.ts` 的三个“未使用绑定”实际是漏掉的断言；这也是不把开发面
这两条规则升级为阻塞错误的理由。完整取舍见
[静态覆盖面决策](../../decisions/implemented/2026-09-16-ci-static-coverage.md)。

`tests/scripts/lint-config-coverage.test.ts` 检查扫描面的完整性：`lint` 与 `lint:fix` 同面；
config 中每个以目录锚定的 `files:` 块均落在扫描面内，且仍能匹配文件。
生效级别由 `bun lint --print-config` 给出；提升规则级别必须是刻意的规则变更。

`format` 与 `format:check` 的 `**/*.ts` 面为 `src/`、`.pi/`、`plugins/`、`tests/`、`evals/`、`scripts/`；暂存格式 hook 与它们同面，子包保留独立流程。守卫测试锁定两条命令及 hook 一致，评估 fixture 的故意错误行为不因格式化而修正（[静态覆盖面决策](../../decisions/implemented/2026-09-16-ci-static-coverage.md)）。

### 区分类型检查与机制词检查

`npm run check:tests`（`bun check --no-script --incremental -p tsconfig.tests.json --noUnusedLocals --noUnusedParameters`）进入 `verify:static` 与 `ci-and-tests` 的阻塞集合。它检查 `tests/`、独立 `evals/ooo-execution/*.test.ts` harness、配置显式包含的源文件及其导入依赖；冻结的 `evals/ooo-execution/fixtures/` 与归档证据不作为独立编译入口。纳入类型检查不等于默认产品执行；`tests/scripts/test-groups.test.ts` 对照真实编译器入口和按需选择清单。它不声明覆盖全部 `evals/`、`scripts/`；见[恢复测试决策](../../decisions/implemented/2026-10-13-recovery-tests-use-frozen-declarations.zh-CN.md)。

`check:policy-words` 在 `verify:static` 与 `ci-and-tests` 的阻塞集合中执行一次；维护词表、分类记录和扫描面由[机制，不是策略](../../decisions/implemented/2026-09-21-mechanism-not-policy.zh-CN.md#决策)拥有。它阻止未登记的命中与记录漂移，不证明机制层已无策略。

### 区分 mutant 锚点解析与实际 mutation 测试

`verify:static` 中的 `mutation:anchors`（`scripts/ci/mutation-teeth.ts --anchors-only`）
解析全部具名 mutant 的位置，不运行用例，也不写入文件。它只检查每个锚点能否解析，
不能用作实际 mutation 测试通过的证据。

该检查防止失效锚点被静默忽略：`mutation:teeth` 不在任何 CI 作业中，而匹配不到位置的
mutant 会在 sweep 报告中被列为“不可应用”并排除出分母。全量 sweep 仍不进入闸门；
它要实际运行用例，属于分钟级、推送前执行的常设规则。理由和历史缺陷见
[决策](../../decisions/implemented/2026-09-24-mutants-are-derived-not-anchored.md)。

### 解释复杂度基线和未测量文件

`verify:static` 中的 `complexity:gate` 默认以 `git merge-base HEAD origin/main` 为基线；
使用 `--base <ref>` 可以显式覆盖。阅读报告时检查三个问题：

1. **用了哪个基线？** 每次运行必须报告基线。基线应为 merge base，而不是 `HEAD`：
   `HEAD` 只比较未提交内容，会漏掉已经提交到分支的改动，在干净 CI 检出上误报“无改动”。
2. **比较的是不是同一个方法？** 同名方法按 object/class owner 区分，身份由 AST owner
   推导，不依赖行号。不能只用 Bun lint 的裸方法名覆盖 map；一个方法降到报告阈值以下，
   不得让另一个未变方法套用它的基线，也不能用另一 owner 的高复杂度债务掩盖增长。
   阈值和增长限制不变。
3. **哪些改动没有测量？** 报告必须点名这些文件。Bun lint 拒绝某路径或无法解析文件时，
   同样可能产出“零发现”；没有测量不能解释为“量过且干净”。

### 保持 keyless 测试与 provider 环境隔离

`eval:*`、`benchmark:*`、真实 LLM/embedding 与官方大数据集运行不进入 keyless CI。研究测试可以验证 adapter 和计分契约，但不得访问外部密钥或把实验常量提升为产品默认值。

启动 daemon / MCP server 的测试，必须在模块顶层调用
`tests/helpers/test-env.ts` 的 `stripProviderEnv()`，清空
`NMG_EMBED*` / `NMG_SUMMARY*` / `NMG_JUDGE*`。被测 daemon 继承测试进程环境；
如果残留 ambient provider，例如 `NMG_EMBED_PROVIDER=gemini`，recall 会依赖外部服务，
变得缓慢且不确定。需要 provider 的测试必须显式传入环境，不能依赖 ambient 配置。

`tests/support/test-env-guard.test.ts` 扫描 `tests/**/*.test.ts`，检查 daemon 启动路径，
包括 `connectDaemon(`、`StdioClientTransport`、`bin/nmg.mjs`、tutorial 脚本和
pi extension harness。命中启动路径但没有模块顶层调用者的测试，一律失败。

### 解释覆盖率轨的并发与活性指标

覆盖率轨将测试并发限制为 2，避免 c8 插桩与跨进程/SQLite 测试叠加时制造内存峰值和 Windows 文件锁假失败；普通 product 轨仍使用并发 4。覆盖率轨还以 c8 的 0.01% 行覆盖率下限检查是否产生非零源码证据；它是活性检查，不是覆盖率质量目标（[决策](../../decisions/implemented/2026-09-23-coverage-evidence-liveness.md)）。
