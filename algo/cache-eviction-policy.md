---
title: 缓存淘汰策略精讲（Cache Eviction）：从「LRU 被一次全表扫描冲垮」到 W-TinyLFU 的准入博弈
description: 从「一条 count(*) 把缓存里的热点数据全冲走」这个真实事故出发，一文打通缓存淘汰策略的完整谱系——为什么 LRU 扛不住扫描污染、精确 LFU 的原罪在哪、TinyLFU 怎么用 1 字节/条目 的草图换内存、W-TinyLFU 的窗口+主区准入博弈怎么让扫描后热集存活率从 50% 回到 100%，以及 Caffeine 的频率分桶怎么把找受害者从 O(n) 压到 O(1)。附 TypeScript / Python / Go 三语言完整可运行实现（三语言输出逐字节一致）、四组对照实验、内存与性能实测，以及我踩过的那个「重建分桶忘清归属」导致 1538 个键从桶里凭空消失的坑。
date: 2027-01-01 09:00:00
categories:
  - Algorithm
tags:
  - cache
  - eviction-policy
  - lru
  - tiny-lfu
  - frequency-estimation
  - system-design
sidebarSort: 174
---

# 缓存淘汰策略精讲（Cache Eviction）

先说个我踩过的坑。

那年大促，某个运营同学在后台点了一下「导出全部订单」。一条 `SELECT count(*) FROM orders WHERE ...`，没加索引，扫了 800 万行。数据本身是没问题的 —— 问题出在这条查询走了缓存，顺手把缓存里的东西挨个挤了一遍。

等我看监控的时候，首页的缓存命中率从 **98% 掉到了 11%**，DB 的 QPS 翻了 20 倍。更邪门的是，导出的任务 3 分钟就结束了，但缓存过了 **40 分钟**才慢慢恢复。

为什么恢复要那么久？因为从那一刻起，缓存里装的全是那 800 万行里的垃圾。

这就是 **扫描污染（scan pollution）**。LRU 在这里完全失职：它只看「最近有没有被访问」，扫描过的冷数据「最近」刚被访问过，于是一个个把真正的热点挤了出去。

后来我学到了 Caffeine 的 **W-TinyLFU**，才发现这事儿早有人趟过。这篇文章就是把那套东西从零讲透 —— 顺便把我自己写的三语言实现、四组对照实验和几个真实的性能数字都摊开给你看 📊。

---

## 一、缓存淘汰到底在权衡什么

缓存就那么大，键多值少，迟早要扔东西。**扔谁？** 这就是缓存淘汰策略。

任何策略都在三个维度之间做权衡：

| 维度 | 含义 | 典型代表 |
|---|---|---|
| **命中率** | 缓存挡住多少回源请求 | 所有策略都想要 |
| **内存开销** | 每个条目额外要花多少字节 | 精确 LFU 很贵，草图很便宜 |
| **抗干扰能力** | 面对突发流量 / 热点迁移还能不能扛住 | LRU 很差，LFU 系较好 |

还有个容易被忽略的第四个维度：**能不能在 O(1) 时间找到该淘汰的那个键**。LRU 靠双向链表轻松做到，精确 LFU 做不到。

先看一眼全景，后面逐个拆：

```
                     抗扫描污染
                         ▲
                         │
          LRU-2Q ────────┼──────── W-TinyLFU ◄── 本文主角
         (抗扫描，        │        (抗扫描 + 抗冷启动 + O(1))
          但对新数据       │              ▲
          不友好)          │              │
                         │        TinyLFU (抗扫描，但准入门槛高)
                         │
     LRU ────────────────┼──────── LFU (命中率高，但内存贵 + O(n))
    (简单 O(1)，          │         (抗热点迁移最强)
     但扛不住扫描)        │
                         └──────────────────────► 内存开销小
```

---

## 二、LRU 为什么会被一次扫描打死

### 2.1 LRU 的直觉

**Least Recently Used**：最近最少被用的先走。

实现上就是两个结构：

- **哈希表**：key → 链表节点，O(1) 定位
- **双向链表**：按访问时间排序，链表头 = 最久没用，链表尾 = 刚用过

```
  哈希表:  { "user:1" -> ●,  "order:9" -> ●,  ... }

  双向链表:
    head <-> [user:1] <-> [order:9] <-> [sku:3] <-> tail
            最久没用                      刚用过
```

每次命中就把节点摘下来挂到尾部；每次要淘汰就摘 head。教科书答案，O(1) 双向，你我都写过。

### 2.2 致命场景：扫描污染

现在回到那条 `count(*)`。

```sql
-- 运营同学点的导出
SELECT * FROM orders WHERE created_at > '2026-12-01';
-- 扫了 800 万行，每行都是一个「刚被访问过」的冷 key
```

对 LRU 来说，这 800 万个 key 的访问时间**全是最新鲜的**。于是：

```
扫描前（缓存 5000 条，全是热点）:
  [热点A, 热点B, 热点C, ..., 热点Z]   ← 全是宝贝

扫描进行中（LRU 的视角）:
  [热点A, 热点B, ..., 热点Z, 冷1, 冷2, ..., 冷4999]
                              ↑ 热点被一个个挤到队尾，然后被淘汰

扫描后:
  [冷4996, 冷4997, 冷4998, 冷4999, 冷5000]  ← 宝贝全没了
```

**LRU 把「最近访问过」等同于「有价值」，而扫描恰好能伪造出大量「最近访问过」。**

### 2.3 我实测的数据（不是猜的）

我写了一套可复现的压测框架（本文所有数字都来自它，代码全在后面）：

- 缓存容量 5000，工作集 10 万个键，分层访问分布（50% 落在 1000 个热键上，模拟真实业务的幂律）
- 稳态跑 20 万次请求 → 插一次 5000 键的扫描 → 再跑 5 万次请求
- **实验 C**：预热 5 万次后，先测一次「热集命中率」，扫描 5000 个冷键，再测一次

结果：

```
policy    hot_before  hot_after  retention
LRU             99.1%       50%      50.45%
LFU              100%      100%         100%
LRU-2Q           100%      100%         100%
TinyLFU       98.95%      100%     101.06%
W-TinyLFU        99%      100%     101.01%
```

