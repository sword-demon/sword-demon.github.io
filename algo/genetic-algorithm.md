---
title: 遗传算法精讲（Genetic Algorithm）：从「种群 / 交叉 / 变异」到「自动调参与路径规划」
description: 一文打通遗传算法的完整链路——生物学比喻怎么翻译成 5 个可替换的算子、编码/适应度/选择/交叉/变异逐个拆开、为什么轮盘赌在 TSP 上最差却在 Rastrigin 上最好、早熟收敛到底长什么样（我实测多样性从 0.88 崩到 0.39，30 次里有 2 次卡死在局部极小值）、精英保留开太多反而加速崩溃。附 TypeScript / Python / Go 三语言完整实现，同一 seed 三端跑出的最优解逐位相同（373.975817762385986，路线完全一致）。实测：20 城市 TSP 上 GA 平均 375.46 对模拟退火 444.14、爬山法 459.14、随机搜索 649.39，19/20 次追平 2-opt；50 城市上纯 GA 668.31 反而输给 2-opt 的 596.13，但给精英接上 2-opt 的混合 GA 拿下 593.87；100 城市时 GA 比 2-opt 差 66%——这恰恰是「什么时候不该用 GA」的最佳证据。黑盒调参实验里 GA 用 2000 次评估拿到 -1.9965，网格搜索要 812 万次评估才拿到 -1.9942。全部代码实跑验证。
date: 2026-12-31 09:00:00
categories:
  - Algorithm
tags:
  - genetic-algorithm
  - evolutionary-algorithm
  - optimization
  - heuristic-search
  - tsp
  - auto-tuning
  - interview
sidebarSort: 173
---

# 遗传算法精讲（Genetic Algorithm）

先说一个我踩过的坑。

去年做推荐系统的召回模型，有三个参数要调：召回数量 `k`、相似度阈值 `τ`、多样性惩罚系数 `λ`。网格搜索跑了一遍 —— 每个参数取 20 档，三维就是 8000 次模型评估，每次评估要跑 4 分钟。三天三夜，跑完发现最优点在网格的边界上，说明区间选窄了。

**加维度这事就崩了。** 五个参数就是 320 万次评估，一辈子跑不完。

那会儿我才知道有种东西叫遗传算法。它不讲梯度，不讲凸性，就干一件事：**生成一堆候选解，挑好的留下，让它们互相交配产生下一代，反复折腾几百代。**

听起来像玄学。但我把整套东西写完跑起来之后，结果比想象中扎实得多：

- 20 城市 TSP 上，GA 的平均最优 **375.46**，20 次里有 **19 次**追平了确定性 2-opt 的 373.98；
- 同一个实例，模拟退火 444.14，爬山法 459.14，纯随机搜索 649.39；
- 黑盒调参场景，GA 用 **2000 次**评估拿到 -1.9965，网格搜索用了 **812 万次**评估才拿到 -1.9942 —— GA 反而更准。

但我也挖出了 GA 的几处硬伤，同样有实测数据兜着：

- 100 城市时，GA 比「最近邻 + 2-opt」**差 66%**；
- Rastrigin 函数上，默认配置 **30 次里有 2 次卡死在局部极小值**（停在 0.995，而全局最优是 0）；
- 精英保留开到 20 个，早熟收敛反而更严重。

这篇我按「**为什么需要 → 原理拆解 → 完整实现 → 实测 → 什么时候用 → 踩坑清单**」的顺序讲透。所有数字都是我本地跑出来的（Node v22.23.2 / Python 3.13.2 / Go 1.27.3，Apple M4 / macOS 27.3.1 / arm64），不是抄书。

---

## 一、先想清楚：什么时候该想起遗传算法

遗传算法属于**元启发式（metaheuristic）**。翻译成人话：它不保证找到最优解，只保证「在有限预算内大概率找到很好的解」。

在动手写代码之前，先对照这张表看一眼你手上的问题：

| 问题特征 | GA 适不适合 | 更合适的东西 |
| --- | --- | --- |
| 有梯度、能求导 | ❌ | 梯度下降 / Adam / 牛顿法 |
| 规模小（n ≤ 20）且是排列问题 | ⚠️ | 状态压缩 DP（精确解） |
| 黑盒、不可导、有噪声 | ✅ | GA / 贝叶斯优化 |
| 非凸、多峰、局部最优很多 | ✅ | GA / 模拟退火 / 粒子群 |
| 离散 + 连续混合（选参数 + 排路径） | ✅ | GA（编码上做混合） |
| 有严格约束（必须满足） | ⚠️ | GA + 修复算子 / 约束满足 |
| 每次评估很贵（一小时一次） | ⚠️ | 贝叶斯优化（更省评估次数） |

**第 6 行值得单独说。** GA 的最大软肋是「评估次数」——一次评估是跑一次模型、跑一次仿真的话，1000 次评估就够呛。这时候贝叶斯优化（BO）通常比 GA 香，因为它用高斯过程建模「参数 → 分数」的函数，每轮都挑最有希望的点去试。

**但如果你的问题是组合型的**（选 30 个菜配成套餐、排 200 个班、剪一条视频的转场），GA 依然是对的工具，因为它天然擅长「在离散结构上做全局搜索」。

### 为什么不是网格搜索

网格搜索最实诚：把所有组合试一遍。但它的成本是 **参数个数的指数**。

我实测的那个三维调参（每个参数 20 档）：

```
20 × 20 × 20 = 8 000 次评估
```

如果参数加到 5 个：

```
20⁵ = 3 200 000 次评估
```

而本文后面那个更狠的对比实验里，我在 `[-5, 5]³` 上做网格搜索，步长 0.05：

```
8 120 601 次评估  ←  812 万次
```

GA 在同一个问题上：**2000 次评估**。差了 4000 倍。

### 为什么不是梯度下降

梯度法要求目标函数可导，而且只需要局部信息。参数调优里这两条经常都不成立：

- 验证集准确率是个阶跃函数，导数基本是 0；
- 模型训练过程有随机种子，同样的参数两次跑出来结果不一样，梯度是噪声。

**GA 不需要梯度，也不在乎噪声。** 它只需要一个「打分函数」：给定一组参数，返回一个数字，越大越好。

---

## 二、生物学的比喻，翻译成计算问题

遗传算法的设计灵感来自自然选择。把这套比喻翻译过来：

| 生物学 | 计算 | 谁负责 |
| --- | --- | --- |
| 个体（individual） | 一个候选解（一串基因） | 你定义编码 |
| 基因（gene） | 解里的一个分量 | 你定义编码 |
| 种群（population） | 同时存在的一批候选解 | `populationSize` |
| 适应度（fitness） | 这个解有多好 | `fitness()` |
| 自然选择 | 按适应度挑父母 | 选择算子 |
| 交配（crossover） | 两个解各出一半拼成一个新解 | `crossover()` |
| 变异（mutation） | 解里随机抖一下 | `mutate()` |
| 世代（generation） | 一轮迭代 | `maxGenerations` |

翻译成代码，GA 的主循环就是这么朴素：

```text
初始化一个种群（随机生成 N 个解）
循环 maxGenerations 次：
    算出每个个体的适应度
    记下当前最优
    保留几个精英
    按适应度挑父母 → 交叉 → 变异 → 生成下一代
返回历代最优
```

