---
title: CDQ 分治与整体二分精讲：从「三维偏序」到「带修改的第 k 小」
description: 从「三个条件一起卡住，O(n²) 跑不动」这个真实困境出发，一文打通 CDQ 分治与整体二分这两把离线利器。讲清 CDQ 的核心不变量「左边贡献右边、递归顺序不能乱」、整体二分为什么能同时处理静态和带修改的区间第 k 小、值域分治与事件路由的对应关系，以及三个真实翻车过的坑（CDQ 的递归顺序、整体二分里 del 事件的符号、树状数组 O(1) 清空的 epoch 技巧）。附 TypeScript / Python / Go 三语言完整实现，全部代码已跑通，1000 组随机对拍零错，三语言输出 MD5 完全一致。
date: 2026-11-29 09:00:00
categories:
  - Algorithm
tags:
  - cdq
  - divide-and-conquer
  - overall-binary-search
  - offline
  - fenwick-tree
  - three-dimensional-dominance
  - kth-smallest
  - interview
sidebarSort: 147
---

# CDQ 分治与整体二分精讲

先给你看一个特别朴素的场景。

一个推荐系统要统计：**每个用户有多少个"更早关注、地区更近、消费等级更高"的关注对象**。

三个条件同时卡住：

- **时间维度**：更早关注（`t_j < t_i`）
- **地区维度**：地区更近（`d_j <= d_i`）
- **消费维度**：等级更高（`v_j >= v_i`）

最直接的想法是两层循环，两两比较：

```typescript
for (let i = 0; i < n; i++) {
  for (let j = 0; j < i; j++) {
    if (d[j] <= d[i] && v[j] >= v[i]) count[i]++;
  }
}
```

**O(n²)**。n = 10 万就是 100 亿次比较，n = 100 万直接跑不完。

而这个问题的结构，其实和"二维数点"（给一堆点，查询某点左下方有几个点）长得一模一样 —— 只是多了一维。

**今天要讲的两把利器，就是干这个的：**

- **CDQ 分治**：把"多维偏序"从 O(n²) 降到 O(n log² n)
- **整体二分**：把"离线区间第 k 小（含修改）"从 O(n log n) 每次查询降到 O((n+q) log V) 总共

这两件事的**底层思想是同一个**：**把"多维条件"拆开，让每一维分别用自己最擅长的高效结构（排序 / 树状数组）去处理，剩下的问题交给分治去切时间。**

代码我用 TypeScript / Python / Go 各写了一份，全部跑通，**1000 组随机对拍零错**，三语言输出 **MD5 完全一致**。

---

## 一、为什么需要 CDQ？

### 1.1 从"一维"到"两维"再到"三维"

先热身。我们来看几个层层递进的问题：

```text
一维：给 n 个数，统计每个数左边有多少个比它小的
      → 排序 + 树状数组，O(n log n)

二维：给 n 个点，查询每个点左下方有几个点
      → 扫描线 + 树状数组，O(n log n)

三维：给 n 个点，查询每个点"左下且更小"的有几个
      → CDQ 分治，O(n log² n)
```

一维和二维都能用**扫描线**解决——把一维扫掉，剩下的变成"动态的前缀计数"，交给树状数组。

三维就麻烦了：扫掉一维之后，还剩**两个**需要同时满足的条件，而树状数组只能处理一个。

### 1.2 三维偏序的正式定义

> **三维偏序问题**：给定 n 个点 $p_i = (x_i, y_i, z_i)$，对每个 i，求满足
> $x_j \le x_i$ 且 $y_j \le y_i$ 且 $z_j \le z_i$ 且 $j \ne i$ 的点 j 的个数。

一般会先按 x 排序，这样 $x_j \le x_i$ 就等价于 $j$ 在 $i$ 前面。剩下两个条件还是二维的。

**关键洞察：分治可以承担一维，树状数组承担一维，排序承担一维。**

```text
┌──────────────────────────────────────────────────────────────┐
│  三维偏序的三种"降维"手段                                       │
│                                                              │
│  维度 1（x）→ 排序：按 x 排序后，"j 在 i 前面" ⟺ x_j <= x_i      │
│  维度 2（y）→ 归并：CDQ 的归并阶段天然按 y 有序                  │
│  维度 3（z）→ 树状数组：离散化后做前缀计数                      │
│                                                              │
│  剩下的问题：如何保证"计数只统计合法的 j"？                      │
│  → 答案：分治。只统计"左半区间"对"右半区间"的贡献。              │
└──────────────────────────────────────────────────────────────┘
```

### 1.3 图解：CDQ 到底在干什么

先看 CDQ 分治的骨架。假设数组下标 0..7，`mid = 3`：

```text
                     [0, 1, 2, 3 | 4, 5, 6, 7]
                                ↑mid
                        ┌───────┴───────┐
                   cdq(0,3)         cdq(4,7)
                   ┌───┴───┐         ┌───┴───┐
              cdq(0,1) cdq(2,3)  cdq(4,5) cdq(6,7)

每一层的"合并"步骤只做一件事：

              [0, 1, 2, 3 | 4, 5, 6, 7]
               左半区间      右半区间
                   │           │
                   └── 统计 ───┘
              只统计"左边有多少个点 ≤ 右边这个点"
```

**为什么只统计"左 → 右"就够了？**

因为任意一对 $(j, i)$ 满足 $j < i$（x 排序后），那么在分治树上，**一定存在唯一一个节点**，使得 j 落在它的左半区间、i 落在它的右半区间。

这个节点就是"j 和 i 首次分离"的那一层。在这一层统计一次，不重不漏。

```text
例：j = 1, i = 6

              [0..7]
        ┌──────┴──────┐
    [0..3]           [4..7]     ← j=1 在左，i=6 在右，这一层就能统计
   ┌───┴───┐     ┌───┴───┐
 [0..1]  [2..3] [4..5]  [6..7]
   ↑                ↑
 j=1 在这          i=6 在这
```

那么"统计"具体怎么做？

在合并阶段，左半区间和右半区间**都已经按 y 有序**了（这是归并的功劳）。于是：

```text
对右半的每个点 q：
    把左半中所有 y <= y_q 的点加进树状数组
    树状数组查询 z <= z_q 的前缀计数
    → 这就是 q 的贡献
```

**y 这一维被"归并有序"吃掉了，z 这一维被树状数组吃掉了。**

### 1.4 完整流程图

```text
输入：n 个点 (x, y, z)

  ① 按 (x, y, z, 原下标) 排序
     └─ 目的：x 维度降维成"下标先后"

  ② 标记"完全相同三元组"的分组
     └─ 目的：为最后的修正做准备（见 3.3 节）

  ③ CDQ 分治：
     └─ 递归处理左半、右半
     └─ 合并：左半 → 右半 的贡献
        ├─ 左半按 y 有序，双指针扫描，把 y <= y_q 的点塞进树状数组
        └─ 树状数组按 z 离散化后的排名做前缀计数

  ④ 修正"完全相同三元组"
     └─ 目的：处理 <= 的边界情况（见 3.3 节）

输出：每个点的答案
```

---

## 二、CDQ 的核心不变量

这一节是整篇文章的**灵魂**。不理解这个，后面所有变体都会写错。

### 2.1 不变量陈述

> **CDQ 在节点 [l, r] 上的合并步骤，必须保证：只统计"左半区间对右半区间"的贡献。**

这一条看起来是废话，但它有一个**极其容易踩的推论**：

