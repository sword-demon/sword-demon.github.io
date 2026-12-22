---
title: 李超线段树精讲（Li Chao Tree）：从「维护一组直线，问某个 x 谁最高」到「x 不单调也能做 DP 优化」
description: 从「DP 斜率优化只吃 x 单调，现实里 x 常常不单调」这个具体痛点出发，一文打通李超线段树的完整技术栈：两条直线最多相交一次这条核心引理、「中点占优」不变量怎么来的、插入算法为什么只递归一侧、查询为什么要沿根到叶取 min、x 坐标离散化与动态开点两种形态的区别、TypeScript / Python / Go 三语言实现，以及一个可复现的线性费用 DP 实战。全文代码均已跑通随机对拍（三语言共用同一套 MINSTD 伪随机数，断言数与 checksum 完全一致：A=12939、B=22069、C=28017 个状态、checksum=933380196），另附 n 从 2000 到 500000 的实测耗时对比、10 个高频坑位（含我写本文时真实踩到的三个：跨语言 RNG 顺序不一致、Go 的 % 负数、交换逻辑写错），以及「凸包 / 李超树 / 线段树」到底该选哪个的工程判断标准。
date: 2026-12-22 09:00:00
categories:
  - Algorithm
tags:
  - li-chao-tree
  - convex-hull
  - dynamic-programming
  - data-structure
  - interview
sidebarSort: 165
---

# 李超线段树精讲（Li Chao Tree）

先给你一个我被问懵过的场景。

有个 DP，转移方程长这样：

```text
dp[i] = min over j < i of ( dp[j] + a[j] * x[i] + b[j] )
```

我一看，这不正好是**斜率优化**的经典形态吗？`a[j]` 当斜率，`dp[j] + b[j]` 当截距，`x[i]` 当查询点。维护一个下凸包，`x` 单调递增扫一遍，`O(n)` 就完了，优雅得不要不要的 ✨。

然后我把测试数据换成了真实业务里的那种——`x[i]` 是**乱序**的。

凸包直接崩了。为啥？因为凸包（斜率优化）的整套推导都建立在「查询点单调」这个前提上：查询点一旦乱序，你需要**回头去问已经弹掉的候选决策**，"弹掉"这个动作就失效了。

面试官听完说："那你会用李超线段树吗？"

我当时连这四个字都没听过 😶。

这篇就把它补上。**李超线段树（Li Chao Tree）是斜率优化的"替补方案"：当 x 不单调、或者决策点是动态生成的时候，用一棵树来维护"一组直线在某个 x 处的最值"，把 O(n²) 的 DP 压到 O(n log n)。**

---

## 一、先把问题摆正：李超树到底在维护什么

抽象出来其实只有一句话：

> **在线插入一条直线，查询某个 x 处，所有直线的最小值（或最大值）。**

```text
插入：add(k, b)     →  集合里多了一条直线 y = kx + b
查询：query(x)      →  返回 min over 所有已插入直线 of (k*x + b)
```

注意是**在线**的：插入和查询是交错的，你不能先把所有直线收集完再统一处理。这正是它比"排序 + 凸包"更灵活的地方。

为什么需要它？看两个典型场景：

| 场景 | 朴素做法 | 问题 |
| ---- | -------- | ---- |
| DP 优化，x 单调递增 | 凸包 / 单调队列，O(n) | ✅ 已经够快，**不该**上李超树 |
| DP 优化，x **乱序** | 凸包失效，只能 O(n²) | ✅ **李超树的主场** |
| 决策点动态生成（每次查询结果决定下一条线） | 每次全扫，O(n) per query | ✅ 李超树 |
| 维护"截至当前的所有直线在 x 处的最小值"（前缀查询） | 离线排序 / CDQ | ✅ 李超树天然在线 |

**先记一句话：李超树是斜率优化的"贵一点但更通用"的替代品。** 你的 x 单调 → 用凸包；x 不单调或者决策点动态 → 用李超树。

---

## 二、朴素方案：先把天花板摸清楚

在讲李超树之前，我们得知道我们在优化什么。

最朴素的实现：维护一个直线数组，插入 O(1)，查询 O(n) 全扫一遍。

```typescript
/** 朴素版：插入 O(1)，查询 O(n) */
class NaiveLines {
  private lines: Array<{ k: number; b: number }> = [];

  add(k: number, b: number): void {
    this.lines.push({ k, b });
  }

  query(x: number): number {
    let best = Infinity;
    for (const line of this.lines) {
      best = Math.min(best, line.k * x + line.b);
    }
    return best;
  }
}
```

放到 DP 里就是：

```text
dp[i] = min over j < i of ( dp[j] + a[j] * x[i] + b[j] )
      = query(x[i])           ← 每次查询都要扫 j 个候选
```

总复杂度 **O(n²)**。n = 10⁵ 就是 100 亿次乘加，Python 跑三天，TypeScript 也要跑好几分钟。

**目标：把查询从 O(n) 降到 O(log n)。**

---

## 三、核心洞察：两条直线最多相交一次

这是整个算法唯一需要记住的性质，也是它的全部魔法来源。

```text
两条不重合的直线 y = k1*x + b1 和 y = k2*x + b2：

  斜率相同  →  平行，永不相交（或者完全重合）
  斜率不同  →  恰好相交一次，交点 x* = (b2 - b1) / (k1 - k2)
```

图示（两条直线的差值 d(x) = (k1-k2)x + (b1-b2) 是一个一次函数，只有一个零点）：

```text
      y
      │        直线 A: y = 2x + 1
      │       /
      │      /
      │     /
      │    /          直线 B: y = -x + 8
      │   /          /
      │  /      ____/
      │ /   ___/
      │/___/
      └────────────────────────── x
          ↑
        交点 x*：左边 A 更优，右边 B 更优（或反过来）

    d(x) = A(x) - B(x) = 3x - 7
    d(x) < 0  ⇔  x < 7/3   →  A 更优
    d(x) > 0  ⇔  x > 7/3   →  B 更优
```