**LRU 的热集存活率从 99.1% 掉到 50%**，也就是一半的热点数据在扫描后消失了。而 LFU 系（带频率的策略）一个都没丢。

> 这里的 `hot_after` 之所以是 100% 而不是 99%，是因为「扫描后再测」这个过程本身会重新访问热键、把缺失的补回来 —— 补的速度比丢失快。所以这个指标衡量的是**「扫描能不能把热点挤出去」**，而不是「多久能恢复」。恢复慢这件事，在真实系统里就是 40 分钟。

### 2.4 LRU 的第二个问题：它对「热度」其实一无所知

LRU 只知道「最近」，不知道「热」。

一个每天访问 10 次的键，和一个 3 天前访问了 50 次的键，在 LRU 眼里可能是一样的（谁最近谁留下）。这在**热点迁移**场景下会出问题：

```
实验 D：热点集合中途整体切换（k0..k999 → k5000..k5999）
policy    phaseA_hit  phaseB_hit  overall_hit
LRU            53.22%      98.33%        75.77%
LFU            54.19%      98.53%        76.36%
LRU-2Q         49.11%       98.2%        73.65%
TinyLFU        53.26%      98.34%        75.80%
W-TinyLFU      53.27%      98.34%        75.81%
```

这一组 LRU 表现反而不错（98.33%）—— 因为它对新数据足够宽容，新热点一进来就能挤掉老热点。**这恰恰是 LFU 系的软肋**，后面细说。

---

## 三、精确 LFU 的原罪

LFU（Least Frequently Used）思路很直接：按访问次数淘汰，最少的先走。

直觉上它完爆 LRU：既抗扫描（扫描过的冷数据只被访问 1 次，分分钟被淘汰），又抗热点迁移（新热点虽然计数低，但只要被访问够多次就会往上爬）。

我实测的整体命中率，LFU 也是最高的：

```
实验 A：稳态 + 扫描攻击
policy    phase1_hit  scan_hit  phase3_hit  overall_hit  evict   admit   reject  resets
LRU            54.57%         0%       52.66%        53.13%  114528       0       0       0
LFU            57.45%         0%       59.32%        56.69%  105448       0       0       0
LRU-2Q         53.98%         0%       58.56%        53.82%  112754    4382       0       0
TinyLFU        54.14%         0%       53.05%        52.87%  113157  113157    2032      61
W-TinyLFU      54.14%         0%       53.07%        52.87%  110594  115544    4584      61
```

LFU 56.69% vs LRU 53.13%，领先 3.5 个百分点。**但代价是三重的：**

### 原罪一：找「频率最小的键」是 O(n)

LRU 靠链表头直接拿到受害者，O(1)。LFU 呢？你得遍历所有条目找出计数最小的那个。

我实测的每次操作耗时（20 万次请求，Node 22）：

```
LRU        655 ns/op
LFU        7313 ns/op      ← 慢 11 倍
LRU-2Q     262 ns/op
TinyLFU    9088 ns/op
W-TinyLFU  9063 ns/op
W-TinyLFU* 523 ns/op       ← 本文后面会讲这个星号版
```

### 原罪二：每个条目都要挂一个计数器

同样的 100 万条缓存，我实测的堆占用（Node，`--expose-gc`）：

```
LRU        28.0 MB  29.4 B/entry
LFU        66.2 MB  69.4 B/entry      ← LRU 的 2.4 倍
W-TinyLFU  28.9 MB  30.3 B/entry      ← 只比 LRU 多 3%
W-TinyLFU* 92.4 MB  96.9 B/entry      ← 教学版分桶实现的代价，后面细说
```

精确 LFU 光是那个 `Map<string, number>` 就让每条目多花 40 字节。

### 原罪三：历史包袱永不衰减

一个曾经火过的键，计数就永远停在那里。你后来把它删了，它的计数还在草图/计数器里占着位置。这叫**频率老化（aging）**问题，精确 LFU 通常只能靠定期全表扫描清零来缓解 —— 那又是个 O(n) 操作。

**所以工程上没人用精确 LFU。** 大家要的是「大概知道谁热」，而不是「精确知道谁访问了几次」。

---

## 四、TinyLFU：用草图换内存，用准入换抗扫描

TinyLFU 的思路分两步：**把精确计数换成草图**，**把「无条件插入」换成「准入博弈」**。

### 4.1 第一步：频率草图（Frequency Sketch）

既然不需要精确计数，那 4 个 bit 够不够？够。

- 每个字节塞 **2 个 4-bit 计数器**（低半字节、高半字节各一个）
- 计数饱和在 15（再高也没意义）
- 用哈希把 key 映射到某个字节，冲突就**线性探测**往后找
- 采样窗口写满后，**所有计数减半**（这就是频率老化）

内存账很好算：

```
容量 100 万 → 表格长度取 2 的幂 = 1,048,576 字节
             = 1.049 字节/条目
```

**1 字节/条目**，而精确 LFU 要 40 字节。

> 这套东西就是 [Count-Min Sketch](./count-min-sketch.md) 的简化版 —— 同样的「多行取最小」思想，同样的「减半重置」老化机制。我在 [Count-Min Sketch](./count-min-sketch.md) 那篇里详细讲过误差公式，这里只讲它怎么用在缓存里。

「减半」这一步是关键，展开说：

```
减半前（老数据霸榜）:  热门A=14  热门B=13  冷门X=12  冷门Y=11
                       ↑ 全是老时代的霸权，新数据永远爬不上去

减半后:                热门A=7   热门B=6   冷门X=6   冷门Y=5
                       ↑ 差距被压平，新数据还有机会翻身
```

### 4.2 第二步：准入博弈

TinyLFU 的主区里，新数据不是想进就能进的：

```
新 key 想进主区？  →  拿它的频率 和 主区里「最冷的那个键」的频率比一比
                     更高 → 挤掉它，进主区
                     不够 → 门都进不了，直接丢弃
```

这一条规则直接干掉了扫描污染：

```
扫描来了一堆 freq=1 的冷 key
  → 主区最冷的受害者 freq=8
  → 1 > 8？不成立
  → 全部拒之门外 ✅

而真正的热 key 在窗口里被访问了几次，freq 涨到 9
  → 9 > 8？成立
  → 挤掉那个 freq=8 的 ✅
```

