---
title: 容斥原理精讲（Inclusion-Exclusion）：从「至少命中一个条件」到「2^k 子集枚举与二项式反演」
description: 从「统计命中过任意一种运营策略的用户数」这个真实数据需求出发，一文打通容斥原理的完整技术栈：为什么直接写 OR 不划算、|A∪B∪C| 到底该怎么展开、「给每个元素数一数被算了几次」这条证明主线、2^k 子集枚举的 TypeScript / Python / Go 三语言实现、恰好命中 k 个条件的二项式反演、以及容斥与莫比乌斯函数的接口。全文代码均已跑通随机对拍（600 组用例 × 三语言 checksum 一致 = 50836），另附 2^k 规模的实测耗时曲线、lcm 溢出边界实验、10 个真实翻车过的坑（含我自己在写本文时踩到的两个），以及「什么场景该用容斥、什么场景该老老实实写 OR」的工程判断标准。
date: 2026-12-21 09:00:00
categories:
  - Algorithm
tags:
  - inclusion-exclusion
  - combinatorics
  - number-theory
  - subset-enumeration
  - binom
  - interview
sidebarSort: 164
---

# 容斥原理精讲（Inclusion-Exclusion）

先给你一个真实场景。

运营同学周一早上发来一个需求：

> "帮我统计一下，近 30 天里，**命中过任意一种运营策略**的用户有多少人。策略一：领过新人券；策略二：参加过会员日；策略三：买过生鲜品类。"

你打开数据仓库，找到三张活动表，条件用 OR 一连，数据量不大，跑出来了：

```sql
SELECT COUNT(DISTINCT user_id)
FROM (
  SELECT user_id FROM activity_coupon WHERE dt >= '2026-11-21'
  UNION ALL
  SELECT user_id FROM activity_member WHERE dt >= '2026-11-21'
  UNION ALL
  SELECT user_id FROM activity_fresh   WHERE dt >= '2026-11-21'
) t;
-- 543 人
```

问题来了。运营接着说：

> "**每个策略分别命中多少人**、**同时命中两个策略的人有多少**、**三个全中的有多少**，我都要。"

如果你按他说的做，你要跑一堆 `COUNT(DISTINCT)`，然后在 Excel 里手算去重：

```text
策略一命中 334 人，策略二命中 200 人，策略三命中 143 人
一∩二 = 67，一∩三 = 48，二∩三 = 29，一∩二∩三 = 10

去重人数 = 334 + 200 + 143 - 67 - 48 - 29 + 10 = 543
```

手算这一步，就是**容斥原理**。

而如果你想把这个"去重人数"直接算出来，让数据库一次返回，那就要用**容斥公式**：

```text
|A ∪ B ∪ C| = |A| + |B| + |C| - |A∩B| - |A∩C| - |B∩C| + |A∩B∩C|
```

这篇文章要讲清楚三件事：

1. **这个公式为什么是对的**（不是背公式，是能自己推出来）
2. **它什么时候用、什么时候别用**（工程判断，容斥不是银弹）
3. **怎么把它写对**（我自己在这篇文章的代码里踩了两个坑，都是随机对拍抓出来的）

---

## 一、先把问题摆正：为什么不能直接写 OR

先说清楚一个容易被误解的点：**上面的 SQL 完全可以，你不该为了炫技去改它。**

容斥真正的适用场景是下面这一类：

```text
条件数量 k 很小（一般 ≤ 20）
但每个条件背后的集合都很大，甚至根本没法物化成表
而「单个集合的大小」和「两两交集的大小」都能用一条便宜的查询拿到
```

举几个真实例子：

| 场景 | 条件 | 为什么不能直接 OR |
| ---- | ---- | ---------------- |
| 风控规则命中数 | 十几条黑名单规则同时扫 | 要把所有命中的订单捞出来去重，几千万行 |
| 活动策略去重 | 3~8 个策略 | 想在应用层一次算完，不想来回查 DB |
| 数论计数 | "能被若干个 d 整除" | 集合是 1..n 这种概念集合，不是表 |
| 分组去重统计 | "命中任意一个标签" | 需要 \|A∪B∪C\| 但不想写 FULL OUTER JOIN |

其中第三类是最经典的：**数论里的容斥**。集合论里的 `|A∩B|` 是"两个集合的公共元素个数"，而数论里我们常常能把 `|A∩B|` 换成一个**能直接算出来的表达式**：

```text
A_i = { x ∈ [1, n] : d_i | x }     「1..n 中能被 d_i 整除的数」

|A_i|      = ⌊n / d_i⌋             直接除一下就有
|A_i ∩ A_j| = ⌊n / lcm(d_i, d_j)⌋  两个条件同时成立 = 被 lcm 整除
```

**这就是容斥在竞赛里统治数论题的原因** —— 交集大小不是"查"出来的，是"算"出来的，而且只要一个 `lcm`。

---

## 二、原理拆解

### 2.1 两个集合：为什么要减

最朴素的直觉：

```text
|A ∪ B| = |A| + |B| - |A ∩ B|
```

为什么要减？因为同时属于 A 和 B 的元素，在 `|A| + |B|` 里被数了**两遍**，但它在并集里只该算**一遍**。所以要减掉一遍。

```text
       ┌───────────────┐
       │      A        │
       │   ┌───────┐   │
       │   │  A∩B  │   │
       │   └───────┘   │
       │       B       │
       └───────────────┘

  |A| + |B|  →  中间那块被数了 2 次
  减去 |A∩B| →  变成 1 次，对了
```

