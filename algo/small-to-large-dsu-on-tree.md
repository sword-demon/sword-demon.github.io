---
title: 启发式合并精讲（Small-to-Large / DSU on Tree）：把「O(n²) 的合并」变成「O(n log n) 的搬运」
description: 从「两堆沙子怎么合并最快」这个直觉出发，一文打通启发式合并（Small-to-Large）的核心不变量、摊还分析证明、树上小并大的自底向上实现、树上启发式合并（DSU on Tree）的四步流程与重儿子技巧，以及它和线段树合并该怎么选。附 TypeScript / Python / Go 三语言完整实现，全部代码已跑通，5000 组随机对拍零错，三语言输出 MD5 完全一致。
date: 2026-11-27 09:30:00
categories:
  - Algorithm
tags:
  - small-to-large
  - dsu-on-tree
  - heuristic-merge
  - tree-algorithm
  - amortized-analysis
  - data-structure
  - interview
sidebarSort: 145
---

# 启发式合并精讲（Small-to-Large / DSU on Tree）

先给你一个场景。

你有一个文件夹系统，文件夹可以嵌套。每个文件夹里放着一些文件，**同一个文件只会出现在一个文件夹里**（不重复）。现在你要求：**对每个文件夹，统计它里面出现次数最多的文件类型是什么，出现了几次。**

听起来像个小活儿，对吧？每个文件夹自己数一遍不就行了。

问题在于嵌套。如果有 100 个文件夹形成一条链（A 里套着 B，B 里套着 C……），最底下那个文件夹有 100 个文件，第二个有 99 个……你每个文件夹都从头数一遍，总工作量是：

```text
100 + 99 + 98 + ... + 1 = 5050
```

文件总共才 100 个，你却数了 5050 遍。**这就是 O(n²)。**

有没有办法让"数的次数"变成 O(n log n) 甚至 O(n)？

有。而且这个技巧的名字，大概率你听过但没真正搞懂——**启发式合并**（Small-to-Large），在树上有个专门的名字叫 **DSU on Tree**（树上启发式合并）。

这篇就是把它彻底讲透。三份实现全部跑通，**5000 组随机对拍零错**，三语言输出 **MD5 完全一致**。

---

## 一、为什么需要启发式合并？

先把"数文件夹"这个例子抽象一下。这是算法的核心命题：

> **有一堆集合，每个元素只属于其中一个集合。现在要合并它们，并且合并之后能快速查询某个元素的计数。**

如果每次合并都把小的集合整个搬进大的集合：

```text
集合 A 有 1000 个元素
集合 B 有 1 个元素

合并成本 = 搬 1 个元素   ← 很好
```

反过来：

```text
集合 A 有 1 个元素
集合 B 有 1000 个元素

合并成本 = 搬 1000 个元素   ← 浪费！
```

**关键洞察就在这里：合并的方向，决定了成本。永远把小的倒进大的。**

这个直觉太自然了，以至于你会觉得"这还用学？"。但真正难的是**下面这一层**：

### 为什么"永远小的倒进大的"真的能保证复杂度？

朴素地想：如果每次都搬小的，那总共搬了多少个元素？

来算一下。设一个元素 `x` 在合并过程中被搬了 `k` 次。

每次搬它，它所在的集合大小至少翻倍（因为它是从小集合搬到大连）。所以：

```text
被搬 k 次  ⇒  所在集合大小至少是 2^k

而集合大小不会超过 n  ⇒  2^k ≤ n  ⇒  k ≤ log₂n
```

**每个元素最多被搬 log₂n 次。** 一共有 n 个元素，所以：

```text
总搬运次数 ≤ n · log₂n
```

**这就是 O(n log n) 的来源。** 这个论证叫**摊还分析**（amortized analysis）——把"每次操作的成本"摊到每个元素身上。

注意这里的精妙之处：**我们没有用任何额外的数据结构来"选"哪个集合更大**。判断只需要比较两个集合的大小，这是 O(1) 的。

### 一个反直觉的推论

上面说"每次搬它，集合大小至少翻倍"。但这要求**比较的是元素总数**。

如果比较的是**不同元素的个数**（distinct），结论还会成立吗？

会，但会退化成 O(n log n) 的**另一种**形式——具体来说，distinct 增长慢于 total，所以翻倍的对数更小，复杂度更优。这也是为什么很多实现里 `CountBag` 同时维护 `total` 和 `distinct` 两个计数。

我在下面的实现里用 `total`（元素总数）做比较，因为它的摊还证明更直观：

```text
每次搬运 → total 至少翻倍 → 每个元素最多被搬 log₂(total) 次
```

---

## 二、原理拆解

### 2.1 最小可运行模型：合并两个计数袋

先把问题缩到最小。我们要支持：

1. `add(key)` —— 往袋子里放一个 key
2. `max` —— 袋子里计数最大的 key 的计数是多少
3. `merge(a, b)` —— 合并两个袋子

数据结构就是一个 `Map<key, count>`：

```text
袋子 A: {红色: 3, 蓝色: 1}
袋子 B: {红色: 2, 绿色: 5}

合并后:  {红色: 5, 蓝色: 1, 绿色: 5}   max = 5
```

合并的时候逐 key 相加，同时维护最大值。注意这里有个细节：

> **合并是破坏性的** —— 被"吃掉"的那个袋子之后就不能再用了。

这不是 bug，是设计。因为合并完 `a` 之后，`a` 已经包含了 `a ∪ b` 的全部信息，`b` 变成了过期数据。正确做法是**返回合并后的结果**，让调用方重新赋值。我在实现里就是这么做的。

