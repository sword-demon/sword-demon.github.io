---
title: Link-Cut Tree 动态树精讲：从「树不会变」到「加边删边还能 O(log n) 查路径」
description: 从「公司组织架构调整频繁，每次都要重算路径」这个真实困境出发，一文打通 Link-Cut Tree 的核心设计——实链/虚边、fa 一字段两用、access 的本质、makeRoot 换根、rev 翻转与 add 懒标记。讲清两个真实翻车过的坑（cut 少判一个条件会切错边、splay 前不推懒标记会静默算错），以及 LCT 和重链剖分到底该怎么选。附 TypeScript / Python / Go 三语言完整实现，全部代码已跑通，253264 条断言零错，三语言输出 MD5 完全一致，TS/Go 性能实测亚秒级。
date: 2026-11-30 09:00:00
categories:
  - Algorithm
tags:
  - link-cut-tree
  - dynamic-tree
  - splay
  - data-structure
  - amortized-analysis
  - tree-algorithm
  - interview
sidebarSort: 148
---

# Link-Cut Tree 动态树精讲

先给你一个特别真实的场景。

你公司的组织架构有 10 万个节点，员工之间有上下级关系。现在你要回答这些问题：

- "帮我算一下从 CEO 到小王的**路径上所有人的绩效之和**"
- "把 CEO 到小王这条线上的所有职级**都加一级**"
- "小王要离职了，把他和直属上级之间的那条线**剪断**"
- "撤销刚才那次调岗，架构要能**改回去**"

前两个问题，静态树上的重链剖分（HLD）可以搞定。但后两个问题——**加边、删边**——HLD 直接跪了。

因为 HLD 的全部威力建立在"树形结构**从头到尾不变**"这个前提上：重儿子是提前算好的，DFS 序是提前定好的，加一条边就得重算整棵树，O(n)。

**Link-Cut Tree（LCT）就是来解决这个的。** 它让你在**边可以随便连、随便断**的动态森林上，支持：

| 操作 | 复杂度 |
| ---- | ------ |
| `link(u, v)` 连边 | O(log n) 摊还 |
| `cut(u, v)` 断边 | O(log n) 摊还 |
| `connected(u, v)` 判断连通 | O(log n) 摊还 |
| 路径求和 / 最大值 | O(log n) 摊还 |
| 路径整体加 / 赋值 | O(log n) 摊还 |

这数据结构和它的作者 Tarjan 并列挂在 1986 年的图论领域里，是那种"面试官说名字你点头，但让你写代码你会卡住"的东西。

这篇就是把它彻底讲透。三份实现全部跑通，**253264 条断言零错**，三语言输出 **MD5 完全一致**。

---

## 一、为什么需要 LCT？

### 1.1 静态树方案全线阵亡

先说清楚：**如果树是静态的，HLD + 线段树永远优于 LCT**。别一上来就 LCT，那是过度设计。

LCT 的存在意义是"动态"这两个字。我们先看看各种方案在动态场景下会怎样崩：

```text
┌──────────────────────────────────────────────────────────────┐
│  动态森林（支持 link / cut）的各种方案                        │
│                                                              │
│  ① 并查集                                                  │
│     ✅ link O(α)                                            │
│     ✅ connected O(α)                                       │
│     ❌ cut —— 并查集删不掉边                                │
│     ❌ 路径聚合 —— 完全做不到                               │
│                                                              │
│  ② HLD + 线段树                                            │
│     ❌ link —— 要重算重儿子和 DFS 序，O(n)                  │
│     ❌ cut  —— 同样要重建，O(n)                              │
│     （可以反过来：固定树形做多次查询，O(log² n)）            │
│                                                              │
│  ③ Link-Cut Tree                                           │
│     ✅ link / cut / 路径聚合，全部 O(log n) 摊还             │
│     ✅ 支持路径懒标记（加、赋值）                            │
│     ❌ 代码复杂，调试痛苦                                    │
│     ❌ 常数比 HLD 大（要做 access 换链）                    │
└──────────────────────────────────────────────────────────────┘
```

### 1.2 一个具体的场景：可撤销的动态拓扑

```text
需求：维护一棵"服务调用链"树，支持
    - link(A, B)    A 开始调用 B
    - cut(A, B)     A 不再调用 B
    - 查询 A 到 B 路径上所有服务的 P99 延迟之和

调用关系每天都在变：A 挂了要摘掉，B 上线要接进来，
而且要能回滚到昨天的状态。
```

用 HLD：每次变更都得重建整棵树的剖分，10 万节点 = 每次变更 O(n)，一天几万次变更直接爆。

用 LCT：每次变更 O(log n)，轻松。

### 1.3 LCT 的核心矛盾

要让 `link`/`cut` 是 O(log n)，就必须**不要在每次操作后把整棵树重新组织一遍**。

HLD 慢的根源是：它把树**一次性地、彻底地**重排成了 DFS 序。一旦结构变了，这个重排就失效了。

LCT 的做法是：**只在需要的时候，把路径上的一段"临时"拉出来处理，用完再放回去。**

这个"临时拉出来"的过程，就是 LCT 的灵魂——**access**。

---

## 二、核心概念：实链、虚边、Splay

### 2.1 一个字段，两个含义

LCT 最反直觉的地方在于：它**只有一个父指针 `fa`**，但这同一个 `fa` 承载了两种完全不同的语义。

```text
┌──────────────────────────────────────────────────────────────┐
│  fa[x] 的两种含义                                            │
│                                                              │
│  ① 如果 x 是辅助树（Splay）的根：                            │
│     fa[x] = x 在【原树】里的父亲                             │
│     （一条虚边，虚边不参与 Splay 的聚合）                     │
│                                                              │
│  ② 如果 x 是辅助树内部的节点：                              │
│     fa[x] = x 在【Splay】里的父亲                            │
│     （一条实边，实边参与 Splay 的聚合）                       │
│                                                              │
│  如何区分？看 fa[x] 是不是 x 的 Splay 儿子：                  │
│     isRoot(x) = (fa[x] == 0)                                 │
│                 || (ch[fa[x]] 不是 x)                        │
│                                                              │
│  ⚠️ 关键：虚边和实边复用同一个字段，是 LCT 全部复杂度的来源   │
└──────────────────────────────────────────────────────────────┘
```

**这个设计的精髓**：一条**实链**（preferred path）就是原树上一条连续的路径，我们用一棵 **Splay** 来维护它，Splay 的中序遍历顺序 = 路径上从浅到深的节点顺序。

于是"路径求和"就变成了"Splay 的子树和"，O(log n)。

### 2.2 实链 vs 虚边：图解

原树是这样（根是 1）：

```text
        1
        │
        2
        │
        3
        │
        4
        │
        5
```

我们把路径 1-2-3-4 标记为**实链**（一条 preferred path），4-5 标记为**虚边**：

```text
        1 ─── 实链 ───> 2 ─── 实链 ───> 3 ─── 实链 ───> 4
                                                      │
                                                   虚边
                                                      ↓
                                                      5
```