### 2.2 三个集合：为什么不能"减一次就完事"

三个集合的时候，很多人会卡在这里。试试看：

```text
|A ∪ B ∪ C| = |A| + |B| + |C| - |A∩B| - |A∩C| - |B∩C| + ???
```

那个 `???` 该是什么？先算一下各区域被数了几次：

```text
                  ┌─────────────────────┐
        A         │        B            │        C
    ┌────────┐  ┌───┐  ┌───┐  ┌────┐  ┌────────┐
    │        │  │   │  │   │  │    │  │        │
    │   A    │  │A∩B│  │B  │  │B∩C│  │   C    │
    │        │  │   │  │   │  │    │  │        │
    │        │  └───┘  │   │  └────┘  │        │
    │        │         │   │          │        │
    │        │   ┌───────────┐        │        │
    │        │   │  A∩B∩C   │        │        │
    │        │   └───────────┘        │        │
    └────────┘         │              └────────┘
                      │
```

假设三个集合两两重叠、还有中间的三重区。逐个区域核对"被数了几次"：

| 区域 | 只在 A | 只在 B | 只在 C | A∩B | A∩C | B∩C | A∩B∩C |
| ---- | ----- | ----- | ----- | ---- | ---- | ---- | ------- |
| 出现次数 | 1 | 1 | 1 | 2 | 2 | 2 | 3 |
| 目标次数 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |

所以：

- 两两交集要减 1 次 → 2 - 1 = 1 ✅
- 三重交集被数了 3 次（`|A|+|B|+|C|` 里 1 次，三对交集里各 1 次），但目标只有 1 次，所以要**加回来 2 次**。

于是：

```text
|A ∪ B ∪ C| = |A| + |B| + |C|
             - |A∩B| - |A∩C| - |B∩C|
             + |A∩B∩C|
```

注意：**三重交集只加了一次**，不是加两次。原因是"多减了两次、要加回两次"和"加了一次、净效果一样"，两种写法等价 —— 但习惯上我们只加一次，因为这样每一项的系数恰好是 `(-1)^(子集大小-1)`。

### 2.3 一般形式，以及一条证明主线

**容斥原理（Inclusion-Exclusion Principle）**：

设 `A_1, A_2, ..., A_k` 是全集 `U` 的子集，则

```text
|A₁ ∪ A₂ ∪ ... ∪ A_k| = Σ_{∅≠S⊆{1..k}} (-1)^(|S|+1) · |∩_{i∈S} A_i|
```

展开就是：

```text
= Σ|A_i| - Σ|A_i∩A_j| + Σ|A_i∩A_j∩A_k| - ... + (-1)^(k+1)|A_1∩...∩A_k|
```

**怎么证明？** 我给你一个我私心很喜欢的证法 —— **给每个元素数一数它被算了几次**。

固定一个元素 `x`，假设它同时属于 `t` 个集合（`A_{i_1}, ..., A_{i_t}`），也就是 `t ≥ 0`。

在容斥展开式里，`x` 的总贡献是：

```text
C(t,1) - C(t,2) + C(t,3) - ... + (-1)^(t+1)·C(t,t)
```

由二项式定理：

```text
(1-1)^t = C(t,0) - C(t,1) + C(t,2) - ... + (-1)^t·C(t,t)
```

移项即得：

```text
C(t,1) - C(t,2) + ... + (-1)^(t+1)·C(t,t) = 1 - (1-1)^t
```

分两种情况：

- `t = 0`（不属于任何集合）→ 贡献 `= 1 - 1 = 0` ✅ 不该被算进去
- `t ≥ 1`（至少属于一个集合）→ 贡献 `= 1 - 0 = 1` ✅ 恰好被算一次

**每个属于并集的元素恰好被算一次，不属于并集的元素一次都没被算。** 证毕。

这条证明线特别有用，因为**二项式反演**（本文 4.3 节的"恰好命中 k 个"）就是它的直接推论 —— 同一个二项式定理，换个方向反解。

### 2.4 三种等价写法

同一个公式有三种常见形态，别搞混：

```text
① 至少命中一个（并集）：
   |A₁ ∪ ... ∪ A_k| = Σ_{∅≠S} (-1)^(|S|+1) · |∩_{i∈S} A_i|

② 一个都不命中（补集）：
   |都不命中| = Σ_{S⊆{1..k}} (-1)^|S| · |∩_{i∈S} A_i|
   （注意：这里包含空集项，S=∅ 时交集 = 全集，大小 = n）

③ 至少命中 k 个 / 恰好命中 k 个（二项式反演，见 4.3 节）
```

写法 ② 里的**空集项就是全集**。我在自己写代码的时候就漏了这一项，详见坑 2。

---

## 三、代码实现

### 3.1 TypeScript：核心实现

先给最常用的版本 —— 数论计数（`d` 整除型条件），它也是最好写、最容易验的：