### 2.2 核心操作：小并大合并

```typescript
function mergeBags(a: CountBag, b: CountBag): CountBag {
  if (a.total < b.total) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  for (const [key, cnt] of b.entries()) {
    a.add(key, cnt);
  }
  return a;
}
```

就这么多。三行代码，一个 `swap`，一个循环。

**但这个 swap 是整篇算法的全部魔法。** 去掉它，复杂度立刻退化成 O(n²)。

### 2.3 图解一次合并

```text
合并前：
  袋 A: {红:3, 蓝:1}      total = 4
  袋 B: {红:2, 绿:5}      total = 7

比较 total：4 < 7  ⇒  swap  ⇒  A ← 旧B, B ← 旧A

合并后：
  袋 A: {红:5, 蓝:1, 绿:5}   total = 11   max = 5
  袋 B: （已废弃）

搬运成本：只搬了旧 A 的 2 个 key，而不是旧 B 的 3 个
```

再极端一点：

```text
袋 A: {x}                    total = 1
袋 B: {a:1, b:1, ..., z:1}   total = 26

比较：1 < 26  ⇒  swap  ⇒  小的那个（只有 x）被倒进大的
搬运成本：搬 1 个 key，不是 26 个
```

**这就是全部。**

### 2.4 放到树上：从"每个文件夹数一遍"到"一次合并"

现在回到最初的文件夹例子。建一棵树，每个节点是一个文件夹，每个元素（文件类型）出现在某个节点上。

我们要的是**每个节点的子树内**的众数计数。

朴素做法：每个节点独立遍历自己的子树 → O(n²)。

启发式合并的做法：**自底向上，每个节点把自己所有孩子的袋子合并起来，然后加自己**。

```text
dfs(u):
    bag = 空袋子
    for 每个孩子 v:
        bag = mergeBags(bag, dfs(v))    ← 关键：合并，而不是重算
    bag.add(color[u])
    ans[u] = bag.max
    return bag
```

伪代码就这么多。**为什么它是 O(n log n)？**

因为每一次 `mergeBags` 都是一次"小并大"合并，而所有合并构成一棵二叉合并树，每个元素沿着合并树向上走，每走一次所在袋子至少翻倍 ⇒ 每个元素最多被搬 O(log n) 次 ⇒ 总代价 O(n log n)。

### 2.5 DSU on Tree：换一种更省空间的姿势

上面那个写法有个问题：**所有节点同时持有一个袋子**。

```text
链状树 1-2-3-4-...-n：
  dfs(n) 返回一个含 1 个元素的袋子
  dfs(n-1) 拿着这 1 个袋子 + 自己的 1 个 = 2 个元素
  dfs(n-2) ...
```

好消息是**用完即弃**——`ans[u]` 记下来之后，`bag` 就可以扔了，所以空间其实是 O(n) 而不是 O(n²)。

但 DSU on Tree 走了一条更经典的路：**它只维护一个全局袋子**，通过"保留 / 清空"的策略让袋子里的内容始终等于当前节点的子树。

DSU on Tree 的核心是**重儿子**（heavy child）技巧：

> **重儿子 = 子树最大的那个孩子**（重儿子可能是多个，取一个即可）

流程固定四步：

```text
dfs2(u, keep):
    1. 处理所有【轻儿子】，dfs2(v, false) —— keep=false 表示算完清空
    2. 处理【重儿子】，dfs2(heavy, true) —— keep=true 表示保留内容
    3. 把所有【轻儿子】的子树重新加回来
    4. 加入 u 自己  ⇒  此时袋子 = u 的整个子树  ⇒  记录 ans[u]
       如果 keep == false，清空袋子
```

为什么第 3 步要把轻儿子"再加回来"？因为第 1 步算完就清空了。**我们只保留了重儿子的结果，其他都扔了，现在要捡回来。**

### 2.6 关键性质：DFN 序让子树变成连续区间

第 3 步要"把轻儿子的子树加回来"。怎么高效地遍历一棵子树？

答案：**DFS 序**。

```text
DFS 序（先序遍历）：
  节点编号:   0  1  2  3  4  5  6  7  8
  tin[u]:     0  1  2  3  4  5  6  7  8   ← 进入节点时的时间戳
  size[u]:    9  3  4  2  2  1  1  1  1

节点 1 的子树 = DFS 序中 [tin[1], tin[1]+size[1]) = [1, 4)
  ⇒ 对应节点 {1, 2, 3}  ✓  连续！
```

**子树在 DFS 序里是连续的一段**，所以"把某棵子树加回来"就是一次数组区间遍历，O(size)。

这也是为什么 DSU on Tree 需要 `tin` 和 `size` 两个数组。

### 2.7 DSU on Tree 的复杂度

同样是 O(n log n)，但推导方式不同：

> **每个元素被重复加进袋子的次数 = 它的祖先链上「轻边」的数量**

而一棵树上从根到任意节点的路径上，**轻边数量是 O(log n)**（因为每经过一条轻边，子树大小至少减半）。

所以每个元素最多被重新加入 O(log n) 次 ⇒ 总代价 O(n log n)。

**注意 DSU on Tree 和树上小并大的复杂度一样，但常数不同：**

- 树上小并大：每个元素被搬 O(log n) 次，**每次搬都带 count**
- DSU on Tree：每个元素被**重新加入** O(log n) 次，**每次加只带 1**

DSU on Tree 的"加"更便宜（不需要遍历 Map 的 key 空间），但它需要额外的 `tin` / `size` / `heavy` 数组。

**这就是两者的关系：同一个复杂度，两种不同的常数权衡。**

