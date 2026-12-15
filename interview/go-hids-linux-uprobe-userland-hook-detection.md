---
title: "Go 主机安全面试：Linux uprobe/uretprobe 用户态挂钩检测与用户态采集"
date: 2026-12-12 09:30:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- uprobe
- rootkit
- detection
---

# Go 主机安全面试：Linux uprobe/uretprobe 用户态挂钩检测与用户态采集

## 岗位场景

面试官在云铠主机安全团队里追问这样一个问题：

> "客户反馈说他机器上 `ls` 看不到某个可疑目录，`ps` 也看不到某个进程，但我们的 Agent 上报的 eBPF 事件、audit 日志里它明明存在。这是内核被 rootkit 拿下了吗？"

大多数人会顺着"内核 rootkit"的方向想。但真实主机上还有一条更隐蔽、也更常见的路径：**用户态挂钩（userland hooking）**。

攻击者不需要动内核，只要用 uprobe 在 `libc.so.6` 的 `readdir`/`fopen`/`stat` 上挂一个探针，让所有使用 glibc 的工具在列举目录、打开文件时"看不见"某个名字。内核视角完全正常：`/proc` 里进程在，inode 在，open 事件在，fanotify 收到过写入事件。**差异只出现在用户态的读取路径上。**

这类攻击用 eBPF kprobe 视角几乎看不出来，但恰好是主机安全产品的核心检测面。下面 10 道题围绕这条主线展开：uprobe 机制、内核接口、检测面、Go 侧落地。

## 高频面试题

### 1. uprobe / uretprobe 到底是什么？和 kprobe、LD_PRELOAD、ptrace 有什么区别？

**简洁答案**

uprobe 是内核提供的**在用户态函数上打探针**的机制：内核把目标进程即将执行的那条指令临时替换成一个断点（x86 上是 `int3`），命中时陷入内核执行探针处理逻辑。uretprobe 是它的"返回探针"，在函数返回指令处再打一个断点，用来拿返回值。

四者的差别：

| 机制 | 作用位置 | 是否需要改目标程序 | 是否需要目标程序配合 | 典型用途 |
| --- | --- | --- | --- | --- |
| kprobe | 内核函数 | 否 | 否 | 内核层可观测性 |
| uprobe | 用户态函数 | 否 | 否 | 用户态采集、用户态 hook |
| LD_PRELOAD | 用户态函数（替换符号） | 否，但改的是加载行为 | 否 | hook、注入 |
| ptrace | 任意指令（单步/断点） | 否 | 否 | 调试、反调试对抗 |

**关键知识点**

- uprobe 挂在**文件 + 偏移**上，不是"函数名 + 进程"。同一个共享库被 100 个进程映射，挂一次对 100 个进程都生效（这点既是攻击面，也是防守面）。
- uprobe 不修改目标进程的代码字节，恢复时再换回来，所以磁盘上的文件哈希不变——**这是它比 inline patch 更难被完整性校验发现的原因**。
- uprobe 命中会走一次异常陷入，**高频函数上挂钩是有实打实的性能代价的**。

**Go 落地思路**

Agent 要做的是"读内核视角的探针登记表"，而不是"去猜别人 hook 了什么"。探测入口是 tracefs 的 `uprobe_events`，解析成结构化事件：