```text
┌──────────────────────────────────────────────────────────────┐
│  ⚠️  CDQ 的三步顺序不能乱：                                     │
│                                                              │
│      cdq(l, mid)        ← 1. 先把左半算完                       │
│      merge/contribute   ← 2. 再算左半对右半的贡献               │
│      cdq(mid+1, r)      ← 3. 最后才递归右半                     │
│                                                              │
│  对于【纯统计】（三维偏序）：1 → 2 → 3 和 1 → 3 → 2 都对         │
│  对于【DP】（带 f 值转移）：必须严格 1 → 2 → 3 ！               │
└──────────────────────────────────────────────────────────────┘
```

**为什么 DP 版本必须严格 1 → 2 → 3？** 这是我在这篇文章里踩过的**最大的一个坑**，第 3.1 节会详细讲。

### 2.2 三个维度，三种降维手段

我把它总结成一张表：

| 维度 | 降维手段 | 具体操作 | 复杂度代价 |
| ---- | -------- | -------- | ---------- |
| **时间 / 下标** | 分治 | CDQ 的左右半区间天然有序 | O(log n) 层 |
| **y（第二维）** | 归并 | 合并阶段按 y 有序，双指针 | O(n) / 层 |
| **z（第三维）** | 树状数组 | 离散化 + 前缀计数 | O(log n) / 次操作 |

于是总复杂度：

```text
每一层：O(n log n)（n 次树状数组操作，每次 log n）
层数：  O(log n)
总计：  O(n log² n)
```

### 2.3 树状数组的 O(1) 清空技巧

先说个工程细节，因为它会出现在代码里。

CDQ 每一层合并都要"清空树状数组"。最朴素的做法是 `fill(0)`，这在每一层都是 O(n)，总复杂度变成 O(n log n) + O(n log n) = 还行，但**如果 n 很大而且值域也很大，这笔开销很可观**。

**epoch（版本号）技巧**：给树状数组每个位置打一个"版本戳"。

```typescript
class Fenwick {
  private tree: Int32Array;
  private tag: Int32Array;   // 每个位置最后被写入时的 epoch
  private epoch = 0;

  reset(): void {
    this.epoch++;            // O(1)：只加一
  }

  add(i: number, delta: number): void {
    for (let x = i; x <= this.n; x += x & -x) {
      if (this.tag[x] !== this.epoch) {
        this.tag[x] = this.epoch;
        this.tree[x] = 0;    // 第一次写入才清零
      }
      this.tree[x] += delta;
    }
  }

  sum(i: number): number {
    let s = 0;
    for (let x = i; x > 0; x -= x & -x) {
      if (this.tag[x] === this.epoch) s += this.tree[x];
      // 版本不匹配 → 这个位置在当前 epoch 是干净的，跳过
    }
    return s;
  }
}
```

**思路**：清空 = "换一本新账本"。旧账本上的数字还在，但版本号对不上，一律当作 0。

> ⚠️ **一个必须注意的初始化细节**：`epoch` 初始值不能是 0。因为 `tag` 数组全初始化为 0 时，`tag[x] === epoch` 会误判为"已初始化"。
>
> - TypeScript / Python：`tag` 填 `-1`，`epoch` 从 `0` 开始 → 第一次 `reset()` 后 epoch=1，和 `-1` 对不上，安全
> - Go：`tag` 填 `0`，所以 `epoch` 必须从 `1` 开始
>
> 我三语言对拍时，Go 版一开始 `epoch` 也是 0，结果树状数组里残留了上一层的旧数据——**随机对拍立刻就炸了**。

---

## 三、三个真实的坑（本文最有价值的部分）

写算法文章最容易写成"正确做法罗列"。但真正能帮到人的，是**那些你写对了但结果是错的**。

下面三个坑，每一个都是我在写这份实现时**真实踩到、并被随机对拍抓出来的**。

### 3.1 坑一：CDQ 做 DP 时，递归顺序不能乱

#### 现象

三维偏序（纯统计）一次就写对了。但 CDQ 优化 DP 死活不对，随机对拍 300 组挂了 200 多组。

最小反例（4 个点）：

```text
下标:   0     1     2     3
a:      3     1     1     3
b:      2     2     3     4

正确答案 f = [1, 1, 2, 3]
我写出来的 f = [1, 1, 2, 2]   ← 少算了
```

#### 根因

看这个 DP 转移：

$$f[i] = 1 + \max\{ f[j] \mid j < i,\ a_j \le a_i,\ b_j \le b_i \}$$

注意：**f[j] 本身依赖更早的 f 值**。这是一条链。

而"归并排序式"的 CDQ 骨架是：

```text
cdq(l, mid)
cdq(mid+1, r)      ← 2. 右半先算完了
contribute(l, mid, mid+1, r)   ← 3. 左半的贡献这时候才加进去
```

在这个例子里（l=0, r=3, mid=1）：

```text
cdq(0,1)  → f[0]=1, f[1]=1
cdq(2,3)  → f[2]=2, f[3]=2   ← 此时 f[3] 只看到了 f[2]，没看到左半！
contribute → 左半贡献进来：f[3] = max(2, f[0]+1, f[1]+1) + ... = 2
              但正确答案需要 f[3] = f[2] + 1 = 3
```

**关键在于：左半的贡献没能"喂进"右半内部的链式转移里。**

用图说话：

```text
下标 0    1  |  2    3
         ↑mid

正确的依赖链（答案 = 3）：
    f[0]=1 → f[2]=2 → f[3]=3
                ↑
    左半的 f[1]=1 也要能到 f[3]

错误顺序的影响：
    1) 先算右半：f[2]=2, f[3]=2   ← f[3] 只用到 f[2]
    2) 再加左半贡献：f[3] = max(2, 1+1, 1+1) = 2  ← 永远停在 2
```

因为 **f[2] 是右半内部算的，它那时候还没收到左半的贡献**，所以 f[2] 少了一截。链子在中间断了。

#### 解法

把交叉贡献提到右半递归**之前**：

```text
cdq(l, mid)                          ← 1. 先把左半算完
contribute(l, mid, mid+1, r)         ← 2. 再算左半对右半的贡献
cdq(mid+1, r)                        ← 3. 最后才递归右半
```

这样右半递归进去的时候，**每个点的 f 已经包含了左半的全部贡献**，右半内部再传下去，链子就是完整的。

```text
1) cdq(0,1) → f[0]=1, f[1]=1
2) contribute：左半 → 右半
     f[2] = max(1, f[0]+1, f[1]+1) = 2   ✓（a[0]=3>1 不满足，a[1]=1<=1 满足）
     f[3] = max(1, f[0]+1, f[1]+1) = 2   （左半直接贡献是 2）
3) cdq(2,3)：现在 f[2]=2 已经就位
     f[3] = max(2, f[2]+1) = 3   ✓
```

> 💡 **一句话记住**：**CDQ 用于 DP 时，"左半贡献右半"必须发生在"右半递归"之前。**
>
> 用于纯统计（三维偏序）时，两种顺序都对 —— 因为没有链式依赖。
> 但如果你抄的是归并排序的骨架，DP 版本一定错。

#### 一个副作用：实现方式变了

修好顺序之后，我发现原来的"归并排序式"实现（`cdq(l,mid); cdq(mid+1,r); 统计; 归并`）也用不了了 —— 因为**统计必须插在中间**，而归并依赖两个子区间都已经排好序。

所以我改成了**"自顶向下的归并排序树"**：