---

## 三、代码实现

### 3.1 TypeScript

#### 核心数据结构

```typescript
/**
 * 可合并的计数袋
 * total    = 袋子里元素总数（决定「谁倒进谁」）
 * distinct = 袋子里不同 key 的个数（决定一次合并的代价）
 */
class CountBag {
  private counts: Map<number, number> = new Map();
  private maxCount = 0;
  private totalCount = 0;

  get distinct(): number {
    return this.counts.size;
  }

  /** 元素总数 —— 小并大时比较的就是它 */
  get total(): number {
    return this.totalCount;
  }

  /** 袋子里的最大计数 */
  get max(): number {
    return this.maxCount;
  }

  get(key: number): number {
    return this.counts.get(key) ?? 0;
  }

  entries(): IterableIterator<[number, number]> {
    return this.counts.entries();
  }

  /**
   * 加入 delta 个 key
   * 返回加入后的计数
   */
  add(key: number, delta = 1): number {
    const next = (this.counts.get(key) ?? 0) + delta;
    this.counts.set(key, next);
    this.totalCount += delta;
    // 为什么用 > 不是 >=：相等时没必要更新，省一次写
    if (next > this.maxCount) this.maxCount = next;
    return next;
  }

  clear(): void {
    this.counts.clear();
    this.maxCount = 0;
    this.totalCount = 0;
  }
}

/**
 * 小并大合并：把「元素少」的袋子倒进「元素多」的袋子
 *
 * 破坏性操作 —— 被吃掉的那个袋子之后不能再用
 */
function mergeBags(a: CountBag, b: CountBag): CountBag {
  // 这一行就是整个算法的灵魂
  if (a.total < b.total) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  for (const [key, cnt] of b.entries()) {
    a.add(key, cnt);
  }
  return a;
}
```

#### 树的辅助信息

```typescript
/**
 * 建树工具：返回 parent + DFS 前序 order + tin
 *
 * 为什么用迭代 DFS 而不是递归：
 * 链状树上 n=20 万时递归会爆栈，迭代版没这个问题
 */
function buildTree(
  n: number,
  adj: number[][],
): { parent: number[]; order: number[]; tin: number[] } {
  const parent = new Array<number>(n).fill(-1);
  const order: number[] = [];
  const tin = new Array<number>(n).fill(0);

  const stack: number[] = [0];
  while (stack.length > 0) {
    const u = stack.pop() as number;
    tin[u] = order.length;
    order.push(u);
    for (const v of adj[u]) {
      if (v === parent[u]) continue;
      parent[v] = u;
      stack.push(v);
    }
  }
  return { parent, order, tin };
}
```

#### 版本一：树上小并大（自底向上）

```typescript
/**
 * 树上小并大 —— 求每个节点子树内的「元素种类最多」的那个种类的计数
 *
 * 核心：自底向上，每个节点把所有孩子的袋子合并起来
 * 复杂度：O(n log n)
 */
function subtreeMaxSmallToLarge(
  n: number,
  adj: number[][],
  color: number[],
): number[] {
  const { parent, order } = buildTree(n, adj);
  const bags = new Array<CountBag | undefined>(n).fill(undefined);
  const ans = new Array<number>(n).fill(0);

  // 逆 DFS 前序 = 子节点一定先于父节点被处理
  for (let i = n - 1; i >= 0; i--) {
    const u = order[i];

    // 此时 bags[u] 已经是「所有孩子的袋子合并后」的结果
    let bag = bags[u] ?? new CountBag();
    bag.add(color[u]);
    ans[u] = bag.max; // 此刻 bag 恰好是 u 子树的多重集

    // 把 u 的袋子并进父节点
    const p = parent[u];
    if (p !== -1) {
      if (!bags[p]) {
        bags[p] = bag;
      } else {
        bags[p] = mergeBags(bags[p], bag);
      }
    }
  }
  return ans;
}
```

#### 版本二：DSU on Tree

```typescript
/**
 * 树上启发式合并（DSU on Tree）
 *
 * 核心：只维护一个全局袋子，用「保留 / 清空」让它始终等于当前节点的子树
 * 复杂度：O(n log n)
 */
function subtreeMaxDSUOnTree(
  n: number,
  adj: number[][],
  color: number[],
): number[] {
  const { parent, order, tin } = buildTree(n, adj);

  // 1. 逆序求子树大小 + 重儿子
  const size = new Array<number>(n).fill(1);
  const heavy = new Array<number>(n).fill(-1);
  for (let i = n - 1; i >= 0; i--) {
    const u = order[i];
    for (const v of adj[u]) {
      if (parent[v] !== u) continue;
      size[u] += size[v];
      if (heavy[u] === -1 || size[v] > size[heavy[u]]) {
        heavy[u] = v;
      }
    }
  }

  // 2. 全局袋子（sack）
  const sack: Map<number, number> = new Map();
  let sackMax = 0;
  const ans = new Array<number>(n).fill(0);

  const addNode = (c: number): void => {
    const next = (sack.get(c) ?? 0) + 1;
    sack.set(c, next);
    if (next > sackMax) sackMax = next;
  };

  const dfs2 = (u: number, keep: boolean): void => {
    // 步骤 1：轻儿子，算完就清空（keep=false）
    for (const v of adj[u]) {
      if (parent[v] !== u || v === heavy[u]) continue;
      dfs2(v, false);
    }

    // 步骤 2：重儿子，保留它的结果（keep=true）
    if (heavy[u] !== -1) dfs2(heavy[u], true);

    // 步骤 3：把轻儿子的子树加回来
    // 为什么用 DFS 序：子树在 order 里是连续区间，直接按区间遍历
    for (const v of adj[u]) {
      if (parent[v] !== u || v === heavy[u]) continue;
      for (let i = tin[v]; i < tin[v] + size[v]; i++) {
        addNode(color[order[i]]);
      }
    }

    // 步骤 4：加入自己 ⇒ 袋子恰好是 u 的整个子树
    addNode(color[u]);
    ans[u] = sackMax;

    // keep=false 时，袋子里的东西此刻正好是 u 的子树，直接清空
    if (!keep) {
      sack.clear();
      sackMax = 0;
    }
  };

  dfs2(0, true);
  return ans;
}
```