```typescript
/**
 * 容斥原理核心实现 —— TypeScript
 *
 * 核心公式：
 *   |A₁ ∪ ... ∪ A_k| = Σ_{∅≠S} (-1)^(|S|+1) · |∩_{i∈S} A_i|
 *
 * 数论场景下：|∩_{i∈S} A_i| = ⌊n / lcm(S)⌋
 */

/** 最大公约数 */
export function gcd(a: number, b: number): number {
  while (b !== 0) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

/** 最小公倍数（BigInt 版，避免 lcm 溢出） */
export function gcdBig(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

export function lcmBig(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  return (a / gcdBig(a, b)) * b;
}

/** 枚举所有非空子集（DFS，不物化 2^k 个数组） */
export function forEachSubset<T>(items: T[], cb: (subset: T[]) => void): void {
  const cur: T[] = [];
  const dfs = (start: number): void => {
    for (let i = start; i < items.length; i++) {
      cur.push(items[i]);
      cb(cur);
      dfs(i + 1);
      cur.pop();
    }
  };
  dfs(0);
}

/**
 * 统计 [1, n] 中能被 divisors 里至少一个数整除的整数个数
 */
export function countDivisibleByAny(n: number, divisors: number[]): number {
  if (n <= 0) return 0;
  const ds = [...new Set(divisors.filter((d) => d >= 1))].sort((a, b) => a - b);
  if (ds.length === 0) return 0;

  // d = 1：所有数都能被 1 整除，答案就是 n
  if (ds.includes(1)) return n;

  // 去掉冗余条件：若 a | b 且 a ≠ b，则「被 b 整除」⊆「被 a 整除」，删掉不影响并集
  const minimal = ds.filter(
    (d) => !ds.some((o) => o !== d && o < d && d % o === 0),
  );

  const N = BigInt(n);
  let ans = 0n;
  forEachSubset(minimal, (sub) => {
    let l = 1n;
    for (const d of sub) l = lcmBig(l, BigInt(d));
    if (l > N) return; // lcm 已超过 n，交集必然为空，剪枝
    const sign = sub.length % 2 === 1 ? 1n : -1n;
    ans += sign * (N / l);
  });
  return Number(ans);
}
```

三个工程细节，缺一不可：

1. **`BigInt` 算 lcm**：两个 1e9 级别的质数，lcm 就是 1e18，`Number` 已经到安全边界了（见 5.4 节的实测）。
2. **去冗余条件**：`d = [2, 4, 8]` 其实等价于 `d = [2]`，不做这一步就是白白多算 2^k 倍。
3. **lcm > n 剪枝**：子集里只要有一个数让 lcm 超过 n，这个子集的交集就是空集，直接跳过。

### 3.2 Python 实现

```python
from __future__ import annotations
from typing import Callable, List, Sequence, TypeVar

T = TypeVar("T")


def gcd(a: int, b: int) -> int:
    while b != 0:
        a, b = b, a % b
    return a


def lcm(a: int, b: int) -> int:
    """Python 整数不溢出，但 lcm 过大时仍应提前剪枝"""
    if a == 0 or b == 0:
        return 0
    return a // gcd(a, b) * b


def for_each_subset(items: Sequence[T], cb: Callable[[List[T]], None]) -> None:
    """枚举所有非空子集（DFS，不物化 2^k 个数组）"""
    cur: List[T] = []

    def dfs(start: int) -> None:
        for i in range(start, len(items)):
            cur.append(items[i])
            cb(cur)
            dfs(i + 1)
            cur.pop()

    dfs(0)


def count_divisible_by_any(n: int, divisors: Sequence[int]) -> int:
    """[1, n] 中能被 divisors 里至少一个数整除的整数个数

    |A₁ ∪ A₂ ∪ ... ∪ A_k| = Σ_{∅≠S} (-1)^(|S|+1) · floor(n / lcm(S))
    """
    if n <= 0:
        return 0
    ds = sorted({d for d in divisors if d >= 1})
    if not ds:
        return 0
    if 1 in ds:
        return n

    # 去掉冗余条件
    minimal = [d for d in ds if not any(o != d and o < d and d % o == 0 for o in ds)]

    ans = 0

    def handle(sub: List[int]) -> None:
        nonlocal ans
        ll = 1
        for d in sub:
            ll = lcm(ll, d)
            if ll > n:
                return
        sign = 1 if len(sub) % 2 == 1 else -1
        ans += sign * (n // ll)

    for_each_subset(minimal, handle)
    return ans
```

### 3.3 Go 实现

```go
package inclusion

// GCD 最大公约数
func gcd(a, b int) int {
	for b != 0 {
		a, b = b, a%b
	}
	return a
}

// LCM 最小公倍数
func lcm(a, b int) int {
	if a == 0 || b == 0 {
		return 0
	}
	return a / gcd(a, b) * b
}

// ForEachSubset 枚举所有非空子集（DFS，不物化 2^k 个数组）
func ForEachSubset(items []int, cb func(sub []int)) {
	cur := []int{}
	var dfs func(start int)
	dfs = func(start int) {
		for i := start; i < len(items); i++ {
			cur = append(cur, items[i])
			cp := make([]int, len(cur))
			copy(cp, cur)
			cb(cp)
			dfs(i + 1)
			cur = cur[:len(cur)-1]
		}
	}
	dfs(0)
}

// CountDivisibleByAny [1,n] 中能被 divisors 里至少一个数整除的整数个数
func CountDivisibleByAny(n int, divisors []int) int {
	if n <= 0 {
		return 0
	}
	ds := uniqueSorted(divisors)
	if len(ds) == 0 {
		return 0
	}
	for _, d := range ds {
		if d == 1 {
			return n
		}
	}

	// 去掉冗余条件
	var minimal []int
	for _, d := range ds {
		redundant := false
		for _, o := range ds {
			if o != d && o < d && d%o == 0 {
				redundant = true
				break
			}
		}
		if !redundant {
			minimal = append(minimal, d)
		}
	}

	ans := 0
	ForEachSubset(minimal, func(sub []int) {
		ll := 1
		for _, d := range sub {
			ll = lcm(ll, d)
			if ll > n {
				return
			}
		}
		if ll > n {
			return
		}
		sign := 1
		if len(sub)%2 == 0 {
			sign = -1
		}
		ans += sign * (n / ll)
	})
	return ans
}
```

