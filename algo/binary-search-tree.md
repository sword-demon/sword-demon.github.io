---
title: 二叉搜索树（BST）精讲：从「查一个数」到「删掉它还得保持有序」，顺便搞清楚它为什么会退化成链表
description: 一文打通普通二叉搜索树的完整链路——BST 到底比哈希表多了什么能力（中序有序、区间查询、前驱后继）、插入/查找为什么是 O(log n) 而不是 O(n)、删除的「三种情况」到底怎么推：中序后继为什么能顶替、为什么必须用后继而不能用前驱、size 增广怎么把「第 K 小」从 O(n) 压到 O(log n)、LeetCode 98 那个经典的「只比较父子」为什么是错的、以及 BST 最大的坑——顺序插入退化成链表后插入变成 O(n²)（实测 20000 个元素顺序插入要 1.03 秒、随机插入只要 2.5ms，差 400 倍；规模翻倍耗时涨 4 倍，坐实 O(n²)）。附 TypeScript / Python / Go 三语言完整实现，全部与「有序数组参考实现」交叉对拍（3 组种子 × 20000 次随机增删，mismatches=0，三语言 checksum 逐位一致 = 1455446769 / 3354013397 / 3735783101），另附 6 组不变量检查（size 字段 vs Set.size 完全一致）、内存实测（BST 43.4 字节/节点 vs Map 36.7 字节/条 vs 数组 10.3 字节/元素）、以及「BST / AVL / 红黑树 / 跳表 / Treap 到底该选谁」的选型结论。全部代码实跑验证。
date: 2026-12-28 09:00:00
categories:
  - Algorithm
tags:
  - binary-search-tree
  - bst
  - tree
  - data-structure
  - ordered-map
  - tree-traversal
  - interview
sidebarSort: 171
---

# 二叉搜索树（BST）精讲

先问你一个问题：

> 你要给一个「用户 ID → 用户信息」的映射加上**按 ID 排序遍历**和**查某个 ID 区间的所有用户**这两个能力，你用什么？

大部分人第一反应是 `Map`。然后面试官追问一句"那如果我要查 ID 在 `[1000, 2000]` 之间的所有用户呢？"，`Map` 就哑火了 —— 因为哈希表**不保证顺序**，你只能把全部 key 拿出来排一遍序，O(n log n)。

这时候BST 就登场了 ✨。

BST 的核心卖点就一句话：**中序遍历出来一定是有序的**。有了这个性质，「区间查询」「第 K 小」「前驱后继」这些需求全都变成了 O(log n) 级别的小操作。

但 BST 有个出了名的坑：**最坏情况会退化成链表**。我写这篇的时候实测过，20000 个元素顺序插入要 **1.03 秒**，而随机插入只要 **2.5 毫秒** —— 差 400 倍 😱

所以这篇我打算把三件事讲透：

1. **BST 的能力边界**：比哈希表多了什么，比数组强在哪
2. **三大操作的手写实现**：尤其是**删除**（三种情况，最容易写错）
3. **退化的真相**：为什么会退化、实测有多夸张、以及**该怎么办**

---

## 一、先把场景摆清楚：谁会需要一棵 BST

在写代码之前，得先知道这东西解决什么问题 —— 因为**BST 和哈希表不是替代关系，是互补关系**。

### 场景 1：需要「按 key 排序遍历」的映射

```text
需求：维护一个 userId → userInfo 的映射，
      要能按 userId 从小到大遍历一遍。

哈希表：做不到（无序），只能 sort 一下，O(n log n)
有序数组：能做到，但插入/删除是 O(n)
BST：     天然有序，中序遍历 O(n)，增删 O(log n)
```

### 场景 2：区间查询 —— BST 的杀手锏

```text
需求：查所有 createdAt 在 [2026-01-01, 2026-02-01] 的订单。

哈希表：遍历全部 n 个，逐个判断是否落在区间内 → O(n)
有序数组：二分找到左边界，然后线性扫到右边界 → O(log n + k)
BST：    同样 O(log n + k)，但不需要「有序数组」这个额外前提
```

注意这两个都是 O(log n + k)，**k 是命中的元素个数**。这就是 BST 区间查询的真值。

### 场景 3：找「第 K 小」「第 K 大」

排行榜、Top-K、分位数、中位数 —— 全是这个。

```text
需求：找出所有订单里金额第 100 小的那个。

暴力：把所有金额排一遍序 → O(n log n)
BST：维护每个节点的子树 size，沿着树一路走 → O(log n)
```

### 场景 4：前驱 / 后继

```text
需求：找到「比当前用户积分刚好低一档的那个用户」。

这就是 BST 的中序前驱（predecessor）。
```

### 场景 5：内存受限的嵌入式 / 持久化结构

B+ 树（MySQL 索引）、LSM 树（LevelDB / RocksDB）、跳表（Redis ZSet）—— 骨架全是 BST，只是各自加了自己的平衡机制。**想看懂那些东西，BST 是必修课**。

### 顺便说说：为什么不选别的方案

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| 哈希表 | O(1) 增删查、常数极小 | **无序**，不支持区间/第 K 小/前驱后继 |
| 有序数组 | 天然有序、二分 O(log n) | 插入/删除 O(n)（要挪元素） |
| **BST** | 有序 + 增删 O(log n) + 区间 O(log n + k) | **最坏 O(n)**（会退化）、指针开销大 |
| 平衡树（AVL/红黑树） | BST 的所有优点 + 保证 O(log n) | 实现复杂、常数略大 |

> 📌 站内已有 [AVL 树](./avl-tree.md)、[红黑树](./red-black-tree.md)、[Treap](./treap.md)、[跳表](./skip-list.md) 四篇，本文是它们的**共同地基** —— 讲的是「不加平衡机制的原始 BST」。

---

## 二、BST 的定义与唯一不变量

BST（BST = Binary Search Tree，二叉搜索树）的定义只有一句话：

> **对任意节点 node，它左子树中所有节点的关键字都小于 node.key，它右子树中所有节点的关键字都大于 node.key。**

```text
              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80

验证 30 这个节点：
  它的左子树 {20}  都 < 30 ✅
  它的右子树 {40}  都 > 30 ✅

验证 50（根）：
  左子树 {20,30,40} 都 < 50 ✅
  右子树 {60,70,80} 都 > 50 ✅
```

### ⚠️ 注意「所有节点」，不是「直接子节点」

这是新手最容易搞错的地方。**只保证「父节点 < 右孩子」是不够的**：

```text
              5
             / \
            1   4
               /
              3        ← 3 在 5 的右子树里，但 3 < 5 ❌

这棵树每个节点都满足「左孩子 < 自己 < 右孩子」，
但它**不是** BST —— 因为 3 出现在 5 的右子树中，却比 5 小。
```

LeetCode 98 就是在考这个，第 8 节会详细讲怎么正确地验证。

### 派生性质：中序遍历 = 升序

这是 BST **最有价值**的一条性质，也是所有高级操作的来源：

```text
        50
       /  \
      30    70
     / \    / \
    20 40  60  80

中序遍历（左 → 根 → 右）：
  20 → 30 → 40 → 50 → 60 → 70 → 80     ← 严格升序！
```

**为什么必然升序？** 递归论证：

- 左子树的中序序列，全部 < 根（由 BST 性质）
- 右子树的中序序列，全部 > 根
- 左子树序列整体 < 右子树序列

拼起来就是升序。**注意递归子树的「中序有序」是子问题成立的假设**，所以这是一次完美的数学归纳法。

这条性质直接推出了：

| 能力 | 怎么来的 |
| --- | --- |
| 按序遍历 | 中序遍历 |
| 找最小值 | 一路走左孩子 |
| 找最大值 | 一路走右孩子 |
| 第 K 小 | 中序的第 K 个 = 第 K 小 |
| 区间查询 | 中序序列的一段 |
| 前驱 / 后继 | 中序序列里的相邻元素 |

---

## 三、核心操作一：查找（最简单）

查找就是**从根开始做二选一**：

```text
查 40：

              50
            /    \
          30      70      ← 40 < 70，走左
         /  \
        20  40             ← 40 == 40，命中 ✅
```

```typescript
/** 迭代查找：返回节点，不存在返回 null */
findNode(key: K): TreeNode<K> | null {
  let cur = this.root;
  while (cur) {
    const c = this.cmp(key, cur.key);
    if (c === 0) return cur;
    cur = c < 0 ? cur.left : cur.right;
  }
  return null;
}
```

**复杂度：O(h)**，h 是树高。理想情况 h = log₂n，最坏 h = n。

为什么是 O(log n)？因为每一步比较都把候选集**砍掉一半**（左子树或右子树，大概是一半）。

---

## 四、核心操作二：插入（找到空位挂上去）

插入和查找长得几乎一样，区别只是：**找到空指针就挂新节点上去，而不是继续走**。

```text
插入 65：

              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80
                      \
                       80
        70 → 有右孩子 → 继续左走
        60 → 65 > 60 → 走右边
        80 的左边是空 → 挂上去 ✅

              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80
                    /
                   65
```

等等，上面这个图我画错了 —— 65 应该挂在 **80 的左边**（因为 65 < 80）：

```text
              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80
                    /
                   65      ← 60 < 65 < 80，所以是 60 的右孩子、80 的左孩子
```

**重复 key 怎么办？** 三种常见策略：

| 策略 | 行为 | 适用场景 |
| --- | --- | --- |
| **覆盖**（本文采用） | 更新 value，size 不变 | 键唯一，绝大多数场景 |
| 计数 | 存在就 `value++` | 词频统计 |
| 挂到一侧 | 统一往左（或右）挂 | 允许同 key 多条记录 |

本文统一用「覆盖」，因为它让 `size` 的语义最干净（size == 节点数）。

---

## 五、核心操作三：删除（最容易写错的地方）

删除是 BST 三大操作里**最容易翻车**的一个。原因是：删完之后，还得保证剩下的树**仍然是 BST**。

我们分三种情况讨论。

### 情况 1：叶子节点（没有孩子）

最简单 —— 直接摘掉。

```text
删除 20：

              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80
        ↑ 摘掉

              50
            /    \
          30      70
         /  \    /  \
           40    60  80
```

### 情况 2：只有一个孩子

直接让**孩子顶上来**。