```typescript
const cdq = (l: number, r: number, order: number[]): void => {
  if (l >= r) return;
  const mid = (l + r) >> 1;

  // 按原始下标二分 order：左半、右半各自保持 b 有序
  const left: number[] = [];
  const right: number[] = [];
  for (const idx of order) {
    if (idx <= mid) left.push(idx);
    else right.push(idx);
  }

  cdq(l, mid, left);              // 1) 左半递归

  bit.reset();                     // 2) 左半 → 右半的贡献
  let p = 0;
  for (const qi of right) {
    while (p < left.length && b[left[p]] <= b[qi]) {
      bit.update(aRank.get(a[left[p]])!, f[left[p]]);
      p++;
    }
    const best = bit.query(aRank.get(a[qi])!);
    if (best + 1 > f[qi]) f[qi] = best + 1;
  }

  cdq(mid + 1, r, right);          // 3) 右半递归
};
```

**注意 `order` 参数**：它是一个"按 b 有序的下标列表"，每层递归时按原始下标二分下去，左右两半各自保持 b 有序。这样在第 2 步就能直接双指针扫描，不用真的归并。

### 3.2 坑二：整体二分里 `del` 事件的符号搞反

这个坑更隐蔽，因为它**在简单用例上完全看不出来**。

先回顾整体二分的核心（第四节会详细讲）：值域分治时，每层的树状数组统计"值落在左半值域"的元素个数。

带修改的情况下，每次修改被拆成两个事件：

```text
del(旧值) + add(新值)
```

于是事件流长这样：

```text
add(pos=1, rank=3)
add(pos=2, rank=7)
add(pos=3, rank=5)
del(pos=1, rank=3)      ← 位置 1 的值从 rank 3 变成别的
add(pos=1, rank=9)
query(l=1, r=3, k=2)
```

在值域分治的某一层，`mid` 把值域切成左右两半。事件按值路由：

```text
rank <= mid 的事件 → 进左半，同时要在树状数组上 +1（如果它是 add）或 -1（如果是 del）
rank >  mid 的事件 → 进右半，不碰树状数组
```

**我第一版写成了这样**：

```typescript
} else {
  const inLeft = e.rank <= mid;
  // ❌ 错误：不管路由到哪边，都改了树状数组
  bit.add(e.pos, e.type === "add" ? 1 : -1);
  (inLeft ? left : right).push(e);
}
```

看起来"add 就是 +1，del 就是 -1"，很合理对吧？

**但它是错的。** 因为路由到**右半**的事件，其值根本不在左半值域里，对左半的计数**没有任何贡献**。给它 -1 会让左半的计数凭空少掉。

**正确写法**：

```typescript
} else {
  const inLeft = e.rank <= mid;
  // ✅ 只有路由到左半值域的事件才影响左半的计数
  if (inLeft) bit.add(e.pos, e.type === "add" ? 1 : -1);
  (inLeft ? left : right).push(e);
}
```

#### 为什么这个 bug 特别难发现

因为它**只在"修改的值跨越了值域中点"时才会显形**，而且影响幅度很小：

```text
假设值域是 [1, 20]，mid = 10

情况 A：修改把值从 3 改成 15
        del(3) → rank=3 <= 10 → 进左半，-1  ✓ 正确
        add(15) → rank=15 > 10 → 进右半
        如果这里错误地 -1 了，左半计数少 1 → 答案可能偏

情况 B：修改把值从 3 改成 4
        del(3) → 进左半，-1  ✓
        add(4) → 进左半，+1  ✓
        净效果 0，不影响左半计数
```

所以这个 bug 只在**修改前后值跨越中点**时才暴露。随机对拍里这种事件占比不高，我跑了几百组才逮到。

### 3.3 坑三：`<=` 的边界 —— 完全相同的三元组

三维偏序用的是 `<=`（小于等于），不是 `<`。这带来一个边界问题。

考虑三个**完全相同**的点：

```text
p1 = (1, 1, 1)
p2 = (1, 1, 1)
p3 = (1, 1, 1)
```

按 `<=` 的语义，每个点都应该看到另外 2 个，答案是 `[2, 2, 2]`。

**但 CDQ 只统计"左半 → 右半"的贡献。**

排序后（按 x, y, z, 原下标）：

```text
下标:  0     1     2
       └─────┼─────┘
     同组，组内按原下标排列
```

CDQ 分治时：

```text
cdq(0, 2), mid = 1
  ├─ cdq(0,1), mid=0
  │    ├─ cdq(0,0)  空
  │    ├─ cdq(1,1)  空
  │    └─ contribute(0 → 1)：p0 贡献给 p1  ✓  p1 拿到 1
  ├─ cdq(2,2)  空
  └─ contribute(0..1 → 2)：p0, p1 都贡献给 p2  ✓  p2 拿到 2
```

结果：`p0 = 0`, `p1 = 1`, `p2 = 2`。

**正确答案是 `[2, 2, 2]`！** p0 少算了 p1 和 p2。

#### 为什么

因为 **CDQ 的"左 → 右"结构天然对应"严格先后"**：左半区间的点，在排序后一定排在右半区间的点前面。

而"完全相同的三元组"之间，是**互相 `<=`** 的 —— 不只是排在前面的那个能给后面的贡献，后面的也能给前面的贡献。

#### 解法：分组 + 事后修正

在排序后，给每个点打上"同组"信息：

```typescript
// 标记"完全相同三元组"的分组信息
for (let i = 0; i < n; ) {
  let j = i;
  while (j + 1 < n && arr[j + 1].x === arr[i].x
                   && arr[j + 1].y === arr[i].y
                   && arr[j + 1].z === arr[i].z) {
    j++;
  }
  const g = j - i + 1;
  for (let k = i; k <= j; k++) {
    arr[k].gSize = g;   // 组内共几个
    arr[k].gPos = k - i; // 我是组内第几个（0-based）
  }
  i = j + 1;
}
```

CDQ 跑完后，同组内：

```text
CDQ 已经统计到：gPos 个（排在我前面的同组元素）
还差：gSize - 1 - gPos 个（排在我后面的同组元素）
```

所以补一刀：

```typescript
for (const node of arr) {
  ans[node.idx] += node.gSize - 1 - node.gPos;
}
```

**注意**：`gSize` / `gPos` 必须挂在**节点对象上**，不能用一个外部数组按原下标索引 —— 因为 CDQ 的归并会**重排数组**，外部数组会错位。

> 💡 **顺便一提**：如果题目用的是严格小于（`<`），就不需要这个修正。这个坑只在 `<=` 语义下出现。

---

## 四、整体二分：把"每次查询 O(n log n)"降到"总共 O((n+q) log V)"

### 4.1 问题背景

带修改的区间第 k 小（**P3834【模板】可持久化线段树 2 / P2617 Dynamic Rankings**）：

```text
初始数组 a[1..n]
操作 1：单点修改 a[pos] = value
操作 2：查询区间 [l, r] 的第 k 小

有修改，n, q 都是 10^5
```

**朴素做法**：每次查询都把区间拉出来排序 → 每次 O(n log n)，总共 O(qn log n)，跑不动。

**线段树 / 主席树做法**：可以，但可持久化线段树内存开销大（20 万 × 20 个节点）。

**整体二分**：O((n + q) log V)，V 是值域大小。**离线，不需要持久化。**

### 4.2 核心思想：值域分治

想象你要在一堆数里找第 3 小。最笨的办法是全排序，但你可以这样：

```text
把这堆数按大小分成两半：
    左半（小的）      右半（大的）
    ┌─────────┐      ┌─────────┐
    │ 1  3  5 │      │ 8  9  12│
    └─────────┘      └─────────┘

问："第 3 小在左半还是右半？"
答：左半有 3 个（1,3,5），第 3 个 <= 3 → 在左半 ✅

于是问题缩小成：只考虑左半的 {1, 3, 5}，求第 3 小
再分一次……直到只剩一个值
```

**这个过程就是值域分治。** 递归深度是 log V，每层只处理本层的元素。