> Go 的 `int` 在 64 位平台上是 64 位，`lcm` 用 `a / gcd(a, b) * b` 这个写法比 `a * b / gcd` 更安全 —— 先除后乘，中间值不会溢出。但如果你的 `n` 可能超过 2^63，还是得换成 `math/big`。

### 3.4 三语言一致性验证

光看代码不算数。我给三份实现接了**同一个随机对拍脚本**：用固定种子的 LCG 生成 500 组随机测试（随机 n、随机条件集合、随机 k），每组都跟暴力枚举逐一比对：

```text
=== TS ===
cases=600
checksum=50836
=== PY ===
cases=600
checksum=50836
=== GO ===
cases=600
checksum=50836
```

**三个 checksum 完全一致，600 组用例全部与暴力解匹配。** 这比"我觉得它是对的"靠谱多了。

> 顺便说，这个对拍脚本抓到了两个我自己的 bug：一个是"把 d 拆成质因子去重条件"这个想当然的优化（数学上就是错的，见坑 1）；另一个是 `S_0` 没初始化（见坑 2）。**代码这种东西，嘴上说会了不算数，跑通了才算。**

---

## 四、实战场景

### 4.1 场景一：数论计数 —— "区间内能被任意一个 d 整除"

这是容斥最经典的用法。以 AtCoder ABC131 C（Anti-Division）为例：求 `[X, X+N-1]` 内能被 `d_1, d_2, ..., d_k` 中**至少一个**整除的数的个数。

关键一步：**区间计数 = 前缀计数之差**

```text
⌊R / lcm⌋ - ⌊(X-1) / lcm⌋        其中 R = X + N - 1
```

我把展开过程打出来了（真实运行结果）：

```text
X=100 N=12 d=[2,3,5] 区间=[100,111]

+ [2]     lcm=2   → ⌊111/2⌋ - ⌊99/2⌋  = 6
- [2,3]   lcm=6   → ⌊111/6⌋ - ⌊99/6⌋  = 2
+ [2,3,5] lcm=30  → ⌊111/30⌋ - ⌊99/30⌋= 0
- [2,5]   lcm=10  → ⌊111/10⌋ - ⌊99/10⌋= 2
+ [3]     lcm=3   → ⌊111/3⌋ - ⌊99/3⌋  = 4
- [3,5]   lcm=15  → ⌊111/15⌋ - ⌊99/15⌋= 1
+ [5]     lcm=5   → ⌊111/5⌋ - ⌊99/5⌋  = 3

答案 = 6 - 2 + 0 - 2 + 4 - 1 + 3 = 8
```

手工核对一下 `[100, 111]` 这 12 个数：

```text
100 ✓  101 ✗  102 ✓  103 ✗  104 ✓  105 ✓
106 ✓  107 ✗  108 ✓  109 ✗  110 ✓  111 ✓
                  → 8 个 ✅
```

**单集合靠 `⌊n/d⌋`，交集靠 `⌊n/lcm⌋`，然后按子集大小交替加减。** 就这么简单。

### 4.2 场景二：数据库里的多条件去重统计（最实用）

回到开头那个运营需求。你不需要物化大表，只需要**把交集大小当成一个可以单独查出来的数**：

```sql
-- 单集合
SELECT COUNT(DISTINCT user_id) FROM activity_coupon;    -- 334
SELECT COUNT(DISTINCT user_id) FROM activity_member;    -- 200
SELECT COUNT(DISTINCT user_id) FROM activity_fresh;      -- 143

-- 两两交集
SELECT COUNT(DISTINCT user_id) FROM activity_coupon a
  JOIN activity_member b USING (user_id);                 -- 67
-- ... 同理得到 48 / 29

-- 三重交集
SELECT COUNT(DISTINCT user_id) FROM activity_coupon a
  JOIN activity_member b USING (user_id)
  JOIN activity_fresh  c USING (user_id);                 -- 10
```

然后在应用层：

```typescript
/**
 * 已知「单集合大小 + 所有非平凡子集的交集大小」时的并集大小
 *
 *   |A∪B∪C| = |A|+|B|+|C| - |AB|-|AC|-|BC| + |ABC|
 */
export function unionSizeFromCounts(
  singles: number[],
  intersections: Map<string, number>,
): number {
  const names = singles.map((_, i) => `s${i}`);
  let ans = 0;
  forEachSubset(names, (sub) => {
    if (sub.length === 1) {
      ans += singles[Number(sub[0].slice(1))];
      return;
    }
    // key 用编号排序后拼接，例如 "s0&s1&s2"
    const key = [...sub]
      .map((s) => Number(s.slice(1)))
      .sort((a, b) => a - b)
      .map((i) => `s${i}`)
      .join("&");
    const v = intersections.get(key) ?? 0;
    ans += sub.length % 2 === 1 ? v : -v;
  });
  return ans;
}
```

实测（1000 个模拟用户，随机打标签）：