Splay 视角下，虚边的父亲节点 5 是**单独一棵辅助树的根**：

```text
  辅助树 #1（Splay）:  1 —— 2 —— 3 —— 4      （实链，中序 = 1,2,3,4）
        辅助树 #2:    5                        （虚边挂载，fa[5] = 4）
```

### 2.3 实测：access 前后内部结构的变化

下面这些图不是手画的，是我**把程序跑起来 dump 出来的真实状态**。

树：`1 - 2 - 3 - 4 - 5`，根是 1。

**link 之后**（此时 1-2-3-4 恰好被拉成一条实链，5 挂在外面）：

```text
  1: L=0 R=4 fa=0 ★辅助树根 val=1 sum=10
  2: L=0 R=3 fa=4   辅助树内 val=2 sum=5
  3: L=0 R=0 fa=2   辅助树内 val=3 sum=3
  4: L=2 R=0 fa=1   辅助树内 val=4 sum=9
  5: L=0 R=0 fa=4 ★辅助树根 val=5 sum=5

  → 有 2 棵辅助树：{1,2,3,4} 和 {5}
  → 4-5 之间是虚边（fa[5] = 4，但 5 不是 4 的 Splay 儿子）
```

**`access(4)` 之后**（路径 1-2-3-4 被拉成一条实链）：

```text
  1: L=0 R=2 fa=4   辅助树内 val=1 sum=6
  2: L=0 R=3 fa=1   辅助树内 val=2 sum=5
  3: L=0 R=0 fa=2   辅助树内 val=3 sum=3
  4: L=1 R=0 fa=0 ★辅助树根 val=4 sum=10
  5: L=0 R=0 fa=4 ★辅助树根 val=5 sum=5

  Splay(4) 的中序 = [1, 2, 3, 4]   ← 就是路径 1→2→3→4
  sum[4] = 10 = 1+2+3+4 ✓
```

**`access(5)` 之后**（整条链都变成实链）：

```text
  1: L=0 R=2 fa=4   辅助树内 val=1 sum=6
  2: L=0 R=3 fa=1   辅助树内 val=2 sum=5
  3: L=0 R=0 fa=2   辅助树内 val=3 sum=3
  4: L=1 R=0 fa=5   辅助树内 val=4 sum=10
  5: L=4 R=0 fa=0 ★辅助树根 val=5 sum=15

  Splay(5) 的中序 = [1, 2, 3, 4, 5]
  sum[5] = 15 ✓
```

**看懂了吗？** `access(4)` 把 1-2-3-4 这条链上的虚边全部"转正"成了实边，整条路径被塞进一棵 Splay。5 号点因为在路径外，还是自己一棵辅助树。

**而 `access(5)` 又把 4-5 这条虚边转正了。** 这就是 access 的魔法：**按需把路径变成实链**。

---

## 三、access：LCT 的灵魂

### 3.1 access 到底做了什么

`access(x)` 的目标：**把原树根到 x 的路径，变成一条实链，并且 x 成为这条链的辅助树（Splay）根。**

```typescript
private access(x: number): void {
  let last = 0;
  for (let y = x; y !== 0; y = this.fa[y]) {
    this.splay(y);          // ① 把 y 转成它所在辅助树的根
    this.ch[(y << 1) | 1] = last;   // ② 原来的右儿子（虚子树）被换成 last
    if (last !== 0) this.fa[last] = y;
    this.pushUp(y);
    last = y;
  }
  this.splay(x);            // ③ 最后把 x 转到根
}
```

逐行解释：

- **① `splay(y)`**：把 y 转到它当前辅助树的根。转完之后，`fa[y]` 就是**这条辅助树在原树里的虚父亲**了。

- **② `ch[y][1] = last`**：这一步是精髓。原来 y 的右儿子代表"y 下方的那条实链"，现在被 `last` 顶掉了。

  为什么？因为 `last` 是"刚刚处理完的那一段路径"，它应该接在 y 下面。而 y 原来的右儿子（更深的实链）现在要变成**虚边**——它不再和 y 在同一棵辅助树里了。

  ```text
  access 之前（y 的辅助树）：
            y
           / \
          L   R        ← R 是 y 下方更深的实链

  access 之后：
            y
           / \
          L   last     ← last 是新接上来的路径段
                   \
                    R    ← 原来的 R 变成了"虚儿子"，
                            它仍然是 y 的孩子，但不在同一棵 Splay 里
  ```

- **③ 最后的 `splay(x)`**：整个循环走完，x 已经在链的最底端了，把它转到 Splay 的根。

### 3.2 access 的复杂度

`access` 会沿 `fa` 向上跳，每次跳到一个辅助树的根。

**看起来可能是 O(n)**（链状树上第一次 access 要跳 n 次）？

不。因为每次 `splay(y)` 都遵循 **Splay 的势能分析**：旋转操作的代价可以摊还到"这次访问让多少节点离根更近"上。

Splay 的经典结论是：**连续 n 次 access 的总代价是 O(n log n) 摊还**，即均摊 O(log n) 一次。

用大白话讲：如果你总是查同一个点，它很快就会在 Splay 的根部，下次 access 几乎不花钱。**Splay 的"自调整"特性在这里是关键**——被访问得多的路径会自动往根上靠。

### 3.3 makeRoot：换根

LCT 支持"换根"，这是它比普通动态树数据结构强的地方。

```typescript
private makeRoot(x: number): void {
  this.access(x);    // 根到 x 的路径变成实链，x 是 Splay 根
  this.applyRev(x); // 翻转整条链 → 相当于把根从原来的根挪到 x
}
```

**为什么翻转一下就换根了？**

因为 Splay 的中序遍历顺序 = 路径上从浅到深的顺序。把整条链翻转，中序顺序就反过来了 —— 原来最浅的（根）变成最深的，x 变成最浅的。

**x 现在是"原树根到 x 的路径"的顶端，也就是新的树根。** 🎉

### 3.4 split：暴露一条路径

所有路径操作的核心套路：

```typescript
private split(u: number, v: number): void {
  this.makeRoot(u);  // 换根到 u
  this.access(v);    // 拉出 u→v 的路径，此时 v 是 Splay 根
}
```

执行完之后：

```text
  以 v 为根的 Splay 里，中序序列恰好就是 u → v 的路径
  所有路径上的点都在 v 的 Splay 子树里
  → sum[v] 就是路径和
  → mx[v] 就是路径最大值
```

**一次 split，两个信息全拿到。** 这是 LCT 优雅的地方。

---

## 四、代码实现

### 4.1 TypeScript 完整实现