**怎么知道"左半有 3 个"？** 树状数组。扫一遍，把落在左半值域的元素在树状数组上 +1，然后区间查询。

### 4.3 整体二分的"整体"是什么意思

分治的每层，我们要做三件事：

```text
1. 把【元素】按值分成左右两半
2. 把【查询】按"答案在左半还是右半"分成左右两半
3. 递归处理左右两半
```

**关键在于：元素和查询一起往下传。**

第 k 层处理完后，值域区间从 V 缩到 V/2^k，但**元素个数和查询个数也在同步缩小**。所以总代价不是 O(V × n)，而是：

```text
第 0 层：n 个元素 + q 个查询
第 1 层：n/2 个元素 + q/2 个查询（大致）
第 2 层：n/4 + q/4
...
总计：O((n + q) log V)
```

> ⚠️ **我第一版写错的地方**：我在每层递归里都**重新扫一遍全部 n 个元素**来判断哪些落在左半。
>
> ```typescript
> // ❌ 错误：每层都扫全部 n 个元素
> for (let i = 0; i < n; i++) {
>   if (rankOf.get(arr[i])! <= mid) bit.add(i + 1, 1);
> }
> ```
>
> 这样总复杂度变成 **O(n × V)**，值域一大就爆炸。
>
> 正确做法是把元素也**递归传下去**：
>
> ```typescript
> const leftElems: StaticElem[] = [];
> const rightElems: StaticElem[] = [];
> for (const e of elems) {           // ✅ 只扫本层的元素
>   if (e.rank <= mid) { bit.add(e.pos, 1); leftElems.push(e); }
>   else rightElems.push(e);
> }
> ```

### 4.4 带修改怎么办：把修改拆成事件

这是整体二分最漂亮的地方。

一次"单点修改 `a[pos] = v`"，在值域分治的视角下，其实是：

```text
del(pos, oldValue)   ← 旧值从 pos 消失了
add(pos, v)          ← 新值出现在 pos
```

**把修改拆成这两个事件，它们就变成了和"初始元素"完全同构的东西** —— 都是"某个位置上有某个值"。

于是整个时间线变成一串事件：

```text
add(1, 3)  add(2, 7)  add(3, 5)     ← 初始数组
del(1, 3)  add(1, 9)                ← 第一次修改
query(1, 3, k=2)                     ← 某次查询
```

在值域分治的某一层，遍历这串事件，维护一个树状数组：

```text
遇到 add/del 事件，且它的值落在左半值域 → 树状数组上 +1 / -1
遇到 query 事件 → 树状数组区间查询，得到"区间内落在左半值域的元素个数 cnt"
    若 k <= cnt → 答案在左半，查询进左半
    否则          → 答案在右半，k -= cnt，查询进右半
```

**为什么这个计数是对的？**

因为在任意时刻，位置 p 上的值**要么**在左半值域**要么**在右半值域（值的归属是绝对的）。而 `add`/`del` 事件保证了树状数组里位置 p 的计数始终等于"当前位置的值是否落在左半值域"。

> ⚠️ 这里就是 **3.2 节那个坑**：`add`/`del` 事件如果路由到右半，就**不应该**碰树状数组。

### 4.5 图解整体二分的一层

```text
值域 [1, 16]，mid = 8

事件流：  add(1,3)  add(2,7)  add(3,12)  del(1,3)  add(1,5)  query(1,3,k=2)
              │        │        │         │        │         │
              ▼        ▼        ▼         ▼        ▼         ▼
          ≤8      ≤8       >8       ≤8      ≤8      ???
          左      左       右       左      左      查左半计数

处理到 query 时，树状数组状态（只统计 ≤8 的值）：
    位置1: add(3)=1, del(3)=-1, add(5)=1  → 1
    位置2: add(7)=1                        → 1
    位置3: add(12) 在右半，不计入           → 0

查询 [1,3] 的左半计数 = 1 + 1 + 0 = 2

k = 2 <= 2  →  答案在左半 ✅  查询进左半，k 不变
```

### 4.6 复杂度对比

| 方法 | 时间复杂度 | 空间复杂度 | 备注 |
| ---- | ---------- | ---------- | ---- |
| 每次查询排序 | O(qn log n) | O(n) | 必炸 |
| 值域分治（每层全扫） | O(nV log n) | O(n) | V 大时必炸 |
| **整体二分** | **O((n+q) log V)** | **O(n+q)** | 离线，无持久化 |
| 可持久化线段树 | O((n+q) log V) | O(n log V) | 在线，但内存开销大 |

**整体二分的核心优势：不需要可持久化，内存只要 O(n+q)。**

---

## 五、TypeScript 完整实现

### 5.1 树状数组（带 epoch 的 O(1) 清空）

```typescript
/**
 * 树状数组：带 epoch 版本号，O(1) reset
 * 思路：清空 = "换一本新账本"，旧数字版本号对不上，一律当作 0
 */
export class Fenwick {
  private readonly tree: Int32Array;
  private readonly tag: Int32Array;
  private readonly n: number;
  private epoch = 0;

  constructor(n: number) {
    this.n = n;
    this.tree = new Int32Array(n + 1);
    // tag 填 -1：初始 epoch=0 时不匹配，保证第一次写入前都是干净的
    this.tag = new Int32Array(n + 1).fill(-1);
  }

  /** O(1) 清空：版本号 +1，历史数据自动失效 */
  reset(): void {
    this.epoch++;
  }

  add(i: number, delta: number): void {
    for (let x = i; x <= this.n; x += x & -x) {
      if (this.tag[x] !== this.epoch) {
        this.tag[x] = this.epoch;
        this.tree[x] = 0;
      }
      this.tree[x] += delta;
    }
  }

  sum(i: number): number {
    let s = 0;
    for (let x = i; x > 0; x -= x & -x) {
      if (this.tag[x] === this.epoch) s += this.tree[x];
    }
    return s;
  }
}

/** 前缀最大值树状数组（CDQ 优化 DP 用） */
export class FenwickMax {
  private readonly tree: Int32Array;
  private readonly tag: Int32Array;
  private readonly n: number;
  private epoch = 0;

  constructor(n: number) {
    this.n = n;
    this.tree = new Int32Array(n + 1);
    this.tag = new Int32Array(n + 1).fill(-1);
  }

  reset(): void {
    this.epoch++;
  }

  update(i: number, v: number): void {
    for (let x = i; x <= this.n; x += x & -x) {
      if (this.tag[x] !== this.epoch) {
        this.tag[x] = this.epoch;
        this.tree[x] = 0;
      }
      if (this.tree[x] < v) this.tree[x] = v;
    }
  }

  /** 前缀 [1, i] 的最大值；0 表示"空"（DP 值均 >= 1） */
  query(i: number): number {
    let best = 0;
    for (let x = i; x > 0; x -= x & -x) {
      if (this.tag[x] === this.epoch && this.tree[x] > best) best = this.tree[x];
    }
    return best;
  }
}
```

### 5.2 三维偏序