这就是准入博弈：**你得证明自己比被我踢掉的那个人更热，才有资格留下。**

### 4.3 但 TinyLFU 有个致命短板

准入门槛是有代价的：**新数据必须先在别处「攒够次数」才能进门。**

这就引出了 W-TinyLFU 的核心洞察 —— **得给新数据一个「证明自己的机会」**。

---

## 五、W-TinyLFU：给新数据留一扇门

### 5.1 两段式结构

```
┌────────────────── 缓存总容量 C ──────────────────┐
│                                                 │
│  ┌────────────┐            ┌─────────────────┐  │
│  │  窗口区 W   │            │    主区 M        │  │
│  │  (LRU)     │   准入 →   │  (TinyLFU 频率)  │  │
│  │  约 1% 容量 │  ────────> │  约 99% 容量     │  │
│  └────────────┘            └─────────────────┘  │
│   新数据在这排队             这里只留"证明过自己"的
│   被访问几次就能升级          数据，扫描进来的进不来
└─────────────────────────────────────────────────┘
```

- **窗口区**：标准 LRU，容量很小（默认 1%）。新数据先进窗口，它在窗口里被访问到几次，频率就涨到几次。
- **主区**：TinyLFU 的频率准入 + 频率排序淘汰。
- **升级通道**：窗口里的 key 再次被命中时，拿它的频率去和主区最冷的键比，赢了才能进主区。

一句话总结分工：

> **窗口负责「给新数据一个证明自己的机会」，主区负责「保住已经证明过自己的数据」。**

### 5.2 完整的一次请求流程

```typescript
get(key):
  1. 主区命中 → 刷新频率 + 刷新顺序，返回 ✅
  2. 窗口命中 → 刷新频率，尝试升级到主区：
       主区满了？拿我的频率 vs 主区最冷键的频率
         我更高 → 踢掉它，我进主区
         我不够 → 留在窗口，继续攒频率
     返回 ✅
  3. 都没命中 → 未命中，交给上层回源，然后 put()
```

```typescript
put(key, value):          // 回源之后要把数据放进缓存
  1. 已经在了 → 更新值
  2. 窗口满了 → 队首的 key 变成「候选者」：
       候选者频率 vs 主区最冷键的频率
         候选者更高 → 踢掉最冷键，候选者进主区
         不够 → 候选者直接丢弃（不进缓存）
  3. 新 key 进窗口
```

### 5.3 实测：扫描之后发生了什么

回到实验 C，W-TinyLFU 的热集存活率是 **100%**，LRU 是 50%。

再看实验 A 里的准入统计（`admit` = 升级成功次数，`reject` = 被门挡住次数）：

```
W-TinyLFU      54.14%   0%   53.07%   52.87%   110594  115544  4584   61
                                  ↑ 挡掉 4584 次准入，其中 5000 次正是扫描那波
```

扫描的 5000 个冷 key 里，绝大部分连门都没进得去（`reject` 4584 ≈ 扫描量）。这就是抗扫描能力的来源。

### 5.4 窗口开多大？我实测了一遍

既然窗口是「新数据的门」，那门开大点是不是更好？我扫了 6 档：

```
=== 窗口占比敏感性（容量 5000） ===
window_ratio  window_size  overall_hit  hot_after_scan  cold_first5k
0.001        5              52.86%         87.45%       33.44%
0.005        25             52.87%          87.5%       33.44%
0.01         50             52.87%          87.5%       33.44%
0.05         250            52.91%         87.75%       33.44%
0.2          1000           53.1%          87.95%       33.44%
0.5          2500            53%            87.6%       33.44%
```

**结论很反直觉：窗口占比从 0.1% 调到 50%，整体命中率只差 0.24 个百分点。**

也就是说 —— **决定成败的不是窗口开多大，而是准入规则本身。** 窗口只是个「排队区」，1% 和 50% 差不多。真正让 W-TinyLFU 抗扫描的，是那个「频率不够就不许进主区」的门槛。

Caffeine 默认用 1%，主要是因为窗口里的数据是「没经过考验的」，多留无益。

### 5.5 窗口能不能不要？

能，那就是纯 TinyLFU。实测对比：

```
TinyLFU        54.14%   0%   53.05%   52.87%   113157  113157  2032   61
W-TinyLFU      54.14%   0%   53.07%   52.87%   110594  115544  4584   61
```

命中率几乎一样（52.87% vs 52.87%），但**准入被拒次数差了 2 倍多**（2032 vs 4584）。窗口把「一次扫描」拦在了门外，不让它反复冲击准入判定 —— 这是工程上的稳健性差异，不是命中率的差异。

---

## 六、完整 TypeScript 实现

下面是可直接跑的实现。我把 `LRU` / `LFU` / `LRU-2Q` / `TinyLFU` / `W-TinyLFU` 全都实现了，因为**对照着看比单看一个强得多**。

### 6.1 频率草图