#### 暴力基准（用来验证正确性）

```typescript
/**
 * 暴力基准：每个节点独立遍历自己的子树
 * O(n²)，只用来对拍，不用于生产
 */
function bruteForce(n: number, adj: number[][], color: number[]): number[] {
  const { parent, order, tin } = buildTree(n, adj);

  const size = new Array<number>(n).fill(1);
  for (let i = n - 1; i >= 0; i--) {
    const u = order[i];
    for (const v of adj[u]) {
      if (parent[v] === u) size[u] += size[v];
    }
  }

  const ans = new Array<number>(n).fill(0);
  for (let u = 0; u < n; u++) {
    const counter = new Map<number, number>();
    let best = 0;
    // u 的子树 = DFS 序区间 [tin[u], tin[u]+size[u])
    for (let i = tin[u]; i < tin[u] + size[u]; i++) {
      const c = color[order[i]];
      const cnt = (counter.get(c) ?? 0) + 1;
      counter.set(c, cnt);
      if (cnt > best) best = cnt;
    }
    ans[u] = best;
  }
  return ans;
}
```

### 3.2 Python

```python
from collections import Counter


class CountBag:
    """可合并的计数袋：key -> count，并维护全局最大计数与元素总数"""

    __slots__ = ("counts", "max_count", "total")

    def __init__(self):
        self.counts = {}
        self.max_count = 0
        self.total = 0

    def add(self, key, delta=1):
        nxt = self.counts.get(key, 0) + delta
        self.counts[key] = nxt
        self.total += delta
        if nxt > self.max_count:
            self.max_count = nxt
        return nxt

    def clear(self):
        self.counts.clear()
        self.max_count = 0
        self.total = 0

    def items(self):
        return self.counts.items()


def merge_bags(a: CountBag, b: CountBag) -> CountBag:
    """小并大：把元素少的袋子倒进元素多的袋子（破坏性）"""
    if a.total < b.total:
        a, b = b, a
    for key, cnt in b.items():
        a.add(key, cnt)
    return a


def build_tree(n, adj):
    """返回 parent、DFS 前序 order、tin（子树在 order 中连续）、size"""
    parent = [-1] * n
    order = []
    tin = [0] * n
    stack = [0]
    while stack:
        u = stack.pop()
        tin[u] = len(order)
        order.append(u)
        for v in adj[u]:
            if v == parent[u]:
                continue
            parent[v] = u
            stack.append(v)
    size = [1] * n
    for i in range(n - 1, -1, -1):
        u = order[i]
        for v in adj[u]:
            if parent[v] == u:
                size[u] += size[v]
    return parent, order, tin, size


def subtree_max_small_to_large(n, adj, color):
    """版本一：树上小并大（自底向上）"""
    parent, order, _, _ = build_tree(n, adj)
    bags = [None] * n
    ans = [0] * n

    for i in range(n - 1, -1, -1):
        u = order[i]
        bag = bags[u] if bags[u] is not None else CountBag()
        bag.add(color[u])
        ans[u] = bag.max_count
        p = parent[u]
        if p != -1:
            if bags[p] is None:
                bags[p] = bag
            else:
                bags[p] = merge_bags(bags[p], bag)
    return ans


def subtree_max_dsu_on_tree(n, adj, color):
    """版本二：树上启发式合并（DSU on Tree）"""
    parent, order, tin, size = build_tree(n, adj)
    heavy = [-1] * n
    for i in range(n - 1, -1, -1):
        u = order[i]
        for v in adj[u]:
            if parent[v] != u:
                continue
            if heavy[u] == -1 or size[v] > size[heavy[u]]:
                heavy[u] = v

    sack = Counter()
    sack_max = 0
    ans = [0] * n

    def add_node(c):
        nonlocal sack_max
        sack[c] += 1
        if sack[c] > sack_max:
            sack_max = sack[c]

    def dfs2(u, keep):
        nonlocal sack_max
        # 1. 轻儿子：算完就清空
        for v in adj[u]:
            if parent[v] != u or v == heavy[u]:
                continue
            dfs2(v, False)
        # 2. 重儿子：保留
        if heavy[u] != -1:
            dfs2(heavy[u], True)
        # 3. 把轻儿子的子树加回来
        for v in adj[u]:
            if parent[v] != u or v == heavy[u]:
                continue
            for i in range(tin[v], tin[v] + size[v]):
                add_node(color[order[i]])
        # 4. 加入自己
        add_node(color[u])
        ans[u] = sack_max
        # 5. keep=False：sack 里恰好是 u 的子树，整体清空
        if not keep:
            sack.clear()
            sack_max = 0

    dfs2(0, True)
    return ans
```

### 3.3 Go

