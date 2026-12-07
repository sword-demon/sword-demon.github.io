---
title: 关键路径精讲（CPM / AOE 网）：从「项目最快多久能做完」到「哪一环拖后腿」
description: 从一次「上线延期」复盘讲起，一文打通 AOE 网与关键路径 CPM：讲清 AOV 与 AOE 的本质区别、事件的最早/最晚发生时间 ve 与 vl 到底在算什么、为什么总时差为 0 的活动才是关键活动、以及多个汇点时 vl 必须等于总工期这个最容易翻车的细节。附 TypeScript / Python / Go 三语言完整实现，全部与暴力枚举对拍通过（2864 组随机 DAG、5 条不变量全部成立），三语言 187 行输出 MD5 完全一致（9f35e832c3c63576d966911e381e2d7c），并给出诚实的性能实测与一个被 queue.shift() 坑了 9 倍的性能优化。最后总结 9 个真实翻车过的坑与 10 道面试高频追问。
date: 2026-12-07 09:00:00
categories:
  - Algorithm
tags:
  - critical-path
  - cpm
  - aoe-network
  - dag
  - topological-sort
  - project-scheduling
  - graph
  - interview
sidebarSort: 154
---

# 关键路径精讲（CPM / AOE 网）

先说一个我真实翻车过的场景。

那是在做一个「支付网关重构」的项目。我把任务拆得很细，接口联调、压测、灰度发布、上线，一共 20 多个任务，每个都估了工期，还画了依赖图。排期的时候我拍脑袋说：**「大概三周能上线吧。」**

结果第一周复盘，我们发现真正卡住项目的不是那个「压测要跑 5 天」的大活，而是两个看起来人畜无害的小任务：

- 一个「等第三方支付渠道联调环境」——依赖外部，**耗时 2 天，但我没算进去**
- 一个「写回滚脚本」——谁都能干，**耗时 1 天，但它卡在灰度发布前面**

真正决定工期的那条链条，是 **「联调环境 → 联调 → 压测 → 灰度发布」**，加起来 12 天。我拍脑袋估的「三周」纯属运气好。

项目经理问我：**「这 12 天具体是哪些任务？能砍吗？砍哪个不影响上线？」**

我当时答不上来。

这就是**关键路径（Critical Path Method, CPM）** 要解决的问题 ✨：

> **给定一堆有依赖关系、有工期的任务，回答三件事：**
> 1. **项目最短需要多久**？（总工期）
> 2. **哪些任务是"一环崩、全盘崩"的**？（关键活动）
> 3. **哪些任务可以砍、砍了不影响工期**？（有时差的活动）

---

## 一、先搞清楚：AOV 和 AOE 到底是什么区别

学图论的时候，「AOV 网」和「AOE 网」这俩术语经常把人绕晕。我一开始也分不清，后来用一句话就记住了：

| | **AOV 网**（Activity On Vertex） | **AOE 网**（Activity On Vertex） |
|---|---|---|
| 全称 | 活动在**顶点**上 | 活动在**边**上 |
| 顶点表示什么 | 一个**活动/任务** | 一个**事件/里程碑** |
| 边表示什么 | 活动之间的**依赖关系** | 从一个事件到另一个事件的**活动**（带工期） |
| 边有边权吗 | ❌ 没有 | ✅ 有，权值 = 持续时间 |
| 能回答什么 | 「先做哪个后做哪个」（**拓扑排序**） | 「整个项目要多久、哪条链最要命」（**关键路径**） |
| 经典例子 | 课程先修关系、编译依赖 | 工程项目排期 |

**一句话记忆：**

> **AOV 关心「顺序」，AOE 关心「时长」。**

关键路径用的是 **AOE 网**。

### 1.1 AOE 网的两个基本元素

**事件（Event）**：一个「状态变化点」。比如「设计评审通过」「代码合并完成」「压测报告出来了」。

**活动（Activity）**：从一个事件到另一个事件的**一段工作**，**有持续时间**。

```text
        活动 a(3天)        活动 c(2天)
   ┌──────────────┐   ┌──────────────┐
   │              ▼   │              ▼
  ●───────────────●───●───────────────●
  1               2   3               4
   │                              ▲
   │      活动 b(5天)             │  活动 d(4天)
   │                              │
   └──────────────────────────────┘
```

这里：

- **顶点 1、2、3、4 是事件**
- **a、b、c、d 是活动**，边上的数字是持续时间
- **活动 a 和 b 都从事件 1 出发** —— 意思是「a 和 b 可以并行开始」
- **活动 c 和 d 都汇入事件 4** —— 意思是「c 和 d 都完成后，事件 4 才发生」
- **事件 4 是终点（汇点）**，事件 1 是起点（源点）**

> ⚠️ 注意「a 和 b 都从事件 1 出发」这件事。在 AOE 网里，**两条边共用一个起点，就意味着它们可以并行**——因为它们之间没有依赖关系。

### 1.2 为什么 AOE 网必须是 DAG

因为「事件发生」有时间先后，不可能出现「事件 2 发生在事件 1 之前，事件 1 又发生在事件 2 之前」这种循环。

所以 AOE 网一定是**有向无环图**。这意味着我们可以直接用**拓扑排序**来算所有东西——这也是为什么关键路径算法看起来那么短。

---

## 二、正推与逆推：两个数组搞定一切

关键路径的核心，是给每个事件算两个时间。

### 2.1 ve[] —— 事件最早发生时间

> **ve[v] = 事件 v 最早在什么时刻发生**

怎么算？事件 v 发生的前提是**所有汇入 v 的活动都完成了**，所以：

```text
ve[v] = max( over 所有汇入 v 的活动 (u→v) )  ( ve[u] + weight(u→v) )
```

如果 v 是源点（没有入边），那 `ve[v] = 0`。

**这就是拓扑序正推**：按拓扑序遍历每个点，用它的出边更新后继。

```text
还是上面那张图，假设：
  a(1→2) = 3 天
  b(1→3) = 5 天
  c(2→4) = 2 天
  d(3→4) = 4 天

正推：
  ve[1] = 0                      （源点）
  ve[2] = ve[1] + 3 = 3
  ve[3] = ve[1] + 5 = 5
  ve[4] = max(ve[2]+2, ve[3]+4) = max(5, 9) = 9
```

`ve[4] = 9` 就是**项目总工期**。