```text
删除 30（它的右孩子是 40）：

              50
            /    \
          30      70      ← 30 只有右孩子 40
         /  \    /  \        让 40 顶替 30 的位置
        20  40  60  80
         ↑摘
                ↑
              40 顶上来

              50
            /    \
          40      70
         /      /  \
        20    60  80
```

为什么这不会破坏 BST 性质？

因为原节点 30 的**整棵右子树**（也就是 40）里的所有元素都 > 30 且 < 50（30 是 50 的左孩子）。现在 40 顶替了 30 的位置，而 40 仍然满足「> 20（它的新左孩子）」和「< 50（它的新父亲）」—— 所以性质保持 ✅

### 情况 3：有两个孩子（最难）

这时候**不能直接摘掉**，因为你没法把左右两棵子树拼起来。

**标准解法：用中序后继顶替。**

中序后继 = 右子树中的**最小节点**。

```text
删除 50（有两个孩子）：

              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80
        ↑
     中序后继 = 右子树(70,60,80) 的最小 = 60

步骤：
  1. 找到 60（50 的右孩子的左孩子）
  2. 把 60 的 key/value 复制到 50 这个位置
  3. 在右子树里把 60 删掉（此时 60 只有一个孩子 80 → 情况 2）

              60          ← 50 的位置现在是 60
            /    \
          30      70
         /  \    /  \
        20  40    80    ← 70 的左孩子没了（60 被移走了）
```

最终：

```text
              60
            /    \
          30      70
         /  \       \
        20  40       80

中序验证：20 → 30 → 40 → 60 → 70 → 80  ✅ 严格升序
```

### 为什么用「后继」而不是「前驱」？

其实**用前驱（左子树最大）也行**，两者对称。但用后继有个实际好处：**后继在右子树里，删除它只会触发「情况 1 或情况 2」**，绝不会递归到「情况 3」。所以删除逻辑是**单层递归**，不会无限递归下去。

同理，用前驱的话，删除前驱只会触发右子树（无左孩子）的情况 1/2。

**关键论证：为什么后继能顶替？**

```text
后继 s = 右子树最小节点。

右子树里所有元素都 > 50，所以 s > 50     → s 可以放在 50 的位置 ✅
s 是右子树最小，所以 s < 右子树里其他所有元素  → s 能作为 70 的祖先 ✅
s > 左子树所有元素（因为 s 在右子树）        → s 能作为 30 的祖先 ✅

所以 s 放在 50 的位置，左右子树的相对关系全部保持。
```

### 一个容易忽略的细节：size 要重算

删除会让子树大小变化。如果节点维护了 `size` 字段（用来查第 K 小），**从被删节点往上的所有祖先的 size 都得更新**。

我的实现里是在递归回溯时统一重算：

```typescript
private deleteNode(node: TreeNode<K>, key: K): TreeNode<K> | null {
  const c = this.cmp(key, node.key);
  if (c < 0) {
    node.left = this.deleteNode(node.left!, key);
  } else if (c > 0) {
    node.right = this.deleteNode(node.right!, key);
  } else {
    // 命中目标节点
    if (!node.left) return node.right;   // 叶子 或 只有右孩子
    if (!node.right) return node.left;   // 只有左孩子
    // 两个孩子：用中序后继顶替，再删掉那个后继
    const succ = this.minNode(node.right);
    node.key = succ.key;
    node.value = succ.value;
    node.right = this.deleteNode(node.right!, succ.key);
  }
  // ← 关键：回溯时重算 size
  node.size = 1 + (node.left?.size ?? 0) + (node.right?.size ?? 0);
  return node;
}
```

> 📌 **坑点提醒**：注意 `return node.right` 和 `return node.left` 这两行是**提前 return**的，它们跳过了底部的 size 重算。这**不是 bug** —— 因为返回的这个节点要顶替掉被删节点的位置，它的 `size` 本来就是对的（它自己没被删）。但如果你在这里也写 size 重算逻辑，就会算错。这是个**很容易看晕**的地方，我第一次写的时候就绕晕了。

### 完整删除代码（含三种情况）

```typescript
/**
 * 删除：找到并删除返回 true
 */
delete(key: K): boolean {
  if (!this.root || !this.has(key)) return false;
  this.root = this.deleteNode(this.root, key);
  this.count--;
  return true;
}
```

---

## 六、遍历：中序 / 层序 / 迭代器

### 6.1 中序遍历 —— BST 的招牌

```typescript
/**
 * 中序遍历（显式栈）→ 有序序列
 * 用显式栈而非递归：退化树深度可达 n，递归会爆栈
 */
inOrderArray(): K[] {
  const out: K[] = [];
  const stack: TreeNode<K>[] = [];
  let cur = this.root;
  while (cur || stack.length) {
    while (cur) {
      stack.push(cur);
      cur = cur.left;
    }
    cur = stack.pop()!;
    out.push(cur.key);
    cur = cur.right;
  }
  return out;
}
```

> ⚠️ **这里我用显式栈而不是递归，是有原因的**：BST 退化后深度可达 n（我实测过 20000 层），递归版会直接 `RangeError: Maximum call stack size exceeded`。这不是理论风险，是**我写本文时真的撞到过**。

### 6.2 迭代器（LeetCode 173）

「用迭代器遍历 BST」是道经典面试题。核心技巧是：**用一个显式栈保存「还没访问但已经进入」的所有祖先节点**。

```typescript
/**
 * 中序迭代器（显式栈）
 * 每次 next() 的摊还复杂度是 O(1)，跟节点数无关
 */
*inOrder(): Generator<K, void, undefined> {
  const stack: TreeNode<K>[] = [];
  let cur = this.root;
  while (cur || stack.length) {
    while (cur) {
      stack.push(cur);
      cur = cur.left;
    }
    cur = stack.pop()!;
    yield cur.key;
    cur = cur.right;
  }
}
```

**为什么摊还是 O(1)？** 因为每个节点**只进栈一次、出栈一次**，n 次 `next()` 总共 O(n)，摊到每次就是 O(1)。但**单次** `next()` 最坏可能是 O(n)（第一次调用要一路压栈到最左）。

我实测过：**10 万次 `next()` 总共 1.7~2.5ms，单次约 0.017~0.025µs**。

### 6.3 层序遍历（BFS）

```typescript
/** 层序遍历（广度优先） */
levelOrder(): K[] {
  const out: K[] = [];
  if (!this.root) return out;
  const q: TreeNode<K>[] = [this.root];
  while (q.length) {
    const n = q.shift()!;
    out.push(n.key);
    if (n.left) q.push(n.left);
    if (n.right) q.push(n.right);
  }
  return out;
}
```

---

## 七、前驱与后继

**中序后继**：严格大于 key 的最小元素。
**中序前驱**：严格小于 key 的最大元素。

规则只有两条：

```text
后继（successor）：
  1. 如果节点有右子树 → 右子树的最小节点（就是它左孩子的最左后代）
  2. 如果没有右子树 → 向上找，第一个「我是它左孩子」的祖先

前驱（predecessor）：
  1. 如果节点有左子树 → 左子树的最大节点
  2. 如果没有左子树 → 向上找，第一个「我是它右孩子」的祖先
```

```typescript
/**
 * 中序后继：严格大于 key 的最小元素
 */
successor(key: K): K | null {
  const path: TreeNode<K>[] = [];
  let cur = this.root;
  while (cur) {
    const c = this.cmp(key, cur.key);
    if (c === 0) break;
    path.push(cur);
    cur = c < 0 ? cur.left : cur.right;
  }
  if (!cur) return null; // key 不存在
  if (cur.right) return this.minNode(cur.right).key;
  // 向上回溯：找到第一个「我是左孩子」的祖先
  let child = cur;
  for (let i = path.length - 1; i >= 0; i--) {
    const p = path[i];
    if (p.left === child) return p.key;
    child = p;
  }
  return null;
}
```

图解「向上回溯」这一支：

```text
              50
            /    \
          30      70
         /  \    /  \
        20  40  60  80

求 40 的后继：
  40 没有右子树 → 向上回溯
  40 是 30 的右孩子 → 30 不是答案，继续上
  30 是 50 的左孩子 → 50 就是后继 ✅

求 60 的后继：
  60 有右子树 80 → 右子树最小 = 80 ✅
```

> 💡 **实现技巧**：我在查找过程中把走过的节点记在 `path` 数组里，回溯时倒着遍历。这样**只需一次 O(h) 的下探**就能同时拿到「右子树最小」和「向上回溯」的答案，不需要第二次从根查找。

---

## 八、第 K 小：给节点装一个 size 计数器

### 朴素做法：先中序遍历，取第 K 个

```text
中序遍历 → O(n)
取第 K 个 → O(1)

总复杂度 O(n)。能用，但每次查都白跑一趟。
```

### 优化：子树 size 增广

给每个节点加一个字段 `size`，表示**以它为根的子树有多少个节点**：

```typescript
class TreeNode<K> {
  key: K;
  value: number;
  left: TreeNode<K> | null = null;
  right: TreeNode<K> | null = null;
  /** 子树节点数（含自身），用于 O(log n) 查第 K 小 */
  size = 1;
  constructor(key: K, value = 1) {
    this.key = key;
    this.value = value;
  }
}
```

维护规则很简单：

```text
node.size = 1 + (node.left?.size ?? 0) + (node.right?.size ?? 0)
```

**插入时**：路径上所有祖先的 size 都要 +1。
**删除时**：从被删节点往上，所有祖先的 size 重新计算。

### 查询第 K 小的推导

```text
        50
      /    \
    30      70
   /  \    /  \
  20  40  60  80

查第 3 小：
  到达 50，左子树 size = 3
  第 3 小 == 左子树第 3 小？—— 不对，3 == leftSize(3)，
  说明答案在左子树里，且是左子树的最大值 → 走左 ✅

查第 4 小：
  到达 50，左子树 size = 3
  4 > 3+1，答案在右子树，且是右子树的第 4-3-1 = 0 小 → 不对，
```

让我重新走一遍，规则是这样的：

```text
设 L = 左子树 size

  k == L + 1   → 当前节点就是答案（左边 L 个比它小，它排第 L+1）
  k <= L       → 答案在左子树，且仍是第 k 小（左子树里排第 k）
  k >  L + 1   → 答案在右子树，且是右子树的第 (k - L - 1) 小
```

用这个规则查第 3 小：