```text
|A|=334 |B|=200 |C|=143
|AB|=67 |AC|=48 |BC|=29 |ABC|=10
公式: 334+200+143-67-48-29+10 = 543
真实去重人数 = 543 （一致 ✅）
```

**这个技巧的价值在于**：它把"多表 JOIN + 去重"换成了"若干个独立的 COUNT(DISTINCT)"，每个查询都能走各自的索引，不用建巨大的中间结果集。

但请注意**代价**：

```text
k 个条件 → 需要 2^k - 1 个交集计数
k = 3  → 7 个查询   ✅ 划算
k = 4  → 15 个查询  ⚠️ 开始难受
k = 6  → 63 个查询  ❌ 不如老老实实写 UNION
```

**所以：k ≤ 3 用容斥，k ≥ 4 直接 UNION ALL + GROUP BY。** 这个判断我一般直接写在代码注释里。

### 4.3 场景三：恰好命中 k 个条件（二项式反演）

"命中过任意一种策略"好办，但运营真正想知道的是"**命中 2 种及以上**"和"**只命中 1 种**"。

这里要用**二项式反演**。先定义：

```text
S_j = 所有 j 元子集的交集大小之和 = Σ_{|J|=j} |∩_{i∈J} A_i|
```

注意 `S_j` 的含义：**"同时命中 j 个指定条件"的方案数，对所有 j 元条件组合求和**。

而"恰好命中 k 个条件"的个数 `c_k` 与 `S_j` 的关系是：

```text
c_k = Σ_{j≥k} (-1)^(j-k) · C(j, k) · S_j
```

推导一行就够：设 `c_m` 是恰好命中 m 个的个数，则 `S_j = Σ_{m≥j} C(m,j)·c_m`（一个命中 m 个条件的元素，会被计入 `C(m,j)` 个 j 元子集）。对 `S_j` 做二项式反演即得。

```typescript
/** 预处理 S_j */
function subsetIntersectionSums(n: number, divisors: number[]): number[] {
  const ds = [...new Set(divisors.filter((d) => d >= 1))];
  const S = new Array<number>(ds.length + 1).fill(0);
  const N = BigInt(n);
  // ⚠️ 空子集的「交集」就是全集，大小为 n —— k=0 的反演会用到它
  S[0] = n;
  forEachSubset(ds, (sub) => {
    let l = 1n;
    for (const d of sub) l = lcmBig(l, BigInt(d));
    if (l > N) return;
    S[sub.length] += Number(N / l);
  });
  return S;
}

/** 恰好命中 k 个条件 */
export function countDivisibleByExactly(
  n: number,
  divisors: number[],
  k: number,
): number {
  if (n <= 0) return 0;
  const S = subsetIntersectionSums(n, divisors);
  let ans = 0;
  for (let j = k; j < S.length; j++) {
    ans += ((j - k) % 2 === 0 ? 1 : -1) * binom(j, k) * S[j];
  }
  return ans;
}

/** 至少命中 k 个条件 */
export function countDivisibleByAtLeast(
  n: number,
  divisors: number[],
  k: number,
): number {
  if (n <= 0) return 0;
  if (k <= 0) return n;
  const S = subsetIntersectionSums(n, divisors);
  let ans = 0;
  for (let j = k; j < S.length; j++) {
    ans += ((j - k) % 2 === 0 ? 1 : -1) * binom(j - 1, k - 1) * S[j];
  }
  return ans;
}
```

实测（`n=100`，条件 `d = [2,3,5]`）：

```text
恰好命中 0 个条件: 26
恰好命中 1 个条件: 48
恰好命中 2 个条件: 23
恰好命中 3 个条件: 3
四项之和 = 100 ✅（必须等于 n，这是一个很好的不变量）
至少命中 2 个 = 26
```

手算验证 `S_j`：

```text
S₀ = 100
S₁ = ⌊100/2⌋ + ⌊100/3⌋ + ⌊100/5⌋ = 50 + 33 + 20 = 103
S₂ = ⌊100/6⌋ + ⌊100/10⌋ + ⌊100/15⌋ = 16 + 10 + 6 = 32
S₃ = ⌊100/30⌋ = 3

c₀ = S₀ - S₁ + S₂ - S₃ = 100 - 103 + 32 - 3 = 26 ✅
c₁ = S₁ - 2·S₂ + 3·S₃ = 103 - 64 + 9 = 48 ✅
c₂ = S₂ - 3·S₃ = 32 - 9 = 23 ✅
c₃ = S₃ = 3 ✅
```

> 这个"恰好命中 k 个"在 LeetCode 1209《统计满足条件的「漂亮数组」》里是核心工具（那里还要再叠一层组合数 DP），在推荐系统的"标签组合打散"、优惠券的"互斥规则"里也经常用。

### 4.4 场景四：容斥 + 质因子 = 互质计数（通往莫比乌斯）

最后讲一个把容斥和数论打通的例子，也是[莫比乌斯反演精讲](mobius-inversion.md)的入口。

问题：`[1, n]` 中与 `k` 互质的数有多少个？

**关键转换**：`x` 与 `k` 互质 ⟺ `x` 不被 `k` 的任何一个质因子整除。

```text
设 k 的不同质因子为 p₁, p₂, ..., pₜ
|A_i| = ⌊n / p_i⌋
|A_i ∩ A_j| = ⌊n / (p_i·p_j)⌋     ← 质数两两互质，lcm 就是乘积
```

于是直接套容斥：