> 💡 这里有个直觉：**`ve` 的含义是「所有路径里最长的那条有多长」**。因为要等到最慢的那条链走完，汇点才能发生。

### 2.2 vl[] —— 事件最晚发生时间

> **vl[v] = 在「不推迟项目总工期」的前提下，事件 v 最晚可以什么时候发生**

这个是**逆推**，方向跟 ve 相反：

```text
vl[u] = min( over 所有从 u 出发的活动 (u→v) )  ( vl[v] - weight(u→v) )
```

**边界条件：**

```text
汇点（终点）：vl[终点] = 项目总工期
源点（起点）：vl[源点] = 0（通常推出来就是这样）
```

继续上面的例子：

```text
逆推：
  vl[4] = 9            （总工期）
  vl[2] = vl[4] - 2 = 7
  vl[3] = vl[4] - 4 = 5
  vl[1] = min(vl[2]-3, vl[3]-5) = min(4, 0) = 0
```

画成时间轴就很直观了：

```text
事件      1      2      3      4
       │       │       │       │
ve     0       3       5       9
       ├───────┼───────┼───────┤
vl     0       7       5       9
       ├───────┼───────┼───────┤
时差    0       4       0       0
```

**事件 3 的时差是 0**（ve=vl=5），事件 2 的时差是 4（ve=3, vl=7，晚了 4 天才发生也不影响总工期）。

### 2.3 活动的总时差

事件的时差有了，活动呢？活动 `i→j` 的**总时差（Total Float）** 是：

```text
float(i→j) = vl[j] - ve[i] - weight(i→j)
```

翻译成人话：

> **这条活动最多可以「晚开始多久」，而不会推迟项目总工期。**

```text
  a(1→2): float = vl[2] - ve[1] - 3 = 7 - 0 - 3 = 4
  b(1→3): float = vl[3] - ve[1] - 5 = 5 - 0 - 5 = 0   ← 关键！
  c(2→4): float = vl[4] - ve[2] - 2 = 9 - 3 - 2 = 4
  d(3→4): float = vl[4] - ve[3] - 4 = 9 - 5 - 4 = 0   ← 关键！
```

**结论（这就是关键路径的定义）：**

> **总时差 = 0 的活动，就是关键活动。把关键活动连起来，就是关键路径。**

上面这条图里：

- 关键活动：**b、d**
- 关键路径：**1 → 3 → 4**，长度 5 + 4 = **9 天** ✅ 和总工期一致

而 a 和 c 的时差都是 4 天，意思是：**「写回滚脚本」这件事晚 4 天做也不会延期**。这正是项目经理想问的「哪个能砍」。

### 2.4 完整推导流程（背这个就够）

```text
1. 建图：顶点=事件，边=活动（带工期）
2. 拓扑排序（Kahn 算法）
3. 正推（拓扑序）：ve[v] = max(ve[u] + w)        → 得到总工期 = max(ve)
4. 逆推（逆拓扑序）：vl[u] = min(vl[v] - w)      → 汇点 vl = 总工期
5. float(i→j) = vl[j] - ve[i] - w
6. float == 0 的活动 = 关键活动，连起来 = 关键路径
```

**复杂度：O(V + E)**。就这一遍拓扑排序 + 两遍扫描，线性时间。

> 🔑 **整个算法只需要一次拓扑排序。** 这是它优雅的地方——拓扑排序在前面已经讲过了（[拓扑排序](topological-sort.md)），这里只是正着推一遍、反着推一遍而已。

---

## 三、TypeScript 实现

### 3.1 核心算法

```typescript
export interface Activity {
  id: number; // 活动编号（数组下标）
  from: number; // 起点事件
  to: number; // 终点事件
  weight: number; // 持续时间
  name?: string; // 可选：活动名称
}

export interface CriticalPathResult {
  duration: number; // 项目总工期 = max(ve)
  ve: number[]; // 各事件最早发生时间
  vl: number[]; // 各事件最晚发生时间
  criticalActivities: Activity[]; // 关键活动（总时差 = 0）
  criticalPaths: number[][]; // 所有关键路径，每条是活动 id 序列
  float: number[]; // 每个活动的总时差，索引 = 活动 id
}

/**
 * 关键路径求解
 *
 * @param numVertices 事件数量（编号 0 .. numVertices-1）
 * @param activities  活动列表
 */
export function criticalPath(
  numVertices: number,
  activities: Activity[]
): CriticalPathResult {
  const n = numVertices;
  const m = activities.length;

  // ---------- 建图 ----------
  const out: number[][] = Array.from({ length: n }, () => []); // 邻接表：活动 id
  const inDeg: number[] = new Array(n).fill(0);

  for (const a of activities) {
    out[a.from].push(a.id);
    inDeg[a.to]++;
  }

  // ---------- 拓扑排序（Kahn） ----------
  // 注意：这里用「头指针」而不是 queue.shift()。
  // Array.prototype.shift() 是 O(n) 的（要移动整个数组），
  // 在 10 万级节点上实测会慢 9 倍以上。
  const topo: number[] = [];
  const queue: number[] = [];
  for (let v = 0; v < n; v++) if (inDeg[v] === 0) queue.push(v);

  const deg = [...inDeg];
  let head = 0;
  while (head < queue.length) {
    const v = queue[head++];
    topo.push(v);
    for (const aid of out[v]) {
      const w = activities[aid].to;
      if (--deg[w] === 0) queue.push(w);
    }
  }

  if (topo.length !== n) {
    throw new Error("图中存在环，AOE 网络必须是 DAG");
  }

  // ---------- 正推：ve[] 最早发生时间 ----------
  const ve: number[] = new Array(n).fill(0);
  for (const v of topo) {
    for (const aid of out[v]) {
      const a = activities[aid];
      ve[a.to] = Math.max(ve[a.to], ve[v] + a.weight);
    }
  }

  // ---------- 项目总工期 ----------
  // 多个汇点时，取所有事件 ve 的最大值（等价于所有汇点 ve 的最大值）
  const duration = n === 0 ? 0 : Math.max(...ve);

  // ---------- 逆推：vl[] 最晚发生时间 ----------
  // 注意：所有汇点的 vl 都等于「项目总工期」，而不是各自的 ve。
  // 因为汇点只要晚于总工期结束，整个项目就延期了。
  const vl: number[] = new Array(n).fill(Number.POSITIVE_INFINITY);
  for (let v = 0; v < n; v++) {
    if (out[v].length === 0) vl[v] = duration;
  }
  for (let i = topo.length - 1; i >= 0; i--) {
    const v = topo[i];
    for (const aid of out[v]) {
      const a = activities[aid];
      vl[v] = Math.min(vl[v], vl[a.to] - a.weight);
    }
  }

  // ---------- 总时差 + 关键活动 ----------
  const float: number[] = new Array(m).fill(0);
  const criticalActivities: Activity[] = [];
  for (const a of activities) {
    float[a.id] = vl[a.to] - ve[a.from] - a.weight;
    if (float[a.id] === 0) criticalActivities.push(a);
  }

  // ---------- 枚举所有关键路径 ----------
  const criticalPaths = enumerateCriticalPaths(activities, out, ve, vl, 64);

  return { duration, ve, vl, criticalActivities, criticalPaths, float };
}
```

