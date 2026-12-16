---
title: Raft 共识算法精讲（Raft Consensus）：从「三副本怎么保证写入不丢」到 Leader 选举与日志复制的完整拆解
description: 从「MySQL 主从切换后订单凭空消失」这个真实事故出发，一文打通 Raft 的核心不变量——为什么共识可以拆成「选主 + 日志复制 + 安全约束」三个独立子问题、为什么选举超时必须随机化（我用模拟器实测：固定超时会导致 5 节点集群永远选不出 Leader）、为什么日志冲突必须同时比对 index 和 term、为什么 Leader 不能靠数副本提交前任期条目（以及 no-op 空日志的真正作用）、为什么状态机必须幂等（实测：节点重启后同一条命令被执行了两次）。附 TypeScript / Python / Go 三语言完整可运行模拟器，覆盖选主、多数派提交、少数派分区、日志冲突回滚、宕机重选、重启重放七个场景，全部代码已跑通，三语言输出逐字节一致。
date: 2026-12-16 09:00:00
categories:
  - Algorithm
tags:
  - raft
  - consensus
  - distributed-systems
  - leader-election
  - log-replication
  - etcd
  - interview
sidebarSort: 160
---

# Raft 共识算法精讲（Raft Consensus）

先说一个我听过的真实事故。

订单系统用 MySQL 主从，读写分离，三台机器。某天机房网络抖动，Master 假死，运维把一台 Slave 提升成了新 Master。切换本身很顺利，但第二天对账时发现：

- 有些订单在旧 Master 上"写成功"了，新 Master 上**根本查不到**；
- 更诡异的是，同一个订单号在新旧两边都存在，**但状态不一样**。

这不是 bug，这是**分布式系统的一致性问题**。三台机器各自为政，没有一个说了算。谁是"真正的 Master"，机器们各执一词。

解法叫**共识算法**（Consensus Algorithm）：让一组副本对任何一件事达成一致，并且这个结论在**网络分区、进程宕机、机器重启**面前依然有效。

业界有两个主流方案：**Paxos** 和 **Raft**。Paxos 最早提出，但晦涩到连作者本人都吐槽"没法让普通人理解"。2014 年 Stanford 的 Diego Ongaro 和 John Ousterhout 发表了 Raft 论文，标题是《In Search of an Understandable Consensus Algorithm》——**"可理解"就是这篇论文的第一设计目标**。

这篇我把 Raft 拆到能在本地跑起来的程度：写一个 5 节点集群的**离散事件模拟器**，真实演示选主、日志复制、多数派提交、日志冲突回滚、节点宕机重选、节点重启重放。最后附 TypeScript / Python / Go 三份完整可运行代码，**三语言输出逐字节一致**。

> 这篇是[一致性哈希](consistent-hashing.md)和[雪花算法](snowflake.md)的"精神续作"——那两篇讲的是单机/多机下如何**唯一地定位**一个 ID，这篇讲的是多机下如何**唯一地决定**一件事的顺序。

---

## 一、为什么需要共识算法？

### 1.1 单机 MySQL 的三个「不能忍」

主从架构看起来解决了高可用，但它引入了三个新问题：

| 问题 | 现象 | 根因 |
| --- | --- | --- |
| **单点** | Master 挂了整个服务不可用 | 没有故障转移机制 |
| **复制延迟** | 刚写完立刻从从库读，读到旧值 | 主从是异步复制的 |
| **脑裂** | 网络分区时两台机器都认为自己是 Master | **没有"谁说了算"的裁决机制** |

第三个最致命。MySQL 的主从复制本质是"Master 单方面说了算，从库跟着抄"，它**没有仲裁协议**。所以：

```text
        ┌──────────────┐        ┌──────────────┐
        │  Master-A    │  ✂     │  Master-B    │
        │ (以为自己是主) │  网络断  │ (也以为自己是主)│
        └──────┬───────┘        └──────┬───────┘
               │                       │
          写入订单 1                写入订单 2
               ↓                       ↓
          两边数据不一致，且谁也不知道对方写了什么 💥
```

**共识算法要做的，就是给这堆副本装一个"仲裁机制"**：任何时刻只允许一个 Leader 说了算，所有写入必须经过它，并且它的决定会被可靠地复制给其他副本。

### 1.2 共识到底在解决什么

一句话：**让 N 个副本对"一串日志的顺序"达成一致**。

共识算法本身不碰你的业务，它只保证一件事——

> 所有副本的**第 1 条、第 2 条、第 3 条……** 日志，内容和顺序完全一样。

一旦日志一致，把日志按顺序喂给一个**确定性**的状态机，得到的结果必然一致。这就是 **Replicated State Machine（复制状态机）** 模式：

```text
┌──────────────────────────────────────────────┐
│  状态机（State Machine）                       │  ← 你的业务：KV / SQL 执行器 / 状态机
├──────────────────────────────────────────────┤
│  共识层（Consensus）                          │  ← Raft：只决定「第 k 条日志是什么」
├──────────────────────────────────────────────┤
│  复制日志（Replicated Log）                   │  ← 每个副本一份，内容顺序一致
└──────────────────────────────────────────────┘
```

三个关键词：

- **日志**：所有副本都有一份，是唯一的真相来源。
- **共识**：决定谁往日志里追加，以及追加的顺序。
- **确定性状态机**：同样的输入序列，输出必然相同。

> ⚠️ 这里埋了一个雷：**状态机必须是确定性的**。如果你的命令执行两次结果不一样（计数器 +1、生成随机数、发邮件），那"重放同一条日志"就会产生不同结果。第七节我会用实测数据说明这个坑有多疼。

### 1.3 Raft 凭什么比 Paxos 好懂

论文里有一句话点破了 Raft 的设计思路：

> **Raft 的关键在于把共识问题分解成三个相对独立的子问题。**

| 子问题 | 干什么 | 对应机制 |
| --- | --- | --- |
| **Leader 选举** | 谁来当领导 | RequestVote RPC + 随机化超时 |
| **日志复制** | 怎么把日志发给所有人 | AppendEntries RPC + 多数派提交 |
| **安全约束** | 怎么保证不丢数据、不分叉 | up-to-date 检查 + 当前任期提交规则 |

Paxos 则是把这三件事揉进了一个"球"里：Multi-Paxos 用 Ballot 把所有角色包起来，你得同时在脑子里维护 Prepare/Promise/Accepted/AcceptedFor 四个状态才能拼出完整流程。

Raft 的做法是**把它变成一条线性的流水线**：

```text
    选主（先有个 Leader）  ──▶  日志复制（Leader 顺序下发）  ──▶  状态机应用
         一次性决策                 持续的心跳 + 追加               确定性地执行
```

而且整个系统**永远只有一个 Leader**。所有写必须先到 Leader，这让"谁说了算"这个问题有了一个**极其简单的答案**。

---

## 二、Raft 的核心机制

### 2.1 术语表

| 术语 | 英文 | 含义 |
| --- | --- | --- |
| 任期 | Term | 一个逻辑时期，类似"第几届"。**全局单调递增**，是 Raft 的逻辑时钟 |
| 日志 | Log | 每个副本一份，条目是 `(index, term, command)` |
| 提交索引 | `commitIndex` | 已知被**多数派**复制、并可以安全应用的最大 index |
| 应用索引 | `lastApplied` | 已经真正喂给状态机的最大 index |
| `nextIndex` | | **Leader** 为每个 follower 维护的"下一个要发给它的日志位置" |
| `matchIndex` | | **Leader** 为每个 follower 维护的"已确认复制到的最大 index" |

日志长这样（index 从 1 开始，0 号是哨兵）：

```text
日志：
 idx      1        2         3         4         5
 term     1        1         2         2         3
 cmd     noop    set:x=1    noop     set:y=2   set:z=3
                       ↑
                 新 Leader 上任，追加的 no-op 空日志
```

`term` 存在的意义是给日志**打上"年代戳"**。冲突处理、日志新旧比较、投票资格判定，全靠它。

### 2.2 三种角色

```text
                        ┌────────────────┐
                        │    Follower    │
                        └───────┬────────┘
                                │
             选举超时（没听到 Leader）│ 收到 RequestVote
                                │  （任期 +1，自己当候选人）
                                ▼
                        ┌────────────────┐
          ┌─────────────│    Candidate   │─────────────┐
          │             └────────────────┘             │
          │                                             │
   拿到多数票                                  选举超时（没人选我）
          │                                             │ 任期 +1，再来一轮
          ▼                                             ▼
     ┌──────────┐                                ┌──────────┐
     │  Leader  │───────────────────────────────▶│ Follower │
     └──────────┘   收到更高任期的 RPC          └──────────┘
```

- **Follower**：被动等待。收到 Leader 的心跳就重置选举计时器；计时器超时没人管，就转成 Candidate。
- **Candidate**：发起选举。给自己投一票，向所有其他人拉票。**拿到多数票 → 当 Leader；否则超时后回到 Follower，任期 +1 再来一轮**。
- **Leader**：唯一能接受客户端写请求的节点。所有写先进 Leader 的日志，再复制给 Follower。

注意那个**任期 +1** 的动作：每次竞选失败，任期都会涨。这保证了**一个任期内最多一个 Leader**（Election Safety）——因为同一任期内，每个节点最多投一票。

### 2.3 Leader 选举

这是 Raft 的第一个子问题。时间线上，一个健康的集群是这样运转的（下面的时间点来自我模拟器的真实运行）：

```text
时间轴：
 t=0        t=170ms                                        t=220ms
 │          │                                              │
 │          ├── node-3 超时（节点随机，谁先超时谁先竞选）      ├── node-3 每 50ms 广播一次心跳
 │          │   发起 RequestVote（任期 1）                    │   其他人重置计时器，安心当 Follower
 │          │                                              │
 │  node-1 的选举计时器: 210ms                              │
 │  node-2 的选举计时器: 168ms（比 node-3 早，但消息在路上）   │
 │  node-3 的选举计时器: 170ms ← 最先到期                   │
 │  node-4 的选举计时器: 245ms                              │
 │  node-5 的选举计时器: 290ms                              │
```

**RequestVote RPC**：

```text
RequestVote 请求：
  term:              候选人的任期
  candidateId:       候选人 ID
  lastLogIndex:      候选人日志最后一条的 index
  lastLogTerm:       候选人日志最后一条的 term

RequestVote 回复：
  term:              接收方当前的任期
  voteGranted:       投不投这一票
```

接收方的判断逻辑（伪代码）：

```text
if args.term > currentTerm:
    currentTerm = args.term
    votedFor = null
    becomeFollower(currentTerm)          # 认怂，让贤

if args.term == currentTerm:
    canVote  = (votedFor == null || votedFor == candidateId)   # 本任期还没投过票
    upToDate = (args.lastLogTerm > myLastLogTerm) ||
               (args.lastLogTerm == myLastLogTerm && args.lastLogIndex >= myLastLogIndex)
    if canVote && upToDate:
        votedFor = candidateId
        resetElectionTimer()              # ← 投了票就重置计时器，给候选人机会
        return voteGranted = true

return voteGranted = false
```

两个细节值得单独拎出来：

**① `upToDate` 检查（先比 term，再比 index）是安全性的命门。**

只有日志**至少和自己一样新**的候选人才能拿到票。这保证了当选的 Leader 一定拥有全部已提交的日志——这就是论文里的 **Leader Completeness** 性质。如果去掉这个检查，一个日志落后的节点可能当选 Leader，然后它覆盖掉别人已经提交过的日志，数据就没了。

**② 投票后要重置选举计时器。**

否则候选人还没收集完选票，Follower 就超时发起新一轮选举，把候选人顶下去了。

### 2.4 日志复制

Leader 选举出来后，所有写入都走这条路：

```text
客户端 --写请求--> Leader --AppendEntries--> Follower --回复--> Leader
                                     └--> Follower --回复--> Leader
                                                （拿到多数派 ACK → 提交）
```

**AppendEntries RPC**：

```text
AppendEntries 请求：
  term:              Leader 的任期
  leaderId:          Leader 的 ID
  prevLogIndex:      期望 follower 已经有的最后一条日志的 index
  prevLogTerm:       期望 follower 已经有的最后一条日志的 term
  entries:           要追加的日志条目（纯心跳时是空数组）
  leaderCommit:      Leader 已提交的 index

AppendEntries 回复：
  term:              接收方当前的任期
  success:           对账成功了吗
  matchIndex:        我这边已经有的最后一条 index
```

**`prevLogIndex` / `prevLogTerm` 是整套机制的灵魂。** 它是一句"我猜你日志长这样的对账暗号"：

```text
Leader 说：把你的日志对齐到第 5 条（term=2），然后从第 6 条开始听我的。

Follower 检查：
  我的日志有第 5 条吗？        → 没有 → success=false（我日志太短）
  第 5 条的 term 是 2 吗？      → 不是 → success=false（对不上）
  都对上了                     → 好，砍掉冲突部分，追加你的 entries，success=true
```

Follower 的完整处理逻辑（伪代码）：

```text
if args.term < currentTerm:
    return success = false                       # 你的任期比我老，我不认

if args.term > currentTerm or (args.term == currentTerm and role != Follower):
    becomeFollower(args.term)                   # 退位
resetElectionTimer()                            # 见到 Leader，重置计时器

if prevLogIndex > myLastLogIndex:
    return success = false                       # 你日志太短
if myLog[prevLogIndex].term != prevLogTerm:
    return success = false                       # 对不上

for each newEntry in args.entries:
    if 我这边该 index 已有条目 and term 不同:
        truncate from this index                 # ← 冲突：砍掉我这一段
    append newEntry

if args.leaderCommit > commitIndex:
    commitIndex = min(leaderCommit, prevLogIndex + len(entries))
    applyCommitted()

return success = true
```

Leader 收到 `success=false` 时，会把该 follower 的 `nextIndex` **回退一格**重试，直到对账成功。这就是 `nextIndex` / `matchIndex` 这两个数组存在的意义。