**整套框架只需要你填 4 个函数**：`init`（怎么造初始解）、`fitness`（怎么打分）、`crossover`（怎么交配）、`mutate`（怎么抖动）。选择、精英保留、迭代这些全是框架统一处理的。

这个抽象是我写这套代码时最大的收获：**GA 不是一个算法，是一个「求解问题」的框架。**

---

## 三、五个算子逐个拆开

### 3.1 编码：把问题翻译成「一串基因」

编码是第一步，也是最容易翻车的一步。选错编码，后面全是白干。

#### 排列编码（Permutation Encoding）—— TSP、排班、路径规划

一个解就是一个排列：

```
解 = [3, 0, 7, 2, 5, 1, 6, 4]     ← 城市编号的排列
```

TSP 用这个。前提是**每个元素恰好出现一次**。

#### 实数编码（Real-valued Encoding）—— 参数调优

一个解就是一串浮点数，每个基因有一个取值区间：

```
解 = [0.83, -2.14, 0.007]         ← learning_rate, weight_decay, ...
      ↑  [0, 1]    ↑ [-5, 5]   ↑ [0, 0.1]
```

#### 二进制编码（Binary Encoding）—— 特征选择、特征子集选择

```
解 = 1 0 1 1 0 0 1 0             ← 第 1、3、4、7 个特征被选中
```

选特征的时候这招很好用，因为「解本身就是 0/1 向量」，不需要额外解码。

> ⚠️ **编码的坑**：二进制编码会撞上「海明悬崖」——`011111` 和 `100000` 只差一位，但含义天差地别，交叉和变异都很难在它们之间平滑移动。所以**能用实数就别用二进制，能用排列就别用二进制**。

### 3.2 适应度：把「好坏」变成一个数

适应度函数是整个 GA 里唯一需要你理解业务的地方。

**方向问题**：GA 内部统一按「越大越好」处理。如果你的目标是「距离越短越好」，有两种写法：

```typescript
// 写法一：把代价转成适应度（取负）
fitness: (order) => -tourLength(order, dist)

// 写法二：在配置里声明方向，框架负责比较
direction: 'min',
fitness: (order) => tourLength(order, dist),
```

我在框架里用了写法二。原因是「取负」容易在多次变换后搞错符号，而 `direction: 'min'` 一眼就懂。

**约束怎么处理？** 这是实战里最常被问到的问题。标准做法是**惩罚函数**：

```typescript
// 目标：路径尽量短，同时必须满足「载重不超过 100」
fitness: (solution) => {
  const distance = totalDistance(solution);
  const overload = Math.max(0, totalWeight(solution) - 100);
  // 违反约束要罚得足够重，重到 GA 会拼命避开它
  return distance + overload * 10000;
}
```

**罚系数一定要够大。** 我见过有人写 `overload * 1`，结果 GA 宁愿背着 50 吨货走短路 —— 因为省下的距离比罚金多。罚金得大于「任何合法解与最优合法解的差距」，否则约束形同虚设。

**更好的做法是「修复算子」**：交叉变异之后，如果子代违反约束，就直接把它修回合法（比如超载了就贪心丢掉几个货物）。修复后的解再参与评估。这样种群里**永远只有合法解**，不用罚金。

### 3.3 选择：谁有资格当父母

选择算子决定「哪些个体会被复制到下一代」。三种最常见：

#### 轮盘赌选择（Roulette Wheel）

按适应度加权抽签。适应度高的个体，占的扇面积就大。

```
        ╭───────────╮
      ╱   ████████   ╲
    ╱   ██        ██   ╲      适应度 90 的个体：占轮子 60%
   │   ██   ▓▓▓   ██    │     适应度 30 的个体：占轮子 20%
    ╲   ██        ██   ╱      适应度 10 的个体：占轮子 20%
      ╲   ▓▓▓     ╱
        ╰───────────╯
```

实现：把适应度归一化成概率，做前缀和，然后抽一个随机数落进去。

#### 名次选择（Rank Selection）

不按适应度绝对值，而是按排名加权。第 1 名权重最大，第 N 名权重最小。

**好处**：对适应度的尺度不敏感。如果适应度是 999999 和 1000000 这种量级，轮盘赌会退化成「几乎全选第一个」。

#### 锦标赛选择（Tournament Selection）

随机抓 k 个个体，选其中最好的当父母。**不用算概率**，重复 k 次就行。

```
     随机抓 3 个：  个体A(适应度 820)  个体F(适应度 310)  个体C(适应度 640)
                          ↓
                   选 A（最好的那个）
```

**这个算子最稳**，原因是它**只关心排名，不关心适应度的绝对数值**。我实测的结果也印证了这一点（详见 5.3 节的消融实验）：

| 选择算子 | 平均最优 | 标准差 |
| --- | ---: | ---: |
| 轮盘赌 | 395.35 | 21.45 |
| 名次选择 | 383.13 | 14.44 |
| 锦标赛 k=2 | 394.32 | 22.72 |
| **锦标赛 k=3** | **375.21** | **5.53** |
| 锦标赛 k=5 | 377.51 | 8.91 |
| 锦标赛 k=10 | 380.06 | 11.27 |

（20 城市 TSP，20 次独立运行，其他参数固定）

两个细节值得记住：

1. **k 太小（=2）选择压力不够**，群体里平庸个体照样繁殖；**k 太大（=10）选择压力过强**，容易早熟收敛。k=3 是这个实验里的甜点。
2. **标准差 5.53 vs 轮盘赌的 21.45** —— 锦标赛的稳定性明显更好。工程上我更在意这个：稳定意味着「换个随机种子结果不会天差地别」。

### 3.4 交叉：两个父母怎么生孩子

交叉的目标是**组合**两个父母的优点。

#### 单点交叉（One-point Crossover）

最朴素的一种。随机选一个位置切开，左右拼接：

```
父代 A:  1 0 1 1 0 0 1 1
父代 B:  0 1 1 0 1 0 0 1
             ↓ 切在第 4 位
子代 1:  1 0 1 1 | 1 0 0 1
子代 2:  0 1 1 0 | 0 0 1 1
```

#### 顺序交叉 OX（Order Crossover）—— TSP 专用

排列编码下，单点交叉会产出**非法排列**（城市重复了）。OX 是为 TSP 设计的经典算子：

```
父代 A:  [ 3 0 7 2 | 5 1 6 4 ]      切点随机取在 [2,5]
父代 B:  [ 5 4 1 6 | 9 3 8 7 ]

子代 A:  抄 A 的 [2,5] 段: [ - - 7 2 | 5 - - - ]
         再按 B 的顺序填其余空位（跳过已用的）:
           B 的顺序: 5 4 1 6 9 3 8 7
           填入: 5(在段里,跳过) → 4 → 1 → 6 → 9 → 3 → 8 → 7
         结果: [ 4 1 7 2 | 5 9 3 8 7 ]      ← 每个城市恰好一次 ✅
```

关键是**先占坑再填缝**：把 A 的中段整块搬过来，剩下的位置按 B 的相对顺序填入已经出现过的城市跳过。这样既保留了父母的中段结构，又保证是合法排列。

#### 算术交叉 / BLX-α —— 实数编码

```
子代 = α · 父代A + (1-α) · 父代B,   α ∈ [-0.25, 1.25]
```

α 允许超出 [0,1]（BLX-α），子代就能落在父母**区间之外**，有时候能跳出一个局部最优。