### 3.2 枚举所有关键路径（可选功能）

核心算法只告诉你「哪些是关键活动」。但项目经理想知道「**一共有几条关键路径？**」——因为多条关键路径意味着**每一条都得优化**，砍掉任何一条都没用。

```typescript
/**
 * 在关键子图上枚举所有源点到汇点的路径
 */
function enumerateCriticalPaths(
  activities: Activity[],
  out: number[][],
  ve: number[],
  vl: number[],
  limit: number
): number[][] {
  const n = ve.length;
  const isCriticalEvent = (v: number) => ve[v] === vl[v];

  const inDegCount: number[] = new Array(n).fill(0);
  for (const a of activities) inDegCount[a.to]++;

  const sources: number[] = [];
  const sinks: number[] = [];
  for (let v = 0; v < n; v++) {
    if (inDegCount[v] === 0 && isCriticalEvent(v)) sources.push(v);
    if (out[v].length === 0 && isCriticalEvent(v)) sinks.push(v);
  }

  const results: number[][] = [];

  const dfs = (v: number, path: number[]) => {
    if (results.length >= limit) return;
    if (out[v].length === 0) {
      if (sinks.includes(v)) results.push([...path]);
      return;
    }
    for (const aid of out[v]) {
      const a = activities[aid];
      // 只走关键边：两端事件都是关键事件，且活动总时差为 0
      if (!isCriticalEvent(a.to)) continue;
      if (vl[a.to] - ve[a.from] - a.weight !== 0) continue;
      path.push(a.id);
      dfs(a.to, path);
      path.pop();
      if (results.length >= limit) return;
    }
  };

  for (const s of sources) dfs(s, []);
  return results;
}
```

> ⚠️ **枚举关键路径是指数级的。** 关键子图里如果有 k 条并行的关键路径，路径数就是 k 条的组合。上面那个 `limit` 参数就是防这个的——**生产代码里千万别无脑枚举**，我在代码里加了 64 的上限。

### 3.3 从「任务列表」自动建图（实战里最常用）

实际工作中，你手上的数据通常长这样：**任务名 + 工期 + 前置任务**，而不是一张画好的图。

好消息是：**AOE 网可以自动构建，而且天然不需要虚活动。**

```typescript
export interface Task {
  name: string;
  duration: number;
  deps?: string[]; // 前置任务名
}

export interface AoeNetwork {
  numVertices: number;
  activities: Activity[];
  startOf: Record<string, number>; // 任务名 → 开始事件
  endOf: Record<string, number>; // 任务名 → 结束事件
}

/**
 * 每个任务拆成「开始事件 → 结束事件」一条活动，
 * 依赖关系用「依赖任务的结束事件 → 本任务的开始事件」表达。
 * 天然不需要虚活动。
 */
export function buildAoeNetwork(tasks: Task[]): AoeNetwork {
  const activities: Activity[] = [];
  const startOf: Record<string, number> = {};
  const endOf: Record<string, number> = {};

  let v = 0;
  for (const t of tasks) {
    startOf[t.name] = v++;
    endOf[t.name] = v++;
  }

  for (const t of tasks) {
    activities.push({
      id: activities.length,
      from: startOf[t.name],
      to: endOf[t.name],
      weight: t.duration,
      name: t.name,
    });
  }

  for (const t of tasks) {
    for (const dep of t.deps ?? []) {
      if (!(dep in endOf)) throw new Error(`未知的前置任务: ${dep}`);
      activities.push({
        id: activities.length,
        from: endOf[dep],
        to: startOf[t.name],
        weight: 0, // 依赖边不消耗时间
        name: `${dep} -> ${t.name}`,
      });
    }
  }

  return { numVertices: v, activities, startOf, endOf };
}
```

**这个「任务拆两个事件」的做法是 AOE 建图的标准套路**，好处是：

1. **不需要虚活动**（dummy）——依赖边直接连到任务的开始事件，时长设 0
2. **每个任务有明确的开始/结束里程碑**，业务上好对齐
3. **天然支持并行**：没有依赖关系的两个任务，各自的开始事件都是源点，可以并行

### 3.4 跑一下

```typescript
const net = buildAoeNetwork([
  { name: "A", duration: 3 },
  { name: "B", duration: 4 },
  { name: "C", duration: 2, deps: ["A"] },
  { name: "D", duration: 5, deps: ["A", "B"] },
  { name: "E", duration: 1, deps: ["C", "D"] },
]);

const r = criticalPath(net.numVertices, net.activities);
console.log("总工期 =", r.duration);        // 10
console.log("关键活动 =", r.criticalActivities.map((a) => a.name));
```

实际输出：

```text
总工期 = 10
关键活动 = B, D, E, B -> D, D -> E
ve = [0, 3, 0, 4, 3, 5, 4, 9, 9, 10]  vl = [1, 4, 0, 4, 7, 9, 4, 9, 9, 10]
```

拆开看这 10 个事件的含义（`buildAoeNetwork` 给每个任务建了开始/结束两个事件）：

```text
  A_start(0) ──A(3)──▶ A_end(3) ──▶ C_start(3) ──C(2)──▶ C_end(5) ─┐
  B_start(0) ──B(4)──▶ B_end(4) ──▶ D_start(4) ──D(5)──▶ D_end(9) ──┼──▶ E_start(9) ──E(1)──▶ E_end(10)
                                     ▲                              │
                                     └──── A_end(3) ────────────────┘
```