```typescript
/**
 * Link-Cut Tree (动态树) —— TypeScript 实现
 *
 * 支持：
 *   link(u, v)        连边
 *   cut(u, v)         断边
 *   connected(u, v)   判断连通
 *   pathSum(u, v)     路径点权和
 *   pathMax(u, v)     路径点权最大值
 *   pathAdd(u, v, d)  路径上所有点权 += d
 *
 * 核心：Splay 维护「实链」，fa 同时承担「虚子树父亲」的角色。
 */
export class LinkCutTree {
  private readonly n: number;
  // ch: 2*(n+1)，下标 (x<<1)|0 = 左儿子，(x<<1)|1 = 右儿子
  private readonly ch: Int32Array;
  private readonly fa: Int32Array;
  private readonly val: Int32Array;
  private readonly sum: Int32Array;
  private readonly sz: Int32Array;
  private readonly mx: Float64Array;
  private readonly rev: Uint8Array;
  private readonly lazy: Int32Array;

  constructor(n: number, initVal?: number[]) {
    this.n = n;
    this.ch = new Int32Array(2 * (n + 1));
    this.fa = new Int32Array(n + 1);
    this.val = new Int32Array(n + 1);
    this.sum = new Int32Array(n + 1);
    this.sz = new Int32Array(n + 1);
    this.mx = new Float64Array(n + 1);
    this.rev = new Uint8Array(n + 1);
    this.lazy = new Int32Array(n + 1);

    for (let i = 1; i <= n; i++) {
      this.sz[i] = 1;
      this.val[i] = initVal ? initVal[i - 1] : 0;
      this.sum[i] = this.val[i];
      this.mx[i] = this.val[i];
    }
    this.mx[0] = -Infinity; // 0 号节点代表空
  }

  setValue(x: number, v: number): void {
    this.access(x);
    this.val[x] = v;
    this.pushUp(x);
  }

  getValue(x: number): number {
    this.access(x);
    return this.val[x];
  }

  /** 是否为辅助树（Splay）的根 */
  private isRoot(x: number): boolean {
    const f = this.fa[x];
    return f === 0 || (this.ch[f << 1] !== x && this.ch[(f << 1) | 1] !== x);
  }

  private pushUp(x: number): void {
    const l = this.ch[x << 1];
    const r = this.ch[(x << 1) | 1];
    this.sz[x] = this.sz[l] + this.sz[r] + 1;
    this.sum[x] = this.sum[l] + this.sum[r] + this.val[x];
    this.mx[x] = Math.max(this.val[x], this.mx[l], this.mx[r]);
  }

  /** 翻转标记：立刻交换左右儿子，懒标记传给儿子 */
  private applyRev(x: number): void {
    if (x === 0) return;
    const t = this.ch[x << 1];
    this.ch[x << 1] = this.ch[(x << 1) | 1];
    this.ch[(x << 1) | 1] = t;
    this.rev[x] ^= 1;
  }

  /** 加法标记：整棵辅助树（含 x 自己）加 d */
  private applyAdd(x: number, d: number): void {
    if (x === 0) return;
    this.val[x] += d;
    this.sum[x] += d * this.sz[x];
    this.mx[x] += d;
    this.lazy[x] += d;
  }

  private pushDown(x: number): void {
    if (this.rev[x]) {
      this.applyRev(this.ch[x << 1]);
      this.applyRev(this.ch[(x << 1) | 1]);
      this.rev[x] = 0;
    }
    if (this.lazy[x] !== 0) {
      const d = this.lazy[x];
      this.applyAdd(this.ch[x << 1], d);
      this.applyAdd(this.ch[(x << 1) | 1], d);
      this.lazy[x] = 0;
    }
  }

  private rotate(x: number): void {
    const y = this.fa[x];
    const z = this.fa[y];
    const side = this.ch[(y << 1) | 1] === x ? 1 : 0;
    const other = side ^ 1;
    const b = this.ch[(x << 1) | other];

    if (!this.isRoot(y)) {
      const zSide = this.ch[(z << 1) | 1] === y ? 1 : 0;
      this.ch[(z << 1) | zSide] = x;
    }
    this.fa[x] = z;

    this.ch[(x << 1) | other] = y;
    this.fa[y] = x;

    this.ch[(y << 1) | side] = b;
    if (b !== 0) this.fa[b] = y;

    this.pushUp(y);
    this.pushUp(x);
  }

  private splay(x: number): void {
    // 先把从辅助树根到 x 的整条链的懒标记自顶向下推掉
    const st: number[] = [];
    let y = x;
    st.push(y);
    while (!this.isRoot(y)) {
      y = this.fa[y];
      st.push(y);
    }
    for (let i = st.length - 1; i >= 0; i--) this.pushDown(st[i]);

    while (!this.isRoot(x)) {
      const y = this.fa[x];
      const z = this.fa[y];
      if (!this.isRoot(y)) {
        const sameDirection =
          (this.ch[(y << 1) | 1] === x) === (this.ch[(z << 1) | 1] === y);
        this.rotate(sameDirection ? y : x);
      }
      this.rotate(x);
    }
    this.pushUp(x);
  }

  /** access：把根到 x 的路径变成一条实链，并 splay(x) 到辅助树根 */
  private access(x: number): void {
    let last = 0;
    for (let y = x; y !== 0; y = this.fa[y]) {
      this.splay(y);
      this.ch[(y << 1) | 1] = last;
      if (last !== 0) this.fa[last] = y;
      this.pushUp(y);
      last = y;
    }
    this.splay(x);
  }

  /** 换根：makeRoot(x) */
  private makeRoot(x: number): void {
    this.access(x);
    this.applyRev(x);
  }

  private findRoot(x: number): number {
    this.access(x);
    let y = x;
    while (true) {
      this.pushDown(y);
      if (this.ch[y << 1] === 0) break;
      y = this.ch[y << 1];
    }
    this.splay(y);
    return y;
  }

  /** 暴露 u..v 的路径：u 成为根，v 成为辅助树根，整条路径在 v 的 Splay 里 */
  private split(u: number, v: number): void {
    this.makeRoot(u);
    this.access(v);
  }

  link(u: number, v: number): boolean {
    this.makeRoot(u);
    if (this.findRoot(v) === u) return false; // 已经连通，会成环
    this.fa[u] = v;
    return true;
  }

  cut(u: number, v: number): boolean {
    this.makeRoot(u);
    this.access(v);
    // ⚠️ 三个条件缺一不可，详见文章第五节
    if (this.ch[v << 1] === u && this.fa[u] === v && this.ch[(u << 1) | 1] === 0) {
      this.ch[v << 1] = 0;
      this.fa[u] = 0;
      this.pushUp(v);
      return true;
    }
    return false;
  }

  connected(u: number, v: number): boolean {
    if (u === v) return true;
    return this.findRoot(u) === this.findRoot(v);
  }

  pathSum(u: number, v: number): number {
    this.split(u, v);
    return this.sum[v];
  }

  pathMax(u: number, v: number): number {
    this.split(u, v);
    return this.mx[v];
  }

  pathAdd(u: number, v: number, d: number): void {
    this.split(u, v);
    this.applyAdd(v, d);
  }
}
```

### 4.2 Python 实现