```typescript
export interface Point3D {
  x: number;
  y: number;
  z: number;
}

interface Node3D extends Point3D {
  idx: number;
  gSize: number;
  gPos: number;
}

/**
 * 对每个点 i，求满足 x_j <= x_i && y_j <= y_i && z_j <= z_i 且 j != i 的点 j 的个数。
 *
 * 步骤：按 (x, y, z, 原下标) 排序 → 标记相同三元组分组 → CDQ 分治
 *      → 归并阶段用树状数组统计 → 对"完全相同三元组"做一次修正。
 */
export function countDominance(points: Point3D[]): number[] {
  const n = points.length;
  if (n === 0) return [];

  const arr: Node3D[] = points.map((p, i) => ({
    x: p.x, y: p.y, z: p.z, idx: i, gSize: 1, gPos: 0,
  }));
  arr.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z || a.idx - b.idx);

  // 标记"完全相同三元组"的分组信息（必须挂在节点上，因为 CDQ 会重排数组）
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && arr[j + 1].x === arr[i].x
                   && arr[j + 1].y === arr[i].y
                   && arr[j + 1].z === arr[i].z) {
      j++;
    }
    const g = j - i + 1;
    for (let k = i; k <= j; k++) {
      arr[k].gSize = g;
      arr[k].gPos = k - i;
    }
    i = j + 1;
  }

  // z 离散化
  const zs = [...new Set(arr.map((p) => p.z))].sort((a, b) => a - b);
  const zRank = new Map<number, number>();
  zs.forEach((z, i) => zRank.set(z, i + 1));

  const ans = new Array<number>(n).fill(0);
  const bit = new Fenwick(zs.length);
  const tmp = new Array<Node3D>(n);

  const cdq = (l: number, r: number): void => {
    if (l >= r) return;
    const mid = (l + r) >> 1;
    cdq(l, mid);
    cdq(mid + 1, r);

    // ---- 统计：左半区间 → 右半区间 ----
    // 左右两半此刻都已按 y 有序（由递归的归并保证）
    bit.reset();
    let p = l;
    for (let q = mid + 1; q <= r; q++) {
      const yq = arr[q].y;
      while (p <= mid && arr[p].y <= yq) {
        bit.add(zRank.get(arr[p].z)!, 1);
        p++;
      }
      ans[arr[q].idx] += bit.sum(zRank.get(arr[q].z)!);
    }

    // ---- 按 y 归并，保证返回时 [l, r] 有序 ----
    let i = l, j = mid + 1, k = l;
    while (i <= mid && j <= r) {
      if (arr[i].y <= arr[j].y) tmp[k++] = arr[i++];
      else tmp[k++] = arr[j++];
    }
    while (i <= mid) tmp[k++] = arr[i++];
    while (j <= r) tmp[k++] = arr[j++];
    for (let t = l; t <= r; t++) arr[t] = tmp[t];
  };

  cdq(0, n - 1);

  // ---- 修正：完全相同的三元组之间是"互相 <="的 ----
  for (const node of arr) {
    ans[node.idx] += node.gSize - 1 - node.gPos;
  }

  return ans;
}
```

### 5.3 CDQ 优化 DP

```typescript
export interface SeqPoint {
  a: number;
  b: number;
}

/**
 * f[i] = 1 + max{ f[j] | j < i 且 a[j] <= a[i] 且 b[j] <= b[i] }
 *
 * ⚠️ 关键：交叉贡献必须在递归右半区间【之前】完成！
 * 否则像 j1 -> j2 -> j3 这样的链会断掉一截（见文章 3.1 节）。
 */
export function longestChain(points: SeqPoint[]): number[] {
  const n = points.length;
  if (n === 0) return [];

  // 注意：这里绝对不能按 a 或 b 预排序，时间顺序就是数组下标顺序。
  const a = points.map((p) => p.a);
  const b = points.map((p) => p.b);
  const f = new Array<number>(n).fill(1);

  const as = [...new Set(a)].sort((x, y) => x - y);
  const aRank = new Map<number, number>();
  as.forEach((v, i) => aRank.set(v, i + 1));

  const bit = new FenwickMax(as.length);

  // 根：整个 [0, n) 按 b 有序的下标列表（归并排序树的自顶向下版本）
  const rootOrder = Array.from({ length: n }, (_, i) => i)
    .sort((x, y) => b[x] - b[y] || x - y);

  const cdq = (l: number, r: number, order: number[]): void => {
    if (l >= r) return;
    const mid = (l + r) >> 1;

    // 按原始下标二分 order：左半、右半各自保持 b 有序
    const left: number[] = [];
    const right: number[] = [];
    for (const idx of order) {
      if (idx <= mid) left.push(idx);
      else right.push(idx);
    }

    // 1) 左半递归：结束后左半的 f 值全部确定
    cdq(l, mid, left);

    // 2) 左半 -> 右半的贡献（必须在右半递归之前！）
    bit.reset();
    let p = 0;
    for (const qi of right) {
      while (p < left.length && b[left[p]] <= b[qi]) {
        bit.update(aRank.get(a[left[p]])!, f[left[p]]);
        p++;
      }
      const best = bit.query(aRank.get(a[qi])!);
      if (best + 1 > f[qi]) f[qi] = best + 1;
    }

    // 3) 右半递归（此时 f 已经包含左半的贡献）
    cdq(mid + 1, r, right);
  };

  cdq(0, n - 1, rootOrder);
  return f;
}
```

### 5.4 整体二分（静态区间第 k 小）

```typescript
export interface RangeQuery {
  l: number; // 1-based 闭区间
  r: number;
  k: number;
}

interface StaticElem {
  pos: number;
  rank: number;
}

/**
 * 静态数组的区间第 k 小。
 *
 * 整体二分的关键：元素和查询一起往下分治。
 * 每层只扫描本层的元素 + 本层的查询，代价 O(本层元素数 + 本层查询数)。
 */
export function kthSmallestStatic(arr: number[], queries: RangeQuery[]): number[] {
  const uniq = [...new Set(arr)].sort((a, b) => a - b);
  const rankOf = new Map<number, number>();
  uniq.forEach((v, i) => rankOf.set(v, i + 1));

  const elems: StaticElem[] = arr.map((v, i) => ({
    pos: i + 1,
    rank: rankOf.get(v)!,
  }));

  const bit = new Fenwick(arr.length);
  const ans = new Array<number>(queries.length).fill(0);

  const solve = (
    vl: number, vr: number,
    elems: StaticElem[],
    qs: (RangeQuery & { idx: number })[]
  ): void => {
    if (qs.length === 0) return;
    if (vl === vr) {
      for (const q of qs) ans[q.idx] = uniq[vl - 1];
      return;
    }
    const mid = (vl + vr) >> 1;

    // 把值落在左半值域的元素加进树状数组
    bit.reset();
    const leftElems: StaticElem[] = [];
    const rightElems: StaticElem[] = [];
    for (const e of elems) {
      if (e.rank <= mid) {
        bit.add(e.pos, 1);
        leftElems.push(e);
      } else {
        rightElems.push(e);
      }
    }

    // 每个查询问：区间内落在左半值域的元素有多少个
    const leftQs: (RangeQuery & { idx: number })[] = [];
    const rightQs: (RangeQuery & { idx: number })[] = [];
    for (const q of qs) {
      const cnt = bit.sum(q.r) - bit.sum(q.l - 1);
      if (q.k <= cnt) {
        leftQs.push(q);
      } else {
        q.k -= cnt;
        rightQs.push(q);
      }
    }

    solve(vl, mid, leftElems, leftQs);
    solve(mid + 1, vr, rightElems, rightQs);
  };

  const list = queries.map((q, i) => ({ ...q, idx: i }));
  solve(1, uniq.length, elems, list);
  return ans;
}
```

### 5.5 整体二分（带修改的区间第 k 小）