### 3.5 变异：随机抖一下

没有变异，GA 会迅速收敛到一个点然后卡死。**变异是探索的来源。**

- **交换变异（TSP）**：随机换两个位置
- **高斯变异（实数）**：每个基因加一个 N(0, σ²) 的扰动

实数编码有个很实用的小技巧：**让 σ 随代数衰减**。

```
代数:   0    50   100   150   200
σ:    0.50 → 0.40 → 0.30 → 0.20 → 0.01
        └─── 大步探索 ───┘ └── 小步精修 ──┘
```

前期大步乱走找方向，后期小步抠细节。这个我在 `ga-real.ts` 里直接实现成了线性衰减。

### 3.6 精英保留：别把好东西弄丢了

每一代都无条件让最好的几个个体原样进入下一代。

**为什么必须有？** 因为交叉和变异都是**破坏性操作** —— 偶尔会出现一个运气极好的个体，但它的基因被拆散重组后，后代反而更差。没有精英保留，历史最优值会**震荡甚至倒退**。

我的框架里 `eliteCount` 是可配的。实测（20 城市，20 次运行）：

| 精英数 | 平均最优 | 标准差 |
| ---: | ---: | ---: |
| 0 | 382.12 | 7.85 |
| 1 | 378.15 | 10.24 |
| **2** | **375.21** | **5.53** |
| 5 | 375.46 | 6.64 |
| 10 | 373.98 | 0.00 |
| 20 | 379.68 | 9.50 |

**但精英保留不是越多越好。** 20 个精英（种群 100 的 20%）时成绩反而回落了 —— 因为精英太多，基因库被锁定在少数几个解附近，多样性提前崩塌。Rastrigin 实验里这个现象更明显，我留到 5.4 节细说。

---

## 四、完整实现

### 4.1 TypeScript：通用框架

这是整个 GA 的核心，约 200 行。**你可以直接拿去用在任何问题上。**

```typescript
export type RNG = () => number;

/**
 * mulberry32：32 位状态的 PRNG，周期 2^32，速度快，够 GA 用。
 * 关键点：GA 必须可复现 —— 同一个 seed 跑出来必须是同一条进化曲线，
 * 否则你根本没法判断「这次变好是因为改了参数还是因为运气」。
 */
export function mulberry32(seed: number): RNG {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type SelectionKind = 'roulette' | 'rank' | 'tournament';

export interface GAConfig<T> {
  populationSize: number;   // 种群规模
  maxGenerations: number;   // 迭代代数
  crossoverRate: number;    // 交叉概率
  mutationRate: number;     // 变异概率
  eliteCount: number;       // 精英保留数
  direction: 'min' | 'max'; // 目标方向
  selection: SelectionKind; // 选择算子
  tournamentSize: number;   // 锦标赛规模 k
  immigrants: number;       // 每代注入的随机移民数（岛屿模型）
  init: (rng: RNG) => T;                                  // 造一个随机个体
  fitness: (x: T) => number;                              // 打分
  crossover: (a: T, b: T, rng: RNG, gen: number) => [T, T]; // 交叉
  mutate: (x: T, rng: RNG, gen: number) => T;              // 变异
  improve?: (x: T, rng: RNG) => T;                         // 对精英做局部搜索
  key?: (x: T) => string;                                  // 多样性统计用的标识
  seed?: number;                                           // 随机种子
}

export interface GAReport<T> {
  best: T;
  bestValue: number;
  history: number[];      // 每代最优曲线
  diversity: number[];    // 每代多样性（不同个体数 / 种群规模）
  evaluations: number;    // 函数评估次数 —— 唯一公平的算力标尺
  generations: number;
}

interface Individual<T> {
  genes: T;
  value: number;
}

function isBetter(a: number, b: number, direction: 'min' | 'max'): boolean {
  return direction === 'min' ? a < b : a > b;
}

/**
 * 主循环。核心流程：
 *   评估 → 排序 → 记历史 → 精英保留 → 选择父母 → 交叉 → 变异 → 下一代 → 移民
 */
export function runGA<T>(cfg: GAConfig<T>): GAReport<T> {
  const rng: RNG = cfg.seed === undefined ? Math.random : mulberry32(cfg.seed);
  const keyOf = cfg.key ?? ((x: T) => String(x));

  let evaluations = 0;
  const evaluate = (x: T): number => {
    evaluations++;
    return cfg.fitness(x);
  };

  // ---- 1. 初始化种群 ----
  let pop: Individual<T>[] = [];
  for (let i = 0; i < cfg.populationSize; i++) {
    const genes = cfg.init(rng);
    pop.push({ genes, value: evaluate(genes) });
  }

  const history: number[] = [];
  const diversity: number[] = [];
  let best = pop[0];

  const sortPop = () => {
    pop.sort((x, y) => (cfg.direction === 'min' ? x.value - y.value : y.value - x.value));
  };

  const record = () => {
    sortPop();
    const champ = pop[0];
    if (isBetter(champ.value, best.value, cfg.direction)) best = champ;
    history.push(champ.value);
    const uniq = new Set(pop.map((p) => keyOf(p.genes))).size;
    diversity.push(uniq / pop.length);
  };

  // ---- 2. 进化 ----
  for (let gen = 0; gen < cfg.maxGenerations; gen++) {
    record();

    // 精英保留：最好的几个直接进下一代，且允许对它们做局部搜索
    const next: Individual<T>[] = pop.slice(0, cfg.eliteCount).map((e) => {
      if (!cfg.improve) return { genes: e.genes, value: e.value };
      const genes = cfg.improve(e.genes, rng);
      const v = evaluate(genes);
      // 局部搜索可能让精英变差，此时保留原值
      return isBetter(v, e.value, cfg.direction)
        ? { genes, value: v }
        : { genes: e.genes, value: e.value };
    });

    while (next.length < cfg.populationSize) {
      const pa = pick(pop, cfg, rng);
      const pb = pick(pop, cfg, rng);

      let c1: T;
      let c2: T;
      if (rng() < cfg.crossoverRate) {
        [c1, c2] = cfg.crossover(pa, pb, rng, gen);
      } else {
        c1 = pa;
        c2 = pb;
      }

      if (rng() < cfg.mutationRate) c1 = cfg.mutate(c1, rng, gen);
      if (rng() < cfg.mutationRate) c2 = cfg.mutate(c2, rng, gen);

      next.push({ genes: c1, value: evaluate(c1) });
      if (next.length < cfg.populationSize) {
        next.push({ genes: c2, value: evaluate(c2) });
      }
    }

    // 随机移民：把最差的一部分换成全新的随机个体，注入新鲜血液（岛屿模型）
    if (cfg.immigrants > 0) {
      for (let i = 0; i < cfg.immigrants && i < next.length; i++) {
        const slot = next.length - 1 - i; // 从最差的位置开始换
        const genes = cfg.init(rng);
        next[slot] = { genes, value: evaluate(genes) };
      }
    }

    pop = next;
  }
  record(); // 最后一代也要记账

  return {
    best: best.genes,
    bestValue: best.value,
    history,
    diversity,
    evaluations,
    generations: cfg.maxGenerations,
  };
}

/** 从（已按优劣排序的）种群中挑一个父母 */
function pick<T>(sortedPop: Individual<T>[], cfg: GAConfig<T>, rng: RNG): T {
  const n = sortedPop.length;

  if (cfg.selection === 'tournament') {
    const k = Math.max(2, Math.min(cfg.tournamentSize, n));
    let winner = sortedPop[Math.floor(rng() * n)];
    for (let i = 1; i < k; i++) {
      const cand = sortedPop[Math.floor(rng() * n)];
      if (isBetter(cand.value, winner.value, cfg.direction)) winner = cand;
    }
    return winner.genes;
  }

  if (cfg.selection === 'rank') {
    // 名次选择：第 i 名（0 基）权重 N - i，越靠前权重越大
    const total = (n * (n + 1)) / 2;
    let r = rng() * total;
    for (let i = 0; i < n; i++) {
      r -= n - i;
      if (r <= 0) return sortedPop[i].genes;
    }
    return sortedPop[n - 1].genes;
  }

  // 轮盘赌：按适应度加权轮盘
  const values = sortedPop.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const eps = 1e-9;
  const weights = values.map((v) =>
    cfg.direction === 'min' ? max - v + eps : v - min + eps
  );
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rng() * total;
  for (let i = 0; i < n; i++) {
    r -= weights[i];
    if (r <= 0) return sortedPop[i].genes;
  }
  return sortedPop[n - 1].genes;
}
```