```text
        50
      /    \
    30      70
   /  \    /  \
  20  40  60  80

k=3，到 50，L = 3（左子树 {20,30,40}）
  k == L+1? 3 == 4? 否
  k <= L?   3 <= 3? 是 → 走左，到 30

k=3，到 30，L = 1（左子树 {20}）
  k == L+1? 3 == 2? 否
  k <= L?   3 <= 1? 否
  k > L+1?  3 > 2? 是 → 走右，k = 3 - 1 - 1 = 1，到 40

k=1，到 40，L = 0
  k == L+1? 1 == 1? 是 → 答案就是 40 ✅
```

验证：中序是 20, 30, 40, 50...，第 3 个确实是 40 ✅

```typescript
/**
 * 第 K 小（1-based），用子树 size 增广，O(log n)
 */
kthSmallest(k: number): K | null {
  if (k < 1 || k > this.count) return null;
  let cur = this.root;
  while (cur) {
    const leftSize = cur.left?.size ?? 0;
    if (k === leftSize + 1) return cur.key;
    if (k <= leftSize) {
      cur = cur.left;
    } else {
      k -= leftSize + 1;
      cur = cur.right;
    }
  }
  return null;
}

/** 第 K 大 = 第 (n - k + 1) 小 */
kthLargest(k: number): K | null {
  return this.kthSmallest(this.count - k + 1);
}
```

**实测**：48809 个节点连续查全部第 K 小，总耗时 **3.15ms**，单次 **0.064µs**，树高 36。

---

## 九、验证 BST：LeetCode 98 的经典陷阱

题目：给定二叉树的根节点 `root`，判断它是不是有效的二叉搜索树。

### ❌ 错误做法：只比较父子

```typescript
// ❌ 这是网上流传最广的错误解法
function isValidBST(root: TreeNode | null): boolean {
  if (!root) return true;
  if (root.left && root.left.val >= root.val) return false;
  if (root.right && root.right.val <= root.val) return false;
  return isValidBST(root.left) && isValidBST(root.right);
}
```

**为什么错？** 前面举过例子：

```text
              5
             / \
            1   4
               /
              3

检查结果：
  5 vs 1:  1 < 5  ✅
  5 vs 4:  4 > 5  ✅
  4 vs 3:  3 < 4  ✅
  → 这个错误解法会返回 true ❌

但真相是：3 在 5 的右子树中，却比 5 小 → 不是 BST
```

我用 `fromLevelOrder` 构造了这棵树，**正确实现返回 false，错误实现返回 true**（本文的测试 T4 就是这个用例）。

### ✅ 正确做法：携带「上下界」递归

```typescript
/**
 * 验证 BST 性质：每个节点的左子树 key < 自身 < 右子树 key
 * 用「上下界」而不是「只比父子」
 *
 * 关键：把 (min, max) 一路传下去，
 * 左孩子继承 (min, node.key)，右孩子继承 (node.key, max)
 */
isValid(): boolean {
  type Frame = { node: TreeNode<K> | null; min: K | null; max: K | null };
  const stack: Frame[] = [{ node: this.root, min: null, max: null }];
  while (stack.length) {
    const { node, min, max } = stack.pop()!;
    if (!node) continue;
    if (min !== null && this.cmp(node.key, min) <= 0) return false;
    if (max !== null && this.cmp(node.key, max) >= 0) return false;
    stack.push({ node: node.left, min, max: node.key });
    stack.push({ node: node.right, min: node.key, max });
  }
  return true;
}
```

**为什么对？** 因为传给左子树的 `max = node.key`，意味着**左子树里任何节点都必须 < node.key**。这就把「5 的左子树里不能出现比 5 大的东西」这条约束**传到了每一层**，而不只是相邻两层。

### 另一个正确做法：中序严格递增

```typescript
// 中序遍历，检查是否严格递增
```

这个也很好用，因为 BST 的中序必然升序。**但要求整棵树是 BST 才行**，而题目给的树可能是任意的 —— 所以还是上下界法更稳。

> 💡 **面试建议**：LeetCode 98 一定要说清「为什么只比父子是错的」，这是这道题的真正考点。多数候选人写完代码不知道自己错在哪。

---

## 十、有序 Map：把 BST 包装成能用的容器

裸 BST 没什么用，我们真正想要的是「**有序 Map**」—— Java 的 `TreeMap` 就是这个东西。

```typescript
/**
 * 有序 Map —— 基于 BST 的完整实现
 * 对标 Java 的 TreeMap：键有序，支持范围查询
 */
export class SortedMap<K, V> {
  private tree: BST<K>;
  private values = new Map<K, V>();

  constructor(cmp?: (a: K, b: K) => number) {
    this.tree = new BST<K>(cmp);
  }

  get size(): number {
    return this.values.size;
  }

  put(key: K, value: V): V | undefined {
    const old = this.values.get(key);
    this.tree.insert(key);
    this.values.set(key, value);
    return old;
  }

  get(key: K): V | undefined {
    return this.values.get(key);
  }

  delete(key: K): boolean {
    if (!this.values.has(key)) return false;
    this.values.delete(key);
    this.tree.delete(key);
    return true;
  }

  /** 按 key 升序遍历全部 */
  *entries(): Generator<[K, V], void, undefined> {
    for (const k of this.tree.inOrder()) {
      yield [k, this.values.get(k)!];
    }
  }

  firstKey(): K | null {
    return this.tree.min();
  }

  lastKey(): K | null {
    return this.tree.max();
  }

  floorKey(key: K): K | null {
    return this.tree.floor(key);
  }

  ceilingKey(key: K): K | null {
    return this.tree.ceiling(key);
  }

  /** 范围查询：闭区间 */
  range(lo: K, hi: K): [K, V][] {
    return this.tree.range(lo, hi).map((k) => [k, this.values.get(k)!]);
  }

  keys(): K[] {
    return this.tree.inOrderArray();
  }
}
```

### floor / ceiling：区间查询的兄弟

```typescript
/** floor：≤ key 的最大 key */
floor(key: K): K | null {
  let cur = this.root;
  let best: K | null = null;
  while (cur) {
    const c = this.cmp(key, cur.key);
    if (c === 0) return cur.key;
    if (c > 0) {
      best = cur.key;      // 记录候选，继续往右找更大的
      cur = cur.right;
    } else {
      cur = cur.left;      // 当前节点太大，往左找
    }
  }
  return best;
}
```

`floor` 和 `ceiling` 是**区间查询的边界工具**：`floor(lo-1)` 和 `ceiling(hi+1)` 正好圈出「严格落在 (lo, hi) 内」的区间。

### 区间查询的实现

```typescript
/** 闭区间 [lo, hi] 内的所有 key，升序 */
range(lo: K, hi: K): K[] {
  const out: K[] = [];
  const walk = (n: TreeNode<K> | null) => {
    if (!n) return;
    if (this.cmp(n.key, lo) < 0) {
      walk(n.right);              // n 太小，整棵左子树也可以跳过
    } else if (this.cmp(n.key, hi) > 0) {
      walk(n.left);               // n 太大，整棵右子树也可以跳过
    } else {
      walk(n.left);
      out.push(n.key);
      walk(n.right);
    }
  };
  walk(this.root);
  return out;
}
```

**精髓在于那两条「剪枝」分支**：一旦发现当前节点比 `lo` 小，它的**整棵左子树**都更小，可以直接跳过不遍历。这就是为什么区间查询是 **O(log n + k)** 而不是 O(n)。

**实测**（10 万节点）：

| 操作 | 耗时 |
| --- | ---: |
| 窄区间查询（每次命中 ~100 个），1 万次 | **1.26 ~ 2.07ms** |
| 宽区间查询（每次命中 ~9500 个），1000 次 | **87 ~ 89ms** |
| 对照：过滤整个有序数组，同样 1 万次 | **537 ~ 540ms** |

窄区间比全量过滤快 **~250 倍**。

---

## 十一、代码实现（三语言完整版）

前面已经贴了核心片段，这里给**可以直接跑**的完整实现。

### 11.1 TypeScript