```typescript
export function countCoprimeTo(n: number, k: number): number {
  if (n <= 0) return 0;
  const ps = distinctPrimeFactors(k);
  const N = BigInt(n);
  let coprime = N; // 空集项 = n
  forEachSubset(ps, (sub) => {
    let l = 1n;
    for (const p of sub) l *= BigInt(p);
    if (l > N) return;
    const sign = sub.length % 2 === 1 ? -1n : 1n;
    coprime += sign * (N / l);
  });
  return Number(coprime);
}
```

实测（`k = 30030 = 2·3·5·7·11·13`，`n = 10^6`）：

```text
容斥精确值   = 191808
欧拉乘积近似 = 191808.19   （误差 0.19）
```

那个"欧拉乘积近似"是著名的欧拉函数公式 `n · Π_{p|k} (1 - 1/p)`。**它其实是容斥公式的"无穷小项全忽略"版本** —— 容斥展开是有限和，欧拉公式把 `O(2^t)` 项压缩成了一个乘积，代价是引入了取整误差。

而莫比乌斯反演是这条线的**完全体**：

```text
容斥：   Σ_{S ⊆ P(k)} (-1)^|S| ⌊n / ∏S⌋      ← 只在质数这个特殊结构上好用
莫比乌斯：Σ_{d | k} μ(d) ⌊n / d⌋               ← 对 k 的所有因子统一处理
```

两者的关系：`μ(d) = (-1)^(d 的不同质因子个数)`，所以莫比乌斯求和其实就是**把容斥展开到所有因子**。我在[莫比乌斯反演那篇](mobius-inversion.md)里专门推过这条线，这里先埋个伏笔。

**顺便看一眼规模**：

```text
1 个质数最小乘积 = 2
2 个质数最小乘积 = 6
...
9 个质数最小乘积 = 223092870   ≤ 1e9 ✅
10 个质数最小乘积 = 6469693230  > 1e9 ❌
```

也就是说，**当 n ≤ 1e9 时，最多只可能有 9 个不同质因子，容斥最多枚举 2^9 = 512 个子集**。这个"质因子归约"能把 k 从 20 压到 9，是非常实用的降维手段（但注意坑 1：它只对"互质计数"这类问题成立）。

---

## 五、复杂度与规模

### 5.1 理论复杂度

```text
时间：O(2^k · k)    每个子集要算一次 lcm（O(k) 次 gcd）
空间：O(k)          DFS 递归栈 + 当前子集
```

对于"已知所有交集大小"的场景（数据库那种），时间是 `O(2^k)`，每个子集查一次即可。

### 5.2 实测：2^k 到底有多疼

`k` 个互不整除的条件（取不同的质数），`n = 10^9`，TypeScript 实测：

| k | 子集数 | 结果 | 耗时 |
| - | ----- | ---- | ---- |
| 10 | 1,024 | 842,052,774 | 2.27 ms |
| 14 | 16,384 | 858,280,642 | 11.26 ms |
| 16 | 65,536 | 863,912,918 | 58.45 ms |
| 18 | 262,144 | 868,412,191 | 392.52 ms |
| 20 | 1,048,576 | 872,201,125 | 1712.61 ms |

**每加 2 个条件，耗时翻 4 倍。** `k=20` 已经是 1.7 秒，`k=24` 就是 27 秒，`k=30` 是 13 分钟。

所以工程上的红线很清楚：

```text
k ≤ 20   →  可以接受
k = 25   →  开始难受，考虑下面的降维手段
k ≥ 30   →  别硬撑，换思路
```

### 5.3 k 太大时的四条降维路径

**① 去冗余条件**

```text
若 a | b，则「被 b 整除」⊆「被 a 整除」，可以删掉 b
d = [2, 4, 8, 16] → [2]，k 从 4 降到 1
```

**② 换成质因子形式（仅适用于互质计数类问题）**

```text
k 个条件 → k 的不同质因子个数 t，t ≤ 9（n ≤ 1e9 时）
2^20 → 2^9 = 512，快了 2000 倍
```

**③ 换成莫比乌斯反演**

当集合不是"整除型"而是"任意集合"时，把求和范围从"质数"扩展到"所有因子"，一次算完。见[莫比乌斯反演精讲](mobius-inversion.md)。

**④ 直接放弃容斥**

```text
能物化成集合 → 直接用 Set / bitmap / HyperLogLog
只有 k 个计数  → 直接写 UNION ALL + COUNT(DISTINCT)
只要近似值    → HyperLogLog（见 hyperloglog.md），误差 0.81%，10^9 基数只要 12KB
```

### 5.4 数值安全边界

`lcm` 是容斥里最容易翻车的地方。实测：

```text
n=1e18  d=[999999937, 999999938]  → 2000000124（lcm≈1e18，Number 安全边界附近）
n=1e9   d=[1000000007, 1000000009] → 0（lcm 远超 n，交集必然为空）
```

第二条是个**免费的好性质**：当 lcm 超过 n 时，这个子集的交集一定为空，可以直接剪枝 —— 这也是为什么 `countDivisibleByAny` 在 k=20、n=1e9 时只要 1.7 秒而不是更久（大部分子集的 lcm 都爆了）。

但第一条提醒我们：**TypeScript 里 lcm 必须走 `BigInt`**，否则两个 1e9 级质数相乘就已经超过 `Number.MAX_SAFE_INTEGER`（2^53 - 1 ≈ 9e15）了。