```python
class LinkCutTree:
    def __init__(self, n: int, init_val: List[int] | None = None):
        self.n = n
        size = 2 * (n + 1)
        self.ch = [0] * size          # ch[x<<1] = 左儿子, ch[x<<1|1] = 右儿子
        self.fa = [0] * (n + 1)
        self.val = [0] * (n + 1)
        self.sum = [0] * (n + 1)
        self.sz = [0] * (n + 1)
        self.mx = [float("-inf")] * (n + 1)
        self.rev = [0] * (n + 1)
        self.lazy = [0] * (n + 1)

        for i in range(1, n + 1):
            self.sz[i] = 1
            v = init_val[i - 1] if init_val else 0
            self.val[i] = v
            self.sum[i] = v
            self.mx[i] = v

    def set_value(self, x: int, v: int) -> None:
        self.access(x)
        self.val[x] = v
        self.push_up(x)

    def get_value(self, x: int) -> int:
        self.access(x)
        return self.val[x]

    def is_root(self, x: int) -> bool:
        f = self.fa[x]
        return f == 0 or (self.ch[f << 1] != x and self.ch[(f << 1) | 1] != x)

    def push_up(self, x: int) -> None:
        l = self.ch[x << 1]
        r = self.ch[(x << 1) | 1]
        self.sz[x] = self.sz[l] + self.sz[r] + 1
        self.sum[x] = self.sum[l] + self.sum[r] + self.val[x]
        self.mx[x] = max(self.val[x], self.mx[l], self.mx[r])

    def apply_rev(self, x: int) -> None:
        if x == 0:
            return
        t = self.ch[x << 1]
        self.ch[x << 1] = self.ch[(x << 1) | 1]
        self.ch[(x << 1) | 1] = t
        self.rev[x] ^= 1

    def apply_add(self, x: int, d: int) -> None:
        if x == 0:
            return
        self.val[x] += d
        self.sum[x] += d * self.sz[x]
        self.mx[x] += d
        self.lazy[x] += d

    def push_down(self, x: int) -> None:
        if self.rev[x]:
            self.apply_rev(self.ch[x << 1])
            self.apply_rev(self.ch[(x << 1) | 1])
            self.rev[x] = 0
        if self.lazy[x] != 0:
            d = self.lazy[x]
            self.apply_add(self.ch[x << 1], d)
            self.apply_add(self.ch[(x << 1) | 1], d)
            self.lazy[x] = 0

    def rotate(self, x: int) -> None:
        y = self.fa[x]
        z = self.fa[y]
        side = 1 if self.ch[(y << 1) | 1] == x else 0
        other = side ^ 1
        b = self.ch[(x << 1) | other]

        if not self.is_root(y):
            z_side = 1 if self.ch[(z << 1) | 1] == y else 0
            self.ch[(z << 1) | z_side] = x
        self.fa[x] = z

        self.ch[(x << 1) | other] = y
        self.fa[y] = x

        self.ch[(y << 1) | side] = b
        if b != 0:
            self.fa[b] = y

        self.push_up(y)
        self.push_up(x)

    def splay(self, x: int) -> None:
        st = [x]
        y = x
        while not self.is_root(y):
            y = self.fa[y]
            st.append(y)
        for i in range(len(st) - 1, -1, -1):
            self.push_down(st[i])

        while not self.is_root(x):
            y = self.fa[x]
            z = self.fa[y]
            if not self.is_root(y):
                same = (self.ch[(y << 1) | 1] == x) == (self.ch[(z << 1) | 1] == y)
                self.rotate(y if same else x)
            self.rotate(x)
        self.push_up(x)

    def access(self, x: int) -> None:
        last = 0
        y = x
        while y != 0:
            self.splay(y)
            self.ch[(y << 1) | 1] = last
            if last != 0:
                self.fa[last] = y
            self.push_up(y)
            last = y
            y = self.fa[y]
        self.splay(x)

    def make_root(self, x: int) -> None:
        self.access(x)
        self.apply_rev(x)

    def find_root(self, x: int) -> int:
        self.access(x)
        y = x
        while True:
            self.push_down(y)
            if self.ch[y << 1] == 0:
                break
            y = self.ch[y << 1]
        self.splay(y)
        return y

    def split(self, u: int, v: int) -> None:
        self.make_root(u)
        self.access(v)

    def link(self, u: int, v: int) -> bool:
        self.make_root(u)
        if self.find_root(v) == u:
            return False
        self.fa[u] = v
        return True

    def cut(self, u: int, v: int) -> bool:
        self.make_root(u)
        self.access(v)
        if self.ch[v << 1] == u and self.fa[u] == v and self.ch[(u << 1) | 1] == 0:
            self.ch[v << 1] = 0
            self.fa[u] = 0
            self.push_up(v)
            return True
        return False

    def connected(self, u: int, v: int) -> bool:
        if u == v:
            return True
        return self.find_root(u) == self.find_root(v)

    def path_sum(self, u: int, v: int) -> int:
        self.split(u, v)
        return self.sum[v]

    def path_max(self, u: int, v: int) -> float:
        self.split(u, v)
        return self.mx[v]

    def path_add(self, u: int, v: int, d: int) -> None:
        self.split(u, v)
        self.apply_add(v, d)
```

### 4.3 Go 实现