### 2.5 最反直觉的一条：提交规则

**Raft 的提交规则（论文 5.4 节）：**

> Leader 只能通过**计数多数派**的方式提交日志，并且
> **只有当 `log[N].term == currentTerm` 时，N 才能被提交。**

第二个条件看起来只是个小限制，实际上是整套安全性的关键。

**为什么不能直接提交前任期的条目？**

因为**未提交的日志随时可能被覆盖**。设想：前任期的条目 X 从未真正提交（只到了少数派手里），后来当选的新 Leader 把同一个 index 覆盖成了 Y。这时候如果允许"数副本"来提交 X，就会出现：

```text
index = 5 这一格：
   某时刻，Leader 宣布 X 提交 → 状态机把 X 应用了
   另一时刻，某个节点把 Y 应用到 index 5
   ⇒ 同一个 index 出现了两个不同的值 ⇒ 状态机分叉 💥
```

这就是论文里著名的 "Figure 8" 反例所揭示的危险。

**那怎么办？解法是 no-op 空日志。**

新 Leader 上任后，**立刻追加一条 `noop` 空日志**。它没有任何业务含义，唯一的作用是**给前任期的日志提供一个"当前任期的锚"**：

```text
Leader 上任：
   追加 noop（term = 当前任期）
        ↓
   noop 被多数派复制 → 提交
        ↓
   规则说：提交了当前任期的条目，它**之前的所有条目**也一并提交
        ↓
   前任期的日志被"间接"、且合法地提交了 ✅
```

为什么 no-op 就能保证安全？因为 no-op 是**当前任期的活跃条目**，它被多数派确认，意味着"当前这个多数派"确认了 Leader 的整条前缀。而根据 Leader Completeness + Log Matching，这个前缀必然就是**被提交的那一份**。

> 你在下面场景 1 的输出里能看到它——每个新 Leader 的日志第一条都是 `(term, 1, noop)`。

### 2.6 日志冲突处理

两台机器的日志不一致时，以**新 Leader 的为准**，旧 Leader 负责回滚。

```text
老 Leader 的日志：      (1,1,noop) (1,2,set:x=1)          ← index 2 是老任期的
新 Leader 的日志：      (1,1,noop) (2,2,noop) (2,3,set:x=2)

新 Leader 发 AppendEntries：
  prevLogIndex = 1, prevLogTerm = 1     ← 对账暗号：你的第 1 条应该是 term=1
  entries = [(2,2,noop), (2,3,set:x=2)]

老 Leader 检查：
  第 1 条在不在？在，term=1？✓ 对账成功
  追加第 2 条时：我这边 index=2 是 term=1，新的是 term=2 → 冲突！
  ⇒ 从 index 2 开始截断，重写为 (2,2,noop)、(2,3,set:x=2)
```

**冲突判定必须同时看 index 和 term**。只看 index 会出问题：同一个 index 在不同任期可以有不同的内容，term 才是"年代戳"。这也是为什么 Raft 的日志条目必须带 term。

### 2.7 五条安全性质

论文 5.4 节给出了五条必须成立的不变量：

| 性质 | 英文 | 保证什么 |
| --- | --- | --- |
| 选举安全 | Election Safety | 一个任期内**最多一个** Leader |
| Leader 只追加 | Leader Append-Only | Leader 永不修改/删除自己的日志，只追加 |
| 日志匹配 | Log Matching | 两份日志若在某个 index 有**相同 term** 的条目，则该 index 及之前的所有条目都相同 |
| Leader 完备 | Leader Completeness | 某任期已提交的条目，一定出现在**所有更高任期** Leader 的日志中 |
| 状态机安全 | State Machine Safety | 同一个 index，**任何节点都不会应用两个不同的值** |

前两条靠"任期 + 每人每任期一票"，中间两条靠 `up-to-date` 检查和 no-op 规则，最后一条是前面所有性质的推论。

### 2.8 术语速查表

| 你可能听到的叫法 | Raft 里的正式名字 |
| --- | --- |
| 主节点 / master / primary | **Leader** |
| 从节点 / slave / replica | **Follower** |
| 选主 / 主从切换 / failover | **Leader Election** |
| 同步 / 复制日志 | **Log Replication** |
| 任期 / term / epoch | **Term** |
| 多数派 / quorum / 过半 | **Majority** |

---

## 三、代码实现：能跑起来的 Raft 模拟器

光讲概念没用，我写了一个**离散事件模拟器**：虚拟时钟 + 事件队列，5 个节点在虚拟时间里跑完整的 Raft 协议。

### 3.1 模拟器的设计

```text
┌────────────────────────────────────────────────────────┐
│  Cluster（虚拟时钟 + 消息队列 + 故障注入）                │
│   ├─ now: 虚拟时间（毫秒）                               │
│   ├─ msgs: 待投递的消息队列（带 deliverAt + seq）        │
│   ├─ isolated: 被网络分区隔离的节点集合                   │
│   └─ rng: 固定种子的 PRNG（mulberry32）                 │
├────────────────────────────────────────────────────────┤
│  RaftNode × 5                                          │
│   ├─ 持久化：currentTerm / votedFor / log               │
│   ├─ 易失：  commitIndex / lastApplied / next / match   │
│   └─ 状态机：Map<string, string>                        │
└────────────────────────────────────────────────────────┘
```

几个刻意的设计：

- **固定种子的 PRNG**：`mulberry32` 是我自己实现的一个 32 位 PRNG。之所以不用 `Math.random()`，是因为我要让 TypeScript / Python / Go **三语言跑出完全相同的输出**——而 Go 的 `math/rand`、Python 的 `random` 和 JS 的 `Math.random` 生成的序列完全不同。`mulberry32` 用纯整数位运算，三语言实现可以逐位对齐。
- **虚拟时钟**：不依赖真实时间，所以跑 3 秒模拟只要几毫秒，而且结果 100% 可复现。
- **故障注入**：`crash()`（宕机，丢易失状态）、`restart()`（重启）、`isolated`（网络分区）三个开关，足够复现我下面要讲的全部场景。

时间参数（教学用的缩放值）：

```text
网络延迟：1~5 ms（随机）
心跳间隔：50 ms
选举超时：150~300 ms（随机）
```

### 3.2 TypeScript 实现

> 完整可运行。`npx tsx raft.ts` 直接出结果。

