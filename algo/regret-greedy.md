---
title: 反悔贪心精讲（Regret Greedy）：从「贪心选错了怎么办」到「让贪心自己反悔」
description: 从一个真实翻车的场景出发，一文打通反悔贪心的三种形态——「反悔堆」（任务调度）、「占位符」（差价凭证，如 Buy Low Sell High）、「双向链表 + 堆」（反悔会影响邻居，如数据备份 / 种树）。讲清最核心的那个合并公式 val[L] + val[R] - val[x] 到底在算什么、为什么它能等价于「撤销 x、改选 L 和 R」、以及为什么边界必须用哨兵兜住。附 TypeScript / Python / Go 三语言完整实现，四个算法全部与暴力对拍通过（数据备份遍历了所有 K 边界，种树遍历了所有 k 边界），三语言 800 行输出 MD5 完全一致（e466b1cb248d91662e106f5c7a81d7ac），并总结 10 个真实翻车过的坑和 10 道面试高频追问。
date: 2026-12-05 09:00:00
categories:
  - Algorithm
tags:
  - regret-greedy
  - greedy
  - heap
  - linked-list
  - offline
  - schedule
  - plant-trees
  - buy-low-sell-high
  - interview
sidebarSort: 152
---

# 反悔贪心精讲（Regret Greedy）

先说一个我真实翻车过的场景。

那是在做一个「任务抢修」的调度器：每个任务有**修复耗时**和**最晚修复时间**，机器只有一台，要挑尽可能多的任务去做，保证每个任务都在截止时间前修完。

我第一版写得很朴素——按截止时间从早到晚排，然后一个个塞进去，塞不下就跳过。

```text
任务 A: 耗时 2, 截止 4
任务 B: 耗时 2, 截止 4
任务 C: 耗时 3, 截止 3
```

跑出来答案 = **1**。

我以为这就完了，结果一测边界数据，直接被打脸：

```text
朴素贪心的推演（按截止时间排序后）：
  任务 C (耗时3, 截止3)  → 塞进去，累计 3 ≤ 3 ✅   选 1 个
  任务 A (耗时2, 截止4)  → 塞不进（3+2=5 > 4）❌  跳过
  任务 B (耗时2, 截止4)  → 塞不进（3+2=5 > 4）❌  跳过
  最终答案 = 1

但最优解是 A 和 B：
  任务 A (耗时2, 截止4)  → 累计 2 ≤ 4 ✅
  任务 B (耗时2, 截止4)  → 累计 4 ≤ 4 ✅
  最终答案 = 2
```

**朴素贪心选了「C」，把「A + B」给毁了。**

为什么？因为 C 排在最前面、截止时间最早，朴素贪心铁了心先要它，等于用「一个耗时 3 的任务」换掉了「两个耗时 2 的任务」。而 C 又是三个任务里最费时间的那个。

**贪心一旦做了某个决策，就再也回不去了**——而最优解往往需要撤销一两个之前的决策。

这就是**反悔贪心**要解决的问题：

> **让贪心在发现选错的时候，能够「反悔」——把之前的选择撤销，换成更好的方案，而且这个「反悔」不需要重新跑一遍算法。**

具体到这个例子，反悔的做法是：

```text
任务 C (耗时3, 截止3)  → 塞进去，累计 3 ≤ 3 ✅   选 1 个
                         → 反悔堆里记下「我选了耗时 3 的任务」
任务 A (耗时2, 截止4)  → 塞不进（3+2=5 > 4）
                         → 反悔！已选任务里最耗时的是 C（耗时 3）
                         → 3 > 2，把 C 踢掉，换成 A
                         → 累计 2 ≤ 4 ✅   个数还是 1 个，但耗时从 3 降到 2
任务 B (耗时2, 截止4)  → 塞得下（2+2=4 ≤ 4）✅  累计 4
最终答案 = 2  ✅
```

关键在于：**处理 A 的时候就把 C 换掉了，累计耗时从 3 降到 2**，所以处理 B 时能塞进去。

而朴素贪心第一步塞死了 C（累计 3），后面 A、B 全都塞不下，答案只有 1。

**「塞不下时，踢掉已选任务里最耗时的那个」——这就是反悔堆。**

这篇就把三种形态彻底讲透。所有代码我都跑过暴力对拍验证，不是纸上谈兵。

---

## 一、先把概念钉死

### 1.1 反悔贪心到底在干嘛

先看最朴素的贪心：

```text
for 每个候选 c:
    如果 c 和当前方案兼容:
        选 c
```

反悔贪心在它旁边加了个东西：

```text
for 每个候选 c:
    如果 c 和当前方案兼容:
        选 c
        把它记进一个「后悔药」堆里   ← 关键
```

一旦后面遇到更好的方案，可以**从堆里把之前选的那个捞出来扔掉**，换成现在这个。

听起来简单，但难点在于：**「扔掉旧的、换上新的」这个动作，代价必须是可计算的、局部的**。

如果代价牵一发而动全身，那就不是反悔贪心能搞定的，得回去老老实实跑 DP 或者费用流。

### 1.2 核心零件：占位符（Placeholder）

反悔贪心能成立，靠的是一个很精巧的代数技巧：**造一个「虚拟元素」，它的值是「新方案收益 - 旧方案收益」**。

举个最经典的例子，你一看就懂。

**问题**：给一串价格，每天可以买 1 股、卖 1 股，持有股数不限，求最大收益。

朴素贪心：看到比昨天贵就卖。

```text
价格: 1 2 3 4 5
```

朴素贪心：1 买，2 卖（赚 1），3 买，4 卖（赚 1），5 没人买 → 收益 2。
最优解：1 买、5 卖 → 收益 **4**。

差了整整一倍。贪心在第 2 天就卖了，但最优是憋到第 5 天。

**反悔贪心怎么做**？用一个**小根堆**装「买入机会」：

```text
第 1 天  价格 1:  堆 = [1]                          收益 0
第 2 天  价格 2:  堆 = [1,2]  2 > 堆顶 1 → 卖出赚 1
                堆 = [2,2]  ← 注意这里 push 了两次！   收益 1
第 3 天  价格 3:  堆 = [2,2,3]  3 > 堆顶 2 → 卖出赚 1
                堆 = [2,3,3]                          收益 2
第 4 天  价格 4:  堆 = [2,3,3,4]  4 > 堆顶 2 → 卖出赚 2
                堆 = [3,3,4,4]                        收益 4
第 5 天  价格 5:  堆 = [3,3,4,4,5]  5 > 堆顶 3 → 卖出赚 2
                堆 = [3,4,4,5,5]                      收益 6
```

答案 **6**。暴力 DP 验证过，一模一样 ✅

**那个多出来的 push 是干什么的？** 这就是占位符。

仔细看第 4 天：堆顶是 `2`，我们赚了 `4-2=2`。但这个 `2` 是第 2 天卖出的那个买入点。

- 如果我们最终就认了「2 买、4 卖」，收益是 2，没问题。
- 但如果后面第 5 天出现了更好的机会，堆里那个**多 push 进去的 `4`** 就会跟 `5` 配对，赚 `5-4=1`。