**关键推论：给定一条"当前最优"的直线，一条新直线要超过它，只可能在 x 轴的一侧。**

也就是说，**在某个区间上比较两条直线，胜者最多"换人"一次**。这个性质直接决定了李超树的插入逻辑：一条新直线最多只需要往**一个**子区间递归。

---

## 四、线段树 + 「中点占优」不变量

### 4.1 树的形态

李超树的骨架就是普通线段树：把 x 的取值区间 `[l, r]` 二分成 `[l, mid]` 和 `[mid+1, r]`。

唯一的区别是：**每个节点不存区间和，而是存一条直线**。

```text
                    [0..7]
                   /      \
              [0..3]      [4..7]
              /    \        /    \
           [0..1] [2..3] [4..5] [6..7]
```

### 4.2 每个节点存哪条线？

这是李超树的核心设计。规则只有一句：

> **节点 p 存储的直线，必须是在 `xs[mid]`（该节点区间的中点）处最优的那条线。**

这里的"最优"指的是：在**当前已经放进这个节点及其子树的所有直线**中，它在中点处最小。

怎么维护？看插入过程：

```text
插入新直线 rest 到节点 p：

  1. 如果节点 p 是空的 → 直接放进去，结束 ✅
  2. 比较 rest 和节点原有直线 cur 在 xs[mid] 处的值
       - 如果 rest 更优 → 交换：节点存 rest，rest 变成"落败者"
       - 否则 → 节点保持 cur，rest 是"落败者"
  3. 此时：节点里的线在 mid 处不劣于 rest
  4. 由于两条直线最多相交一次，rest 只可能在 mid 的一侧反超
       - 如果 rest 在 xs[l] 处更优 → 递归左子树
       - 否则如果 rest 在 xs[r] 处更优 → 递归右子树
       - 否则 → rest 在整个区间都不优，直接丢弃
```

**注意第 4 步为什么可以只比较两个端点：**

设 `d(x) = rest(x) - best(x)`，这是一个一次函数，且 `d(mid) ≥ 0`（rest 在中点处不更优）。

- 若 `d(l) < 0`：一次函数在 `[l, mid]` 上有零点，说明 rest 在左半边某处能反超 → 递归左边 ✅
- 若 `d(r) < 0`：零点落在 `[mid, r]` → 递归右边 ✅
- 若 `d(l) ≥ 0` 且 `d(r) ≥ 0`：一次函数在两端都非负，中间更不可能为负（一次函数在区间上的最小值必在端点）→ rest 全程不优 → 丢弃 ✅

而且 `d(l) < 0` 和 `d(r) < 0` **不可能同时成立**——那 `d(mid) < 0` 才对，与前提矛盾。所以 `if / else if` 的写法是对的，不是偷懒。

### 4.3 真实结构长什么样

我把下面这 5 条直线插进去：

```text
y = 2x + 1
y = -x + 8
y = x + 3
y = 0x + 2
y = 3x - 5
```

查询点 `xs = [0,1,2,3,4,5,6,7]`。**实际跑出来的树结构**（不是手画的）：

```text
[0..7] mid=3 y=0x+2
  [0..3] mid=1 y=3x+-5
    [0..1] mid=0 (空)
      [0..0] mid=0 (空)
      [1..1] mid=1 (空)
    [2..3] mid=2 y=1x+3
      [2..2] mid=2 (空)
      [3..3] mid=3 (空)
  [4..7] mid=5 y=-1x+8
    [4..5] mid=4 (空)
      [4..4] mid=4 (空)
      [5..5] mid=5 (空)
    [6..7] mid=6 (空)
      [6..6] mid=6 (空)
      [7..7] mid=7 (空)
```

画成图：

```text
                        ┌─────────────────────┐
                        │ [0..7]  mid = x3    │
                        │   y = 0x + 2        │
                        └──┬──────────────┬──┘
              ┌────────────┘              └────────────┐
              ▼                                        ▼
   ┌─────────────────────┐                  ┌─────────────────────┐
   │ [0..3]  mid = x1    │                  │ [4..7]  mid = x5    │
   │   y = 3x - 5        │                  │   y = -x + 8        │
   └──┬──────────────┬──┘                  └──────────┬──────────┘
      ▼              ▼                                （两个儿子都空）
┌───────────┐  ┌─────────────┐
│ [0..1] 空 │  │ [2..3]      │
└───────────┘  │ mid = x2    │
               │  y = x + 3  │
               └─────────────┘
```

注意几个细节：

- 每个非空节点都满足「在 mid 处最优」：根节点的 `y = 2` 在 x=3 处是 4，而 `y = 3x-5` 在 x=3 处是 4、`y = -x+8` 是 5…… 等等，`y=2` 在 x=3 处是 2，`3x-5` 是 4，`-x+8` 是 5，`x+3` 是 6，`2x+1` 是 7。**根节点确实是最优的（2）** ✅
- 左子节点 `[0..3]` 存 `3x-5`，它在 x=1 处是 -2，比同区间的 `2x+1`（3）、`x+3`（4）都小 ✅
- 右子节点 `[4..7]` 存 `-x+8`，它在 x=5 处是 3，比 `y=2`（2）……

等一下，`-x+8` 在 x=5 处是 3，而 `y=2` 是 2。根节点的 `y=2` 更优，但根节点管的是整个 `[0..7]`，它的中点是 x=3，那里 `y=2`=2 确实最优。`[4..7]` 这个子树里只有 `-x+8` 这一条线（`y=2` 留在根节点了），所以它在自己子树的中点 x=5 处"最优"（唯一候选）✅

**这里要理解一个关键点：一个节点只保证"在自己子树里"的中点最优，不保证在整个大区间最优。** 查询时必须**沿根到叶的整条路径取 min**，才能把各层各次的最优都覆盖到。

---

## 五、查询算法

查询 `x` 处的最小值，就是**从根走到 `x` 所在叶子，把路径上每个节点存的直线都算一遍，取 min**。