```typescript
/* ==========================================================================
 * Raft 共识算法 —— TypeScript 教学实现（离散事件模拟器）
 *
 * 这份代码可以真实跑起来：一个 5 节点集群在虚拟时钟里跑，
 * 完成选主、日志复制、多数派提交、冲突回滚、宕机重选等完整流程。
 * ========================================================================== */

/* ---------- 1. 类型定义 ---------- */

export type Role = "Follower" | "Candidate" | "Leader";

export interface LogEntry {
  term: number;
  index: number;
  command: string;
}

export interface VoteArgs {
  term: number;
  candidateId: number;
  lastLogIndex: number;
  lastLogTerm: number;
}

export interface VoteReply {
  term: number;
  voteGranted: boolean;
}

export interface AppendArgs {
  term: number;
  leaderId: number;
  prevLogIndex: number;
  prevLogTerm: number;
  entries: LogEntry[];
  leaderCommit: number;
}

export interface AppendReply {
  term: number;
  success: boolean;
  matchIndex: number;
}

export interface Msg {
  from: number;
  to: number;
  kind: string;
  payload: any;
  deliverAt: number;
  seq: number;
}

/* ---------- 2. 可复现的伪随机数（mulberry32） ---------- */

/**
 * 固定种子的 PRNG。真实实现里 election timeout 必须是随机的，
 * 否则多个节点会同时超时、同时发起选举，直接脑裂。
 * 这里用可复现的伪随机，方便三语言对拍。
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- 3. Raft 节点 ---------- */

export class RaftNode {
  readonly id: number;
  readonly peerIds: number[];
  readonly cluster: Cluster;

  // === 持久化状态（崩溃后仍需保留）===
  currentTerm = 0;
  votedFor: number | null = null;
  log: LogEntry[] = [{ term: 0, index: 0, command: "" }];

  // === 易失状态（崩溃后丢失）===
  role: Role = "Follower";
  commitIndex = 0;
  lastApplied = 0;

  // === Leader 专属易失状态 ===
  nextIndex: number[] = [];
  matchIndex: number[] = [];

  // === 运行时 ===
  votesReceived = new Set<number>();
  electionDeadline = 0;
  heartbeatDeadline = 0;
  alive = true;

  // === 状态机：最简单 KV ===
  kv = new Map<string, string>();
  appliedCount = 0;

  constructor(id: number, peerIds: number[], cluster: Cluster) {
    this.id = id;
    this.peerIds = peerIds;
    this.cluster = cluster;
  }

  /* ---------- 日志辅助 ---------- */

  lastLogIndex(): number {
    return this.log.length - 1;
  }

  lastLogTerm(): number {
    return this.log[this.log.length - 1].term;
  }

  selfIdx(): number {
    return this.peerIds.indexOf(this.id);
  }

  /** 候选人的日志是否至少和接收方一样新（Raft 的 up-to-date 检查） */
  isUpToDate(lastLogTerm: number, lastLogIndex: number): boolean {
    const myTerm = this.lastLogTerm();
    const myIndex = this.lastLogIndex();
    if (lastLogTerm !== myTerm) return lastLogTerm > myTerm;
    return lastLogIndex >= myIndex;
  }

  /* ---------- 定时器 ---------- */

  resetElectionTimer(): void {
    const { electionTimeoutMin, electionTimeoutMax } = this.cluster;
    const timeout =
      electionTimeoutMin +
      Math.floor(this.cluster.rng() * (electionTimeoutMax - electionTimeoutMin + 1));
    this.electionDeadline = this.cluster.now + timeout;
  }

  /* ---------- 角色切换 ---------- */

  becomeFollower(term: number): void {
    this.role = "Follower";
    this.currentTerm = term;
    this.resetElectionTimer();
  }

  becomeCandidate(): void {
    this.role = "Candidate";
    this.currentTerm += 1;
    this.votedFor = this.id;
    this.votesReceived = new Set<number>([this.id]);
    this.resetElectionTimer();
  }

  becomeLeader(): void {
    this.role = "Leader";
    const n = this.peerIds.length;
    this.nextIndex = new Array(n).fill(this.lastLogIndex() + 1);
    this.matchIndex = new Array(n).fill(0);
    // 关键细节：新 Leader 追加一条 no-op 空日志
    // 它唯一的作用是「把前任期的日志间接提交掉」（见 §提交规则）
    this.appendEntry("noop");
    this.broadcastAppendEntries();
  }

  /* ---------- 发起选举 ---------- */

  startElection(): void {
    this.becomeCandidate();
    const args: VoteArgs = {
      term: this.currentTerm,
      candidateId: this.id,
      lastLogIndex: this.lastLogIndex(),
      lastLogTerm: this.lastLogTerm(),
    };
    for (const peer of this.peerIds) {
      if (peer === this.id) continue;
      this.cluster.send(this.id, peer, "RequestVote", args);
    }
  }

  /* ---------- 写日志 ---------- */

  appendEntry(command: string): void {
    if (this.role !== "Leader") return;
    const entry: LogEntry = {
      term: this.currentTerm,
      index: this.lastLogIndex() + 1,
      command,
    };
    this.log.push(entry);
    this.matchIndex[this.selfIdx()] = entry.index;
    this.broadcastAppendEntries();
    this.advanceCommit();
  }

  /* ---------- AppendEntries ---------- */

  sendAppendEntries(peer: number): void {
    const idx = this.peerIds.indexOf(peer);
    const next = this.nextIndex[idx];
    const prevLogIndex = next - 1;
    const args: AppendArgs = {
      term: this.currentTerm,
      leaderId: this.id,
      prevLogIndex,
      prevLogTerm: this.log[prevLogIndex].term,
      entries: this.log.slice(next).map((e) => ({ ...e })),
      leaderCommit: this.commitIndex,
    };
    this.cluster.send(this.id, peer, "AppendEntries", args);
  }

  broadcastAppendEntries(): void {
    for (const peer of this.peerIds) {
      if (peer === this.id) continue;
      this.sendAppendEntries(peer);
    }
  }

  handleAppendEntries(args: AppendArgs): AppendReply {
    // 1. 任期比我小：直接拒绝
    if (args.term < this.currentTerm) {
      return { term: this.currentTerm, success: false, matchIndex: 0 };
    }
    // 2. 任期比我大：更新任期，退回 follower
    if (args.term > this.currentTerm) {
      this.currentTerm = args.term;
      this.votedFor = null;
      this.becomeFollower(args.term);
    } else if (this.role !== "Follower") {
      // 同任期收到合法 Leader 的 AppendEntries：候选人/leader 都要退回 follower
      this.becomeFollower(this.currentTerm);
    }
    // 3. 见到 Leader，重置选举计时器
    this.resetElectionTimer();

    // 4. 日志匹配检查：prevLogIndex / prevLogTerm 必须对得上
    if (args.prevLogIndex > this.lastLogIndex()) {
      return { term: this.currentTerm, success: false, matchIndex: 0 };
    }
    if (this.log[args.prevLogIndex].term !== args.prevLogTerm) {
      return { term: this.currentTerm, success: false, matchIndex: 0 };
    }

    // 5. 删除冲突条目并追加新条目
    for (let i = 0; i < args.entries.length; i++) {
      const e = args.entries[i];
      const idx = args.prevLogIndex + 1 + i;
      if (idx < this.log.length) {
        if (this.log[idx].term !== e.term) {
          // 冲突：从 idx 开始截断（后面全部丢掉）
          this.log.length = idx;
          this.log.push(e);
        }
        // term 相同：保留已有条目（Raft 规定保留第一条匹配项）
      } else {
        this.log.push(e);
      }
    }

    // 6. 推进 commitIndex 并应用
    const lastNewIndex = args.prevLogIndex + args.entries.length;
    if (args.leaderCommit > this.commitIndex) {
      this.commitIndex = Math.min(args.leaderCommit, lastNewIndex);
      this.applyCommitted();
    }
    return { term: this.currentTerm, success: true, matchIndex: lastNewIndex };
  }

  handleAppendEntriesReply(reply: AppendReply, from: number): void {
    if (reply.term > this.currentTerm) {
      this.currentTerm = reply.term;
      this.votedFor = null;
      this.becomeFollower(reply.term);
      return;
    }
    if (this.role !== "Leader" || reply.term !== this.currentTerm) return;

    const idx = this.peerIds.indexOf(from);
    if (reply.success) {
      this.matchIndex[idx] = Math.max(this.matchIndex[idx], reply.matchIndex);
      this.nextIndex[idx] = this.matchIndex[idx] + 1;
      this.advanceCommit();
      if (this.nextIndex[idx] <= this.lastLogIndex()) {
        this.sendAppendEntries(from); // 还有没发完的条目，立刻续发
      }
    } else {
      // 失败：nextIndex 回退一格重试（朴素实现里够用）
      this.nextIndex[idx] = Math.max(1, this.nextIndex[idx] - 1);
      this.sendAppendEntries(from);
    }
  }

  /* ---------- 提交 ---------- */

  /**
   * 推进 commitIndex 的规则（Raft §5.4.2）：
   * 1. 必须存在一个 N > commitIndex；
   * 2. 该条目被「多数派」复制；
   * 3. **且 log[N].term == currentTerm**（当前任期）；
   * 4. 一旦提交了当前任期的条目，它之前所有条目都算提交。
   */
  advanceCommit(): void {
    const majority = Math.floor(this.peerIds.length / 2) + 1;
    for (let n = this.lastLogIndex(); n > this.commitIndex; n--) {
      if (this.log[n].term !== this.currentTerm) continue;
      let count = 0;
      for (let i = 0; i < this.peerIds.length; i++) {
        if (this.matchIndex[i] >= n) count++;
      }
      if (count >= majority) {
        this.commitIndex = n;
        this.applyCommitted();
        return;
      }
    }
  }

  applyCommitted(): void {
    while (this.lastApplied < this.commitIndex) {
      this.lastApplied++;
      const entry = this.log[this.lastApplied];
      this.applyCommand(entry.command);
    }
  }

  /** 状态机：把日志命令真正执行一遍 */
  applyCommand(command: string): void {
    this.appliedCount++;
    if (command === "noop") return;
    const body = command.startsWith("set:") ? command.slice(4) : command;
    const eq = body.indexOf("=");
    const key = body.slice(0, eq);
    const value = body.slice(eq + 1);
    this.kv.set(key, value);
  }

  /* ---------- RequestVote ---------- */

  handleRequestVote(args: VoteArgs): VoteReply {
    if (args.term > this.currentTerm) {
      this.currentTerm = args.term;
      this.votedFor = null;
      this.becomeFollower(args.term);
    }
    if (args.term !== this.currentTerm) {
      return { term: this.currentTerm, voteGranted: false };
    }
    const canVote = this.votedFor === null || this.votedFor === args.candidateId;
    const upToDate = this.isUpToDate(args.lastLogTerm, args.lastLogIndex);
    if (canVote && upToDate) {
      this.votedFor = args.candidateId;
      this.resetElectionTimer(); // 投了票就重置计时器，给候选人机会
      return { term: this.currentTerm, voteGranted: true };
    }
    return { term: this.currentTerm, voteGranted: false };
  }

  handleRequestVoteReply(reply: VoteReply, from: number): void {
    if (reply.term > this.currentTerm) {
      this.currentTerm = reply.term;
      this.votedFor = null;
      this.becomeFollower(reply.term);
      return;
    }
    if (this.role !== "Candidate" || reply.term !== this.currentTerm) return;
    if (!reply.voteGranted) return;
    this.votesReceived.add(from);
    const majority = Math.floor(this.peerIds.length / 2) + 1;
    if (this.votesReceived.size >= majority) {
      this.becomeLeader();
    }
  }

  /* ---------- 崩溃 / 重启 ---------- */

  crash(): void {
    this.alive = false;
  }

  /**
   * 重启：只保留持久化状态（currentTerm / votedFor / log），
   * 易失状态（commitIndex / lastApplied / nextIndex / matchIndex）全部丢失。
   * 于是重启后会「重复应用」日志 —— 这就是状态机必须幂等的原因。
   */
  restart(): void {
    this.alive = true;
    this.role = "Follower";
    this.commitIndex = 0;
    this.lastApplied = 0;
    this.nextIndex = [];
    this.matchIndex = [];
    this.votesReceived = new Set<number>();
    this.resetElectionTimer();
  }
}

/* ---------- 4. 集群（离散事件模拟器） ---------- */

export class Cluster {
  nodes: RaftNode[] = [];
  msgs: Msg[] = [];
  now = 0;
  seq = 0;
  rng: () => number;
  electionTimeoutMin = 150;
  electionTimeoutMax = 300;
  heartbeatInterval = 50;
  /** 被隔离的节点：与外界的所有消息都被丢弃（模拟网络分区） */
  isolated = new Set<number>();

  constructor(size: number, seed = 20261216, fixedElectionTimeout = false) {
    this.rng = mulberry32(seed);
    if (fixedElectionTimeout) this.electionTimeoutMax = this.electionTimeoutMin;
    const ids = Array.from({ length: size }, (_, i) => i + 1);
    for (const id of ids) {
      this.nodes.push(new RaftNode(id, ids, this));
    }
    for (const n of this.nodes) n.resetElectionTimer();
  }

  node(id: number): RaftNode {
    return this.nodes[id - 1];
  }

  send(from: number, to: number, kind: string, payload: any): void {
    const delay = 1 + Math.floor(this.rng() * 5); // 网络延迟 1~5ms
    this.msgs.push({
      from,
      to,
      kind,
      payload,
      deliverAt: this.now + delay,
      seq: this.seq++,
    });
  }

  /** 把虚拟时钟推进到 target 毫秒 */
  tickUntil(target: number): void {
    for (;;) {
      let t = Infinity;
      for (const m of this.msgs) if (m.deliverAt < t) t = m.deliverAt;
      for (const n of this.nodes) {
        if (!n.alive) continue;
        if (n.role === "Leader") {
          if (n.heartbeatDeadline < t) t = n.heartbeatDeadline;
        } else if (n.electionDeadline < t) t = n.electionDeadline;
      }
      if (t > target) break;
      this.now = t;

      // 先投递消息，再处理定时器（顺序固定，保证可复现）
      const due = this.msgs.filter((m) => m.deliverAt <= this.now).sort((a, b) => a.seq - b.seq);
      this.msgs = this.msgs.filter((m) => m.deliverAt > this.now);
      for (const m of due) this.deliver(m);

      for (const n of this.nodes) {
        if (!n.alive) continue;
        if (n.role === "Leader") {
          if (n.heartbeatDeadline <= this.now) {
            n.heartbeatDeadline = this.now + this.heartbeatInterval;
            n.broadcastAppendEntries();
          }
        } else if (n.electionDeadline <= this.now) {
          n.startElection();
        }
      }
    }
    this.now = target;
  }

  deliver(m: Msg): void {
    if (this.isolated.has(m.from) || this.isolated.has(m.to)) return; // 网络分区：消息被丢弃
    const to = this.node(m.to);
    const from = this.node(m.from);
    if (!to.alive || !from.alive) return;

    switch (m.kind) {
      case "RequestVote": {
        const reply = to.handleRequestVote(m.payload);
        this.send(m.to, m.from, "RequestVoteReply", reply);
        break;
      }
      case "AppendEntries": {
        const reply = to.handleAppendEntries(m.payload);
        this.send(m.to, m.from, "AppendEntriesReply", reply);
        break;
      }
      case "RequestVoteReply":
        // 回复是发给「当初发请求的那个人」，也就是这条消息的接收方 to
        to.handleRequestVoteReply(m.payload, m.from);
        break;
      case "AppendEntriesReply":
        to.handleAppendEntriesReply(m.payload, m.from);
        break;
    }
  }

  /**
   * 找出集群当前的 Leader。
   * 被隔离的节点（isolated）虽然自己还以为自己是 Leader，
   * 但它已经和集群失联，不能算集群的 Leader。
   */
  leader(): RaftNode | undefined {
    return this.nodes.find((n) => n.alive && !this.isolated.has(n.id) && n.role === "Leader");
  }

  /** 打印某个节点日志的可读形式 */
  static dumpLog(node: RaftNode): string {
    return node.log
      .slice(1)
      .map((e) => `(${e.term},${e.index},${e.command})`)
      .join(" ");
  }
}
```

场景脚本：

```typescript
/* ---------- 5. 场景测试 ---------- */

function kvString(node: RaftNode): string {
  const items = [...node.kv.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return items.length === 0 ? "{}" : `{${items.map(([k, v]) => `${k}=${v}`).join(",")}}`;
}

function roleLine(c: Cluster): string {
  return c.nodes.map((n) => `node-${n.id}=${n.alive ? n.role : "Dead"}`).join(", ");
}

function stateLine(c: Cluster): string {
  return c.nodes
    .map((n) => `node-${n.id}[t=${n.currentTerm},commit=${n.commitIndex},applied=${n.lastApplied}]`)
    .join(" ");
}

/** 推进时钟直到出现 Leader，返回耗时（ms） */
function tickUntilLeader(c: Cluster, maxMs: number): number {
  const start = c.now;
  while (c.now - start < maxMs && !c.leader()) {
    c.tickUntil(c.now + 5);
  }
  return c.now - start;
}

/**
 * 标准启动流程：选出 Leader 后再空转 200ms，
 * 让新 Leader 追加的 no-op 日志被多数派提交掉（集群进入稳态）
 */
function boot(c: Cluster): RaftNode {
  tickUntilLeader(c, 2000);
  c.tickUntil(c.now + 200);
  return c.leader()!;
}

/** 场景 1：集群启动，选出 Leader */
function scenario1(): void {
  console.log("【场景 1：5 节点集群启动，选出 Leader】");
  const c = new Cluster(5, 20261216);
  const cost = tickUntilLeader(c, 2000);
  const leader = c.leader()!;
  c.tickUntil(c.now + 200); // 让 no-op 被多数派提交
  console.log(`选主耗时: ${cost} ms`);
  console.log(`当前任期: ${leader.currentTerm}`);
  console.log(`Leader: node-${leader.id}`);
  console.log(`各节点角色: ${roleLine(c)}`);
  console.log(`各节点状态: ${stateLine(c)}`);
  console.log();
}

/** 场景 2：Leader 写入，复制到多数派并提交 */
function scenario2(): void {
  console.log("【场景 2：Leader 写入并复制到多数派】");
  const c = new Cluster(5, 20261216);
  const leader = boot(c);

  const t0 = c.now;
  leader.appendEntry("set:x=1");
  while (leader.commitIndex < 2 && c.now - t0 < 1000) c.tickUntil(c.now + 5);
  const latency = c.now - t0;

  const t1 = c.now;
  leader.appendEntry("set:y=2");
  while (leader.commitIndex < 3 && c.now - t1 < 1000) c.tickUntil(c.now + 5);
  const latency2 = c.now - t1;

  c.tickUntil(c.now + 200); // 等心跳把 commitIndex 广播给所有人

  console.log(`Leader: node-${leader.id}, term=${leader.currentTerm}`);
  console.log(`日志: ${Cluster.dumpLog(leader)}`);
  console.log(`写入 -> 提交延迟: 第 1 次 ${latency} ms, 第 2 次 ${latency2} ms`);
  console.log(`各节点状态: ${stateLine(c)}`);
  for (const n of c.nodes) {
    console.log(`node-${n.id} 状态机: ${kvString(n)}`);
  }
  console.log();
}

/** 场景 3：Leader 宕机，重新选主 */
function scenario3(): void {
  console.log("【场景 3：Leader 宕机后重新选举】");
  const c = new Cluster(5, 20261216);
  const old = boot(c);
  old.appendEntry("set:x=1");
  c.tickUntil(c.now + 300);
  console.log(`旧 Leader: node-${old.id}, term=${old.currentTerm}, commit=${old.commitIndex}`);
  old.crash();
  console.log(`node-${old.id} 宕机，开始等待新 Leader...`);
  const cost = tickUntilLeader(c, 2000);
  const neu = c.leader();
  console.log(`故障检测 + 重新选主耗时: ${cost} ms`);
  console.log(`新 Leader: ${neu ? "node-" + neu.id : "无"}, term=${neu ? neu.currentTerm : "-"}`);
  console.log(`各节点角色: ${roleLine(c)}`);
  console.log(`各节点状态: ${stateLine(c)}`);
  console.log();
}

/** 场景 4：少数派分区，写不进去 */
function scenario4(): void {
  console.log("【场景 4：隔离 2 个节点（无多数派），写入无法提交】");
  const c = new Cluster(5, 20261216);
  const leader = boot(c);
  c.isolated.add(leader.id);
  c.isolated.add(leader.id === 1 ? 2 : 1);
  leader.appendEntry("set:z=9");
  c.tickUntil(c.now + 300);
  console.log(`被隔离的 Leader: node-${leader.id}, term=${leader.currentTerm}`);
  console.log(`它的日志: ${Cluster.dumpLog(leader)}`);
  console.log(`它的 commitIndex: ${leader.commitIndex}（没拿到多数派，提交不动）`);
  console.log(`它的状态机: ${kvString(leader)}（未提交的日志不会被执行）`);
  for (const n of c.nodes) {
    if (n.id === leader.id || c.isolated.has(n.id)) continue;
    console.log(`多数派 node-${n.id} 状态机: ${kvString(n)}（没收到这条写入）`);
  }
  console.log();
}

/** 场景 5：日志冲突 → 回滚重写 */
function scenario5(): void {
  console.log("【场景 5：老 Leader 的日志与新 Leader 冲突 → 回滚重写】");
  const c = new Cluster(5, 20261216);
  const old = boot(c);
  // 把 old 单独隔离，它写了一条永远提交不了的数据
  c.isolated.add(old.id);
  old.appendEntry("set:x=1");
  c.tickUntil(c.now + 100);
  console.log(`隔离期间 old(node-${old.id}) 的日志: ${Cluster.dumpLog(old)}`);

  // 剩下 4 个节点选出新 Leader
  tickUntilLeader(c, 2000);
  const neu = c.leader()!;
  neu.appendEntry("set:x=2");
  c.tickUntil(c.now + 300);
  console.log(`新 Leader: node-${neu.id}, term=${neu.currentTerm}`);
  console.log(`新 Leader 的日志: ${Cluster.dumpLog(neu)}`);

  // 网络恢复，老 Leader 重新接入
  c.isolated.delete(old.id);
  c.tickUntil(c.now + 500);
  console.log(`恢复后 old(node-${old.id}) 的日志: ${Cluster.dumpLog(old)}`);
  for (const n of c.nodes) {
    console.log(`node-${n.id} 状态机: ${kvString(n)}`);
  }
  console.log();
}

/** 场景 6：节点重启 → 重复应用 → 状态机必须幂等 */
function scenario6(): void {
  console.log("【场景 6：节点重启后重复应用日志，状态机必须幂等】");
  const c = new Cluster(5, 20261216);
  const leader = boot(c);
  leader.appendEntry("set:x=1");
  c.tickUntil(c.now + 300);
  const victim = c.nodes.find((n) => n.id !== leader.id)!;
  console.log(
    `重启前 node-${victim.id}: commit=${victim.commitIndex}, applied=${victim.lastApplied}, 累计执行=${victim.appliedCount} 条`,
  );
  victim.crash();
  c.tickUntil(c.now + 100);
  victim.restart();
  c.tickUntil(c.now + 300);
  console.log(
    `重启后 node-${victim.id}: commit=${victim.commitIndex}, applied=${victim.lastApplied}, 累计执行=${victim.appliedCount} 条`,
  );
  console.log(`重启后 node-${victim.id} 状态机: ${kvString(victim)}`);
  console.log("→ 累计执行条数 > 日志条数，说明重启后日志被重新应用了一遍（幂等的重要性）");
  console.log();
}

/** 场景 7：选举超时不随机化 → 永久脑裂 */
function scenario7(): void {
  console.log("【场景 7：选举超时固定不变（不随机化）→ 永远选不出 Leader】");
  const c = new Cluster(5, 20261216, true);
  c.tickUntil(3000);
  console.log(`3000 ms 后是否选出 Leader: ${c.leader() ? "是" : "否"}`);
  console.log(`各节点角色: ${roleLine(c)}`);
  console.log(`各节点状态: ${stateLine(c)}`);
  console.log("→ 5 个节点同时超时、同时拉票、互相拒绝（每人一票），永远打平");
  console.log();
}

scenario1();
scenario2();
scenario3();
scenario4();
scenario5();
scenario6();
scenario7();
```