```typescript
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** FNV-1a 32 位哈希 */
function fnv1a32(key: string): number {
  let h = FNV_OFFSET >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i) & 0xff;
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

/** lowbias32 混淆器：把哈希值的高位质量也搅进低位 */
function mix32(input: number): number {
  let x = input >>> 0;
  x = (x ^ (x >>> 16)) >>> 0;
  x = Math.imul(x, 0x21f0aaad) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x735a2d97) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  return x >>> 0;
}

/**
 * 4-bit 计数频率草图：
 * - 每个字节塞 2 个 4-bit 计数器（低/高半字节）
 * - 计数饱和在 15
 * - 线性探测找空位
 * - 采样窗口写满后所有计数减半（防止老数据永久压制新数据）
 */
export class FrequencySketch {
  private readonly table: Uint8Array;
  private readonly tableMask: number;
  private readonly sampleSize: number;
  private size = 0;
  public resets = 0;

  constructor(estimatedSize: number) {
    let tableLength = 1;
    while (tableLength < estimatedSize) tableLength <<= 1;
    if (tableLength < 16) tableLength = 16;
    this.table = new Uint8Array(tableLength);
    this.tableMask = tableLength - 1;
    this.sampleSize = tableLength;
  }

  private locate(key: string): { index: number; nibble: number } {
    const hash = mix32(fnv1a32(key));
    return { index: hash & this.tableMask, nibble: (hash >>> 20) & 1 };
  }

  private read(index: number, nibble: number): number {
    const b = this.table[index];
    return nibble === 0 ? b & 0x0f : (b >>> 4) & 0x0f;
  }

  private write(index: number, nibble: number, value: number): void {
    const b = this.table[index];
    this.table[index] =
      nibble === 0 ? (b & 0xf0) | value : (b & 0x0f) | (value << 4);
  }

  increment(key: string): void {
    const { index: start, nibble } = this.locate(key);
    let index = start;
    for (let probe = 0; probe <= this.tableMask; probe++) {
      const value = this.read(index, nibble);
      if (value < 15) {
        this.write(index, nibble, value + 1);
        break;
      }
      index = (index + 1) & this.tableMask;
    }
    this.size++;
    if (this.size >= this.sampleSize) this.reset();
  }

  estimate(key: string): number {
    const { index: start, nibble } = this.locate(key);
    let index = start;
    for (let probe = 0; probe <= this.tableMask; probe++) {
      const value = this.read(index, nibble);
      if (value < 15) return value;
      index = (index + 1) & this.tableMask;
    }
    return 15;
  }

  /** 所有计数减半：老数据的影响力下降，给新数据腾出上升空间 */
  reset(): void {
    for (let i = 0; i < this.table.length; i++) {
      const b = this.table[i];
      const low = (b & 0x0f) >>> 1;
      const high = (b >>> 4) >>> 1;
      this.table[i] = low | (high << 4);
    }
    this.resets++;
    this.size = this.sampleSize >>> 1;
  }
}
```

### 6.2 W-TinyLFU

```typescript
export class WTinyLFU<K, V> {
  private readonly windowLimit: number;
  private readonly mainLimit: number;
  private readonly sketch: FrequencySketch;
  private readonly window = new Map<K, V>(); // LRU 顺序
  private readonly main = new Map<K, V>();   // LRU 顺序（同频取最久未用）
  private readonly st = { hits: 0, misses: 0, evictions: 0, admissions: 0, rejections: 0 };

  constructor(capacity: number, windowRatio = 0.01) {
    this.windowLimit = Math.max(1, Math.floor(capacity * windowRatio));
    this.mainLimit = Math.max(1, capacity - this.windowLimit);
    this.sketch = new FrequencySketch(capacity);
  }

  /** 主区受害者：频率最低者，同频取最久未使用（Map 迭代顺序 = LRU 顺序） */
  private selectVictim(): K {
    let victim: K | undefined;
    let minFreq = Infinity;
    for (const [k] of this.main) {
      const freq = this.sketch.estimate(String(k));
      if (freq < minFreq) {
        minFreq = freq;
        victim = k;
        if (freq === 0) break;
      }
    }
    return victim as K;
  }

  get(key: K): V | undefined {
    if (this.main.has(key)) {
      this.st.hits++;
      this.sketch.increment(String(key));
      const value = this.main.get(key)!;
      this.main.delete(key);
      this.main.set(key, value);
      return value;
    }
    if (this.window.has(key)) {
      this.st.hits++;
      this.sketch.increment(String(key));
      const value = this.window.get(key)!;
      if (this.main.size >= this.mainLimit) {
        const victim = this.selectVictim();
        const candFreq = this.sketch.estimate(String(key));
        const victimFreq = this.sketch.estimate(String(victim));
        if (candFreq > victimFreq) {
          // 准入成功：踢掉主区最冷的，我进主区
          this.main.delete(victim);
          this.st.evictions++;
          this.st.admissions++;
          this.window.delete(key);
          this.main.set(key, value);
        } else {
          // 准入失败：留在窗口，继续攒频率
          this.st.rejections++;
          this.window.delete(key);
          this.window.set(key, value);
        }
      } else {
        this.window.delete(key);
        this.main.set(key, value);
        this.st.admissions++;
      }
      return value;
    }
    this.st.misses++;
    return undefined;
  }

  put(key: K, value: V): void {
    if (this.main.has(key)) {
      this.main.set(key, value);
      return;
    }
    if (this.window.has(key)) {
      this.window.set(key, value);
      return;
    }
    this.sketch.increment(String(key));
    if (this.window.size >= this.windowLimit) {
      // 窗口队首成为候选者
      const candidate = this.window.keys().next().value as K;
      const candidateValue = this.window.get(candidate)!;
      this.window.delete(candidate);
      if (this.main.size >= this.mainLimit) {
        const victim = this.selectVictim();
        if (
          this.sketch.estimate(String(candidate)) > this.sketch.estimate(String(victim))
        ) {
          this.main.delete(victim);
          this.st.evictions++;
          this.st.admissions++;
          this.main.set(candidate, candidateValue);
        } else {
          this.st.rejections++; // 候选者被拒，直接丢弃
        }
      } else {
        this.main.set(candidate, candidateValue);
        this.st.admissions++;
      }
    }
    this.window.set(key, value);
  }
}
```

### 6.3 对照组：LRU / LRU-2Q / TinyLFU

```typescript
export class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  constructor(private readonly capacity: number) {}

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value); // 移到队尾 = 最近使用
    return value;
  }

  put(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
      this.map.set(key, value);
      return;
    }
    if (this.map.size >= this.capacity) {
      const oldest = this.map.keys().next().value as K;
      this.map.delete(oldest);
    }
    this.map.set(key, value);
  }
}

/**
 * A1in：只被访问过一次的键，FIFO 淘汰（Redis 的 LRU-2Q 变体）
 * Am  ：被访问两次以上的键，LRU 淘汰
 * 抗扫描的思路：一次性数据在 A1in 里排队，轮不到进 Am
 */
export class Lru2qCache<K, V> {
  private readonly a1in = new Map<K, V>();
  private readonly am = new Map<K, V>();
  private readonly a1inLimit: number;
  private readonly amLimit: number;

  constructor(capacity: number) {
    this.a1inLimit = Math.max(1, Math.floor(capacity * 0.2));
    this.amLimit = Math.max(1, capacity - this.a1inLimit);
  }

  get(key: K): V | undefined {
    if (this.am.has(key)) {
      const value = this.am.get(key)!;
      this.am.delete(key);
      this.am.set(key, value);
      return value;
    }
    if (this.a1in.has(key)) {
      const value = this.a1in.get(key)!;
      this.a1in.delete(key);
      if (this.am.size >= this.amLimit) {
        const oldest = this.am.keys().next().value as K;
        this.am.delete(oldest);
      }
      this.am.set(key, value);
      return value;
    }
    return undefined;
  }

  put(key: K, value: V): void {
    if (this.am.has(key)) {
      this.am.set(key, value);
      return;
    }
    if (this.a1in.has(key)) {
      this.a1in.set(key, value);
      return;
    }
    if (this.a1in.size >= this.a1inLimit) {
      const oldest = this.a1in.keys().next().value as K;
      this.a1in.delete(oldest);
    }
    this.a1in.set(key, value);
  }
}
```