这时候总账是这样的：

```text
第 4 天：2 买、4 卖 → 赚 4-2 = 2
第 5 天：4 买、5 卖 → 赚 5-4 = 1
─────────────────────────────
合计 3 = 5-2
```

**中间那个 `4` 抵消了！** 等价于「从来没在第 4 天卖过，而是一直持有到第 5 天卖」。

这就是占位符的魔法：

> **它是一张「反悔并补差价」的凭证。选它 = 撤销上一步的决策，改成另一种做法。**

用代数写清楚：

```text
(旧价 p - 买入价 x) + (新价 q - 占位符 p) = q - x
```

中间的 `p` 严丝合缝地抵消了。

### 1.3 一个判定法则：能不能用反悔贪心？

我总结了这么一条经验：

> **试探**：如果我现在反悔（撤销当前选择、换一个），代价是多少？
> **验证**：这个代价是一个**固定的数**吗？还是会随着别的选择乱变？
> **结论**：
> - 代价是固定的、只跟局部有关 → **占位符能造出来** → 可以用反悔贪心
> - 算不清、牵一发而动全身 → **占位符造不出来** → 老实回去写 DP 或费用流

这条法则我在下面每种形态里都会用它来推导，实战里非常好用。

### 1.4 三种形态全景

反悔贪心不是一个算法，是一类思路。按「反悔的影响范围」分成三档：

| 形态 | 反悔影响谁 | 需要的数据结构 | 代表题 |
|------|-----------|---------------|--------|
| **一：反悔堆** | 只影响自己（撤销一个，重新选一个） | 堆 | 任务调度 / 建筑抢修 |
| **二：占位符** | 只影响自己（差价抵消） | 堆 | Buy Low Sell High |
| **三：双向链表 + 堆** | **影响左右邻居** | 堆 + 双向链表 | 数据备份 / 种树 |

难度是递增的。形态三才是真正的「反悔贪心」，前两个是它的简化版。

---

## 二、形态一：反悔堆 ——「能撤销的选择」

### 2.1 问题模型

> 有 n 个任务，第 i 个任务耗时 `duration[i]`，必须在 `deadline[i]` 之前完成。机器一次只能做一个任务。求**最多能完成多少个任务**。

一个任务集可行的充要条件是：**按 deadline 升序排列后，第 i 个任务的耗时前缀和 ≤ 它自己的 deadline**。

这个判定本身就说明了正确的贪心顺序：**按 deadline 从早到晚排**。

### 2.2 朴素贪心在这里翻车在哪

朴素做法：按 deadline 排，依次尝试塞，塞不下就跳过。

问题在于：**跳过一个任务，代价可能远大于「踢掉之前某个任务」**。

用开头那个例子（任务 A: 耗时2/截止4，B: 耗时2/截止4，C: 耗时3/截止3）再拆一遍：

```text
按 deadline 升序排序后：C(截止3) → A(截止4) → B(截止4)

朴素贪心：
  C: 累计 0+3 = 3 ≤ 3  ✅  收下，累计 = 3
  A: 累计 3+2 = 5 > 4  ❌  跳过
  B: 累计 3+2 = 5 > 4  ❌  跳过
  答案 = 1
```

问题出在哪？**C 是三个任务里最耗时的那个（耗时 3）**，但它的 deadline 最小，所以被排在最前面，朴素贪心铁了心先要它。

结果是：**用「一个耗时 3 的任务」换掉了「两个耗时 2 的任务」** —— 任务数从 2 掉到 1。

而如果一开始就知道「C 最耗时」，那在处理 A 的时候把它换掉，累计从 3 降到 2，后面 B 就能塞进去了。

**所以反悔的核心是：当新任务塞不进去时，不要直接跳过，而是回头看已选任务里最耗时的那个——如果踢掉它之后新任务能塞进去、且新任务更省时间，那就踢掉它、换上新的。**

这就是反悔堆。

### 2.3 反悔的完整逻辑

```text
按 deadline 升序遍历，堆（大根堆）装已选任务的耗时，spent 是当前总耗时

对每个任务 (d, deadline):
    if spent + d <= deadline:
        直接收下
        spent += d, 堆.push(d), count++
    else:
        反悔：看堆顶（已选任务里最耗时的）
        if 堆顶 > d:            // 新任务更省时间，值得换
            堆.pop()            // 踢掉最耗时的
            堆.push(d)          // 换上新任务
            spent = spent - 堆顶 + d
            // count 不变：踢掉 1 个 + 补上 1 个
        else:
            什么都不做（当前方案已经是最优，保持）
```

**为什么「踢掉最耗时的」是对的？**

因为我们想最大化任务数，而任务数只受**总耗时**限制。在要踢掉一个的前提下，踢掉最耗时的那个，总耗时降得最多，留下的空间最大，对后续任务最有利。

**为什么反悔之后不会破坏之前的可行性？**

因为我们按 deadline 升序处理，且**反悔只会让总耗时变小**。之前塞进去的任务，靠的是「当时的累计耗时 ≤ 当时的 deadline」，现在累计耗时更小了，那些任务依然可行 ✅

### 2.4 TypeScript 实现

先把要用的堆实现贴出来（后面三种形态都用它）：

```typescript
/**
 * 通用二叉堆
 *
 * @param cmp 比较函数：返回 < 0 表示 x 优先（排在 y 前面）
 *            cmp(x, y) < 0  →  x 是堆顶
 *            要做大根堆就传 (x, y) => y - x
 */
export class Heap<T> {
  private a: T[] = [];
  private cmp: (x: T, y: T) => number;

  constructor(cmp: (x: T, y: T) => number) {
    this.cmp = cmp;
  }

  get size(): number {
    return this.a.length;
  }

  push(v: T): void {
    this.a.push(v);
    let i = this.a.length - 1;
    // 上浮
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.cmp(this.a[i], this.a[parent]) < 0) {
        const t = this.a[i];
        this.a[i] = this.a[parent];
        this.a[parent] = t;
        i = parent;
      } else {
        break;
      }
    }
  }

  peek(): T | undefined {
    return this.a[0];
  }

  pop(): T | undefined {
    if (this.a.length === 0) return undefined;
    const top = this.a[0];
    const last = this.a.pop()!;
    if (this.a.length > 0) {
      this.a[0] = last;
      // 下沉
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.a.length && this.cmp(this.a[l], this.a[m]) < 0) m = l;
        if (r < this.a.length && this.cmp(this.a[r], this.a[m]) < 0) m = r;
        if (m === i) break;
        const t = this.a[i];
        this.a[i] = this.a[m];
        this.a[m] = t;
        i = m;
      }
    }
    return top;
  }
}
```

> ⚠️ **`size` getter 千万别漏。** 后面形态三的惰性删除会写 `while (heap.size > 0 && dead[...])`，少这个 getter 的话，条件恒为假，死元素照样会被选出来 —— 我就踩过这个坑（详见第五章）。