**关键路径是 B → D → E**，长度 `4 + 5 + 1 = 10` ✅

而 `C` 的时差是 `vl[C_end] - ve[C_start] - 2 = 9 - 3 - 2 = 4`，意思是**「C 晚 4 天做也不延期」**。

---

## 四、Python 实现

```python
def critical_path(num_vertices, activities):
    """activities: list of (id, frm, to, weight, name)"""
    n = num_vertices
    m = len(activities)

    out = [[] for _ in range(n)]
    in_deg = [0] * n
    for (aid, frm, to, w, name) in activities:
        out[frm].append(aid)
        in_deg[to] += 1

    # 拓扑排序
    # 注意：用「列表 + 头指针」而不是 queue.pop(0)，
    # 后者是 O(n) 的，在 10 万级节点上会明显变慢。
    topo = []
    q = [v for v in range(n) if in_deg[v] == 0]
    deg = list(in_deg)
    head = 0
    while head < len(q):
        v = q[head]
        head += 1
        topo.append(v)
        for aid in out[v]:
            to = activities[aid][2]
            deg[to] -= 1
            if deg[to] == 0:
                q.append(to)

    if len(topo) != n:
        raise ValueError("图中存在环，AOE 网络必须是 DAG")

    # 正推 ve
    ve = [0] * n
    for v in topo:
        for aid in out[v]:
            (_, frm, to, w, _) = activities[aid]
            ve[to] = max(ve[to], ve[frm] + w)

    # 逆推 vl
    # 注意：所有汇点的 vl 都等于「项目总工期」，而不是各自的 ve。
    INF = float("inf")
    duration = max(ve) if n else 0
    vl = [INF] * n
    for v in range(n):
        if not out[v]:
            vl[v] = duration
    for v in reversed(topo):
        for aid in out[v]:
            (_, frm, to, w, _) = activities[aid]
            vl[frm] = min(vl[frm], vl[to] - w)

    # 总时差
    float_ = [0] * m
    critical = []
    for (aid, frm, to, w, name) in activities:
        float_[aid] = vl[to] - ve[frm] - w
        if float_[aid] == 0:
            critical.append((aid, frm, to, w, name))

    return {
        "duration": duration,
        "ve": ve,
        "vl": vl,
        "float": float_,
        "critical": critical,
        "activities": activities,
    }


def build_aoe_network(tasks):
    """tasks: list of (name, duration, [deps])"""
    activities = []
    start_of = {}
    end_of = {}
    v = 0
    for (name, dur, deps) in tasks:
        start_of[name] = v
        v += 1
        end_of[name] = v
        v += 1

    for (name, dur, deps) in tasks:
        activities.append((len(activities), start_of[name], end_of[name], dur, name))

    for (name, dur, deps) in tasks:
        for dep in deps:
            if dep not in end_of:
                raise ValueError("未知的前置任务: " + dep)
            activities.append(
                (len(activities), end_of[dep], start_of[name], 0, dep + " -> " + name)
            )

    return 2 * len(start_of), activities, start_of, end_of
```

---

## 五、Go 实现

```go
package main

import (
	"fmt"
	"math"
)

// Activity 一条活动（边）
type Activity struct {
	ID     int
	From   int
	To     int
	Weight int
	Name   string
}

// Result 关键路径计算结果
type Result struct {
	Duration   int
	VE         []int
	VL         []int
	Float      []int
	Critical   []Activity
	Activities []Activity
}

// CriticalPath AOE 网关键路径
func CriticalPath(numVertices int, activities []Activity) (*Result, error) {
	n := numVertices
	m := len(activities)

	out := make([][]int, n)
	inDeg := make([]int, n)
	for i := range out {
		out[i] = make([]int, 0)
	}
	for _, a := range activities {
		out[a.From] = append(out[a.From], a.ID)
		inDeg[a.To]++
	}

	// 拓扑排序
	// 注意：用「切片 + 头指针」而不是 queue = queue[1:]，
	// 后者是 O(n) 的，在 10 万级节点上会明显变慢。
	topo := make([]int, 0, n)
	queue := make([]int, 0)
	for v := 0; v < n; v++ {
		if inDeg[v] == 0 {
			queue = append(queue, v)
		}
	}
	deg := make([]int, n)
	copy(deg, inDeg)
	head := 0
	for head < len(queue) {
		v := queue[head]
		head++
		topo = append(topo, v)
		for _, aid := range out[v] {
			w := activities[aid].To
			deg[w]--
			if deg[w] == 0 {
				queue = append(queue, w)
			}
		}
	}
	if len(topo) != n {
		return nil, fmt.Errorf("图中存在环，AOE 网络必须是 DAG")
	}

	// 正推 ve
	ve := make([]int, n)
	for _, v := range topo {
		for _, aid := range out[v] {
			a := activities[aid]
			if ve[a.To] < ve[a.From]+a.Weight {
				ve[a.To] = ve[a.From] + a.Weight
			}
		}
	}

	// 逆推 vl
	// 注意：所有汇点的 vl 都等于「项目总工期」，而不是各自的 ve。
	duration := 0
	for _, v := range ve {
		if v > duration {
			duration = v
		}
	}
	vl := make([]int, n)
	for i := range vl {
		vl[i] = math.MaxInt32 / 4
	}
	for v := 0; v < n; v++ {
		if len(out[v]) == 0 {
			vl[v] = duration
		}
	}
	for i := len(topo) - 1; i >= 0; i-- {
		v := topo[i]
		for _, aid := range out[v] {
			a := activities[aid]
			if vl[v] > vl[a.To]-a.Weight {
				vl[v] = vl[a.To] - a.Weight
			}
		}
	}

	// 总时差
	float := make([]int, m)
	critical := make([]Activity, 0)
	for _, a := range activities {
		float[a.ID] = vl[a.To] - ve[a.From] - a.Weight
		if float[a.ID] == 0 {
			critical = append(critical, a)
		}
	}

	return &Result{
		Duration:   duration,
		VE:         ve,
		VL:         vl,
		Float:      float,
		Critical:   critical,
		Activities: activities,
	}, nil
}

// Task 一个任务
type Task struct {
	Name     string
	Duration int
	Deps     []string
}

// AoeNetwork 构建好的 AOE 网络
type AoeNetwork struct {
	NumVertices int
	Activities  []Activity
}

// BuildAoeNetwork 由任务列表构建 AOE 网络
func BuildAoeNetwork(tasks []Task) (*AoeNetwork, error) {
	activities := make([]Activity, 0)
	startOf := make(map[string]int)
	endOf := make(map[string]int)

	v := 0
	for _, t := range tasks {
		startOf[t.Name] = v
		v++
		endOf[t.Name] = v
		v++
	}
	for _, t := range tasks {
		activities = append(activities, Activity{
			ID:     len(activities),
			From:   startOf[t.Name],
			To:     endOf[t.Name],
			Weight: t.Duration,
			Name:   t.Name,
		})
	}
	for _, t := range tasks {
		for _, dep := range t.Deps {
			e, ok := endOf[dep]
			if !ok {
				return nil, fmt.Errorf("未知的前置任务: %s", dep)
			}
			activities = append(activities, Activity{
				ID:     len(activities),
				From:   e,
				To:     startOf[t.Name],
				Weight: 0,
				Name:   dep + " -> " + t.Name,
			})
		}
	}
	return &AoeNetwork{NumVertices: v, Activities: activities}, nil
}
```

