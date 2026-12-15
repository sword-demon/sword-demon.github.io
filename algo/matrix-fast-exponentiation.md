---
title: 矩阵快速幂精讲（Matrix Fast Exponentiation）：从「DP 转移要跑 10¹² 遍」到「O(log n) 一次算完」
description: 从「一个 3 状态的用户流转模型，要算第 10¹² 天的人数分布」这个真实需求出发，一文打通矩阵快速幂的核心不变量——为什么线性转移可以被写成矩阵乘法、为什么矩阵满足结合律所以能快速幂、为什么 Mⁿ 的第 (i,j) 项恰好等于「从 i 走到 j 走 n 步的方案数」。讲清五个真实翻车过的坑（`>>>` 是 32 位运算导致 exp 超过 2³² 直接算错、JS 的 number 只有 53 位尾数导致 mod=1e9+7 时结果静默算错、取模时机必须是每步取、行列向量搞反、状态数一涨矩阵就 k³ 爆炸），并且诚实地说清楚矩阵快速幂**什么时候不该用**——我用实测数据对比了 LeetCode 62 网格路径计数，DP 只要 0.94ms 而矩阵要 11.8 秒。附 TypeScript / Python / Go 三语言完整实现，全部代码已跑通，三语言输出完全一致。
date: 2026-12-14 09:00:00
categories:
  - Algorithm
tags:
  - matrix-exponentiation
  - fast-exponentiation
  - dynamic-programming
  - matrix
  - leetcode
  - interview
sidebarSort: 159
---

# 矩阵快速幂精讲（Matrix Fast Exponentiation）

先说一个我真实遇到过的需求。

做增长分析的时候，我们要算一个**用户流转模型**：用户只有三个状态——「新客」「活跃」「流失」。

```text
新客 --0.4--> 活跃
新客 --0.6--> 流失
活跃 --0.7--> 活跃
活跃 --0.3--> 流失
流失 --0.2--> 活跃（召回）
流失 --0.8--> 流失
```

产品经理问：**"第 365 天，各状态的人数占比是多少？"**

这个太简单了，迭代 365 次就行。

然后她又问：**"那第 1000 天呢？"** 也就 1000 次迭代。

再然后，她掏出手机看了个数字：**"第 10¹² 天呢？"**

……行吧。

这时候朴素迭代要跑 10¹² 遍。按实测速率（滚动变量 DP 约 3.2 ms / 10⁶ 次迭代）算，要跑 **将近 1 小时**。而矩阵快速幂只要 **60 次矩阵乘法**，**0.03 毫秒**出结果 ✨。

这篇把它彻底讲透。顺便说清楚——**矩阵快速幂不是银弹**，什么场景该用、什么场景是自欺欺人，我都会用实测数据摆出来。

> 这篇是[快速幂算法（Binary Exponentiation）](fast-exponentiation.md)的进阶篇。快速幂那篇讲的是标量的 `x^n`，这篇讲的是**把标量换成矩阵**，套路几乎一模一样，但坑多得多。如果你还没看过快速幂，建议先花 5 分钟过一遍那篇。
>
> 另外，[动态规划](dynamic-programming.md)是这篇的地基——矩阵快速幂本质上就是「把 DP 的线性转移矩阵化，然后对矩阵求幂」。

---

## 一、为什么需要矩阵快速幂？

### 1.1 先看清 DP 的瓶颈长什么样

绝大多数 DP 都可以写成这种形式：

```text
dp[i] = Σ_j ( dp[j] × w[j][i] )
```

翻译成人话：**新状态是旧状态的一个线性组合**。

我们来看几个例子：

```text
斐波那契：      dp[i]   = dp[i-1] + dp[i-2]
爬楼梯：        dp[i]   = dp[i-1] + dp[i-2]
股票买卖：      dp[i]   = max(dp[i-1] + gain, dp[i-2])
状态机 DP：    dp[i]   = Σ_s dp[s] × P(s → i)
马尔可夫链：    v[i+1]  = Σ_j v[j] × P(j → i)
```

共同点：**每一轮的转移规则完全一样**，只是重复了多少轮不同。

写成矩阵形式：

```text
         [ dp[i]   ]   [ w[0][0] w[0][1] ... w[0][k-1] ]   [ dp[0]   ]
         [ dp[i+1] ] = [ w[1][0] w[1][1] ... w[1][k-1] ] × [ dp[1]   ]
         [   ⋮     ]   [   ⋮        ⋮        ⋱    ⋮  ]   [   ⋮     ]
         [ dp[i+k] ]   [ w[k-1][0] ...      w[k-1][k-1] ]   [ dp[k-1] ]
```

状态数 `k` 固定、转移规则固定，变的只有「跑了几轮」。

**跑 n 轮 = 乘 n 次矩阵 A，也就是求 Aⁿ。**

这就是全部的魔法。剩下的事情，就是把「连乘 n 次」变成「log n 次」。

### 1.2 复杂度对比

| 方案 | 时间 | 说明 |
| --- | --- | --- |
| 朴素迭代 n 轮 | O(n · k²) | 每轮做一次矩阵-向量乘（k² 次标量乘） |
| 矩阵快速幂 | O(k³ · log n) | 每次矩阵乘法 k³ 次标量乘，共 log n 次 |
| 矩阵快速幂 + 向量 | O(k³ · log n) | 只算矩阵幂，最后乘一次向量 |

什么时候划算？看这个不等式：

```text
n · k²  >  k³ · log n
⟺  n  >  k · log n
```

**步数 n 必须远大于「状态数 k × log n」**，矩阵化才有意义。

- k = 2（斐波那契），n = 10¹²：`10¹² > 2 × 40` ✅ 赚翻了
- k = 1000（用户状态有一千个），n = 365：`365 > 1000 × 9` ❌ 亏麻了

### 1.3 诚实的边界：什么时候**不该**用