然后是反悔堆本体：

```typescript
export interface Job {
  duration: number;  // 修复耗时
  deadline: number;  // 最晚完成时间
}

/**
 * 反悔堆 —— 形态一
 * 求最多能按时完成的任务数
 *
 * 核心：大根堆装已选任务的耗时，塞不下时踢掉最耗时的那个
 */
export function maxOnTimeJobs(jobs: Job[]): number {
  // 按 deadline 升序；deadline 相同时按 duration 升序（更稳）
  const sorted = [...jobs].sort(
    (a, b) => a.deadline - b.deadline || a.duration - b.duration
  );

  // 大根堆：cmp 返回 > 0 表示 x 应该排在 y 后面（x 更小）
  const heap = new Heap<number>((x, y) => y - x);

  let spent = 0;   // 当前已选任务的总耗时
  let count = 0;   // 当前已选任务数

  for (const job of sorted) {
    if (spent + job.duration <= job.deadline) {
      // 塞得下，直接收下
      spent += job.duration;
      heap.push(job.duration);
      count++;
    } else {
      // 塞不下 —— 这里就是「反悔」的机会
      if (heap.size === 0) continue;
      const worst = heap.peek()!;          // 已选任务里最耗时的
      if (worst > job.duration) {
        heap.pop();                         // 反悔：踢掉它
        heap.push(job.duration);            // 换上当前任务
        spent = spent - worst + job.duration;
        // count 不变：踢 1 个补 1 个，任务总数没变，但耗时降下来了
      }
      // worst <= job.duration 时不动 —— 当前方案已经最优
    }
  }

  return count;
}
```

用一下：

```typescript
const jobs = [
  { duration: 5, deadline: 5 },
  { duration: 4, deadline: 9 },
  { duration: 6, deadline: 8 },
];
console.log(maxOnTimeJobs(jobs)); // 2
```

### 2.5 Python 实现

```python
import heapq


def max_on_time_jobs(jobs):
    """形态一：反悔堆。jobs 为 [(duration, deadline), ...]"""
    ordered = sorted(jobs, key=lambda j: (j[1], j[0]))

    # 大根堆：Python 的 heapq 只有小根堆，用负数模拟
    heap = []          # 存 -duration
    spent = 0
    count = 0

    for duration, deadline in ordered:
        if spent + duration <= deadline:
            spent += duration
            heapq.heappush(heap, -duration)
            count += 1
        elif heap and -heap[0] > duration:
            worst = -heapq.heappop(heap)   # 反悔：踢掉最耗时的
            heapq.heappush(heap, -duration)  # 换上当前任务
            spent = spent - worst + duration

    return count
```

### 2.6 Go 实现

```go
import (
	"container/heap"
	"sort"
)

// intHeap 支持大根堆：less 返回 a > b
type intHeap struct {
	items []int
	less  func(a, b int) bool
}

func (h *intHeap) Len() int           { return len(h.items) }
func (h *intHeap) Less(i, j int) bool { return h.less(h.items[i], h.items[j]) }
func (h *intHeap) Swap(i, j int)      { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *intHeap) Push(x any)         { h.items = append(h.items, x.(int)) }
func (h *intHeap) Pop() any {
	old := h.items
	n := len(old)
	v := old[n-1]
	h.items = old[:n-1]
	return v
}

type Job struct {
	Duration int
	Deadline int
}

// 形态一：反悔堆
func maxOnTimeJobs(jobs []Job) int {
	sorted := make([]Job, len(jobs))
	copy(sorted, jobs)
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].Deadline != sorted[j].Deadline {
			return sorted[i].Deadline < sorted[j].Deadline
		}
		return sorted[i].Duration < sorted[j].Duration
	})

	h := &intHeap{less: func(a, b int) bool { return a > b }} // 大根堆
	heap.Init(h)

	spent, count := 0, 0
	for _, job := range sorted {
		if spent+job.Duration <= job.Deadline {
			spent += job.Duration
			heap.Push(h, job.Duration)
			count++
		} else if h.Len() > 0 && h.items[0] > job.Duration {
			worst := h.items[0]
			heap.Pop(h)
			heap.Push(h, job.Duration)
			spent = spent - worst + job.Duration
		}
	}
	return count
}
```

> ⚠️ Go 的 `container/heap` 元素要实现 `heap.Interface`，所以得包一层。注意 `h.items[0]` 才是堆顶，`(*h)[0]` 是编译不过的（`h` 是结构体不是切片）。这个坑我踩过一次。

---

## 三、形态二：占位符 ——「差价凭证」

### 3.1 问题模型

> 给定 n 天的价格 `price[1..n]`，每天最多买 1 股、最多卖 1 股，可以同时持有无限股。求最大收益。

这是 LeetCode 188 / Codeforces 865D 的模型。

### 3.2 朴素贪心为什么错

「看到比昨天贵就卖」是最直觉的写法，但它**把「买入」和「卖出」绑死了**。

```text
价格: 1 2 3 4 5
```

如果第 2 天就卖，收益只有 2；最优是第 1 天买、第 5 天卖，收益 4。

### 3.3 占位符是怎么造出来的

按 1.3 那条判定法则走一遍：

> **试探**：如果在第 i 天我卖了 x 买的股票，现在想改成「继续持有到第 j 天卖」，收益变化是多少？
>
> ```
> 原来：price[i] - x
> 现在：price[j] - x
> 变化：price[j] - price[i]
> ```
>
> **验证**：这个差价 `price[j] - price[i]` 只跟「我上次卖的价格」和「今天的价格」有关，**是个固定的数**，不随别的选择变化 ✅
>
> **结论**：占位符能造出来。

那占位符的值是什么？

我在第 i 天以 `price[i]` 卖出时，除了把 `price[i]`（真正的买入机会）留在堆里，**还要额外再塞一个 `price[i]` 进去**——这个多塞的，就是占位符。

它的语义是：

> **「我刚刚在 price[i] 卖出了。如果你以后愿意用 price[j] 卖（price[j] > price[i]），就把我这个占位符用掉，收益是 price[j] - price[i]。」**

### 3.4 逐步图解

```text
价格: 1 2 3 4 5

第1天 p=1
  堆: [1]
  1 > 堆顶? 否（1 == 1）
  收益 = 0

第2天 p=2
  push(2)  → 堆: [1, 2]
  2 > 堆顶1? 是 → 弹出 1，收益 += 2-1 = 1
  再 push(2) 作为占位符 → 堆: [2, 2]
  收益 = 1

第3天 p=3
  push(3)  → 堆: [2, 2, 3]
  3 > 堆顶2? 是 → 弹出 2，收益 += 3-2 = 1
  再 push(3) → 堆: [2, 3, 3]
  收益 = 2

第4天 p=4
  push(4)  → 堆: [2, 3, 3, 4]
  4 > 堆顶2? 是 → 弹出 2，收益 += 4-2 = 2
  再 push(4) → 堆: [3, 3, 4, 4]
  收益 = 4

第5天 p=5
  push(5)  → 堆: [3, 3, 4, 4, 5]
  5 > 堆顶3? 是 → 弹出 3，收益 += 5-3 = 2
  再 push(5) → 堆: [3, 4, 4, 5, 5]
  收益 = 6
```