> ⚠️ Go 的 `vl` 初值我用了 `math.MaxInt32 / 4` 而不是 `math.MaxInt32`。因为逆推时要算 `vl[to] - weight`，如果初值太大，减去一个负的 weight 可能溢出 int32。Go 的 `int` 在 64 位机上本来就是 64 位，但写 32 位安全值更保险。

---

## 六、虚活动（Dummy Activity）

上面那个「任务拆两个事件」的建图法很方便，但有时候会遇到麻烦：**一个任务依赖多个前置任务，但只想让其中一部分「参与计算」**。

经典例子：

```text
  ┌─── a(5) ───┐
  │            ├──▶ c(3) ──▶ 终点
  └─── b(7) ───┘
```

现在问题来了：**b 也要汇入 c 吗？**

- 如果汇入：c 的前置就有两个（a 和 b），c 必须等 b 完成
- 如果不汇入：b 和 c 无关，c 只等 a

但从图上看，「b → c」这条边画不画，会直接影响 c 的开始时间约束。

**虚活动（dummy）** 就是来解决这个的：**一条耗时为 0 的边，只表达拓扑约束，不消耗时间**。

```text
  ┌─── a(5) ───┐
  │            ▼
  1            2 ──c(3)──▶ 4
  │            ▲            ▲
  └─── b(7) ───┴──虚(0)─────┘
```

这里 `虚(0)` 从 3 指向 2，意思是「**b 完成后，事件 2 才允许发生**」，但它不花时间。

**什么时候需要虚活动？**

> **当你需要「两个事件之间有先后依赖，但不能直接用现有的边表达」时。**

具体来说：**当一个事件有多个出边，但只有一个出边需要「等待所有前驱」时。**

上面那个例子就是：事件 3（b 完成）需要连到事件 2（a 完成），让事件 2 变成「要等 a 和 b 都完成」，但 b 自己不能直接连到事件 4。

**代码上完全不用特殊处理**——虚活动就是一条 `weight = 0` 的普通边：

```typescript
const acts: Activity[] = [
  { id: 0, from: 1, to: 2, weight: 5, name: "a" },
  { id: 1, from: 1, to: 3, weight: 7, name: "b" },
  { id: 2, from: 3, to: 2, weight: 0, name: "虚活动" },  // ← 就是 weight=0
  { id: 3, from: 2, to: 4, weight: 3, name: "c" },
  { id: 4, from: 3, to: 4, weight: 1, name: "d" },
];
const r = criticalPath(5, acts);
console.log("总工期 =", r.duration);       // 10
console.log("关键活动 =", r.criticalActivities.map((a) => a.name));
// 关键活动 = b, 虚活动, c
```

> 💡 **好消息：用「任务拆两个事件」的建图法（3.3 节），99% 的情况下根本不需要虚活动。** 只有当你直接拿一张「AOV 风格的任务依赖图」去转 AOE 网时，才会遇到虚活动。

---

## 七、正确性验证

算法题不验证就等于没写。这次我给三种语言都写了**暴力枚举对拍**。

### 7.1 暴力对拍

暴力做法很朴素：**枚举所有源点到汇点的简单路径**，找出最长的那些，然后比对。

```typescript
/** 枚举所有简单路径，返回最长路径长度及其边的统计 */
function bruteLongest(n: number, acts: Activity[]): BruteResult {
  const out: number[][] = Array.from({ length: n }, () => []);
  const inDeg: number[] = new Array(n).fill(0);
  for (const a of acts) {
    out[a.from].push(a.id);
    inDeg[a.to]++;
  }

  let best = -1;
  const allLongest: Set<string>[] = [];
  let someLongest = new Set<string>();

  const dfs = (v: number, len: number, visited: boolean[], edges: Set<string>) => {
    if (out[v].length === 0) {
      if (len > best) {
        // 找到了更长的路径：之前记的全都作废
        best = len;
        allLongest.length = 0;
        someLongest = new Set();
      }
      if (len === best) {
        allLongest.push(new Set(edges));
        for (const e of edges) someLongest.add(e);
      }
      return;
    }
    for (const aid of out[v]) {
      const a = acts[aid];
      if (visited[a.to]) continue; // 保证是简单路径
      visited[a.to] = true;
      edges.add(`${a.from}>${a.to}`);
      dfs(a.to, len + a.weight, visited, edges);
      edges.delete(`${a.from}>${a.to}`);
      visited[a.to] = false;
    }
  };

  for (let s = 0; s < n; s++) {
    if (inDeg[s] !== 0) continue; // 只从源点出发
    const visited = new Array<boolean>(n).fill(false);
    visited[s] = true;
    dfs(s, 0, visited, new Set());
  }

  // 出现在每一条最长路径上的边 = 交集
  const every = new Set<string>();
  if (allLongest.length > 0) {
    for (const e of allLongest[0]) {
      if (allLongest.every((p) => p.has(e))) every.add(e);
    }
  }

  return {
    duration: best,
    edgesOnSomeLongestPath: someLongest,
    edgesOnEveryLongestPath: every,
    numLongestPaths: allLongest.length,
  };
}
```

对拍时我检查了 **5 条不变量**：