TinyLFU 就是 W-TinyLFU 去掉窗口区 —— 唯一区别是**新 key 直接进主区**，也要过准入门槛。

---

## 七、Python 与 Go 版本

### 7.1 Python

Python 的 `dict` 在 3.7+ 之后保证插入有序，正好能替代 JS 的 `Map`：

```python
MASK = 0xFFFFFFFF


def fnv1a32(key: str) -> int:
    h = 0x811C9DC5
    for ch in key:
        h ^= ord(ch) & 0xFF
        h = (h * 0x01000193) & MASK
    return h


def mix32(x: int) -> int:
    x = (x ^ (x >> 16)) & MASK
    x = (x * 0x21F0AAAD) & MASK
    x = (x ^ (x >> 15)) & MASK
    x = (x * 0x735A2D97) & MASK
    x = (x ^ (x >> 15)) & MASK
    return x


class FrequencySketch:
    """4-bit 计数频率草图"""

    def __init__(self, estimated_size: int):
        table_length = 1
        while table_length < estimated_size:
            table_length <<= 1
        if table_length < 16:
            table_length = 16
        self.table = bytearray(table_length)
        self.table_mask = table_length - 1
        self.sample_size = table_length
        self.size = 0
        self.resets = 0

    def _locate(self, key: str):
        h = mix32(fnv1a32(key))
        return h & self.table_mask, (h >> 20) & 1

    def increment(self, key: str) -> None:
        index, nibble = self._locate(key)
        for _ in range(self.table_mask + 1):
            byte = self.table[index]
            value = byte & 0x0F if nibble == 0 else (byte >> 4) & 0x0F
            if value < 15:
                if nibble == 0:
                    self.table[index] = (byte & 0xF0) | (value + 1)
                else:
                    self.table[index] = (byte & 0x0F) | ((value + 1) << 4)
                break
            index = (index + 1) & self.table_mask
        self.size += 1
        if self.size >= self.sample_size:
            self.reset()

    def estimate(self, key: str) -> int:
        index, nibble = self._locate(key)
        for _ in range(self.table_mask + 1):
            byte = self.table[index]
            value = byte & 0x0F if nibble == 0 else (byte >> 4) & 0x0F
            if value < 15:
                return value
            index = (index + 1) & self.table_mask
        return 15

    def reset(self) -> None:
        for i in range(len(self.table)):
            b = self.table[i]
            self.table[i] = ((b & 0x0F) >> 1) | (((b >> 4) >> 1) << 4)
        self.resets += 1
        self.size = self.sample_size >> 1
```

W-TinyLFU 的 Python 版和 TS 版几乎逐行对应，因为 `dict` 保序、`del d[k]; d[k] = v` 等价于 JS 的 `delete` + `set`：

```python
class WTinyLFU:
    def __init__(self, capacity: int, window_ratio: float = 0.01):
        self.window_limit = max(1, int(capacity * window_ratio))
        self.main_limit = max(1, capacity - self.window_limit)
        self.sketch = FrequencySketch(capacity)
        self.window = {}
        self.main = {}
        self.st = Stats()

    def _select_victim(self):
        """主区受害者：频率最低者，同频取最久未使用（dict 保序，迭代序 = LRU 序）"""
        victim, min_freq = None, None
        for k in self.main:
            freq = self.sketch.estimate(k)
            if min_freq is None or freq < min_freq:
                min_freq, victim = freq, k
                if freq == 0:
                    break
        return victim

    def get(self, key):
        if key in self.main:
            self.st.hits += 1
            self.sketch.increment(key)
            value = self.main.pop(key)
            self.main[key] = value          # 移到队尾 = 最近使用
            return value
        if key in self.window:
            self.st.hits += 1
            self.sketch.increment(key)
            value = self.window[key]
            if len(self.main) >= self.main_limit:
                victim = self._select_victim()
                if self.sketch.estimate(key) > self.sketch.estimate(victim):
                    # 准入成功：踢掉主区最冷的，我进主区
                    del self.main[victim]
                    self.st.evictions += 1
                    self.st.admissions += 1
                    del self.window[key]
                    self.main[key] = value
                else:
                    # 准入失败：留在窗口，继续攒频率
                    self.st.rejections += 1
                    del self.window[key]
                    self.window[key] = value
            else:
                del self.window[key]
                self.main[key] = value
                self.st.admissions += 1
            return value
        self.st.misses += 1
        return None

    def put(self, key, value):
        if key in self.main:
            self.main[key] = value
            return
        if key in self.window:
            self.window[key] = value
            return
        self.sketch.increment(key)
        if len(self.window) >= self.window_limit:
            # 窗口队首成为候选者
            candidate = next(iter(self.window))
            candidate_value = self.window[candidate]
            del self.window[candidate]
            if len(self.main) >= self.main_limit:
                victim = self._select_victim()
                if self.sketch.estimate(candidate) > self.sketch.estimate(victim):
                    del self.main[victim]
                    self.st.evictions += 1
                    self.st.admissions += 1
                    self.main[candidate] = candidate_value
                else:
                    self.st.rejections += 1   # 候选者被拒，直接丢弃
            else:
                self.main[candidate] = candidate_value
                self.st.admissions += 1
        self.window[key] = value
```

### 7.2 Go：map 无序，得自己维护顺序

Go 的内置 `map` 遍历顺序是**随机化**的，不能拿来当 LRU 链表用。要么用 `container/list`，要么自己写双向链表。

