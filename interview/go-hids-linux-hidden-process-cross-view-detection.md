---
title: "Go 主机安全面试：Linux 隐藏进程跨视图对账检测"
date: 2026-12-04 17:00:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- procfs
- rootkit
---

# Go 主机安全面试：Linux 隐藏进程跨视图对账检测

`ps`、`top`、很多 Agent 的“进程列表”，本质上都是在做一件事：**遍历 `/proc` 目录，看有哪些数字命名的子目录**。这只是内核对外提供的一种“视图”，不是内核里进程的全部真相。

所以面试官很爱问这个看似简单的问题：

> `ps` 里看不到的进程，一定不存在吗？你的 Go Agent 怎么发现“被藏起来的进程”？

先纠正三个常见的错误前提：

- **“视图对不上 = 有 Rootkit”是错的。** 线程目录、PID 复用、`hidepid`、容器 PID namespace、瞬时退出的进程，都会让两个视图暂时对不上。先排除这些，才轮得到怀疑攻击。
- **“多读几个 `/proc` 文件就能抓住内核级 Rootkit”也是错的。** 如果 Rootkit 同时篡改了目录枚举和按 PID 查找，用户态再怎么对账看到的都是同一份被污染的数据。
- **“没发现差异 = 没有隐藏进程”还是错的。** 没差异只能说“这几个视图之间一致”，结论应该是“未发现”，不是“已证明干净”。

## 岗位场景

```text
攻击者拿到 root
  -> 加载内核模块 / 注入 ld.so.preload / 挂 eBPF 程序
  -> 过滤 getdents 结果，让某个 PID 不出现在 /proc 目录枚举里
  -> ps / top / 普通 Agent 看不到这个进程，挖矿或后门长期存活

Go Agent 侧
  -> 同时取多个独立视图：目录枚举、按 PID 直接探测、cgroup 成员、内核计数、事件流
  -> 用 (pid, 启动时间) 做身份，对账差集
  -> 连续多轮都对不上才告警，并给出“证据强度”而不是一口咬定
```

核心思路只有一句话：**不信任单一视图，让几个来源互相对质。**

## 高频面试题

### 1. 为什么 `ps` 看不到，不代表进程不存在？

**简洁答案：** `ps` 看到的是“`/proc` 目录枚举视图”。内核里还有别的途径能确认一个 PID 存在，比如直接访问 `/proc/<pid>`、cgroup 成员列表、调度计数。只要枚举这一条路被过滤，`ps` 就会漏掉它。

**关键知识点：**

- 目录枚举走的是 `getdents64`；按 PID 直接访问走的是路径查找（`stat`/`open`），是两条不同的内核路径。
- 用户态 Rootkit（如 `LD_PRELOAD` 劫持 `readdir`）只影响被劫持的程序；内核级手段可能同时影响多条路径。
- `kill(pid, 0)` 也能判断 PID 是否存在：`ESRCH` 表示不存在，成功或 `EPERM` 都表示存在。

**Go 落地要点：** 不要只用 `os.ReadDir("/proc")` 当唯一事实来源。至少再准备一个“不依赖目录枚举”的视图。

### 2. 有哪些视图可以对账？各自会被谁绕过？

**简洁答案：** 常用五类，越独立越有价值。

| 视图 | 怎么取 | 优点 | 弱点 |
| --- | --- | --- | --- |
| 目录枚举 | 读 `/proc` 目录项 | 最便宜，`ps` 同款 | 最容易被过滤 |
| 按 PID 探测 | 对 PID 区间逐个 `stat /proc/<pid>` | 绕开 `getdents` 过滤 | 要扫 PID 空间；内核同时篡改查找则失效 |
| cgroup 成员 | 递归读各 cgroup 的 `cgroup.procs` | 数据来源是 cgroup 子系统 | 只在能读到的层级里有效，容器内视野有限 |
| 内核计数 | `/proc/loadavg` 第 4 字段的分母 | 计数而非列表，粗但独立 | 含线程；只能当“数量不一致”的触发器 |
| 事件流 | eBPF 的 fork/exec/exit、proc connector | 记录“出生”而不是“当前状态” | 需要权限，内核级篡改可影响事件源 |

**关键知识点：**