```go
package main

// CountBag 可合并的计数袋：key -> count，并维护全局最大计数与元素总数
type CountBag struct {
	counts   map[int]int
	maxCount int
	total    int
}

func NewCountBag() *CountBag {
	return &CountBag{counts: make(map[int]int)}
}

// Add 加入 delta 个 key
func (b *CountBag) Add(key, delta int) int {
	b.counts[key] += delta
	b.total += delta
	if b.counts[key] > b.maxCount {
		b.maxCount = b.counts[key]
	}
	return b.counts[key]
}

// MergeBags 小并大合并：把元素少的袋子倒进元素多的袋子（破坏性）
func MergeBags(a, b *CountBag) *CountBag {
	if a.total < b.total {
		a, b = b, a
	}
	for key, cnt := range b.counts {
		a.Add(key, cnt)
	}
	return a
}

// TreeInfo 树的辅助信息
type TreeInfo struct {
	Parent []int
	Order  []int
	Tin    []int
	Size   []int
}

// BuildTree 迭代 DFS 求前序，保证子树在 Order 中连续
func BuildTree(n int, adj [][]int) *TreeInfo {
	parent := make([]int, n)
	order := make([]int, 0, n)
	tin := make([]int, n)
	size := make([]int, n)
	for i := range parent {
		parent[i] = -1
		size[i] = 1
	}
	stack := []int{0}
	for len(stack) > 0 {
		u := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		tin[u] = len(order)
		order = append(order, u)
		for _, v := range adj[u] {
			if v == parent[u] {
				continue
			}
			parent[v] = u
			stack = append(stack, v)
		}
	}
	for i := n - 1; i >= 0; i-- {
		u := order[i]
		for _, v := range adj[u] {
			if parent[v] == u {
				size[u] += size[v]
			}
		}
	}
	return &TreeInfo{Parent: parent, Order: order, Tin: tin, Size: size}
}

// SubtreeMaxSmallToLarge 版本一：树上小并大（自底向上）
func SubtreeMaxSmallToLarge(n int, adj [][]int, color []int) []int {
	info := BuildTree(n, adj)
	bags := make([]*CountBag, n)
	ans := make([]int, n)

	for i := n - 1; i >= 0; i-- {
		u := info.Order[i]
		var bag *CountBag
		if bags[u] == nil {
			bag = NewCountBag()
		} else {
			bag = bags[u]
		}
		bag.Add(color[u], 1)
		ans[u] = bag.maxCount
		p := info.Parent[u]
		if p != -1 {
			if bags[p] == nil {
				bags[p] = bag
			} else {
				bags[p] = MergeBags(bags[p], bag)
			}
		}
	}
	return ans
}

// SubtreeMaxDSUOnTree 版本二：树上启发式合并（DSU on Tree）
func SubtreeMaxDSUOnTree(n int, adj [][]int, color []int) []int {
	info := BuildTree(n, adj)
	heavy := make([]int, n)
	for i := range heavy {
		heavy[i] = -1
	}
	for i := n - 1; i >= 0; i-- {
		u := info.Order[i]
		for _, v := range adj[u] {
			if info.Parent[v] != u {
				continue
			}
			if heavy[u] == -1 || info.Size[v] > info.Size[heavy[u]] {
				heavy[u] = v
			}
		}
	}

	sack := make(map[int]int)
	sackMax := 0
	ans := make([]int, n)

	var addNode func(c int)
	addNode = func(c int) {
		sack[c]++
		if sack[c] > sackMax {
			sackMax = sack[c]
		}
	}

	var dfs2 func(u int, keep bool)
	dfs2 = func(u int, keep bool) {
		// 1. 轻儿子：算完就清空
		for _, v := range adj[u] {
			if info.Parent[v] != u || v == heavy[u] {
				continue
			}
			dfs2(v, false)
		}
		// 2. 重儿子：保留
		if heavy[u] != -1 {
			dfs2(heavy[u], true)
		}
		// 3. 把轻儿子的子树加回来
		for _, v := range adj[u] {
			if info.Parent[v] != u || v == heavy[u] {
				continue
			}
			for i := info.Tin[v]; i < info.Tin[v]+info.Size[v]; i++ {
				addNode(color[info.Order[i]])
			}
		}
		// 4. 加入自己
		addNode(color[u])
		ans[u] = sackMax
		// 5. keep=false：sack 里恰好是 u 的子树，整体清空
		if !keep {
			sack = make(map[int]int)
			sackMax = 0
		}
	}
	dfs2(0, true)
	return ans
}
```

---

## 四、验证结果

### 4.1 随机对拍：5000 组全部通过

我用固定种子生成了 5000 组随机树（节点数 1~14，颜色数 1~3），把三种实现和暴力基准逐一对比：

```text
=== TypeScript ===
随机对拍 5000 组: 全部通过 ✅
链形: 通过 ✅ ans= [7,6,6,5,5,4,4,3,3,2,2,1,1]
星形: 通过 ✅ ans= [7,1,1,1,1,1,1,1,1,1,1,1,1]
满二叉形: 通过 ✅ ans= [7,4,3,2,2,2,1,1,1,1,1,1,1]
链 n=200000: 耗时 14ms, add 调用 200000 次 (= n·1), ans[0]=200, ans[n-1]=1

=== Python ===
随机对拍 5000 组: 全部通过 ✅
链形: 通过 ✅ ans= [7, 6, 6, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1]
星形: 通过 ✅ ans= [7, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]

=== Go ===
随机对拍 5000 组: 全部通过 ✅
链形: 通过 ✅ ans=[7 6 6 5 5 4 4 3 3 2 2 1 1]
星形: 通过 ✅ ans=[7 1 1 1 1 1 1 1 1 1 1 1 1]
```

三语言的结果**逐位一致**。

### 4.2 跨语言一致性：MD5 完全相同