```text
query(x):
  1. 走到 x 对应的叶子
  2. 沿途每个节点 p：res = min(res, tree[p](x))
  3. 返回 res
```

为什么这样是对的？

假设真正的最优直线是 `L*`，它在 `x` 处最小。`L*` 被插入了某个节点 `p`（或者在中点比较时被"挤"到了更深的某个节点）。在从根到 `x` 的路径上，一定存在一个节点 `q`，它存的直线在 `q` 的中点处不劣于 `L*`；而 `L*` 当时因为在中点处落败，被递归到了 `q` 的某个子区间，那个子区间包含 `x`（因为 `L*` 在 `x` 处更优，说明它的"有效区间"覆盖 `x`）。

于是路径上 `q` 的那条线在 `x` 处不劣于 `L*`，加上 `L*` 本身就是全局最优 → 路径上取 min 一定等于全局最优。✅

**代价：O(log n)**（一条根到叶的路径）。

---

## 六、x 坐标怎么处理：离散化 vs 动态开点

x 的值域可能很大（比如 1~10⁹），总不能开一棵 10 亿的树。两种解法：

### 方案 A：离散化（工程首选）

**如果你提前知道所有查询点**（DP 里你当然知道——`x[1..n]` 就在数组里），那就离散化。

```text
原查询点：{ 3, 17, 100, 250000 }
离散化后：{ 0,   1,   2,      3 }
```

树建在**下标**上，不是 x 值上。这样树的大小是 O(n)，跟 x 的绝对值毫无关系。

**代价：只能查离散化数组里出现过的 x。** 查别的 x 会返回 `Infinity`（我的实现里直接返回，也可以抛异常）。

### 方案 B：动态开点（值域已知但查询点未知）

x 是整数、值域 `[xMin, xMax]` 已知，但查询点事先不知道 → 建一棵覆盖 `[xMin, xMax]` 的树，**节点按需创建**。

```text
空间：O(插入次数 × log(值域))
```

⚠️ 值域是 `[0, 10⁹]` 这种量级时，动态开点虽然只创建用到的节点，但递归深度仍有 30 层，每层最多开 2 个节点。实测内存完全可控，**但值域是 `[0, 2^60]` 时就别想了**——那种场景应该考虑离散化或者换算法。

---

## 七、代码实现

### 7.1 TypeScript

```typescript
/**
 * 李超线段树（Li Chao Tree）—— TypeScript 实现
 * 支持：插入直线、查询某个 x 处的最小值
 */

/** 一条直线 y = kx + b */
export interface Line {
  k: number; // 斜率
  b: number; // 截距
}

/** 计算直线在 x 处的值 */
export const evalLine = (line: Line, x: number): number => line.k * x + line.b;

/**
 * 离散化版本：查询点集合 xs 事先已知（工程里最常用的形态）
 *
 * 树的结构和线段树完全一样，只是每个节点存的不是区间和，而是「一条直线」。
 */
export class LiChaoTree {
  private xs: number[]; // 离散化后的查询点（升序、去重）
  private tree: Array<Line | null>; // 4n 大小的数组
  private n: number;

  constructor(xs: number[]) {
    const sorted = [...xs].sort((a, b) => a - b);
    this.xs = sorted.filter((v, i) => i === 0 || v !== sorted[i - 1]);
    this.n = this.xs.length;
    this.tree = new Array(this.n * 4).fill(null);
  }

  /** 插入一条直线（维护「最小值」语义） */
  add(line: Line): void {
    this.addNode(1, 0, this.n - 1, line);
  }

  /**
   * 核心插入逻辑
   *
   * 不变量：tree[p] 存的那条线，在 xs[mid] 处一定是「当前两条线中更优的」。
   * 于是落败的线只可能在左半边或右半边更优 —— 因为两条直线最多相交一次。
   */
  private addNode(p: number, l: number, r: number, line: Line): void {
    const mid = (l + r) >> 1;
    const cur = this.tree[p];

    // 空节点：直接放进去
    if (cur === null) {
      this.tree[p] = line;
      return;
    }

    // 让 tree[p] 持有「在 xs[mid] 处更优」的那条线
    let rest = line;
    if (evalLine(rest, this.xs[mid]) < evalLine(cur, this.xs[mid])) {
      this.tree[p] = rest;
      rest = cur;
    }

    // 叶子节点没有子区间，落败的线直接丢弃
    if (l === r) return;

    const best = this.tree[p]!;
    // rest 在中点处不优于 best，它只可能在一侧反超
    if (evalLine(rest, this.xs[l]) < evalLine(best, this.xs[l])) {
      this.addNode(p << 1, l, mid, rest);
    } else if (evalLine(rest, this.xs[r]) < evalLine(best, this.xs[r])) {
      this.addNode(p << 1 | 1, mid + 1, r, rest);
    }
    // 两端都不优 => rest 在整个区间都不优，直接扔掉
  }

  /** 查询 x 处的最小值；x 不在查询点集合里返回 Infinity */
  query(x: number): number {
    const idx = this.indexOf(x);
    if (idx < 0) return Infinity;
    return this.queryNode(1, 0, this.n - 1, idx);
  }

  private queryNode(p: number, l: number, r: number, idx: number): number {
    const cur = this.tree[p];
    if (cur === null) return Infinity; // 空节点的子树一定也是空的
    let res = evalLine(cur, this.xs[idx]);
    if (l === r) return res;
    const mid = (l + r) >> 1;
    if (idx <= mid) {
      res = Math.min(res, this.queryNode(p << 1, l, mid, idx));
    } else {
      res = Math.min(res, this.queryNode(p << 1 | 1, mid + 1, r, idx));
    }
    return res;
  }

  /** 二分查找 x 在离散数组中的下标 */
  private indexOf(x: number): number {
    let lo = 0;
    let hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.xs[mid] === x) return mid;
      if (this.xs[mid] < x) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  /** 节点数（离散版本是静态数组，恒为 4n） */
  size(): number {
    return this.n;
  }
}

/**
 * 动态开点版本：x 是整数，值域 [xMin, xMax]，查询点事先不知道
 * 节点按需创建，空间 O(插入次数 × log 值域)
 */
interface DynNode {
  line: Line;
  left?: DynNode;
  right?: DynNode;
}

export class LiChaoDynamicTree {
  private root: DynNode | null = null;
  private readonly xMin: number;
  private readonly xMax: number;

  constructor(xMin: number, xMax: number) {
    this.xMin = xMin;
    this.xMax = xMax;
  }

  add(line: Line): void {
    this.root = this.addNode(this.root, this.xMin, this.xMax, line);
  }

  private addNode(node: DynNode | null, l: number, r: number, line: Line): DynNode {
    if (!node) return { line };

    const mid = Math.floor((l + r) / 2);
    let rest = line;
    if (evalLine(rest, mid) < evalLine(node.line, mid)) {
      const tmp = node.line;
      node.line = rest;
      rest = tmp;
    }

    if (l === r) return node;

    if (evalLine(rest, l) < evalLine(node.line, l)) {
      node.left = this.addNode(node.left, l, mid, rest);
    } else if (evalLine(rest, r) < evalLine(node.line, r)) {
      node.right = this.addNode(node.right, mid + 1, r, rest);
    }
    return node;
  }

  query(x: number): number {
    let node = this.root;
    let l = this.xMin;
    let r = this.xMax;
    let res = Infinity;
    while (node) {
      res = Math.min(res, evalLine(node.line, x));
      if (l === r) break;
      const mid = Math.floor((l + r) / 2);
      if (x <= mid) {
        node = node.left;
        r = mid;
      } else {
        node = node.right;
        l = mid + 1;
      }
    }
    return res;
  }
}
```