- `man 5 proc_loadavg` 写明：第 4 字段斜线后面的数字是“系统中存在的内核调度实体（进程和线程）数量”。所以对账时要拿它和“所有线程数之和”比较，不能和进程数比较。
- cgroup v2 下 `cgroup.procs` 列出的是该 cgroup 内的进程 PID，而且是按读取者所在的 PID namespace 翻译后的数字。

**Go 落地要点：** 把每个视图抽象成“返回 `pid -> 启动时间` 的函数”，对账逻辑与具体取数方式解耦，方便测试和增减视图。

### 3. 按 PID 探测时，为什么必须过滤线程？

**简洁答案：** 因为线程的 TID 目录 `/proc/<tid>` 可以直接访问，却**不会**出现在 `/proc` 目录枚举里。如果不过滤，每个多线程进程的每个线程都会被当成“隐藏进程”，告警直接爆炸。

**关键知识点：**

- `man 5 proc` 明确说明：`/proc/<tid>` 子目录在用 `getdents` 遍历 `/proc` 时不可见，但可以直接访问。
- 区分方法：读 `/proc/<pid>/status` 里的 `Tgid`，只有 `Tgid == pid` 才是进程主线程。

**Go 落地要点：** 探测函数里先判 `Tgid`，不等于就丢弃。这是单测必须覆盖的第一个用例。

### 4. 暴力探测整个 PID 空间，成本怎么控？

**简洁答案：** 不要常态全量扫。平时做轻量对账（目录枚举 + 线程数粗对账），出现可疑信号再升级为全量探测，并且分片、限速。

**关键知识点：**

- 上限由 `/proc/sys/kernel/pid_max` 决定，64 位内核的理论上限是 4194304（2^22）。全量探测是几百万次 `stat`，不能放在主循环里。
- 常见降本手段：分片轮转（每轮只扫 1/N 的区间，N 轮覆盖全量）；触发式升级（内核模块加载、线程数对不上、eBPF 程序异常变化后再全量）；限速并设 CPU 配额。
- `ENOENT` 是最快的失败路径，绝大多数 PID 一次系统调用就排除了。

**Go 落地要点：** 探测协程用 `rate.Limiter` 或固定 ticker 控速，并把“本轮扫了哪个区间”写入指标，方便线上排查 Agent 自身的 CPU 占用。

### 5. 怎么避免 PID 复用和瞬时进程造成误报？

**简洁答案：** 身份用 `(pid, 启动时间)` 而不是单个 PID；并且要求**连续多轮**都对不上才告警。

**关键知识点：**

- 启动时间来自 `/proc/<pid>/stat` 第 22 字段（`starttime`）。PID 被回收复用后，启动时间会变，旧身份自动失效。
- 解析 `stat` 要以**最后一个 `)`** 为界，因为 `comm` 字段可以包含空格和括号，按空格直接切分会错位。
- 两个视图的采集有先后，期间新建或退出的进程会造成瞬时差异，连续 N 轮可以过滤掉它们。

**Go 落地要点：** 对账器保存“上一轮的候选集合”，本轮不再对不上的候选立刻清掉，计数归零。

### 6. `hidepid` 和容器会让视图天然对不上，怎么处理？

**简洁答案：** 先判断“Agent 有没有能力看到完整视图”，再谈对账。看不全就输出 `unknown`，不要硬报隐藏进程。

**关键知识点：**

- `hidepid=2` 时，其他用户的 `/proc/<pid>` 目录对普通用户不可见；`gid=` 指定的组成员可以豁免。`man 5 proc` 同时指出，进程是否存在仍可通过 `kill -0` 之类的方式获知。
- `/proc` 是按 PID namespace 呈现的：容器里的 Agent 只能看到本 namespace 内的进程，和宿主机的数量对不上是正常的。
- 线程数粗对账只适合“Agent 跑在宿主机初始 PID namespace、读宿主机 procfs”的场景；容器场景下默认不启用，是否随 namespace 变化请以目标内核为准。

**Go 落地要点：** 启动时读 `/proc/self/mountinfo` 记录 `proc` 的挂载选项和 PID namespace 身份，作为每条结果的“视野说明”一并上报。

### 7. 如果 Rootkit 把目录枚举和按 PID 查找都改了呢？

