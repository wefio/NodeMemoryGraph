---
name: complexity-reduction
description: 降低 NMG 代码的圈复杂度（CodeFactor Complex Method，或本地 `scripts/check/complexity-gate.ts`）。方法被标记为过于复杂，或提交前要给分支已很多的方法增加分支时使用。
---

# 降低圈复杂度

[English](SKILL.md) · [使用的术语](SKILL.terms.yaml)

圈复杂度统计方法中线性独立的执行路径：每个 `if`、`else if`、`for`、`while`、`case`、`catch`、`&&`、`||` 和 `?:` 都会增加一。复杂度高意味着需要测试和维护的路径更多。CodeFactor 会对 PR diff 执行阈值检查；本地 [`complexity:gate`](../../package.json) 会在 push 前做同类检查。

## 何时使用

- CodeFactor 在 PR 上报告 `Complex Method`。
- `npm run complexity:gate` 失败（被修改的方法复杂度增加，或新方法超过上限）。
- 准备给一个已经很大的方法增加分支。

## 先诊断

找出哪些方法超过阈值，以及它们是否由本次改动引入：

```text
npx eslint --no-config-lookup --format json \
  --rule '{"complexity": ["error", 15]}' <file>                 # 每方法复杂度

git show <base>:<file> | npx eslint --no-config-lookup --format json \
  --stdin --stdin-filename <file> --rule '{"complexity": ["error", 15]}'   # 基线（此前是否已超限？）
```

仅加规则的运行必须传 `--no-config-lookup`（ESLint 9 否则会把仓库配置合并进
来），并用 `--format json`（文本格式不稳定、难以解析）。

### 基线陷阱：在 main 上 gate 是自引用的

审查已合并的改动时，显式指定实际的改动前提交。例如，在合并提交上运行 `npm run complexity:gate -- --base HEAD^1`。默认基线仍会测量工作树中尚未提交的变化。

本门禁衡量方法内的分支。先查分支是否来自重复策略、额外状态或职责混杂。当抽取能明确职责或简化依赖时再抽取。共享能力与跨模块改动遵循[仓库开发](../repo-development/SKILL.zh-CN.md#选择开发路径)。若 CodeFactor 单独标记既有方法，检查具体报告并在验证中说明范围。

## 选择修法

- 前置条件或失败边界更清楚时，使用守卫子句，保留清晰的主路径。
- 职责有实际契约时再抽取。拆开会隐藏数据依赖的步骤应留在一起。
- 由同一数据契约驱动的选项可用查找表。
- 简化语法时，保持行为并确认可读性有改善。搬动同一批分支只能说明分数变化。

共享范围观察器的 `collectScopePaths` 是一个例子。提前返回明确了工具和服务的前置条件，提取与分发各有职责，记录步骤留在调用方。

## 验证

跑受影响的契约或行为测试，再对实际基线运行 `npm run complexity:gate`。跨边界改动按[开发流程](../repo-development/SKILL.zh-CN.md#选择开发路径)检查调用契约。