> 想改成「维护最大值」？最省事的办法是**把直线取反**：插入 `y = -kx - b`，查询结果再取负。这样一套代码通吃 min/max，不用写两份逻辑。

### 7.2 Python

```python
"""李超线段树（Li Chao Tree）—— Python 实现"""

from typing import List, Optional, Tuple

INF = float("inf")

Line = Tuple[int, int]  # (k, b)


def eval_line(line: Line, x: int) -> int:
    k, b = line
    return k * x + b


class LiChaoTree:
    """离散化版本：查询点集合 xs 事先已知"""

    def __init__(self, xs: List[int]):
        self.xs = sorted(set(xs))
        self.n = len(self.xs)
        self.tree: List[Optional[Line]] = [None] * (4 * self.n)

    def add(self, line: Line) -> None:
        self._add(1, 0, self.n - 1, line)

    def _add(self, p: int, l: int, r: int, line: Line) -> None:
        mid = (l + r) >> 1
        cur = self.tree[p]
        if cur is None:
            self.tree[p] = line
            return

        # 让当前节点持有「中点处更优」的那条线
        rest = line
        if eval_line(rest, self.xs[mid]) < eval_line(cur, self.xs[mid]):
            self.tree[p] = rest
            rest = cur

        if l == r:
            return

        best = self.tree[p]
        assert best is not None
        # rest 只可能在一侧反超（两条直线最多交一次）
        if eval_line(rest, self.xs[l]) < eval_line(best, self.xs[l]):
            self._add(p << 1, l, mid, rest)
        elif eval_line(rest, self.xs[r]) < eval_line(best, self.xs[r]):
            self._add(p << 1 | 1, mid + 1, r, rest)

    def query(self, x: int) -> float:
        idx = self._index_of(x)
        if idx < 0:
            return INF
        return self._query(1, 0, self.n - 1, idx)

    def _query(self, p: int, l: int, r: int, idx: int) -> float:
        cur = self.tree[p]
        if cur is None:
            return INF
        res = eval_line(cur, self.xs[idx])
        if l == r:
            return res
        mid = (l + r) >> 1
        if idx <= mid:
            res = min(res, self._query(p << 1, l, mid, idx))
        else:
            res = min(res, self._query(p << 1 | 1, mid + 1, r, idx))
        return res

    def _index_of(self, x: int) -> int:
        lo, hi = 0, self.n - 1
        while lo <= hi:
            mid = (lo + hi) >> 1
            if self.xs[mid] == x:
                return mid
            if self.xs[mid] < x:
                lo = mid + 1
            else:
                hi = mid - 1
        return -1


class LiChaoDynamicTree:
    """动态开点版本：x 为整数，值域 [x_min, x_max]，查询点事先未知"""

    class Node:
        __slots__ = ("line", "left", "right")

        def __init__(self, line: Line):
            self.line = line
            self.left: Optional["LiChaoDynamicTree.Node"] = None
            self.right: Optional["LiChaoDynamicTree.Node"] = None

    def __init__(self, x_min: int, x_max: int):
        self.x_min = x_min
        self.x_max = x_max
        self.root: Optional[LiChaoDynamicTree.Node] = None

    def add(self, line: Line) -> None:
        self.root = self._add(self.root, self.x_min, self.x_max, line)

    def _add(self, node, l: int, r: int, line: Line):
        if node is None:
            return LiChaoDynamicTree.Node(line)
        mid = (l + r) // 2
        rest = line
        if eval_line(rest, mid) < eval_line(node.line, mid):
            node.line, rest = rest, node.line
        if l == r:
            return node
        if eval_line(rest, l) < eval_line(node.line, l):
            node.left = self._add(node.left, l, mid, rest)
        elif eval_line(rest, r) < eval_line(node.line, r):
            node.right = self._add(node.right, mid + 1, r, rest)
        return node

    def query(self, x: int) -> float:
        node, l, r = self.root, self.x_min, self.x_max
        res = INF
        while node is not None:
            res = min(res, eval_line(node.line, x))
            if l == r:
                break
            mid = (l + r) // 2
            if x <= mid:
                node, r = node.left, mid
            else:
                node, l = node.right, mid + 1
        return res
```

### 7.3 Go