```typescript
/**
 * 二叉搜索树（BST）—— TypeScript 完整实现
 *
 * 覆盖：
 *   插入 / 查找 / 删除（三种情况）
 *   中序遍历 / 迭代器（显式栈）
 *   中序前驱 / 后继
 *   第 K 小（子树 size 增广）
 *   验证 BST（上下界法）
 *   有序 Map（floor / ceiling / range）
 */

export class TreeNode<K> {
  key: K;
  value: number;
  left: TreeNode<K> | null = null;
  right: TreeNode<K> | null = null;
  /** 子树节点数（含自身），用于 O(log n) 查第 K 小 */
  size = 1;

  constructor(key: K, value = 1) {
    this.key = key;
    this.value = value;
  }
}

/** 默认比较器：数值升序 */
export function defaultCmp<K>(a: K, b: K): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class BST<K> {
  private root: TreeNode<K> | null = null;
  private cmp: (a: K, b: K) => number;
  private count = 0;

  constructor(cmp: (a: K, b: K) => number = defaultCmp as any) {
    this.cmp = cmp;
  }

  get size(): number {
    return this.count;
  }

  // ============ 查找 ============

  /** 迭代查找：返回节点，不存在返回 null */
  findNode(key: K): TreeNode<K> | null {
    let cur = this.root;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) return cur;
      cur = c < 0 ? cur.left : cur.right;
    }
    return null;
  }

  has(key: K): boolean {
    return this.findNode(key) !== null;
  }

  get(key: K): number | undefined {
    return this.findNode(key)?.value;
  }

  // ============ 插入 ============

  /**
   * 插入：已存在则更新 value，返回 true 表示是新增
   * 重复 key 的策略：覆盖旧值（不重复计数）
   *
   * 注意：每插入一个节点，路径上所有祖先的 size 都要 +1
   */
  insert(key: K, value = 1): boolean {
    if (!this.root) {
      this.root = new TreeNode(key, value);
      this.count++;
      return true;
    }
    // 记录路径，用于回溯更新 size
    const path: TreeNode<K>[] = [];
    let cur = this.root;
    for (;;) {
      const c = this.cmp(key, cur.key);
      if (c === 0) {
        cur.value = value;
        return false;
      }
      path.push(cur);
      if (c < 0) {
        if (!cur.left) {
          cur.left = new TreeNode(key, value);
          this.count++;
          for (const p of path) p.size++;
          return true;
        }
        cur = cur.left;
      } else {
        if (!cur.right) {
          cur.right = new TreeNode(key, value);
          this.count++;
          for (const p of path) p.size++;
          return true;
        }
        cur = cur.right;
      }
    }
  }

  // ============ 删除 ============

  /** 删除：找到并删除返回 true */
  delete(key: K): boolean {
    if (!this.root || !this.has(key)) return false;
    this.root = this.deleteNode(this.root, key);
    this.count--;
    return true;
  }

  private deleteNode(node: TreeNode<K>, key: K): TreeNode<K> | null {
    const c = this.cmp(key, node.key);
    if (c < 0) {
      node.left = this.deleteNode(node.left!, key);
    } else if (c > 0) {
      node.right = this.deleteNode(node.right!, key);
    } else {
      // 命中目标节点
      if (!node.left) return node.right; // 叶子 或 只有右孩子
      if (!node.right) return node.left; // 只有左孩子
      // 两个孩子：用中序后继（右子树最小节点）顶替，再删掉那个后继
      const succ = this.minNode(node.right);
      node.key = succ.key;
      node.value = succ.value;
      node.right = this.deleteNode(node.right!, succ.key);
    }
    node.size = 1 + (node.left?.size ?? 0) + (node.right?.size ?? 0);
    return node;
  }

  // ============ 最值 ============

  min(): K | null {
    if (!this.root) return null;
    return this.minNode(this.root).key;
  }

  max(): K | null {
    if (!this.root) return null;
    let cur = this.root;
    while (cur.right) cur = cur.right;
    return cur.key;
  }

  private minNode(n: TreeNode<K>): TreeNode<K> {
    while (n.left) n = n.left;
    return n;
  }

  // ============ 遍历 ============

  /**
   * 中序遍历（显式栈）→ 有序序列
   * 用显式栈而非递归：退化树深度可达 n，递归会爆栈
   */
  inOrderArray(): K[] {
    const out: K[] = [];
    const stack: TreeNode<K>[] = [];
    let cur = this.root;
    while (cur || stack.length) {
      while (cur) {
        stack.push(cur);
        cur = cur.left;
      }
      cur = stack.pop()!;
      out.push(cur.key);
      cur = cur.right;
    }
    return out;
  }

  /**
   * 中序迭代器（显式栈）
   * 每次 next() 的摊还复杂度是 O(1)，跟节点数无关
   */
  *inOrder(): Generator<K, void, undefined> {
    const stack: TreeNode<K>[] = [];
    let cur = this.root;
    while (cur || stack.length) {
      while (cur) {
        stack.push(cur);
        cur = cur.left;
      }
      cur = stack.pop()!;
      yield cur.key;
      cur = cur.right;
    }
  }

  /** 层序遍历（广度优先） */
  levelOrder(): K[] {
    const out: K[] = [];
    if (!this.root) return out;
    const q: TreeNode<K>[] = [this.root];
    while (q.length) {
      const n = q.shift()!;
      out.push(n.key);
      if (n.left) q.push(n.left);
      if (n.right) q.push(n.right);
    }
    return out;
  }

  // ============ 前驱 / 后继 ============

  /**
   * 中序后继：严格大于 key 的最小元素
   * 规则：右子树最小；没有右子树则向上找第一个「当前节点是左孩子」的祖先
   */
  successor(key: K): K | null {
    const path: TreeNode<K>[] = [];
    let cur = this.root;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) break;
      path.push(cur);
      cur = c < 0 ? cur.left : cur.right;
    }
    if (!cur) return null; // key 不存在
    if (cur.right) return this.minNode(cur.right).key;
    // 向上回溯：找到第一个「我是左孩子」的祖先
    let child = cur;
    for (let i = path.length - 1; i >= 0; i--) {
      const p = path[i];
      if (p.left === child) return p.key;
      child = p;
    }
    return null;
  }

  /**
   * 中序前驱：严格小于 key 的最大元素
   */
  predecessor(key: K): K | null {
    const path: TreeNode<K>[] = [];
    let cur = this.root;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) break;
      path.push(cur);
      cur = c < 0 ? cur.left : cur.right;
    }
    if (!cur) return null;
    if (cur.left) {
      let p = cur.left;
      while (p.right) p = p.right;
      return p.key;
    }
    let child = cur;
    for (let i = path.length - 1; i >= 0; i--) {
      const p = path[i];
      if (p.right === child) return p.key;
      child = p;
    }
    return null;
  }

  // ============ 第 K 小 ============

  /**
   * 第 K 小（1-based），用子树 size 增广，O(log n)
   */
  kthSmallest(k: number): K | null {
    if (k < 1 || k > this.count) return null;
    let cur = this.root;
    while (cur) {
      const leftSize = cur.left?.size ?? 0;
      if (k === leftSize + 1) return cur.key;
      if (k <= leftSize) {
        cur = cur.left;
      } else {
        k -= leftSize + 1;
        cur = cur.right;
      }
    }
    return null;
  }

  /** 第 K 大 = 第 (n - k + 1) 小 */
  kthLargest(k: number): K | null {
    return this.kthSmallest(this.count - k + 1);
  }

  // ============ 验证 ============

  /**
   * 验证 BST 性质：每个节点的左子树 key < 自身 < 右子树 key
   * 用「上下界」递归，而不是「只比父子」——后者是经典错误做法
   *
   * 这里用显式栈实现，避免 BST 退化成链表时递归爆栈
   */
  isValid(): boolean {
    type Frame = { node: TreeNode<K> | null; min: K | null; max: K | null };
    const stack: Frame[] = [{ node: this.root, min: null, max: null }];
    while (stack.length) {
      const { node, min, max } = stack.pop()!;
      if (!node) continue;
      if (min !== null && this.cmp(node.key, min) <= 0) return false;
      if (max !== null && this.cmp(node.key, max) >= 0) return false;
      stack.push({ node: node.left, min, max: node.key });
      stack.push({ node: node.right, min: node.key, max });
    }
    return true;
  }

  /** 树高（空树为 0），显式栈实现，不会被退化树爆栈 */
  height(): number {
    if (!this.root) return 0;
    const stack: [TreeNode<K>, number][] = [[this.root, 1]];
    let h = 0;
    while (stack.length) {
      const [n, d] = stack.pop()!;
      if (d > h) h = d;
      if (n.left) stack.push([n.left, d + 1]);
      if (n.right) stack.push([n.right, d + 1]);
    }
    return h;
  }

  // ============ 区间查询 ============

  /** 闭区间 [lo, hi] 内的所有 key，升序 */
  range(lo: K, hi: K): K[] {
    const out: K[] = [];
    const walk = (n: TreeNode<K> | null) => {
      if (!n) return;
      if (this.cmp(n.key, lo) < 0) {
        walk(n.right);
      } else if (this.cmp(n.key, hi) > 0) {
        walk(n.left);
      } else {
        walk(n.left);
        out.push(n.key);
        walk(n.right);
      }
    };
    walk(this.root);
    return out;
  }

  /** floor：≤ key 的最大 key */
  floor(key: K): K | null {
    let cur = this.root;
    let best: K | null = null;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) return cur.key;
      if (c > 0) {
        best = cur.key;
        cur = cur.right;
      } else {
        cur = cur.left;
      }
    }
    return best;
  }

  /** ceiling：≥ key 的最小 key */
  ceiling(key: K): K | null {
    let cur = this.root;
    let best: K | null = null;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) return cur.key;
      if (c > 0) {
        cur = cur.right;
      } else {
        best = cur.key;
        cur = cur.left;
      }
    }
    return best;
  }

  /** 清空 */
  clear(): void {
    this.root = null;
    this.count = 0;
  }
}
```

### 11.2 Python