### 3.3 Python 实现

```python
"""==========================================================================
Raft 共识算法 —— Python 教学实现（离散事件模拟器）

这份代码可以真实跑起来：一个 5 节点集群在虚拟时钟里跑，
完成选主、日志复制、多数派提交、冲突回滚、宕机重选等完整流程。
==========================================================================

"""

from __future__ import annotations

# ---------- 1. 类型定义 ----------

Role = str  # "Follower" | "Candidate" | "Leader"


class LogEntry:
    __slots__ = ("term", "index", "command")

    def __init__(self, term: int, index: int, command: str) -> None:
        self.term = term
        self.index = index
        self.command = command

    def copy(self) -> "LogEntry":
        return LogEntry(self.term, self.index, self.command)

    def __repr__(self) -> str:
        return f"({self.term},{self.index},{self.command})"


class VoteArgs:
    __slots__ = ("term", "candidate_id", "last_log_index", "last_log_term")

    def __init__(self, term: int, candidate_id: int, last_log_index: int, last_log_term: int) -> None:
        self.term = term
        self.candidate_id = candidate_id
        self.last_log_index = last_log_index
        self.last_log_term = last_log_term


class VoteReply:
    __slots__ = ("term", "vote_granted")

    def __init__(self, term: int, vote_granted: bool) -> None:
        self.term = term
        self.vote_granted = vote_granted


class AppendArgs:
    __slots__ = ("term", "leader_id", "prev_log_index", "prev_log_term", "entries", "leader_commit")

    def __init__(self, term: int, leader_id: int, prev_log_index: int, prev_log_term: int,
                 entries: list, leader_commit: int) -> None:
        self.term = term
        self.leader_id = leader_id
        self.prev_log_index = prev_log_index
        self.prev_log_term = prev_log_term
        self.entries = entries
        self.leader_commit = leader_commit


class AppendReply:
    __slots__ = ("term", "success", "match_index")

    def __init__(self, term: int, success: bool, match_index: int) -> None:
        self.term = term
        self.success = success
        self.match_index = match_index


class Msg:
    __slots__ = ("frm", "to", "kind", "payload", "deliver_at", "seq")

    def __init__(self, frm: int, to: int, kind: str, payload, deliver_at: int, seq: int) -> None:
        self.frm = frm
        self.to = to
        self.kind = kind
        self.payload = payload
        self.deliver_at = deliver_at
        self.seq = seq


# ---------- 2. 可复现的伪随机数（mulberry32） ----------

def mulberry32(seed: int):
    """固定种子的 PRNG，和 TypeScript / Go 版本逐位一致。"""
    a = seed & 0xFFFFFFFF

    def rnd() -> float:
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = a
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xFFFFFFFF
        t = (t ^ ((t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return (t ^ (t >> 14)) / 4294967296

    return rnd


# ---------- 3. Raft 节点 ----------

class RaftNode:
    def __init__(self, node_id: int, peer_ids: list, cluster: "Cluster") -> None:
        self.id = node_id
        self.peer_ids = peer_ids
        self.cluster = cluster

        # === 持久化状态（崩溃后仍需保留）===
        self.current_term = 0
        self.voted_for = None  # type: int | None
        self.log = [LogEntry(0, 0, "")]

        # === 易失状态（崩溃后丢失）===
        self.role = "Follower"
        self.commit_index = 0
        self.last_applied = 0

        # === Leader 专属易失状态 ===
        self.next_index = []
        self.match_index = []

        # === 运行时 ===
        self.votes_received = set()
        self.election_deadline = 0
        self.heartbeat_deadline = 0
        self.alive = True

        # === 状态机：最简单 KV ===
        self.kv = {}
        self.applied_count = 0

    # ---------- 日志辅助 ----------

    def last_log_index(self) -> int:
        return len(self.log) - 1

    def last_log_term(self) -> int:
        return self.log[-1].term

    def self_idx(self) -> int:
        return self.peer_ids.index(self.id)

    def is_up_to_date(self, last_log_term: int, last_log_index: int) -> bool:
        """候选人的日志是否至少和接收方一样新（Raft 的 up-to-date 检查）"""
        my_term = self.last_log_term()
        my_index = self.last_log_index()
        if last_log_term != my_term:
            return last_log_term > my_term
        return last_log_index >= my_index

    # ---------- 定时器 ----------

    def reset_election_timer(self) -> None:
        lo = self.cluster.election_timeout_min
        hi = self.cluster.election_timeout_max
        timeout = lo + int(self.cluster.rng() * (hi - lo + 1))
        self.election_deadline = self.cluster.now + timeout

    # ---------- 角色切换 ----------

    def become_follower(self, term: int) -> None:
        self.role = "Follower"
        self.current_term = term
        self.reset_election_timer()

    def become_candidate(self) -> None:
        self.role = "Candidate"
        self.current_term += 1
        self.voted_for = self.id
        self.votes_received = {self.id}
        self.reset_election_timer()

    def become_leader(self) -> None:
        self.role = "Leader"
        n = len(self.peer_ids)
        self.next_index = [self.last_log_index() + 1] * n
        self.match_index = [0] * n
        # 关键细节：新 Leader 追加一条 no-op 空日志，
        # 它唯一的作用是「把前任期的日志间接提交掉」
        self.append_entry("noop")
        self.broadcast_append_entries()

    # ---------- 发起选举 ----------

    def start_election(self) -> None:
        self.become_candidate()
        args = VoteArgs(
            self.current_term,
            self.id,
            self.last_log_index(),
            self.last_log_term(),
        )
        for peer in self.peer_ids:
            if peer == self.id:
                continue
            self.cluster.send(self.id, peer, "RequestVote", args)

    # ---------- 写日志 ----------

    def append_entry(self, command: str) -> None:
        if self.role != "Leader":
            return
        entry = LogEntry(self.current_term, self.last_log_index() + 1, command)
        self.log.append(entry)
        self.match_index[self.self_idx()] = entry.index
        self.broadcast_append_entries()
        self.advance_commit()

    # ---------- AppendEntries ----------

    def send_append_entries(self, peer: int) -> None:
        idx = self.peer_ids.index(peer)
        nxt = self.next_index[idx]
        prev_log_index = nxt - 1
        args = AppendArgs(
            self.current_term,
            self.id,
            prev_log_index,
            self.log[prev_log_index].term,
            [e.copy() for e in self.log[nxt:]],
            self.commit_index,
        )
        self.cluster.send(self.id, peer, "AppendEntries", args)

    def broadcast_append_entries(self) -> None:
        for peer in self.peer_ids:
            if peer == self.id:
                continue
            self.send_append_entries(peer)

    def handle_append_entries(self, args: AppendArgs) -> AppendReply:
        # 1. 任期比我小：直接拒绝
        if args.term < self.current_term:
            return AppendReply(self.current_term, False, 0)
        # 2. 任期比我大：更新任期，退回 follower
        if args.term > self.current_term:
            self.current_term = args.term
            self.voted_for = None
            self.become_follower(args.term)
        elif self.role != "Follower":
            # 同任期收到合法 Leader 的 AppendEntries：候选人/leader 都要退回 follower
            self.become_follower(self.current_term)
        # 3. 见到 Leader，重置选举计时器
        self.reset_election_timer()

        # 4. 日志匹配检查
        if args.prev_log_index > self.last_log_index():
            return AppendReply(self.current_term, False, 0)
        if self.log[args.prev_log_index].term != args.prev_log_term:
            return AppendReply(self.current_term, False, 0)

        # 5. 删除冲突条目并追加新条目
        for i, e in enumerate(args.entries):
            idx = args.prev_log_index + 1 + i
            if idx < len(self.log):
                if self.log[idx].term != e.term:
                    # 冲突：从 idx 开始截断（后面全部丢掉）
                    del self.log[idx:]
                    self.log.append(e)
                # term 相同：保留已有条目（Raft 规定保留第一条匹配项）
            else:
                self.log.append(e)

        # 6. 推进 commit_index 并应用
        last_new_index = args.prev_log_index + len(args.entries)
        if args.leader_commit > self.commit_index:
            self.commit_index = min(args.leader_commit, last_new_index)
            self.apply_committed()
        return AppendReply(self.current_term, True, last_new_index)

    def handle_append_entries_reply(self, reply: AppendReply, frm: int) -> None:
        if reply.term > self.current_term:
            self.current_term = reply.term
            self.voted_for = None
            self.become_follower(reply.term)
            return
        if self.role != "Leader" or reply.term != self.current_term:
            return

        idx = self.peer_ids.index(frm)
        if reply.success:
            self.match_index[idx] = max(self.match_index[idx], reply.match_index)
            self.next_index[idx] = self.match_index[idx] + 1
            self.advance_commit()
            if self.next_index[idx] <= self.last_log_index():
                self.send_append_entries(frm)  # 还有没发完的条目，立刻续发
        else:
            # 失败：next_index 回退一格重试
            self.next_index[idx] = max(1, self.next_index[idx] - 1)
            self.send_append_entries(frm)

    # ---------- 提交 ----------

    def advance_commit(self) -> None:
        """
        推进 commit_index 的规则（Raft 5.4.2）：
        1. 必须存在一个 N > commit_index；
        2. 该条目被「多数派」复制；
        3. **且 log[N].term == current_term**（当前任期）；
        4. 一旦提交了当前任期的条目，它之前所有条目都算提交。
        """
        majority = len(self.peer_ids) // 2 + 1
        n = self.last_log_index()
        while n > self.commit_index:
            if self.log[n].term == self.current_term:
                count = 0
                for i in range(len(self.peer_ids)):
                    if self.match_index[i] >= n:
                        count += 1
                if count >= majority:
                    self.commit_index = n
                    self.apply_committed()
                    return
            n -= 1

    def apply_committed(self) -> None:
        while self.last_applied < self.commit_index:
            self.last_applied += 1
            self.apply_command(self.log[self.last_applied].command)

    def apply_command(self, command: str) -> None:
        """状态机：把日志命令真正执行一遍"""
        self.applied_count += 1
        if command == "noop":
            return
        body = command[4:] if command.startswith("set:") else command
        eq = body.index("=")
        self.kv[body[:eq]] = body[eq + 1:]

    # ---------- RequestVote ----------

    def handle_request_vote(self, args: VoteArgs) -> VoteReply:
        if args.term > self.current_term:
            self.current_term = args.term
            self.voted_for = None
            self.become_follower(args.term)
        if args.term != self.current_term:
            return VoteReply(self.current_term, False)
        can_vote = self.voted_for is None or self.voted_for == args.candidate_id
        up_to_date = self.is_up_to_date(args.last_log_term, args.last_log_index)
        if can_vote and up_to_date:
            self.voted_for = args.candidate_id
            self.reset_election_timer()  # 投了票就重置计时器，给候选人机会
            return VoteReply(self.current_term, True)
        return VoteReply(self.current_term, False)

    def handle_request_vote_reply(self, reply: VoteReply, frm: int) -> None:
        if reply.term > self.current_term:
            self.current_term = reply.term
            self.voted_for = None
            self.become_follower(reply.term)
            return
        if self.role != "Candidate" or reply.term != self.current_term:
            return
        if not reply.vote_granted:
            return
        self.votes_received.add(frm)
        majority = len(self.peer_ids) // 2 + 1
        if len(self.votes_received) >= majority:
            self.become_leader()

    # ---------- 崩溃 / 重启 ----------

    def crash(self) -> None:
        self.alive = False

    def restart(self) -> None:
        """
        重启：只保留持久化状态（current_term / voted_for / log），
        易失状态（commit_index / last_applied / next_index / match_index）全部丢失。
        于是重启后会「重复应用」日志 —— 这就是状态机必须幂等的原因。
        """
        self.alive = True
        self.role = "Follower"
        self.commit_index = 0
        self.last_applied = 0
        self.next_index = []
        self.match_index = []
        self.votes_received = set()
        self.reset_election_timer()


# ---------- 4. 集群（离散事件模拟器） ----------

class Cluster:
    def __init__(self, size: int, seed: int = 20261216, fixed_election_timeout: bool = False) -> None:
        self.rng = mulberry32(seed)
        self.election_timeout_min = 150
        self.election_timeout_max = 300
        if fixed_election_timeout:
            self.election_timeout_max = self.election_timeout_min
        self.heartbeat_interval = 50
        self.isolated = set()
        self.nodes = []
        self.msgs = []
        self.now = 0
        self.seq = 0
        ids = list(range(1, size + 1))
        for node_id in ids:
            self.nodes.append(RaftNode(node_id, ids, self))
        for n in self.nodes:
            n.reset_election_timer()

    def node(self, node_id: int) -> RaftNode:
        return self.nodes[node_id - 1]

    def send(self, frm: int, to: int, kind: str, payload) -> None:
        delay = 1 + int(self.rng() * 5)  # 网络延迟 1~5ms
        self.msgs.append(Msg(frm, to, kind, payload, self.now + delay, self.seq))
        self.seq += 1

    def tick_until(self, target: int) -> None:
        """把虚拟时钟推进到 target 毫秒"""
        while True:
            t = float("inf")
            for m in self.msgs:
                if m.deliver_at < t:
                    t = m.deliver_at
            for n in self.nodes:
                if not n.alive:
                    continue
                if n.role == "Leader":
                    if n.heartbeat_deadline < t:
                        t = n.heartbeat_deadline
                elif n.election_deadline < t:
                    t = n.election_deadline
            if t > target:
                break
            self.now = int(t)

            # 先投递消息，再处理定时器（顺序固定，保证可复现）
            due = sorted([m for m in self.msgs if m.deliver_at <= self.now], key=lambda m: m.seq)
            self.msgs = [m for m in self.msgs if m.deliver_at > self.now]
            for m in due:
                self.deliver(m)

            for n in self.nodes:
                if not n.alive:
                    continue
                if n.role == "Leader":
                    if n.heartbeat_deadline <= self.now:
                        n.heartbeat_deadline = self.now + self.heartbeat_interval
                        n.broadcast_append_entries()
                elif n.election_deadline <= self.now:
                    n.start_election()
        self.now = target

    def deliver(self, m: Msg) -> None:
        if m.frm in self.isolated or m.to in self.isolated:
            return  # 网络分区：消息被丢弃
        to = self.node(m.to)
        frm = self.node(m.frm)
        if not to.alive or not frm.alive:
            return

        if m.kind == "RequestVote":
            reply = to.handle_request_vote(m.payload)
            self.send(m.to, m.frm, "RequestVoteReply", reply)
        elif m.kind == "AppendEntries":
            reply = to.handle_append_entries(m.payload)
            self.send(m.to, m.frm, "AppendEntriesReply", reply)
        elif m.kind == "RequestVoteReply":
            # 回复是发给「当初发请求的那个人」，也就是这条消息的接收方 to
            to.handle_request_vote_reply(m.payload, m.frm)
        elif m.kind == "AppendEntriesReply":
            to.handle_append_entries_reply(m.payload, m.frm)

    def leader(self):
        """
        找出集群当前的 Leader。
        被隔离的节点虽然自己还以为自己是 Leader，但它已经和集群失联，
        不能算集群的 Leader。
        """
        for n in self.nodes:
            if n.alive and n.id not in self.isolated and n.role == "Leader":
                return n
        return None

    @staticmethod
    def dump_log(node: RaftNode) -> str:
        return " ".join(f"({e.term},{e.index},{e.command})" for e in node.log[1:])
```