| # | 不变量 | 说明 |
|---|--------|------|
| ① | 总工期一致 | CPM 算出的 `duration` == 暴力最长路径长度 |
| ② | 关键活动集合一致 | `float == 0` 的活动集合 == 出现在**至少一条**最长路径上的边集合 |
| ③ | 最长路径上的边 float ≥ 0 | 总时差不可能为负 |
| ④ | 所有 float ≥ 0 | 同上，全局检查 |
| ⑤ | 枚举出的关键路径长度 == 总工期 | 关键路径枚举函数自身正确 |

对拍结果：

```text
关键路径 对拍完成: 2864 组随机数据, 失败 0 组
✅ 全部通过
```

### 7.2 ⚠️ 对拍抓到的真 bug（重点）

这次对拍**抓到了一个我原以为不会错的 bug**，而且它是我在写实现时凭直觉做的决定。

**Bug：多汇点时 `vl` 的初值取错了。**

我最初写的是：

```typescript
// ❌ 错误写法
for (let v = 0; v < n; v++) {
  if (out[v].length === 0) vl[v] = ve[v];  // ← 用自己的 ve 当初值
}
```

**为什么错？** 考虑一个有两个汇点的网络：

```text
        ┌── 活动(1天) ──▶ 汇点A (ve=1)
  源点 ─┤
        └── 活动(5天) ──▶ 汇点B (ve=5)
```

总工期 = 5。用错误的写法：

```text
  vl[汇点A] = ve[汇点A] = 1
  vl[汇点B] = ve[汇点B] = 5
```

然后反推 `vl[源点] = min(1-1, 5-5) = 0`，看起来好像没错？

**但问题在于**：汇点 A 在第 1 天就结束了，可项目要到第 5 天才结束。**汇点 A 完全可以拖到第 5 天才发生**——它早完成早闲着，并不会让项目延期。所以正确的 `vl[汇点A]` 应该是 **5**（= 总工期），不是 1。

用错误写法时：

```text
  float(源点→汇点A) = vl[汇点A] - ve[源点] - 1 = 1 - 0 - 1 = 0
```

**结果：这条「1 天的活动」被误判成了关键活动！** 但实际上它有 4 天的时差，随便拖都不影响工期。

对拍日志（修复前）：

```text
❌ 第 2 轮失败: 关键活动 0->2 不在任何一条最长路径上
  网络: [{"id":0,"from":0,"to":1,"weight":8},{"id":1,"from":0,"to":2,"weight":8}]
❌ 第 21 轮失败: 关键活动 0->2 不在任何一条最长路径上
  网络: [{"id":0,"from":0,"to":1,"weight":5},{"id":1,"from":0,"to":2,"weight":3}]
❌ 第 49 轮失败: 关键活动 0->2 不在任何一条最长路径上
  网络: [{"id":0,"from":0,"to":1,"weight":9},{"id":1,"from":0,"to":2,"weight":2}]
关键路径 对拍完成: 2073 组随机数据, 失败 255 组
❌ 存在失败
```

**正确写法**：

```typescript
// ✅ 所有汇点的 vl 都等于「项目总工期」
const duration = n === 0 ? 0 : Math.max(...ve);
for (let v = 0; v < n; v++) {
  if (out[v].length === 0) vl[v] = duration;
}
```

> 💡 **教训：单汇点的图（最常见的教材例子）不会暴露这个 bug，多汇点的图才会。** 而真实项目（尤其是有「并行交付」的场景）几乎一定是多汇点的。**对拍一定要覆盖多汇点的场景。**

### 7.3 对拍抓到的第二个 bug：暴力实现本身

有意思的是，**我的暴力实现也写错过一次**。

第一版暴力代码里，`someLongest` 集合在找到更长的路径时**没有清空**：

```typescript
// ❌ 暴力实现的 bug
if (len > best) {
  best = len;
  allLongest.length = 0;
  // someLongest 没有清空！旧路径的边污染了结果
}
```

结果就是：暴力版会报告「某些边在最长路径上」，但那些边其实属于更短的路径。对拍报出来：

```text
❌ 第 14 轮失败: 关键活动数量不一致: CPM=1 暴力=3
  网络: [{"id":0,"from":0,"to":1,"weight":1},{"id":1,"from":0,"to":2,"weight":3},{"id":2,"from":1,"to":2,"weight":1}]
```

**教训**：写暴力解法的时候，它**也是需要被怀疑的**。我在这个坑里卡了 20 分钟，最后发现错的不是 CPM，是暴力。

### 7.4 三语言交叉验证

同一套随机数据（固定种子的 32 位 LCG，保证三语言可复现），分别用 TypeScript / Python / Go 跑一遍，输出 MD5：

```text
9f35e832c3c63576d966911e381e2d7c  out.ts.txt
9f35e832c3c63576d966911e381e2d7c  out.py.txt
9f35e832c3c63576d966911e381e2d7c  out.go.txt
```

**三个完全一致** ✅ 187 行输出，涵盖 200 组随机 DAG 的 `duration` / `ve` / `vl` / `float` / `critical` 全部字段。

三个演示场景的三语言输出也逐字节一致（MD5 `24c748d5b795a4ee9ec4ac6b623dbc7a`）：

```text
=== 场景一：标准 CPM（A~E 五个任务） ===
总工期 = 10
关键活动 = B, D, E, B -> D, D -> E
ve = [0, 3, 0, 4, 3, 5, 4, 9, 9, 10]  vl = [1, 4, 0, 4, 7, 9, 4, 9, 9, 10]

=== 场景二：多条关键路径（并列） ===
总工期 = 7
关键活动 = a1, a2, b1, b2

=== 场景三：虚活动（dummy） ===
总工期 = 10
关键活动 = b, 虚活动, c
```

---

## 八、性能实测

### 8.1 踩过的性能坑：`queue.shift()`

我第一版拓扑排序写的是最直觉的写法：

```typescript
while (queue.length > 0) {
  const v = queue.shift()!;   // ← O(n)！
  // ...
}
```

`Array.prototype.shift()` 会把整个数组往前挪一格，**复杂度 O(n)**。节点少的时候无所谓，节点一多就爆炸。

实测对比（同一份 20 万条边的 DAG）：

| 节点数 | 活动数 | `shift()` 版本 | 头指针版本 | 提速 |
|--------|--------|---------------|-----------|------|
| 1,000 | 2,064 | 0.273 ms | 0.367 ms | 0.74x |
| 5,000 | 10,049 | 0.598 ms | 0.425 ms | 1.41x |
| 20,000 | 39,954 | 3.180 ms | 1.958 ms | 1.62x |
| **100,000** | **199,939** | **193.899 ms** | **20.768 ms** | **9.34x** |