```python
"""
二叉搜索树（BST）—— Python 完整实现

与 TypeScript 版逻辑完全一致，用于跨语言交叉验证。
"""

from __future__ import annotations

from typing import Callable, Iterator, Optional, TypeVar, Generic

K = TypeVar("K")
V = TypeVar("V")


class TreeNode(Generic[K]):
    __slots__ = ("key", "value", "left", "right", "size")

    def __init__(self, key: K, value: int = 1):
        self.key = key
        self.value = value
        self.left: Optional[TreeNode[K]] = None
        self.right: Optional[TreeNode[K]] = None
        self.size = 1  # 子树节点数（含自身），用于 O(log n) 查第 K 小


def default_cmp(a, b) -> int:
    return -1 if a < b else (1 if a > b else 0)


class BST(Generic[K]):
    def __init__(self, cmp: Optional[Callable[[K, K], int]] = None):
        self.root: Optional[TreeNode[K]] = None
        self.cmp = cmp or default_cmp
        self.count = 0

    # ---------- 查找 ----------

    def find_node(self, key: K) -> Optional[TreeNode[K]]:
        cur = self.root
        while cur is not None:
            c = self.cmp(key, cur.key)
            if c == 0:
                return cur
            cur = cur.left if c < 0 else cur.right
        return None

    def has(self, key: K) -> bool:
        return self.find_node(key) is not None

    def get(self, key: K) -> Optional[int]:
        node = self.find_node(key)
        return node.value if node else None

    # ---------- 插入 ----------

    def insert(self, key: K, value: int = 1) -> bool:
        """返回 True 表示新增，False 表示已存在（覆盖 value）"""
        if self.root is None:
            self.root = TreeNode(key, value)
            self.count += 1
            return True
        path = []
        cur = self.root
        while True:
            c = self.cmp(key, cur.key)
            if c == 0:
                cur.value = value
                return False
            path.append(cur)
            if c < 0:
                if cur.left is None:
                    cur.left = TreeNode(key, value)
                    self.count += 1
                    for p in path:
                        p.size += 1
                    return True
                cur = cur.left
            else:
                if cur.right is None:
                    cur.right = TreeNode(key, value)
                    self.count += 1
                    for p in path:
                        p.size += 1
                    return True
                cur = cur.right

    # ---------- 删除 ----------

    def delete(self, key: K) -> bool:
        if self.root is None or not self.has(key):
            return False
        self.root = self._delete_node(self.root, key)
        self.count -= 1
        return True

    def _delete_node(self, node: TreeNode[K], key: K) -> Optional[TreeNode[K]]:
        c = self.cmp(key, node.key)
        if c < 0:
            node.left = self._delete_node(node.left, key)
        elif c > 0:
            node.right = self._delete_node(node.right, key)
        else:
            if node.left is None:
                return node.right          # 叶子 或 只有右孩子
            if node.right is None:
                return node.left           # 只有左孩子
            # 两个孩子：用中序后继（右子树最小）顶替，再删后继
            succ = self._min_node(node.right)
            node.key = succ.key
            node.value = succ.value
            node.right = self._delete_node(node.right, succ.key)
        node.size = 1 + (node.left.size if node.left else 0) + (
            node.right.size if node.right else 0
        )
        return node

    # ---------- 最值 ----------

    def _min_node(self, n: TreeNode[K]) -> TreeNode[K]:
        while n.left is not None:
            n = n.left
        return n

    def min(self) -> Optional[K]:
        return self._min_node(self.root).key if self.root else None

    def max(self) -> Optional[K]:
        if self.root is None:
            return None
        cur = self.root
        while cur.right is not None:
            cur = cur.right
        return cur.key

    # ---------- 遍历 ----------

    def in_order(self) -> list:
        out = []
        stack = []
        cur = self.root
        while cur is not None or stack:
            while cur is not None:
                stack.append(cur)
                cur = cur.left
            cur = stack.pop()
            out.append(cur.key)
            cur = cur.right
        return out

    def level_order(self) -> list:
        out = []
        if self.root is None:
            return out
        q = [self.root]
        while q:
            n = q.pop(0)
            out.append(n.key)
            if n.left:
                q.append(n.left)
            if n.right:
                q.append(n.right)
        return out

    # ---------- 前驱 / 后继 ----------

    def successor(self, key: K) -> Optional[K]:
        path = []
        cur = self.root
        while cur is not None:
            c = self.cmp(key, cur.key)
            if c == 0:
                break
            path.append(cur)
            cur = cur.left if c < 0 else cur.right
        if cur is None:
            return None
        if cur.right is not None:
            return self._min_node(cur.right).key
        child = cur
        for p in reversed(path):
            if p.left is child:
                return p.key
            child = p
        return None

    def predecessor(self, key: K) -> Optional[K]:
        path = []
        cur = self.root
        while cur is not None:
            c = self.cmp(key, cur.key)
            if c == 0:
                break
            path.append(cur)
            cur = cur.left if c < 0 else cur.right
        if cur is None:
            return None
        if cur.left is not None:
            p = cur.left
            while p.right is not None:
                p = p.right
            return p.key
        child = cur
        for p in reversed(path):
            if p.right is child:
                return p.key
            child = p
        return None

    # ---------- 第 K 小 ----------

    def kth_smallest(self, k: int) -> Optional[K]:
        if k < 1 or k > self.count:
            return None
        cur = self.root
        while cur is not None:
            left_size = cur.left.size if cur.left else 0
            if k == left_size + 1:
                return cur.key
            if k <= left_size:
                cur = cur.left
            else:
                k -= left_size + 1
                cur = cur.right
        return None

    def kth_largest(self, k: int) -> Optional[K]:
        return self.kth_smallest(self.count - k + 1)

    # ---------- 验证 ----------

    def is_valid(self) -> bool:
        """上下界校验，显式栈实现（退化树不会爆栈）"""
        stack = [(self.root, None, None)]
        while stack:
            node, lo, hi = stack.pop()
            if node is None:
                continue
            if lo is not None and self.cmp(node.key, lo) <= 0:
                return False
            if hi is not None and self.cmp(node.key, hi) >= 0:
                return False
            stack.append((node.left, lo, node.key))
            stack.append((node.right, node.key, hi))
        return True

    def height(self) -> int:
        if self.root is None:
            return 0
        stack = [(self.root, 1)]
        h = 0
        while stack:
            n, d = stack.pop()
            if d > h:
                h = d
            if n.left:
                stack.append((n.left, d + 1))
            if n.right:
                stack.append((n.right, d + 1))
        return h

    # ---------- 区间查询 ----------

    def range(self, lo: K, hi: K) -> list:
        """闭区间 [lo, hi] 内的所有 key，升序"""
        out = []
        self._range_walk(self.root, lo, hi, out)
        return out

    def _range_walk(self, node, lo, hi, out) -> None:
        if node is None:
            return
        if self.cmp(node.key, lo) < 0:
            self._range_walk(node.right, lo, hi, out)
        elif self.cmp(node.key, hi) > 0:
            self._range_walk(node.left, lo, hi, out)
        else:
            self._range_walk(node.left, lo, hi, out)
            out.append(node.key)
            self._range_walk(node.right, lo, hi, out)

    def floor(self, key: K) -> Optional[K]:
        cur, best = self.root, None
        while cur is not None:
            c = self.cmp(key, cur.key)
            if c == 0:
                return cur.key
            if c > 0:
                best = cur.key
                cur = cur.right
            else:
                cur = cur.left
        return best

    def ceiling(self, key: K) -> Optional[K]:
        cur, best = self.root, None
        while cur is not None:
            c = self.cmp(key, cur.key)
            if c == 0:
                return cur.key
            if c > 0:
                cur = cur.right
            else:
                best = cur.key
                cur = cur.left
        return best


class SortedMap(Generic[K, V]):
    """基于 BST 的有序 Map，对标 Java 的 TreeMap"""

    def __init__(self, cmp: Optional[Callable[[K, K], int]] = None):
        self.tree = BST[K](cmp)
        self.values: dict = {}

    def __len__(self) -> int:
        return len(self.values)

    def put(self, key: K, value: V):
        old = self.values.get(key)
        self.tree.insert(key)
        self.values[key] = value
        return old

    def get(self, key: K) -> Optional[V]:
        return self.values.get(key)

    def delete(self, key: K) -> bool:
        if key not in self.values:
            return False
        del self.values[key]
        self.tree.delete(key)
        return True

    def entries(self) -> Iterator:
        for k in self.tree.in_order():
            yield (k, self.values[k])

    def first_key(self) -> Optional[K]:
        return self.tree.min()

    def last_key(self) -> Optional[K]:
        return self.tree.max()

    def floor_key(self, key: K) -> Optional[K]:
        return self.tree.floor(key)

    def ceiling_key(self, key: K) -> Optional[K]:
        return self.tree.ceiling(key)

    def range(self, lo: K, hi: K) -> list:
        return [(k, self.values[k]) for k in self.tree.range(lo, hi)]

    def keys(self) -> list:
        return self.tree.in_order()
```

### 11.3 Go