```go
package logic

import (
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
)

// ProbeKind 表示探针类型。
type ProbeKind string

const (
	// ProbeKindEntry 是入参探针（tracefs 里的 p: 前缀）。
	ProbeKindEntry ProbeKind = "entry"
	// ProbeKindExit 是返回探针（tracefs 里的 r: 前缀）。
	ProbeKindExit ProbeKind = "return"
)

// UprobeEvent 是一条已经注册到内核的用户态探针。
type UprobeEvent struct {
	Kind   ProbeKind
	Group  string
	Name   string
	Path   string
	Offset uint64
	Args   map[string]string
}

// Base 返回被探测文件的名字，便于按文件名做归类。
func (e UprobeEvent) Base() string { return filepath.Base(e.Path) }

// ParseUprobeEvent 解析 tracefs uprobe_events 的一行。
//
// 典型格式：
//
//	p:uprobes/zfree_entry /bin/zsh:0x00046420 arg1=%ip arg2=%ax
//	p /bin/bash:0x4245c0
//	r:uprobes/zfree_exit /bin/zsh:0x00046420
func ParseUprobeEvent(line string) (UprobeEvent, error) {
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return UprobeEvent{}, fmt.Errorf("empty uprobe event line")
	}
	fields := strings.Fields(trimmed)
	if len(fields) < 2 {
		return UprobeEvent{}, fmt.Errorf("unexpected uprobe event line: %q", line)
	}

	kind := ProbeKindEntry
	group := "uprobes"
	name := ""
	spec := fields[0]
	switch {
	case spec == "p":
		spec = ""
	case spec == "r":
		kind = ProbeKindExit
		spec = ""
	case strings.HasPrefix(spec, "p:"):
		spec = strings.TrimPrefix(spec, "p:")
	case strings.HasPrefix(spec, "r:"):
		kind = ProbeKindExit
		spec = strings.TrimPrefix(spec, "r:")
	default:
		return UprobeEvent{}, fmt.Errorf("unknown probe spec: %q", fields[0])
	}
	if spec != "" {
		if idx := strings.Index(spec, "/"); idx >= 0 {
			group, name = spec[:idx], spec[idx+1:]
		} else {
			name = spec
		}
	}

	location := fields[1]
	idx := strings.LastIndex(location, ":")
	if idx <= 0 || idx == len(location)-1 {
		return UprobeEvent{}, fmt.Errorf("unexpected probe location: %q", location)
	}
	path := location[:idx]
	offset, err := ParseProbeOffset(location[idx+1:])
	if err != nil {
		return UprobeEvent{}, err
	}

	event := UprobeEvent{Kind: kind, Group: group, Name: name, Path: path, Offset: offset}
	if len(fields) > 2 {
		event.Args = parseProbeArgs(fields[2:])
	}
	return event, nil
}

// ParseUprobeEvents 解析整份 uprobe_events，忽略空行与注释行。
func ParseUprobeEvents(lines []string) ([]UprobeEvent, error) {
	events := make([]UprobeEvent, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		event, err := ParseUprobeEvent(trimmed)
		if err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	return events, nil
}

// ParseProbeOffset 解析探针偏移。
//
// 这里刻意不使用 strconv.ParseUint(s, 0, 64)：base 0 会把没有 0x 前缀、
// 且带前导 0 的偏移当成八进制（00046420 会被解析成八进制 24208），
// 与 tracefs 实际输出的十进制偏移含义不符。
func ParseProbeOffset(s string) (uint64, error) {
	base := 10
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") {
		base = 16
		s = s[2:]
	}
	offset, err := strconv.ParseUint(s, base, 64)
	if err != nil {
		return 0, fmt.Errorf("bad probe offset %q: %w", s, err)
	}
	return offset, nil
}

func parseProbeArgs(fields []string) map[string]string {
	args := make(map[string]string, len(fields))
	for _, field := range fields {
		if eq := strings.Index(field, "="); eq > 0 {
			args[field[:eq]] = field[eq+1:]
			continue
		}
		args[field] = ""
	}
	return args
}
```

注意这里有个真实踩坑点：**偏移不能用 `strconv.ParseUint(s, 0, 64)` 解析**。base 0 会把不带 `0x` 前缀、带前导 0 的偏移当成八进制，`00046420` 会被解析成 24208，与 tracefs 实际语义不符。

### 2. 为什么 uprobe 挂在 libc 的 `readdir` 上能"隐藏"进程，而 eBPF 和 audit 却看得见？

**简洁答案**

因为 uprobe 改的是**用户态函数实现**，改的是"谁调用它、它返回什么"；内核的 `/proc`、`getdents64`、audit 记录、fanotify 事件都在内核侧，一行代码都没被改。

于是同一台机器上出现两个互相矛盾的视图：

- **内核视图**：`/proc/<pid>` 存在、inode 存在、文件被打开过、进程在跑；
- **用户态视图**：`ls`、`ps`、`find` 看不到——因为这些工具的目录列举最终都走 glibc 的 `readdir`/`fopen`/`stat`，而这些函数被替换成了"过滤掉可疑名字"的版本。

**关键知识点**

- 这属于"视图不一致"，与内核 rootkit 的区别在于：**内核侧证据自洽，用户态侧被污染**。跨视图对账（内核视角 vs 用户态视角）是这类攻击唯一稳定的信号，参见站内《Linux 隐藏进程跨视图对账检测》。
- 挂钩 `getdents64` 是没有意义的：它是**系统调用号**，不是可挂钩的库函数；能挂的是 glibc 那一侧的包装函数。挂 glibc 的 `readdir` 同样只影响**使用该 glibc 的进程**——静态链接的程序、Go 编译出的二进制、musl 环境不受影响。这也是"并非所有工具都被骗"的根因。
- 攻击者可以用同一套机制反向用：hook 掉 `strcmp`/`memcmp` 让安全产品比对特征串时返回"相等"。

**Go 落地思路**

检测规则要基于**被钩函数名**而不是"存在 uprobe"本身。uprobe 的登记项只有路径和偏移，没有函数名，必须把偏移反查回符号名——这是第 5 题的内容。

### 3. 内核提供 uprobe 的接口有哪两条？字段怎么对应？

**简洁答案**

两条路，对应两类使用者。

**路线 A：tracefs 动态事件（面向人 / 脚本）**

写在 `/sys/kernel/tracing/uprobe_events`（老内核在 `/sys/kernel/debug/tracing/uprobe_events`）：

```text
p[:[GRP/][EVENT]] PATH:OFFSET [FETCHARGS]
r[:[GRP/][EVENT]] PATH:OFFSET [FETCHARGS]
```

例如：