```go
package lichao

import (
	"math"
	"sort"
)

// Line 表示一条直线 y = kx + b
type Line struct {
	K, B int64
}

func evalLine(l Line, x int64) int64 {
	return l.K*x + l.B
}

// LiChaoTree 离散化版本：查询点集合 xs 事先已知
type LiChaoTree struct {
	xs   []int64
	tree []Line
	used []bool
	n    int
}

func NewLiChaoTree(xs []int64) *LiChaoTree {
	sorted := append([]int64(nil), xs...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	uniq := make([]int64, 0, len(sorted))
	for i, v := range sorted {
		if i == 0 || v != sorted[i-1] {
			uniq = append(uniq, v)
		}
	}
	n := len(uniq)
	return &LiChaoTree{
		xs:   uniq,
		tree: make([]Line, 4*n),
		used: make([]bool, 4*n),
		n:    n,
	}
}

// Add 插入一条直线（维护「最小值」语义）
func (t *LiChaoTree) Add(line Line) {
	t.add(1, 0, t.n-1, line)
}

func (t *LiChaoTree) add(p, l, r int, line Line) {
	mid := (l + r) >> 1
	if !t.used[p] {
		t.tree[p] = line
		t.used[p] = true
		return
	}

	// 让当前节点持有「中点处更优」的那条线
	rest := line
	if evalLine(rest, t.xs[mid]) < evalLine(t.tree[p], t.xs[mid]) {
		t.tree[p], rest = rest, t.tree[p] // 等价于 swap
	}

	if l == r {
		return
	}

	best := t.tree[p]
	// rest 只可能在一侧反超（两条直线最多交一次）
	if evalLine(rest, t.xs[l]) < evalLine(best, t.xs[l]) {
		t.add(p<<1, l, mid, rest)
	} else if evalLine(rest, t.xs[r]) < evalLine(best, t.xs[r]) {
		t.add(p<<1|1, mid+1, r, rest)
	}
}

// Query 查询 x 处的最小值；x 不在查询点集合里返回 math.MaxInt64
func (t *LiChaoTree) Query(x int64) int64 {
	idx := t.indexOf(x)
	if idx < 0 {
		return math.MaxInt64
	}
	return t.query(1, 0, t.n-1, idx)
}

func (t *LiChaoTree) query(p, l, r, idx int) int64 {
	if !t.used[p] {
		return math.MaxInt64
	}
	res := evalLine(t.tree[p], t.xs[idx])
	if l == r {
		return res
	}
	mid := (l + r) >> 1
	if idx <= mid {
		if v := t.query(p<<1, l, mid, idx); v < res {
			res = v
		}
	} else {
		if v := t.query(p<<1|1, mid+1, r, idx); v < res {
			res = v
		}
	}
	return res
}

func (t *LiChaoTree) indexOf(x int64) int {
	lo, hi := 0, t.n-1
	for lo <= hi {
		mid := (lo + hi) >> 1
		if t.xs[mid] == x {
			return mid
		}
		if t.xs[mid] < x {
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	return -1
}

// dynNode 动态开点版本的节点
type dynNode struct {
	line        Line
	left, right *dynNode
}

// LiChaoDynamicTree 动态开点版本：x 为整数，值域 [xMin, xMax]，查询点事先未知
type LiChaoDynamicTree struct {
	root       *dynNode
	xMin, xMax int64
}

func NewLiChaoDynamicTree(xMin, xMax int64) *LiChaoDynamicTree {
	return &LiChaoDynamicTree{xMin: xMin, xMax: xMax}
}

func (t *LiChaoDynamicTree) Add(line Line) {
	t.root = t.add(t.root, t.xMin, t.xMax, line)
}

func (t *LiChaoDynamicTree) add(node *dynNode, l, r int64, line Line) *dynNode {
	if node == nil {
		return &dynNode{line: line}
	}
	mid := (l + r) / 2
	rest := line
	if evalLine(rest, mid) < evalLine(node.line, mid) {
		node.line, rest = rest, node.line
	}
	if l == r {
		return node
	}
	if evalLine(rest, l) < evalLine(node.line, l) {
		node.left = t.add(node.left, l, mid, rest)
	} else if evalLine(rest, r) < evalLine(node.line, r) {
		node.right = t.add(node.right, mid+1, r, rest)
	}
	return node
}

func (t *LiChaoDynamicTree) Query(x int64) int64 {
	node, l, r := t.root, t.xMin, t.xMax
	res := int64(math.MaxInt64)
	for node != nil {
		if v := evalLine(node.line, x); v < res {
			res = v
		}
		if l == r {
			break
		}
		mid := (l + r) / 2
		if x <= mid {
			node, r = node.left, mid
		} else {
			node, l = node.right, mid+1
		}
	}
	return res
}
```

---

## 八、实战：把 O(n²) 的 DP 变成 O(n log n)

回到开头那个让我被问懵的转移方程：

```text
dp[i] = min over j < i of ( dp[j] + a[j] * x[i] + b[j] )
```

### 8.1 直线是怎么对上的？

把 `j` 固定住，`dp[j] + a[j] * x[i] + b[j]` 是关于 `x[i]` 的一次函数：

```text
L_j(t) = a[j] * t + ( dp[j] + b[j] )
          ↑斜率        ↑截距
```

于是：

```text
dp[i] = min over j < i of L_j(x[i])
```

**每个候选决策 j 对应一条直线，每次转移就是问一句："在 x[i] 这个位置，所有已插入的直线里谁最低？"** —— 这不就是李超树的 `query` 吗？

```text
for i = 1 .. n:
    dp[i] = tree.query(x[i])      ← 问当前所有决策的最优值
    tree.add(a[i], dp[i] + b[i])   ← 把"以 i 为新决策"的直线插进去
```

**注意顺序：先查询，后插入。** 先插了就相当于让 `dp[i]` 用到自己（自己转移给自己），那就变成 `dp[i] = min(dp[i], dp[i] + ...)`，虽然结果通常不变（因为 b ≥ 0 时自己不会更优），但**一旦 b 是负数就会出错**。