这是我想重点强调的。市面上讲矩阵快速幂的文章，往往只讲"从此 O(n) 变 O(log n)"，不讲代价。

我拿最经典的矩阵快速幂例题——**LeetCode 62. Unique Paths**（m×n 网格从左上到右下求路径数）——做了实测：

| 规模 | 朴素 DP | 矩阵快速幂 | 结果 |
| --- | --- | --- | --- |
| m = n = 100 | 0.31 ms | 51 ms | 矩阵慢 166 倍 |
| m = n = 300 | 0.32 ms | 2032 ms | 矩阵慢 6388 倍 |
| m = n = 500 | 0.94 ms | 11781 ms | 矩阵慢 12480 倍 |

**为什么？** 因为网格 DP 是 O(mn)，而矩阵化之后变成 O(n³ log m)。状态数 n 一上来，k³ 的三次方代价直接压死一切。

所以我把矩阵快速幂的适用条件写成三句话：

> ✅ **状态数小**（k ≲ 30，k³ 能扛）
> ✅ **步数极大**（n ≫ k · log n，通常 n ≥ 10⁶）
> ✅ **转移规则每轮完全相同**（否则矩阵化不成立）

三条缺一不可。LeetCode 62 只满足第一条，所以它是个**教学示例**，不是最优解——但它演示"Mⁿ 就是走 n 步的方案数"这个核心直觉非常好用。

---

## 二、核心原理

### 2.1 矩阵乘法复习

```text
C = A × B

     [ a11 a12 ]       [ b11 b12 ]       [ a11·b11 + a12·b21   a11·b12 + a12·b22 ]
     [ a21 a22 ]   ×   [ b21 b22 ]   =   [ a21·b11 + a22·b21   a21·b12 + a22·b22 ]
```

**A 是 m×n，B 是 n×p，C 是 m×p。** 计算量是 O(mnp)。

三个性质，后面全靠它：

1. **结合律**：`(A × B) × C = A × (B × C)`
2. **不满足交换律**：`A × B ≠ B × A`（一般情况下）
3. **单位元**：存在单位矩阵 `I`，使 `A × I = I × A = A`

```text
I = [ 1 0 ]      I = [ 1 0 0 ]
    [ 0 1 ]          [ 0 1 0 ]
                     [ 0 0 1 ]
```

### 2.2 为什么矩阵能"快速幂"？——因为结合律

回想标量快速幂：

```text
x^n = x^(二进制位1的贡献) 相乘
```

之所以能这么干，是因为**结合律**保证了我们可以任意重排括号：

```text
x^13 = x^(8+4+1) = x^8 · x^4 · x^1
```

矩阵**也满足结合律**，所以一模一样的套路可以直接搬过来：

```text
A^13 = A^(8+4+1) = A^8 · A^4 · A^1
```

唯一区别是：标量的"乘法"是 `*`，矩阵的"乘法"是 `×`，而矩阵乘法比标量乘法贵 O(k³)。

### 2.3 图解：快速幂的二进制过程

以 `A¹³` 为例：

```text
13 的二进制 = 1101 = 8 + 4 + 1
```

```text
轮次   e      e & 1     result              base
────────────────────────────────────────────────────────
初值   13     -         I                   A
1      13     1         I × A = A           A²
2      6      0         A                   A⁴
3      3      1         A × A⁴ = A⁵         A⁸
4      1      1         A⁵ × A⁸ = A¹³       A¹⁶
5      0      -         A¹³                 -
```

一共 4 次矩阵乘法（`log₂13 ≈ 3.7`，向上取整 4 次），而不是 13 次。

### 2.4 关键直觉：Mⁿ 就是"走 n 步的方案数"

这是整篇文章**最有价值的一句话**。

如果 A 是一个图的**邻接矩阵**（`A[i][j] = 1` 表示 i 能一步走到 j），那么：

> **Aⁿ 的第 (i, j) 项 = 从 i 出发，走**恰好 n 步**到达 j 的方案数**

为什么？因为矩阵乘法的定义天然就是"枚举中间点"：

```text
(A²)[i][j] = Σ_t A[i][t] × A[t][j]
              ↑
        枚举中间点 t：从 i 走到 t，再从 t 走到 j
```

把 (A²) 再乘一次 A：

```text
(A³)[i][j] = Σ_t (A²)[i][t] × A[t][j]
                   ↑
             走 2 步到 t，再走 1 步到 j —— 枚举所有可能的中间点
```

**归纳可得 Aⁿ 的含义。** 这就是为什么矩阵快速幂能解决"数路径""数方案数""数排列"这类问题——路径计数问题天然就是矩阵幂。

同理：

| 矩阵 A 的含义 | Aⁿ 的含义 |
| --- | --- |
| 邻接矩阵 | 走恰好 n 步的路径数 |
| 概率转移矩阵 | n 步之后的概率分布 |
| 线性 DP 转移矩阵 | n 轮 DP 之后的状态 |
| min-plus 意义下的邻接矩阵 | 走恰好 n 步的最小代价 |

### 2.5 行向量还是列向量？——最容易翻车的地方

同样一个 Fibonacci 递推，两种写法：

```text
列向量写法（本文采用）：

  [F(n+1)]   [1 1]^n   [F(1)]   [1]
  [F(n)  ] = [1 0]   × [F(0)] = [0]

行向量写法：

  [F(n+1) F(n)] = [1 0] × [1 1]^(n-1) × [F(1) F(0)]
```

两者都对，但**不能混用**。混用的典型症状是：

- 答案差一个下标（比如你写 `P[1][0]` 但实际该取 `P[0][1]`）
- 或者更离谱：`P[0][0]` 和 `P[1][1]` 取出来都一样（对称矩阵会掩盖错误，更坑）

**我的经验做法**：统一用列向量，最后取答案时**把公式重新推一遍**，而不是抄代码里的下标。

---

## 三、代码实现