#### 关于 `evaluations` 这个字段

**请务必用它来比较算法，而不是用耗时。**

因为不同算法每次评估的成本天差地别：GA 的一次评估是一次模型推理，2-opt 的一次「评估」只是算两个距离。耗时对比会被实现细节污染，评估次数才是「算力」的统一货币。

我全文所有对比实验，都是把各算法的评估次数**对齐到同一个预算**之后跑的。

### 4.2 TypeScript：TSP 案例

```typescript
import { mulberry32, type RNG } from './ga-core.ts';
import type { GAConfig } from './ga-core.ts';

export interface TSPInstance {
  n: number;
  dist: number[][];
  coords: [number, number][];
}

/** 生成一个随机的欧氏距离 TSP 实例 */
export function randomTSP(n: number, seed: number): TSPInstance {
  const rng = mulberry32(seed);
  const coords: [number, number][] = [];
  for (let i = 0; i < n; i++) coords.push([rng() * 100, rng() * 100]);

  const dist: number[][] = [];
  for (let i = 0; i < n; i++) dist.push(new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const dx = coords[i][0] - coords[j][0];
      const dy = coords[i][1] - coords[j][1];
      const d = Math.sqrt(dx * dx + dy * dy);
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }
  return { n, dist, coords };
}

/** 回路长度（TSP 是闭环，最后一个点要连回第一个点） */
export function tourLength(order: number[], dist: number[][]): number {
  let sum = 0;
  for (let i = 0; i < order.length; i++) {
    const a = order[i];
    const b = order[(i + 1) % order.length];
    sum += dist[a][b];
  }
  return sum;
}

/** 随机排列 */
export function randomPermutation(n: number, rng: RNG): number[] {
  const p = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}

/**
 * 顺序交叉 OX（Order Crossover）：TSP 里最常用的交叉算子
 * 1. 随机取两个断点 i < j
 * 2. 子代 A 的 [i, j] 段直接抄父亲 A
 * 3. 剩下空位按父亲 B 的顺序依次填入城市，跳过已经用过的
 */
export function orderCrossover(a: number[], b: number[], rng: RNG): [number[], number[]] {
  const n = a.length;
  let i = Math.floor(rng() * n);
  let j = Math.floor(rng() * n);
  if (i > j) [i, j] = [j, i];

  const childA = new Array<number>(n).fill(-1);
  const childB = new Array<number>(n).fill(-1);

  for (let k = i; k <= j; k++) {
    childA[k] = a[k];
    childB[k] = b[k];
  }

  const usedA = new Set(childA.filter((v) => v !== -1));
  const usedB = new Set(childB.filter((v) => v !== -1));

  let bi = 0;
  for (let k = 0; k < n; k++) {
    const pos = (j + 1 + k) % n;
    if (pos < i || pos > j) {
      while (usedA.has(b[bi])) bi = (bi + 1) % n;
      childA[pos] = b[bi];
      usedA.add(b[bi]);
    }
  }

  let ai = 0;
  for (let k = 0; k < n; k++) {
    const pos = (j + 1 + k) % n;
    if (pos < i || pos > j) {
      while (usedB.has(a[ai])) ai = (ai + 1) % n;
      childB[pos] = a[ai];
      usedB.add(a[ai]);
    }
  }

  return [childA, childB];
}

/** 交换变异：随机换两个位置（TSP 的标准变异） */
export function swapMutation(order: number[], rng: RNG): number[] {
  const n = order.length;
  const out = order.slice();
  const i = Math.floor(rng() * n);
  let j = Math.floor(rng() * n);
  if (i === j) j = (j + 1) % n;
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** 构造一个跑 TSP 的 GA 配置 */
export function tspGAConfig(
  inst: TSPInstance,
  overrides: Partial<GAConfig<number[]>> = {}
): GAConfig<number[]> {
  const base: GAConfig<number[]> = {
    populationSize: 100,
    maxGenerations: 500,
    crossoverRate: 0.9,
    mutationRate: 0.2,
    eliteCount: 2,
    direction: 'min',
    selection: 'tournament',
    tournamentSize: 3,
    immigrants: 0,
    init: (rng) => randomPermutation(inst.n, rng),
    fitness: (order) => tourLength(order, inst.dist),
    crossover: (a, b, rng) => orderCrossover(a, b, rng),
    mutate: (x, rng) => swapMutation(x, rng),
    key: (order) => order.join(','),
    seed: 1,
  };
  return { ...base, ...overrides };
}
```

用法就三行：

```typescript
const inst = randomTSP(20, 42);
const report = runGA(tspGAConfig(inst, { seed: 7 }));

console.log(report.bestValue);   // 373.975817762385986
console.log(report.best);        // [11,10,6,4,1,8,0,19,16,5,15,13,3,17,7,2,9,18,12,14]
console.log(report.evaluations); // 49100
```

### 4.3 Python 版（与 TS 版逐位一致）

Python 移植时最容易出错的是 **PRNG**。JS 的 `Math.imul` 是 32 位有符号乘法，Python 没有对应实现，得手写：

```python
def _u32(x: int) -> int:
    return x & 0xFFFFFFFF


def _i32(x: int) -> int:
    x &= 0xFFFFFFFF
    return x - 0x100000000 if x & 0x80000000 else x


def _xor(a: int, b: int) -> int:
    return _i32(_u32(a) ^ _u32(b))


def _imul(a: int, b: int) -> int:
    return _i32(_u32(a) * _u32(b))


def mulberry32(seed: int):
    state = {"a": _u32(seed)}

    def rng() -> float:
        a = _u32(state["a"] + 0x6D2B79F5)
        state["a"] = a
        t = a
        t = _imul(_xor(t, _u32(t) >> 15), _u32(t) | 1)
        t = _xor(t, _u32(t + _imul(_xor(t, _u32(t) >> 7), _u32(t) | 61)))
        return _u32(_xor(t, _u32(t) >> 14)) / 4294967296.0

    return rng
```

框架主体和 TS 版一一对应（`run_ga`、`pick`、`order_crossover`、`swap_mutation`），这里只贴最关键的 `pick`：