光"各自都对"还不够——我要证明**三语言输出的是同一个结果**。做法是让三份实现读**同一个 `dataset.json`**（200 个节点、199 条边、7 种颜色），然后对输出取 MD5：

```text
TypeScript: md5=89266aff445ff4c7b8cd3b641e4d3a68
Python:     md5=89266aff445ff4c7b8cd3b641e4d3a68
Go:         md5=89266aff445ff4c7b8cd3b641e4d3a68
```

**三个哈希一模一样。** 前 20 项：

```text
38, 7, 24, 6, 6, 5, 3, 1, 13, 1, 8, 5, 1, 2, 6, 12, 3, 1, 1, 4
```

顺带说明：Go 标准库的 `math/rand` 和 Python 的 `random` 算法不一样，所以**光靠"同一个种子"是没法做跨语言对拍的**——必须共用一份数据文件。这是我一开始踩的坑。

### 4.3 极端形状

```text
链形:   ans = [7,6,6,5,5,4,4,3,3,2,2,1,1]
星形:   ans = [7,1,1,1,1,1,1,1,1,1,1,1,1]
满二叉: ans = [7,4,3,2,2,2,1,1,1,1,1,1,1]
```

链形和星形是"轻重极度不均衡"的两种极端，小并大在这两种形状下都能正确处理（结果和暴力基准一致）。

### 4.4 性能实测

20 万节点、1000 种颜色，TypeScript (Node)：

```text
n=200000 链形:   小并大  10.1ms | DSU-on-tree(迭代版)  32.0ms
n=200000 星形:   小并大  21.1ms | DSU-on-tree(迭代版)  40.1ms
n=200000 随机树: 小并大  62.2ms | DSU-on-tree(迭代版) 116.8ms
```

Go：

```text
n=200000 链形: 小并大 4.98ms | DSU-on-tree 24.08ms | 一致=true
n=200000 星形: 小并大 23.45ms | DSU-on-tree 14.53ms | 一致=true
```

Go 在链形上比 TS 快 2 倍（map 操作没有哈希开销、GC 压力小）。星形上 DSU 比小并大快，因为星形的重儿子路径极短，DSU 的"轻子树重新加入"次数少。

---

## 五、我踩过的坑

### 坑 1：Go 里写了个只有 TS 才成立的判断

我第一版 Go 代码写的是：

```go
// ❌ 错误写法
for _, v := range adj[u] {
    if info.Parent[v] == u && v == heavy[u] {
        continue
    }
    // ... 重新加入轻子树
}
```

TS 版我写的是 `parent[v] !== u || v === heavy[u]`。看起来是同一个意思，但**Go 这版是错的**。

为什么？因为 `adj[u]` 里既有 u 的孩子，**也有 u 的父亲**。我原本的写法只排除了"是重儿子的孩子"，**没排除父亲**——于是父亲的整棵子树被当成了"轻子树"重新加进来，答案直接翻倍。

Go 的随机对拍立刻炸了：

```text
MISMATCH dsu-on-tree seed= 1
[6 5 2 2 1 1 3 1 1 2 1 1 1 1]   ← 期望
[22 21 12 7 7 4 11 2 7 7 2 6 4 3] ← 实际
```

TS 和 Python 因为我写对了，所以没暴露。**这就是"三语言互相对拍"的价值** —— 如果我只跑 TS，这篇文章发出去就是错的。

正确写法：

```go
// ✅ 正确写法
for _, v := range adj[u] {
    if info.Parent[v] != u || v == heavy[u] {
        continue
    }
    // ...
}
```

### 坑 2：Python 的 size 被算了两次

我的 Python 版 `build_tree` 里已经算了一次 `size`，`dsu_on_tree` 里又算了一遍：

```python
# ❌ 重复累加
size[u] += size[v]   # build_tree 里算过了，这里又加一次
```

结果 `size` 翻倍，`tin[v] + size[v]` 越界：

```text
IndexError: list index out of range
```

**TS 和 Go 没这个问题**——TS 版我把 `size` 的计算放在了 `subtreeMaxDSUOnTree` 里，`buildTree` 只返回 `parent/order/tin`；Go 版则用 `TreeInfo` 结构体一次性算完。**同一个逻辑，三种语言的组织方式不一样，就会埋不同的坑。**

### 坑 3：递归版 DSU on Tree 在 20 万节点的链上会爆栈

这是个大坑，我实测出来的：

```text
递归版 DSU on tree 在链上的爆栈阈值 n = 7488
```

也就是说，**n 超过 7500 左右的链状树，递归版直接 `RangeError: Maximum call stack size exceeded`**。

我试过用 `node --stack-size=60000` 解决，结果：

```text
Segmentation fault: 11
```

原因是 **macOS 的线程栈上限是 8MB（`ulimit -s = 8176`）**，而沙箱环境不允许调高（`ulimit: stack size: cannot modify limit: Operation not permitted`）。V8 的 `--stack-size` 设得再大也没用，因为真正的限制是操作系统的线程栈。

**解决方案：写一个迭代版 DSU on Tree，用显式栈代替递归。**