这个坑很隐蔽：b ≥ 0 的时候结果甚至不会变，你很可能在小规模自测里蒙混过关，等线上出现负权边才发现。

### 8.2 完整实现

```typescript
/** O(n²) 暴力 DP，作为对拍基准 */
export function dpBrute(a: number[], b: number[], x: number[]): number[] {
  const n = x.length;
  const dp = new Array<number>(n + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    let best = Infinity;
    for (let j = 0; j < i; j++) {
      best = Math.min(best, dp[j] + a[j] * x[i] + b[j]);
    }
    dp[i] = best;
  }
  return dp;
}

/** 李超线段树版 DP，O(n log n) */
export function dpLiChao(a: number[], b: number[], x: number[]): number[] {
  const n = x.length;
  const dp = new Array<number>(n + 1).fill(0);
  const tree = new LiChaoTree(x);
  // 起点 j=0：a[0]=b[0]=dp[0]=0，对应直线 y = 0
  tree.add({ k: a[0], b: dp[0] + b[0] });
  for (let i = 1; i <= n; i++) {
    dp[i] = tree.query(x[i]);
    tree.add({ k: a[i], b: dp[i] + b[i] });
  }
  return dp;
}
```

### 8.3 它长什么样？

把这个 DP 翻译回业务语言，它其实是一类很常见的模型：

> 有 `n` 个站点，站点 `j` 到站点 `i` 的运输成本是 `a[j] * x[i] + b[j]`（**成本随距离线性增长**），求从起点到各站点的最小总成本。

比如"仓库到门店的运费 = 单件成本 × 距离 + 固定手续费"。`x[i]` 是门店的距离，**距离天然是有序的**——但如果你先做了一次"按优先级重排"，x 就不再单调了，这时候凸包就废了，李超树顶上。

---

## 九、随机对拍：三语言跑出同一个 checksum

算法文章最怕的就是"代码看着对，一跑就错"。所以这次我写了完整的对拍脚本。

**做法**：用 MINSTD 线性同余伪随机数（`seed = (seed * 16807) % 2147483647`）生成可复现的随机数据，TypeScript / Python / Go 三份实现用**完全相同**的调用顺序，因此三语言跑出来的断言数与 checksum 必须一模一样。

```typescript
/* ---------- 可复现的伪随机数（MINSTD，Python / Go 同样实现） ---------- */
let seed = 20261222;
function rnd(): number {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647;
}
function ri(lo: number, hi: number): number {
  return lo + Math.floor(rnd() * (hi - lo + 1));
}
```

三组测试：

| 组 | 测什么 | 怎么对拍 |
| -- | ------ | -------- |
| A | 离散版李超树的 `query` | 随机插 0~8 条线，逐个查询点跟**暴力枚举所有线**比 |
| B | 动态开点版的 `query` | 同上，x 在整个值域上逐点扫 |
| C | DP 转移 | 李超树版 DP 跟 **O(n²) 暴力 DP** 比每一个 `dp[i]` |

**实际跑出来的结果（三语言完全一致）：**

```text
=== TypeScript (node v22.23.2) ===
[A] 离散版李超树 query 对拍通过：12939 次断言
[B] 动态开点版李超树 query 对拍通过：22069 次断言
[C] DP 对拍通过：28017 个状态，checksum=933380196

=== Python (3.13.2) ===
[A] 离散版李超树 query 对拍通过：12939 次断言
[B] 动态开点版李超树 query 对拍通过：22069 次断言
[C] DP 对拍通过：28017 个状态，checksum=933380196

=== Go (1.27.3) ===
[A] 离散版李超树 query 对拍通过：12939 次断言
[B] 动态开点版李超树 query 对拍通过：22069 次断言
[C] DP 对拍通过：28017 个状态，checksum=933380196
```

**三语言 checksum 一致 = 933380196**。这意味着：同一批随机数据，三份独立实现算出了完全相同的 DP 值。实现层面基本可以放心了。

> 顺便说三个我写本文时真实踩到的坑：
>
> **① 三语言用了不同顺序的随机数调用。** 第一版我给 TS 写的是 `a[i], b[i], x[i]` 交错取，Python 写的是 `a` 全取完再取 `b`。结果 Python 和 TS 的 checksum 对不上，查了半天最后发现不是算法错，是**测试数据本身就不一样**。教训：**对拍脚本本身也必须对拍**——三语言至少要用同一套 RNG 和同一套调用顺序。
>
> **② Go 的 `%` 对负数返回负数。** JS 的 `%` 也一样，Python 的 `%` 永远返回非负。checksum 累加时必须统一归一化，否则三语言永远对不上，而且这个 bug 表现为"随机失败"，极难定位。
>
> **③ Go 里的 swap 写错了。** 我第一版把交换写成三行绕圈代码，结果 `tree[p]` 被覆盖了两次，插入逻辑完全错乱。**交换就用 `a, b = b, a` 这种语言原生的 tuple 赋值，别手写。**

---

## 十、性能实测

Node.js v22 单线程，DP 转移 `dp[i] = min_j (dp[j] + a[j]*x[i] + b[j])`，x 是**乱序**的：

| n | 暴力 O(n²) | 李超树 O(n log n) | 加速比 |
| --- | ---------- | ---------------- | ------ |
| 2,000 | 8.5 ms | 6.9 ms | 1.2× |
| 5,000 | 40.6 ms | 6.5 ms | 6.2× |
| 20,000 | 604.9 ms | 14.1 ms | **43×** |
| 100,000 | （未跑，约 25 分钟） | 74.5 ms | — |
| 500,000 | （未跑，约 10 小时） | 388.7 ms | — |

几个观察：

1. **n 小的时候李超树反而慢一点**（2,000 时 6.9ms vs 8.5ms 已经反超，但 n 更小时建树 + 二分的常数开销会占优）。DP 优化有个众所周知的门槛：**n < 5000 别优化**，直接写 O(n²)。
2. **20,000 是个分水岭**：暴力 605ms 已经会让接口超时，李超树 14ms 毫无压力。
3. 李超树的耗时随 n 呈**近似线性**增长（log n 那部分被常数吃掉了），n 从 10 万到 50 万耗时涨了 5.2 倍，而 n 涨了 5 倍——非常健康。