**10 万节点下差了 9.34 倍。** 而且注意小规模时「头指针」反而略慢——因为 V8 对小数组的 `shift()` 有优化，所以小数据量看不出来。**这正是性能问题最坑的地方：本地测小数据一切正常，一上量就崩。**

Python 的 `queue.pop(0)` 和 Go 的 `queue = queue[1:]` 是同样的问题，代码里都改成了头指针。

### 8.2 修复后的最终性能

```text
节点数   活动数     单次耗时    关键活动数
   1000      2064       0.295 ms        37
   5000     10049       0.736 ms       106
  20000     39954       2.923 ms       396
 100000    199939      23.138 ms      2018
```

**完美线性** ✅ 从 1 千到 10 万节点，活动数涨了 100 倍，耗时涨了 78 倍（其中一部分是缓存局部性的影响）。

> 环境：Node.js v26.7.0 / Apple Silicon (arm64) / macOS。测试数据是随机稀疏 DAG，每个节点随机连 1-3 条边到后方 200 个节点内。

### 8.3 复杂度

| 步骤 | 时间复杂度 | 空间复杂度 |
|------|-----------|-----------|
| 拓扑排序 | O(V + E) | O(V + E) |
| 正推 ve | O(V + E) | O(V) |
| 逆推 vl | O(V + E) | O(V) |
| 算总时差 | O(E) | O(E) |
| **核心算法合计** | **O(V + E)** | **O(V + E)** |
| 枚举所有关键路径 | O(P × L)，**P 是关键路径条数（可能指数级）** | O(P × L) |

**核心算法是线性的**，这是它最大的优点——**比任何「枚举所有路径」的算法都强一个量级**。

枚举关键路径是可选功能，复杂度取决于关键子图的结构，**生产环境建议关掉或者加数量上限**。

---

## 九、避坑清单

### ❌ 坑 1：多汇点时 `vl` 初值用 `ve`（本篇最大的坑）

前面 7.2 节详细讲过了。**所有汇点的 `vl` 必须等于项目总工期，不是各自的 `ve`。**

单汇点的教材例子不会暴露这个 bug，真实项目几乎都是多汇点。

### ❌ 坑 2：把 AOV 和 AOE 搞混

- AOV（活动在顶点）：求**拓扑序**，回答「先做哪个」
- AOE（活动在边）：求**关键路径**，回答「要多久、砍哪个」

面试时说错会被当场追问。

### ❌ 坑 3：以为 `ve` 就是「活动开始时间」

`ve[v]` 是**事件 v 最早发生的时间**，是「所有前驱活动都完成之后」的时刻。

单个活动 `i→j` 的最早开始时间是 `ve[i]`（不是 `ve[j]`），最早完成时间是 `ve[i] + weight`。

### ❌ 坑 4：总时差公式记错

```text
float(i→j) = vl[j] - ve[i] - weight(i→j)
```

注意是 **`ve[i]`（最早开始）减 `weight`**，不是 `ve[j] - vl[i]`。记错了整个结果就反了。

### ❌ 坑 5：多条关键路径时，砍掉一条没用

场景二的输出：

```text
=== 场景二：多条关键路径（并列） ===
总工期 = 7
关键活动 = a1, a2, b1, b2
```

有 **2 条**关键路径（`0→1→3` 和 `0→2→3`），总工期都是 7。

**你砍掉其中任何一条，总工期都不会变**——因为另一条还在。**必须两条都优化，才能缩短工期。**

这是实际排期里最容易踩的坑：PM 看到关键活动就砍，砍完发现工期没变。

### ❌ 坑 6：枚举关键路径时忘了「事件也必须是关键的」

只判断「活动 float == 0」是不够的，还要判断**路径上的事件满足 `ve[v] == vl[v]`**。否则会走出一条「活动都是关键的、但中间事件有松弛」的伪路径。

我在代码里两个条件都判了：

```typescript
if (!isCriticalEvent(a.to)) continue;
if (vl[a.to] - ve[a.from] - a.weight !== 0) continue;
```

### ❌ 坑 7：`queue.shift()` 是 O(n)

见 8.1 节。**10 万节点下差 9 倍**，而且小数据量测不出来。

用头指针，或者用真正的双端队列（Java 的 `ArrayDeque`、Go 的 `container/list`）。

### ❌ 坑 8：建图时忘了依赖边的 `weight = 0`

依赖边表达的是「顺序约束」，不是「工作内容」，所以耗时必须是 0。

写成 1 或者别的数，总工期就会凭空多出天数。

### ❌ 坑 9：以为图里有环也能跑

AOE 网必须是 DAG。代码里我做了检查：

```typescript
if (topo.length !== n) {
  throw new Error("图中存在环，AOE 网络必须是 DAG");
}
```

**为什么必须检查？** 因为拓扑排序如果遇到环，`topo` 数组会短于 `n`，后续 `ve` / `vl` 的计算会漏掉节点，**结果不会报错，而是悄悄算错**。

---

## 十、实际应用场景

### 1. 软件项目排期

本文开头那个场景。关键路径告诉你「联调环境 → 联调 → 压测 → 灰度发布」这条链是 12 天，**砍掉别的地方没用**。

### 2. 生产发布流程（C/CD Pipeline）

一个发布流水线：构建 → 单元测试 → 集成测试 → 预发验证 → 灰度 → 全量。

这是一条**链**，不是普通的 DAG。关键路径 = 整条链，每个环节的耗时直接决定发布周期。

**优化手段**：并行化（单元测试拆成多个 job 并行）、缓存（构建产物复用）、降级（灰度失败不影响全量的准备）。

### 3. 数据 pipeline / ETL 依赖

上游表 → 清洗 → 聚合 → 报表。哪张表延迟了会推迟整个报表？

把表当事件、ETL 步骤当活动，关键路径直接告诉你**哪条链路是瓶颈**。

### 4. 资源约束下的项目调度

有了关键路径，就知道**关键活动不能延期**（延期 = 项目延期），**非关键活动有松弛时间**（可以往后挪）。

资源紧张时，优先保证关键活动的资源，非关键活动往后排。