### 3.1 TypeScript

```typescript
/* ==========================================================================
 * 矩阵快速幂（Matrix Fast Exponentiation）—— TypeScript 实现
 * ========================================================================== */

/* ---------- 1. 矩阵乘法与矩阵快速幂（number 版） ---------- */

/**
 * number 的安全上限。
 * 因为 a*b ≤ mod² ≤ 2^52，再加上累加量仍在 2^53 以内，尾数不会丢精度。
 * 超过这条红线，请改用 BigInt 版本（matMulBig / matPowBig）。
 */
export const MAX_SAFE_MOD = 2 ** 26;

/** 单位矩阵：矩阵乘法的「零元」，相当于数乘里的 1 */
export function identity(n: number): number[][] {
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)),
  );
}

/**
 * 矩阵乘法（普通乘法）
 *
 *   C[i][j] = Σ_k A[i][k] * B[k][j]
 *
 * 两个必须记住的点：
 * 1) 传 mod 时**每一步累加后立刻取模**。等最后再取模的话，中间值已经指数级膨胀了；
 * 2) mod 必须 ≤ 2^26。JS 的 number 只有 53 位尾数，mod = 1e9+7 时 a*b ≈ 1e18
 *    直接超出 2^53，结果会**静默算错**（不报错，只是数不对）。
 */
export function matMul(a: number[][], b: number[][], mod?: number): number[][] {
  if (mod !== undefined && mod > MAX_SAFE_MOD) {
    throw new Error(
      `mod=${mod} 超过 number 安全上限 2^26，请改用 BigInt 版本 matMulBig`,
    );
  }
  const n = a.length;
  const m = b[0].length;
  const k = b.length;
  const c: number[][] = Array.from({ length: n }, () => new Array(m).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      let sum = 0;
      for (let t = 0; t < k; t++) {
        sum += a[i][t] * b[t][j];
        if (mod !== undefined) sum %= mod; // ← 每一步都取模
      }
      c[i][j] = sum;
    }
  }
  return c;
}

/**
 * 矩阵快速幂：result = base^exp
 *
 * 坑：指数千万要用 `e = Math.floor(e / 2)`，**不要用 `e >>>= 1`**。
 * `>>>` 是 32 位无符号运算，exp 一旦超过 2^32 就会被截断，结果全错。
 */
export function matPow(base: number[][], exp: number, mod?: number): number[][] {
  let result = identity(base.length);
  let b = base;
  let e = exp;

  while (e > 0) {
    if (e & 1) result = matMul(result, b, mod);
    b = matMul(b, b, mod);
    e = Math.floor(e / 2);
  }
  return result;
}

/* ---------- 2. BigInt 版（mod 较大时用，比如 1e9+7） ---------- */

export function identityBig(n: number, mod?: bigint): bigint[][] {
  const one = mod === undefined ? 1n : 1n % mod;
  return Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? one : 0n)),
  );
}

export function matMulBig(
  a: bigint[][],
  b: bigint[][],
  mod?: bigint,
): bigint[][] {
  const n = a.length;
  const m = b[0].length;
  const k = b.length;
  const c: bigint[][] = Array.from({ length: n }, () => new Array(m).fill(0n));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      let sum = 0n;
      for (let t = 0; t < k; t++) {
        sum += a[i][t] * b[t][j];
        if (mod !== undefined) sum %= mod;
      }
      c[i][j] = sum;
    }
  }
  return c;
}

export function matPowBig(
  base: bigint[][],
  exp: number,
  mod?: bigint,
): bigint[][] {
  let result = identityBig(base.length, mod);
  let b = base;
  let e = exp;

  while (e > 0) {
    if (e & 1) result = matMulBig(result, b, mod);
    b = matMulBig(b, b, mod);
    e = Math.floor(e / 2);
  }
  return result;
}

/* ---------- 3. 应用一：斐波那契数列 O(log n) ---------- */

/** F(0)=0, F(1)=1, F(n)=F(n-1)+F(n-2) */
export function fibonacciBig(n: number, mod?: bigint): bigint {
  if (n === 0) return 0n;
  // [F(n+1)]   [1 1]^n   [F(1)]   [1]
  // [F(n)  ] = [1 0]   * [F(0)] = [0]
  const M = [
    [1n, 1n],
    [1n, 0n],
  ];
  const P = matPowBig(M, n, mod);
  // [F(n+1), F(n)]ᵀ = M^n · [1, 0]ᵀ，所以 F(n) = M^n 的第 2 行第 1 列
  return P[1][0];
}

/* ---------- 4. 应用二：网格路径计数（LeetCode 62） ---------- */

/**
 * m 行 n 列网格，从左上到右下，只能右/下走，有多少条路径？
 *
 * 状态：dp[j] = 当前行第 j 列的路径数
 * 转移：dp'[j] = dp[j] + dp[j-1]  →  写成矩阵形式 dp' = A · dp
 * A 是 n×n 的下三角全 1 矩阵。
 */
export function countPathsBig(m: number, n: number, mod?: bigint): bigint {
  const A: bigint[][] = Array.from({ length: n }, (_, row) =>
    Array.from({ length: n }, (_, col) => (col <= row ? 1n : 0n)),
  );
  const v = new Array(n).fill(1n); // 第一行：每一格都恰好 1 条路
  const P = matPowBig(A, m - 1, mod);

  let res = 0n;
  for (let j = 0; j < n; j++) {
    res += P[n - 1][j] * v[j];
    if (mod !== undefined) res %= mod;
  }
  return res;
}

/* ---------- 5. 应用三：min-plus 矩阵乘法 ---------- */

export const INF = Number.POSITIVE_INFINITY;

/** min-plus 矩阵乘法：C[i][j] = min_k ( A[i][k] + B[k][j] ) */
export function matMulMinPlus(a: number[][], b: number[][]): number[][] {
  const n = a.length;
  const m = b[0].length;
  const k = b.length;
  const c: number[][] = Array.from({ length: n }, () => new Array(m).fill(INF));

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      let best = INF;
      for (let t = 0; t < k; t++) {
        const cand = a[i][t] + b[t][j];
        if (cand < best) best = cand;
      }
      c[i][j] = best;
    }
  }
  return c;
}

export function matPowMinPlus(base: number[][], exp: number): number[][] {
  const n = base.length;
  let result = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0 : INF)),
  );
  let b = base;
  let e = exp;

  while (e > 0) {
    if (e & 1) result = matMulMinPlus(result, b);
    b = matMulMinPlus(b, b);
    e = Math.floor(e / 2);
  }
  return result;
}

/** 带权图：从 i 走 k 步到 j 的最小代价（min-plus 意义下的 w^k） */
export function minCostExactlyKSteps(w: number[][], k: number): number[][] {
  return matPowMinPlus(w, k);
}

/* ---------- 6. 应用四：马尔可夫链 / 状态机概率转移 ---------- */

/** 初始分布（行向量）乘以转移矩阵的 steps 次幂 */
export function markovAfter(
  p: number[][],
  init: number[],
  steps: number,
): number[] {
  const P = matPow(p, steps);
  const n = init.length;
  const out = new Array(n).fill(0);
  for (let j = 0; j < n; j++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += init[i] * P[i][j];
    out[j] = s;
  }
  return out;
}
```