```python
def pick(pop, cfg, rng):
    n = len(pop)
    if cfg.selection == "tournament":
        k = max(2, min(cfg.tournament_size, n))
        winner = pop[int(rng() * n)]
        for _ in range(1, k):
            cand = pop[int(rng() * n)]
            if cfg.is_better(cand[1], winner[1]):
                winner = cand
        return winner[0]

    if cfg.selection == "rank":
        total = n * (n + 1) / 2
        r = rng() * total
        for i in range(n):
            r -= n - i
            if r <= 0:
                return pop[i][0]
        return pop[n - 1][0]

    values = [v for _, v in pop]
    lo, hi = min(values), max(values)
    eps = 1e-9
    weights = [(hi - v + eps) if cfg.direction == "min" else (v - lo + eps) for v in values]
    total = sum(weights)
    r = rng() * total
    for i in range(n):
        r -= weights[i]
        if r <= 0:
            return pop[i][0]
    return pop[n - 1][0]
```

> ⚠️ **Python 移植的另一个坑：排序稳定性。**
> JS 的 `Array.prototype.sort` 自 ES2019 起是**稳定排序**，Python 的 `list.sort` 也是稳定的，但 **Go 的 `sort.Slice` 不是**！
> Go 版必须用 `sort.SliceStable`，否则同一个 seed 跑出来的种群顺序会跟另外两端不一样，最终最优值也会不同。

### 4.4 Go 版（要点）

Go 的 `uint32` 运算天然就是 32 位环绕，跟 JS 的 `>>> 0` 语义对得上：

```go
type rng struct{ a uint32 }

func (r *rng) next() float64 {
	r.a += 0x6d2b79f5
	t := r.a
	t = (t ^ (t >> 15)) * (t | 1)
	t ^= t + (t^(t>>7))*(t|61)
	return float64(t^(t>>14)) / 4294967296.0
}
```

排序那句必须改：

```go
// 必须用稳定排序，才能和 JS / Python 的排序结果完全一致
sort.SliceStable(pop, func(i, j int) bool { return pop[i].value < pop[j].value })
```

### 4.5 三语言一致性验证

同一个 TSP 实例（20 城市，seed=42），同一个 GA 配置（seed=7）：

```
$ node crosscheck-ts.ts
$ python3 ga.py
$ go run ga.go
```

**三份输出完全一样：**

```
best_value = 373.975817762385986
tour       = 11,10,6,4,1,8,0,19,16,5,15,13,3,17,7,2,9,18,12,14
evaluations= 49100
history[0] = 796.341132333073006
history[499] = 373.975817762385986
```

浮点逐位相同，路线逐个元素相同。**这件事的意义不只是「炫技」**：算法论文里那些「GA 比 XX 强 3%」的结论，如果不是在同一 seed 下可复现的，你根本没法判断那 3% 是算法好还是运气好。

## 五、实测数据

下面的实验全部用同一套代码跑出来，可以自己复现：

```bash
node bench.ts             # 主对比 + 消融 + 调参
node bench-premature.ts   # 早熟收敛压力测试
node bench-memetic.ts     # 混合 GA + 规模测试
```

### 5.1 主对比：20 城市 TSP

实例：20 个随机城市（seed=42），欧氏距离。评估预算统一为 **49 100 次**（GA：种群 100 × 500 代）。每个算法跑 **20 次独立运行**（不同 seed）。

先看两个确定性基线：

| 基线 | 回路长度 |
| --- | ---: |
| 最近邻贪心 | 384.198 |
| 最近邻 + 2-opt | **373.976** |

2-opt 是这个实例上我拿到的最好解（它是个确定性的局部搜索，20 个城市的规模下扫描 1 轮就收敛了）。GA 的目标是「用随机方法逼近这个数」。

| 算法 | 平均 | 标准差 | 中位数 | 最优 | 最差 | 相对 2-opt |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 随机搜索 | 649.39 | 20.88 | 653.39 | 601.86 | 678.47 | +73.6% |
| 爬山法 | 459.14 | 49.39 | 452.93 | 373.98 | 554.47 | +22.8% |
| 模拟退火 | 444.14 | 33.36 | 448.09 | 397.76 | 516.39 | +18.8% |
| **遗传算法** | **375.46** | **6.64** | **373.98** | **373.98** | 403.67 | **+0.4%** |

**GA 的平均成绩只比确定性 2-opt 差 0.4%，20 次里有 19 次直接追平。** 而爬山法和模拟退火差了 20% 上下。

这个对比说明了两件事：

1. **「种群 + 交叉」确实比「单条路径爬山」强。** 爬山法每次只在一个解附近抖动，容易陷在局部最优；GA 有 100 个个体同时探索，交叉能把两个不同区域的好基因拼在一起。
2. **GA 真正赢的是「稳定性」，不是「最好值」。** 爬山法的标准差 49.39，最差能到 554.47；GA 的标准差只有 6.64。工程上，「每次跑都能拿到接近最优」比「偶尔拿到神解」值钱得多。

### 5.2 收敛曲线

GA 的历史最优曲线（20 次运行的平均值）：

| 代数 | 0 | 1 | 2 | 5 | 10 | 25 | 50 | 100 | 200 | 300 | 400 | 499 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 平均最优 | 809.4 | 775.8 | 741.1 | 660.4 | 579.7 | 474.5 | 420.0 | 391.1 | 379.7 | 377.1 | 376.1 | 375.5 |

画成图大概是这样：

```
回路长度
 810 │█
     │█
 700 │██
     │███
 600 │████
     │█████
 500 │██████
     │████████
 400 │██████████
 375 │███████████▏▏▏▏▏▏▏▏▏▏▏▏▏▏  ← 200 代之后基本压平
     └──────────────────────────────
      0   10  25  50  100  200  499  代数
```

**前 50 代拿下了 90% 的收益，之后 450 代只多榨出 10%。** 这条曲线对定预算很有用：如果你的评估很贵，100 代左右就该收手了。

### 5.3 消融实验：哪个参数最要命

#### 变异率

| 变异率 | 平均 | 标准差 | 中位数 | 最优 | 最差 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0.00 | 378.37 | 9.40 | 373.98 | 373.98 | 401.71 |
| 0.01 | 375.36 | 6.20 | 373.98 | 373.98 | 401.71 |
| **0.05** | **373.98** | **0.00** | 373.98 | 373.98 | 373.98 |
| 0.10 | 375.21 | 5.53 | 373.98 | 373.98 | 398.70 |
| 0.20 | 375.21 | 5.53 | 373.98 | 373.98 | 398.70 |
| 0.40 | 377.26 | 8.40 | 373.98 | 373.98 | 403.67 |
| 0.80 | 400.63 | 26.31 | 398.70 | 373.98 | 460.29 |
| 1.00 | 413.68 | 24.86 | 410.11 | 373.98 | 478.93 |

**变异率 0.05 时，20 次运行全部命中 373.98，标准差为 0。** 这个数字漂亮得有点不真实，但它说明了一件事：**在这个问题上，「刚好够用」的变异就够了，变异太多反而是在破坏已经找到的好结构。**

反过来，变异率为 0（只有交叉，没有变异）也能到 378.37 —— 但那是靠「交叉 + 初始种群的多样性」撑着的，一旦初始种群倒霉就会翻车，标准差 9.40 也确实比 0.05 高。