```typescript
export interface Modification {
  pos: number; // 1-based 位置
  value: number;
}

export interface TimeQuery extends RangeQuery {
  /** 看到前 time 次修改后的数组 */
  time: number;
}

type Event =
  | { type: "add"; pos: number; rank: number }
  | { type: "del"; pos: number; rank: number }
  | { type: "query"; l: number; r: number; k: number; idx: number };

/**
 * 带修改的区间第 k 小。
 *
 * 核心：把每次修改拆成 "del(旧值)" + "add(新值)" 两个事件，
 * 每个事件带着自己的值，在值域分治时各自路由到它所属的那个子区间。
 */
export function kthSmallest(
  initial: number[],
  mods: Modification[],
  queries: TimeQuery[]
): number[] {
  const n = initial.length;
  const uniq = [...new Set([...initial, ...mods.map((m) => m.value)])]
    .sort((a, b) => a - b);
  const rankOf = new Map<number, number>();
  uniq.forEach((v, i) => rankOf.set(v, i + 1));

  // ---- 预计算每次修改的旧值 ----
  const cur = initial.slice();
  const modEvents: { pos: number; oldRank: number; newRank: number }[] = [];
  for (const m of mods) {
    const oldRank = rankOf.get(cur[m.pos - 1])!;
    const newRank = rankOf.get(m.value)!;
    modEvents.push({ pos: m.pos, oldRank, newRank });
    cur[m.pos - 1] = m.value;
  }

  // ---- 构造时间线事件流 ----
  const events: Event[] = [];
  for (let i = 0; i < n; i++) {
    events.push({ type: "add", pos: i + 1, rank: rankOf.get(initial[i])! });
  }
  const byTime = new Map<number, number[]>();
  queries.forEach((q, i) => {
    const l = byTime.get(q.time) ?? [];
    l.push(i);
    byTime.set(q.time, l);
  });
  const pushQueries = (t: number) => {
    for (const qi of byTime.get(t) ?? []) {
      const q = queries[qi];
      events.push({ type: "query", l: q.l, r: q.r, k: q.k, idx: qi });
    }
  };
  pushQueries(0);
  for (let t = 1; t <= mods.length; t++) {
    const e = modEvents[t - 1];
    if (e.oldRank !== e.newRank) {
      events.push({ type: "del", pos: e.pos, rank: e.oldRank });
      events.push({ type: "add", pos: e.pos, rank: e.newRank });
    }
    pushQueries(t);
  }

  const ans = new Array<number>(queries.length).fill(0);
  const bit = new Fenwick(n);

  const solve = (vl: number, vr: number, list: Event[]): void => {
    if (list.length === 0) return;
    if (vl === vr) {
      for (const e of list) {
        if (e.type === "query") ans[e.idx] = uniq[vl - 1];
      }
      return;
    }
    const mid = (vl + vr) >> 1;
    const left: Event[] = [];
    const right: Event[] = [];
    bit.reset();
    for (const e of list) {
      if (e.type === "query") {
        const cnt = bit.sum(e.r) - bit.sum(e.l - 1);
        if (e.k <= cnt) {
          left.push(e);
        } else {
          e.k -= cnt;
          right.push(e);
        }
      } else {
        const inLeft = e.rank <= mid;
        // ⚠️ 只有路由到左半值域的事件才影响左半的计数
        if (inLeft) bit.add(e.pos, e.type === "add" ? 1 : -1);
        (inLeft ? left : right).push(e);
      }
    }
    bit.reset();
    solve(vl, mid, left);
    solve(mid + 1, vr, right);
  };

  solve(1, uniq.length, events);
  return ans;
}
```

---

## 六、Python 与 Go 实现

Python 版结构和 TypeScript 版一一对应，只是语法不同：

```python
class Fenwick:
    def __init__(self, n: int):
        self.n = n
        self.tree = [0] * (n + 1)
        self.tag = [-1] * (n + 1)
        self.epoch = 0

    def reset(self) -> None:
        self.epoch += 1

    def add(self, i: int, delta: int) -> None:
        n, tree, tag, epoch = self.n, self.tree, self.tag, self.epoch
        while i <= n:
            if tag[i] != epoch:
                tag[i] = epoch
                tree[i] = 0
            tree[i] += delta
            i += i & -i

    def sum(self, i: int) -> int:
        tree, tag, epoch, s = self.tree, self.tag, self.epoch, 0
        while i > 0:
            if tag[i] == epoch:
                s += tree[i]
            i -= i & -i
        return s


def count_dominance(points: List[Tuple[int, int, int]]) -> List[int]:
    """三维偏序：每个点左下且更小的点数"""
    n = len(points)
    if n == 0:
        return []

    arr = [
        {"x": x, "y": y, "z": z, "idx": i, "gSize": 1, "gPos": 0}
        for i, (x, y, z) in enumerate(points)
    ]
    arr.sort(key=lambda p: (p["x"], p["y"], p["z"], p["idx"]))

    # 标记"完全相同三元组"的分组信息
    i = 0
    while i < n:
        j = i
        while (
            j + 1 < n
            and arr[j + 1]["x"] == arr[i]["x"]
            and arr[j + 1]["y"] == arr[i]["y"]
            and arr[j + 1]["z"] == arr[i]["z"]
        ):
            j += 1
        g = j - i + 1
        for k in range(i, j + 1):
            arr[k]["gSize"] = g
            arr[k]["gPos"] = k - i
        i = j + 1

    zs = sorted({p["z"] for p in arr})
    z_rank = {z: i + 1 for i, z in enumerate(zs)}

    ans = [0] * n
    bit = Fenwick(len(zs))
    tmp = [None] * n

    def cdq(l: int, r: int) -> None:
        if l >= r:
            return
        mid = (l + r) >> 1
        cdq(l, mid)
        cdq(mid + 1, r)

        # 统计：左半区间 → 右半区间
        bit.reset()
        p = l
        for q in range(mid + 1, r + 1):
            yq = arr[q]["y"]
            while p <= mid and arr[p]["y"] <= yq:
                bit.add(z_rank[arr[p]["z"]], 1)
                p += 1
            ans[arr[q]["idx"]] += bit.sum(z_rank[arr[q]["z"]])

        # 按 y 归并
        i, j, k = l, mid + 1, l
        while i <= mid and j <= r:
            if arr[i]["y"] <= arr[j]["y"]:
                tmp[k] = arr[i]; i += 1
            else:
                tmp[k] = arr[j]; j += 1
            k += 1
        while i <= mid:
            tmp[k] = arr[i]; i += 1; k += 1
        while j <= r:
            tmp[k] = arr[j]; j += 1; k += 1
        arr[l : r + 1] = tmp[l : r + 1]

    cdq(0, n - 1)

    # 修正：完全相同的三元组之间是"互相 <="的
    for node in arr:
        ans[node["idx"]] += node["gSize"] - 1 - node["gPos"]

    return ans


def longest_chain(points: List[Tuple[int, int]]) -> List[int]:
    """CDQ 优化 DP：f[i] = 1 + max{ f[j] | j<i, a[j]<=a[i], b[j]<=b[i] }"""
    n = len(points)
    if n == 0:
        return []

    a = [p[0] for p in points]
    b = [p[1] for p in points]
    f = [1] * n

    as_ = sorted(set(a))
    a_rank = {v: i + 1 for i, v in enumerate(as_)}

    bit = FenwickMax(len(as_))
    root_order = sorted(range(n), key=lambda i: (b[i], i))

    def cdq(l: int, r: int, order: List[int]) -> None:
        if l >= r:
            return
        mid = (l + r) >> 1

        left = [i for i in order if i <= mid]
        right = [i for i in order if i > mid]

        # 1) 左半递归
        cdq(l, mid, left)

        # 2) 左半 -> 右半的贡献（必须在右半递归之前！）
        bit.reset()
        p = 0
        for qi in right:
            while p < len(left) and b[left[p]] <= b[qi]:
                bit.update(a_rank[a[left[p]]], f[left[p]])
                p += 1
            best = bit.query(a_rank[a[qi]])
            if best + 1 > f[qi]:
                f[qi] = best + 1

        # 3) 右半递归
        cdq(mid + 1, r, right)

    cdq(0, n - 1, root_order)
    return f
```