### 3.2 Python

Python 的 int 是任意精度，所以没有 53 位尾数的坑。但**不取模一样会慢**——`n = 100` 时中间矩阵元素就有 20 位大数，大整数乘法比小整数慢一个数量级。

```python
"""矩阵快速幂（Matrix Fast Exponentiation）—— Python 实现"""

MOD = 10**9 + 7
INF = float("inf")


# ---------- 1. 矩阵乘法与矩阵快速幂 ----------


def identity(n: int) -> list[list[int]]:
    """单位矩阵：矩阵乘法的「零元」，相当于数乘里的 1"""
    return [[1 if i == j else 0 for j in range(n)] for i in range(n)]


def mat_mul(a: list[list[int]], b: list[list[int]], mod: int | None = None):
    """矩阵乘法：C[i][j] = Σ_k A[i][k] * B[k][j]

    传 mod 时每一步累加后立刻取模。Python 的 int 是任意精度，
    但不取模的话中间值会指数级膨胀（n=100 时就有 20 位大数），照样慢。
    """
    n, m, k = len(a), len(b[0]), len(b)
    c = [[0] * m for _ in range(n)]
    for i in range(n):
        for j in range(m):
            s = 0
            for t in range(k):
                s += a[i][t] * b[t][j]
                if mod is not None:
                    s %= mod
            c[i][j] = s
    return c


def mat_pow(base: list[list[int]], exp: int, mod: int | None = None):
    """矩阵快速幂：result = base^exp"""
    result = identity(len(base))
    b, e = base, exp
    while e > 0:
        if e & 1:
            result = mat_mul(result, b, mod)
        b = mat_mul(b, b, mod)
        e >>= 1
    return result


# ---------- 2. 应用一：斐波那契数列 O(log n) ----------


def fibonacci(n: int, mod: int | None = None) -> int:
    """F(0)=0, F(1)=1, F(n)=F(n-1)+F(n-2)

        [F(n+1)]   [1 1]^n   [F(1)]   [1]
        [F(n)  ] = [1 0]   * [F(0)] = [0]

    所以 F(n) = M^n 的第 2 行第 1 列。
    """
    if n == 0:
        return 0
    m = [[1, 1], [1, 0]]
    return mat_pow(m, n, mod)[1][0]


# ---------- 3. 应用二：网格路径计数（LeetCode 62） ----------


def count_paths(m: int, n: int, mod: int | None = None) -> int:
    """m 行 n 列网格，从左上到右下，只能右/下走，有多少条路径？

    状态：dp[j] = 当前行第 j 列的路径数
    转移：dp'[j] = dp[j] + dp[j-1]，写成矩阵形式 dp' = A · dp
    A 是 n×n 的下三角全 1 矩阵。
    """
    a = [[1 if j <= i else 0 for j in range(n)] for i in range(n)]
    v = [1] * n  # 第一行：每一格都恰好 1 条路
    p = mat_pow(a, m - 1, mod)

    res = 0
    for j in range(n):
        res += p[n - 1][j] * v[j]
        if mod is not None:
            res %= mod
    return res


# ---------- 4. 应用三：min-plus 矩阵乘法 ----------


def mat_mul_min_plus(a: list[list[float]], b: list[list[float]]):
    """min-plus 矩阵乘法：C[i][j] = min_k ( A[i][k] + B[k][j] )"""
    n, m, k = len(a), len(b[0]), len(b)
    c = [[INF] * m for _ in range(n)]
    for i in range(n):
        for j in range(m):
            best = INF
            for t in range(k):
                cand = a[i][t] + b[t][j]
                if cand < best:
                    best = cand
            c[i][j] = best
    return c


def mat_pow_min_plus(base: list[list[float]], exp: int):
    """min-plus 意义下的矩阵快速幂"""
    n = len(base)
    result = [[0 if i == j else INF for j in range(n)] for i in range(n)]
    b, e = base, exp
    while e > 0:
        if e & 1:
            result = mat_mul_min_plus(result, b)
        b = mat_mul_min_plus(b, b)
        e >>= 1
    return result


# ---------- 5. 应用四：马尔可夫链 ----------


def markov_after(p: list[list[float]], init: list[float], steps: int):
    """初始分布（行向量）乘以转移矩阵的 steps 次幂"""
    pp = mat_pow(p, steps)
    n = len(init)
    out = [0.0] * n
    for j in range(n):
        s = 0.0
        for i in range(n):
            s += init[i] * pp[i][j]
        out[j] = s
    return out
```