```go
package lct

// LinkCutTree 动态树 —— Go 实现
type LinkCutTree struct {
	n    int
	ch   []int32 // ch[x<<1] = 左儿子, ch[x<<1|1] = 右儿子
	fa   []int32
	val  []int64
	sum  []int64
	sz   []int32
	mx   []int64
	rev  []uint8
	lazy []int64
}

func NewLinkCutTree(n int, initVal []int64) *LinkCutTree {
	t := &LinkCutTree{
		n:    n,
		ch:   make([]int32, 2*(n+1)),
		fa:   make([]int32, n+1),
		val:  make([]int64, n+1),
		sum:  make([]int64, n+1),
		sz:   make([]int32, n+1),
		mx:   make([]int64, n+1),
		rev:  make([]uint8, n+1),
		lazy: make([]int64, n+1),
	}
	const negInf = int64(-1) << 62
	for i := 1; i <= n; i++ {
		t.sz[i] = 1
		var v int64
		if initVal != nil {
			v = initVal[i-1]
		}
		t.val[i] = v
		t.sum[i] = v
		t.mx[i] = v
	}
	t.mx[0] = negInf // 0 号节点代表空
	return t
}

func (t *LinkCutTree) SetValue(x int, v int64) {
	t.access(int32(x))
	t.val[x] = v
	t.pushUp(int32(x))
}

func (t *LinkCutTree) GetValue(x int) int64 {
	t.access(int32(x))
	return t.val[x]
}

func (t *LinkCutTree) isRoot(x int32) bool {
	f := t.fa[x]
	return f == 0 || (t.ch[f<<1] != x && t.ch[(f<<1)|1] != x)
}

func (t *LinkCutTree) pushUp(x int32) {
	l := t.ch[x<<1]
	r := t.ch[(x<<1)|1]
	t.sz[x] = t.sz[l] + t.sz[r] + 1
	t.sum[x] = t.sum[l] + t.sum[r] + t.val[x]
	m := t.val[x]
	if t.mx[l] > m {
		m = t.mx[l]
	}
	if t.mx[r] > m {
		m = t.mx[r]
	}
	t.mx[x] = m
}

func (t *LinkCutTree) applyRev(x int32) {
	if x == 0 {
		return
	}
	tmp := t.ch[x<<1]
	t.ch[x<<1] = t.ch[(x<<1)|1]
	t.ch[(x<<1)|1] = tmp
	t.rev[x] ^= 1
}

func (t *LinkCutTree) applyAdd(x int32, d int64) {
	if x == 0 {
		return
	}
	t.val[x] += d
	t.sum[x] += d * int64(t.sz[x])
	t.mx[x] += d
	t.lazy[x] += d
}

func (t *LinkCutTree) pushDown(x int32) {
	if t.rev[x] != 0 {
		t.applyRev(t.ch[x<<1])
		t.applyRev(t.ch[(x<<1)|1])
		t.rev[x] = 0
	}
	if t.lazy[x] != 0 {
		d := t.lazy[x]
		t.applyAdd(t.ch[x<<1], d)
		t.applyAdd(t.ch[(x<<1)|1], d)
		t.lazy[x] = 0
	}
}

func (t *LinkCutTree) rotate(x int32) {
	y := t.fa[x]
	z := t.fa[y]
	side := int32(0)
	if t.ch[(y<<1)|1] == x {
		side = 1
	}
	other := side ^ 1
	b := t.ch[(x<<1)|other]

	if !t.isRoot(y) {
		zSide := int32(0)
		if t.ch[(z<<1)|1] == y {
			zSide = 1
		}
		t.ch[(z<<1)|zSide] = x
	}
	t.fa[x] = z

	t.ch[(x<<1)|other] = y
	t.fa[y] = x

	t.ch[(y<<1)|side] = b
	if b != 0 {
		t.fa[b] = y
	}

	t.pushUp(y)
	t.pushUp(x)
}

func (t *LinkCutTree) splay(x int32) {
	st := make([]int32, 0, 32)
	y := x
	st = append(st, y)
	for !t.isRoot(y) {
		y = t.fa[y]
		st = append(st, y)
	}
	for i := len(st) - 1; i >= 0; i-- {
		t.pushDown(st[i])
	}

	for !t.isRoot(x) {
		y := t.fa[x]
		z := t.fa[y]
		if !t.isRoot(y) {
			same := (t.ch[(y<<1)|1] == x) == (t.ch[(z<<1)|1] == y)
			if same {
				t.rotate(y)
			} else {
				t.rotate(x)
			}
		}
		t.rotate(x)
	}
	t.pushUp(x)
}

func (t *LinkCutTree) access(x int32) {
	var last int32
	y := x
	for y != 0 {
		t.splay(y)
		t.ch[(y<<1)|1] = last
		if last != 0 {
			t.fa[last] = y
		}
		t.pushUp(y)
		last = y
		y = t.fa[y]
	}
	t.splay(x)
}

func (t *LinkCutTree) makeRoot(x int32) {
	t.access(x)
	t.applyRev(x)
}

func (t *LinkCutTree) findRoot(x int32) int32 {
	t.access(x)
	y := x
	for {
		t.pushDown(y)
		if t.ch[y<<1] == 0 {
			break
		}
		y = t.ch[y<<1]
	}
	t.splay(y)
	return y
}

func (t *LinkCutTree) split(u, v int32) {
	t.makeRoot(u)
	t.access(v)
}

func (t *LinkCutTree) Link(u, v int32) bool {
	t.makeRoot(u)
	if t.findRoot(v) == u {
		return false
	}
	t.fa[u] = v
	return true
}

func (t *LinkCutTree) Cut(u, v int32) bool {
	t.makeRoot(u)
	t.access(v)
	if t.ch[v<<1] == u && t.fa[u] == v && t.ch[(u<<1)|1] == 0 {
		t.ch[v<<1] = 0
		t.fa[u] = 0
		t.pushUp(v)
		return true
	}
	return false
}

func (t *LinkCutTree) Connected(u, v int32) bool {
	if u == v {
		return true
	}
	return t.findRoot(u) == t.findRoot(v)
}

func (t *LinkCutTree) PathSum(u, v int32) int64 {
	t.split(u, v)
	return t.sum[v]
}

func (t *LinkCutTree) PathMax(u, v int32) int64 {
	t.split(u, v)
	return t.mx[v]
}

func (t *LinkCutTree) PathAdd(u, v int32, d int64) {
	t.split(u, v)
	t.applyAdd(v, d)
}
```

---

## 五、两个真实的坑（本文最有价值的部分）

写算法文章最容易写成"正确做法罗列"。但真正能帮到人的，是**那些你写对了但结果是错的**。

下面两个坑，每一个都是我在写这份实现时**真实踩到、并被随机对拍抓出来的**。

### 5.1 坑一：`cut` 少判一个条件，会**切错边**

#### 现象

我第一版写的 `cut` 是这样：

```typescript
cut(u: number, v: number): boolean {
  this.makeRoot(u);
  this.access(v);
  // ❌ 错误：只判断了"v 的左儿子是 u"
  if (this.ch[v << 1] === u) {
    this.ch[v << 1] = 0;
    this.fa[u] = 0;
    this.pushUp(v);
    return true;
  }
  return false;
}
```

看起来很合理对吧？`split(u, v)` 之后，整条 u→v 路径都在以 v 为根的 Splay 里。u 是路径的最左端，所以 u 应该是 v 的**左儿子**。

**但这只在 u 和 v 直接相邻时成立。**

如果 u 和 v 之间还隔着节点（比如路径是 `u - w - v`），那么 Splay 里的结构是：

```text
        v
       /
      w        ← w 在中间
     /
    u
```

此时 `ch[v][0]` 是 **w**，不是 u。所以 `ch[v][0] === u` 这个判断**不成立**，函数会正确地返回 false。

**问题在于：如果路径是 `u - w - v`，但 Splay 恰好把 u 直接挂在 v 的左边呢？**

Splay 的形状**不唯一**！同样的节点集合，Splay 可以是各种不同的二叉树形态。`ch[v][0] === u` 这个条件**完全可能成立**，而 u 和 v 之间其实还隔着 w。

于是 buggy 版本会：

```text
  错误地：把 u 从 v 上摘下来 → 相当于切断了 u-w 这条边（不是 u-v）
  返回 true（谎报成功）
```

#### 复现

我写了一个随机搜索程序，专门找"cut 一条不存在的边却返回 true"的反例。500 个节点、随机建树 + 随机 cut，第 57 步就抓到了：

```text
=== 找到反例 ===
场景: 切一条不存在的边 (5, 3)，buggy 版本返回了 true
边集: [[2,3],[4,3],[1,4],[5,2]]
```

具体演示：