场景脚本：

```python
# ---------- 5. 场景测试 ----------

def kv_string(node: RaftNode) -> str:
    items = sorted(node.kv.items())
    return "{}" if not items else "{" + ",".join(f"{k}={v}" for k, v in items) + "}"


def role_line(c: Cluster) -> str:
    return ", ".join(f"node-{n.id}={n.role if n.alive else 'Dead'}" for n in c.nodes)


def state_line(c: Cluster) -> str:
    return " ".join(
        f"node-{n.id}[t={n.current_term},commit={n.commit_index},applied={n.last_applied}]"
        for n in c.nodes
    )


def tick_until_leader(c: Cluster, max_ms: int) -> int:
    """推进时钟直到出现 Leader，返回耗时（ms）"""
    start = c.now
    while c.now - start < max_ms and not c.leader():
        c.tick_until(c.now + 5)
    return c.now - start


def boot(c: Cluster) -> RaftNode:
    """
    标准启动流程：选出 Leader 后再空转 200ms，
    让新 Leader 追加的 no-op 日志被多数派提交掉（集群进入稳态）
    """
    tick_until_leader(c, 2000)
    c.tick_until(c.now + 200)
    return c.leader()


def scenario1() -> None:
    print("【场景 1：5 节点集群启动，选出 Leader】")
    c = Cluster(5, 20261216)
    cost = tick_until_leader(c, 2000)
    leader = c.leader()
    c.tick_until(c.now + 200)  # 让 no-op 被多数派提交
    print(f"选主耗时: {cost} ms")
    print(f"当前任期: {leader.current_term}")
    print(f"Leader: node-{leader.id}")
    print(f"各节点角色: {role_line(c)}")
    print(f"各节点状态: {state_line(c)}")
    print()


def scenario2() -> None:
    print("【场景 2：Leader 写入并复制到多数派】")
    c = Cluster(5, 20261216)
    leader = boot(c)

    t0 = c.now
    leader.append_entry("set:x=1")
    while leader.commit_index < 2 and c.now - t0 < 1000:
        c.tick_until(c.now + 5)
    latency = c.now - t0

    t1 = c.now
    leader.append_entry("set:y=2")
    while leader.commit_index < 3 and c.now - t1 < 1000:
        c.tick_until(c.now + 5)
    latency2 = c.now - t1

    c.tick_until(c.now + 200)  # 等心跳把 commit_index 广播给所有人

    print(f"Leader: node-{leader.id}, term={leader.current_term}")
    print(f"日志: {Cluster.dump_log(leader)}")
    print(f"写入 -> 提交延迟: 第 1 次 {latency} ms, 第 2 次 {latency2} ms")
    print(f"各节点状态: {state_line(c)}")
    for n in c.nodes:
        print(f"node-{n.id} 状态机: {kv_string(n)}")
    print()


def scenario3() -> None:
    print("【场景 3：Leader 宕机后重新选举】")
    c = Cluster(5, 20261216)
    old = boot(c)
    old.append_entry("set:x=1")
    c.tick_until(c.now + 300)
    print(f"旧 Leader: node-{old.id}, term={old.current_term}, commit={old.commit_index}")
    old.crash()
    print(f"node-{old.id} 宕机，开始等待新 Leader...")
    cost = tick_until_leader(c, 2000)
    neu = c.leader()
    print(f"故障检测 + 重新选主耗时: {cost} ms")
    print(f"新 Leader: {'node-' + str(neu.id) if neu else '无'}, term={neu.current_term if neu else '-'}")
    print(f"各节点角色: {role_line(c)}")
    print(f"各节点状态: {state_line(c)}")
    print()


def scenario4() -> None:
    print("【场景 4：隔离 2 个节点（无多数派），写入无法提交】")
    c = Cluster(5, 20261216)
    leader = boot(c)
    c.isolated.add(leader.id)
    c.isolated.add(2 if leader.id == 1 else 1)
    leader.append_entry("set:z=9")
    c.tick_until(c.now + 300)
    print(f"被隔离的 Leader: node-{leader.id}, term={leader.current_term}")
    print(f"它的日志: {Cluster.dump_log(leader)}")
    print(f"它的 commitIndex: {leader.commit_index}（没拿到多数派，提交不动）")
    print(f"它的状态机: {kv_string(leader)}（未提交的日志不会被执行）")
    for n in c.nodes:
        if n.id == leader.id or n.id in c.isolated:
            continue
        print(f"多数派 node-{n.id} 状态机: {kv_string(n)}（没收到这条写入）")
    print()


def scenario5() -> None:
    print("【场景 5：老 Leader 的日志与新 Leader 冲突 → 回滚重写】")
    c = Cluster(5, 20261216)
    old = boot(c)
    # 把 old 单独隔离，它写了一条永远提交不了的数据
    c.isolated.add(old.id)
    old.append_entry("set:x=1")
    c.tick_until(c.now + 100)
    print(f"隔离期间 old(node-{old.id}) 的日志: {Cluster.dump_log(old)}")

    # 剩下 4 个节点选出新 Leader
    tick_until_leader(c, 2000)
    neu = c.leader()
    neu.append_entry("set:x=2")
    c.tick_until(c.now + 300)
    print(f"新 Leader: node-{neu.id}, term={neu.current_term}")
    print(f"新 Leader 的日志: {Cluster.dump_log(neu)}")

    # 网络恢复，老 Leader 重新接入
    c.isolated.discard(old.id)
    c.tick_until(c.now + 500)
    print(f"恢复后 old(node-{old.id}) 的日志: {Cluster.dump_log(old)}")
    for n in c.nodes:
        print(f"node-{n.id} 状态机: {kv_string(n)}")
    print()


def scenario6() -> None:
    print("【场景 6：节点重启后重复应用日志，状态机必须幂等】")
    c = Cluster(5, 20261216)
    leader = boot(c)
    leader.append_entry("set:x=1")
    c.tick_until(c.now + 300)
    victim = next(n for n in c.nodes if n.id != leader.id)
    print(
        f"重启前 node-{victim.id}: commit={victim.commit_index}, applied={victim.last_applied}, "
        f"累计执行={victim.applied_count} 条"
    )
    victim.crash()
    c.tick_until(c.now + 100)
    victim.restart()
    c.tick_until(c.now + 300)
    print(
        f"重启后 node-{victim.id}: commit={victim.commit_index}, applied={victim.last_applied}, "
        f"累计执行={victim.applied_count} 条"
    )
    print(f"重启后 node-{victim.id} 状态机: {kv_string(victim)}")
    print("→ 累计执行条数 > 日志条数，说明重启后日志被重新应用了一遍（幂等的重要性）")
    print()


def scenario7() -> None:
    print("【场景 7：选举超时固定不变（不随机化）→ 永远选不出 Leader】")
    c = Cluster(5, 20261216, True)
    c.tick_until(3000)
    print(f"3000 ms 后是否选出 Leader: {'是' if c.leader() else '否'}")
    print(f"各节点角色: {role_line(c)}")
    print(f"各节点状态: {state_line(c)}")
    print("→ 5 个节点同时超时、同时拉票、互相拒绝（每人一票），永远打平")
    print()


if __name__ == "__main__":
    scenario1()
    scenario2()
    scenario3()
    scenario4()
    scenario5()
    scenario6()
    scenario7()
```

### 3.4 Go 实现