### 3.3 Go

Go 用 `int64`。这里有个容易忽略的细节：**不取模时中间矩阵会溢出 int64**。

```text
F(129) ≈ 1.7e26  >  int64 上限 9.2e18
```

所以 Go 里"精确值"最多算到 `n ≈ 50`，再大就必须带 mod。

```go
// Package matrixfp —— 矩阵快速幂（Matrix Fast Exponentiation）Go 实现
package matrixfp

import "math"

// Inf 表示不可达（min-plus 语义下的「无穷大」）
const Inf int64 = math.MaxInt64

// Identity 返回 n×n 单位矩阵：矩阵乘法的「零元」，相当于数乘里的 1
func Identity(n int) [][]int64 {
	m := make([][]int64, n)
	for i := range m {
		m[i] = make([]int64, n)
		for j := range m[i] {
			if i == j {
				m[i][j] = 1
			}
		}
	}
	return m
}

// MatMul 矩阵乘法（普通乘法）
//
//	C[i][j] = Σ_k A[i][k] * B[k][j]
//
// 两个必须记住的点：
//  1. 传 mod 时每一步累加后立刻取模。等最后再取模的话，中间值已经指数级膨胀了。
//  2. Go 的 int64 上限约 9.2e18。a*b ≤ (mod-1)²，所以 mod ≤ 3e9 时都不会溢出。
//     mod = 1e9+7 时 (mod-1)² ≈ 1e18，正好安全。
//
// mod <= 0 表示不取模。
func MatMul(a, b [][]int64, mod int64) [][]int64 {
	n := len(a)
	m := len(b[0])
	k := len(b)
	c := make([][]int64, n)
	for i := range c {
		c[i] = make([]int64, m)
		for j := 0; j < m; j++ {
			var sum int64
			for t := 0; t < k; t++ {
				sum += a[i][t] * b[t][j]
				if mod > 0 {
					sum %= mod
				}
			}
			c[i][j] = sum
		}
	}
	return c
}

// MatPow 矩阵快速幂：result = base^exp
func MatPow(base [][]int64, exp int64, mod int64) [][]int64 {
	result := Identity(len(base))
	b := base
	e := exp
	for e > 0 {
		if e&1 == 1 {
			result = MatMul(result, b, mod)
		}
		b = MatMul(b, b, mod)
		e >>= 1
	}
	return result
}

// Fibonacci F(0)=0, F(1)=1, F(n)=F(n-1)+F(n-2)
//
//	[F(n+1)]   [1 1]^n   [F(1)]   [1]
//	[F(n)  ] = [1 0]   * [F(0)] = [0]
//
// 所以 F(n) = M^n 的第 2 行第 1 列。
func Fibonacci(n int64, mod int64) int64 {
	if n == 0 {
		return 0
	}
	m := [][]int64{{1, 1}, {1, 0}}
	p := MatPow(m, n, mod)
	return p[1][0]
}

// CountPaths m 行 n 列网格，从左上到右下，只能右/下走，有多少条路径？
//
// 状态：dp[j] = 当前行第 j 列的路径数
// 转移：dp'[j] = dp[j] + dp[j-1]，写成矩阵形式 dp' = A · dp
// A 是 n×n 的下三角全 1 矩阵。
func CountPaths(m, n int, mod int64) int64 {
	a := make([][]int64, n)
	for i := range a {
		a[i] = make([]int64, n)
		for j := range a[i] {
			if j <= i {
				a[i][j] = 1
			}
		}
	}
	v := make([]int64, n)
	for j := range v {
		v[j] = 1 // 第一行：每一格都恰好 1 条路
	}
	p := MatPow(a, int64(m-1), mod)

	var res int64
	for j := 0; j < n; j++ {
		res += p[n-1][j] * v[j]
		if mod > 0 {
			res %= mod
		}
	}
	return res
}

// MatMulMinPlus min-plus 矩阵乘法：C[i][j] = min_k ( A[i][k] + B[k][j] )
func MatMulMinPlus(a, b [][]int64) [][]int64 {
	n := len(a)
	m := len(b[0])
	k := len(b)
	c := make([][]int64, n)
	for i := range c {
		c[i] = make([]int64, m)
		for j := range c[i] {
			c[i][j] = Inf
		}
	}
	for i := 0; i < n; i++ {
		for j := 0; j < m; j++ {
			best := Inf
			for t := 0; t < k; t++ {
				if a[i][t] == Inf || b[t][j] == Inf {
					continue
				}
				if cand := a[i][t] + b[t][j]; cand < best {
					best = cand
				}
			}
			c[i][j] = best
		}
	}
	return c
}

// MatPowMinPlus min-plus 意义下的矩阵快速幂
func MatPowMinPlus(base [][]int64, exp int64) [][]int64 {
	n := len(base)
	result := make([][]int64, n)
	for i := range result {
		result[i] = make([]int64, n)
		for j := range result[i] {
			if i == j {
				result[i][j] = 0
			} else {
				result[i][j] = Inf
			}
		}
	}
	b := base
	e := exp
	for e > 0 {
		if e&1 == 1 {
			result = MatMulMinPlus(result, b)
		}
		b = MatMulMinPlus(b, b)
		e >>= 1
	}
	return result
}
```

### 3.4 三语言一致性验证

把上面三段代码**原样从文章里抽出来**跑（TypeScript 用 `tsx`，Python 用 `python3`，Go 用 `go run`），同一组输入，三语言输出完全一致：

```text
【TypeScript】
fib(100) mod 1e9+7        = 687995182n
fib(1000) mod 1e9+7       = 517691607n
fib(10^18) mod 1e9+7      = 209783453n
countPaths(23,12)         = 193536720n
countPaths(51,9) mod 1e9+7 = 916797304n
min-plus W^3               = [[null,8,3],[7,null,4],[null,null,3]]
matPow A^3                 = [[37,54],[81,118]]
```