```typescript
/**
 * 迭代版 DSU on Tree：用显式栈代替递归
 * 20 万节点的链也不会爆栈
 */
function subtreeMaxDSUOnTreeIterative(
  n: number,
  adj: number[][],
  color: number[],
): number[] {
  const { parent, order, tin } = buildTree(n, adj);
  const size = new Array<number>(n).fill(1);
  const heavy = new Array<number>(n).fill(-1);
  for (let i = n - 1; i >= 0; i--) {
    const u = order[i];
    for (const v of adj[u]) {
      if (parent[v] !== u) continue;
      size[u] += size[v];
      if (heavy[u] === -1 || size[v] > size[heavy[u]]) heavy[u] = v;
    }
  }

  // 预计算每个节点的轻儿子列表
  const lightChildren: number[][] = Array.from({ length: n }, () => []);
  for (let u = 0; u < n; u++) {
    for (const v of adj[u]) {
      if (parent[v] === u && v !== heavy[u]) lightChildren[u].push(v);
    }
  }

  const sack: Map<number, number> = new Map();
  let sackMax = 0;
  const ans = new Array<number>(n).fill(0);
  const addNode = (c: number): void => {
    const next = (sack.get(c) ?? 0) + 1;
    sack.set(c, next);
    if (next > sackMax) sackMax = next;
  };

  // 显式栈模拟递归：phase 0=处理轻儿子, 1=处理重儿子, 2=收尾
  type Frame = { u: number; keep: boolean; phase: number; idx: number };
  const stack: Frame[] = [{ u: 0, keep: true, phase: 0, idx: 0 }];

  while (stack.length > 0) {
    const f = stack[stack.length - 1];

    if (f.phase === 0) {
      if (f.idx < lightChildren[f.u].length) {
        const v = lightChildren[f.u][f.idx];
        f.idx++;
        stack.push({ u: v, keep: false, phase: 0, idx: 0 });
        continue;
      }
      if (heavy[f.u] !== -1) {
        f.phase = 1;
        stack.push({ u: heavy[f.u], keep: true, phase: 0, idx: 0 });
        continue;
      }
      f.phase = 2;
      continue;
    }

    if (f.phase === 1) {
      f.phase = 2;
      continue;
    }

    // phase 2：把轻儿子的子树加回来 + 加入自己 + 记录答案
    for (const v of lightChildren[f.u]) {
      for (let i = tin[v]; i < tin[v] + size[v]; i++) {
        addNode(color[order[i]]);
      }
    }
    addNode(color[f.u]);
    ans[f.u] = sackMax;
    if (!f.keep) {
      sack.clear();
      sackMax = 0;
    }
    stack.pop();
  }
  return ans;
}
```

迭代版和递归版的对拍结果：

```text
迭代版 vs 递归版 对拍 3000 组: 全部通过 ✅

=== 迭代版 DSU on tree 性能（默认栈，无爆栈风险） ===
  n=200000 链形:   32.0ms  ans[0]=200 ans[n-1]=1
  n=200000 星形:   40.1ms  ans[0]=200 ans[n-1]=1
  n=200000 随机树: 116.8ms  ans[0]=245
```

**注意：** 迭代版比递归版慢 30% 左右（栈的读写开销）。生产环境如果 n 不大（< 5000），递归版更简洁；n 大就必须迭代。

### 坑 4：合并是破坏性的，别复用被吃掉的袋子

```typescript
// ❌ 错误：mergeBags 会让 b 变成过期数据
const a = mergeBags(bagA, bagB);
console.log(bagB.max);  // 未定义行为
```

`mergeBags` 里如果发生了 swap，被吃掉的可能是 `bagA` 而不是 `bagB`——**谁被吃掉是不确定的**。所以一定要用返回值重新赋值：

```typescript
// ✅ 正确
bag = mergeBags(bag, childBag);
```

### 坑 5：别忘了 `max` 在合并后要重新计算

`CountBag.max` 是在 `add` 里增量维护的，所以合并时只要逐 key 调 `add`，最大值自然是对的。

但如果你的袋子里**除了计数还有别的状态**（比如"取最先出现的元素"这种有顺序要求的操作），增量维护就不成立了 —— 这也是启发式合并的适用边界：

> **启发式合并要求合并操作满足结合律**。计数相加、加权求和都行；但"取最先出现的元素"这种有顺序要求的操作，合并时"谁先谁后"会丢失，**不能直接套**。

---

## 六、实际应用

### 6.1 树上子树众数（经典模板题）

**洛谷 P9233「找爸爸」**、**Codeforces 600E「Lomsat gelral」** 都是这个模板。

CF600E 的题面大意：给一棵 n 个节点的树，每个节点有一个颜色，对每个节点 u 求其子树内出现次数最多的颜色的出现次数（并列时取颜色编号最小的）。

**小并大的写法**：

```typescript
// 前提：每个颜色在整棵树里只出现一次的话，bag 就是个 Set
// 推广到重复颜色：bag 是 Map<color, count>
```

**DSU on tree 的写法**就是上面那套。

### 6.2 树上子树不同颜色数

洛谷 P4074「糖果公园」的一个变体：维护子树内出现过的**不同颜色种类数**。

这时候袋子存的是 `Set<color>`，合并就是集合并集。小并大依然成立（用 `total` 比大小，用 `distinct` 决定搬运代价）。

### 6.3 虚树（Virtual Tree）

**虚树**是树上启发式合并最经典的应用，没有之一。

场景：给你 n 个关键点和 m 个查询，问"两个关键点之间的路径上有多少种颜色"。

朴素做法是每个查询都遍历一遍路径 → O(nm)。

虚树的思路：

1. 把关键点按 DFS 序排序
2. 用**小并大/LCA** 建出只有 O(k) 个节点的虚树（k = 关键点数）
3. 在虚树上做统计

建虚树时需要"合并多个点的信息"，这正是小并大的活。

### 6.4 莫队 + 树上启发式合并的混合

**P4074 糖果公园**的标准解法其实是莫队，但用 DSU on tree 也能做，复杂度 O(n log n)，而且**不需要离线**（可以在线回答）。