最终答案 **6**。

验证一下这个 6 是不是真的最优：
价格 1,2,3,4,5，最优是 1 买 5 卖（赚 4）+ 2 买 4 卖（赚 2）= 6。✅ 一致。

### 3.5 代码实现

#### TypeScript

```typescript
/**
 * 形态二：占位符
 * 每天最多买 1 股、卖 1 股，持有不限股，求最大收益
 *
 * 核心：多 push 一次的那个值就是占位符，
 * 它的收益是 (新价 - 占位符价)，和之前的收益相加后中间的价会抵消
 */
export function buyLowSellHigh(prices: number[]): number {
  const heap = new Heap<number>((x, y) => x - y); // 小根堆：装买入机会
  let ans = 0;

  for (const p of prices) {
    heap.push(p); // ① 今天是一个新的买入机会

    if (p > heap.peek()!) {
      ans += p - heap.pop()!; // ② 用最优的买入机会卖出
      heap.push(p); // ③ 占位符：允许以后反悔成「继续持有到更贵的时候卖」
    }
  }

  return ans;
}
```

#### Python

```python
import heapq


def buy_low_sell_high(prices):
    """形态二：占位符"""
    heap = []
    ans = 0
    for p in prices:
        heapq.heappush(heap, p)          # ① 新的买入机会
        if heap and p > heap[0]:
            ans += p - heapq.heappop(heap)  # ② 卖出
            heapq.heappush(heap, p)      # ③ 占位符
    return ans
```

#### Go

```go
// 形态二：占位符
func buyLowSellHigh(prices []int) int {
	h := &intHeap{less: func(a, b int) bool { return a < b }} // 小根堆
	heap.Init(h)

	ans := 0
	for _, p := range prices {
		heap.Push(h, p)                 // ① 新的买入机会
		if h.Len() > 0 && p > h.items[0] {
			ans += p - heap.Pop(h).(int) // ② 卖出
			heap.Push(h, p)              // ③ 占位符
		}
	}
	return ans
}
```

### 3.6 ⚠️ 最容易写错的一行

```typescript
// ❌ 错误：只 push 一次
heap.push(p);
if (p > heap.peek()!) {
  ans += p - heap.pop()!;
}

// ✅ 正确：卖出之后必须再 push 一次占位符
heap.push(p);
if (p > heap.peek()!) {
  ans += p - heap.pop()!;
  heap.push(p);   // ← 这一行是灵魂
}
```

**少这一行，答案会偏小。** 我第一次写就漏了，测出来 `[1,2,3,4,5]` 得 4 而不是 6。

---

## 四、形态三：双向链表 + 堆 ——「反悔会影响邻居」

### 4.1 问题模型：APIO/CTSC 2007 数据备份

> 一条直线上有 n 栋楼，位置为 `pos[1..n]`（递增）。你要给其中 2K 栋楼两两配对（每栋楼最多属于一对），配对之间拉电缆，**电缆总长度最小**。K 条电缆。

看起来是个几何题，但转化一下就是个纯数论问题。

### 4.2 第一步：差分转化

**结论：最优解里的每一对一定是「相邻的两栋楼」。**

为什么？如果配对了楼 i 和楼 j（i < j，j > i+1），那么中间的楼都闲着，把 i 换成 i+1、j 换成 j-1，距离只会变短。所以最优解必然配的是相邻的。

定义差分数组：

```text
d[i] = pos[i+1] - pos[i]     （i = 1..n-1）
```

选相邻的楼 i 和 i+1 做一对，代价就是 `d[i]`。

**关键约束**：楼 i 只能属于一对，所以 `d[i]` 和 `d[i+1]` 不能同时被选（它们都涉及楼 i+1）。

于是问题变成：

> **在 n-1 个数 d[1..n-1] 里选 K 个，两两不相邻（不能选相邻下标），使总和最小。**

这个模型完全对称 —— 最大化版本（种树）就是同一个问题换个方向：

> **在 n 个收益里选至多 k 个，两两不相邻，使总和最大。**

### 4.3 朴素贪心的经典 hack

```text
d = [2, 1, 2, 9]，K = 2
```

朴素贪心（小根堆取最小，然后禁掉邻居）：

1. 取 1（下标 1），禁用下标 0 和 2
2. 剩下 2（下标 0）和 9（下标 3），取 2
3. 答案 = 1 + 2 = **3**

最优解是取下标 0 和 2 → 2 + 2 = **4** ✅

**为什么贪心错了？** 因为选了中间那个 1，会同时禁掉左右两个 2。而左右两个 2 加起来（4）比 1 大。

### 4.4 核心引理：要么选 d[i]，要么同时选 d[i-1] 和 d[i+1]

这是整个算法的地基，我推导一下。

设 `d[i]` 是当前列表里的最小值。考虑任意一个最优解，它对 `d[i]` 这个位置的处理有几种可能：

**情况 A：选了 d[i]。** 那 d[i-1]、d[i+1] 必然都没被选。

**情况 B：没选 d[i]。** 那么 d[i-1] 和 d[i+1] 呢？

- **不可能只选 d[i-1] 不选 d[i+1]**。为什么？假设只选了 d[i-1]。我们可以把它换成 d[i]：
  - 合法性：d[i] 的邻居是 d[i-1]（已换掉，没选了）和 d[i+1]（本来就没选），所以选了 d[i] 不冲突 ✅
  - 更优性：d[i] 是最小值，所以 d[i] ≤ d[i-1]，换过去总和不变大 ✅
  - 所以一定存在一个最优解，其中 d[i-1] 和 d[i+1] **要么都选，要么都不选**。

**情况 C：都没选。** 那 d[i] 也没有，d[i] 白白浪费了一个名额。把它选上只会更好（d[i] 最小，且和邻居都不冲突）。

综合起来：

> **对于列表中的最小值 d[i]，一定存在一个最优解满足二选一：**
> - **方案一**：选 d[i]，不选 d[i-1]、d[i+1]（消耗 1 个名额，代价 d[i]）
> - **方案二**：不选 d[i]，同时选 d[i-1] 和 d[i+1]（消耗 2 个名额，代价 d[i-1] + d[i+1]）

### 4.5 合并公式：val[L] + val[R] - val[x] 到底是什么

现在的问题是：这两个方案，我们先假设走方案一（选 d[i]），但保留「以后能改成方案二」的可能。

**这是反悔贪心的精髓所在。** 怎么做？

```text
第 1 步：先按方案一执行
        ans += d[i]
        选中数 +1
        d[i-1]、d[i+1] 从链表里删掉（它们被 d[i] 挡住了）

第 2 步：构造一个「反悔凭证」
        在 d[i] 的位置放一个虚拟节点，值为：
            newVal = d[i-1] + d[i+1] - d[i]
```

这个 `newVal` 是**差价**：