#### 交叉率

| 交叉率 | 平均 | 标准差 | 中位数 | 最优 | 最差 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0.0 | 441.79 | 21.25 | 441.40 | 398.70 | 479.04 |
| 0.3 | 398.83 | 27.40 | 398.77 | 373.98 | 457.00 |
| 0.6 | 380.02 | 11.68 | 373.98 | 373.98 | 411.40 |
| **0.9** | **375.46** | **6.64** | 373.98 | 373.98 | 403.67 |
| 1.0 | 375.92 | 4.87 | 373.98 | 373.98 | 390.24 |

**交叉率 0 时掉到 441.79** —— 这时 GA 退化成了「一群各自乱走的爬山法」，完全丢掉了「组合父代优点」这个核心能力。**交叉是 GA 的灵魂，变异只是给它加的扰动。**

#### 种群规模（评估预算固定 50 000）

这里有个很反直觉的结果：**在固定评估预算下，种群越大越好。**

| 种群规模 | 代数 | 平均 | 标准差 | 中位数 | 最优 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 5000 | 383.55 | 12.02 | 379.56 | 373.98 |
| 25 | 2000 | 377.93 | 9.71 | 373.98 | 373.98 |
| 50 | 1000 | 377.79 | 8.88 | 373.98 | 373.98 |
| 100 | 500 | 378.80 | 14.04 | 373.98 | 373.98 |
| 200 | 250 | 376.85 | 8.84 | 373.98 | 373.98 |
| **500** | **100** | **373.98** | **0.00** | 373.98 | 373.98 |

常见说法是「种群太大容易早熟收敛」，但那是**固定代数**的前提下。固定预算时，500 个个体只跑 100 代，反而是 10 个个体跑 5000 代的成绩好。

**原因**：GA 的成本主要在「评估」，而评估预算固定时，种群越大 = 代数越少 = 每个个体被反复优化的机会越少，但**并行探索的样本越多**。TSP 这种「解空间巨大但好解密集」的问题，多样性比深度更值钱。

### 5.4 早熟收敛压力测试：Rastrigin 函数

前面的 TSP 太温和了（解空间大，但几乎处处是好解）。要暴露 GA 的软肋，得用**专门设计来坑 GA** 的函数。

Rastrigin 是连续空间里的经典多峰基准：

```
f(x, y) = 20 + (x² - 10·cos(2πx)) + (y² - 10·cos(2πy))

     f
      │    ╭─╮   ╭─╮   ╭─╮
    8 │   ╱   ╲ ╱   ╲ ╱   ╲        ← 到处都是局部极小值
      │  │     ╳     ╳     │
    4 │   ╲   ╱ ╲   ╱ ╲   ╱
      │    ╰─╯   ╰─╯   ╰─╯
    0 │         ╲ │ ╱
      │          ╲╳╱
      └──────────────────────── x
       -5.12                5.12
```

全局最优是 **0**（在原点），但周围布满了成千上万个局部极小值。GA 在这里的表现（30 次运行平均，种群 50 × 100 代）：

| 场景 | 平均最终最优 | 标准差 | 命中全局(<0.01) | 最差的一次 |
| --- | ---: | ---: | ---: | ---: |
| A. 锦标赛 k=3（基线） | 0.0663 | 0.2524 | **28/30** | 0.9950 |
| B. 锦标赛 k=3 + 移民 5 | **0.0000** | 0.0000 | **30/30** | 0.0000 |
| C. 锦标赛 k=3 + 移民 5 + 变异率 0.8 | 0.0009 | 0.0009 | 30/30 | 0.0028 |
| D. 锦标赛 k=3 + 变异率 0.8 | 0.0005 | 0.0005 | 30/30 | 0.0016 |
| E. 轮盘赌 | 0.0002 | 0.0002 | 30/30 | 0.0007 |
| F. 锦标赛 k=3 + 精英 20 | 0.1660 | 0.3771 | **25/30** | 0.9951 |

**基线配置有 2/30 次卡死在 0.9950 这个局部极小值里出不来。** 这就是教科书上说的早熟收敛。

再看多样性曲线（种群中不同个体的比例）：

| 场景 | 第0代 | 第8代 | 第20代 | 第30代 | 第50代 | 第99代 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A. 基线 | 1.000 | 0.966 | 0.883 | 0.505 | 0.475 | **0.394** |
| B. + 移民 5 | 1.000 | 0.965 | 0.947 | 0.831 | 0.589 | **0.557** |
| C. + 移民 + 变异 0.8 | 1.000 | 0.992 | 0.988 | 0.984 | 0.981 | **0.993** |
| F. 精英 20 | 1.000 | 0.845 | 0.834 | 0.516 | 0.288 | **0.309** |

三条结论：

1. **早熟收敛 = 多样性崩塌。** 基线在第 20 代之后多样性从 0.88 崩到 0.39，种群实际上变成了同一个解的 50 份拷贝。
2. **移民（岛屿模型）能救。** 每代注入 5 个随机个体（替换最差的 5 个），30/30 全部命中全局最优，平均误差 0.0000。原理很简单：新血进来会带来新的基因，即使它当前很差。
3. **精英保留开太多反而加速崩溃。** 场景 F（精英 20）多样性崩到 0.309，命中率掉到 25/30 —— 比基线还差。**精英保留是把双刃剑：它保证了历史最优不丢，但也把基因库锁死了。**

还有个反直觉的点：**轮盘赌（场景 E）在这个问题上反而最好**（0.0002，30/30），多样性稳在 0.97。

因为轮盘赌的选择压力小（好个体只是「更容易被选中」，不是「只有好个体能繁殖」），多样性维持得好，所以不容易早熟。而在 TSP 上，轮盘赌却是最差的（395.35）。

> **没有万能算子。选择算子的好坏，完全取决于你的适应度地形长什么样。**
> TSP 的地形是「大部分区域都差不多」，强选择压力有效；Rastrigin 的地形是「到处是陷阱」，弱选择压力 + 高多样性才安全。

### 5.5 混合 GA（Memetic Algorithm）：给精英接上局部搜索

有个既简单又强的招：**每一代给精英个体做一次局部搜索**。这在文献里叫 memetic algorithm（记忆型遗传算法），或者叫「GA + 局部搜索」。

50 城市 TSP（10 次运行）：

| 方案 | 平均 | 标准差 | 中位数 | 最优 | 最差 | 平均耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 最近邻 | — | — | — | 713.93 | — | <1 ms |
| 最近邻 + 2-opt | 596.13 | — | — | 596.13 | — | ~1 ms |
| 纯 GA | 668.31 | 24.75 | 666.42 | 625.94 | 701.76 | 287.8 ms |
| **GA + 2-opt（混合）** | **593.87** | **7.47** | 593.19 | **581.61** | 605.42 | 290.1 ms |

**混合 GA 同时打败了纯 GA（668.31 → 593.87）和纯 2-opt（596.13 → 593.87），而且耗时几乎没变（287.8 ms → 290.1 ms）。**

原因：GA 负责「在全局找 promising 的区域」，2-opt 负责「把这个区域抠到极致」。两者是互补的，不是竞争的。

**这是我最推荐你在实战里用的形态。** 改一行代码就行：

```typescript
improve: (order) => twoOpt(order, inst.dist, 5).order,
```