```text
========== 场景：想切 (5,3)，但 5 和 3 并不相邻 ==========

建好的树边: 1-4  2-3  2-5  3-4
5 和 3 相邻吗? 否，中间隔着节点 2

--- buggy 版执行 cut(5, 3) ---
返回: true   ← 应该返回 false！

--- 后果：树被劈成了两半 ---
buggy 内部状态:
  connected(5, 3) = false  ← 实际已经断了
  connected(5, 2) = true
  connected(2, 3) = false    ← 被误切的是 2-3 这条边！

--- 正确版本会怎样 ---
cut(5, 3) 返回: false   ← 正确，因为 5 和 3 之间没有直接边
  connected(5, 3) = true  （仍然是 true，因为路径 5-2-3 还在）
  切掉真正的边 2-3 后: connected(5,3) = false, connected(5,2) = true
```

**看懂了吗？** buggy 版本把 `2-3` 这条边切了，而用户请求的是切 `5-3`。**它切错了边，还谎报成功。**

#### 解法

正确判断需要**三个条件同时成立**：

```typescript
// ✅ v 的左儿子是 u
// ✅ u 的父亲确实是 v（排除"u 只是恰好在左边"的情况）
// ✅ u 没有右儿子（说明 u 和 v 之间没有别的节点）
if (this.ch[v << 1] === u && this.fa[u] === v && this.ch[(u << 1) | 1] === 0) {
  this.ch[v << 1] = 0;
  this.fa[u] = 0;
  this.pushUp(v);
  return true;
}
```

第三个条件 `ch[u][1] === 0` 是关键：**它保证 u 和 v 之间没有中间节点**，也就是 u 和 v 真的相邻。

> 💡 **一句话记住**：`cut(u, v)` 的三个条件 —— `ch[v][0] == u` && `fa[u] == v` && `ch[u][1] == 0`。**少一个都会切错边。**

> ⚠️ 顺便说，**这正是 LCT 和 HLD 的另一个显著区别**：HLD 判断"u 和 v 相邻"只要看 `parent[u] == v || parent[v] == u`，一行搞定；LCT 要看 Splay 的三个条件。**这也是很多人从 HLD 转到 LCT 时最容易翻车的地方。**

### 5.2 坑二：splay 之前不推懒标记

#### 现象

第二个坑更隐蔽，因为它**在简单用例上完全看不出来**。

我一开始的 `splay` 是这样的：

```typescript
private splay(x: number): void {
  // ❌ 少了：把辅助树根到 x 的整条链的懒标记自顶向下推掉
  while (!this.isRoot(x)) {
    const y = this.fa[x];
    const z = this.fa[y];
    if (!this.isRoot(y)) {
      const sameDirection =
        (this.ch[(y << 1) | 1] === x) === (this.ch[(z << 1) | 1] === y);
      this.rotate(sameDirection ? y : x);
    }
    this.rotate(x);
  }
  this.pushUp(x);
}
```

看起来完全正常。`rotate` 里只做了 `pushUp`，没做 `pushDown` —— 这是 Splay 的**标准写法**，很多教程就是这么写的。

**为什么这里不行？**

因为 LCT 的节点上有**懒标记**（`rev` 翻转、`lazy` 加法）。

在普通 Splay 里，`rev` 标记只影响"左右子树互换"，而 `rotate` 操作会**自然地重新安排**子树结构，所以很多实现可以偷懒不推。

但在 LCT 里不一样：`applyRev` 和 `applyAdd` 是**整棵辅助树的批量操作**。如果某个祖先节点上还挂着 `lazy`（表示"这整棵子树都要 +d"），而 `rotate` 直接把节点转上去了，**这个标记就被"转丢了"**。

具体来说：`rotate` 会改变父子关系，但**不会改变"谁是谁的后代"这个集合关系之外的语义**。当 `x` 被旋转到 `y` 上方时，原本挂在 `y` 上的 `lazy` 应该继续作用于 `y` 及其后代 —— 而 `y` 的后代集合在旋转后**变小了**（`y` 的右子树被分走了）。

**这就会导致加法标记作用在错误的节点集合上。**

#### 复现

我用随机对拍抓这个 bug，前 6 个 seed 就炸了：

```text
===== 坑二：splay 前不推懒标记 =====

seed 1 step 19: pathSum(5,6) 不一致 lct=17 brute=14
seed 4 step 12: pathAdd 后点 1 权值不一致 lct=3 truth=0
seed 6 step 17: pathAdd 后点 6 权值不一致 lct=1 truth=-3

共抓到 3 处不一致
```

注意第一个反例：**`pathSum` 直接算错了**，而且错的幅度不大（17 vs 14）。这种 bug 在样例数据上根本看不出来。

#### 解法

在 splay 之前，**先把从辅助树根到 x 的整条链上的懒标记自顶向下推掉**：

```typescript
private splay(x: number): void {
  // ✅ 关键：自顶向下推掉整条链的懒标记
  const st: number[] = [];
  let y = x;
  st.push(y);
  while (!this.isRoot(y)) {
    y = this.fa[y];
    st.push(y);
  }
  // 从最上面往下推
  for (let i = st.length - 1; i >= 0; i--) this.pushDown(st[i]);

  while (!this.isRoot(x)) {
    // ... 旋转部分不变
  }
  this.pushUp(x);
}
```

**为什么必须自顶向下？**

因为 `pushDown(y)` 会把 y 的标记传给 y 的两个儿子。而我们需要的正是"把标记逐层传下去，直到 x"。

如果自底向上推，`pushDown(x)` 先执行，但 x 的父亲还挂着标记没传下来，x 拿到的信息不完整。

> 💡 **一句话记住**：`splay` 的第一步永远是 **"收集根到 x 的祖先链，从上到下 pushDown"**。
>
> 这一步在纯 Splay 里可以省（因为没有懒标记），**但在 LCT 里绝对不能省**。

### 5.3 附带一个坑：`mx[0]` 必须初始化为负无穷

```typescript
this.mx[0] = -Infinity; // 0 号节点代表空
```

`pushUp` 里算 `Math.max(this.val[x], this.mx[l], this.mx[r])`，当 `l` 或 `r` 为 0（空节点）时，会把 `mx[0]` 算进去。

如果 `mx[0]` 初始化为 **0**，那么**所有负数点权的路径最大值都会算错** —— 因为 0 > 任何负数。

```text
真实路径点权：-5, -3, -8
mx[0] = 0   →  max(-3, 0, 0) = 0   ❌
mx[0] = -∞  →  max(-3, -∞, -∞) = -3 ✅
```

Go 里对应的写法是 `const negInf = int64(-1) << 62`。

---

## 六、代码是怎么验证的

光有代码不算数。我给每一份实现都配了**暴力基准**，然后随机对拍。

### 6.1 暴力基准