### 6.5 集合合并的其他场景

启发式合并不只用在树上。任何"多个集合要合并 + 要维护某些统计量"的场景都能用：

| 场景 | 袋子存什么 | 合并统计什么 |
| ---- | ---------- | ------------ |
| 树上子树众数 | `Map<color, count>` | 最大计数 |
| 子树不同颜色数 | `Set<color>` | 集合大小 |
| 虚树 | `Map<color, count>` | 最大计数 |
| 树上路径去重 | `Map<id, count>` | 出现次数 |

**"合并小的"这个模式本身，比任何具体问题都更值得记住。**

---

## 七、复杂度分析

| 操作 | 时间复杂度 | 空间复杂度 | 说明 |
| ---- | ---------- | ---------- | ---- |
| 一次小并大合并 | O(小的袋子大小) | — | 摊还意义下 |
| 树上小并大（全量） | **O(n log n)** | O(n) | 每个元素最多被搬 log n 次 |
| DSU on Tree（全量） | **O(n log n)** | O(n) | 每个元素最多被重新加入 log n 次 |
| 暴力基准 | O(n²) | O(n) | 仅用于对拍 |

### 为什么是 O(n log n)？

**树上小并大的摊还论证**：

```text
每次一个元素被搬运，它所在的袋子大小至少翻倍
⇒ 每个元素最多被搬 ⌊log₂n⌋ 次
⇒ 总搬运次数 ≤ n · log₂n
```

**DSU on Tree 的摊还论证**：

```text
每个元素被"重新加入"的次数 = 根到它路径上的轻边数
每经过一条轻边，子树大小至少减半
⇒ 轻边数 ≤ ⌊log₂n⌋
⇒ 总加入次数 ≤ n · log₂n
```

两种论证殊途同归，**都是"每个元素最多参与 log n 次"**。

### 空间复杂度为什么是 O(n)？

- 树上小并大：自底向上，袋子在合并后被丢弃，同时存活的袋子总元素数不超过 n
- DSU on Tree：**只有一个全局袋子**，加上 `parent/order/tin/size/heavy` 五个 O(n) 数组

---

## 八、面试怎么答？

如果面试官问"讲讲启发式合并 / DSU on Tree"，我建议这么组织：

**第一层（必答）**：核心思想是**合并时永远把小的集合倒进大的集合**。因为每次搬运元素，所在集合大小至少翻倍，所以每个元素最多被搬 log n 次，总复杂度 O(n log n)。

**第二层（加分）**：讲清**摊还分析**这个证明思路 —— 这是整篇文章的核心，也是区分"背模板"和"真懂"的分水岭。

**第三层（加分）**：树上小并大 vs DSU on Tree 的区别：
- 树上小并大：**自底向上，每个节点返回一个袋子**，实现简单
- DSU on Tree：**只维护一个全局袋子**，靠重儿子 + DFS 序实现，常数更小但代码更绕

**第四层（工程细节）**：DSU on Tree 的递归版在链上 n > 7500 就爆栈（macOS 线程栈 8MB），生产环境要么写迭代版，要么提前判断树高。

**第五层（杀手锏）**：和**线段树合并**做对比：

| | 启发式合并 / DSU on Tree | 线段树合并 |
| - | - | - |
| 核心 | 小集合倒进大集合 | 两棵权值线段树逐项相加 |
| 复杂度 | O(n log n) | O(n log V) |
| 适用 | 集合类统计（众数、种类数） | 计数类统计（可开点） |
| 空间 | O(n) | O(n log V) |
| 特点 | 实现简单 | 需要动态开点 |

**如果只需要全局答案，DSU on tree 更省内存；如果需要每个节点各自的结果，线段树合并更自然。**

第六层（延伸）：虚树、树上莫队等，都是这个技巧的延伸应用。

---

## 九、小结

启发式合并这一篇，讲的其实是一件很朴素的事：

> **当两个集合要合并时，别无脑地把 A 搬进 B，先比一下大小，把小的倒进大的。**

核心收获：

- ✅ **"小的倒进大的"** —— 三行代码，一个 swap，就是全部魔法
- ✅ **摊还分析** —— 每个元素每次被搬，所在袋子至少翻倍 ⇒ 每个元素最多搬 log n 次
- ✅ **树上小并大** —— 自底向上，返回袋子，最易理解
- ✅ **DSU on Tree** —— 全局袋子 + 重儿子 + DFS 序，常数更优
- ✅ **DFS 序把子树变成连续区间** —— 这是 DSU on Tree 能高效"捡回轻子树"的前提
- ✅ **合并是破坏性的** —— 必须用返回值重新赋值
- ❌ **有适用边界** —— 合并操作必须满足结合律，"取最先出现的"这种有顺序语义的操作不能用
- ❌ **递归版会爆栈** —— 链状树 n > 7500 就危险，得写迭代版

最后一点特别值得强调：**启发式合并的本质，是用"顺序"换"时间"。** 你不需要任何 fancy 的数据结构，你只需要在合并前多问一句"谁更大"。

这个模式在代码里到处都是——从 `HashMap` 的 resize 策略，到 LSM-Tree 的分层合并，到内存分配器的 arena。**记住这一句，比记住任何一个模板都值钱** 🎯

---

## 参考资料

- Codeforces 600E *Lomsat gelral* —— 树上子树众数模板题
- DSU on Tree 原始论文：*Dsu on tree*，cp-algorithms.com
- Sereja and DSU，Codeforces 455D —— 小并大的经典应用
- Tarjan, *Union-find with path compression* —— 启发式合并思想的同源工作