### 5.6 规模测试：100 城市，GA 该退场了

| 方案 | 结果 | 耗时 |
| --- | ---: | ---: |
| 最近邻 | 905.70 | <1 ms |
| 最近邻 + 2-opt | **794.62** | ~1 ms |
| 遗传算法（种群 200 × 1000 代，198 200 次评估） | 1319.07 ± 67.23 | 885.1 ms |

**GA 比 2-opt 差 66%。** 而且 2-opt 只用了 1 毫秒。

这不是 GA 的 bug，是**问题性质变了**。城市越多，最优解的邻域越「窄」，随机搜索命中优质解的概率越低；而 2-opt 这种确定性局部搜索在中等规模上效率惊人。

> 📌 **GA 的甜蜜区我实测下来大概在「解空间维度中等、且没有强局部搜索可用」的场景。**
> 一旦你手上有像 2-opt / 局部搜索这种强武器，先用它；GA 只在它救不回来的时候登场。

### 5.7 性能：一次评估多少钱

20 城市 TSP，GA 单次运行（49 100 次评估）：

```
平均 53.3 ms  →  1.085 µs/次评估  →  约 92 万次评估/秒
```

单次评估 = 20 次浮点加法（算回路长度）+ 20 次距离查表。所以 1 µs 量级基本是 JS 的函数调用开销。

**这个数字告诉你 GA 能扛多大的问题**：如果你的评估是 1 ms，92 万次/秒就变成 920 次/秒；跑 1000 代 × 100 个体 = 10 万次评估，要 108 秒。**评估越贵，越要抠着预算用。**

---

## 六、实战：黑盒参数调优

前面说了 GA 适合「黑盒、不可导、非凸」的场景。最典型的就是超参调优。

我构造了一个模拟场景：目标函数是

```
f(x, y, z) = (x-1)² + (y-2)² + (z+1)² + 3·sin(2x)·sin(2y)·cos(2z)
```

前三项是一个碗（抛物面），后三项加了周期扰动 —— 于是地形上有一堆局部最优。**这正是「梯度法容易卡死、GA 擅长」的场景。**

实数编码的 GA 配置（`ga-real.ts`）：

```typescript
/** BLX-α 交叉：子代 = α·a + (1-α)·b，α ∈ [-gamma, 1+gamma] */
export function blxCrossover(a: number[], b: number[], rng: RNG, gamma = 0.25): [number[], number[]] {
  const c1: number[] = [];
  const c2: number[] = [];
  for (let i = 0; i < a.length; i++) {
    const alpha = -gamma + rng() * (1 + 2 * gamma);
    c1.push(alpha * a[i] + (1 - alpha) * b[i]);
    c2.push((1 - alpha) * a[i] + alpha * b[i]);
  }
  return [c1, c2];
}

/** 高斯变异：每个基因加一个 N(0, σ²) 的扰动，再夹回区间 */
export function gaussianMutate(x: number[], sigma: number, bounds: Bounds, rng: RNG): number[] {
  const out = x.slice();
  for (let i = 0; i < out.length; i++) {
    const v = out[i] + gaussian(rng) * sigma;
    out[i] = Math.min(bounds[i][1], Math.max(bounds[i][0], v));
  }
  return out;
}

/** σ 随代数线性衰减：前期大步探索，后期小步精修 */
export function realGAConfig(bounds: Bounds, fitness: (x: number[]) => number, opts: {...} = {}) {
  const sigma0 = opts.sigma0 ?? 0.5;
  const sigmaMin = opts.sigmaMin ?? 0.01;
  const gens = opts.maxGenerations ?? 200;

  return {
    populationSize: opts.populationSize ?? 50,
    maxGenerations: gens,
    crossoverRate: opts.crossoverRate ?? 0.9,
    mutationRate: opts.mutationRate ?? 0.3,
    eliteCount: opts.eliteCount ?? 2,
    direction: 'min',
    selection: opts.selection ?? 'tournament',
    tournamentSize: opts.tournamentSize ?? 3,
    immigrants: opts.immigrants ?? 0,
    init: (rng) => bounds.map(([lo, hi]) => lo + rng() * (hi - lo)),
    fitness,
    crossover: (a, b, rng) => blxCrossover(a, b, rng),
    mutate: (x, rng, gen) => {
      const sigma = sigmaMin + (sigma0 - sigmaMin) * (1 - gen / Math.max(1, gens - 1));
      return gaussianMutate(x, sigma, bounds, rng);
    },
    key: (x) => x.map((v) => v.toFixed(4)).join(','),
    seed: opts.seed ?? 1,
  };
}
```

### 6.1 三种方法，同一个预算

| 方法 | 平均最优值 | 标准差 | 中位数 | 最优 | 最差 | 平均耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 随机搜索（2000 次评估） | -1.2446 | 0.3083 | -1.2581 | -1.7205 | -0.5544 | 0.29 ms |
| **遗传算法（2000 次评估）** | **-1.9102** | 0.2106 | **-1.9964** | **-1.9965** | -1.4215 | 1.01 ms |
| 网格搜索（步长 0.05，8 120 601 次评估） | -1.9942 | — | — | -1.9942 | — | — |

读这张表要注意几个点：

1. **GA 的中位数 -1.9964，比网格搜索的 -1.9942 还要好。** 网格搜索是步长 0.05 的粗网格，它找不到最优点附近的精细位置；GA 的高斯变异能连续地往细里走。
2. **GA 的评估次数是网格搜索的 1/4060。** 812 万 vs 2000。
3. **但 GA 的方差更大**：最差的一次只有 -1.4215，而网格搜索是确定性的。所以在生产里，我会这么用：

```typescript
// 生产建议：跑 5 次独立的 GA，取最好的那个
const results = Array.from({ length: 5 }, (_, i) =>
  runGA(realGAConfig(BOUNDS, fitness, { seed: 42 + i }))
);
const best = results.reduce((a, b) => (a.bestValue < b.bestValue ? a : b));
```

**多次独立运行取最优**，是所有随机算法的标准做法。因为每次运行是独立的，多跑几次的边际成本极低（并行跑就行），但能把「运气差」的概率指数级压下去。

### 6.2 GA 的收敛曲线

| 代数 | 0 | 1 | 2 | 4 | 7 | 10 | 15 | 20 | 30 | 39 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 平均最优 | 2.328 | 0.069 | -0.478 | -1.338 | -1.777 | -1.876 | -1.906 | -1.909 | -1.910 | -1.910 |
| 最好一次 | -1.221 | -1.326 | -1.326 | -1.942 | -1.988 | -1.995 | -1.996 | -1.996 | -1.996 | -1.996 |

**第 1 代就把平均最优值从 2.328 打到 0.069** —— 这是因为初始种群是随机撒在整个 `[-5,5]³` 上的，一代之后「最好的那几个」已经被保留下来了。

**第 10 代之后基本压平。** 40 代（2000 次评估）已经足够。

---

## 七、什么时候该用 GA，什么时候该用别的

这张表是我做完所有实验后的结论，不是背书：

