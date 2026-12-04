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

### 矩阵形式

$N$ 为候选数，$K$ 为重排位置数，$r$ 为位置曲线数。
令 $a_i\in\mathbb R^r$ 为候选 $i$ 在上表中的特征系数，
$b(\tau(k))\in\mathbb R^r$ 为第 $k$ 位所用的曲线值。
当 $k\le25$ 时 $\tau(k)=k$，当 $k>25$ 时 $\tau(k)=60$。
把 $a_i^\top$ 排成 $A$ 的各行，把 $b(\tau(k))$ 排成 $B$ 的各列。

$$
S_{ik}=a_i^\top b(\tau(k)),\qquad
S=AB,\quad A\in\mathbb R^{N\times r},\quad B\in\mathbb R^{r\times K},
\qquad \operatorname{rank}(S)\le r.
$$

在精确算术下，两条指数曲线重合时 $r=5$，精确性半衰期小于 4 时 $r=6$。
当 $K=100$ 时，尾段共用一个曲线向量，所以评分矩阵最多有 26 种不同的列。

令 $\lambda\in\mathbb R^r$ 为分组倍率，$D_\lambda=\operatorname{diag}(\lambda)$。
重配权后的评分为 $S_\lambda=AD_\lambda B$，改变量为 $\Delta S=A(D_\lambda-I)B$，
因此 $\operatorname{rank}(\Delta S)\le\|\lambda-\mathbf{1}\|_0$。
新增候选信号 $u\in\mathbb R^N$ 与位置曲线 $v\in\mathbb R^K$ 相乘，则增加外积
$uv^\top$，其秩最多为 1。逐位置贪心选择每次取剩余候选中分数最高的一项。
[评分卡实验](../../experiments/retrieval/low-rank-scorecard-mixing-2026-12-04.zh-CN.md)
用这套选择策略测量不同配权的效果。

## 考虑过的替代方案

合并两路原始分再归一化会使二者的相对权重随候选池变化。
在饱和前合并词频会改变评分函数。各自归一化保留了配置系数的原有含义。

## 后果

默认配方使用含常数项在内的五个基函数。精确性半衰期小于 4 时，
QTF 和意图使用单独的衰减。浮点运算重新结合可能影响近同分候选的顺序。

[计算引擎设计](../../design/unified-architecture/compute-engine.zh-CN.md)说明重排器的执行位置。