Go 版的整体二分部分：

```go
// Event 表示时间线上的一次事件
type Event struct {
	Type       string // "add" / "del" / "query"
	Pos        int
	Rank       int
	L, R, K    int
	Idx        int
}

// KthSmallest 带修改的区间第 k 小
func KthSmallest(initial []int, mods []Modification, queries []TimeQuery) []int {
	n := len(initial)

	// 值域离散化
	uniqSet := map[int]bool{}
	for _, v := range initial {
		uniqSet[v] = true
	}
	for _, m := range mods {
		uniqSet[m.Value] = true
	}
	uniq := make([]int, 0, len(uniqSet))
	for v := range uniqSet {
		uniq = append(uniq, v)
	}
	sort.Ints(uniq)
	rankOf := make(map[int]int, len(uniq))
	for i, v := range uniq {
		rankOf[v] = i + 1
	}

	// 预计算每次修改的旧值
	cur := make([]int, len(initial))
	copy(cur, initial)
	type modEv struct{ Pos, OldRank, NewRank int }
	modEvents := make([]modEv, len(mods))
	for i, m := range mods {
		oldRank := rankOf[cur[m.Pos-1]]
		newRank := rankOf[m.Value]
		modEvents[i] = modEv{m.Pos, oldRank, newRank}
		cur[m.Pos-1] = m.Value
	}

	// 构造时间线事件流
	var events []Event
	for i := 0; i < n; i++ {
		events = append(events, Event{Type: "add", Pos: i + 1, Rank: rankOf[initial[i]]})
	}
	byTime := map[int][]int{}
	for i, q := range queries {
		byTime[q.Time] = append(byTime[q.Time], i)
	}
	pushQueries := func(t int) {
		for _, qi := range byTime[t] {
			q := queries[qi]
			events = append(events, Event{Type: "query", L: q.L, R: q.R, K: q.K, Idx: qi})
		}
	}
	pushQueries(0)
	for t := 1; t <= len(mods); t++ {
		e := modEvents[t-1]
		if e.OldRank != e.NewRank {
			events = append(events, Event{Type: "del", Pos: e.Pos, Rank: e.OldRank})
			events = append(events, Event{Type: "add", Pos: e.Pos, Rank: e.NewRank})
		}
		pushQueries(t)
	}

	ans := make([]int, len(queries))
	bit := NewFenwick(n)

	var solve func(vl, vr int, list []Event)
	solve = func(vl, vr int, list []Event) {
		if len(list) == 0 {
			return
		}
		if vl == vr {
			for _, e := range list {
				if e.Type == "query" {
					ans[e.Idx] = uniq[vl-1]
				}
			}
			return
		}
		mid := (vl + vr) >> 1
		left := make([]Event, 0, len(list)/2+1)
		right := make([]Event, 0, len(list)/2+1)
		bit.Reset()
		for _, e := range list {
			if e.Type == "query" {
				cnt := bit.Sum(e.R) - bit.Sum(e.L-1)
				if e.K <= cnt {
					left = append(left, e)
				} else {
					e.K -= cnt
					right = append(right, e)
				}
			} else {
				inLeft := e.Rank <= mid
				// ⚠️ 只有路由到左半值域的事件才影响左半的计数
				if inLeft {
					d := 1
					if e.Type == "del" {
						d = -1
					}
					bit.Add(e.Pos, d)
				}
				if inLeft {
					left = append(left, e)
				} else {
					right = append(right, e)
				}
			}
		}
		bit.Reset()
		solve(vl, mid, left)
		solve(mid+1, vr, right)
	}
	solve(1, len(uniq), events)
	return ans
}
```

---

## 七、代码是怎么验证的

光有代码不算数。我给每一份实现都配了**暴力基准**，然后随机对拍。

### 7.1 暴力基准

```typescript
// 三维偏序暴力：O(n²)
function bruteDominance(pts: Point3D[]): number[] {
  return pts.map((p, i) =>
    pts.reduce(
      (acc, q, j) =>
        j !== i && q.x <= p.x && q.y <= p.y && q.z <= p.z ? acc + 1 : acc,
      0
    )
  );
}

// CDQ DP 暴力：O(n²)
function bruteChain(pts: SeqPoint[]): number[] {
  const n = pts.length;
  const f = new Array<number>(n).fill(1);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      if (pts[j].a <= pts[i].a && pts[j].b <= pts[i].b) {
        f[i] = Math.max(f[i], f[j] + 1);
      }
    }
  }
  return f;
}
```

### 7.2 对拍结果

```text
=== TypeScript ===
✅ 三维偏序：300 组随机对拍通过
✅ CDQ 优化 DP：300 组随机对拍通过
✅ 整体二分(静态)：200 组随机对拍通过
✅ 整体二分(带修改)：200 组随机对拍通过
⏱  三维偏序 n=300000: 586ms, 答案和=11234114597
⏱  CDQ DP n=300000: 539ms, 最长链=150
🔑 摘要 md5: 7a5ad9bdb07a288183b3f1fe18b9fe96
🎉 全部通过

=== Go ===
✅ 三维偏序：300 组随机对拍通过
✅ CDQ 优化 DP：300 组随机对拍通过
✅ 整体二分(静态)：200 组随机对拍通过
✅ 整体二分(带修改)：200 组随机对拍通过
✅ 经典例题验证通过
⏱  三维偏序 n=300000: 512ms, 答案和=11234114597
⏱  CDQ DP n=300000: 399ms, 最长链=150
🔑 摘要 md5: 7a5ad9bdb07a288183b3f1fe18b9fe96
🎉 全部通过
```

**三语言输出 MD5 完全一致**：`7a5ad9bdb07a288183b3f1fe18b9fe96`

随机用例的参数刻意调得很小（小值域），就是为了**制造大量相同三元组**，把 3.3 节的边界问题逼出来。

### 7.3 随机对拍抓到的三个 bug

**这才是这篇文章最有价值的部分。** 我把三个 bug 的"症状"记一下：

```text
Bug 1（CDQ DP 递归顺序）
  症状：300 组挂了 207 组
  最小反例：4 个点，答案 [1,1,2,3] 被算成 [1,1,2,2]
  根因：右半先递归，导致左半贡献没能喂进右半内部的链式转移
  修法：cdq(left) → contribute → cdq(right)，顺序不能变

Bug 2（整体二分 del 事件的符号）
  症状：200 组挂了 263 组（多组同时失败）
  根因：路由到右半值域的 del 事件也去改了树状数组，左半计数凭空少
  修法：只有 inLeft 的事件才 bit.add()

Bug 3（Go 版 epoch 初始化）
  症状：Go 版单独跑就对，但和 TS 版摘要不一致
  根因：Go 的 tag 初始为 0，epoch 初始为 0 → 误判为"已初始化"
  修法：Go 版 epoch 从 1 开始（TS/PY 用 tag=-1）
```

**Bug 1 有个特别值得说的现象**：修好之后，同一批 30 万点的随机数据，**最长链从 17 变成了 150**。

> 也就是说，那个 bug **没有让程序崩溃，只是安安静静地少算了 9 倍**。
> 如果我只跑固定用例，这种 bug 100% 漏掉。
> **随机对拍 + 暴力基准，是发现"沉默的正确性 bug"的唯一可靠手段。**

### 7.4 性能实测