```go
// 二叉搜索树（BST）—— Go 完整实现
//
// 与 TypeScript / Python 版逻辑完全一致，用于跨语言交叉验证。
package main

import (
	"cmp"
	"fmt"
)

type TreeNode[K cmp.Ordered] struct {
	key   K
	value int
	left  *TreeNode[K]
	right *TreeNode[K]
	size  int // 子树节点数（含自身）
}

func newNode[K cmp.Ordered](key K, value int) *TreeNode[K] {
	return &TreeNode[K]{key: key, value: value, size: 1}
}

// Compare 返回 -1/0/1
type Compare[K any] func(a, b K) int

func DefaultCompare[K cmp.Ordered](a, b K) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	default:
		return 0
	}
}

type BST[K cmp.Ordered] struct {
	root  *TreeNode[K]
	cmp   Compare[K]
	count int
}

func NewBST[K cmp.Ordered](cmp Compare[K]) *BST[K] {
	if cmp == nil {
		cmp = func(a, b K) int { return DefaultCompare(a, b) }
	}
	return &BST[K]{cmp: cmp}
}

// ---------- 查找 ----------

func (t *BST[K]) FindNode(key K) *TreeNode[K] {
	cur := t.root
	for cur != nil {
		c := t.cmp(key, cur.key)
		if c == 0 {
			return cur
		}
		if c < 0 {
			cur = cur.left
		} else {
			cur = cur.right
		}
	}
	return nil
}

func (t *BST[K]) Has(key K) bool { return t.FindNode(key) != nil }

func (t *BST[K]) Get(key K) (int, bool) {
	n := t.FindNode(key)
	if n == nil {
		return 0, false
	}
	return n.value, true
}

func (t *BST[K]) Size() int { return t.count }

// ---------- 插入 ----------

// Insert 返回 true 表示新增，false 表示已存在（覆盖 value）
func (t *BST[K]) Insert(key K, value int) bool {
	if t.root == nil {
		t.root = newNode(key, value)
		t.count++
		return true
	}
	path := make([]*TreeNode[K], 0, 32)
	cur := t.root
	for {
		c := t.cmp(key, cur.key)
		if c == 0 {
			cur.value = value
			return false
		}
		path = append(path, cur)
		if c < 0 {
			if cur.left == nil {
				cur.left = newNode(key, value)
				t.count++
				for _, p := range path {
					p.size++
				}
				return true
			}
			cur = cur.left
		} else {
			if cur.right == nil {
				cur.right = newNode(key, value)
				t.count++
				for _, p := range path {
					p.size++
				}
				return true
			}
			cur = cur.right
		}
	}
}

// ---------- 删除 ----------

func (t *BST[K]) Delete(key K) bool {
	if t.root == nil || !t.Has(key) {
		return false
	}
	t.root = t.deleteNode(t.root, key)
	t.count--
	return true
}

func (t *BST[K]) deleteNode(node *TreeNode[K], key K) *TreeNode[K] {
	c := t.cmp(key, node.key)
	if c < 0 {
		node.left = t.deleteNode(node.left, key)
	} else if c > 0 {
		node.right = t.deleteNode(node.right, key)
	} else {
		if node.left == nil {
			return node.right // 叶子 或 只有右孩子
		}
		if node.right == nil {
			return node.left // 只有左孩子
		}
		// 两个孩子：用中序后继顶替，再删后继
		succ := t.minNode(node.right)
		node.key = succ.key
		node.value = succ.value
		node.right = t.deleteNode(node.right, succ.key)
	}
	node.size = 1
	if node.left != nil {
		node.size += node.left.size
	}
	if node.right != nil {
		node.size += node.right.size
	}
	return node
}

// ---------- 最值 ----------

func (t *BST[K]) minNode(n *TreeNode[K]) *TreeNode[K] {
	for n.left != nil {
		n = n.left
	}
	return n
}

func (t *BST[K]) Min() (K, bool) {
	if t.root == nil {
		var zero K
		return zero, false
	}
	return t.minNode(t.root).key, true
}

func (t *BST[K]) Max() (K, bool) {
	if t.root == nil {
		var zero K
		return zero, false
	}
	cur := t.root
	for cur.right != nil {
		cur = cur.right
	}
	return cur.key, true
}

// ---------- 遍历 ----------

// InOrder 中序遍历（显式栈），返回升序 key 序列
func (t *BST[K]) InOrder() []K {
	out := make([]K, 0, t.count)
	stack := make([]*TreeNode[K], 0, 32)
	cur := t.root
	for cur != nil || len(stack) > 0 {
		for cur != nil {
			stack = append(stack, cur)
			cur = cur.left
		}
		cur = stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		out = append(out, cur.key)
		cur = cur.right
	}
	return out
}

// ---------- 前驱 / 后继 ----------

func (t *BST[K]) Successor(key K) (K, bool) {
	path := make([]*TreeNode[K], 0, 32)
	cur := t.root
	for cur != nil {
		c := t.cmp(key, cur.key)
		if c == 0 {
			break
		}
		path = append(path, cur)
		if c < 0 {
			cur = cur.left
		} else {
			cur = cur.right
		}
	}
	if cur == nil {
		var zero K
		return zero, false
	}
	if cur.right != nil {
		return t.minNode(cur.right).key, true
	}
	child := cur
	for i := len(path) - 1; i >= 0; i-- {
		p := path[i]
		if p.left == child {
			return p.key, true
		}
		child = p
	}
	var zero K
	return zero, false
}

func (t *BST[K]) Predecessor(key K) (K, bool) {
	path := make([]*TreeNode[K], 0, 32)
	cur := t.root
	for cur != nil {
		c := t.cmp(key, cur.key)
		if c == 0 {
			break
		}
		path = append(path, cur)
		if c < 0 {
			cur = cur.left
		} else {
			cur = cur.right
		}
	}
	if cur == nil {
		var zero K
		return zero, false
	}
	if cur.left != nil {
		p := cur.left
		for p.right != nil {
			p = p.right
		}
		return p.key, true
	}
	child := cur
	for i := len(path) - 1; i >= 0; i-- {
		p := path[i]
		if p.right == child {
			return p.key, true
		}
		child = p
	}
	var zero K
	return zero, false
}

// ---------- 第 K 小 ----------

func (t *BST[K]) KthSmallest(k int) (K, bool) {
	if k < 1 || k > t.count {
		var zero K
		return zero, false
	}
	cur := t.root
	for cur != nil {
		leftSize := 0
		if cur.left != nil {
			leftSize = cur.left.size
		}
		if k == leftSize+1 {
			return cur.key, true
		}
		if k <= leftSize {
			cur = cur.left
		} else {
			k -= leftSize + 1
			cur = cur.right
		}
	}
	var zero K
	return zero, false
}

func (t *BST[K]) KthLargest(k int) (K, bool) {
	return t.KthSmallest(t.count - k + 1)
}

// ---------- 验证 ----------

// IsValid 用「上下界」校验 BST，显式栈实现（退化树不会爆栈）
func (t *BST[K]) IsValid() bool {
	type frame struct {
		node          *TreeNode[K]
		lo, hi        *K
		hasLo, hasHi  bool
	}
	stack := []frame{{node: t.root}}
	for len(stack) > 0 {
		f := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if f.node == nil {
			continue
		}
		if f.hasLo && t.cmp(f.node.key, *f.lo) <= 0 {
			return false
		}
		if f.hasHi && t.cmp(f.node.key, *f.hi) >= 0 {
			return false
		}
		k := f.node.key
		stack = append(stack, frame{node: f.node.left, lo: f.lo, hi: &k, hasLo: f.hasLo, hasHi: true})
		stack = append(stack, frame{node: f.node.right, lo: &k, hi: f.hi, hasLo: true, hasHi: f.hasHi})
	}
	return true
}

// Height 树高（空树为 0）
func (t *BST[K]) Height() int {
	if t.root == nil {
		return 0
	}
	type pair struct {
		n *TreeNode[K]
		d int
	}
	stack := []pair{{t.root, 1}}
	h := 0
	for len(stack) > 0 {
		p := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		if p.d > h {
			h = p.d
		}
		if p.n.left != nil {
			stack = append(stack, pair{p.n.left, p.d + 1})
		}
		if p.n.right != nil {
			stack = append(stack, pair{p.n.right, p.d + 1})
		}
	}
	return h
}

// ---------- 区间查询 ----------

func (t *BST[K]) Range(lo, hi K) []K {
	out := make([]K, 0)
	t.rangeWalk(t.root, lo, hi, &out)
	return out
}

func (t *BST[K]) rangeWalk(n *TreeNode[K], lo, hi K, out *[]K) {
	if n == nil {
		return
	}
	if t.cmp(n.key, lo) < 0 {
		t.rangeWalk(n.right, lo, hi, out)
	} else if t.cmp(n.key, hi) > 0 {
		t.rangeWalk(n.left, lo, hi, out)
	} else {
		t.rangeWalk(n.left, lo, hi, out)
		*out = append(*out, n.key)
		t.rangeWalk(n.right, lo, hi, out)
	}
}

// Floor ≤ key 的最大 key
func (t *BST[K]) Floor(key K) (K, bool) {
	cur := t.root
	var best K
	found := false
	for cur != nil {
		c := t.cmp(key, cur.key)
		if c == 0 {
			return cur.key, true
		}
		if c > 0 {
			best, found = cur.key, true
			cur = cur.right
		} else {
			cur = cur.left
		}
	}
	return best, found
}

// Ceiling ≥ key 的最小 key
func (t *BST[K]) Ceiling(key K) (K, bool) {
	cur := t.root
	var best K
	found := false
	for cur != nil {
		c := t.cmp(key, cur.key)
		if c == 0 {
			return cur.key, true
		}
		if c > 0 {
			cur = cur.right
		} else {
			best, found = cur.key, true
			cur = cur.left
		}
	}
	return best, found
}

func main() {
	t := NewBST[int](nil)
	for _, v := range []int{50, 30, 70, 20, 40, 60, 80} {
		t.Insert(v, 1)
	}
	fmt.Println("中序:", t.InOrder())          // [20 30 40 50 60 70 80]
	fmt.Println("height:", t.Height())         // 3
	fmt.Println("valid:", t.IsValid())         // true
	succ, _ := t.Successor(50)
	fmt.Println("succ(50):", succ)              // 60
}
```

---

## 十二、性能实测（全部实跑，非估算）

环境：**Apple M4 / macOS 27.3.1 / arm64**，Node v22.23.2。所有数字取**多轮中位数**（每项 3~5 轮），并做了 JIT 预热。

### 12.1 退化 vs 随机：插入 20000 个元素

```text
顺序插入: 972 ~ 1148ms (5 轮中位数)
随机插入: 2.51 ~ 4.68ms (5 轮中位数)
倍数:     359x ~ 411x
```

**这是本文最刺眼的一个数字。** 同样的 20000 个元素，只是插入顺序不同，差了 **400 倍**。

### 12.2 坐实 O(n²)：规模翻倍曲线

```text
规模  5000 → 10000 → 20000 → 40000
耗时    60ms →  232ms →  982ms →  4467ms
倍率       -  →  3.84  →  4.24  →  4.55
```

**规模翻一倍，耗时涨约 4 倍** —— 这是 O(n²) 的教科书特征。如果是 O(n log n)，倍率应该是 ~2.1。

### 12.3 查找性能对比（n = 100000，10 万次查找）

```text
随机 BST height = 37
退化 BST height = 100000

随机 BST 查找 10 万次:     12.68 ~ 29.33ms
Map 查找 10 万次:           0.43 ~  0.66ms
排序数组二分查找 10 万次:   7.75 ~ 11.01ms

单次最坏查找（查最深 key）：
  退化 BST:  0.214ms
  随机 BST:  0.0001ms        → 差 3800 倍
```

三个结论：

1. **随机 BST 比原生 Map 慢 22~66 倍**。因为 Map 是开放寻址 + 数组布局，缓存友好；BST 是指针跳转，每次访问都是一次 cache miss。
2. **随机 BST 比排序数组二分慢 1.6~2.7 倍**。这也是因为指针 vs 连续内存。
3. **退化 BST 的单次查找慢了 3800 倍** —— 直接就是链表的代价。

> 💡 **所以「用 BST 替代哈希表做纯查找」在工程上是亏的**。BST 的价值在**有序性**，不在查找速度。

### 12.4 第 K 小

```text
48809 个节点，连续查全部第 K 小：
  总耗时 3.15 ~ 8.78ms
  单次   0.064 ~ 0.180µs
  树高   36
```

### 12.5 迭代器

```text
迭代器遍历 10 万个: 1.70 ~ 2.47ms
单次 next():        0.017 ~ 0.025µs
```

### 12.6 删除性能

```text
删除全部 5 万个节点: 12.90 ~ 25.53ms
```

### 12.7 区间查询

```text
窄区间（命中 ~100 个）1 万次:   1.26 ~  2.07ms
宽区间（命中 ~9500 个）1000 次: 87.34 ~ 89.48ms
对照：过滤整个有序数组 1 万次:   537.58 ~ 540.52ms
```

窄区间比全量过滤快 **250 倍以上**。

### 12.8 内存占用（20 万个元素，`--expose-gc` 实测）

| 结构 | 堆增长 | 每元素字节 |
| --- | ---: | ---: |
| 普通数组 `number[]` | 1.96 MB | **10.3 B** |
| `Map<number, number>` | 7.00 MB | **36.7 B** |
| **BST（TreeNode 对象）** | 8.28 MB | **43.4 B** |

**BST 每个节点比数组贵 4.2 倍。** 原因是每个节点都是一个独立对象：对象头 + 5 个字段 + 两个指针，而数组是紧凑排布的。

> 这是 BST 在真实项目里最不被人提起的问题：**在 JS / Python 这种动态语言里，BST 的内存开销比原生 Map 还高 18%**，而速度又慢好几倍。

---

## 十三、退化的真相与解药

### 13.1 为什么会退化？

因为 BST **完全没有任何平衡约束**。插入顺序决定了树形：