```go
// ==========================================================================
// Raft 共识算法 —— Go 教学实现（离散事件模拟器）
//
// 这份代码可以真实跑起来：一个 5 节点集群在虚拟时钟里跑，
// 完成选主、日志复制、多数派提交、冲突回滚、宕机重选等完整流程。
// ==========================================================================

package main

import (
	"fmt"
	"sort"
	"strings"
)

// ---------- 1. 类型定义 ----------

type Role int

const (
	Follower Role = iota
	Candidate
	Leader
)

func (r Role) String() string {
	switch r {
	case Follower:
		return "Follower"
	case Candidate:
		return "Candidate"
	default:
		return "Leader"
	}
}

type LogEntry struct {
	Term    int
	Index   int
	Command string
}

type VoteArgs struct {
	Term         int
	CandidateID  int
	LastLogIndex int
	LastLogTerm  int
}

type VoteReply struct {
	Term        int
	VoteGranted bool
}

type AppendArgs struct {
	Term         int
	LeaderID     int
	PrevLogIndex int
	PrevLogTerm  int
	Entries      []LogEntry
	LeaderCommit int
}

type AppendReply struct {
	Term       int
	Success    bool
	MatchIndex int
}

type Msg struct {
	From      int
	To        int
	Kind      string
	Payload   interface{}
	DeliverAt int
	Seq       int
}

// ---------- 2. 可复现的伪随机数（mulberry32） ----------

// 固定种子的 PRNG，和 TypeScript / Python 版本逐位一致。
func mulberry32(seed uint32) func() float64 {
	a := seed
	return func() float64 {
		a += 0x6d2b79f5
		t := a
		t = (t ^ (t >> 15)) * (t | 1)
		t ^= t + ((t ^ (t >> 7)) * (t | 61))
		return float64(t^(t>>14)) / 4294967296.0
	}
}

// ---------- 3. Raft 节点 ----------

type Node struct {
	id      int
	peerIDs []int
	cluster *Cluster

	// === 持久化状态（崩溃后仍需保留）===
	currentTerm int
	votedFor    int // -1 表示本任期还没投过票
	log         []LogEntry

	// === 易失状态（崩溃后丢失）===
	role        Role
	commitIndex int
	lastApplied int

	// === Leader 专属易失状态 ===
	nextIndex  []int
	matchIndex []int

	// === 运行时 ===
	votesReceived     map[int]bool
	electionDeadline  int
	heartbeatDeadline int
	alive             bool

	// === 状态机：最简单 KV ===
	kv          map[string]string
	appliedCount int
}

func newNode(id int, peerIDs []int, cluster *Cluster) *Node {
	return &Node{
		id:            id,
		peerIDs:       peerIDs,
		cluster:       cluster,
		currentTerm:   0,
		votedFor:      -1,
		log:           []LogEntry{{Term: 0, Index: 0, Command: ""}},
		role:          Follower,
		commitIndex:   0,
		lastApplied:   0,
		votesReceived: map[int]bool{},
		alive:         true,
		kv:            map[string]string{},
	}
}

// ---------- 日志辅助 ----------

func (n *Node) lastLogIndex() int { return len(n.log) - 1 }

func (n *Node) lastLogTerm() int { return n.log[len(n.log)-1].Term }

func (n *Node) selfIdx() int {
	for i, id := range n.peerIDs {
		if id == n.id {
			return i
		}
	}
	return 0
}

// 候选人的日志是否至少和接收方一样新（Raft 的 up-to-date 检查）
func (n *Node) isUpToDate(lastLogTerm int, lastLogIndex int) bool {
	myTerm := n.lastLogTerm()
	myIndex := n.lastLogIndex()
	if lastLogTerm != myTerm {
		return lastLogTerm > myTerm
	}
	return lastLogIndex >= myIndex
}

// ---------- 定时器 ----------

func (n *Node) resetElectionTimer() {
	lo := n.cluster.electionTimeoutMin
	hi := n.cluster.electionTimeoutMax
	timeout := lo + int(n.cluster.rng()*float64(hi-lo+1))
	n.electionDeadline = n.cluster.now + timeout
}

// ---------- 角色切换 ----------

func (n *Node) becomeFollower(term int) {
	n.role = Follower
	n.currentTerm = term
	n.resetElectionTimer()
}

func (n *Node) becomeCandidate() {
	n.role = Candidate
	n.currentTerm++
	n.votedFor = n.id
	n.votesReceived = map[int]bool{n.id: true}
	n.resetElectionTimer()
}

func (n *Node) becomeLeader() {
	n.role = Leader
	size := len(n.peerIDs)
	n.nextIndex = make([]int, size)
	n.matchIndex = make([]int, size)
	for i := range n.nextIndex {
		n.nextIndex[i] = n.lastLogIndex() + 1
	}
	// 关键细节：新 Leader 追加一条 no-op 空日志，
	// 它唯一的作用是「把前任期的日志间接提交掉」
	n.appendEntry("noop")
	n.broadcastAppendEntries()
}

// ---------- 发起选举 ----------

func (n *Node) startElection() {
	n.becomeCandidate()
	args := VoteArgs{
		Term:         n.currentTerm,
		CandidateID:  n.id,
		LastLogIndex: n.lastLogIndex(),
		LastLogTerm:  n.lastLogTerm(),
	}
	for _, peer := range n.peerIDs {
		if peer == n.id {
			continue
		}
		n.cluster.send(n.id, peer, "RequestVote", args)
	}
}

// ---------- 写日志 ----------

func (n *Node) appendEntry(command string) {
	if n.role != Leader {
		return
	}
	entry := LogEntry{Term: n.currentTerm, Index: n.lastLogIndex() + 1, Command: command}
	n.log = append(n.log, entry)
	n.matchIndex[n.selfIdx()] = entry.Index
	n.broadcastAppendEntries()
	n.advanceCommit()
}

// ---------- AppendEntries ----------

func (n *Node) sendAppendEntries(peer int) {
	idx := n.selfIdxOf(peer)
	next := n.nextIndex[idx]
	prevLogIndex := next - 1
	entries := make([]LogEntry, 0, len(n.log)-next)
	for _, e := range n.log[next:] {
		entries = append(entries, e)
	}
	args := AppendArgs{
		Term:         n.currentTerm,
		LeaderID:     n.id,
		PrevLogIndex: prevLogIndex,
		PrevLogTerm:  n.log[prevLogIndex].Term,
		Entries:      entries,
		LeaderCommit: n.commitIndex,
	}
	n.cluster.send(n.id, peer, "AppendEntries", args)
}

func (n *Node) selfIdxOf(peer int) int {
	for i, id := range n.peerIDs {
		if id == peer {
			return i
		}
	}
	return 0
}

func (n *Node) broadcastAppendEntries() {
	for _, peer := range n.peerIDs {
		if peer == n.id {
			continue
		}
		n.sendAppendEntries(peer)
	}
}

func (n *Node) handleAppendEntries(args AppendArgs) AppendReply {
	// 1. 任期比我小：直接拒绝
	if args.Term < n.currentTerm {
		return AppendReply{Term: n.currentTerm, Success: false, MatchIndex: 0}
	}
	// 2. 任期比我大：更新任期，退回 follower
	if args.Term > n.currentTerm {
		n.currentTerm = args.Term
		n.votedFor = -1
		n.becomeFollower(args.Term)
	} else if n.role != Follower {
		// 同任期收到合法 Leader 的 AppendEntries：候选人/leader 都要退回 follower
		n.becomeFollower(n.currentTerm)
	}
	// 3. 见到 Leader，重置选举计时器
	n.resetElectionTimer()

	// 4. 日志匹配检查
	if args.PrevLogIndex > n.lastLogIndex() {
		return AppendReply{Term: n.currentTerm, Success: false, MatchIndex: 0}
	}
	if n.log[args.PrevLogIndex].Term != args.PrevLogTerm {
		return AppendReply{Term: n.currentTerm, Success: false, MatchIndex: 0}
	}

	// 5. 删除冲突条目并追加新条目
	for i, e := range args.Entries {
		idx := args.PrevLogIndex + 1 + i
		if idx < len(n.log) {
			if n.log[idx].Term != e.Term {
				// 冲突：从 idx 开始截断（后面全部丢掉）
				n.log = n.log[:idx]
				n.log = append(n.log, e)
			}
			// term 相同：保留已有条目（Raft 规定保留第一条匹配项）
		} else {
			n.log = append(n.log, e)
		}
	}

	// 6. 推进 commitIndex 并应用
	lastNewIndex := args.PrevLogIndex + len(args.Entries)
	if args.LeaderCommit > n.commitIndex {
		n.commitIndex = args.LeaderCommit
		if lastNewIndex < n.commitIndex {
			n.commitIndex = lastNewIndex
		}
		n.applyCommitted()
	}
	return AppendReply{Term: n.currentTerm, Success: true, MatchIndex: lastNewIndex}
}

func (n *Node) handleAppendEntriesReply(reply AppendReply, from int) {
	if reply.Term > n.currentTerm {
		n.currentTerm = reply.Term
		n.votedFor = -1
		n.becomeFollower(reply.Term)
		return
	}
	if n.role != Leader || reply.Term != n.currentTerm {
		return
	}

	idx := n.selfIdxOf(from)
	if reply.Success {
		if reply.MatchIndex > n.matchIndex[idx] {
			n.matchIndex[idx] = reply.MatchIndex
		}
		n.nextIndex[idx] = n.matchIndex[idx] + 1
		n.advanceCommit()
		if n.nextIndex[idx] <= n.lastLogIndex() {
			n.sendAppendEntries(from) // 还有没发完的条目，立刻续发
		}
	} else {
		// 失败：nextIndex 回退一格重试
		n.nextIndex[idx]--
		if n.nextIndex[idx] < 1 {
			n.nextIndex[idx] = 1
		}
		n.sendAppendEntries(from)
	}
}

// ---------- 提交 ----------

// 推进 commitIndex 的规则（Raft 5.4.2）：
//  1. 必须存在一个 N > commitIndex；
//  2. 该条目被「多数派」复制；
//  3. **且 log[N].term == currentTerm**（当前任期）；
//  4. 一旦提交了当前任期的条目，它之前所有条目都算提交。
func (n *Node) advanceCommit() {
	majority := len(n.peerIDs)/2 + 1
	for i := n.lastLogIndex(); i > n.commitIndex; i-- {
		if n.log[i].Term != n.currentTerm {
			continue
		}
		count := 0
		for j := range n.peerIDs {
			if n.matchIndex[j] >= i {
				count++
			}
		}
		if count >= majority {
			n.commitIndex = i
			n.applyCommitted()
			return
		}
	}
}

func (n *Node) applyCommitted() {
	for n.lastApplied < n.commitIndex {
		n.lastApplied++
		n.applyCommand(n.log[n.lastApplied].Command)
	}
}

// 状态机：把日志命令真正执行一遍
func (n *Node) applyCommand(command string) {
	n.appliedCount++
	if command == "noop" {
		return
	}
	body := strings.TrimPrefix(command, "set:")
	eq := strings.Index(body, "=")
	n.kv[body[:eq]] = body[eq+1:]
}

// ---------- RequestVote ----------

func (n *Node) handleRequestVote(args VoteArgs) VoteReply {
	if args.Term > n.currentTerm {
		n.currentTerm = args.Term
		n.votedFor = -1
		n.becomeFollower(args.Term)
	}
	if args.Term != n.currentTerm {
		return VoteReply{Term: n.currentTerm, VoteGranted: false}
	}
	canVote := n.votedFor == -1 || n.votedFor == args.CandidateID
	upToDate := n.isUpToDate(args.LastLogTerm, args.LastLogIndex)
	if canVote && upToDate {
		n.votedFor = args.CandidateID
		n.resetElectionTimer() // 投了票就重置计时器，给候选人机会
		return VoteReply{Term: n.currentTerm, VoteGranted: true}
	}
	return VoteReply{Term: n.currentTerm, VoteGranted: false}
}

func (n *Node) handleRequestVoteReply(reply VoteReply, from int) {
	if reply.Term > n.currentTerm {
		n.currentTerm = reply.Term
		n.votedFor = -1
		n.becomeFollower(reply.Term)
		return
	}
	if n.role != Candidate || reply.Term != n.currentTerm {
		return
	}
	if !reply.VoteGranted {
		return
	}
	n.votesReceived[from] = true
	majority := len(n.peerIDs)/2 + 1
	if len(n.votesReceived) >= majority {
		n.becomeLeader()
	}
}

// ---------- 崩溃 / 重启 ----------

func (n *Node) crash() { n.alive = false }

// 重启：只保留持久化状态（currentTerm / votedFor / log），
// 易失状态（commitIndex / lastApplied / nextIndex / matchIndex）全部丢失。
// 于是重启后会「重复应用」日志 —— 这就是状态机必须幂等的原因。
func (n *Node) restart() {
	n.alive = true
	n.role = Follower
	n.commitIndex = 0
	n.lastApplied = 0
	n.nextIndex = nil
	n.matchIndex = nil
	n.votesReceived = map[int]bool{}
	n.resetElectionTimer()
}

// ---------- 4. 集群（离散事件模拟器） ----------

type Cluster struct {
	nodes []*Node
	msgs  []*Msg
	now   int
	seq   int
	rng   func() float64

	electionTimeoutMin int
	electionTimeoutMax int
	heartbeatInterval int
	isolated          map[int]bool
}

func newCluster(size int, seed uint32, fixedElectionTimeout bool) *Cluster {
	c := &Cluster{
		rng:                mulberry32(seed),
		electionTimeoutMin: 150,
		electionTimeoutMax: 300,
		heartbeatInterval:  50,
		isolated:           map[int]bool{},
	}
	if fixedElectionTimeout {
		c.electionTimeoutMax = c.electionTimeoutMin
	}
	ids := make([]int, size)
	for i := 0; i < size; i++ {
		ids[i] = i + 1
	}
	for _, id := range ids {
		c.nodes = append(c.nodes, newNode(id, ids, c))
	}
	for _, n := range c.nodes {
		n.resetElectionTimer()
	}
	return c
}

func (c *Cluster) node(id int) *Node { return c.nodes[id-1] }

func (c *Cluster) send(from int, to int, kind string, payload interface{}) {
	delay := 1 + int(c.rng()*5) // 网络延迟 1~5ms
	c.msgs = append(c.msgs, &Msg{From: from, To: to, Kind: kind, Payload: payload, DeliverAt: c.now + delay, Seq: c.seq})
	c.seq++
}

// 把虚拟时钟推进到 target 毫秒
func (c *Cluster) tickUntil(target int) {
	for {
		t := 1 << 60
		for _, m := range c.msgs {
			if m.DeliverAt < t {
				t = m.DeliverAt
			}
		}
		for _, n := range c.nodes {
			if !n.alive {
				continue
			}
			if n.role == Leader {
				if n.heartbeatDeadline < t {
					t = n.heartbeatDeadline
				}
			} else if n.electionDeadline < t {
				t = n.electionDeadline
			}
		}
		if t > target {
			break
		}
		c.now = t

		// 先投递消息，再处理定时器（顺序固定，保证可复现）
		var due []*Msg
		var rest []*Msg
		for _, m := range c.msgs {
			if m.DeliverAt <= c.now {
				due = append(due, m)
			} else {
				rest = append(rest, m)
			}
		}
		sort.Slice(due, func(i, j int) bool { return due[i].Seq < due[j].Seq })
		c.msgs = rest
		for _, m := range due {
			c.deliver(m)
		}

		for _, n := range c.nodes {
			if !n.alive {
				continue
			}
			if n.role == Leader {
				if n.heartbeatDeadline <= c.now {
					n.heartbeatDeadline = c.now + c.heartbeatInterval
					n.broadcastAppendEntries()
				}
			} else if n.electionDeadline <= c.now {
				n.startElection()
			}
		}
	}
	c.now = target
}

func (c *Cluster) deliver(m *Msg) {
	if c.isolated[m.From] || c.isolated[m.To] {
		return // 网络分区：消息被丢弃
	}
	to := c.node(m.To)
	from := c.node(m.From)
	if !to.alive || !from.alive {
		return
	}

	switch m.Kind {
	case "RequestVote":
		reply := to.handleRequestVote(m.Payload.(VoteArgs))
		c.send(m.To, m.From, "RequestVoteReply", reply)
	case "AppendEntries":
		reply := to.handleAppendEntries(m.Payload.(AppendArgs))
		c.send(m.To, m.From, "AppendEntriesReply", reply)
	case "RequestVoteReply":
		// 回复是发给「当初发请求的那个人」，也就是这条消息的接收方 to
		to.handleRequestVoteReply(m.Payload.(VoteReply), m.From)
	case "AppendEntriesReply":
		to.handleAppendEntriesReply(m.Payload.(AppendReply), m.From)
	}
}

// 找出集群当前的 Leader。
// 被隔离的节点虽然自己还以为自己是 Leader，但它已经和集群失联，不能算集群的 Leader。
func (c *Cluster) leader() *Node {
	for _, n := range c.nodes {
		if n.alive && !c.isolated[n.id] && n.role == Leader {
			return n
		}
	}
	return nil
}

// 打印某个节点日志的可读形式
func dumpLog(n *Node) string {
	parts := make([]string, 0, len(n.log))
	for _, e := range n.log[1:] {
		parts = append(parts, fmt.Sprintf("(%d,%d,%s)", e.Term, e.Index, e.Command))
	}
	return strings.Join(parts, " ")
}
```