**简洁答案：** 那用户态对账就失效了，需要引入“出生记录”类的独立来源：eBPF 的 fork/exec 事件、proc connector、auditd。拿“事件流里出现过且尚未退出的进程”去对 procfs，才能发现差集。

**关键知识点：**

- 事件流记录的是进程创建的瞬间，而 procfs 记录的是当前状态，两者来源不同，攻击者需要同时改两处。
- proc connector 通过 netlink 提供 fork/exec/exit 事件，通常需要 `CAP_NET_ADMIN`；具体在容器和非初始 namespace 下的支持情况，要按目标内核核验。
- 内核级 Rootkit 拿到相同权限，理论上也能污染这些来源，所以结论要分级，见下一题。

**Go 落地要点：** 维护一个“事件流存活表”，key 同样是 `(pid, starttime)`，收到 exit 事件才删除；定期拿它和 procfs 视图对账。详细的采集与 eBPF 滥用可对照 [Linux eBPF Rootkit 与异常内核探针检测](go-hids-linux-ebpf-rootkit-detection.md)。

### 8. 告警应该怎么写，才不会又吵又不可信？

**简洁答案：** 输出三态结论（`healthy` / `suspicious` / `unknown`），带上“哪几个视图看到、哪几个没看到、连续几轮”，再联动相关事件提升优先级。

**关键知识点：**

- 单视图差异 + 仅 1～2 轮：低优先级观察项。
- 多个独立视图一致认为存在，但目录枚举看不到，且连续多轮：中高优先级。
- 同时伴随内核模块加载、`/etc/ld.so.preload` 变化、异常 eBPF 程序加载：高优先级，对应 [内核模块检测](go-hids-linux-kernel-module-detection.md) 和 [LD_PRELOAD Rootkit 检测](go-hids-ld-preload-rootkit-detection.md)。
- 取证时不要立刻 kill；先保存 `exe`、`cmdline`、`cgroup`、网络连接等元数据，并保留读取失败的原始错误码。这些读取本身也可能被篡改，要标注“证据可信度”。

**Go 落地要点：** 告警结构里放 `SeenIn`、`MissingIn`、`Rounds`、`ProcMountOptions`、`PidNamespace`，让一线同学不用登录机器也能判断是不是误报。

## Go 落地思路

下面是对账的最小骨架。第一段负责取视图：`readProc` 过滤线程并读取启动时间，`ListDir` 是目录枚举视图，`ProbeRange` 是按 PID 探测视图。

```go
package procview

import (
	"bufio"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// readProc 返回进程启动时间（/proc/<pid>/stat 第 22 字段）。
// Tgid != pid 说明这是线程目录，不是进程，直接跳过。
func readProc(root string, pid int) (uint64, bool) {
	dir := filepath.Join(root, strconv.Itoa(pid))
	f, err := os.Open(filepath.Join(dir, "status"))
	if err != nil {
		return 0, false
	}
	tgid := -1
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		if v, ok := strings.CutPrefix(sc.Text(), "Tgid:"); ok {
			tgid, _ = strconv.Atoi(strings.TrimSpace(v))
			break
		}
	}
	f.Close()
	if tgid != pid {
		return 0, false
	}
	raw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return 0, false
	}
	return parseStartTime(string(raw))
}

// parseStartTime 以最后一个 ')' 为界，避开 comm 里的空格和括号。
func parseStartTime(stat string) (uint64, bool) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 20 {
		return 0, false
	}
	v, err := strconv.ParseUint(fields[19], 10, 64)
	return v, err == nil
}

// ListDir 是“ps 看到的视图”：枚举 /proc 目录项。
func ListDir(root string) (map[int]uint64, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	out := make(map[int]uint64)
	for _, e := range entries {
		if pid, err := strconv.Atoi(e.Name()); err == nil {
			if start, ok := readProc(root, pid); ok {
				out[pid] = start
			}
		}
	}
	return out, nil
}

// ProbeRange 是“直接按 PID 探测”的视图：不依赖目录枚举。
func ProbeRange(root string, lo, hi int) map[int]uint64 {
	out := make(map[int]uint64)
	for pid := lo; pid <= hi; pid++ {
		if _, err := os.Stat(filepath.Join(root, strconv.Itoa(pid))); err != nil {
			continue
		}
		if start, ok := readProc(root, pid); ok {
			out[pid] = start
		}
	}
	return out
}
```