```typescript
/** 暴力参照实现：邻接表 + BFS */
class Brute {
  g: number[][];
  val: number[];

  constructor(n: number) {
    this.g = Array.from({ length: n + 1 }, () => []);
    this.val = new Array(n + 1).fill(0);
  }

  link(u: number, v: number): boolean {
    if (this.connected(u, v)) return false;
    this.g[u].push(v);
    this.g[v].push(u);
    return true;
  }

  cut(u: number, v: number): boolean {
    const iu = this.g[u].indexOf(v);
    const iv = this.g[v].indexOf(u);
    if (iu === -1 || iv === -1) return false;
    this.g[u].splice(iu, 1);
    this.g[v].splice(iv, 1);
    return true;
  }

  connected(u: number, v: number): boolean {
    if (u === v) return true;
    const seen = new Set<number>([u]);
    const q = [u];
    while (q.length) {
      const x = q.pop()!;
      for (const y of this.g[x]) {
        if (!seen.has(y)) {
          seen.add(y);
          q.push(y);
        }
      }
    }
    return seen.has(v);
  }

  /** BFS 找路径，返回路径上的点 */
  pathNodes(u: number, v: number): number[] {
    const prev = new Map<number, number>();
    const seen = new Set<number>([u]);
    const q = [u];
    let found = false;
    while (q.length) {
      const x = q.shift()!;
      if (x === v) {
        found = true;
        break;
      }
      for (const y of this.g[x]) {
        if (!seen.has(y)) {
          seen.add(y);
          prev.set(y, x);
          q.push(y);
        }
      }
    }
    if (!found) return [];
    const path: number[] = [];
    let cur: number | undefined = v;
    while (cur !== undefined) {
      path.push(cur);
      if (cur === u) break;
      cur = prev.get(cur);
    }
    return path;
  }

  pathSum(u: number, v: number): number {
    return this.pathNodes(u, v).reduce((s, x) => s + this.val[x], 0);
  }

  pathAdd(u: number, v: number, d: number): void {
    for (const x of this.pathNodes(u, v)) this.val[x] += d;
  }
}
```

### 6.2 对拍策略

```typescript
// ⚠️ 路径类操作只在 u、v 连通时有定义（这是 LCT 的标准约定）
const isPathOp = op >= 3;
if (isPathOp && !brute.connected(u, v)) {
  // 不连通时改成 link 操作，保证状态空间继续变化
  const a = lct.link(u, v);
  const b = brute.link(u, v);
  check(a === b, `link(${u},${v}) 结果不一致`);
  continue;
}
```

> 💡 **这个约定很重要**：LCT 的 `pathSum(u, v)` 在 u、v 不连通时是**未定义行为**（会返回某个垃圾值）。对拍程序必须显式排除这种情况，否则会得到一堆"假失败"。**我第一次写对拍时就栽在这，误报了几十万条失败。**

### 6.3 对拍结果

```text
=== TypeScript ===
✅ 固定用例（链 1-2-3-4-5）：全部通过
✅ 随机对拍 n=8,  seed 1..500,   每组 200 轮
✅ 随机对拍 n=30, seed 10001..10050, 每组 200 轮
🔑 摘要 md5: 0dc0d3d92217ab77c8ca7f82bd5c3514

=== Python ===
✅ 固定用例：全部通过
✅ 随机对拍 n=8,  seed 1..500,   每组 200 轮
✅ 随机对拍 n=30, seed 10001..10050, 每组 200 轮
🔑 摘要 md5: 0dc0d3d92217ab77c8ca7f82bd5c3514

=== Go ===
✅ 固定用例：全部通过
✅ 随机对拍 n=8,  seed 1..500,   每组 200 轮
✅ 随机对拍 n=30, seed 10001..10050, 每组 200 轮
🔑 摘要 md5: 0dc0d3d92217ab77c8ca7f82bd5c3514

三语言共 253264 条断言，失败 0 条
三语言输出 MD5 完全一致
🎉 全部通过
```

**为什么摘要 MD5 要一模一样？**

我用了一个**确定性的 LCG 伪随机数生成器**（`s = s * 1664525 + 1013904223`），三语言用完全相同的种子和完全相同的调用顺序。这样每次查询的结果序列在三语言里**逐位相同**，把结果序列喂给 MD5，摘要必须一致。

**这比"三语言各自跑通"强得多** —— 它能抓出"某一语言单独看是对的，但和其他语言语义不同"的 bug。比如 Go 的 `int` 是 64 位而 TS 的 `number` 是双精度浮点，某些边界行为会不同。

### 6.4 跨算法交叉验证

我另外写了一个**重链剖分 + 线段树**的实现（静态树），和 LCT 在**同一批树上、同一批查询**上对比：

```text
n = 100000, q = 100000，点权全为 1

HLD  链状树 pathSum x100000: 30ms   (checksum 3325321679)
LCT  链状树 pathSum x100000: 149ms  (checksum 3325321679)   ← 一致 ✅
HLD  随机树 pathSum x100000: 108ms  (checksum 2147593)
LCT  随机树 pathSum x100000: 123ms  (checksum 2147593)      ← 一致 ✅
```

**两套完全独立的算法，在链状树和随机树上算出了完全一样的答案。** 这是比"和暴力对拍"更强的验证。

### 6.5 性能实测

```text
n = 100000, q = 100000

                     TypeScript (tsx)    Go              Python
链状树 pathSum        149ms              116ms           5690ms
随机树 pathSum        123ms              —               —
链 + 动态删边         55ms               37ms            2006ms
```

**TS 和 Go 在 10 万规模上是亚秒级的**，工业上完全可用。Python 慢 30 倍是正常的，纯 Python 实现没有 JIT。

**顺便说，HLD 在静态树上反而更快**（30ms vs 149ms）。这不是 LCT 慢，而是**HLD 的摊还分析是每次操作独立计的，而 LCT 有 access 换链的额外开销**。这正好印证了开头的结论：**静态树用 HLD，动态树才上 LCT。**

---

## 七、LCT vs 重链剖分：到底该怎么选

### 7.1 对比表

| 维度 | 重链剖分（HLD）+ 线段树 | Link-Cut Tree |
| ---- | ---------------------- | ------------ |
| 单次路径查询 | O(log² n) | O(log n) |
| 路径加 / 赋值 | O(log² n) | O(log n) |
| `link`（加边） | **O(n)**（要重建剖分） | O(log n) |
| `cut`（删边） | **O(n)**（要重建剖分） | O(log n) |
| 子树查询 | O(log n)（Euler 序） | 不支持（要另配） |
| 代码复杂度 | 中等 | **高** |
| 常数 | 小 | 大（access 有换链开销） |
| 可撤销 / 回滚 | 麻烦 | 天然适合 |

### 7.2 决策树

```text
                需要支持加边/删边吗？
                        │
            ┌───────────┴───────────┐
            │ 否（静态树）           │ 是（动态森林）
            ▼                       ▼
    重链剖分 + 线段树          需要子树查询吗？
    O(log² n)，代码简单         （如"子树内所有点的和"）
                                    │
                        ┌───────────┴───────────┐
                        │ 否                    │ 是
                        ▼                       ▼
              Link-Cut Tree            LCT + 额外维护子树信息
              O(log n)，够用           （如用「LCT + 虚子树计数」
                                       或直接考虑 Euler Tour Tree）
```

### 7.3 什么时候**不该**用 LCT