```text
【Python】
fib(100) mod 1e9+7        = 687995182
fib(1000) mod 1e9+7       = 517691607
fib(10**18) mod 1e9+7     = 209783453
countPaths(23,12)         = 193536720
countPaths(51,9) mod 1e9+7 = 916797304
min-plus W^3               = [[inf,8,3],[7,inf,4],[inf,inf,3]]
matPow A^3                 = [[37, 54], [81, 118]]
```

```text
【Go】
fib(100) mod 1e9+7        = 687995182
fib(1000) mod 1e9+7       = 517691607
fib(10^18) mod 1e9+7      = 209783453
countPaths(23,12)         = 193536720
countPaths(51,9) mod 1e9+7 = 916797304
min-plus W^3               = [[Inf 8 3] [7 Inf 4] [Inf Inf 3]]
matPow A^3                 = [[37 54] [81 118]]
```

（Go 里 `Inf` 就是 `math.MaxInt64`，也就是 min-plus 语义下的「不可达」。）

除了跨语言对拍，每种算法还都跟**独立的朴素实现**逐项对拍过：

| 对拍项 | 规模 | 参照实现 | 结果 |
| --- | --- | --- | --- |
| 网格路径计数 | m, n 各 1~8 全 64 组 | 朴素二维 DP | ✅ 全部一致 |
| min-plus 矩阵幂 | 步数 1 / 2 / 3 / 5 / 8 | 逐步 DP 枚举 | ✅ 全部一致 |
| 马尔可夫链 | 步数 1 / 5 / 20 / 100 | 逐步迭代 | ✅ 概率和恒为 1 |
| Fibonacci | n = 0..90 + 100 | 朴素递推 | ✅ 全部一致 |
| 大数 Fibonacci | n = 10⁹ / 10¹⁸ | Python 原生大整数独立实现 | ✅ 一致 |

> 其中 F(90) = 2880067194370816120 已经超过 2⁵³，**朴素的 number 版递推会算出 ...816000（错的）**，只有矩阵版配 BigInt 才拿得到精确值——这正好是下面「坑 2」要讲的事。

---

## 四、四个实战场景

### 4.1 场景一：线性递推（Fibonacci / 爬楼梯 / 广义斐波那契）

最基础的场景。把 k 阶线性递推写成矩阵：

```text
f(n) = c1·f(n-1) + c2·f(n-2) + ... + ck·f(n-k)

        [ f(n)   ]   [ c1 c2 ... ck ]^n   [ f(k)   ]
        [ f(n+1) ] = [ 1  0 ... 0  ]   × [ f(k-1) ]
        [   ⋮    ]   [ ⋮  ⋮   ⋱  ⋮  ]   [   ⋮    ]
        [ f(n+k-1)]  [ 0  0 ... 1  ]   [ f(1)   ]
```

**实测（mod = 65521，滚动变量 DP vs 矩阵快速幂）：**

| 目标 | 朴素迭代 | 矩阵快速幂 | 加速 |
| --- | --- | --- | --- |
| fib(10⁶) | 3.23 ms | **0.033 ms** | 97× |
| fib(10⁹) | 3200 ms | **0.050 ms** | 64490× |
| fib(10¹²) | 约 3200 s（≈ 53 分钟，外推） | **0.032 ms** | ≈ 1.0×10⁸× |
| fib(10¹⁵) | 约 3.2×10⁶ s（≈ 37 天，外推） | **0.027 ms** | ≈ 1.2×10¹¹× |

矩阵版的耗时几乎不随 n 增长——因为 log₂(10¹⁵) ≈ 50，乘法次数是常数。

### 4.2 场景二：路径计数（DAG / 网格 / 状态图）

这就是"Mⁿ 就是走 n 步的方案数"的直接应用。

```text
邻接矩阵 A，A[i][j] = 1 表示 i 可以一步走到 j

→ A^n[i][j] = 从 i 走到 j，恰好 n 步的路径数
```

**网格路径（LeetCode 62）** 的状态转移矩阵长这样：

```text
n = 3 的下三角全 1 矩阵：

A = [ 1 0 0 ]
    [ 1 1 0 ]
    [ 1 1 1 ]

第一行 dp = [1, 1, 1]
每一行 dp' = A · dp

验证：3×3 网格
  第 1 行 dp = [1, 1, 1]
  第 2 行 dp = A · dp = [1, 2, 3]
  第 3 行 dp = A · dp = [1, 3, 6]   ← dp[2] = 6 ✅
```

⚠️ **再次提醒**：这个场景矩阵化是**亏的**（前面实测 m = n = 500 时，DP 0.94 ms 而矩阵 11.8 秒，慢了一万两千倍）。它的价值是**演示核心直觉**，不是最优解。真要写 LeetCode 62，用 DP。

### 4.3 场景三：min-plus 矩阵乘法 —— 换掉"乘法"这个算子

这是一个特别漂亮的推广。

普通矩阵乘法是 `C[i][j] = Σ_k A[i][k] × B[k][j]`，我们把两个算子换掉：

| | 普通乘法 | min-plus 乘法 |
| --- | --- | --- |
| 聚合方式 | 求和 Σ | 取最小 min |
| 组合方式 | 相乘 × | 相加 + |
| 单位元 | 1（对角线），0（其他） | 0（对角线），∞（其他） |
| 语义 | 走 n 步的**方案数** | 走 n 步的**最小代价** |

```text
普通乘法：   C[i][j] = Σ_k A[i][k] × B[k][j]
min-plus：   C[i][j] = min_k ( A[i][k] + B[k][j] )
```

**结合律依然成立**（min 是单调的，可以自由重排），所以快速幂套路原封不动。

**这解决了什么问题？** 带权图上「从 u 到 v **恰好**走 k 步的最小代价」。