```text
顺序插入 1,2,3,4,5,6,7  →  变成一条右链

1 → 2 → 3 → 4 → 5 → 6 → 7

这就是一条链表！查找 7 要走 7 步。
```

而随机插入 7 个数，大概长这样：

```text
              4
            /   \
           2     6
          / \   / \
         1   3 5   7
```

高度 3，查任何元素最多 3 步。

### 13.2 什么数据会触发退化？

**已排序或近似有序的数据。** 而这在真实业务里**极其常见**：

| 场景 | 数据特征 |
| --- | --- |
| 时间戳做 key | 天然递增 ⚠️ |
| 自增 ID 做 key | 天然递增 ⚠️ |
| 从数据库按主键顺序导出 | 天然递增 ⚠️ |
| 排行榜按分数做 key | 分数降序插入 = 递增 ⚠️ |

**这是我见过最坑的一类线上事故**：数据没问题、代码没问题，只是 key 恰好是递增的，然后 O(log n) 悄悄变成了 O(n)。

### 13.3 解药：平衡树

所有解法的思路都一样：**在 BST 的基础上加一条「高度约束」，插入/删除后如果违反约束就做调整**。

| 方案 | 平衡约束 | 调整代价 | 特点 |
| --- | --- | --- | --- |
| **AVL 树** | 左右高度差 ≤ 1 | 插入最多 1 次旋转，删除可能多次 | 查得最快，**最严格平衡** |
| **红黑树** | 任意路径黑高相同 | 插入/删除**最多 3 次旋转** | 增删更快，常数小，**Java TreeMap / C++ std::map 用的就是它** |
| **Treap** | 随机优先级 + 期望平衡 | 旋转/合并 | **随机化**，实现简单，期望 O(log n) |
| **跳表** | 随机层数 | 无（纯概率） | **实现最简单**，Redis ZSet 用它 |
| **B+ 树** | 叶子层有序链表 | 分裂/合并 | **磁盘友好**，MySQL 索引用它 |
| **LSM 树** | 多层有序 | 归并 | **写多读少**，LevelDB 用它 |

**怎么选？**

- **只要有序遍历 / 区间查询，且数据量小** → 普通 BST 就够（比如本文这种教学/面试场景）
- **Java / C++ 标准库** → 直接用 `TreeMap`（红黑树），别手写
- **需要自己实现** → **红黑树**（增删场景）或 **跳表**（实现简单）
- **磁盘 / 大数据** → B+ 树 / LSM 树
- **Redis ZSet** → 跳表

### 13.4 一个折中方案：随机化 BST

如果不想实现完整的平衡树，有个**一行改动**的折中：**插入时随机决定往左还是往右**（或者随机打乱输入顺序）。

```typescript
// 随机化：插入前先随机打乱，或者用随机优先级
```

这不能保证最坏 O(log n)，但**期望**是 O(log n)，而且实测比顺序插入好太多。**Treap 就是这个思路的完整版**。

### 13.5 兜底：卡高度阈值

工程上还有个土办法：**统计插入顺序，检测到单调递增就换个 key**（比如加盐哈希）。但这属于 hack，不如直接用平衡树。

---

## 十四、业务场景

### 场景 1：数据库索引 —— B+ 树

MySQL InnoDB 的主键索引是 B+ 树，但它的**叶子层是一个有序链表**，这正是 BST「有序遍历」能力的放大版。

```text
B+ 树的叶子层：
  [1] → [3] → [5] → [7] → [9] → ...
   ↑   ↑   ↑   ↑
   └───┴───┴───┴─── 叶子之间用链表串起来
                → 范围查询就是顺着链表走，不用回到根重新查找
```

### 场景 2：Redis ZSet —— 跳表

Redis 的有序集合底层是**跳表 + 哈希表**双结构：

- 哈希表：O(1) 按 member 查 score
- 跳表：O(log n) 按 score 排序、范围查询、排名

**排行榜、延迟队列、ZADD/ZRANGE/ZRANK 全部靠它。**

### 场景 3：LSM 树 —— 写多读少的场景

LevelDB / RocksDB / Cassandra 的核心结构。每层内部是一个**有序的**（通常是跳表或红黑树）结构， compaction 时做归并。

### 场景 4：任务调度 / 定时器

按优先级（score）调度任务，需要「取所有优先级 > X 的任务」「取第 K 优先的任务」—— 标准 BST 操作。

### 场景 5：Excel / 表格软件

点表头排序、点某列求和、筛选某个区间 —— 全是 BST 的能力。

### 场景 6：编译器的符号表

C/C++ 编译器用红黑树（或 B 树）管理符号表，查找、插入、遍历（导出符号顺序）。

---

## 十五、避坑清单

### ❌ 坑 1：验证 BST 只比较父子

**这是 LeetCode 98 最经典的错误解法**，也是最常见的面试翻车点。

```text
              5
             / \
            1   4
               /
              3

只比父子 → 返回 true ❌
真相     → 3 在 5 的右子树却比 5 小，不是 BST
```

**正解**：携带 `(min, max)` 上下界递归。

### ❌ 坑 2：删除时忘记更新 size

如果你给节点加了 `size` 字段用来查第 K 小，插入时加了 `size++`，**删除时忘了重算**，那第 K 小就会返回错值 —— 而且错得很隐蔽（树看起来完全正常）。

**正解**：递归回溯时统一 `node.size = 1 + left.size + right.size`。

### ❌ 坑 3：插入时忘记更新祖先的 size

同上。插入一个新节点后，**路径上的每个祖先**的 size 都要 +1，漏一个就错。

### ❌ 坑 4：递归遍历在退化树上爆栈

```text
RangeError: Maximum call stack size exceeded
    at h (bst.ts:301:15)
    at h (bst.ts:302:29)
    ...
```

这是**我写本文时真的撞到**的。20000 层深的退化树，递归版 `height()` 直接炸。

**正解**：遍历、求高、验证**全部用显式栈**。我最终版三处都改成了显式栈实现。

### ❌ 坑 5：删除「有两个孩子」的节点时，直接把左孩子顶上去

```typescript
// ❌ 错误
if (node.left && node.right) {
  node.left = node.right;  // 这会破坏 BST 性质！
}
```

必须用**中序后继（右子树最小）**或**中序前驱（左子树最大）**，不能随便拿一个孩子顶。

### ❌ 坑 6：以为「中序有序」就是 BST 的充分必要条件

如果树里**有重复值**，中序可能不是「严格」递增。用 `>=` 还是 `>` 判定，取决于你的 BST 是否允许重复 key。

**本文实现采用严格小于**（不允许重复），所以 `isValid` 用的是 `<= 0` 和 `>= 0` 判非法。

### ❌ 坑 7：忘记 `insert` 返回值语义

我的 `insert` 返回 `true` 表示「新增」、`false` 表示「已存在（覆盖）」。如果你用它做「插入并计数」，重复 key 会被**静默覆盖**，计数就丢了。

### ❌ 坑 8：在 JS 里用 `Map` 却指望它有序

```javascript
const m = new Map();
m.set("b", 1);
m.set("a", 2);
// [...m.keys()] → ["b", "a"]  ← 不是排序！
```

JS 的 `Map` 是**插入顺序**，不是排序顺序。需要有序请用 `SortedMap`（本文实现）或排序后遍历。

### ❌ 坑 9：用普通 BST 处理线上生产数据

前面说过：**时间戳、自增 ID 这类 key 会让你的 BST 静默退化**。

**正解**：生产环境直接用 `TreeMap` / `SortedMap`（红黑树）/ Redis ZSet（跳表）。

### ❌ 坑 10：以为 BST 比哈希表快

实测打脸：**随机 BST 查找比原生 Map 慢 22~66 倍**。

BST 的价值是**有序性**，不是查找速度。如果你的场景只要 O(1) 查找，**别用 BST**。

### ❌ 坑 11：忽略内存开销

实测：BST **43.4 字节/节点**，Map **36.7 字节/条**，数组 **10.3 字节/元素**。

在 JS/Python 里，每个节点都是独立对象，开销比原生容器还高。百万级数据下，这是几十 MB 的差距。

### ❌ 坑 12：把 BST 当成「万能有序结构」

BST 的区间查询是 **O(log n + k)**，但如果 k 很大（命中接近全部），它并不比线性扫描快。**实测宽区间查询 1000 次要 87ms，接近全量过滤的量级**。

---

## 十六、面试题精选

### Q1：BST 和哈希表怎么选？

**答**：看要不要**有序性**。只要 O(1) 增删查 → 哈希表。需要按序遍历、区间查询、第 K 小、前驱后继 → BST（或平衡树）。**性能上哈希表更快**（实测快 22~66 倍），内存上 BST 略差（43.4 vs 36.7 字节/元素）。

### Q2：BST 的时间复杂度是多少？

**答**：**O(h)**，h 是树高。理想 h = O(log n)，最坏 h = O(n)。所以严格说是「**平均 O(log n)，最坏 O(n)**」。**关键在于树高由插入顺序决定，而不由 n 决定**。

### Q3：为什么 BST 退化成链表？

**答**：BST 没有任何平衡约束，插入顺序决定树形。**已排序的 key 依次插入会形成一条链**。实测 20000 个元素顺序插入要 1.03 秒，随机插入只要 2.5ms，**差 400 倍**。

### Q4：删除有两个孩子的节点，为什么要用中序后继？

**答**：两个理由。① **正确性**：右子树最小节点 > 原节点、左子树最大 < 原节点，所以它能同时满足左右子树的所有约束。② **递归深度**：后继在右子树里且没有左孩子，删除它只会触发「情况 1/2」，**不会递归到情况 3**，所以删除是单层递归。用前驱同理。

### Q5：怎么正确验证 BST？

**答**：**携带上下界递归**。每个节点除了父节点传下来的 `(min, max)`，还要跟自己比：`key > min && key < max`，然后左孩子继承 `(min, key)`、右孩子继承 `(key, max)`。**只比父子是错的**，LeetCode 98 的经典反例是 `[5,1,4,null,null,3,6]`。

### Q6：怎么求第 K 小？

**答**：两种。① 中序遍历取第 K 个，O(n)。② **子树 size 增广**，每个节点存 `size`，查询时用左子树 size 决定往哪走，**O(log n)**。实测单次 0.064µs。