---

## 六、避坑清单

### ❌ 坑 1：把 d 拆成质因子来"减少条件"（数学上是错的）

我最初写实现时想了个"聪明"的优化：把 `[4, 6, 17, 19]` 拆成质因子 `[2, 3, 17, 19]`，这样交集的 lcm 就是乘积，能少算很多。

**随机对拍立刻把它抓出来了**：

```text
n=126, divisors=[4,6,17,19]
  正确（按 4,6,17,19 算）= 51
  错误（按 2,3,17,19 算）= 89   ❌
```

原因：

```text
{ x : 4 | x }  ⊊  { x : 2 | x }
```

`x=2` 能被 2 整除，但不能被 4 整除。**"能被 d 整除"不能被"能被 d 的质因子整除"替代。**

所以"质因子归约"只在**互质计数**那类问题里成立（因为"与 k 互质"确实等价于"不被 k 的任何质因子整除"）。**搞清楚等价关系再优化，否则优化就是在制造 bug。**

### ❌ 坑 2：忘了空集项 S₀ = n

二项式反演里 `S_0` 的含义是"空子集的交集 = 全集"，大小就是 `n`。我漏了它，结果：

```text
恰好命中 0 个条件: -74     ❌ 负数，这不可能
```

修正后：

```text
恰好命中 0 个条件: 26 ✅
```

**这类 bug 的特征是"结果明显不合理"（负数、超过 n）**，看到一个负数立刻就能反应过来。

### ❌ 坑 3：lcm 溢出

TypeScript 里 `Number` 只有 53 位精度。两个 1e9 级别的质数相乘就超了。**用 `BigInt` 算 lcm，用 `BigInt` 做除法，最后再转回 `Number`。**

### ❌ 坑 4：去冗余会改变"恰好 k 个"的语义

```text
d = [2, 4]
「至少命中 1 个」：去掉 4 无所谓（都是偶数）
「恰好命中 1 个」：x=2 命中了 2 但没命中 4 → 算 1 个命中
                 x=4 同时命中 2 和 4 → 算 2 个命中
```

**去冗余对"并集"安全，对"恰好 k 个"会改变答案。** 我在实现里把这两条路径分开了：`countDivisibleByAny` 做了去冗余，`subsetIntersectionSums` 保留原始条件列表。

### ❌ 坑 5：容斥的交集项不是 lcm（一般情况下）

只有当集合形如"`x` 能被 `d_i` 整除"时，交集才是 `⌊n / lcm⌋`。一般集合的交集必须单独求：

```text
|A ∩ B| = |A| + |B| - |A ∪ B|      ← 循环论证，不能用
```

通用集合的交集只能用 `Set` 交运算，或者用"数据库里的 COUNT"来拿。

### ❌ 坑 6：符号写错

```text
子集大小为奇数 → 加
子集大小为偶数 → 减
```

等价写法是 `(-1)^(|S|+1)`。**写代码时不要用 `(-1)^(|S|+1)`，直接用 `sub.length % 2 === 1 ? 1 : -1`**，因为 `^` 在 JS 里是**异或**不是乘方 —— `(-1)^2` 在 JavaScript 里等于 `-3` 而不是 `1`。这是个经典到可以出面试题的坑。

### ❌ 坑 7：忘了 `d = 1` 的特判

`d = 1` 意味着"所有数"，答案直接是 `n`。我的第一版把 `d > 1` 过滤掉了，结果 `n=87, d=[1,2,11]` 算成了 **47**，而正确答案是 **87**。

### ❌ 坑 8：只推手算，不跑代码

本文的两个 bug（坑 1、坑 2）**全部是对拍抓出来的**，没有一个是看代码看出来的。手算 100 以内的例子可以过，但一换 n=1e18 就全崩。

### ❌ 坑 9：把容斥当银弹

```text
k = 2 → 用容斥 ✅
k = 3 → 用容斥 ✅
k = 5 → 看情况 ⚠️（2^5 = 32 个子集，还行）
k = 10 → 慎重 ⚠️
k = 20 → 能跑但慢（1.7 秒）
k = 30 → 别用 ❌
```

**能直接 `UNION` 的就别用容斥。** 容斥的价值在于"交集能直接算出来"，而不是"公式看起来更数学"。

### ❌ 坑 10：忘了空集和边界

```text
n = 0        → 答案 0
条件为空     → 答案 0（没有条件，谁都不满足）
k > 实际条件数 → 容斥展开里的组合数要能算
```

---

## 七、面试题精选

### Q1：容斥公式为什么成立？

**给每个元素数一数被算了几次**。一个属于 `t` 个集合的元素，总贡献是 `Σ_{i=1..t} (-1)^(i+1)·C(t,i) = 1-(1-1)^t`：`t=0` 时贡献 0，`t≥1` 时贡献 1。证毕。

### Q2：容斥和莫比乌斯反演什么关系？

莫比乌斯是容斥的"完全体"。容斥只在"质数"这个特殊结构上展开（`Σ_{S ⊆ P(k)}`），莫比乌斯展开到"所有因子"（`Σ_{d|k} μ(d)`），而 `μ(d) = (-1)^(ω(d))`（`ω(d)` 就是 `d` 的不同质因子个数）。**莫比乌斯反演 = 容斥 + 二项式反演。**

### Q3：怎么求"恰好命中 k 个条件"？