```text
p:uprobes/zfree_entry /bin/zsh:0x00046420 arg1=%ip arg2=%ax
r:uprobes/zfree_exit  /bin/zsh:0x00046420 arg1=%ip arg2=%ax
```

FETCHARGS 支持 `%REG`（取寄存器）、`@ADDR`（读用户态内存）、`@+OFFSET`（读同文件内的偏移）、`$stackN`/`$stack`（栈）、`$retval`（**仅返回探针**）、`$comm`、`NAME=FETCHARG`（给参数命名）等，最多 128 个参数。

启用方式是把 `/sys/kernel/tracing/events/uprobes/<EVENT>/enable` 置 1；命中次数看 `uprobe_profile`（第一列文件名、第二列事件名、第三列命中次数）；删除用 `-:p_bash_0x4245c0`。

**路线 B：perf 动态 PMU（面向程序化采集）**

`perf_event_open()` 直接支持 uprobe/kprobe 动态 PMU（Linux 4.17 起）：

- `attr.type`：填 `/sys/bus/event_source/devices/uprobe/type` 里的值，**运行时读，不要写死**；
- `attr.config` 的 **bit 0** 是 retprobe 位（格式见 `/sys/bus/event_source/devices/[k,u]probe/format/retprobe`）；
- `attr.config1`：`uprobe_path`，指向路径字符串的**用户态指针**；
- `attr.config2`：`probe_offset`，即探针偏移。

拿到 perf 事件 fd 后，可以用 `PERF_EVENT_IOC_SET_BPF` 把一个 eBPF 程序挂上去；libbpf 里对应 `uprobe.multi+` / `uretprobe.multi+` 这类 section（对应 uapi 头文件里的 `BPF_TRACE_UPROBE_MULTI`）。

**关键知识点**

- 两条路都要看：tracefs 登记项告诉"**挂了什么**"，perf 事件告诉"**谁在什么时刻命中**"。只看前者拿不到进程上下文（挂在共享库上的探针会命中成千上万个进程）。
- `config1` 是用户态指针，要在 BPF 程序里用 `bpf_probe_read_user()` 读字符串，不能直接当内核内存解引用。

**Go 落地思路**

采集侧两件事分开做：读 tracefs 拿到静态清单，读 perf 拿到动态命中。Go 侧的 tracefs 采集：

```go
//go:build linux

package winio

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

const (
	// UprobeEventsPath 是新内核 tracefs 的 uprobe 注册表。
	UprobeEventsPath = "/sys/kernel/tracing/uprobe_events"
	// UprobeEventsFallbackPath 是 debugfs 方式挂载时的老路径。
	UprobeEventsFallbackPath = "/sys/kernel/debug/tracing/uprobe_events"
	// UprobeProfilePath 记录每个探针的命中次数。
	UprobeProfilePath = "/sys/kernel/tracing/uprobe_profile"
	// UprobePMUTypePath 存放 uprobe 动态 PMU 的 type 值。
	UprobePMUTypePath = "/sys/bus/event_source/devices/uprobe/type"
	// UprobeRetprobeFormatPath 说明 config 的哪一位表示返回探针。
	UprobeRetprobeFormatPath = "/sys/bus/event_source/devices/uprobe/format/retprobe"
)

// ReadUprobeEvents 读取 tracefs 中已经注册的全部 uprobe/uretprobe。
func ReadUprobeEvents() ([]string, error) {
	path := UprobeEventsPath
	if _, err := os.Stat(path); err != nil {
		path = UprobeEventsFallbackPath
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read uprobe events from %s: %w", path, err)
	}
	events := make([]string, 0, 16)
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		events = append(events, line)
	}
	return events, nil
}

// ReadUprobePMUType 读取 uprobe 动态 PMU 的 type 值。
//
// 这个值在不同内核版本里不是常数，必须运行时读取：perf_event_open 的
// attr.type 要填它，才能在采集侧识别出"这是一次 uprobe 事件"。
func ReadUprobePMUType() (int, error) {
	data, err := os.ReadFile(UprobePMUTypePath)
	if err != nil {
		return 0, fmt.Errorf("read uprobe pmu type: %w", err)
	}
	value, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil {
		return 0, fmt.Errorf("parse uprobe pmu type %q: %w", strings.TrimSpace(string(data)), err)
	}
	return value, nil
}

// UprobeEventFilePath 返回当前内核上真正可用的 uprobe 注册表路径。
func UprobeEventFilePath() string {
	if _, err := os.Stat(UprobeEventsPath); err == nil {
		return UprobeEventsPath
	}
	return UprobeEventsFallbackPath
}
```

### 4. 挂 uprobe 需要什么权限？为什么普通用户也能给自己的程序挂？

**简洁答案**

uprobe 走的是 perf 子系统，所以权限模型就是 `perf_event_open()` 的那一套。

- `perf_event_paranoid`（内核文档 `admin-guide/perf-security`）：

  | 值 | 非特权进程可做的事 |
  | --- | --- |
  | `-1` | 不做任何限制 |
  | `>=0` | 允许 per-process 与系统级监控，排除 raw tracepoint 与 ftrace |
  | `>=1` | 只允许 per-process 监控 |
  | `>=2` | 只允许采样**用户态**执行 |