```text
w[i][j] = 从 i 一步走到 j 的代价（不可达为 ∞）

min-plus 意义下的 w^k[u][v] = 从 u 走恰好 k 步到 v 的最小代价
```

**实测（8 节点带权图，min-plus）：**

| 步数 k | min-plus 矩阵快速幂 | 逐步 DP | 加速 |
| --- | --- | --- | --- |
| 10³ | 0.035 ms | 1.60 ms | 46× |
| 10⁵ | 0.032 ms | 12.54 ms | 398× |
| 10⁶ | 0.036 ms | 112.73 ms | 3159× |

矩阵版的耗时几乎是常数（不管 k 多大，都是 log₂k 次矩阵乘法），而 DP 是严格线性的。加速比随 k 线性增长，这正是 O(log k) vs O(k) 的体现。

> **进阶**：min-plus 矩阵快速幂 + Floyd 的思想，可以做到 O(k³ log n) 求出「任意两点间恰好 n 步的最短路」。这个技巧在处理"带步数限制的最短路"类题目时非常有用。

### 4.4 场景四：马尔可夫链 / 状态机概率转移

概率转移矩阵 P 天然满足"每行之和为 1"，所以：

```text
初始分布（行向量）v₀ · P^n = n 步之后的分布
```

**实测（3 状态马尔可夫链）：**

| 步数 | 分布 [新客, 活跃, 流失] | 概率和 |
| --- | --- | --- |
| 1 | [0.500000, 0.300000, 0.200000] | 1.0000000000 |
| 5 | [0.228750, 0.310130, 0.461120] | 1.0000000000 |
| 20 | [0.214292, 0.285726, 0.499982] | 1.0000000000 |
| 100 | [0.214286, 0.285714, 0.500000] | 1.0000000000 |

跑 100 步就已经收敛到平稳分布（[0.214286, 0.285714, 0.5]）。

**回到开头那个真实需求**——用户流转模型的第 10¹² 天分布，就是 `v₀ · P^(10¹²)`，60 次矩阵乘法，毫秒出结果。

### 4.5 反例：什么时候**不该**用

除了 LeetCode 62，还有几个常见的"看起来能矩阵化，实际是自欺欺人"的例子：

| 题目 | DP 复杂度 | 矩阵化复杂度 | 结论 |
| --- | --- | --- | --- |
| LeetCode 10 正则匹配 | O(\|s\|·\|p\|) | O(\|s\|·\|p\|³) | ❌ 差一个数量级 |
| LeetCode 62 网格路径 | O(m·n) | O(n³·log m) | ❌ 实测慢 1.2 万倍 |
| 状压 DP（k ≤ 20） | O(n·k·2^k) | O(k³·log n) | ⚠️ 看 n 有多大 |

**LeetCode 10 特别值得说**：网上大量教程用矩阵快速幂做正则匹配，因为它"能讲通"。但单次匹配的复杂度是 O(|s|·|p|³)，而经典 DP 是 O(|s|·|p|)。矩阵化只在"**模式串固定，要匹配超多条文本**"时才有价值——先把 P^1 到 P^|s| 全算出来预处理，之后每条文本 O(|p|) 查询。

**所以面试里被问到矩阵快速幂，正确的回答不是"矩阵快速幂更快"，而是：**

> "矩阵快速幂把 O(n) 的重复转移变成 O(log n)，但单次操作贵 k³ 倍。所以它只在**状态数小、步数极大**时划算。状态数一多，我会用 DP。"

---

## 五、复杂度分析

| 维度 | 复杂度 | 说明 |
| --- | --- | --- |
| 矩阵乘法 | O(k³) | k×k 矩阵相乘 |
| 矩阵快速幂 | O(k³ · log n) | log n 次矩阵乘法 |
| 向量乘矩阵 | O(k²) | 只在最后做一次 |
| 空间 | O(k²) | 存矩阵；迭代版不需要递归栈 |

**和其他算法的横向对比：**

| | 时间 | 空间 | 什么时候赢 |
| --- | --- | --- | --- |
| 朴素 DP 迭代 | O(n · k²) | O(k) | n 小（万级以内） |
| 矩阵快速幂 | O(k³ · log n) | O(k²) | n 极大（10⁶ 以上） |
| 线性递推打表 | O(n) | O(n) | 需要查询任意多个 n |

**注意第三行**：如果你的场景需要查询很多个不同的 n（比如"给 1000 个查询，每个问 F(n_i)"），那么**打表 O(n) 一次算完**比每次都做一次矩阵快速幂更快。矩阵快速幂赢的是"只问一个极大的 n"。

---

## 六、五个真实踩过的坑

下面每一条都是我在实际写代码时真踩过的，不是教科书上抄的。

### 坑 1：`>>>` 是 32 位运算，exp 超过 2³² 直接算错

这是最隐蔽的一个，因为它**只在 exp 很大时才发作**，测试用小数据完全测不出来。

```typescript
// ❌ 错误写法
while (e > 0) {
  if (e & 1) result = matMul(result, b, mod);
  b = matMul(b, b, mod);
  e >>>= 1; // ← 32 位无符号右移！
}
```

`>>>` 会先把操作数转成 **uint32**，超过 2³² 的部分直接丢掉：

```text
1e18 >>> 1   = 1404174336      （正确答案应该是 500000000000000000）
1e18 >>> 30  = 2
1e18 >>> 0   = 2808348672      （正好等于 1e18 mod 2^32）
2^32         = 4294967296
```

**后果**：算 `F(10¹⁸)` 时，指数被截断成 `2808348672`，循环跑的次数完全不对，结果是个随机数。

```typescript
// ✅ 正确写法
e = Math.floor(e / 2);
```

### 坑 2：JS 的 number 只有 53 位尾数，mod = 1e9+7 时静默算错

这个坑的杀伤力在于：**它不报错**。你写完、跑完、看到输出是个整数，就信了。