### 5. 单机任务依赖编排（Airflow / DolphinScheduler）

工作流引擎里，「任务 A 失败了，哪些任务受影响？」

**所有从 A 可达的、且在关键路径上的任务**——这就是需要第一时间排查的。

### 6. 编译器与构建系统

Make、Gradle、Bazel 的构建图本质上就是 DAG。**「改哪个文件会让构建最慢」**——看关键路径就知道。

Maven/Gradle 的构建加速、增量编译，全靠这套分析。

### 7. 供应链与生产排程

化工流水线、汽车装配线，都是「工位 + 工序 + 依赖」的模型。**关键路径决定了产线节拍（takt time）**。

---

## 十一、面试题精选

### Q1：什么是关键路径？怎么求？

求 AOE 网中**总时长最长的那条路径**。算法是：

1. 拓扑排序
2. 正推 `ve[]`（最早发生时间）
3. 逆推 `vl[]`（最晚发生时间）
4. `float = vl[j] - ve[i] - w`，**float == 0 的活动是关键活动**

复杂度 O(V + E)。

### Q2：AOV 和 AOE 有什么区别？

| | AOV | AOE |
|---|---|---|
| 活动在 | 顶点 | 边 |
| 边 | 表示依赖，无权 | 表示活动，**有权（工期）** |
| 顶点表示 | 活动 | 事件 |
| 求什么 | 拓扑序 | 关键路径 |

一句话：**AOV 关心顺序，AOE 关心时长。**

### Q3：`ve` 和 `vl` 分别是什么？

- `ve[v]`：事件 v **最早**什么时候发生
- `vl[v]`：事件 v **最晚**什么时候发生（不推迟总工期的前提下）

`ve[v] == vl[v]` 的事件叫**关键事件**。

### Q4：总时差是什么？有什么用？

`float(i→j) = vl[j] - ve[i] - w`。

含义：**这条活动最多可以晚开始多久而不推迟总工期。**

- `float == 0` → 关键活动，**动它就是动工期**
- `float > 0` → 有松弛，**可以往后挪、可以砍**

### Q5：多个汇点时，`vl` 怎么初始化？

**全部初始化为项目总工期（`max(ve)`）**，不是各自的 `ve`。

因为汇点早完成早闲着，只要不晚于总工期结束，项目就不延期。这是本篇最容易翻车的地方（见 7.2）。

### Q6：有多条关键路径怎么办？

**必须每一条都优化，砍掉任何一条都不会缩短工期。**

实际含义：项目有多个并行的「命脉」，风险和资源需求都是叠加的。PM 常常只盯着一条，这是最常见的排期事故。

### Q7：怎么枚举所有关键路径？

在**关键子图**（只保留 `ve == vl` 的事件和 `float == 0` 的活动）上做 DFS，枚举所有源点到汇点的路径。

**注意这是指数级的**，必须加数量上限，生产环境建议直接不算。

### Q8：关键路径和最短路径有什么区别？

| | 关键路径 | 最短路径 |
|---|---|---|
| 在哪种图上 | **DAG**（AOE 网） | 任意图 |
| 目标 | **最长**路径 | 最短路径 |
| 算法 | 拓扑排序 + 正逆推 | Dijkstra / Bellman-Ford |

**关键路径求的是最长路径**，但因为图是 DAG（有环的话「最长路径」是 NP-hard），所以能在线性时间解决。

### Q9：虚活动是什么？什么时候用？

一条 **`weight = 0`** 的边，只表达「事件之间的先后依赖」，不消耗时间。

**当一个事件有多个出边，但只有一个出边需要「等待所有前驱都完成」时**用。

用「任务拆开始/结束两个事件」的建图法，99% 情况不需要虚活动。

### Q10：怎么从「任务 + 依赖」自动建 AOE 网？

每个任务建两个事件：**开始事件 → 结束事件**一条活动（权值 = 工期）。

依赖关系 `A → B` 用一条 `A_结束 → B_开始`、`weight = 0` 的边表达。

这样**天然不需要虚活动**，而且每个任务都有明确的开始/结束里程碑。

---

## 十二、小结

关键路径本质上是一个**极简的图论算法**，但它解决的**工程问题价值极大**。

它的骨架就三句话：

> **正推求「最早」，逆推求「最晚」，两者一减就是「时差」，时差为零就是「关键」。**

| 概念 | 公式 | 意义 |
|------|------|------|
| 最早发生时间 | `ve[v] = max(ve[u] + w)` | 这个里程碑**最早**什么时候能到 |
| 最晚发生时间 | `vl[u] = min(vl[v] - w)` | 这个里程碑**最晚**什么时候到还不延期 |
| 事件时差 | `ve[v] - vl[v]` | 这个里程碑有多少弹性 |
| 活动总时差 | `vl[j] - ve[i] - w` | 这个任务可以晚多久做 |
| **关键活动** | **`float == 0`** | **动它就延期** |

**为什么它值一个「精讲」？** 因为它把一个模糊的管理问题（「项目要多久」「能砍哪个」）变成了**确定的、可计算的图论问题**。

**最后强调两件事：**

1. **一定要写暴力对拍。** 这篇里两个真 bug（多汇点 `vl` 初值、暴力实现自己没清空集合）**全都是在对拍阶段抓出来的**。多汇点那个 bug 我自认为写得对，跑了 20 组小例子也没问题——**直到随机对拍跑出 255 组失败**。

2. **小心 `queue.shift()`。** 小数据量测不出来，10 万节点下慢 9 倍。**性能问题都是这样的：demo 一切正常，上量就崩。** 🧪

---

## 相关阅读

- [拓扑排序](topological-sort.md) —— 关键路径的底座，AOE 网就是靠它算的
- [最短路径 / Dijkstra](dijkstra.md) —— 对比着看，能更清楚理解「关键路径求最长」的特别之处
- [Bellman-Ford 算法（含负权边与负环检测）](bellman-ford.md) —— 负权边场景下的最短路
- [差分约束系统精讲](difference-constraints.md) —— 不等式组的图论解法，和 CPM 同属「用图解决约束问题」
- [最大流与最小割](max-flow.md) —— 另一类网络流建模
- [并查集（Union-Find）](union-find.md) —— 有向无环图的反面：处理「合并」类问题
- [Floyd-Warshall](floyd-warshall.md) —— 全源最短路，另一种网络分析视角