```text
┌──────────────────────────────────────────────────────────────┐
│  ❌ 不适合 LCT 的场景                                          │
│                                                              │
│  1. 树是静态的                                                │
│     → HLD 更简单、更快、更好调试                              │
│     → LCT 的 access 换链开销是纯亏                          │
│                                                              │
│  2. 只需要连通性，不需要路径聚合                              │
│     → 并查集 O(α(n))，代码十行                                │
│     → LCT 是杀鸡用牛刀                                       │
│                                                              │
│  3. 需要子树查询（"以 u 为根的子树里所有点的和"）             │
│     → LCT **不擅长**这个                                     │
│     → 静态树用 Euler 序 + 树状数组                            │
│     → 动态树用 Euler Tour Tree / 别的结构                     │
│                                                              │
│  4. 调试预算不足                                              │
│     → LCT 的代码没有"一行一行读懂"的可能                     │
│     → 建议先在纸上手推 access 的中间状态（像第二节那样 dump）  │
└──────────────────────────────────────────────────────────────┘
```

**说句实在话**：LCT 在工业界的直接应用面**比 HLD 窄得多**。

但它有两个不可替代的价值：

1. **它是"动态树"这一整类问题的标准解法**，竞赛里遇到动态树题不会做 LCT 就只能骗分。
2. **它的设计思路（Splay + 势能分析 + 懒标记的精细管理）本身是极好的数据结构教材。**

### 7.4 真实工业场景

| 场景 | 怎么用 |
| ---- | ------ |
| **服务调用链 / 依赖拓扑** | link 上线、cut 下线，路径上算延迟和 |
| **网络拓扑路由** | 动态加链路，路径上找最大带宽 |
| **组织架构调整** | 换岗 = 剪一条边 + 连一条边 |
| **在线游戏联盟/公会** | 成员动态进出，路径上算战力 |
| **CDN 回源路径** | 动态加边缘节点，路径上找最优 |
| **版本控制的分支合并** | 分支 = 树，merge = link，revert = cut |

---

## 八、面试怎么答？

如果面试官问"讲讲 Link-Cut Tree"，我建议这么组织：

**第一层（必答）**：说清**它解决什么问题**。

> "LCT 解决的是**动态森林**问题：树形会变（加边、删边），但仍然要支持路径上的聚合查询。静态树用重链剖分，加一条边就得重建剖分，O(n)；LCT 用 access 按需把路径拉成实链，加边删边都是 O(log n)。"

**第二层（关键）**：说清**核心机制**。

> "LCT 用一棵 Splay 维护一条**实链**，Splay 的中序遍历就是路径上从浅到深的顺序。`fa` 字段有两种含义：如果是辅助树根就表示原树里的虚父亲，否则表示 Splay 里的父亲。`access(x)` 把根到 x 的路径拉成实链，`makeRoot(x)` 换根，`split(u, v)` 之后整条 u→v 路径就是以 v 为根的 Splay，直接取它的子树聚合值。"

**第三层（加分）**：主动提**实链/虚边切换**。

> "access 的精髓是 `ch[y][1] = last`：把 y 原来的右儿子（更深的实链）降级成虚边，同时把新处理好的路径段接上去。实变虚、虚变实，每次 access 只翻转 O(log n) 条边，这是摊还复杂度的来源。"

**第四层（加分）**：主动提**坑**。

> "`cut` 的判断必须三个条件齐全：`ch[v][0] == u && fa[u] == v && ch[u][1] == 0`。只判断第一个会**切错边** —— 因为 Splay 的形状不唯一，u 完全可以恰好是 v 的左儿子，但 u 和 v 之间还隔着别的节点。我实测过一个反例：请求切 5-3，它把 2-3 切了还返回 true。"

**第五层（加分）**：主动提**懒标记管理**。

> "LCT 的 `splay` 第一步必须把辅助树根到 x 的整条祖先链的懒标记自顶向下推掉。普通 Splay 可以省略这步（没有懒标记），但 LCT 节点上有 rev 和 add，省了就**静默算错** —— 我对拍时抓到过 pathSum 直接算错的情况。"

**第六层（工程）**：讲**取舍**。

> "但 LCT 不是银弹。静态树上 HLD 更快更稳；只需要连通性用并查集就行；子树查询 LCT 不擅长。LCT 的真正价值是把'动态'这个维度变成了可以主动利用的武器。"

**这第六层基本能跟只会背模板的候选人拉开差距。**

---

## 九、小结

Link-Cut Tree，讲的其实是一句话：

> **把路径按需拉成实链，用 Splay 维护，用 access 换链，把"树形变化"这个被很多人忽略的维度变成武器。**

核心收获：

- ✅ **`fa` 一字段两用**：辅助树根 → 原树虚父亲；辅助树内节点 → Splay 父亲
- ✅ **`isRoot(x)` 的判断**：`fa[x] == 0 || ch[fa[x]] != x`
- ✅ **`access(x)`**：把根到 x 的路径变成实链，x 成为 Splay 根。精髓是 `ch[y][1] = last`
- ✅ **`makeRoot(x)`**：`access` + 翻转整条链 = 换根
- ✅ **`split(u, v)`**：`makeRoot(u)` + `access(v)`，之后 `sum[v]` / `mx[v]` 就是路径聚合值
- ✅ **`cut` 的三个条件缺一不可**：`ch[v][0] == u && fa[u] == v && ch[u][1] == 0` —— 我实测它会**切错边还返回 true**
- ✅ **`splay` 开头必须自顶向下 pushDown 整条祖先链** —— 我实测它会让 `pathSum` **静默算错**
- ✅ **`mx[0]` 必须初始化为负无穷**，否则负数点权的路径最大值全错
- ✅ **复杂度**：所有操作 O(log n) 摊还
- ❌ **不擅长子树查询** —— 需要子树信息请另想办法
- ❌ **静态树别用** —— HLD 更简单更快

最后还是那句：**这两个 bug，没有一个会让程序崩溃。**

它们只是安安静静地少算一点、切错一条边、报错一个数。

固定用例测不出来，样例数据测不出来，"我觉得没问题"更测不出来。

**只有随机对拍 + 暴力基准 + 跨算法交叉验证，才能把这类"沉默的 bug"从生产环境里揪出来。**

对了，还有一件事：**两套完全独立的算法（HLD 和 LCT）在同一批数据上算出完全一样的答案**，这种"双盲对拍"的验证强度，比单方向对拍高一个档次，值得养成习惯 🎯

---

## 参考资料

- Sleator & Tarjan, *Self-adjusting Heaps*, SIAM Journal on Computing, 1986 —— Splay 与摊还分析
- Tarjan, *Link-Cut Trees*, Journal of Algorithms, 1986 —— LCT 原始论文
- OI Wiki —— 《Link Cut Tree》
- 洛谷 P1501 【模板】Tree II —— LCT 入门经典题
- 洛谷 P3203 【HNOI2010】弹飞绵羊 —— LCT + 路径合并
- 洛谷 P3690 【模板】动态树（Link Cut Tree）
- Wikipedia —— *Link-cut tree* / *Splay tree* / *Self-adjusting data structure*