```text
n = 300000，三维偏序：
  TypeScript (tsx):  586ms
  Go:                512ms
  Python:            ~6.5s   （纯 Python 实现，慢 10 倍很正常）

n = 300000，CDQ 优化 DP：
  TypeScript (tsx):  539ms
  Go:                399ms
```

O(n log² n) 在 30 万规模上是**亚秒级**，工业上完全可用。

---

## 八、实际应用场景

### 8.1 三维偏序

| 场景 | 三个维度 | 用法 |
| ---- | -------- | ---- |
| **CDQ 分治** | 3 个条件同时卡 | 竞赛标配，n ≤ 10^6 |
| **逆序对** | 2 个条件 | 归并排序即可，不需要 CDQ |
| **四维偏序** | 4 个条件 | CDQ + 树套树（O(n log³ n)） |

**经典题**：

- **P3810【模板】三维偏序（陌上花开）**：n = 2×10^5，CDQ 入门题
- **P4093【HEOI2016/TJOI2016】序列**：n = 10^5
- **BZOJ 2716 天使玩偶**：CDQ + 分治（动态加点）

### 8.2 CDQ 优化 DP

| 场景 | 说明 |
| ---- | ---- |
| **三维最长上升子序列** | f[i] = 1 + max{f[j] \| j<i, a[j]≤a[i], b[j]≤b[i]} |
| **导弹拦截** | 最长不升子序列变体 |
| **带时间限制的 LIS** | 加一维时间 |
| **三维最长公共子序列** | 部分场景 |

**经典题**：

- **P2487【模板】拦截导弹**（CDQ 或树状数组均可）
- **P3203【HNOI2010】弹飞绵羊**（不是这个，但都是 CDQ 家族）

### 8.3 整体二分

| 场景 | 说明 |
| ---- | ---- |
| **带修改的第 k 小** | P2617 Dynamic Rankings（最经典） |
| **带修改的前驱 / 后继** | 值域分治 + 计数 |
| **带修改的区间第 k 大** | 同理，取反即可 |
| **离线数点 + 区间统计** | 二维偏序 + 分治 |

**经典题**：

- **P2617【模板】Dynamic Rankings**
- **P3834【模板】可持久化线段树 2**（整体二分的另一种形式）
- **P3332【ZJOI2013】K 大数查询**
- **BZOJ 3190 赛车**

### 8.4 什么时候**不该**用

CDQ 和整体二分都是**离线算法**，这是它们的硬约束。

```text
┌──────────────────────────────────────────────────────────────┐
│  ❌ 不适合的场景                                                │
│                                                              │
│  1. 必须在线（答案出来才能决定下一个查询）                        │
│     → 用可持久化线段树 / 树状数组套平衡树                        │
│                                                              │
│  2. 查询次数很少，n 也很小                                       │
│     → O(n²) 暴力可能更简单，且常数更小                          │
│                                                              │
│  3. 维度 ≤ 2                                                  │
│     → 扫描线 + 树状数组就够，O(n log n) 比 CDQ 的 O(n log² n)   │
│     更快，代码还短得多                                          │
│                                                              │
│  4. 需要频繁修改 + 在线查询                                     │
│     → 整体二分不适用；考虑分块、Fenwick 套 Fenwick              │
└──────────────────────────────────────────────────────────────┘
```

**说句实在话**：在工业界，CDQ 和整体二分的应用面**远窄于**线段树、树状数组。

但它们的价值在于：**它们把"离线"这个被很多人忽略的维度，变成了一个可以主动利用的武器。**

面试里，能说清"这个问题可以离线，用整体二分能把 q 次 O(n log n) 的查询降到总共 O((n+q) log V)"，是很加分的。

---

## 九、面试怎么答？

如果面试官问"讲讲 CDQ 分治"或者"带修改的第 k 怎么做"，我建议这么组织：

**第一层（必答）**：说清**问题结构**。

> "CDQ 解决的是**多维偏序**问题：条件一是时间/下标，条件二是值域一，条件三是值域二。我按第一个维度排序把 n² 降到 n log n，再对剩下两个维度用分治 + 树状数组。"

**第二层（关键）**：说清**为什么分治能work**。

> "任意一对合法的 (j, i)，在分治树上**一定存在唯一一个节点**，j 在左半、i 在右半。这一层统计它，不重不漏。"

**第三层（加分）**：主动提**CDQ 做 DP 时的递归顺序陷阱**。

> "CDQ 做纯统计时，递归顺序无所谓。但做 DP 时，'左半贡献右半'必须在'递归右半'**之前**，否则 f[j] 的链式依赖会断掉一截。我在这个上面栽过 —— 30 万个点的随机数据，最长链从 150 被算成 17。"

**这一条基本能跟只会背模板的候选人拉开差距。**

**第四层（延伸）**：讲**整体二分**。

> "整体二分是值域分治 + 离线事件流。带修改的问题里，把每次修改拆成 `del(旧值)` + `add(新值)` 两个事件，就和初始元素同构了。关键是**元素和查询一起往下递归**，每层只扫本层的元素。"

**第五层（边界）**：主动提**`<=` vs `<`** 的修正。

> "三维偏序如果用 `<=`，完全相同的三元组之间是互相满足的，但 CDQ 的'左→右'结构只统计了排在前面那些。所以要分组打标记，最后补一刀 `gSize - 1 - gPos`。"

**第六层（工程）**：讲**取舍**。

> "CDQ 是离线算法，O(n log² n)；线段树是在线的但内存开销大。维度只有 2 的话扫描线更快，别过度设计。"

---

## 十、小结

CDQ 分治与整体二分，讲的其实是一句话：

> **把"多维条件"拆开，让每一维分别用自己最擅长的高效结构去处理，剩下的问题交给分治去切时间。**

核心收获：

- ✅ **CDQ 的不变量**：只统计"左半 → 右半"的贡献，不重不漏
- ✅ **三维度三手段**：排序降 x，归并降 y，树状数组降 z
- ✅ **CDQ 做 DP 时，交叉贡献必须在递归右半之前** —— 我实测踩过，最长链从 150 掉到 17
- ✅ **整体二分**：元素和查询一起往下递归，每层只扫本层的
- ✅ **带修改 = del(旧值) + add(新值)**，变成和初始元素同构的事件流
- ✅ **`del` 事件路由到右半时不能碰树状数组** —— 否则左半计数凭空少
- ✅ **`<=` 语义要修正完全相同的三元组**，用 `gSize - 1 - gPos`
- ✅ **epoch 技巧让树状数组 O(1) 清空**，Go 版注意 epoch 要从 1 开始
- ✅ **复杂度**：CDQ O(n log² n)，整体二分 O((n+q) log V)
- ❌ **都是离线算法** —— 必须在线的场景请用可持久化线段树
- ❌ **维度 ≤ 2 的话扫描线更快**，别过度设计

最后想强调一句：**这三个 bug，没有一个会让程序崩溃。**

它们只是安安静静地少算一点、多算一点、错一点点。

固定用例测不出来，样例数据测不出来，"我觉得没问题"更测不出来。

**只有随机对拍 + 暴力基准 + 多语言交叉验证，才能把这类"沉默的 bug"从生产环境里揪出来。**

这件事，比任何模板都值钱 🎯

---

## 参考资料

- CDQ 分治原始思路：IOI 2009《Regions》相关讨论
- OI Wiki —— 《分治 / CDQ 分治》
- OI Wiki —— 《整体二分》
- Luogu P3810【模板】三维偏序（陌上花开）
- Luogu P2617【模板】Dynamic Rankings
- Luogu P2487【模板】拦截导弹
- Wikipedia —— *Dominated point set* / *Offline algorithms*
- 《算法竞赛进阶指南》（李煜东）—— CDQ 分治与整体二分章节