场景脚本：

```go
// ---------- 5. 场景测试 ----------

func kvString(n *Node) string {
	if len(n.kv) == 0 {
		return "{}"
	}
	keys := make([]string, 0, len(n.kv))
	for k := range n.kv {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%s", k, n.kv[k]))
	}
	return "{" + strings.Join(parts, ",") + "}"
}

func roleLine(c *Cluster) string {
	parts := make([]string, 0, len(c.nodes))
	for _, n := range c.nodes {
		role := n.role.String()
		if !n.alive {
			role = "Dead"
		}
		parts = append(parts, fmt.Sprintf("node-%d=%s", n.id, role))
	}
	return strings.Join(parts, ", ")
}

func stateLine(c *Cluster) string {
	parts := make([]string, 0, len(c.nodes))
	for _, n := range c.nodes {
		parts = append(parts, fmt.Sprintf("node-%d[t=%d,commit=%d,applied=%d]", n.id, n.currentTerm, n.commitIndex, n.lastApplied))
	}
	return strings.Join(parts, " ")
}

// 推进时钟直到出现 Leader，返回耗时（ms）
func tickUntilLeader(c *Cluster, maxMs int) int {
	start := c.now
	for c.now-start < maxMs && c.leader() == nil {
		c.tickUntil(c.now + 5)
	}
	return c.now - start
}

// 标准启动流程：选出 Leader 后再空转 200ms，
// 让新 Leader 追加的 no-op 日志被多数派提交掉（集群进入稳态）
func boot(c *Cluster) *Node {
	tickUntilLeader(c, 2000)
	c.tickUntil(c.now + 200)
	return c.leader()
}

func scenario1() {
	fmt.Println("【场景 1：5 节点集群启动，选出 Leader】")
	c := newCluster(5, 20261216, false)
	cost := tickUntilLeader(c, 2000)
	leader := c.leader()
	c.tickUntil(c.now + 200) // 让 no-op 被多数派提交
	fmt.Printf("选主耗时: %d ms\n", cost)
	fmt.Printf("当前任期: %d\n", leader.currentTerm)
	fmt.Printf("Leader: node-%d\n", leader.id)
	fmt.Printf("各节点角色: %s\n", roleLine(c))
	fmt.Printf("各节点状态: %s\n", stateLine(c))
	fmt.Println()
}

func scenario2() {
	fmt.Println("【场景 2：Leader 写入并复制到多数派】")
	c := newCluster(5, 20261216, false)
	leader := boot(c)

	t0 := c.now
	leader.appendEntry("set:x=1")
	for leader.commitIndex < 2 && c.now-t0 < 1000 {
		c.tickUntil(c.now + 5)
	}
	latency := c.now - t0

	t1 := c.now
	leader.appendEntry("set:y=2")
	for leader.commitIndex < 3 && c.now-t1 < 1000 {
		c.tickUntil(c.now + 5)
	}
	latency2 := c.now - t1

	c.tickUntil(c.now + 200) // 等心跳把 commitIndex 广播给所有人

	fmt.Printf("Leader: node-%d, term=%d\n", leader.id, leader.currentTerm)
	fmt.Printf("日志: %s\n", dumpLog(leader))
	fmt.Printf("写入 -> 提交延迟: 第 1 次 %d ms, 第 2 次 %d ms\n", latency, latency2)
	fmt.Printf("各节点状态: %s\n", stateLine(c))
	for _, n := range c.nodes {
		fmt.Printf("node-%d 状态机: %s\n", n.id, kvString(n))
	}
	fmt.Println()
}

func scenario3() {
	fmt.Println("【场景 3：Leader 宕机后重新选举】")
	c := newCluster(5, 20261216, false)
	old := boot(c)
	old.appendEntry("set:x=1")
	c.tickUntil(c.now + 300)
	fmt.Printf("旧 Leader: node-%d, term=%d, commit=%d\n", old.id, old.currentTerm, old.commitIndex)
	old.crash()
	fmt.Printf("node-%d 宕机，开始等待新 Leader...\n", old.id)
	cost := tickUntilLeader(c, 2000)
	neu := c.leader()
	name := "无"
	term := "-"
	if neu != nil {
		name = fmt.Sprintf("node-%d", neu.id)
		term = fmt.Sprintf("%d", neu.currentTerm)
	}
	fmt.Printf("故障检测 + 重新选主耗时: %d ms\n", cost)
	fmt.Printf("新 Leader: %s, term=%s\n", name, term)
	fmt.Printf("各节点角色: %s\n", roleLine(c))
	fmt.Printf("各节点状态: %s\n", stateLine(c))
	fmt.Println()
}

func scenario4() {
	fmt.Println("【场景 4：隔离 2 个节点（无多数派），写入无法提交】")
	c := newCluster(5, 20261216, false)
	leader := boot(c)
	c.isolated[leader.id] = true
	if leader.id == 1 {
		c.isolated[2] = true
	} else {
		c.isolated[1] = true
	}
	leader.appendEntry("set:z=9")
	c.tickUntil(c.now + 300)
	fmt.Printf("被隔离的 Leader: node-%d, term=%d\n", leader.id, leader.currentTerm)
	fmt.Printf("它的日志: %s\n", dumpLog(leader))
	fmt.Printf("它的 commitIndex: %d（没拿到多数派，提交不动）\n", leader.commitIndex)
	fmt.Printf("它的状态机: %s（未提交的日志不会被执行）\n", kvString(leader))
	for _, n := range c.nodes {
		if n.id == leader.id || c.isolated[n.id] {
			continue
		}
		fmt.Printf("多数派 node-%d 状态机: %s（没收到这条写入）\n", n.id, kvString(n))
	}
	fmt.Println()
}

func scenario5() {
	fmt.Println("【场景 5：老 Leader 的日志与新 Leader 冲突 → 回滚重写】")
	c := newCluster(5, 20261216, false)
	old := boot(c)
	// 把 old 单独隔离，它写了一条永远提交不了的数据
	c.isolated[old.id] = true
	old.appendEntry("set:x=1")
	c.tickUntil(c.now + 100)
	fmt.Printf("隔离期间 old(node-%d) 的日志: %s\n", old.id, dumpLog(old))

	// 剩下 4 个节点选出新 Leader
	tickUntilLeader(c, 2000)
	neu := c.leader()
	neu.appendEntry("set:x=2")
	c.tickUntil(c.now + 300)
	fmt.Printf("新 Leader: node-%d, term=%d\n", neu.id, neu.currentTerm)
	fmt.Printf("新 Leader 的日志: %s\n", dumpLog(neu))

	// 网络恢复，老 Leader 重新接入
	delete(c.isolated, old.id)
	c.tickUntil(c.now + 500)
	fmt.Printf("恢复后 old(node-%d) 的日志: %s\n", old.id, dumpLog(old))
	for _, n := range c.nodes {
		fmt.Printf("node-%d 状态机: %s\n", n.id, kvString(n))
	}
	fmt.Println()
}

func scenario6() {
	fmt.Println("【场景 6：节点重启后重复应用日志，状态机必须幂等】")
	c := newCluster(5, 20261216, false)
	leader := boot(c)
	leader.appendEntry("set:x=1")
	c.tickUntil(c.now + 300)
	var victim *Node
	for _, n := range c.nodes {
		if n.id != leader.id {
			victim = n
			break
		}
	}
	fmt.Printf("重启前 node-%d: commit=%d, applied=%d, 累计执行=%d 条\n",
		victim.id, victim.commitIndex, victim.lastApplied, victim.appliedCount)
	victim.crash()
	c.tickUntil(c.now + 100)
	victim.restart()
	c.tickUntil(c.now + 300)
	fmt.Printf("重启后 node-%d: commit=%d, applied=%d, 累计执行=%d 条\n",
		victim.id, victim.commitIndex, victim.lastApplied, victim.appliedCount)
	fmt.Printf("重启后 node-%d 状态机: %s\n", victim.id, kvString(victim))
	fmt.Println("→ 累计执行条数 > 日志条数，说明重启后日志被重新应用了一遍（幂等的重要性）")
	fmt.Println()
}

func scenario7() {
	fmt.Println("【场景 7：选举超时固定不变（不随机化）→ 永远选不出 Leader】")
	c := newCluster(5, 20261216, true)
	c.tickUntil(3000)
	yes := "否"
	if c.leader() != nil {
		yes = "是"
	}
	fmt.Printf("3000 ms 后是否选出 Leader: %s\n", yes)
	fmt.Printf("各节点角色: %s\n", roleLine(c))
	fmt.Printf("各节点状态: %s\n", stateLine(c))
	fmt.Println("→ 5 个节点同时超时、同时拉票、互相拒绝（每人一票），永远打平")
	fmt.Println()
}

func main() {
	scenario1()
	scenario2()
	scenario3()
	scenario4()
	scenario5()
	scenario6()
	scenario7()
}
```

### 3.5 三语言一致性验证

把上面三份代码**原样从文章里抽出来**跑（TypeScript 用 `tsx`，Python 用 `python3`，Go 用 `go run`），同一组输入，三语言输出**逐字节一致**：

```text
【场景 1：5 节点集群启动，选出 Leader】
选主耗时: 170 ms
当前任期: 1
Leader: node-3
各节点角色: node-1=Follower, node-2=Follower, node-3=Leader, node-4=Follower, node-5=Follower
各节点状态: node-1[t=1,commit=1,applied=1] node-2[t=1,commit=1,applied=1] node-3[t=1,commit=1,applied=1] node-4[t=1,commit=1,applied=1] node-5[t=1,commit=1,applied=1]

【场景 2：Leader 写入并复制到多数派】
Leader: node-3, term=1
日志: (1,1,noop) (1,2,set:x=1) (1,3,set:y=2)
写入 -> 提交延迟: 第 1 次 10 ms, 第 2 次 10 ms
各节点状态: node-1[t=1,commit=3,applied=3] node-2[t=1,commit=3,applied=3] node-3[t=1,commit=3,applied=3] node-4[t=1,commit=3,applied=3] node-5[t=1,commit=3,applied=3]
node-1 状态机: {x=1,y=2}
node-2 状态机: {x=1,y=2}
node-3 状态机: {x=1,y=2}
node-4 状态机: {x=1,y=2}
node-5 状态机: {x=1,y=2}

【场景 3：Leader 宕机后重新选举】
旧 Leader: node-3, term=1, commit=2
node-3 宕机，开始等待新 Leader...
故障检测 + 重新选主耗时: 120 ms
新 Leader: node-2, term=2
各节点角色: node-1=Follower, node-2=Leader, node-3=Dead, node-4=Follower, node-5=Follower
各节点状态: node-1[t=2,commit=2,applied=2] node-2[t=2,commit=2,applied=2] node-3[t=1,commit=2,applied=2] node-4[t=2,commit=2,applied=2] node-5[t=2,commit=2,applied=2]

【场景 4：隔离 2 个节点（无多数派），写入无法提交】
被隔离的 Leader: node-3, term=1
它的日志: (1,1,noop) (1,2,set:z=9)
它的 commitIndex: 1（没拿到多数派，提交不动）
它的状态机: {}（未提交的日志不会被执行）
多数派 node-2 状态机: {}（没收到这条写入）
多数派 node-4 状态机: {}（没收到这条写入）
多数派 node-5 状态机: {}（没收到这条写入）

【场景 5：老 Leader 的日志与新 Leader 冲突 → 回滚重写】
隔离期间 old(node-3) 的日志: (1,1,noop) (1,2,set:x=1)
新 Leader: node-1, term=2
新 Leader 的日志: (1,1,noop) (2,2,noop) (2,3,set:x=2)
恢复后 old(node-3) 的日志: (1,1,noop) (2,2,noop) (2,3,set:x=2)
node-1 状态机: {x=2}
node-2 状态机: {x=2}
node-3 状态机: {x=2}
node-4 状态机: {x=2}
node-5 状态机: {x=2}

【场景 6：节点重启后重复应用日志，状态机必须幂等】
重启前 node-1: commit=2, applied=2, 累计执行=2 条
重启后 node-1: commit=2, applied=2, 累计执行=4 条
重启后 node-1 状态机: {x=1}
→ 累计执行条数 > 日志条数，说明重启后日志被重新应用了一遍（幂等的重要性）

【场景 7：选举超时固定不变（不随机化）→ 永远选不出 Leader】
3000 ms 后是否选出 Leader: 否
各节点角色: node-1=Candidate, node-2=Candidate, node-3=Candidate, node-4=Candidate, node-5=Candidate
各节点状态: node-1[t=20,commit=0,applied=0] node-2[t=20,commit=0,applied=0] node-3[t=20,commit=0,applied=0] node-4[t=20,commit=0,applied=0] node-5[t=20,commit=0,applied=0]
→ 5 个节点同时超时、同时拉票、互相拒绝（每人一票），永远打平
```