第二段是对账器：身份是 `(pid, 启动时间)`，其他视图里有、基准视图里没有的，才算候选；候选必须连续 `Need` 轮出现才输出，并且只在刚满足时输出一次，避免重复刷屏。

```go
type key struct {
	PID   int
	Start uint64
}

type Finding struct {
	PID    int
	Start  uint64
	SeenIn []string
	Rounds int
}

// Reconciler 把其他视图与 Base 视图对账，连续 Need 轮都对不上才告警。
type Reconciler struct {
	Base   string
	Need   int
	streak map[key]int
}

func (r *Reconciler) Observe(views map[string]map[int]uint64) []Finding {
	base := views[r.Base]
	seen := map[key][]string{}
	for name, set := range views {
		if name == r.Base {
			continue
		}
		for pid, start := range set {
			if baseStart, ok := base[pid]; ok && baseStart == start {
				continue
			}
			k := key{pid, start}
			seen[k] = append(seen[k], name)
		}
	}
	next := make(map[key]int, len(seen))
	var out []Finding
	for k, names := range seen {
		n := r.streak[k] + 1
		next[k] = n
		if n == r.Need {
			sort.Strings(names)
			out = append(out, Finding{k.PID, k.Start, names, n})
		}
	}
	r.streak = next
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	return out
}
```

用法大致是：每轮先取 `readdir` 和 `probe` 两个视图，组成 `map[string]map[int]uint64` 交给 `Observe`；`Base` 设为 `"readdir"`。新增 cgroup 或事件流视图时，只需多放一个 key，不需要改对账逻辑。

设计取舍：

- **纯逻辑与采集分离：** `Reconciler` 不碰文件系统，测试用 map 就能覆盖；采集层用临时目录伪造 `/proc` 也能在 macOS 上跑单测。
- **只做一个方向的对账：** 这里只查“别处有、枚举里没有”。反方向（枚举里有、探测不到）多半是进程刚退出，价值低，需要时可再加。
- **不引入新依赖：** 全部使用标准库，`stat` 可以按需换成 `syscall`/`x/sys/unix` 降低分配，但先量到瓶颈再说（YAGNI）。

## 学习要点

- `/proc` 目录枚举只是一个视图，别把它当“内核真相”。
- 线程 `/proc/<tid>` 可直接访问却不在枚举里，探测时必须用 `Tgid` 过滤。
- 身份用 `(pid, starttime)`，解析 `stat` 以最后一个 `)` 为界。
- 先问“Agent 看得全吗”（`hidepid`、PID namespace、权限），再问“有没有隐藏进程”。
- 用户态对账有天花板，需要事件流等独立来源；结论用三态，别输出“已证明干净”。
- 全量 PID 探测要分片、限速、触发式升级。

## 小练习与复盘题

1. 在测试里构造一个多线程进程的假 `/proc`，验证 `ProbeRange` 不会把线程当进程。
2. 给 `parseStartTime` 补充 `comm` 含 `)`、含空格、字段不足三种用例。
3. 增加 `cgroup` 视图：递归读取 `cgroup.procs`，说明为什么它在容器里可能读不全。
4. 写一个读取 `/proc/self/mountinfo` 的函数，判断 `proc` 是否带 `hidepid`，并决定结论是否降级为 `unknown`。
5. 设计“线程数粗对账”：如何累加 `/proc/*/task`，容忍多大偏差，并说明为什么只在初始 PID namespace 启用。
6. 把 `Observe` 扩展成同时输出“枚举有、探测无”的反向差集，并讨论它的误报来源。
7. 复盘：一台机器上目录枚举与探测连续 3 轮差一个进程，同时 10 分钟前加载过陌生内核模块。你会按什么顺序取证、哪些读取结果不能直接信任？

> 边界说明：本文的 Go 代码在伪造的 `/proc` 目录上验证了逻辑，没有在真实被 Rootkit 感染的主机上做过对抗实验；容器与非初始 namespace 下 proc connector 等能力的支持情况，请以目标内核和发行版为准。