- 拥有 `CAP_PERFMON`（5.8 引入）或 `CAP_SYS_ADMIN` 的进程可以绕过这些限制；给**别的**进程/别的用户映射的库挂钩，还需要额外的 ptrace 权限（`/proc/<pid>/mem` 可访问），因此**跨用户挂钩通常需要 root**。

**关键知识点**

- "普通用户能给自己程序挂钩"是正常能力，不是攻击特征。**真正有检测价值的是"谁在挂别人的库"**：挂在 `/lib`、`/usr/lib` 下**别人也在用的共享库**上，尤其是挂在枚举/比较类函数上。
- 反过来说，一个普通用户往自己的可执行文件里挂探针是合法的，但**往系统库里挂**通常需要 root——所以"非 root 进程在系统库上挂探针"是强异常信号。

**Go 落地思路**

采集 `perf_event_open` 事件时，规则要带上下文：`attr.type` 是否等于 uprobe PMU type（运行时读）、`attr.config1` 指向的路径是不是系统库、发起进程是不是 root、有没有已知的 APM/性能工具在白名单里。判定结论用三态：**已确认可疑 / 证据不足（unknown）/ 已知工具（info）**。

### 5. 偏移怎么算？为什么"按符号名挂"比"手工偏移"更抗变种？

**简洁答案**

uprobe 的定位是**文件 + 偏移**，不是符号名。手工计算流程是：

1. 从 `/proc/<pid>/maps` 拿到目标二进制的加载基址；
2. 用 `objdump -T` / `readelf -Ws` 拿到符号地址；
3. **减去加载基址**得到文件内偏移。

内核文档里的例子：`/bin/zsh` 加载在 `0x00400000`，符号 `zfree` 的地址是 `0x46420`，所以 uprobe 偏移是 `0x46420`。

对共享库/PIE 可执行文件，ELF 里 `st_value` 本身就是"相对加载基址的偏移"，正好和 uprobe 语义对齐；对 ET_EXEC 可执行文件，`st_value` 就是绝对地址。

**关键知识点**

- **`.dynsym` vs `.symtab`**：动态符号表只含导出符号，静态符号表还含内部函数。按名字挂（uprobe_multi）基本只能命中导出符号；攻击者若想挂内部函数，就得手工算偏移——**这正好给了我们一个检测抓手：偏移落在任何导出符号覆盖范围之外，本身就值得怀疑**。
- `st_size == 0` 的符号（多为汇编符号）不能按区间判断，反查时要保守处理。
- "按符号名挂"（uprobe_multi）抗变种的原因是：发行版升级、库被换版本后，**符号名还在，偏移变了**；手工偏移的旧探针会失效或挂错位置。
- 反过来，**uprobe 登记项里没有符号名**，所以防守方必须自己把偏移反查回符号名，这一步是纯 Go 就能做的事。

**Go 落地思路**

用标准库 `debug/elf` 解析目标库的动态符号表与静态符号表，按偏移做"最近符号 + 区间校验"：

```go
package logic

import (
	"debug/elf"
	"fmt"
	"os"
	"sort"
)

// Symbol 是 ELF 符号表中的一个符号。
type Symbol struct {
	Name  string
	Value uint64
	Size  uint64
}

// SymbolTable 保存按虚拟地址升序排列的符号，支持按偏移反查符号名。
type SymbolTable struct {
	Symbols []Symbol
}

// LookupOffset 返回覆盖 off 的符号。
//
// ELF 的 st_value 是符号的虚拟地址：ET_DYN（PIE 可执行文件 / 共享库）下它是
// 相对加载基址的偏移，正好与 uprobe 的 probe_offset 语义一致；ET_EXEC 下它
// 就是绝对地址。size 为 0 的符号（多为汇编符号）按保守策略视为命中。
func (t SymbolTable) LookupOffset(off uint64) (Symbol, bool) {
	idx := sort.Search(len(t.Symbols), func(i int) bool { return t.Symbols[i].Value > off })
	if idx == 0 {
		return Symbol{}, false
	}
	symbol := t.Symbols[idx-1]
	if symbol.Size > 0 && off >= symbol.Value+symbol.Size {
		return Symbol{}, false
	}
	return symbol, true
}

// LoadELFSymbols 读取目标文件的动态符号表与静态符号表。
//
// 只看 .dynsym 会漏掉内部符号（钩子可能就挂在内部函数上），因此两表都收；
// 对被 strip 掉 .symtab 的库，只能拿到导出符号。
func LoadELFSymbols(path string) (SymbolTable, error) {
	file, err := os.Open(path)
	if err != nil {
		return SymbolTable{}, fmt.Errorf("open elf %s: %w", path, err)
	}
	defer file.Close()

	ef, err := elf.NewFile(file)
	if err != nil {
		return SymbolTable{}, fmt.Errorf("parse elf %s: %w", path, err)
	}
	defer ef.Close()

	seen := make(map[string]struct{})
	symbols := make([]Symbol, 0, 256)
	collect := func(list []elf.Symbol) {
		for _, s := range list {
			if s.Name == "" || elf.ST_TYPE(s.Info) == elf.STT_SECTION {
				continue
			}
			key := fmt.Sprintf("%s@%d", s.Name, s.Value)
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			symbols = append(symbols, Symbol{Name: s.Name, Value: s.Value, Size: s.Size})
		}
	}
	if dyn, err := ef.DynamicSymbols(); err == nil {
		collect(dyn)
	}
	if stat, err := ef.Symbols(); err == nil {
		collect(stat)
	}
	if len(symbols) == 0 {
		return SymbolTable{}, fmt.Errorf("no symbol table found in %s", path)
	}

	sort.Slice(symbols, func(i, j int) bool {
		if symbols[i].Value == symbols[j].Value {
			return symbols[i].Name < symbols[j].Name
		}
		return symbols[i].Value < symbols[j].Value
	})
	return SymbolTable{Symbols: symbols}, nil
}
```