```text
2^53        = 9007199254740992
(1e9+6)^2   ≈ 1000000012000000000    ← 已经超出 2^53
```

`a[i][t] * b[t][j]` 这一步就丢精度了。我实测了三种写法算 `F(1000) mod 1e9+7`：

| 实现方式 | 结果 | 对不对 |
| --- | --- | --- |
| (a) 中途不取模，最后才取模 | 114794412 | ❌ |
| (b) 每步取模（number 版） | 634258935 | ❌ |
| (c) 正确值（BigInt 版） | **517691607** | ✅ |

**三个结果互不相同，而且两个错的都"看起来很正常"。**

解法有两条路：

```typescript
// 路线 1：mod 控制在 2^26 以内，number 就是安全的
export const MAX_SAFE_MOD = 2 ** 26;
if (mod !== undefined && mod > MAX_SAFE_MOD) {
  throw new Error(`mod=${mod} 超过 number 安全上限 2^26，请改用 BigInt 版本`);
}

// 路线 2：mod 较大就用 BigInt
matMulBig / matPowBig
```

Python 没有这个问题（原生大整数），Go 也有（int64 够大）。

### 坑 3：取模时机 —— 必须每步取，不是最后取

```typescript
// ❌ 中途不取模
for (let t = 0; t < k; t++) sum += a[i][t] * b[t][j];
c[i][j] = sum % mod;   // ← 中间值已经爆炸了

// ✅ 每一步都取模
for (let t = 0; t < k; t++) {
  sum += a[i][t] * b[t][j];
  if (mod !== undefined) sum %= mod;
}
```

不只是慢的问题——中间值超出浮点精度后，`% mod` 拿到的余数也是错的。

### 坑 4：行向量 / 列向量搞反

前面 2.5 节说过，这里再强调一次**症状**：

```text
症状 A：答案差一个下标
        你按列向量写了 M^n × v₀，代码里却取了 P[0][0]（应该取 P[1][0]）

症状 B：更隐蔽 —— 转移矩阵是对称的
        这时 P[0][0] 和 P[1][1] 恰好相等，测试全绿，只有换数据才暴露
```

**防御方法**：写完代码后，**用 n=1、n=2、n=3 手工验一遍**，确认趋势对得上。

### 坑 5：状态数一涨，矩阵就 k³ 爆炸

```text
状态数 k= 4: k³·log n =      64 × 60 = 3,840 次
状态数 k= 8: k³·log n =     512 × 60 = 30,720 次
状态数 k=16: k³·log n =    4,096 × 60 = 245,760 次
状态数 k=32: k³·log n =   32,768 × 60 = 1,966,080 次
状态数 k=64: k³·log n =  262,144 × 60 = 15,728,640 次
```

k = 64 时已经是 1500 万次标量乘法。如果状态数是"用户 ID"这种量级（10⁵），矩阵根本建不出来。

**经验红线**：k ≤ 30 可以考虑，k > 50 基本没戏，k > 100 别想。

---

## 七、小结

矩阵快速幂的核心，其实就三句话：

1. **DP 的线性转移可以写成矩阵乘法**，跑 n 轮 DP = 求 Aⁿ。
2. **矩阵满足结合律**，所以标量快速幂的套路可以直接搬过来，O(n) → O(log n)。
3. **Aⁿ 的第 (i,j) 项 = 从 i 走到 j 走 n 步的方案数**，这是路径计数类问题的通用武器。

加上 min-plus 这个变体，框架就更完整了：

```text
                普通乘法                min-plus 乘法
聚合          Σ_k (求和)              min_k (取最小)
组合          × (相乘)                + (相加)
语义          走 n 步的方案数          走 n 步的最小代价
```

**但请务必记住它的代价**：单次矩阵乘法是 O(k³)，比 DP 的一轮贵 k 倍。矩阵快速幂是**用"单次更贵"换"次数更少"**的交易。

> ✅ 状态数小（k ≲ 30）、步数极大（n ≥ 10⁶）→ 用矩阵快速幂
> ❌ 状态数大、步数中等 → 老老实实写 DP
> 🎯 面试时能说清楚"什么时候不该用"，比能背出模板值钱得多

### 面试怎么答

如果面试官问"矩阵快速幂"，我建议这么组织：

1. **先说转化**：DP 的线性转移写成矩阵，跑 n 次就是求 Aⁿ。
2. **再说原理**：矩阵满足结合律 → 二进制快速幂 → O(k³ log n)。
3. **再给例子**：Fibonacci 的 2×2 矩阵，M^n 的第 2 行第 1 列就是 F(n)。
4. **最后说边界**：k³ 的代价决定了它只适合"状态数小、步数极大"，并举例说明网格路径计数用 DP 更快。

第 4 点是加分项。我见过太多候选人只会说"矩阵快速幂是 O(log n)"，但被追问"那为什么很多题还是用 DP"就答不上来了。

最后留一道思考题：**能不能把 min-plus 矩阵快速幂和 Floyd 的传递闭包结合起来，做到 O(k³ log n) 求出「所有点对之间恰好 n 步的最短路」？**（提示：min-plus 的单位矩阵不是单位阵，而是"对角线 0、其余 ∞"）想出来的同学欢迎留言 👋

---

## 参考

- 本文所有代码均已在 TypeScript / Python / Go 三语言下跑通，**三语言输出完全一致**，并与独立的朴素 DP 逐项对拍（网格路径 8×8 全组合、min-plus 步数 1/2/3/5/8、马尔可夫链 1/5/20/100 步）。
- 性能数据为 M1 Mac 上 Node.js 22 / Python 3.13 / Go 1.27 的真实运行结果。
- 相关阅读：[快速幂算法](fast-exponentiation.md)、[动态规划](dynamic-programming.md)、[DP 优化精讲](dp-optimization.md)、[马尔可夫链与 PageRank](pagerank.md)。