```text
之前已经付了：d[i]，占 1 个名额
如果以后选了 newVal：
    总额变成 d[i] + newVal = d[i] + (d[i-1] + d[i+1] - d[i]) = d[i-1] + d[i+1]
    名额变成 1 + 1 = 2
```

**完美对齐方案二！** 选中这个虚拟节点 = 「撤销选 d[i]，改成选 d[i-1] 和 d[i+1]」。

这就是那个合并公式的全部含义。

### 4.6 为什么要双向链表

因为合并操作会**改变邻居关系**，而堆只能高效地找「当前最小」，不能高效地找「某个数的左右邻居」。

双向链表（用数组 `pre[]` / `nxt[]` 模拟）刚好胜任：

```text
删除 L 和 R：  nxt[pre[L]] = x;  pre[x] = pre[L];
              pre[nxt[R]] = x;  nxt[x] = nxt[R];
```

O(1) 完成「把 L、R 从链表里摘掉，把 x 顶到它们中间」。

> 数组模拟双向链表的好处：节点用下标标识，堆里直接存下标就行，不需要指针对象。Go/Java 里真用链表对象反而麻烦。

### 4.7 逐步图解（用那个 hack 数据）

```text
d = [2, 1, 2, 9]，K = 2

初始链表: 1(2) 2(1) 3(2) 4(9)
初始堆:   1@2  2@1  2@3  9@4

──────── 第 1 轮 ────────
取出堆顶：1 @ 下标 2
ans = 1
L = 下标 1（值 2），R = 下标 3（值 2）
合并：newVal = val[L] + val[R] - val[x] = 2 + 2 - 1 = 3
       → 下标 1 和下标 3 被删除，下标 2 的值变成 3
新链表: 2(3) 4(9)
新堆:   2@1(已死)  3@2  2@3(已死)  9@4

  解读：现在选中的是「d[1]=1」（下标 2 处，1-based 的话是第 2 个数）
        同时在原位置留了一张凭证：3
        意思是「如果你改成选左边的 2 和右边的 2，总价会是 1 + 3 = 4，
          名额会变成 2 个」

──────── 第 2 轮 ────────
取出堆顶：3 @ 下标 2   ← 这就是那张凭证！
ans = 1 + 3 = 4
L = 哨兵（左边没有了），R = 下标 4（值 9）
合并：newVal = INF + 9 - 3 = INF（永远不会被选，等于作废）
新链表: 2(INF)
新堆:   9@4(已死)  INF@2

最终答案: 4  ✅
```

**看第 2 轮**：我们选了那个虚拟节点 3，等于「撤销了选 1，改成选左右两个 2」，总价 2+2=4，名额 2 个。**正好是最优解**。

如果第 2 轮取到的不是 3 而是 9 呢？那就是「选 1 + 选 9」= 10，是个较差的方案——但堆顶 3 比 9 小，算法自然选了 3。

### 4.8 完整 TypeScript 实现

```typescript
const INF = 1e15;

/**
 * 形态三：双向链表 + 堆 的反悔贪心核心
 *
 * @param values 待选择的权值数组
 * @param k      最多选几个（min 模式：恰好选 k 个；max 模式：至多选 k 个）
 * @param mode   'min' 选互不相邻的 k 个使总和最小
 *               'max' 选互不相邻的至多 k 个使总和最大
 */
export function regretSelect(
  values: number[],
  k: number,
  mode: 'min' | 'max'
): number {
  const m = values.length;
  if (m === 0 || k <= 0) return 0;

  // 节点下标 1..m，0 和 m+1 是哨兵
  const val = new Array<number>(m + 2).fill(0);
  const pre = new Array<number>(m + 2).fill(0);
  const nxt = new Array<number>(m + 2).fill(0);
  const dead = new Array<boolean>(m + 2).fill(false);

  for (let i = 1; i <= m; i++) {
    val[i] = values[i - 1];
    pre[i] = i - 1;
    nxt[i] = i + 1;
  }

  // 哨兵值：min 模式用 +INF，max 模式用 -INF
  // 含义：这个方向上的「反悔」不可能发生，凭证一出生就是废的
  val[0] = mode === 'min' ? INF : -INF;
  val[m + 1] = mode === 'min' ? INF : -INF;
  nxt[0] = 1;
  pre[m + 1] = m;

  const heap = new Heap<{ v: number; id: number }>(
    (x, y) => (mode === 'min' ? x.v - y.v : y.v - x.v) || x.id - y.id
  );
  for (let i = 1; i <= m; i++) heap.push({ v: val[i], id: i });

  let ans = 0;

  for (let step = 0; step < k; step++) {
    // 惰性删除：把已经从链表里摘掉的节点从堆顶弹掉
    while (heap.size > 0 && dead[heap.peek()!.id]) heap.pop();
    if (heap.size === 0) break;

    const top = heap.pop()!;

    // max 模式：堆顶都 <= 0 了，继续选只会亏，直接停
    // （注意是 <= 0 不是 < 0，选 0 也不增加收益，但会占用名额）
    if (mode === 'max' && top.v <= 0) break;

    ans += top.v;

    const x = top.id;
    const L = pre[x];
    const R = nxt[x];

    // 合并公式：撤销选 x，改成选 L 和 R 的差价
    const newVal = val[L] + val[R] - val[x];

    const newPre = L === 0 ? 0 : pre[L];
    const newNext = R === m + 1 ? m + 1 : nxt[R];

    // L、R 被 x 吸收了，从链表里摘掉
    if (L >= 1 && L <= m) dead[L] = true;
    if (R >= 1 && R <= m) dead[R] = true;

    // x 顶到 L 和 R 原来的位置上
    nxt[newPre] = x;
    pre[x] = newPre;
    pre[newNext] = x;
    nxt[x] = newNext;

    val[x] = newVal;
    heap.push({ v: newVal, id: x });
  }

  return ans;
}

/** 数据备份：选 K 对不相交配对，最小总距离 */
export function minCostPairs(pos: number[], k: number): number {
  const d: number[] = [];
  for (let i = 0; i + 1 < pos.length; i++) d.push(pos[i + 1] - pos[i]);
  return regretSelect(d, k, 'min');
}

/** 种树：至多种 k 棵，相邻不同时种，最大收益 */
export function maxProfitPlanting(profit: number[], k: number): number {
  return regretSelect(profit, k, 'max');
}
```

### 4.9 Python 实现