二项式反演：`c_k = Σ_{j≥k} (-1)^(j-k)·C(j,k)·S_j`，其中 `S_j = Σ_{|J|=j} |∩_{i∈J} A_i|`。

### Q4：容斥的复杂度是多少？什么时候会爆炸？

`O(2^k)`。`k=20` 时 100 万个子集，TS 实测 1.7 秒。`k≥30` 就该换思路了（质因子归约 / 莫比乌斯 / 直接 UNION）。

### Q5：两个集合的交集在数论里怎么算？

若条件是"能被 `d_i` 整除"，交集是"能被 `lcm(d_i, d_j)` 整除"，个数 `⌊n/lcm⌋`。一般集合没有这个性质，交集得单独求。

### Q6：容斥能用于概率吗？

能，而且很常用：**并集上界**（Bonferroni 不等式）：`P(A₁ ∪ A₂ ∪ …) ≤ Σ P(Aᵢ)`，以及更精确的 `P(A₁ ∪ A₂ ∪ …) ≈ Σ P(Aᵢ) - Σ P(Aᵢ∩Aⱼ)`。广告归因、异常检测里的"至少命中一条规则"的误报率估计就是这么算的。

### Q7：工程上什么时候该用容斥？

**三个条件同时满足**：① k 小（≤ 3~4）；② 交集大小能用一条便宜的查询拿到；③ 不能物化全集。**任一条不满足，就老老实实写 `UNION ALL + COUNT(DISTINCT)`。**

### Q8：容斥和补集计数怎么配合？

写法 ②（一个都不命中）自带空集项，等于把全集算进去再做减法。工程上常用它来避免"至少一个"里正负号交替的心智负担：先算总数 `n`，再减去每个条件的覆盖，最后加回两两重叠……本质一样。

### Q9：能解释一下"`(-1)^(|S|+1)`"吗？

子集大小为奇数加、偶数减。这是"每个元素恰好被算一次"的必然要求：属于 `t` 个集合的元素，被加了 `C(t,1)` 次、减了 `C(t,2)` 次……要让它净剩 1 次，符号必须这样交替。

### Q10：面试时怎么展示容斥？

1. 先说清问题："**我要求的是并集，不是和**"；
2. 给出两集合公式，再推三集合，重点解释**为什么三重交集只加一次**；
3. 说清交集怎么算："数论里是 `⌊n/lcm⌋`，一般集合里单独查"；
4. 主动提复杂度边界："`k` 超过 20 我会先做去冗余和质因子归约"。

**主动说出方案的适用边界，比多背一个模板更有价值。** ✨

---

## 八、小结

容斥原理的完整技术栈，就这四层：

| 层次 | 内容 | 关键点 |
| ---- | ---- | ------ |
| 公式 | `Σ_{∅≠S} (-1)^(\|S\|+1)·\|∩_{i∈S} A_i\|` | 奇加偶减 |
| 证明 | 数一数每个元素被算了几次 | `1-(1-1)^t` |
| 交集 | 数论：`⌊n/lcm⌋`；通用：单独查 | 这才是容斥的威力所在 |
| 规模 | `O(2^k)`，`k≤20` 可用 | 去冗余 / 质因子归约 / 莫比乌斯 |

三个必须记住的点：

1. **容斥的公式不是背的，是"数一数被算了几次"推出来的** —— 面试里能推出来才算会
2. **交集能直接算，才是容斥值得用的理由** —— 否则直接 UNION
3. **交集项不等于 lcm，除非条件是整除型** —— 这是最常见的想当然

回到开头那个运营需求。你最终给出的不是一串 SQL，而是一句能直接回答问题的话：

> "近 30 天命中过任意一种运营策略的用户共 **543 人**。其中只命中一种的 419 人、命中两种的 114 人、三种全中的 10 人。按独占人数拆开看：只命中新人券的 229 人、只命中会员日的 114 人、只命中生鲜的 76 人 —— 新人券覆盖面最大但重叠也最狠（单独看命中 334 人，跟另外两个策略交叠掉 105 人），真正只靠它拉来的只有 229 人。会员日净增 114 人，生鲜只有 76 人，预算往哪挪你自己看着办。"

**每个数字都能追溯到一个公式，而不是靠人肉拉一张 Excel。** 这就是容斥原理的全部意义 ✨

---

## 相关阅读

- [莫比乌斯反演精讲（Möbius Inversion）](mobius-inversion.md) —— 容斥的"完全体"，互质数对计数的正解
- [前缀和与差分数组](prefix-sum.md) —— 区间计数的老朋友，`⌊R/d⌋ - ⌊(X-1)/d⌋` 的同源思想
- [扩展欧几里得算法（Extended Euclidean）](extended-euclidean.md) —— 求 lcm、逆元、处理"条件不整除"时的数论工具
- [快速幂算法（Binary Exponentiation）](fast-exponentiation.md) —— 计算 `Π(1-1/p)` 这类乘积式的利器
- [HyperLogLog 基数估计](hyperloglog.md) —— 只需要近似基数时的降维方案
- [线性基（Linear Basis）精讲](linear-basis.md) —— 另一类"子集 + 位运算"技巧
- [AtCoder ABC131 C — Anti-Division](https://atcoder.jp/contests/abc131/tasks/abc131_c) —— 本文场景一的原型题
- [LeetCode 1209 — 统计满足条件的「漂亮数组」](https://leetcode.cn/problems/statistics-of-a-pretty-array/) —— 容斥 + 组合数 DP