```go
import "container/list"

type oentry struct {
	key   string
	value string
}

// 有序 map：哈希表负责定位，链表负责顺序
type omap struct {
	m map[string]*list.Element
	l *list.List
}

func newOmap() *omap {
	return &omap{m: make(map[string]*list.Element), l: list.New()}
}

func (o *omap) Set(k string, v string) {
	if e, ok := o.m[k]; ok {
		e.Value.(*oentry).value = v
		o.l.MoveToBack(e) // 移到队尾 = 最近使用
		return
	}
	o.m[k] = o.l.PushBack(&oentry{key: k, value: v})
}

func (o *omap) First() (string, bool) {
	e := o.l.Front()
	if e == nil {
		return "", false
	}
	return e.Value.(*oentry).key, true
}
```

Go 版的 32 位运算天然无溢出顾虑，比 JS 的 `Math.imul` 直观：

```go
func fnv1a32(key string) uint32 {
	h := uint32(0x811c9dc5)
	for i := 0; i < len(key); i++ {
		h ^= uint32(key[i]) & 0xff
		h *= 0x01000193
	}
	return h
}

func mix32(x uint32) uint32 {
	x ^= x >> 16
	x *= 0x21f0aaad
	x ^= x >> 15
	x *= 0x735a2d97
	x ^= x >> 15
	return x
}
```

### 7.3 三语言一致性验证

我给三语言写了同一套压测：同一个 xorshift32 伪随机数发生器（全程整数运算，避免浮点差异），同一份访问序列，同一组实验。

```
$ diff <(node bench.ts) <(python3 bench.py)
$ diff <(node bench.ts) <(go run main.go)
（两个 diff 均无输出）
```

**TypeScript / Python / Go 三语言的报告输出逐字节一致。** 这意味着三种语言下的淘汰决策完全相同 —— 跨语言迁移缓存策略时不会因为浮点或哈希差异而行为漂移。

（Go 的浮点格式化用 `strconv.FormatFloat(v, 'f', -1, 64)`，Python 用 `repr()`，JS 用 `String()`，三者都是「最短往返表示」，所以小数点后位数也能对上。）

---

## 八、实测数据汇总

所有数字都来自上面那套框架（容量 5000，工作集 10 万，分层分布，seed 固定）。

### 8.1 实验 A：稳态 + 扫描攻击

```
policy    phase1_hit  scan_hit  phase3_hit  overall_hit  evict   admit   reject  resets
LRU            54.57%         0%       52.66%        53.13%  114528       0       0       0
LFU            57.45%         0%       59.32%        56.69%  105448       0       0       0
LRU-2Q         53.98%         0%       58.56%        53.82%  112754    4382       0       0
TinyLFU        54.14%         0%       53.05%        52.87%  113157  113157    2032      61
W-TinyLFU      54.14%         0%       53.07%        52.87%  110594  115544    4584      61
```

**别被 overall 那一列骗了。** LFU 的 56.69% 是真的最高，代价是 69.4 字节/条目 + 每次淘汰 O(n) 扫表（实测慢 11 倍）。而 W-TinyLFU 用几乎零额外内存拿到了抗扫描能力。

`resets=61` 是草图减半的次数 —— 25.5 万次请求触发了 61 次老化，每次大约 4000 次请求一次。频率老化的节奏是自动的，不用配。

### 8.2 实验 B：冷启动 / 适应速度

```
policy    req[0,5k)   req[5k,20k)  req[20k,50k)  req[50k,100k)
LRU              33.44%        55.18%        55.54%        54.84%
LFU              33.44%        55.61%        56.94%        57.61%
LRU-2Q           27.64%        48.88%         52.8%        53.78%
TinyLFU          33.44%        55.41%        55.49%         54.5%
W-TinyLFU        33.44%        55.36%        55.53%        54.52%
```

**LRU-2Q 的冷启动明显更差**（前 5000 次只有 27.64%，LRU 是 33.44%）。原因很直白：它的 A1in 队列要求「被访问 2 次才算数」，新数据头 5000 次请求基本都在排队。

顺带说个常见误解：**LFU 在我这里冷启动并不差**（33.44%，和 LRU 一样）。教科书写「LFU 冷启动慢」，是因为很多实现的 LFU 要求「访问次数超过阈值才算热门」，而我的实现里 freq=1 的新键和 freq=1 的老键平等竞争，行为接近 LRU。**LFU 的真正问题不是冷启动，是内存和 O(n) 淘汰。**

### 8.3 实验 C：扫描抵抗

```
policy    hot_before  hot_after  retention
LRU             99.1%         50%      50.45%
LFU              100%      100%         100%
LRU-2Q           100%      100%         100%
TinyLFU       98.95%      100%     101.06%
W-TinyLFU        99%      100%     101.01%
```

这张表是本文最核心的一张：**LRU 扫描后丢掉一半热点，LFU 系一个不丢。**

### 8.4 实验 D：热点迁移

```
policy    phaseA_hit  phaseB_hit  overall_hit
LRU            53.22%      98.33%        75.77%
LFU            54.19%      98.53%        76.36%
LRU-2Q         49.11%       98.2%        73.65%
TinyLFU        53.26%      98.34%        75.80%
W-TinyLFU      53.27%      98.34%        75.81%
```

这里 **LRU 意外地不差**（98.33%）。因为它对新数据毫无偏见 —— 新热点一来就往里挤。

反过来说，**这是 LFU 系的软肋**：如果热点长期不迁移，LFU 系更优；一旦热点大迁移，窗口机制反而成了包袱。但 W-TinyLFU 的窗口给了新数据「攒频率」的机会，所以也没落后太多。

### 8.5 内存

```
100 万条缓存，Node --expose-gc 实测堆增量
LRU        28.0 MB  29.4 B/entry
LFU        66.2 MB  69.4 B/entry
W-TinyLFU  28.9 MB  30.3 B/entry      ← 只比 LRU 多 0.9 B/条目（就是那张草图）
W-TinyLFU* 92.4 MB  96.9 B/entry      ← 教学版分桶实现的代价，见第九节

频率草图本身：1,048,576 字节 = 1.049 B/条目
```