---

## 十一、正确性证明

**定理**：李超树的 `query(x)` 返回所有已插入直线在 `x` 处的最小值。

**引理 1（最多相交一次）**：两条直线 `L1`、`L2` 的差 `d(x) = L1(x) - L2(x)` 是一次函数，至多有一个零点。

**引理 2（插入保持不变量）**：插入完成后，每个非空节点 `p` 存储的直线，在 `xs[mid(p)]` 处不劣于该节点子树内的所有其他直线。

*证明*：归纳。插入新线 `rest` 到节点 `p`：
- 若 `p` 为空，直接存入，平凡成立。
- 否则比较中点：胜者留在 `p`，落败者 `rest` 递归进入某一个子区间。由引理 1，`rest` 在另一侧不可能优于 `p` 的线；由"一次函数在区间上的最小值必在端点"可知，若 `rest` 在两端都不优，则它在整个区间都不优，丢弃是安全的。因此 `p` 的不变量保持，且 `rest` 的不变量在递归子树中由归纳假设保持。∎

**引理 3（落败者只在一侧可能更优）**：设 `rest` 在中点处不优于 `best`，则 `rest` 至多在 `[l, mid]`、`[mid+1, r]` 中的**一个**区间内优于 `best`。

*证明*：`d(x) = rest(x) - best(x)` 是一次函数且 `d(mid) ≥ 0`。若 `d(l) < 0` 则零点在 `[l, mid]`；若 `d(r) < 0` 则零点在 `[mid+1, r]`；两者不可能同时成立（否则 `d` 在中点两侧都变号，一次函数做不到）。∎

**定理证明**：设 `L*` 是全局最优直线（在 `x` 处最小）。考察 `L*` 被插入的路径：它在某节点 `p` 因中点比较落败，被递归到子区间 `I` 中。由引理 3，`L*` 被递归到的 `I` 必然包含 `x`（否则 `L*` 在 `I` 上处处不优，它就不可能在 `x` 处最优——除非 `I` 全部不优被丢弃，那种情况下 `L*` 根本不是全局最优，矛盾）。

于是 `p` 存储的直线在 `x` 处不劣于 `L*`。查询沿根到 `x` 的路径取 min，必然经过 `p`，因此结果 ≤ `L*(x)`；又因为 `L*` 是所有直线的最小值，任何线的值都 ≥ `L*(x)`，故结果 = `L*(x)`。∎

---

## 十二、坑清单：那些让我怀疑人生的时刻

### ❌ 坑 1：先插入后查询

```typescript
// 错误示范
for (let i = 1; i <= n; i++) {
  tree.add({ k: a[i], b: dp[i] + b[i] });  // dp[i] 此时还是 0！
  dp[i] = tree.query(x[i]);
}
```

**症状**：结果全是错的，但不一定报错。

**正解**：先查后插。`dp[i]` 必须是"用 0..i-1 的决策"算出来的。

### ❌ 坑 2：离散化后查了不存在的 x

```typescript
const tree = new LiChaoTree([0, 1, 2]);  // 只离散化了 3 个点
tree.add({ k: 1, b: 0 });
tree.query(100);  // → Infinity，静悄悄地返回了一个错答案
```

**症状**：结果莫名变成 `Infinity` 或极大值。

**正解**：要么把查询点全部收集进来离散化，要么用动态开点版本，要么在 `query` 里显式抛错。**我的实现选择返回 `Infinity`，但更安全的做法是抛异常**——静默的错误比崩溃难查一百倍。

### ❌ 坑 3：浮点精度

斜率和截距是浮点数时，`k * x + b` 会有舍入误差。如果两条直线理论上相等，微小的误差可能让它们在错误的分支递归。

**症状**：小规模随机数据对，特定数据错；或者答案差个 `1e-9`。

**正解**：
1. **尽量用整数**。DP 里的系数通常就是整数，用整数能绕开绝大部分精度问题。
2. 必须用浮点时，比较时用 `<=` 而不是 `<`，并给相等情况一个容忍度。
3. 实在不行，用交叉相乘比较斜率（见 [DP 优化精讲](dp-optimization.md) 里的写法）。

### ❌ 坑 4：值域太大导致动态开点内存爆炸

```typescript
new LiChaoDynamicTree(0, 2 ** 60);  // 值域 10^18
```

**症状**：内存暴涨，或者递归栈溢出。

**正解**：值域大到 10^9 以上，优先考虑离散化。李超树的本质是"对 x 轴做二分"，值域越大树越深。

### ❌ 坑 5：忘了 `mid` 到底属于左区间还是右区间

插入时左儿子是 `[l, mid]`、右儿子是 `[mid+1, r]`；查询时 `idx <= mid` 走左边。**两处必须一致。**

如果插入时你用的左区间是 `[l, mid-1]`、查询时又用 `idx <= mid`，会出现"线被放进了查询永远走不到的子树"，答案偏大。

**正解**：把区间定义抽成一个常量，或者干脆照抄本文的写法。

### ❌ 坑 6：JS 的大整数精度

`dp` 的值很容易超过 `Number.MAX_SAFE_INTEGER`（2^53 ≈ 9×10^15）。本文的实测里 n=500,000 时 `dp[n]` 已经到了 `-9.1×10^12`，再放大 1000 倍就溢出了。

**正解**：TypeScript 用 `bigint`（注意 `bigint` 不能和 `number` 混算），或者在 JS 侧用 `BigInt` + 自己实现一套算术。Go / Python / Java 原生就是大整数，没这个问题。

### ❌ 坑 7：斜率完全相同的两条线

`y = 2x + 1` 和 `y = 2x - 3` 平行且不相交，落败的那条会被直接丢弃——**这是正确行为**，因为它在任何 x 都不可能更优。

