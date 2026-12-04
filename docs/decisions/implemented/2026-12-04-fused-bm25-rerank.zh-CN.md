# 共用 BM25 词项内核并预计算平滑重排项

[English](2026-12-04-fused-bm25-rerank.md)

**Status:** implemented
**Approved:** explicit

## 问题

平滑重排合并分别归一化的 BM25F 和 QTF。两项重复执行 BM25 运算，
逐位置选取候选时也会重复计算使用同一位置曲线的特征组合。

## 决策

### BM25 归一化

BM25F 和 QTF 共用词频饱和函数。BM25F 把各字段校正后的词频之和
传给 `tf`，取 `scaledK1 = k1`。QTF 把文档词频传给 `tf`，
取 `scaledK1 = k1 * lengthNorm`，等价于先把词频除以长度校正因子再做饱和。
两路各自保留词项统计、逆文档频率和查询词倍率。

对第 `j` 路，设 `Uj(d)` 为使用 `tf / (tf + scaledK1)` 累加得到的
候选分，`Mj = max(Uj)` 为该路在候选池中的最大值。完整版 BM25
在该路每个词项的分子上都多乘一个相同的正数 `k1j + 1`。
该因子在单路归一化时约掉。

```text
((k1j + 1) * Uj(d)) / ((k1j + 1) * Mj) = Uj(d) / Mj
L(d; alpha, beta) = (alpha / MF) * UF(d) + (beta / MQ) * UQ(d)
```

`alpha` 和 `beta` 分别是传入的 BM25F 和 QTF 权重。关闭某一路，
或该路最大值为零时，贡献为零。先得到两路原始分和各自的最大值，
再按候选池计算两个系数，最后对候选分数组加权求和。

### 位置曲线

为每条候选预计算各位置曲线的系数。表中的特征名表示已启用、未加权的候选值，
`B_F` 和 `B_Q` 表示两路归一化后的 BM25 分数，`h` 是解析后的
`precDecayK`。逐位置评分时，将每项乘以对应曲线的值，再求和。

| 第 `k` 位的曲线 | 乘曲线前的候选贡献 |
| --- | --- |
| 常数 `1` | `baseScore + recencyStart * recency` |
| 指数衰减，半衰期 `max(4, h)` | `bm25fWeight * B_F + coverageWeight * coverage + proximityWeight * proximity` |
| 指数衰减，半衰期 `h` | `precStart * (B_Q + intentRatio * intent)` |
| `sigmoid((k - 6) / 3)` | `(recencyPeak - recencyStart) * recency` |
| `sigmoid((k - turnOnsetK) / 2.5)` | `turnMax * (turn + 0.35 * chrono) + conceptMax * concept` |
| `sigmoid((k - sessionOnsetK) / 6)` | `sessionMax * (session + 0.5 * temporal) + lineageMax * lineage` |

指数曲线为 `2^(-(k - 1) / halfLife)`。当 `h >= 4` 时，两条指数曲线相同，
对应的候选贡献可以先相加。当 `h < 4` 时，`precision` 数组保存 QTF 和意图
的独立贡献，`fine` 保存其余词法项。近因权重可以拆成常数和 sigmoid 两项，
其中起始权重并入常数项。选完前 25 位后，若还有重排名额，
剩余候选统一使用第 `60` 位的曲线值计分。

## 考虑过的替代方案

合并两路原始分再归一化会使二者的相对权重随候选池变化。
在饱和前合并词频会改变评分函数。各自归一化保留了配置系数的原有含义。

## 后果

默认配方使用含常数项在内的五个基函数。精确性半衰期小于 4 时，
QTF 和意图使用单独的衰减。浮点运算重新结合可能影响近同分候选的顺序。

[计算引擎设计](../../design/unified-architecture/compute-engine.zh-CN.md)说明重排器的执行位置。