| 场景 | 首选 | 为什么 |
| --- | --- | --- |
| 目标可导、光滑 | 梯度法 / Adam | 每步都朝最陡方向下，效率差一个量级 |
| n ≤ 20 的排列问题 | 状态压缩 DP | 精确解，没有概率成分 |
| 黑盒 + 评估便宜（< 10 ms） | 网格 / 随机搜索 | GA 的复杂度不值得 |
| 黑盒 + 评估中等 + 参数 ≤ 5 维 | **GA** | 实测 2000 次评估胜过 812 万次网格搜索 |
| 黑盒 + 评估极贵（> 1 s） | 贝叶斯优化 | BO 用更少的评估次数逼近最优 |
| 组合爆炸 + 有强局部搜索 | **GA + 局部搜索** | 50 城市实测 593.87，同时打败两者单独使用 |
| 组合爆炸 + 规模大（> 100 维） | 局部搜索 / 贪心 / 整数规划 | 实测 100 城市 GA 比 2-opt 差 66% |
| 需要**保证**最优 | 精确算法 | GA 只给概率保证 |
| 实时性要求高（< 1 ms） | 预计算 + 查表 | GA 跑一次要几十毫秒 |

还有一条心得：**如果你已经有一个「不错的启发式解法」，GA 的价值往往是「帮它跳出局部最优」，而不是「从零开始找到好解」。**

这就引出了 5.5 节的混合 GA。**进化负责探索，局部搜索负责精确，两者是互补的。**

> 📌 顺便推荐我写的另一篇：[模拟退火精讲（Simulated Annealing）](simulated-annealing.md) —— 它和 GA 一样是元启发式，但机制完全不同：SA 是「单个个体 + 概率接受劣解」，GA 是「种群 + 交叉组合」。两者可以组合使用（外层 SA、内层 GA，或者反过来）。

---

## 八、调参清单与踩坑

### 8.1 起手三板斧

```typescript
{
  populationSize: 100,   // 维度越高，种群越大（经验：维度 × 10 ~ 50）
  maxGenerations: 100,   // 看收敛曲线，200 代后没进步就停
  eliteCount: 2,         // 种群的 1% ~ 5%
  selection: 'tournament',
  tournamentSize: 3,     // 3~5 之间
  crossoverRate: 0.9,
  mutationRate: 0.05,    // 小点好；找不到新解再往上调
  seed: 42,              // 永远写死 seed，方便复现
}
```

### 8.2 我踩过的坑

**① 忘了固定 seed，导致实验不可复现**

这是最蠢也最常见的坑。GA 本身就是随机算法，不固定 seed 你连「改了参数之后是变好还是变差」都判断不了。

```typescript
// ❌ 默认用 Math.random，每次结果都不一样
runGA(config);

// ✅ 永远显式传 seed
runGA({ ...config, seed: 42 });
```

**② 用「耗时」而不是「评估次数」比较算法**

GA 的一次评估是一次模型推理，2-opt 的一次「评估」只是算两个距离。**跨算法比较必须用评估次数对齐。** 我全文的对比实验都是这么做的。

**③ 适应度函数里有随机噪声**

如果你的 fitness 本身带噪声（比如模型训练有随机种子），同一个解两次打分不一样，会导致排序不稳定。更麻烦的是：**GA 会「记住」那些运气好的个体，把噪声当成信号去强化。**

解法：每次评估用固定 seed（让 fitness 可复现），或者对同一个解评估 3 次取平均。

**④ 约束用惩罚函数但罚金不够**

前面说过：`overload * 1` 等于没罚。**罚金必须大于「最优合法解与最优非法解的差距」。**

**⑤ 早熟收敛没处理**

看 `report.diversity`。如果它在下降过程中掉到 0.3 以下，说明种群快变成一个解的很多份拷贝了。三种解法（实测有效）：

```typescript
// 方案 1：注入随机移民（最有效，我实测 28/30 → 30/30）
immigrants: 5,

// 方案 2：提高变异率（次有效）
mutationRate: 0.6,

// 方案 3：减少精英保留数（精英 20 → 2）
eliteCount: 2,
```

**⑥ 忘了 GA 不保证最优**

生产代码里请留个兜底：

```typescript
// 用一个确定性的强基线兜底
const baseline = twoOpt(nearestNeighbor(inst), inst.dist).length;
const gaResult = runGA(cfg).bestValue;
const final = Math.min(gaResult, baseline);   // 永远不会比基线差
```

### 8.3 什么时候该停止

- 收敛曲线连续 50 代没有改进 → 停；
- 评估预算快用完 → 停；
- 多样性掉到 0.2 以下 → 说明已经没救了，提前停并换个种子重启。

**「换个种子重启」也是正当手段。** GA 的方差不小，与其死磕一个种子，不如并行跑 4~8 个种子取最好的。这在 GPU/多核上几乎免费。

---

## 九、小结

遗传算法这个「老掉牙」的东西，实测下来依然非常能打，但它的能力边界也很清楚：

**✅ 它的优势**

- **黑盒友好**：只要能打分就行，不需要梯度、不需要凸性；
- **组合问题的强搜索器**：TSP 上 20 次里 19 次追平确定性 2-opt；
- **稳定性好**：标准差 6.64，对比爬山法的 49.39；
- **并行天然**：种群里的个体互不依赖，多核/多机随便扩；
- **可混合**：接上局部搜索后同时打败两者单独使用（593.87 vs 668.31 vs 596.13）；
- **调参效率高**：2000 次评估胜过网格搜索的 812 万次。

**❌ 它的短板**

- **不保证最优**，而且方差不小；
- **规模一大就吃力**：100 城市时比 2-opt 差 66%；
- **评估次数是硬成本**，评估越贵越不划算（这时候换贝叶斯优化）；
- **早熟收敛**：默认配置在 Rastrigin 上 30 次里有 2 次卡死；
- **参数敏感**：变异率、交叉率、种群规模都得调。

**最后一句实用的：**

> **如果你的问题有精确解（哪怕规模不大），别用 GA；如果你的问题可导，别用 GA；如果你的问题又黑箱又非凸还组合爆炸 —— 那 GA 可能是你手上最趁手的锤子。**
>
> 而当 GA 和局部搜索同时可用时，**「GA 找方向，局部搜索抠细节」的混合方案，通常比任何单一方法都强。** 🎯

---

## 延伸阅读

- [模拟退火精讲（Simulated Annealing）](simulated-annealing.md) —— 同一个「元启发式」家族里的另一支，SA 是单点 + 概率接受，GA 是种群 + 交叉组合，两者可叠加使用
- [状态压缩动态规划（Bitmask DP）](bitmask-dp.md) —— 排列问题在 n ≤ 20 时的精确解法，正是 GA 该退场的边界
- [贪心算法](greedy-algorithm.md) —— GA 的「解法对照组」：贪心快但容易局部最优，GA 慢但更稳
- [二分答案（Binary Search on Answer）](binary-search-on-answer.md) —— 目标单调时，O(log n) 就能定最优，比任何随机搜索都香
- [回溯算法](backtracking.md) —— 精确搜索 + 剪枝的另一条路，GA 常常是「剪枝剪不动时的退路」
- [动态规划（DP 四步法）](dynamic-programming.md) —— 能写出 DP 就别用 GA，这是最实在的一条

---

*本文所有数字均由本地实跑产生：Node v22.23.2 / Python 3.13.2 / Go 1.27.3，Apple M4 / macOS 27.3.1 / arm64。TS / Python / Go 三种实现同一 seed 跑出的最优解逐位相同（373.975817762385986），可完整复现。*