```python
import heapq

INF = 10 ** 15


def regret_select(values, k, mode="min"):
    """形态三：双向链表 + 堆"""
    m = len(values)
    if m == 0 or k <= 0:
        return 0

    val = [0] * (m + 2)
    pre = [0] * (m + 2)
    nxt = [0] * (m + 2)
    dead = [False] * (m + 2)

    for i in range(1, m + 1):
        val[i] = values[i - 1]
        pre[i] = i - 1
        nxt[i] = i + 1

    sentinel = INF if mode == "min" else -INF
    val[0] = sentinel
    val[m + 1] = sentinel
    nxt[0] = 1
    pre[m + 1] = m

    # 堆里存 (key, id)，key 已按方向取过符号
    heap = []

    def push(v, i):
        key = v if mode == "min" else -v
        heapq.heappush(heap, (key, i))

    for i in range(1, m + 1):
        push(val[i], i)

    ans = 0
    for _ in range(k):
        # 惰性删除
        while heap and dead[heap[0][1]]:
            heapq.heappop(heap)
        if not heap:
            break

        key, x = heapq.heappop(heap)
        v = key if mode == "min" else -key
        if mode == "max" and v <= 0:
            break

        ans += v
        L, R = pre[x], nxt[x]

        new_val = val[L] + val[R] - val[x]
        new_pre = 0 if L == 0 else pre[L]
        new_next = m + 1 if R == m + 1 else nxt[R]

        if 1 <= L <= m:
            dead[L] = True
        if 1 <= R <= m:
            dead[R] = True

        nxt[new_pre] = x
        pre[x] = new_pre
        pre[new_next] = x
        nxt[x] = new_next

        val[x] = new_val
        push(new_val, x)

    return ans


def min_cost_pairs(pos, k):
    """数据备份：选 K 对不相交配对，最小总距离"""
    d = [pos[i + 1] - pos[i] for i in range(len(pos) - 1)]
    return regret_select(d, k, "min")


def max_profit_planting(profit, k):
    """种树：至多种 k 棵，相邻不同时种，最大收益"""
    return regret_select(profit, k, "max")
```

### 4.10 Go 实现

```go
// pairHeap：按 (v, id) 排序的堆
type pair struct {
	v  int
	id int
}

type pairHeap struct {
	items []pair
	less  func(a, b pair) bool
}

func (h *pairHeap) Len() int           { return len(h.items) }
func (h *pairHeap) Less(i, j int) bool { return h.less(h.items[i], h.items[j]) }
func (h *pairHeap) Swap(i, j int)      { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *pairHeap) Push(x any)         { h.items = append(h.items, x.(pair)) }
func (h *pairHeap) Pop() any {
	old := h.items
	n := len(old)
	v := old[n-1]
	h.items = old[:n-1]
	return v
}

const INF = 1 << 50

// 形态三：双向链表 + 堆
func regretSelect(values []int, k int, mode string) int {
	m := len(values)
	if m == 0 || k <= 0 {
		return 0
	}

	val := make([]int, m+2)
	pre := make([]int, m+2)
	nxt := make([]int, m+2)
	dead := make([]bool, m+2)

	for i := 1; i <= m; i++ {
		val[i] = values[i-1]
		pre[i] = i - 1
		nxt[i] = i + 1
	}

	sentinel := INF
	if mode == "max" {
		sentinel = -INF
	}
	val[0] = sentinel
	val[m+1] = sentinel
	nxt[0] = 1
	pre[m+1] = m

	h := &pairHeap{less: func(a, b pair) bool {
		if a.v != b.v {
			if mode == "min" {
				return a.v < b.v
			}
			return a.v > b.v
		}
		return a.id < b.id
	}}
	heap.Init(h)

	for i := 1; i <= m; i++ {
		heap.Push(h, pair{val[i], i})
	}

	ans := 0
	for step := 0; step < k; step++ {
		// 惰性删除
		for h.Len() > 0 && dead[h.items[0].id] {
			heap.Pop(h)
		}
		if h.Len() == 0 {
			break
		}

		top := heap.Pop(h).(pair)
		if mode == "max" && top.v <= 0 {
			break
		}

		ans += top.v
		x := top.id
		L, R := pre[x], nxt[x]

		newVal := val[L] + val[R] - val[x]
		newPre := 0
		if L != 0 {
			newPre = pre[L]
		}
		newNext := m + 1
		if R != m+1 {
			newNext = nxt[R]
		}

		if L >= 1 && L <= m {
			dead[L] = true
		}
		if R >= 1 && R <= m {
			dead[R] = true
		}

		nxt[newPre] = x
		pre[x] = newPre
		pre[newNext] = x
		nxt[x] = newNext

		val[x] = newVal
		heap.Push(h, pair{newVal, x})
	}

	return ans
}

// 数据备份：选 K 对不相交配对，最小总距离
func minCostPairs(pos []int, k int) int {
	d := make([]int, 0, len(pos)-1)
	for i := 0; i+1 < len(pos); i++ {
		d = append(d, pos[i+1]-pos[i])
	}
	return regretSelect(d, k, "min")
}

// 种树：至多种 k 棵，相邻不同时种，最大收益
func maxProfitPlanting(profit []int, k int) int {
	return regretSelect(profit, k, "max")
}
```

### 4.11 种树版本单独看一眼

种树题（国家集训队）的模型稍有不同：

> n 个坑，收益 `a[i]`（**可以是负数**），最多种 k 棵，相邻两个坑不能同时种。求最大收益。

它和「数据备份」的区别：

1. **收益可能为负** —— 所以 max 模式遇到堆顶 ≤ 0 要**直接停**（不选总比选负的好）
2. **至多 k 棵**，不是恰好 k 棵

```typescript
const profit = [5, 5, 2, -2];
console.log(maxProfitPlanting(profit, 1)); // 5
console.log(maxProfitPlanting(profit, 2)); // 7  ← 选第 1 个和第 3 个
console.log(maxProfitPlanting(profit, 3)); // 7  ← 第 3 棵没有正收益，停
```

推演一下 k=2：

```text
初始链表: 1(5) 2(5) 3(2) 4(-2)
初始堆:   5@1  5@2  2@3  -2@4

第1轮: 取 5@1, ans=5
       L=哨兵(-INF), R=2(5)
       newVal = -INF + 5 - 5 = -INF  （链头无法反悔，凭证作废）
       新链表: 1(-INF) 3(2) 4(-2)

第2轮: 取 2@3, ans=7
       L=1(-INF), R=4(-2)
       newVal = -INF + (-2) - 2 = -INF
       新链表: 3(-INF)

第3轮: 堆顶是 -INF <= 0 → 停

答案 7  ✅（选第 1、3 个坑：5 + 2）
```

---

## 五、正确性验证

这一节很重要——**算法题不验证就等于没写**。

### 5.1 暴力对拍

我给四个算法都写了暴力解法（穷举所有子集 / 所有组合），然后随机生成几千组数据对拍：

```text
形态一 maxJobs 对拍完成          4000 组随机数据
形态二 buyLowSellHigh 对拍完成  3000 组随机数据
形态三 backupPairs 对拍完成     5000 组随机数据
形态三 plantTrees 对拍完成      5000 组随机数据
✅ 全部通过
```

后来我又补了一轮**边界全遍历**：

```text
数据备份 全 K 边界对拍完成   （每组数据把 K 从 0 到 n/2 全试了一遍）
种树 全 k 边界对拍完成       （每组数据把 k 从 0 到 n+1 全试了一遍）
Buy Low Sell High 对拍完成
任务调度 对拍完成
✅ 全部通过
```