### 6. uretprobe 的原理和坑有哪些？

**简洁答案**

uretprobe 在函数**返回地址**处再打一个断点，因此每个命中要陷入内核**两次**（进入一次、返回一次）。

**关键知识点**

- 返回地址断点依赖函数真的通过 `ret` 返回。`longjmp`/`setjmp`、栈展开（`_Unwind_*`）、被信号打断后走 `sigreturn` 都不会触发返回探针——**uretprobe 存在"静默漏采"的天然缺口**。
- `$retval` 是返回探针独有的 fetcharg；入参探针上用不了。
- 高频函数上挂 uretprobe 会把"一次函数调用"变成"两次异常陷入"，**这是可被攻击者用来制造 DoS 的杠杆**：故意把探针挂在 `read`/`write`/`malloc` 上，主机负载会立刻飙升。
- 挂共享库时探针对**所有映射该库的进程**生效，放大效应是乘以进程数。

**Go 落地思路**

规则侧把"探针命中次数"作为独立指标：短时间某个探针命中数异常高，本身就是"探针被滥用 / 有人在用探针做探测"的信号。另外，**防守方自己挂 uretprobe 时要有熔断**：按目标库 + 符号维度统计命中速率，超阈值就自动摘除探针并上报。

### 7. 攻击者用 uprobe 能藏什么、能做什么？

**简洁答案**

按攻击目的分三类：

1. **隐藏（信息压制）**：挂 `readdir`/`readdir64`/`opendir`/`scandir` 隐藏目录项，挂 `fopen`/`fopen64`/`open`/`openat` 隐藏文件可打开性，挂 `stat`/`lstat`/`fstat`/`statx` 让文件"不存在"。
2. **绕过特征比对**：挂 `strcmp`/`strncmp`/`memcmp`/`strstr`，让安全产品比对恶意特征串时返回"不匹配"。
3. **干扰与反检测**：挂 `kill`/`_exit` 干扰处置动作；用 uprobe 去"探"安全产品的行为（观察它有没有打开某个文件、调用某个函数），等价于对 EDR 的侧信道探测。

**关键知识点**

- 这条路径的价值在于**不需要修改目标二进制**（不需要写磁盘、不需要改 inode 权限），也不需要 `LD_PRELOAD` 那样的环境变量注入，比传统的 `.so` 注入更隐蔽。
- 但它同样留下痕迹：tracefs 的 `uprobe_events` 里多了一条记录、perf 子系统多了一个事件、`uprobe_profile` 的命中数不为零。**只要 Agent 去看，这就是可检测的。**
- 反过来也要承认盲区：攻击者可以直接改写 libc 函数入口字节（inline patch），**完全不经过 uprobe 机制**，此时 tracefs 里干干净净。要覆盖这一类，需要配合文件哈希基线（站内《Linux IMA/EVM 完整性度量与策略降级检测》）与 `/proc/<pid>/maps` 的匿名可执行映射检查。

**Go 落地思路**

规则表要区分"枚举类/比较类"（高危）与"其他"（可疑度低）。同样是挂在 `libc.so.6` 上，钩 `readdir` 和钩 `gethostbyname` 的风险完全不同。判定输入：路径、偏移反查出的符号名、该符号是否在基线内、发起者是不是已知工具。