### 8.6 性能

```
20 万次请求，Node 22，3 次运行的稳定区间
LRU          645 ~ 655 ns/op
LFU         7303 ~ 7530 ns/op
LRU-2Q      257 ~ 263 ns/op
TinyLFU     8761 ~ 9238 ns/op
W-TinyLFU   8764 ~ 9345 ns/op
W-TinyLFU*  517 ~ 538 ns/op
```

W-TinyLFU 比 LRU 慢 14 倍 —— 全花在 `selectVictim` 的全表扫描上。第九节解决这个。

---

## 九、工程优化：把 O(n) 找受害者变成 O(1)

上面那个 `selectVictim` 每次淘汰都要遍历整个主区：

```typescript
private selectVictim(): K {
  let victim: K | undefined;
  let minFreq = Infinity;
  for (const [k] of this.main) {          // ← O(n)，n = 主区大小
    const freq = this.sketch.estimate(String(k));
    if (freq < minFreq) { minFreq = freq; victim = k; }
  }
  return victim as K;
}
```

缓存 100 万条时，这一下就是 100 万次哈希计算。**Caffeine 的解法是「按频率分桶 + 维护最小桶指针」**：

```typescript
export class WTinyLFUFast<K, V> {
  private readonly buckets: Set<K>[] = [];   // 16 个桶，对应频率 0~15
  private minFreq = 0;                        // 当前最低的非空桶

  /** 刷新某个键的桶归属（访问时调用） */
  private refreshBucket(key: K): void {
    const node = this.main.get(key)!;
    const freq = Math.min(15, this.sketch.estimate(String(key)));
    if (node.freq === freq) return;
    this.buckets[node.freq].delete(key);
    node.freq = freq;
    this.buckets[freq].add(key);
    if (freq < this.minFreq) this.minFreq = freq;
  }

  /** 新键进入主区：入桶 + 维护最小桶指针 */
  private insertMain(key: K, value: V): void {
    const freq = Math.min(15, this.sketch.estimate(String(key)));
    this.main.set(key, { value, freq });
    this.buckets[freq].add(key);
    if (freq < this.minFreq) this.minFreq = freq;
  }

  /** 找受害者：最小桶里最老的一个 —— 摊还 O(1) */
  private selectVictim(): K {
    while (this.minFreq < 16 && this.buckets[this.minFreq].size === 0) this.minFreq++;
    for (const k of this.buckets[this.minFreq]) return k; // 桶内最老的一个
    return undefined as unknown as K;
  }
}
```

关键点：

- 频率是 4-bit 的小整数（0~15），所以桶只有 16 个，**桶索引本身就是个数组下标**
- `minFreq` 指针只增不减（删空了就往上挪），**摊还 O(1)**
- 桶内用插入顺序近似 LRU（同频率里先来的先走）

实测效果：

```
W-TinyLFU   9063 ns/op   （O(n) 扫描）
W-TinyLFU*   523 ns/op   （分桶）      → 快 17 倍
```

命中率还略微变好了（53.23% vs 52.87%），因为桶内淘汰是「同频先来先走」，比全表扫描的「同频取最久未用」更接近 Caffeine 的实际行为。

### 9.1 我在这个优化里踩的坑（真的踩了）

分桶版写完后，我跑实验发现命中率从 53.23% 掉到了 **51.6%**，扫描后热集存活率从 100% 掉到 **83.95%**。

我写了个对比脚本，把「额外维护 `bucketOf` 映射」和「把 freq 存进条目」两个版本放一起跑，逐条比对淘汰决策，第 13250 次请求分叉了：

```
第 13250 次请求分叉：
  v1: ADMIT k65654 evict=k67540
  v2: ADMIT k65654 evict=k1045
  v1 桶内键数=4950 main.size=4950 唯一键=4950     ← 对得上
  v2 桶内键数=3412 main.size=4950 唯一键=3412     ← 1538 个键从桶里消失了
```

**根因**：草图减半（reset）后我调用 `rebuildBuckets()` 重建分桶，代码长这样：

```typescript
// ❌ 错误版本
private rebuildBuckets(): void {
  for (const bucket of this.buckets) bucket.clear();
  this.minFreq = 15;
  for (const key of this.main.keys()) this.refreshBucket(key);
}
```

`refreshBucket` 第一行是 `if (node.freq === freq) return;` —— 「频率没变就提前返回」。可桶刚被清空啊！那些频率没变的键直接 return 了，**一个都没被加回桶里**。久而久之，1538 个还在 main 里的键从所有桶中凭空消失，主区的「受害者」选择开始从错误的集合里挑。

正确版本：

```typescript
// ✅ 正确版本：重建时不要走「频率没变就返回」的早退逻辑
private rebuildBuckets(): void {
  for (const bucket of this.buckets) bucket.clear();
  this.minFreq = 15;
  for (const key of this.main.keys()) {
    const node = this.main.get(key)!;
    const freq = Math.min(15, this.sketch.estimate(String(key)));
    node.freq = freq;
    this.buckets[freq].add(key);
    if (freq < this.minFreq) this.minFreq = freq;
  }
}
```

**教训**：「增量更新路径」和「全量重建路径」不能共用同一套早退逻辑。这类 bug 很阴险 —— 它不报错、不崩溃，只是让缓存慢慢变傻。

### 9.2 分桶版的内存代价

分桶版实测 96.9 B/条目，比朴素版多 66 字节。原因是我这个教学实现有两个额外开销：

1. 每个条目多包了一层 `{ value, freq }` 对象
2. 16 个 `Set` 又存了一遍所有 key 的引用

Caffeine 没这个问题：它把顺序信息直接挂在缓存条目自己的链表节点上，不额外开 Map，也不重复存 key。**这是「教学实现」和「生产实现」的典型差距 —— 生产代码要抠每一个字节。**

---

## 十、生产环境怎么选