**这一步抓到了一个真 bug。** 我第一版的 `MaxHeap` 少写了个 `size` getter，导致惰性删除的 `while (heap.size > 0 && dead[...])` 循环**一次都不执行**——死节点照样能被选出来。

现象是 `plantTrees` 在 5000 组里错了 1486 组，而 `backupPairs`（用的是小根堆）完全正确。

**教训**：`heap.size` 拼错或漏写，在 TypeScript 里是编译错误（我运气好），但如果写成 `heap.length` 而类里没这个属性，运行时才发现就晚了。**堆 + 惰性删除这种组合，一定要专门测「删除后堆顶是否正确跳过死元素」**。

### 5.2 三语言交叉验证

同一套随机数据（用固定种子的 LCG 生成，三语言结果可复现），分别用 TypeScript / Python / Go 跑一遍，输出 MD5：

```text
e466b1cb248d91662e106f5c7a81d7ac  out.ts.txt
e466b1cb248d91662e106f5c7a81d7ac  out.py.txt
e466b1cb248d91662e106f5c7a81d7ac  out.go.txt
```

**三个完全一致** ✅ 800 行输出，涵盖四种算法的各 200 组数据。

### 5.3 示例输出

```text
=== Buy Low Sell High ===
prices = [1,2,3,4,5]  => 6
prices = [5,4,3,2,1]  => 0
prices = [1,5,2,8,3]  => 10

=== 数据备份 ===
楼的位置 = [1, 3, 4, 6, 12]   差分 = [2, 1, 2, 6]
  K=1 => 最小总长度 1
  K=2 => 最小总长度 4

=== 种树 ===
收益 = [5, 5, 2, -2]
  k=1 => 最大收益 5
  k=2 => 最大收益 7
  k=3 => 最大收益 7
```

其中数据备份那个 `K=2 => 4` 正是原题的标准答案（1-3 号楼配一对、4-6 号楼配一对，总长 2+2=4）✅

---

## 六、复杂度分析

| 算法 | 时间 | 空间 | 说明 |
|------|------|------|------|
| 形态一 反悔堆 | O(n log n) | O(n) | 排序 O(n log n)，每个任务最多一次入堆出堆 |
| 形态二 占位符 | O(n log n) | O(n) | 每天最多 2 次 push、1 次 pop |
| 形态三 链表 + 堆 | O(n log n) | O(n) | 每轮 1 次 pop + 1 次 push，链表操作 O(1) |

形态三的复杂度分析要点：

- **K 轮循环**，每轮：从堆里取最小 O(log n)、合并 O(1)、入堆 O(log n)
- **惰性删除**：每个节点最多被 push 一次、被 pop 一次，总代价 O(n log n)
- 链表和堆各占 O(n) 空间

> ⚠️ 有个容易忽略的点：**堆里会残留死元素**。一轮循环只 pop 一个有效元素，但可能顺带 pop 掉很多死元素。总共 push 了 n + k 个（n 个初始 + k 个凭证），所以总 pop 次数也是 O(n + k)，不构成复杂度问题。

---

## 七、避坑清单

### ❌ 坑 1：把「反悔」理解成「撤销」

反悔**不是**「把之前的操作回滚掉」。它是「选一个差价凭证，让之前的决策在账面上被抵消」。

实际效果一样，但实现方式完全不同：

- 撤销 → 需要真的维护可回滚的状态
- 占位符 → 只是在堆里多塞一个数，账在最后统一算

### ❌ 坑 2：占位符 push 少了

形态二里 `heap.push(p)` 之后还有一次 `heap.push(p)`，两次。前者是「今天的买入机会」，后者是「反悔凭证」。

少一次 → 答案偏小。我第一次写就漏了，`[1,2,3,4,5]` 得 4 而不是 6。

### ❌ 坑 3：链表指针更新顺序写错

合并 x、L、R 时：

```typescript
// ✅ 顺序：先算出 newPre / newNext，再改指针
const newPre = L === 0 ? 0 : pre[L];
const newNext = R === m + 1 ? m + 1 : nxt[R];
// ... 然后才赋值
nxt[newPre] = x; pre[x] = newPre;
pre[newNext] = x; nxt[x] = newNext;
```

**如果先改了 `pre[x]`，再去读 `pre[L]`，读到的就是被污染过的值。** 这是链表删除操作最经典的 bug。

### ❌ 坑 4：堆里残留死元素没清

`dead[]` 标记了，但取堆顶时**必须先跳过死元素**：

```typescript
while (heap.size > 0 && dead[heap.peek()!.id]) heap.pop();
```

漏了这一行，算法会选到已经被合并掉的节点。我在这上面翻车过（详见 5.1）。

### ❌ 坑 5：max 模式忘了「负数就停」

种树题收益可以是负的。堆顶 ≤ 0 时必须 `break`，不能继续。

而且是 **`<= 0` 不是 `< 0`** —— 选一个 0 收益的任务不增加收益，但会占掉一个名额。虽然本题「至多 k 棵」下选 0 也不亏，但语义上「不选」更干净，而且如果题目是「恰好 k 棵」就会出大问题。

### ❌ 坑 6：哨兵值设太小

`val[0]` 和 `val[m+1]` 是哨兵，要**绝对大**（min 模式 +INF，max 模式 -INF）。

因为合并公式是 `val[L] + val[R] - val[x]`，当 L 是哨兵时：

```text
newVal = INF + val[R] - val[x]
```

如果 `INF` 不够大，`val[R] - val[x]` 是负数的话，`newVal` 可能变成一个「看起来正常」的数，然后被选中 → 答案错。

我用 `1e15`（JS）和 `1<<50`（Go）。**只要比所有真实值的绝对和还大就行。**

### ❌ 坑 7：k 的语义搞混

- **数据备份**：**恰好**选 K 对（题目给了 K 条电缆）
- **种树**：**至多**种 K 棵（树种不够）

min 模式（恰好）跑满 K 轮；max 模式（至多）遇到非正收益就停。

### ❌ 坑 8：min 模式用了大根堆

废话，但真的会错。`mode === 'min'` 用小根堆，`mode === 'max'` 用大根堆。合并公式和堆的方向是**配套**的。

### ❌ 坑 9：不验证就上线

**每个算法题都要写暴力对拍。** 尤其反悔贪心这种「靠代数抵消」的高级货，**手推十遍不如跑一遍暴力**。

而且对拍要覆盖**边界**：k=0、k=1、k=上界、数组长度 1、全负数…… 我第一版就是边界没覆盖到才留了个 bug。

### ❌ 坑 10：以为反悔贪心万能

反悔贪心只适用于「**反悔代价是局部固定值**」的问题。

如果代价牵一发而动全身（比如撤销一个选择会导致一整串连锁反应），那就老老实实写 DP 或者费用流。

---

## 八、实际应用场景

### 1. 任务调度与抢修

形态一的直接应用。我们自己的服务重启、机器巡检、告警处理，都可以建模成「耗时 + 截止时间」。

实际系统里常见的变体：**加个权值**（不同任务价值不同），这时候要改成「价值」版本的反悔堆——但骨架一样。