```go
package logic

import "strings"

// Conclusion 是检测结论的三态。
type Conclusion string

const (
	// ConclusionSuspicious 表示证据足够，判定为可疑挂钩。
	ConclusionSuspicious Conclusion = "suspicious"
	// ConclusionUnknown 表示证据不足（例如缺基线），不下结论。
	ConclusionUnknown Conclusion = "unknown"
	// ConclusionInfo 表示正常，例如已知的性能/APM 工具。
	ConclusionInfo Conclusion = "info"
)

// SensitiveProbeSymbols 是"枚举/比较"类函数。
//
// 这类函数一旦被挂钩，ls / ps / top / find 之类的用户态工具看到的就是被
// 篡改的结果，而内核视角（/proc、eBPF、audit）仍然是真的，跨视图对账就能
// 发现差异。
var SensitiveProbeSymbols = map[string]string{
	"readdir":   "目录枚举",
	"readdir64": "目录枚举",
	"opendir":   "目录枚举",
	"scandir":   "目录枚举",
	"fopen":     "文件打开",
	"fopen64":   "文件打开",
	"open":      "文件打开",
	"open64":    "文件打开",
	"openat":    "文件打开",
	"stat":      "文件属性",
	"lstat":     "文件属性",
	"fstat":     "文件属性",
	"statx":     "文件属性",
	"strcmp":    "字符串比较",
	"strncmp":   "字符串比较",
	"memcmp":    "内存比较",
	"strstr":    "字符串搜索",
	"fgets":     "文件读取",
	"fread":     "文件读取",
	"unlink":    "文件删除",
	"remove":    "文件删除",
	"kill":      "进程信号",
	"_exit":     "进程退出",
}

// UprobeInput 是一条探针的评估输入。
type UprobeInput struct {
	Event       UprobeEvent
	Symbol      string
	SymbolKnown bool
	InLibrary   bool
	KnownTool   bool
	HasBaseline bool
}

// Assessment 是一次评估的结论。
type Assessment struct {
	Conclusion Conclusion
	Reason     string
	Evidence   []string
}

// AssessUprobe 判定一条 uprobe 是否可疑。
//
// 判定顺序即证据强度顺序：先排除已知工具，再看路径是否属于系统库，再看被钩
// 的函数是否属于枚举/比较类，最后才用基线做确认。没有基线时输出 unknown，
// 而不是"默认安全"。
func AssessUprobe(in UprobeInput) Assessment {
	if in.KnownTool {
		return Assessment{Conclusion: ConclusionInfo, Reason: "known-tool-uprobe"}
	}
	if !in.InLibrary {
		return Assessment{
			Conclusion: ConclusionSuspicious,
			Reason:     "non-system-library-hook",
			Evidence:   []string{"probe path is not a system library: " + in.Event.Path},
		}
	}
	if category, ok := SensitiveProbeSymbols[in.Symbol]; ok {
		return Assessment{
			Conclusion: ConclusionSuspicious,
			Reason:     "sensitive-enumeration-hook",
			Evidence: []string{
				"hooked symbol " + in.Symbol + " (" + category + ")",
				"probe location: " + in.Event.Path,
			},
		}
	}
	if !in.SymbolKnown {
		return Assessment{
			Conclusion: ConclusionSuspicious,
			Reason:     "non-exported-offset-hook",
			Evidence:   []string{"probe offset is not covered by any exported symbol"},
		}
	}
	if !in.HasBaseline {
		return Assessment{Conclusion: ConclusionUnknown, Reason: "no-baseline"}
	}
	return Assessment{Conclusion: ConclusionInfo, Reason: "baseline-matched"}
}

// IsLibraryPath 判断路径是否位于系统库目录。
func IsLibraryPath(path string) bool {
	normalized := strings.ReplaceAll(path, "\\", "/")
	for _, dir := range []string{"/lib/", "/lib64/", "/usr/lib/", "/usr/lib64/", "/usr/local/lib/"} {
		if strings.Contains(normalized, dir) {
			return true
		}
	}
	return false
}
```

### 8. 防守方怎么用 uprobe？有什么代价？

**简洁答案**

防守侧用 uprobe 的价值在于**补齐内核视角看不见的语义**。典型用法：

- 在 `libc` 上挂 `execve`/`execveat`/`system`/`popen`：内核的 execve 事件往往拿不到完整 argv（尤其 `system()` 内部那次 execve），uprobe 可以在 libc 层补齐；
- 在 `libssl`/`libcrypto` 上挂 `SSL_write`/`EVP_Digest`：拿到明文或校验摘要算法的使用情况；
- 在目标业务二进制上挂自己的导出符号：采集业务语义（而不是通用的系统调用）。

开源生态里已经有成熟实践：Falco 的现代探针用 libc uprobe 覆盖 `execve`/`system`/`popen`；Tetragon 提供独立的 uprobe tracer，支持按符号名挂载。

**关键知识点**

- **代价一：性能**。每个命中一次异常陷入，挂 `read`/`write`/`malloc` 这类高频函数会显著拖慢整机；挂共享库时放大倍数是"进程数 × 调用频次"。
- **代价二：全局生效**。挂共享库 = 对所有使用该库的进程生效，Agent 自己也不例外（如果 Agent 用了 cgo 调该库，Agent 也会被自己的探针命中）。
- **代价三：易失效**。库文件被替换（升级、容器里重新挂载）后 inode 变了，旧探针失效，需要按 mmap/inode 变化重挂。
- **代价四：可被对抗**。攻击者可以先枚举探针再决定行为，或者专门去 hook Agent 用到的库函数。

**Go 落地思路**

