# 候选重排的低秩评分卡组合

[English](low-rank-scorecard-mixing-2026-12-04.md) · [术语](low-rank-scorecard-mixing-2026-12-04.terms.yaml)

按查询配权在三个随机种子上使 nDCG@100 增加 0.165 至 0.259 个百分点。
直接针对 R@20 训练时，全局配权的结果最稳定。它比固定配方高 0.270 个百分点，
配对区间跨零。

## 设置

[重排决策](../../decisions/implemented/2026-12-04-fused-bm25-rerank.zh-CN.md#矩阵形式)
给出低秩评分矩阵的定义。实验冻结位置曲线、基础分以及词法精确性、近因性、
轮次和会话四组特征，学习的组合只调整这四组的倍率。

五套数据共有 2,639 题和 5,365 条标注证据，涵盖 LoCoMo、LongMemEval、BEAM、
PersonaMem 和 HaluMem。回放使用 `6dcb065c` 的主混合召回候选池和本地
BGE-small 索引 `bge-small-en-v1.5@1e9807091681`。各组共用候选池、正式证据匹配
和贪心选择。按会话或用户做五折划分，同组问题一起留出。报告对五套数据等权平均。

### 评分与评估

对查询 $q$，令 $C_q$ 为冻结候选池，$A_q\in\mathbb R^{|C_q|\times5}$
为候选特征系数，$B\in\mathbb R^{5\times100}$ 为位置基。对倍率
$\lambda=(1,\lambda_{\rm fine},\lambda_{\rm rec},\lambda_{\rm turn},\lambda_{\rm sess})$，
配权后的评分矩阵和选择顺序为

$$
S_q(\lambda)=A_q\operatorname{diag}(\lambda)B,\qquad
\pi_q(k;\lambda)=
\operatorname*{arg\,max}_{i\in C_q\setminus\{\pi_q(j;\lambda):j<k\}}
[S_q(\lambda)]_{ik}.
$$

同分时沿用候选输入顺序。令 $G_q$ 为标注证据集合，
$E_q(i)\subseteq G_q$ 为候选 $i$ 匹配的证据。$H_q(K,\lambda)$ 统计前
$K$ 位覆盖的不同证据标注数。每个数据集 $d$ 的召回率等权计入总分。

$$
H_q(K,\lambda)=\left|\bigcup_{k=1}^{K}E_q\bigl(\pi_q(k;\lambda)\bigr)\right|,
\qquad
\mathrm{R@}K=\frac1{|\mathcal D|}
\sum_{d\in\mathcal D}
\frac{\sum_{q\in d}H_q(K,\lambda_q)}{\sum_{q\in d}|G_q|}.
$$

分母包含没有进入冻结候选池的证据。

## 整池配权学习

训练损失比较命中标注证据和未观察到命中的候选。全局组共用四个倍率，按查询组
使用 12 单元的隐层，从查询长度、类型标志和冻结特征的统计量预测四个倍率。
四个倍率为 $\lambda_j=1+0.75\tanh z_j$，其中 $z$ 来自全局向量或
按查询的网络输出。

对观测到命中的候选 $p$、未观察到命中的候选 $n$ 与位置
$k\in\{1,8,16,25,60\}$，取 $p$ 与 $n$ 的得分差，除以固定配方
在该位置的池内得分标准差 $\sigma_{qk}$，下限为 $10^{-6}$。
对标准化得分差取负后应用 softplus，并加上
$0.02\,\mathrm{mean}_j(\lambda_j-1)^2$ 正则。
每道训练题采样 64 对。未命中候选一半从固定配方前 100 位采样，
另一半从整池采样。题目权重与所属数据集可采样训练题数成反比。

| 方法，种子 4317 | nDCG@100 | R@100 | R@20 |
| --- | ---: | ---: | ---: |
| 固定配方 | 58.598 | 83.076 | 64.461 |
| 整池训练，全局配权 | 58.624 | 82.822 | 64.716 |
| 整池训练，按查询配权 | 58.763 | 83.117 | 64.631 |

按查询配权的 R@20 在三个种子上为 64.620 至 64.819，其中一次超过全局配权。

## 直接使用 R@20 的训练信号

对每道题，将四个分组各乘以 0.5、1 或 1.5，实际评估共 81 组配权。
训练目标是前 20 位命中的不同标注证据数变化。全局组选择训练折里 R@20 最高
的配权。按查询组预测每组配权的命中数变化，再选择预测增益最高的一组。

令网格 $\Lambda=\{1\}\times\{0.5,1,1.5\}^4$。对 $g\in\Lambda$，
训练目标为 $y_{qg}=H_q(20,g)-H_q(20,\mathbf{1})$。
训练折内属于数据集 $d$ 的题目权重为
$w_q=(\sum_{q'\in d\cap\mathrm{train}}|G_{q'}|)^{-1}$。
全局组选择使 $\sum_q w_qy_{qg}$ 最大的网格点。按查询组预测
$\widehat y_{qg}=\bar y_g+r_\theta(x_q)_g-r_\theta(x_q)_{\mathbf{1}}$，
其中 $\bar y_g$ 为训练折加权均值，$x_q$ 沿用查询和候选池摘要。
训练损失为对 $y_{qg}$ 的加权平方误差，加上系数为 0.05 的锚定残差平方惩罚。
推理时选择 $\arg\max_g\widehat y_{qg}$。

| 方法 | R@20 | 相对固定配方变化（百分点） |
| --- | ---: | ---: |
| R@20 专训，全局配权 | 64.732 | +0.270 |
| R@20 专训，按查询配权，种子 4317 | 64.484 | +0.022 |
| R@20 专训，按查询配权，种子 4318 | 64.382 | −0.080 |
| R@20 专训，按查询配权，种子 4319 | 64.423 | −0.039 |
| 逐题已知标注时的最优组合 | 65.750 | +1.288 |

全局组将 47 条标注证据提入前 20，同时有 29 条移出。按各数据集的会话或用户
配对重采样，95% 区间为 −0.146 至 +0.667 个百分点。最优组合一行使用被评估题目的
标注，将召回率分子中每道题的命中数替换为
$\max_{g\in\Lambda}H_q(20,g)$，给出该网格的上界。
在 2,639 题中，逐题选对配权可改善 78 道题。

## 解释

这轮只调整四个标量倍率，各组内的原始信号和位置曲线保持固定。分别比较原始信号的
独立配权与变化的位置曲线，可以判断哪一项约束影响增益。检查已召回却漏排的标注证据，
可以定位需要补充的候选信号。

[可达性实验](scorecard-reachability-2026-12-05.zh-CN.md)复用同一捕获文件，对比连续倍率与原网格，
核验排序约束的证书，并分解证据覆盖损失。

[汇总结果](low-rank-scorecard-mixing-2026-12-04.json)保留了词法消融、排序等价性核对、
分数据集指标及各随机种子的对照。

## 复现

在仓库根目录使用已安装 Node 依赖的环境，以及带 NumPy、PyTorch 的 Python。
离线评测目录包含官方数据、对应的 `retrieval-stores/*.ingest.json` 清单和
SQLite 数据库，以及 `shared-embedding-cache.sqlite`。数据校验和与嵌入索引
见汇总结果。采集器在临时目录解包固定版本源码，读取现有嵌入缓存。

```powershell
$bench = 'D:/Github/.benchmarks'
$run = Join-Path $bench 'results/low-rank-scorecard-study'
$scripts = 'evals/retrieval/scorecard-study'
New-Item -ItemType Directory -Force -Path $run | Out-Null
python "$scripts/capture.py" --repo . --root $bench --out "$run/capture.json"
foreach ($seed in 4317,4318,4319) {
  $name = if ($seed -eq 4317) { 'ranks.json' } else { "ranks-$seed.json" }
  python "$scripts/train.py" --capture "$run/capture.json" --out "$run/$name" --seed $seed
}
python "$scripts/train-r20.py" --capture "$run/capture.json" --prior $run --out "$run/r20-ranks.json"
node "$scripts/evaluate.mts" --input "$run/r20-ranks.json" --out "$run/metrics.json" --report "$run/report.md"
```

候选采集和逐题名次保存在本地中间文件。实验覆盖固定召回候选池内的重排。