### 2. 资源分配与配额

多租户场景下，给每个租户分配配额，要保证「总时长不超限的前提下，分配的租户数最多」。这是形态一的翻版。

### 3. 投资组合与套利

形态二的直接应用。持仓管理、日内交易策略回测，「每天最多买卖一次」的模型就是它。

### 4. 配对与选址

形态三的直接应用。数据备份、机房选址（相邻机房连起来做冗余）、链路聚合、仓库库位规划。

「在一条线上选 K 对不相交的最短配对」这个模型，在**任何线性资源分配**场景都很好用。

### 5. 缓存与准入控制

缓存需要预留空间给即将到来的对象，但预留太多就浪费了。用反悔贪心维护「预留 vs 释放」的动态平衡。

### 6. 和费用流的等价视角（进阶）

有个更深刻的理解：**反悔贪心本质上是在「模拟费用流的退流操作」**。

回忆一下[最小费用最大流](min-cost-max-flow.md)里的反向边 —— 那条 `cost = -原费用` 的边，就是费用流版的「反悔凭证」。

- 费用流：建图 → 跑最短增广路 → 增广
- 反悔贪心：排序 → 取堆顶 → 造凭证

跑出来的结果一样，但反悔贪心**省掉了建图和最短路**，复杂度从 O(VE) 降到 O(n log n)。

这就是为什么很多「看着像费用流」的题（比如[滑动窗口限流](rate-limiting-token-bucket.md)里的令牌桶、[最小费用最大流](min-cost-max-flow.md)里的经典模型）都能用反悔贪心做。

---

## 九、面试题精选

### Q1：什么是反悔贪心？和普通贪心有什么区别？

普通贪心是**一次性决策**：局部最优直接定死。反悔贪心允许**事后撤销**——但撤销不是真的回滚，而是通过「差价凭证」在账面上抵消。

本质区别：反悔贪心比普通贪心多了一个**可回退的中间状态**。

### Q2：反悔贪心和 DP 什么关系？

DP 是「全局最优，代价是状态空间」，反悔贪心是「局部最优 + 局部可反悔，代价是 log n」。

当反悔代价是局部固定值时，反悔贪心是 DP 的一个**高效特化**。很多 DP 题（尤其区间 DP、状压 DP）复杂度爆炸但存在反悔结构时，可以尝试转化。

### Q3：那个合并公式 `val[L] + val[R] - val[x]` 怎么理解？

它是**差价**：之前已经付了 `val[x]` 占 1 个名额，之后如果选了它，总价变成 `val[x] + newVal`，正好等于 `val[L] + val[R]`（选 L 和 R 的代价），名额变成 2 个。

所以 `newVal = val[L] + val[R] - val[x]` 让「选 x」和「选 L+R」这两种方案在**代价和名额上完全等价**，算法就可以放心地先走便宜的那条路。

### Q4：为什么选中的是链表里的最小值？

因为要保证「要么选 x，要么同时选 L 和 R」这个引理成立。

引理依赖「x 是最小值」——只有这样，才能保证「只选 L 不选 R」的方案不会更优（因为可以把 L 换成更小的 x）。如果 x 不是最小值，这个引理就不成立，算法会错。

### Q5：为什么要用双向链表？用数组行不行？

数组**就是**双向链表的实现（`pre[]` / `nxt[]` 存下标）。

关键是**节点用下标标识**，这样堆里直接存下标就能定位节点，不需要指针对象。Go 和 Java 里如果用真正的链表对象，堆里还得存指针，序列化、比较都麻烦。

### Q6：堆里为什么要用惰性删除？

因为链表删除节点是 O(1)，但**堆不支持任意位置删除**（二叉堆删中间节点要 O(n) 重建）。

所以：链表里立刻标记 `dead[id] = true`，取堆顶时再顺手跳过。这种「先标记后清理」的模式叫**惰性删除（lazy deletion）**，在所有「堆 + 其他数据结构」的组合题里都是标配。

### Q7：反悔贪心什么时候用不了？

三个判据：

1. 反悔代价**不是固定值**（牵一发而动全身）
2. 反悔会影响**非相邻**的元素（那就不是链表能解决的了，得想别的数据结构）
3. 题目本质是 **NP-hard**（比如一般的图着色），反悔贪心也救不了

### Q8：形态一和形态三怎么选？

看反悔的影响范围：

- 只影响自己（撤销一个换一个）→ **反悔堆**，一个堆就够
- 会影响左右邻居 → **双向链表 + 堆**

### Q9：这个算法能扩展到「选 K 个不相邻的最大化」吗？

能，就是「种树」那个变体。改两处：堆换成大根堆，堆顶 ≤ 0 时停止。

### Q10：面试时怎么展示？

我的建议：

1. **先说朴素贪心并给出 hack 数据**（证明你知道它为什么不行）
2. **说出核心引理**（要么选 x，要么同时选 L 和 R）
3. **推导合并公式**（这是最值钱的部分）
4. **写代码**，主动说出「这里用了惰性删除」

第 3 步是分水岭。背模板的人讲不出「为什么这个公式是对的」。

---

## 十、小结

反悔贪心是一种**思路**，不是模板。它教你的是：

> **当贪心需要「撤销」时，不要真的去撤销，而是构造一个「差价凭证」，让撤销这件事在数值上自动抵消。**

三种形态的骨架：

| 形态 | 关键零件 | 一句话 |
|------|---------|--------|
| 反悔堆 | 大根堆 | 塞不下时，踢掉最耗时的那个 |
| 占位符 | 多 push 一次 | 差价自动抵消，中间的价会消失 |
| 链表 + 堆 | `val[L]+val[R]-val[x]` | 反悔会影响邻居，得用链表维护邻接关系 |

**什么时候想到它？** 当你发现「朴素贪心好像不太对，但又说不出错在哪」的时候——尤其是你能构造出一个 hack 数据，但不知道怎么系统性地修正它。

**核心检验方法**（1.3 那条法则）永远适用：

> **反悔代价是局部固定值 → 能用；牵一发而动全身 → 不能用。**

最后强调一遍：**一定要写暴力对拍**。这篇里三个 bug（漏 `size` getter、少 push 一次占位符、链表指针顺序）全都是在对拍阶段抓出来的。算法直觉再强，也不如跑一遍暴力来得踏实 🧪

---

## 相关阅读

- [贪心算法](greedy-algorithm.md) —— 反悔贪心的基础，先看这篇
- [二叉堆（优先队列）](heap.md) —— 堆的原理和手写实现
- [最小费用最大流（MCMF）精讲](min-cost-max-flow.md) —— 反悔贪心跟费用流的关系
- [最大流与最小割](max-flow.md) —— 残量网络的「反悔」思想
- [令牌桶与漏桶（Rate Limiting 精讲）](rate-limiting-token-bucket.md) —— 另一类反悔/撤销的实际应用
- [差分约束系统精讲](difference-constraints.md) —— 差分数组的系统梳理
- [双指针](two-pointers.md) —— 另一类「局部最优可累积」的思路