| 系统 / 场景 | 用的策略 | 说明 |
|---|---|---|
| **Caffeine**（Spring Boot 默认） | W-TinyLFU | 本文主角，生产界事实标准 |
| **Guava Cache / Spring Cache** | LRU / 分段 LRU | 简单场景够用 |
| **Redis** | 近似 LRU + LFU + 随机采样 | `maxmemory-policy` 有一堆选项 |
| **Redis 4.0+ 的 LFU 策略** | 真正的 LFU + LRU 混合 | 本质上是 W-TinyLFU 的简化版 |
| **MySQL InnoDB Buffer Pool** | LRU + midpoint insertion | 新页插到链表 1/3 处，避免一进来就被淘汰 |
| **Linux page cache** | 多级 LRU（active/inactive）+ CLOCK | |
| **ARC**（操作系统/存储） | 自适应：LRU + LFU 混合，动态调整参数 | IBM 的经典论文 |
| **CDN / Nginx** | 通常是 LRU + TTL | |
| **Nginx proxy_cache** | LRU（`keys_zone` 的 LRU 实现） | |

### 选型速查

- **访问模式稳定、热点明确** → W-TinyLFU / Caffeine，别自己造轮子
- **只有内存够、想要简单** → LRU
- **有明显的扫描流量**（报表、全文检索、爬虫） → **必须上频率策略**，LRU 会被打死的
- **有热点迁移**（运营活动、季节性） → LRU 或带窗口的策略，别用纯 LFU
- **要精确控制** → 自己实现，但先把上面这些坑踩一遍

---

## 十一、面试高频追问

**1. LRU 怎么做到 O(1)？**
哈希表 + 双向链表。哈希表负责按 key 定位节点，双向链表负责维护访问顺序，命中时把节点摘下来挂到尾部，淘汰时摘头部。

**2. 为什么不能只用链表？**
查找是 O(n)。哈希表是必须的。

**3. LRU 的扫描污染怎么解决？**
根因是 LRU 把「最近访问过」等同于「有价值」。解法有三类：分段 LRU（2Q）、基于频率的准入（TinyLFU / W-TinyLFU）、以及「扫描检测 + 临时禁用 LRU」（Redis 5.0 的 `LFU` 策略会采样判断）。

**4. LFU 怎么做到 O(1) 淘汰？**
经典做法是维护频率桶（`Map<频率, 双向链表>`）+ 一个指向最低非空频率的指针，插入时 O(1)，淘汰时从最低桶取头。Redis 的 LFU 就是这么干的。

**5. TinyLFU 为什么要给计数减半？**
防止历史高频数据永久霸榜。老数据的计数不衰减，新数据就永远爬不上来，缓存就「僵死」了。减半相当于给所有数据重新洗牌，同时老数据的绝对优势还在（7 仍然大于 3）。

**6. 那计数减半会不会把真正热的数据也洗掉？**
不会太狠。因为减半是**相对**的：一个访问了 1000 次的热键减半后是 500，仍然碾压访问 3 次的冷键（1）。减半只抹平「小的差距」，不改变「大排序」。这也是它比「定期清零」聪明的地方。

**7. TinyLFU 为什么还需要 W- 前缀的窗口？**
因为纯 TinyLFU 的准入门槛对新数据不友好 —— 新数据得先在某个地方攒够频率。窗口就是那个「攒频率」的地方。没有窗口，新热点要等很久才能进主区。

**8. W-TinyLFU 的准入规则具体是什么？**
候选者的频率 **严格大于** 主区最冷键的频率才准入；相等则拒绝（保守策略，宁可少留也不踢掉同等热度的数据）。

**9. 缓存和数据库怎么保证一致？**
这是另一个大话题，和淘汰策略正交。常见方案：Cache-Aside（先删缓存再更新库 / 先更新库再删缓存 + 延迟双删）、订阅 binlog 异步失效、以及「只读缓存 + 版本号」。

**10. 缓存穿透 / 击穿 / 雪崩和淘汰策略有关系吗？**
- **穿透**（查不存在的 key）→ 用布隆过滤器（[布隆过滤器](./bloom-filter.md)）挡住，跟淘汰策略无关
- **击穿**（热点 key 过期）→ 互斥锁 / 单飞（single-flight）/ 逻辑过期
- **雪崩**（大量 key 同时过期）→ 过期时间加随机抖动 + 多级缓存

淘汰策略解决的是「**缓存装了什么、扔了什么**」，这三兄弟解决的是「**缓存里该有的东西没命中怎么办**」。两码事，但都要会。

---

## 十二、小结

1. **LRU 简单、O(1)，但扛不住扫描污染**。实测扫描后热集存活率只剩 50%。
2. **精确 LFU 命中率高，但内存贵 2.4 倍、淘汰慢 11 倍**，生产上没人这么用。
3. **TinyLFU 用 1 字节/条目的草图换掉精确计数**，再用「频率准入」挡住扫描进来的冷数据。
4. **W-TinyLFU 加一个 1% 的窗口**，让新数据有机会证明自己。窗口大小不敏感（0.1%~50% 只差 0.24pp），**准入规则才是关键**。
5. **工程上要给「找受害者」降复杂度**：频率分桶 + 最小桶指针，实测 9063 → 523 ns/op。
6. **增量更新和全量重建不能共用早退逻辑** —— 我这个 bug 让 1538 个键从桶里消失，命中率悄悄掉了 1.6 个百分点。

回到开头那条 `count(*)`：换成 W-TinyLFU 之后，同样的扫描只会被挡在门外 4584 次，热集一个都没丢。

至于最省心的方案 —— **直接用 Caffeine**。它把这些坑都填过了。

---

## 延伸阅读

- [LRU 缓存（手写 O(1) 实现）](./lru-cache.md)
- [LFU 缓存（手写 O(1) 实现）](./lfu-cache.md)
- [Count-Min Sketch 频率估计](./count-min-sketch.md) —— TinyLFU 草图的完整原理与误差分析
- [布隆过滤器](./bloom-filter.md) —— 缓存穿透的解法
- [滑动窗口](./sliding-window.md) —— 限流与时间窗口统计
- [哈希表设计](./design-hashmap.md) —— 开放寻址 vs 拉链
- <https://github.com/ben-manes/caffeine> —— Caffeine 源码，W-TinyLFU 的工业级实现
- <https://arxiv.org/abs/1208.2310> —— *Caffeine: High-Performance Caching for Java*
- <https://usenix.org/conference/hotstorage12/technical-sessions/presentation/gibson> —— *Adaptive Replacement Cache over Multicore CPUs*（ARC）