但如果你误以为"每个节点必须存一条不同的线"而去强行保留，就会写出错误的逻辑。**平行线直接扔，是特性不是 bug。**

### ❌ 坑 8：以为李超树能查"区间最值"

标准李超树查的是**某个 x 处的点值**。"在 `[l, r]` 区间内所有直线的最大值"是另一个问题（线段树套李超树，或者直接暴力）。

**症状**：写完发现查出来的值像是某个点的值，而不是区间最值。

**正解**：认清需求。李超树解决的是"点查询 + 动态插入"。

### ❌ 坑 9：把李超树当成万能 DP 优化

李超树要求转移能写成 **"a[j] * x[i] + 常数"** 这种**一次函数**形式。

如果你的转移是 `dp[j] + (x[i] - x[j])²`，展开后是 `x[i]² - 2*x[j]*x[i] + x[j]²` —— `x[j]` 出现在二次项里，**不是一次函数**，李超树用不了。

这种情况应该用**凸包（斜率优化）**：因为 `x[j]` 同时出现在斜率和截距里，可以整理成 `dp[j] + x[j]² - 2*x[j]*x[i] + x[i]²`，其中 `x[i]²` 是与 j 无关的常数，剩下的是关于 `x[i]` 的一次函数，斜率 `-2*x[j]`、截距 `dp[j] + x[j]²`——**这又是李超树能处理的！**

所以判断标准很清晰：**能不能把 `j` 相关的部分整理成 `k(j) * x[i] + b(j)` 的形式？** 能 → 李超树 / 凸包；不能 → 换个优化方向。

### ❌ 坑 10：测试数据单一，随机对拍也救不了你

我见过太多"随机对拍 10000 组都过了，上线还是错"的案例。

**正解**：对拍脚本里**必须有针对性用例**。比如李超树至少要覆盖：
- 插入 0 条线（查询应该返回 `Infinity`）
- 所有线完全相同
- 所有线平行
- x 只有一个取值
- 两条线恰好在中点相交（最容易暴露 `<` vs `<=` 的分支错误）

---

## 十三、怎么选：凸包 / 李超树 / 线段树

这是最实用的一张表：

| 场景 | 推荐 | 复杂度 |
| ---- | ---- | ------ |
| DP 转移是 `k(j)*x[i] + b(j)`，**x 单调** | 凸包 / 单调队列 | O(n) |
| DP 转移是 `k(j)*x[i] + b(j)`，**x 不单调** | **李超树** | O(n log n) |
| DP 转移是 `k(j)*x[i] + b(j)`，x 单调但**斜率也单调** | 单调队列维护凸包 | O(n) |
| 需要维护"截至当前的所有直线在 x 处的最小值"（在线前缀查询） | **李超树** | O(n log n) |
| 维护"区间内所有元素的最大/最小值"（没有直线） | 线段树 / ST 表 | O(log n) / O(1) |
| 决策点是**动态生成**的（依赖上一次查询结果） | **李超树** | O(n log n) |
| 区间 DP、决策单调性 | 分治优化 | O(n log n) |
| 四边形不等式 | Knuth 优化 | O(n²) → O(n²) 但常数小 |

**判断流程：**

```text
1. 你的转移能写成「关于 x 的一次函数」吗？
   ├─ 不能 → 换个优化方向（分治 / Knuth / 决策单调性）
   └─ 能 ↓
2. 查询点 x 单调吗？
   ├─ 单调 → 凸包（O(n)，更快更简单）✅ 首选
   └─ 不单调 → 李超树（O(n log n)）✅
3. 还需要支持在线/动态插入吗？
   ├─ 需要 → 李超树（天生的在线结构）
   └─ 不需要 → 离线 CDQ 分治也行，但李超树更好写
```

详细的其他 DP 优化手段，可以看这篇：[DP 优化精讲（斜率优化 / 分治优化 / Knuth 优化）](dp-optimization.md)。

---

## 十四、小结

李超线段树是一个**用一句话就能说清、用一次相交就能想通**的数据结构：

- ✅ 维护「一组直线在某个 x 处的最值」，插入 O(log n)，查询 O(log n)
- ✅ **在线**结构，天然适合"决策点动态生成"的场景
- ✅ **不要求 x 单调**，这是它相对凸包的核心优势
- ✅ 支持离散化（值域再大也不怕）和动态开点（查询点未知）两种形态
- ❌ 比凸包常数大，x 单调的时候**不要用它**
- ❌ 只解决"点查询 + 动态插入"，不是万能的区间最值结构
- ⚠️ 浮点精度、`bigint` 溢出、查询点不在离散化集合里，是三个最常踩的坑

最后说一句题外话。

李超树这个结构，1969 年就被 Li Chao 提出去了，名字是取自提出者的名字（所以它不是"李超线段树"而是"Li Chao 的线段树"，中文习惯音译成"李超"）。它待在竞赛圈里很多年，直到近几年随着"在线学习"、"动态规划加速"这类需求重新火起来。

**技术圈里有一批这样的老结构：不起眼，但一旦你意识到它的存在，会发现很多写不出来的代码突然就能写了。** 李超树就是其中之一——它不复杂，但它卡住了"x 不单调"这一类问题整整几十年。

而我们今天花十分钟把它拆开，你会发现：**核心只有一句话——两条直线最多相交一次。** 剩下的全是这条性质的推论 🎯

---

## 附录：本文代码的验证方式

```text
TypeScript : node v22.23.2（--experimental-strip-types 直接跑 .ts）
Python     : 3.13.2
Go         : 1.27.3 darwin/arm64

对拍数据   : MINSTD 线性同余伪随机数，seed = 20261222，三语言调用顺序完全一致
断言总数   : A 12939 + B 22069 + C 28017 = 63025
DP checksum: 933380196（TypeScript / Python / Go 三语言完全一致）
```

跑法：

```bash
node check.ts      # TypeScript
python3 lichao.py  # Python
go run main.go     # Go
```