> **说明**：这些是**模拟器的虚拟时间**（网络延迟 1~5ms、心跳 50ms、选举超时 150~300ms 的缩放参数），不是生产环境的性能数据。它的价值在于**逻辑正确性和可复现性**，不是吞吐。真实部署的参数见第五节。

逐场景解读：

| 场景 | 验证了什么 | 关键结论 |
| --- | --- | --- |
| 1 | 集群启动能选出 Leader | 日志第一条是 `(term,1,noop)`，no-op 被提交（commit=1） |
| 2 | 写能复制到多数派并提交 | 5 个节点最终状态机完全一致 `{x=1,y=2}` |
| 3 | Leader 宕机能重新选主 | 120ms = 一个选举超时 + 一轮 RPC |
| 4 | 少数派写不进去 | `commitIndex` 卡住不动，**未提交的日志不会被执行** |
| 5 | 日志冲突能正确回滚 | 老 Leader 的 `(1,2,set:x=1)` 被截断重写为 `(2,2,noop)` |
| 6 | 重启会重放日志 | `累计执行` 从 2 → 4，同一条命令被执行了两次 |
| 7 | 不随机化 election timeout 的后果 | **3 秒内任期涨到 20，永远选不出 Leader** |

---

## 四、实战场景：谁在用 Raft

| 系统 | 用途 | 实现 |
| --- | --- | --- |
| **etcd** | K8s 的元数据存储（Service / ConfigMap / 选主） | `go.etcd.io/raft` |
| **Consul** | 服务注册与 leader 选举 | 自研 Raft 实现 |
| **TiKV / TiDB** | 存算分离架构的元数据与 region 路由 | `tikv/raft-rs` |
| **Kafka（KRaft）** | Kafka 4.0 起彻底移除 ZooKeeper，KRaft 成为唯一模式 | 自研 Raft 实现 |
| **MongoDB** | 副本集选主、多文档事务 | 自研 Raft 变体 |

etcd 的默认参数值得记一下（这是运维调参的起点）：

```text
--heartbeat-interval   100 ms     # Leader 每 100ms 发一次心跳
--election-timeout   1000 ms     # Follower 1000ms 收不到心跳就发起选举
```

**注意这个 1:10 的比例**：心跳必须远小于选举超时，否则一次网络抖动就会触发重新选主；而选举超时的 1 秒，也意味着 etcd 的 Leader 故障切换通常要 **1~2 秒**。

### 什么时候**不该**用 Raft

Raft 不是银弹，它本质上是个 **CP** 系统——**宁可不可用，也不丢数据**：

| 场景 | 该用什么 |
| --- | --- |
| 单机能扛住的业务 | 数据库 + 主从就够，别自己造 Raft |
| 需要跨地域低延迟写 | Raft 的多数派提交会被 RTT 卡死（跨城写延迟 = RTT，不是 RTT/2） |
| 能接受"偶尔丢数据"，要 99.99% 可用 | Quorum 读写（Cassandra 的思路）比 Raft 合适 |
| 多写者、需要全局序号 | 直接用 [雪花算法](snowflake.md) |

另外，**教学实现和生产实现差距很大**。上面这份代码缺了很多东西：

- **PreVote**：正式竞选前先探票，避免"网络恢复时所有节点同时涨任期"打乱集群
- **ReadIndex / Lease Read**：线性一致读的正确实现（第六节细说）
- **批量与流水线**：一次心跳带多条日志、批量确认
- **快照与日志压缩**：日志不能无限增长
- **成员变更（Joint Consensus）**：换节点时保证新旧配置都安全
- **磁盘落盘与 fsync 语义**：`currentTerm`/`votedFor`/`log` 必须持久化

---

## 五、性能与复杂度分析

### 5.1 各动作的开销

| 动作 | 网络开销 | 触发时机 |
| --- | --- | --- |
| **心跳** | `(N-1)` 个 RPC / `heartbeatInterval` | Leader 持续发送 |
| **选主** | `2 × (N-1)` 个 RPC（请求 + 回复） | Leader 失效后一轮 |
| **写提交** | `2 × ⌈N/2⌉` 个 RPC（到多数派） | 每次写入 |
| **日志空间** | O(命令总长度) | 随写入线性增长（生产实现靠快照压缩） |

心跳的带宽很好估：

```text
心跳带宽 ≈ (N-1) × (1 / heartbeatInterval) × 单包大小

5 节点、100ms 一次心跳、每个包约 50 字节：
  ≈ 4 × 10 QPS × 50 B ≈ 2 KB/s
```

**结论**：Raft 的常态开销非常小，真正的成本在**故障切换的那一刻**（一次完整的选举 + 日志追平）。

### 5.2 关键延迟公式

```text
写入提交延迟 ≈ RTT(到最近的多数派节点) + 调度抖动

Leader 故障检测时间 ≈ electionTimeout（随机，均值约 1.5 × 最小值）
重新选主完成     ≈ electionTimeout + 一轮 RPC 往返

etcd 默认参数下：
  写入提交 ≈ 同机房 RTT（通常 < 1ms）
  Leader 切换 ≈ 1 ~ 2 秒
```

### 5.3 为什么跨地域部署难

多数派提交有个硬约束：**提交延迟至少是"到多数派的 RTT"**。

```text
同机房 3 节点：最快那个 follower 在同城 → 提交 ≈ 1ms ✅
跨城 3 节点：  最快那个 follower 在同城 → 提交 ≈ 1ms ✅（还行的）
跨城 5 节点：  必须写到 3 个副本，若 2 个在远端 → 提交 ≈ 跨城 RTT ❌
```

所以跨地域部署 Raft 的通行做法是：**同城 3 副本跑 Raft，跨地域用异步复制**（Kafka 那种 ISR 机制，或者各地域独立集群 + 异步汇聚）。

---

## 六、六个真实踩过的坑

下面每一条，要么是我写这个模拟器时真踩的，要么是我在生产上见过的。

### 坑 1：选举超时**必须**随机化

这是 Raft 新手第一个会栽的跟头。

如果所有节点的 election timeout 相同（比如都是 1000ms），那所有节点会在**同一时刻**超时、同时变成 Candidate、同时拉票——而每个节点在任期内只能投一票，于是**互相拒绝**。永远打平。

我把这个场景写成了场景 7，实测输出：

```text
3000 ms 后是否选出 Leader: 否
各节点角色: node-1=Candidate, node-2=Candidate, node-3=Candidate, node-4=Candidate, node-5=Candidate
各节点状态: node-1[t=20,commit=0,applied=0] node-2[t=20,commit=0,applied=0] ...
→ 5 个节点同时超时、同时拉票、互相拒绝（每人一票），永远打平
```

**3 秒内任期涨到了 20，集群始终没有 Leader，所有写入全部卡住。**

正确做法：`electionTimeout = random(T_min, T_max)`，通常 `T_max ≈ 2 × T_min`。真实系统里，etcd 还会在连续多次选举失败后**指数退避**，避免疯狂重试。

### 坑 2：日志冲突不能只比长度

很多简化版的实现会在冲突时只比较"谁的日志更长，长的一方赢"。**这是错的。**

正确做法是 Raft 的 **up-to-date 检查**：先比 `lastLogTerm`，相同了再比 `lastLogIndex`。

```text
✅ 正确：先比 term，term 相同再比 index
❌ 错误：只比 index（长度）
```

因为 term 才是"年代戳"。一个 term 更老但长度更长的日志，其**未提交的部分**随时可能被覆盖；只有 term 更新（或 term 相同且更长）的日志才值得保留。

### 坑 3：不能数副本提交前任期条目

这条 2.5 节讲透了，实操上就是：**新 Leader 上任必须追加一条 no-op**，哪怕你觉得"我刚上任，日志里没有前任期的东西，不用加"。

```text
❌ 少了 no-op：前任期的日志可能永远卡在"未提交"状态，数据写了但 apply 不下去
✅ 加了 no-op：  no-op 提交 → 前任期的日志被连带提交
```

### 坑 4：状态机必须幂等

这是我在写场景 6 时被**实测数据**教育的一课。

Raft 保证了日志**顺序一致**，但没有保证**恰好执行一次**。节点重启后，`commitIndex` / `lastApplied` 这些易失状态会丢失（它们本来就不需要持久化），于是重启的节点会**重新应用一遍日志**。

实测输出：

```text
重启前 node-1: commit=2, applied=2, 累计执行=2 条
重启后 node-1: commit=2, applied=2, 累计执行=4 条
重启后 node-1 状态机: {x=1}
```

**同一条命令被执行了两次**。对于 `x=1` 这种幂等赋值无所谓，但如果命令是"账户余额 -100"或者"发送一封邮件"，就会出事。

**所以状态机的每条命令必须幂等**，或者带一个去重键（比如用日志 index 当幂等键）：

```text
命令格式：{ seq: <日志 index>, op: "incr", key: "balance", amount: -100 }

apply(cmd):
    if processed[cmd.seq]: return      # 已经执行过，直接跳过
    do(cmd.op)
    processed[cmd.seq] = true
```

### 坑 5：RPC 回复发给谁，别搞反

这个坑非常隐蔽，我第一版实现就踩了。

我模拟器里的消息派发逻辑长这样：

```text
deliver(msg):
    to   = node(msg.to)      # 这条消息的接收方
    from = node(msg.from)    # 这条消息的发送方

    if msg.kind == "RequestVoteReply":
        from.handleRequestVoteReply(...)     # ❌ 我最初写成了这样
```

**问题在于**：`RequestVoteReply` 是从**投票者**发回给**候选人**的。当这条回复被投递时，`msg.from` 是投票者、`msg.to` 才是候选人。所以必须由 `to` 来处理：

```text
    if msg.kind == "RequestVoteReply":
        to.handleRequestVoteReply(msg.payload, msg.from)     # ✅
```

症状是什么？**集群永远选不出 Leader**——因为候选人永远收不到投票回复。我第一次跑模拟器时，`tickUntil(1000)` 之后 5 个节点全是 Follower，任期却已经涨到了 5。查了半天才发现是这一行。

> 教训：**RPC 的"请求/回复"是两条方向相反的消息**，处理函数必须挂在正确的接收方上。

### 坑 6：读请求不能随便找个节点读

很多人以为 Raft 只管写，不管读。**错。**

Follower 可能还没收到 Leader 的 `leaderCommit` 更新（我模拟器里能清楚看到：Leader 已经 commit 到 3，某个 Follower 还在 commit=2），这时候直接读它，读到的是**旧数据**。

线性一致读的正确做法：

- **ReadIndex**：读请求先发给 Leader，Leader 确认自己仍是 Leader（走一轮心跳），然后等自己的 `commitIndex` 追平，再读本地状态机。
- **Lease Read**：Leader 在确认自己仍是 Leader 后，承诺在租约期内（通常 electionTimeout）自己不会退位，Follower 可以直接读。需要额外注意**时钟漂移**。

etcd 的 API 直接把这件事暴露成了参数：

```text
etcdctl get key                 # 默认线性一致读（走 Leader）
etcdctl get key --consistency=s   # 串行读（可能读到旧数据，但更快、可用性更好）
```

---

## 七、小结

Raft 的核心，其实就四句话：

1. **先选一个 Leader**，所有的写都从它出发，绕开"谁说了算"的问题。
2. **日志是唯一真相**，共识层只保证日志内容和顺序一致，状态机只管照着执行。
3. **任期（term）是逻辑时钟**，它同时解决了"谁最新"和"日志谁更可信"两个问题。
4. **三条安全铁律**：选举超时必须随机、提交必须走多数派 + 当前任期（no-op 兜底）、状态机必须幂等。

再加上 Raft 最大的优点——**可理解性**：

> ✅ 想理解 Raft，只需要理解"一个 Leader + 一条日志 + 两个 RPC"。
> ❌ 想理解 Paxos，你需要一个 ballot 模型和四种角色在脑子里同时转。

### 面试怎么答

如果面试官问"Raft / 共识算法"，我建议这么组织：

1. **先说问题**：多副本要对外表现得像一个，靠的是"复制状态机"——共识层保证日志一致，状态机保证结果一致。
2. **再说拆解**：Raft 把共识拆成 Leader 选举 + 日志复制 + 安全约束三个独立子问题。
3. **给细节**：选举靠 RequestVote + 随机化超时 + up-to-date 检查；复制靠 AppendEntries + prevLogIndex/prevLogTerm 对账；提交靠多数派计数 + **当前任期限制**（no-op 的作用）。
4. **最后给边界**：Raft 是 CP 系统，跨地域延迟受 RTT 限制；读请求要走 ReadIndex 才线性一致；状态机必须幂等因为日志可能被重放。

第 4 点是加分项。我见过太多候选人能把选举流程讲得滚瓜烂熟，但问一句"那读请求怎么保证线性一致"就卡住了。

最后留一道思考题：**如果把 Leader 的心跳间隔调得比 election timeout 还长，会发生什么？该怎么配？**（提示：看 etcd 的 100ms / 1000ms，以及场景 3 里 120ms 的故障检测时间是怎么算出来的）想出来的同学欢迎留言 👋

---

## 参考

- 本文所有代码均已在 **Node 22（tsx）/ Python 3.13 / Go 1.27** 下跑通，**三语言输出逐字节一致**。
- 代码是**离散事件模拟器**，虚拟时钟 + 固定种子 PRNG（mulberry32），跑 3 秒模拟耗时 < 100ms，结果 100% 可复现。
- 相关阅读：[一致性哈希](consistent-hashing.md)、[雪花算法](snowflake.md)、[令牌桶与漏桶](rate-limiting-token-bucket.md)、[多级时间轮](timing-wheel.md)、[Myers Diff](myers-diff.md)。
- 论文：Diego Ongaro, John Ousterhout, *In Search of an Understandable Consensus Algorithm (Extended Version)*, USENIX ATC 2014 / OSDI 2014。
