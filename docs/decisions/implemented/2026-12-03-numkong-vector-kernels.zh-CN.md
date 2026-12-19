# 向量检索直接加载 NumKong 平台包

[English](2026-12-03-numkong-vector-kernels.md) · [术语](2026-12-03-numkong-vector-kernels.terms.yaml)

**Status:** implemented
**Approved:** explicit

## Problem

SQLite 命中缓存后仍在 JavaScript 内计算每条向量。逐行调用原生点积会对每条候选
支付调用开销。NumKong 的 npm 包装层在 Windows 下载到预编译包后仍触发本地构建。

## Decision

将 NumKong 7.8.7 的 Windows x64、Linux x64、macOS x64 和 arm64 平台包锁定为
可选依赖。共享向量模块按需加载宿主的二进制，固定 Float32 输入和 Float64 批量
点积输出的原生签名。打包矩阵一次调用完成稠密打分。连续矩阵可用于稀疏子集，
也可在原生模块不可用时回退。

共享扫描可以交换操作数。查询或锚点只打包一次，归一化记忆行直接传给 `dotsPacked`。按各查询的候选顺序取回行优先分数，复用一个分段的暂存空间。该路径要求至少 512 个已定位行，稠密分段有 32–512 行，维度为 512–4096，方向数为 4–20。小规模扫描、稀疏桶和原生调用不受支持时沿用原有内核。求和顺序变化可能影响分数低位及近似平局的排序。该路径不增加常驻的记忆打包副本。

## Alternatives considered

- 实测的稠密规模中，逐行调用原生函数更耗时。
- 使用顶层 npm 包装层会引入 Windows 本地构建失败。

## Consequences

原生打包增加缓冲区和一次性成本，由调用方限制该缓冲区的预算。普通 Number
输入仍使用标量余弦，覆盖旧 JSON 向量。自动微分沿用独立的累加内核。实测和
安装诊断见[向量矩阵实验](../../experiments/store/sqlite-vector-matrix-2026-12-03.zh-CN.md)。