防守侧挂探针要有"账本"：每个探针记录 `目标库 + 符号 + 挂载时间 + 命中速率 + 熔断阈值`。摘除探针时同步更新账本，避免"忘了自己挂过"的探针变成误报源——**这类残留探针往往是客户现场误报的头号来源**。

### 9. Go 写的 Agent 自己会不会被 uprobe 影响？Go 侧要注意什么？

**简洁答案**

好消息：**Go 编译出的二进制默认静态链接，不走 glibc**，所以"挂 glibc 符号"这类攻击对 Go Agent 基本无效。

更进一步：Go 的 `os.ReadDir`、`os.Open` 直接发 `getdents64`/`openat` 系统调用，不经过 glibc 封装函数。**这意味着 Go Agent 读到的 `/proc` 目录是内核视角的真值**，天然可以用来和被污染的用户态视图对账。

**关键知识点**

- **cgo 是分水岭**。一旦 Agent 里引入了 cgo（调用 `libpcap`、`sqlite`、`libc` 的加密库等），调用链就会回到 glibc，被 hook 的函数可能影响 Agent 自己的行为。关键路径（采集、对账、判定）建议保持纯 Go。
- Go 的 `os/exec`、`net` 包同样直接走系统调用，受影响面小；但 `os/user`、`net` 的 DNS 解析在 cgo 模式下会走 glibc 解析器。
- 反过来，**Go 二进制的符号不在 `.dynsym` 里**（除非用 `-buildmode=c-shared` 或插件），所以"按符号名挂 uprobe"挂不到 Go 运行时函数上；想挂只能手工算 `.symtab` 偏移——这又是一个"非导出偏移"检测点。

**Go 落地思路**

跨视图对账在 Go 里非常直接：

```go
entries, err := os.ReadDir("/proc")   // 走 getdents64，内核视角
```

把这批目录项和 `ps`/用户态枚举的结果做差集，差异点就是被隐藏的实体。跨视图差异要作为**独立的检测维度**上报，而不是塞进某一条具体规则。

### 10. 线上误报怎么排查？以及"没发现 uprobe 记录"是不是就安全？

**简洁答案**

按"先分清是谁挂的，再判断挂在哪，最后看挂的什么"三步走：

1. **谁挂的**：挂载进程是不是已知 APM/崩溃转储/性能分析工具（Perf、Datadog、OpenTelemetry、Java agent、core dump 收集器等）？是就进白名单。
2. **挂在哪**：目标是系统库还是自己 `/tmp` 下的文件？系统库 + 枚举类函数 = 高危；自有文件 = 大概率是自测工具。
3. **挂的什么**：偏移反查符号名；落在非导出符号上更可疑。

两个常见误报来源：客户环境的 APM 工具常年挂着 libc 探针；以及客户自研的调试 Agent（用 uprobe 采集业务函数）。

至于"没发现 uprobe 记录是否就安全"——**不是**。至少三个盲区：

- 攻击者改用 inline patch 直接改 libc 入口字节，不留 uprobe 痕迹；
- 探针挂在 **`/proc`、`/sys` 之外的、尚未被 Agent 读取过的库**上，或在 Agent 启动前就已挂好又被摘除；
- tracefs 没挂载、或者 Agent 的权限读不到 `uprobe_events`。

**关键知识点**

- **采集能力本身要能自证**：Agent 要上报"uprobe 登记项读取是否成功、读到了多少条"，否则"没发现"会被误读成"环境干净"。
- 结论三态：`suspicious` / `unknown`（含能力缺口）/ `info`（已知工具）。

## Go 落地思路

把检测拆成四层，每层都可以单独灰度：

```text
采集层：tracefs uprobe_events / uprobe_profile / uprobe PMU type
        └─ 解析成 UprobeEvent 结构（路径 + 偏移 + 类型）
解析层：偏移 → 符号名（debug/elf 读 .dynsym + .symtab，区间校验）
判定层：路径分类 + 敏感符号表 + 基线 + 白名单 → 三态结论
对抗层：跨视图对账（Go 直接读 /proc）+ 文件哈希基线兜底 inline patch
```

判定层是整套逻辑里最容易出误报的地方，顺序即证据强度顺序：

1. 已知工具 → `info`；
2. 目标不在系统库目录 → `suspicious`（`non-system-library-hook`）；
3. 符号命中敏感函数表 → `suspicious`（`sensitive-enumeration-hook`）；
4. 偏移不属于任何导出符号 → `suspicious`（`non-exported-offset-hook`）；
5. 缺基线 → `unknown`（`no-baseline`）；
6. 其余 → `info`（`baseline-matched`）。

其中"缺基线 → unknown"这条最容易被忽略：**没有基线不是"安全"，只是"说不清"**。

## 学习要点与知识点