### Q7：BST 的中序遍历是 O(n) 吗？迭代器怎么实现？

**答**：O(n)，但**每个元素只访问一次**。迭代器用**显式栈**保存待访问的祖先，`next()` 的**摊还复杂度是 O(1)**（每个节点进栈出栈各一次）。实测单次 next() 约 0.02µs。

### Q8：怎么求某个节点的中序后继？

**答**：① 有右子树 → 右子树的最小节点。② 没有右子树 → 向上回溯，找第一个「我是它左孩子」的祖先。实现上可以在查找时记下路径，回溯时倒着扫，**一次下探就能同时处理两种情况**。

### Q9：AVL、红黑树、跳表怎么选？

**答**：AVL 查最快但增删要多次旋转；**红黑树增删最多 3 次旋转，通用场景首选**；跳表**实现最简单**且缓存友好，Redis ZSet 就用它；磁盘场景用 B+ 树；写多读少用 LSM 树。

### Q10：BST 怎么支持重复 key？

**答**：三种策略 —— ① **覆盖**（本文采用，size 语义最干净）；② 计数（`value++`）；③ 统一挂到一侧（允许同 key 多条）。选哪种取决于你是否需要「同 key 的多条记录」。

### Q11：BST 的区间查询为什么是 O(log n + k)？

**答**：因为**剪枝**。当发现当前节点 < lo 时，它的**整棵左子树**都 < lo，直接跳过；当发现当前节点 > hi 时，整棵右子树都 > hi，也跳过。只有落在区间内的节点才会真正访问，每个命中元素访问一次 → O(log n) 的定位 + O(k) 的遍历。

### Q12：手撕 BST，测试用例应该覆盖什么？

**答**（我自己的检查清单）：

1. 空树插入 / 空树删除
2. 插入重复 key
3. 删除三种情况各一遍（叶子 / 单孩子 / 双孩子）
4. 删除不存在的 key
5. **删除后中序仍然严格递增** ← 最关键
6. **size 字段 == 实际节点数** ← 最容易漏
7. 退化树（顺序插入）下所有操作不爆栈
8. 第 K 小与中序序列逐项一致
9. 前驱 / 后继的边界（最小/最大元素）
10. `isValid` 对**非法树**返回 false（用 `[5,1,4,null,null,3,6]`）

---

## 十七、小结

**BST 的本质**：一棵**用中序遍历换取有序性**的二叉树。

它的三个核心性质：

- ✅ **中序遍历 = 升序** → 顺序遍历、区间查询、第 K 小、前驱后继全部免费得到
- ✅ **增删查 O(log n)** → 前提是树高 O(log n)
- ✅ **区间查询 O(log n + k)** → 靠剪枝，比哈希表和线性过滤快 250 倍
- ❌ **最坏 O(n)** → 顺序插入即退化，实测慢 400 倍
- ❌ **内存开销大** → 43.4 字节/节点，比数组贵 4.2 倍
- ❌ **纯查找比哈希表慢** → 实测慢 22~66 倍

**最后一句**：

> 📌 BST 的价值从来不在「查找快」—— 哈希表在这件事上完胜它。BST 的价值在于**有序**，而有序是为了拿到那些「无序结构给不了」的能力：区间、第 K 小、前驱后继。
>
> 而 BST 的全部麻烦也都来自这一点：**因为没有平衡约束，它的形状完全由插入顺序决定**。所以工程上真正的答案不是「用不用 BST」，而是「**用哪种平衡的 BST**」—— 红黑树、跳表、B+ 树，本质上都是 BST。

---

## 附录：本文代码的验证方式

本文所有代码和数据都经过**实跑验证**，不是手写蒙的。

### 验证一：三语言实现 vs 独立参考实现，交叉对拍

参考实现是一份**完全独立的「有序数组」版本**（二分定位 + splice），跟文章里的 BST 实现**不共享任何代码**。用确定性 LCG 生成相同的随机操作序列，三种语言分别跑：

```text
TypeScript  seed=42     ops=20000  mismatches=0  dupInserts=6898  finalSize=320  finalMatch=true  valid=true  checksum=1455446769
TypeScript  seed=7      ops=20000  mismatches=0  dupInserts=7050  finalSize=299  finalMatch=true  valid=true  checksum=3354013397
TypeScript  seed=12345  ops=20000  mismatches=0  dupInserts=7134  finalSize=317  finalMatch=true  valid=true  checksum=3735783101

Python      seed=42     ops=20000  mismatches=0  dupInserts=6898  finalSize=320  finalMatch=True  valid=True  checksum=1455446769
Python      seed=7      ops=20000  mismatches=0  dupInserts=7050  finalSize=299  finalMatch=True  valid=True  checksum=3354013397
Python      seed=12345  ops=20000  mismatches=0  dupInserts=7134  finalSize=317  finalMatch=True  valid=True  checksum=3735783101

Go          seed=42     ops=20000  mismatches=0  dupInserts=6898  finalSize=320  finalMatch=true  valid=true  checksum=1455446769
Go          seed=7      ops=20000  mismatches=0  dupInserts=7050  finalSize=299  finalMatch=true  valid=true  checksum=3354013397
Go          seed=12345  ops=20000  mismatches=0  dupInserts=7134  finalSize=317  finalMatch=true  valid=true  checksum=3735783101
```

**三语言的 checksum 逐位一致**（`1455446769` / `3354013397` / `3735783101`），且 `mismatches=0` —— 每一处 `insert` / `delete` 的返回值、中序序列、最终元素集合都与参考实现完全吻合。

### 验证二：6 组不变量检查

```text
I1 随机操作不变量检查（6 个种子 × 5000 次随机增删，每 250 步校验一次）:
   全部通过 ✅
   校验内容：size 与中序长度一致 / 中序严格递增 / isValid() / kthSmallest 与中序逐项一致

I2 size 字段 vs Set.size（20000 次随机增删）:
   完全一致 ✅  (最终 151 vs 151)

I3 删除后重插 1000 个（删偶数再插回）:
   size=1000  序列一致=true  valid=true

I4 三种删除情况:
   结果=[40,60,70,80] (期望 [40,60,70,80])  正确=true

I5 退化树（200 个顺序插入）连续删最小值 200 次:
   size=0  valid=true  中序=[]

I6 批量删除所有偶数（3000 节点）:
   序列一致=true  第K小一致=true  valid=true  size=1311
```

### 验证三：边界与正确性用例

```text
T1 三种删除分别验证：删叶子 20 / 删单孩子 30 / 删双孩子 50 → 中序始终严格递增
T2 第 K 小与中序序列逐项一致 → true
T3 前驱/后继边界：succ(80)=null、pred(20)=null、succ(不存在的 key)=null
T4 LeetCode 98 经典反例 [5,1,4,null,null,3,6] → isValid()=false ✅
   合法树 [2,1,3] → isValid()=true
   含重复值 [2,2,2] → isValid()=false（严格小于语义）
T5 迭代器与递归中序结果完全一致 → true
T6 有序 Map：floor/ceiling/range/firstKey/lastKey 全部符合预期
```

### 验证四：跨语言功能输出比对

```text
TypeScript  中序=[20,30,40,50,60,70,80]  层序=[50,30,70,20,40,60,80]
Python      中序=[20,30,40,50,60,70,80]  层序=[50,30,70,20,40,60,80]
Go          中序=[20 30 40 50 60 70 80]   层序=[50 30 70 20 40 60 80]

三语言的 第K小序列 / succ(50)=60 / pred(50)=40 / valid=true / height=3 全部一致
```

### 验证五：性能实测（多轮中位数，含 JIT 预热）

见第十二节全部数据。关键结论：

| 结论 | 实测值 |
| --- | --- |
| 顺序插入 vs 随机插入（n=20000） | 972~1148ms vs 2.51~4.68ms，**差 359~411 倍** |
| 规模翻倍耗时倍率 | 3.84 → 4.24 → 4.55，**坐实 O(n²)** |
| 随机 BST vs Map 查找（10 万次） | 12.68~29.33ms vs 0.43~0.66ms，**Map 快 22~66 倍** |
| 退化 BST vs 随机 BST 最坏查找 | 0.214ms vs 0.0001ms，**差 3800 倍** |
| 第 K 小单次 | 0.064~0.180µs |
| 迭代器单次 next() | 0.017~0.025µs |
| 区间查询（窄区间 1 万次） | 1.26~2.07ms，对照全量过滤 537~540ms，**快 250 倍** |
| 内存 | BST 43.4 B/节点 vs Map 36.7 B/条 vs 数组 10.3 B/元素 |

### 验证六：内存实测方法

`--expose-gc` 强制 GC 后对比 `process.memoryUsage().heapUsed`，三种结构各跑独立进程，避免互相干扰：

```text
mode=none   delta=-0.00MB  (基线，确认测量方法本身无偏)
mode=array delta= 1.96MB  → 10.3 B/元素
mode=bst   delta= 8.28MB  → 43.4 B/节点
mode=map   delta= 7.00MB  → 36.7 B/条
```

### 验证环境

- **Apple M4 / macOS 27.3.1 / arm64**
- **Node v22.23.2**（`--experimental-strip-types`）
- **Python 3.13.2**
- **Go 1.27.3 darwin/arm64**

---

## 相关阅读

- [AVL 树（自平衡二叉搜索树）](avl-tree.md) —— 最严格的平衡方案，查得最快
- [红黑树（Red-Black Tree）](red-black-tree.md) —— 增删最多 3 次旋转，Java `TreeMap` / C++ `std::map` 的实现
- [Treap（树堆）](treap.md) —— 随机化平衡树，实现简单，期望 O(log n)
- [跳表（Skip List）](skip-list.md) —— Redis ZSet 的底层结构，实现最简单
- [手写 HashMap（设计哈希表）](design-hashmap.md) —— BST 的另一个极端对手：完全无序但 O(1)
- [二分查找](binary-search.md) —— 静态有序数据的更轻量选择
- [B+树](b-plus-tree.md) —— MySQL 索引的骨架，BST 的磁盘友好版
- [LSM树](lsm-tree.md) —— 写多读少场景的现代选择
- [二叉树的序列化与反序列化](binary-tree-serialize.md) —— 树结构落库必备
- [倍增算法（Binary Lifting）](binary-lifting.md) —— 树上查询的另一种 O(log n) 武器