- **uprobe = 在用户态指令上打断点**：命中即陷入内核，uretprobe 再在返回处打一次，每个命中两次陷入。共享库上的探针对所有映射该库的进程生效。
- **两条内核接口**：tracefs `uprobe_events`（人写、`p:`/`r:` 语法、最多 128 个 fetcharg、`$retval` 仅返回探针可用）与 perf 动态 PMU（程序用、`config1`=路径指针、`config2`=偏移、`config` bit0=retprobe）。两者要合起来看：前者给静态清单，后者给进程上下文。
- **权限模型就是 perf 的那套**：`perf_event_paranoid` 逐级收紧，`CAP_PERFMON`/`CAP_SYS_ADMIN` 可放开；跨用户挂钩别人库通常需要 root。
- **偏移语义**：ELF `st_value` 在 ET_DYN 下是相对加载基址的偏移，正好对齐 uprobe 的 `probe_offset`；ET_EXEC 下是绝对地址。
- **符号表选择**：`.dynsym` 只有导出符号，`.symtab` 还含内部函数；按名字挂只能命中导出符号，**挂到非导出偏移本身就是异常信号**。
- **检测抓手**：tracefs 登记项、`uprobe_profile` 命中数、perf 事件上下文、非导出偏移、跨视图差异、`/proc/<pid>/maps` 中的匿名可执行映射（inline patch 兜底）。
- **盲区**：inline patch 不留 uprobe 痕迹；uretprobe 对 `longjmp`/信号返回不触发；tracefs 未挂载或权限不足时能力缺口必须显式上报。
- **Go 侧优势**：静态链接不走 glibc、`os.ReadDir` 直发 `getdents64`，Agent 自带"内核视角"能力；cgo 是分水岭。
- **性能**：探针命中即陷入，挂在高频函数 + 共享库上是可放大的性能杠杆，防守侧自己挂探针也要有熔断和账本。

## 小练习 / 复盘题

1. 给 `ParseUprobeEvent` 增加对 `p:grp/ev /path:0x10+0x8`（带 `+OFFSET` 后缀）形式的解析，说明这个后缀在 fetcharg 语义里的含义，以及它和探针偏移的区别。
2. 在 `AssessUprobe` 里增加一条规则：同一 `路径+偏移` 上注册了**多个**探针事件时结论升级为 `suspicious`（`duplicate-hook`）。写测试说明为什么"同偏移重复挂"比"单挂"风险更高。
3. 写一个函数，输入是 `/proc/<pid>/maps` 的内容，输出该进程的所有**匿名可执行映射**（`r-xp` 且无文件路径），并说明这个信号如何覆盖"inline patch 绕过 uprobe 检测"的盲区。
4. 设计"跨视图对账"的最小实现：Agent 用 `os.ReadDir("/proc")` 拿到内核视角的 PID 集合，同时把 `ps` 的输出解析成用户视角集合，输出差集。分析为什么这个差集在容器里、在 `hidepid` 的机器上会有天然噪声。
5. 调研你的客户环境里哪些工具会注册 uprobe（APM、崩溃转储、Java agent、压测工具），产出一份白名单，并说明白名单按"进程 + 目标库 + 符号"维护还是按"进程"维护更稳。
6. 实现 uretprobe 的命中速率熔断：给定"目标库 + 符号"的命中次数时间序列，超过阈值就摘除探针并上报事件。估算一下挂在 `read`/`write` 上时阈值应该定在什么量级，并说明误伤正常业务的风险。
7. 用 `perf_event_open` 的 uprobe PMU 写一个最小采集程序（`attr.type` 从 sysfs 读、`config1` 传路径指针、`config2` 传偏移），说明 `config1` 是用户态指针时，BPF 程序里应该用哪个 helper 读取它。

## 参考

- 内核文档 Uprobe-tracer（tracefs 语法、fetcharg、`uprobe_profile`）：<https://www.kernel.org/doc/html/latest/trace/uprobetracer.html>
- `perf_event_open(2)`（uprobe/kprobe 动态 PMU、`uprobe_path`/`probe_offset`、retprobe 位）：<https://man7.org/linux/man-pages/man2/perf_event_open.2.html>
- 内核文档 perf 安全与 `perf_event_paranoid` 语义：<https://www.kernel.org/doc/html/latest/admin-guide/perf-security.html>
- uapi `include/uapi/linux/bpf.h`（`BPF_TRACE_UPROBE_MULTI`、`BPF_F_UPROBE_MULTI_RETURN`）：<https://github.com/torvalds/linux/blob/master/include/uapi/linux/bpf.h>
- libbpf uprobe 多点挂载 section（`uprobe.multi+`/`uretprobe.multi+`）：<https://github.com/libbpf/libbpf>
- Go `debug/elf` 文档：<https://pkg.go.dev/debug/elf>
- Go `os.ReadDir` 文档（目录读取语义）：<https://pkg.go.dev/os#ReadDir>

> 说明：文中 tracefs 语法、`perf_event_open` 的 uprobe 字段、`perf_event_paranoid` 取值语义来自内核文档与 man page；`uprobe_multi` 所需的内核版本与各发行版 libc 的实际符号偏移差异较大，需在目标环境实测后再写进规则。文中未在真实主机上注册过 uprobe，也未验证过攻击者 inline patch 的实际效果。
