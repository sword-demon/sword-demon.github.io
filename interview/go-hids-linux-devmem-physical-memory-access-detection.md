---
title: "Go 主机安全面试：Linux /dev/mem、/dev/kmem 与 /dev/port 直接物理内存访问检测"
date: 2026-12-16 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- devmem
- kernel
- container-escape
---

# Go 主机安全面试：Linux /dev/mem、/dev/kmem 与 /dev/port 直接物理内存访问检测

## 岗位场景

主机安全产品每天面对的客户提问里，有一类特别难回答：

> “我们这台机器是不是被入侵了？攻击者能不能直接读内存、改内核、拿 GPU 里的数据？”

这类问题的答案往往绕不开三个字符设备：`/dev/mem`、`/dev/kmem`、`/dev/port`。它们是 Linux 里唯一能让**用户态直接触碰物理内存 / I/O 端口**的正规入口，天然是 rootkit、内存补丁攻击、DMA 攻击、容器逃逸的"理想跳板"。

典型攻击链路：

- **读物理内存 → 泄露内核符号与密钥**：绕过 KASLR 拿到内核基址，进一步定位 `prepare_kernel_cred`、`modprobe_path` 等符号；或者直接读出内存中的凭据、token。
- **写物理内存 → 打补丁**：修改内核代码页、内核数据结构，实现"内核态 rootkit"。
- **I/O 端口 → DMA 攻击**：x86 上通过 `/dev/port` 访问 PCI 配置空间与设备寄存器，绕过 OS 的页保护直接打设备（BluePill 这类公开研究就演示过在 Linux/KVM 客户机里用 `/dev/mem` 读宿主物理内存）。
- **容器逃逸**：容器若挂进了 `/dev/mem`，等于把宿主的物理内存交出去；`--privileged` 更是把门直接拆了。

所以这类题在面试里考察的从来不是“记住三个设备名”，而是**你能不能把内核的权限模型、配置开关、采集链路、结论分级串成一条可落地的检测链**。

## 高频面试题

### 1. `/dev/mem`、`/dev/kmem`、`/dev/port` 分别暴露什么？为什么都是高危面？

**简洁答案**：三者都是 `mem` 字符设备家族（主设备号 1）里的成员，但暴露的“视图”完全不同。

| 设备 | 主:次 | 必需内核配置 | 暴露的内容 |
| --- | --- | --- | --- |
| `/dev/mem` | 1:1 | `CONFIG_DEVMEM` | 物理内存，文件偏移即**物理地址** |
| `/dev/kmem` | 1:2 | `CONFIG_DEVMEM` | 内核虚拟内存（历史上的内核地址空间视图） |
| `/dev/port` | 1:4 | `CONFIG_DEVPORT` | x86 的 **I/O 端口空间**（`in/out` 指令的编程接口） |

**关键知识点**：

- `/dev/mem` 的偏移是物理地址而不是虚拟地址，读出来的数据是“机器真实内存”，里面既有用户数据也有内核数据（在内核配置允许的范围内）。
- `/dev/kmem` 提供内核内存视图，理论上可用于定位内核符号、篡改内核数据结构。实际可用性高度依赖内核版本与配置，主流发行版上通常已经不可用或被严格限制。
- `/dev/port` 是 x86 特有能力：它把 I/O 端口空间映射给用户态，攻击者可以用它访问 PCI 配置空间（经典做法是通过端口 `0xCF8`/`0xCFC` 读写 PCI 配置寄存器），配合 DMA 直接读写宿主机内存——这条路径绕开了 OS 的页保护，所以对云主机和虚拟化场景尤其致命。
- 内核在 `drivers/char/mem.c` 中用同一个打开处理函数服务 `/dev/mem`、`/dev/kmem`、`/dev/port`（`open_port` 加上 `open_mem` / `open_kmem` 的别名），所以**三者的权限门槛是一套**。

**Go 落地要点**：事件标准化时把这三个设备归一到同一个 `device` 维度，但保留原始路径字段；规则引擎里按“设备类型 + 能力位 + 访问方式”组合判定，不要按字符串硬编码散落在各处。

### 2. 打开这三个设备需要什么权限？`CAP_SYS_RAWIO` 到底管什么？

**简洁答案**：都需要 **root 级别的 `CAP_SYS_RAWIO` 能力**（capability 位号 **17**）。内核在 `drivers/char/mem.c` 的打开路径里统一做了 `capable(CAP_SYS_RAWIO)` 检查，失败返回 `-EPERM`。

**关键知识点**：

- `CAP_SYS_RAWIO` 属于 “Raw I/O” 能力组，管的是 `ioctl`/`ioperm`/`iopl`、`/dev/mem`、`/dev/kmem`、`/dev/port`、`/proc/devcore` 等原始 I/O 通道。
- 它**不等于** `CAP_SYS_ADMIN`（位号 21），也不等于 `CAP_SYS_PTRACE`（位号 19）。很多人在这里会答错：给容器加 `CAP_SYS_RAWIO` 就能读到物理内存，不需要 `CAP_SYS_ADMIN`。
- 能力是**可继承、可组合、可通过文件 capability 位赋予**的。`setcap cap_sys_rawio+ep /path/to/bin` 就能让一个非 root 二进制拿到这个能力，而且有效能力集（`CapEff`）会真正带上它——这就是很多人“明明不是 root 为什么还能开 /dev/mem”的答案。
- 能力是**命名空间相关**的：容器里的 `CAP_SYS_RAWIO` 相对宿主 namespace 而言，能力位在新的 user namespace 里通常拿不到，除非容器本身是特权的。
- 能力的“进程视图”可以从 `/proc/<pid>/status` 的 `CapEff` 读出，是十六进制的 64 位掩码，这是 Go Agent 做判定最省事的数据源。

**Go 落地要点**：把“能力位 → 业务语义”的映射抽成常量表（`CapSysRawIO = 17`），并提供 `Has(bit)` 判定；同时记录 `CapEff` 原始值上报，方便客户复现时对照 `getpcaps <pid>`。

### 3. `CONFIG_STRICT_DEVMEM` 和 `devmem_is_allowed()` 是什么？为什么 x86 上低 1MB 读出来是全 0？

**简洁答案**：`CONFIG_STRICT_DEVMEM`（x86/ARM64/PPC 上默认开启）让 `/dev/mem` 的每次访问都经过架构相关的 `devmem_is_allowed(pfn)` 检查，判定结果有三态：

- 返回 **1**：允许，读到真实数据。
- 返回 **2**：**允许打开但读到全 0**（读操作被“透明地”返回零）。
- 返回 **0**：**拒绝**，返回 `-EPERM`，内核会打印 `Program %s tried to access /dev/mem between %Lx->%Lx.`。

**关键知识点**：

- x86 的 `devmem_is_allowed`（`arch/x86/mm/init.c`）把**低 1MB** 判为“返回 2”，所以读出来全是 0；PCI 的 MMIO 区域走 `iomem_is_exclusive` 判定；其余普通系统内存判为“返回 0”，直接拒绝。
- 通用库实现（ARM64 等走 `lib/devmem.c`）更严格：只有**非 RAM 的内存映射外设区域**返回 1，普通系统 RAM 返回 0。
- `CONFIG_IO_STRICT_DEVMEM` 会把 IO 内存的判定进一步收紧到“空闲状态”，避免打断正在进行的设备传输。
- 关键结论：**`read()` 被限制不代表 `mmap()` 被限制**。历史上 mmap 路径的判定比 read 路径宽松，社区长期存在“`/dev/mem` 的 mmap 可以绕过 `devmem_is_allowed`”的讨论，后续内核版本在持续收紧。这条正是第 4 题的伏笔。

**Go 落地要点**：不要试图在 Agent 里复刻“某段物理地址能不能读”的内核逻辑——你做不到，也不该做。你要判定的是**“进程触碰了这类通道”**，而不是“这次读写是否成功”。

### 4. `read()` 被拦住了，`mmap()` 就安全吗？这题很多人会答错

**简洁答案**：**不一定**。`/dev/mem` 的 mmap 路径与 read 路径走的是两套判定，长期存在 mmap 侧限制更松的情况（社区有内核补丁专门收紧这条路径）。因此“读不出来”不等于“这条通道没被使用”。

**关键知识点**：

- mmap 的价值在于：一旦映射成功，后续对这块内存的读写是**普通内存访问**，不再逐次经过设备文件的 read/write 路径，很难再从系统调用层面留下痕迹。
- 映射是**持续状态**，会留在 `/proc/<pid>/maps` 里：可以看到形如 `ffffffffff600000-ffffffffff601000 rw-p 00000000 00:01 3 /dev/mem` 的行，`rw-` 权限位意味着可写。
- 反过来，**打开即关闭**的短命 fd 在 procfs 层面没有任何残留——`/proc/<pid>/fd` 只列当前打开的 fd。所以“扫描 /proc”这种事后取证方式天然有盲区，必须靠 syscall 层采集补齐。

**Go 落地要点**：检测要同时覆盖两条证据链：**fd 态**（`/proc/<pid>/fd` 的符号链接）和**映射态**（`/proc/<pid>/maps` 的行）。映射且可写（`w` 权限位）是权重最高的信号。

### 5. `/dev/port` 有什么用？为什么内核把它和 `/dev/mem` 放在一起？

**简洁答案**：`/dev/port` 把 x86 的 **I/O 端口空间**开放给用户态（`/dev/port` 的 `read`/`write` 对应 `in`/`out` 指令）。它不是“另一种内存”，但危险级别相当。

**关键知识点**：

- x86 上设备寄存器、PCI 配置空间都是通过 I/O 端口访问的。拿到 `/dev/port` 就等于拿到了**设备寄存器的读写能力**，可以改设备行为、触发 DMA。
- 内核 lockdown 的 `LOCKDOWN_DEV_MEM` 理由里明确写着：禁用 `/dev/mem`、`/dev/kmem`、`/dev/port`，其中一个目的就是**阻止原始 I/O 端口访问进而阻止 DMA**。这说明内核是把三者当作同一条防护线来管的。
- 端点安全视角：`/dev/port` 上的访问往往是**批量、字节序不定**的端口序列，特征和内存访问完全不同，用同一套“偏移 + 长度”模型去描述它会失真，规则里要单独建模。
- `CONFIG_DEVPORT` 不开（很多嵌入式/定制内核）或架构不是 x86 时，设备节点可能根本不存在——采集侧要区分“设备不存在”和“访问被拒绝”。

**Go 落地要点**：事件模型里给 `device` 加一个 `port` 维度，端口访问事件不要复用内存偏移字段，避免下游关联逻辑把它当成内存读写。

### 6. Kernel Lockdown（`LOCKDOWN_DEV_MEM`）是什么？防护降级本身要不要检测？

**简洁答案**：内核 lockdown 提供整机级别的“能力收缩”模式（`none` / `integrity` / `confidentiality`），在 `integrity` 与 `confidentiality` 模式下会阻止打开 `/dev/mem`、`/dev/kmem`、`/dev/port` 这类原始设备。

**关键知识点**：

- 状态可以从 `/sys/kernel/security/lockdown` 读出（该文件可能不存在，取决于内核是否编译了 `CONFIG_SECURITY_LOCKDOWN_LSM` / `CONFIG_SECURITY_LOCKDOWN`）。
- 语义是：**lockdown 打开 → 攻击面收窄；lockdown 被关掉 → 攻击面重新打开**。所以“防护降级”本身就是一条高价值告警，和我们之前做过的审计规则篡改、Defender 排除项篡改是同一类思路。
- 内核在打开路径里是“先查能力、再查 lockdown”，也就是说 lockdown 生效时，即便进程持有 `CAP_SYS_RAWIO` 也打不开——这给了检测一个**强信号**：如果看到进程持有 `CAP_SYS_RAWIO` 且这台机器处于 integrity 模式却没有访问事件，说明采集链路可能掉了。

**Go 落地要点**：把 lockdown 状态作为一条“防护状态”事件上报（agent 启动时采集 + 周期刷新），规则里作为上下文参与判定；判定优先级放在能力位之前（lockdown 生效则整体降级为 info）。

### 7. 这类行为怎么采集合？eBPF、auditd、procfs 各自能拿到什么、拿不到什么？

**简洁答案**：三条采集链各有盲区，必须组合使用。

| 采集方式 | 能拿到 | 拿不到 |
| --- | --- | --- |
| eBPF（`tracepoint/syscalls/sys_enter_openat` + `sys_enter_mmap`） | 打开/映射的**确切时刻**、路径、调用进程、fd、权限位 | 打开后关闭的历史轨迹（除非自己保留事件流） |
| auditd（`auditctl -w /dev/mem -p wa -k devmem`） | 文件级读写审计、调用者身份 | 内存映射语义、端口访问语义 |
| procfs（`/proc/<pid>/fd`、`/proc/<pid>/maps`） | **当前**状态：打开的 fd、可写映射区间 | 已经关闭的短命访问（完全无痕） |

**关键知识点**：

- procfs 扫描是**兜底 + 交叉验证**手段，不是主采集：它能把“此刻还开着的原始设备”挖出来，但抓不到 open→close 的瞬时行为。
- eBPF 侧的路径读取需要注意：`openat` 的路径参数是**用户态指针**，要用 `bpf_probe_read_user` 之类的方式安全读取；字符串不保证 NUL 结尾，要自己处理长度上限。
- auditd 的 watch 规则粒度是 inode 级别，能覆盖“短命访问”，但规则被攻击者改掉时静默失效，所以规则集本身要纳入基线对账。
- 采集优先级建议：**eBPF 为主（拿行为）+ procfs 为辅（拿状态）+ auditd 补盲区（拿文件级审计）**。

**Go 落地要点**：Go Agent 侧的 procfs 采集要做到**按需触发**——收到 eBPF 事件后再去读 `/proc/<pid>/fd` 和 `/proc/<pid>/maps` 做富化，而不是全量轮询所有进程。

### 8. Go 里怎么判定“一个进程持有 `CAP_SYS_RAWIO`”？怎么把 procfs 证据解析出来？

**简洁答案**：三步走——① 读 `/proc/<pid>/status` 的 `CapEff` 掩码，② 按位判断 `CapSysRawIO`（17），③ 扫 `/proc/<pid>/fd` 的符号链接和 `/proc/<pid>/maps` 的行，识别对原始设备的持有与映射。

**关键知识点**：

- `CapEff` 是 16 位十六进制字符串，例如 `0000003fffffffff`；必须按 **16 进制**解析，`strconv.ParseUint(s, 16, 64)`。
- `CapEff` 与 `CapPrm`（permitted）语义不同：**permitted 是上限，effective 是当前实际生效集合**。判定“现在能不能开 /dev/mem”要看 effective。
- `/proc/<pid>/maps` 的字段结构：地址区间、权限位（`rwxp`）、文件偏移、`dev`（主:次）、inode、路径名。判断可写映射看权限位里有没有 `w`；判断是不是 `/dev/mem` 看路径字段。
- 权限位里**没有 `w`** 的映射（例如 `--xp`）是执行映射，不是写映射，两者的严重级别不应该一样。

```go
package logic

import (
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// Capability bit numbers, see include/uapi/linux/capability.h.
const (
	CapSysRawIO  uint = 17
	CapSysAdmin  uint = 21
	CapSysPtrace uint = 19
)

// ProcCaps is the capability set of one process, parsed from /proc/<pid>/status.
type ProcCaps struct {
	Effective   uint64
	Permitted   uint64
	Inheritable uint64
	Ambient     uint64
	Found       bool
}

// Has reports whether the effective capability set contains the given bit.
func (c ProcCaps) Has(bit uint) bool {
	return c.Found && c.Effective&(uint64(1)<<bit) != 0
}

// ParseProcCaps parses the Cap* lines of /proc/<pid>/status.
func ParseProcCaps(r io.Reader) (ProcCaps, error) {
	var caps ProcCaps
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		name, value, ok := strings.Cut(scanner.Text(), ":")
		if !ok {
			continue
		}
		var target *uint64
		switch name {
		case "CapEff":
			target = &caps.Effective
		case "CapPrm":
			target = &caps.Permitted
		case "CapInh":
			target = &caps.Inheritable
		case "CapAmb":
			target = &caps.Ambient
		default:
			continue
		}
		parsed, err := strconv.ParseUint(strings.TrimSpace(value), 16, 64)
		if err != nil {
			return caps, fmt.Errorf("parse %s: %w", name, err)
		}
		*target = parsed
		caps.Found = true
	}
	if err := scanner.Err(); err != nil {
		return caps, err
	}
	if !caps.Found {
		return caps, fmt.Errorf("no capability fields found")
	}
	return caps, nil
}
```

procfs 侧的解析（fd 链接 + maps 映射）同样要注意路径匹配：maps 里的路径可能带 ` (deleted)` 后缀，路径本身也可能包含空格，所以不能简单按 `Fields()` 的第 6 个元素直接比较。

```go
package logic

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// RawPhysicalDevices are the kernel character devices that expose physical
// memory or I/O ports to user space.
var RawPhysicalDevices = []string{"/dev/mem", "/dev/kmem", "/dev/port"}

// RawAccess is one piece of evidence that a process touched a raw device.
type RawAccess struct {
	PID      int
	Device   string // /dev/mem, /dev/kmem or /dev/port
	Kind     string // "fd" means the device is opened, "map" means it is mapped
	Writable bool
	Start    uint64
	End      uint64
	Offset   uint64
}

// ScanProcessRawDevices collects raw device evidence for one pid from procfs.
func ScanProcessRawDevices(pid int) ([]RawAccess, error) {
	var out []RawAccess
	fdDir := fmt.Sprintf("/proc/%d/fd", pid)
	entries, err := os.ReadDir(fdDir)
	if err != nil {
		return nil, fmt.Errorf("read fd dir: %w", err)
	}
	for _, entry := range entries {
		target, err := os.Readlink(filepath.Join(fdDir, entry.Name()))
		if err != nil {
			continue
		}
		if !isRawDevice(target) {
			continue
		}
		out = append(out, RawAccess{PID: pid, Device: target, Kind: "fd"})
	}
	maps, err := os.Open(fmt.Sprintf("/proc/%d/maps", pid))
	if err != nil {
		return out, fmt.Errorf("read maps: %w", err)
	}
	defer maps.Close()
	out = append(out, ParseMaps(pid, maps)...)
	return out, nil
}

// ParseMaps extracts raw device mappings from /proc/<pid>/maps content.
func ParseMaps(pid int, r io.Reader) []RawAccess {
	var out []RawAccess
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 6 {
			continue
		}
		device, ok := matchRawDevice(strings.Join(fields[5:], " "))
		if !ok {
			continue
		}
		start, end, ok := parseAddrRange(fields[0])
		if !ok {
			continue
		}
		offset, err := strconv.ParseUint(fields[2], 16, 64)
		if err != nil {
			continue
		}
		out = append(out, RawAccess{
			PID:      pid,
			Device:   device,
			Kind:     "map",
			Writable: strings.Contains(fields[1], "w"),
			Start:    start,
			End:      end,
			Offset:   offset,
		})
	}
	return out
}

func isRawDevice(path string) bool {
	_, ok := matchRawDevice(path)
	return ok
}

func matchRawDevice(path string) (string, bool) {
	for _, device := range RawPhysicalDevices {
		if path == device || strings.HasPrefix(path, device+" ") {
			return device, true
		}
	}
	return "", false
}

func parseAddrRange(s string) (uint64, uint64, bool) {
	low, high, ok := strings.Cut(s, "-")
	if !ok {
		return 0, 0, false
	}
	start, err := strconv.ParseUint(low, 16, 64)
	if err != nil {
		return 0, 0, false
	}
	end, err := strconv.ParseUint(high, 16, 64)
	if err != nil {
		return 0, 0, false
	}
	return start, end, true
}
```

### 9. 怎么设计判定逻辑和结论分级？为什么必须是三态而不是二态？

**简洁答案**：判定要同时看四个输入：**设备类型**、**访问方式（打开 / 映射）**、**是否持有 `CAP_SYS_RAWIO`**、**整机 lockdown 状态**，再叠加**基线**。结论必须是 `info / suspicious / critical / unknown` 四档。

**关键知识点**：

- **三态（乃至四态）的意义在于表达“能力缺口”**：`unknown` 表示“我没采到 / 采不全”，而不是“没发生”。把采集失败当成干净，是主机安全产品最典型的漏报来源。
- 典型判定逻辑：`lockdown` 生效 → 全部 `info`（防护已挡住）；命中基线工具 → `info`；能力状态缺失 → `unknown`；`/dev/port` 或 `/dev/kmem` 且持有 `CAP_SYS_RAWIO` → `critical`；`/dev/mem` 可写映射 → `critical`（即使能力位读不到，映射本身已经是强证据）；其余 `suspicious`。
- 误报来源要提前想到：util-linux 的 `devmem` 工具、内存测试工具、GPU 驱动诊断程序、部分国产化平台的硬件巡检脚本、容器里的特权诊断容器。
- 基线不能只看“二进制路径”，还要看**能力位 + 设备 + 访问方式**的组合，因为同一个二进制被加 `setcap cap_sys_rawio` 之后风险完全不同。

```go
package logic

// Severity is the triage level of one raw physical device access.
type Severity string

const (
	SeverityInfo       Severity = "info"
	SeveritySuspicious Severity = "suspicious"
	SeverityCritical   Severity = "critical"
	SeverityUnknown    Severity = "unknown"
)

// RawAccessEvent is the normalized event handed to the rule engine.
type RawAccessEvent struct {
	PID           int
	UID           int
	Process       string
	Exe           string
	Device        string // /dev/mem, /dev/kmem or /dev/port
	Kind          string // "fd" or "map"
	Writable      bool
	Caps          ProcCaps
	LockdownState string // "none", "integrity", "confidentiality" or "unknown"
	InBaseline    bool
}

// Assess grades one raw physical device access event.
func Assess(ev RawAccessEvent) (Severity, string) {
	if !isRawDevice(ev.Device) {
		return SeverityUnknown, "not-a-raw-device"
	}
	switch ev.LockdownState {
	case "integrity", "confidentiality":
		return SeverityInfo, "kernel-lockdown-blocks-raw-device"
	}
	if ev.InBaseline {
		return SeverityInfo, "baseline-hardware-tool"
	}
	if !ev.Caps.Found {
		return SeverityUnknown, "capability-state-unavailable"
	}
	rawIO := ev.Caps.Has(CapSysRawIO)
	switch ev.Device {
	case "/dev/port":
		if rawIO {
			return SeverityCritical, "raw-io-port-with-cap-sys-rawio"
		}
		return SeveritySuspicious, "raw-io-port-open"
	case "/dev/kmem":
		if rawIO {
			return SeverityCritical, "kernel-memory-access-with-cap-sys-rawio"
		}
		return SeveritySuspicious, "kernel-memory-access"
	default:
		if ev.Kind == "map" && ev.Writable {
			return SeverityCritical, "writable-physical-mapping"
		}
		if rawIO {
			return SeverityCritical, "physical-memory-access-with-cap-sys-rawio"
		}
		return SeveritySuspicious, "physical-memory-access"
	}
}
```

判定逻辑一定要写成**纯函数**，输入是标准化事件、输出是等级 + 理由串。这样才能用表驱动测试把边界（缺能力位、可写映射、lockdown 生效、基线命中）全部钉死。

```go
package logic

import (
	"strings"
	"testing"
)

func TestParseProcCaps(t *testing.T) {
	status := "Name:\tbash\nUid:\t0\t0\t0\t0\nCapInh:\t0000000000000000\nCapPrm:\t000001ffffffffff\nCapEff:\t0000003fffffffff\nCapAmb:\t0000000000000000\n"
	caps, err := ParseProcCaps(strings.NewReader(status))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if !caps.Found {
		t.Fatal("expected capabilities to be found")
	}
	if !caps.Has(CapSysRawIO) {
		t.Fatal("expected CAP_SYS_RAWIO in effective set")
	}
}

func TestParseProcCapsMissing(t *testing.T) {
	if _, err := ParseProcCaps(strings.NewReader("Name:\tbash\n")); err == nil {
		t.Fatal("expected error when capability fields are absent")
	}
}

func TestParseMaps(t *testing.T) {
	maps := strings.Join([]string{
		"7f0000000000-7f0000001000 rw-p 00000000 00:00 0",
		"ffffffffff600000-ffffffffff601000 --xp 00000000 00:00 0 /dev/mem",
		"ffffffffff601000-ffffffffff602000 rw-p 00100000 00:01 3 /dev/mem",
		"ffffffffff602000-ffffffffff603000 r-xp 00000000 08:01 42 /usr/bin/foo",
	}, "\n")
	got := ParseMaps(42, strings.NewReader(maps))
	if len(got) != 2 {
		t.Fatalf("expected 2 raw mappings, got %d: %+v", len(got), got)
	}
	if got[0].Device != "/dev/mem" || got[0].Writable {
		t.Fatalf("unexpected first mapping: %+v", got[0])
	}
	if !got[1].Writable || got[1].Offset != 0x100000 {
		t.Fatalf("unexpected second mapping: %+v", got[1])
	}
}

func TestAssess(t *testing.T) {
	rawIO := ProcCaps{Effective: 1 << CapSysRawIO, Found: true}
	plain := ProcCaps{Effective: 0, Found: true}
	cases := []struct {
		name string
		ev   RawAccessEvent
		want Severity
	}{
		{"non raw device", RawAccessEvent{Device: "/dev/null", Caps: plain}, SeverityUnknown},
		{"lockdown active", RawAccessEvent{Device: "/dev/mem", Caps: rawIO, LockdownState: "integrity"}, SeverityInfo},
		{"baseline tool", RawAccessEvent{Device: "/dev/mem", Caps: rawIO, InBaseline: true}, SeverityInfo},
		{"cap state missing", RawAccessEvent{Device: "/dev/mem"}, SeverityUnknown},
		{"mem with rawio", RawAccessEvent{Device: "/dev/mem", Kind: "fd", Caps: rawIO}, SeverityCritical},
		{"mem without rawio", RawAccessEvent{Device: "/dev/mem", Kind: "fd", Caps: plain}, SeveritySuspicious},
		{"writable map", RawAccessEvent{Device: "/dev/mem", Kind: "map", Writable: true, Caps: plain}, SeverityCritical},
		{"kmem with rawio", RawAccessEvent{Device: "/dev/kmem", Kind: "fd", Caps: rawIO}, SeverityCritical},
		{"port with rawio", RawAccessEvent{Device: "/dev/port", Kind: "fd", Caps: rawIO}, SeverityCritical},
		{"port without rawio", RawAccessEvent{Device: "/dev/port", Kind: "fd", Caps: plain}, SeveritySuspicious},
	}
	for _, tc := range cases {
		got, reason := Assess(tc.ev)
		if got != tc.want {
			t.Fatalf("%s: got %s (%s), want %s", tc.name, got, reason, tc.want)
		}
	}
}
```

### 10. 客户现场“漏报告了”怎么排查？攻击链怎么关联？

**简洁答案**：按“**是不是没发生 → 是不是没采到 → 是不是采到了没判定 → 是不是判定了被降级**”四步顺序排查，不要一上来就改规则。

**关键知识点**：

- **能力缺口清单**（这一步最容易漏）：
  - 内核没编 `CONFIG_DEVMEM` / `CONFIG_DEVPORT`，设备节点根本不存在；
  - 发行版把 `/dev/mem` 节点删了或用 `udev` 规则隐藏（`devmem` 的 udev 规则会设置权限）；
  - 容器里没有 `/dev/mem`，Agent 看到的是容器视图；
  - `CAP_SYS_RAWIO` 在 user namespace 里被裁剪；
  - lockdown 处于 integrity/confidentiality 模式，攻击者根本打不开（这时候“没有告警”是**正确结果**，但要主动告诉客户防护是生效的）。
- **采集缺口**：eBPF 程序没挂上（内核不支持、BTF 缺失、容器里没有 `CAP_BPF`/`CAP_SYS_ADMIN`）、auditd 规则被清掉、procfs 富化因为进程退出而失败。
- **规则缺口**：基线把工具加得太宽（例如整条 `devmem` 命令链都进了白名单）、能力位读失败被判成 `unknown` 后被批量过滤。
- **攻击链关联**：原始设备访问往往不是终点，而是中段。典型的后续链路是：
  - `/dev/mem` 读 → 拿到 KASLR 基址 → 定位内核符号 → 写内核内存（内核态 rootkit）；
  - `/dev/port` 访问 → DMA 写宿主物理内存 → 逃逸出虚拟机边界；
  - `/dev/mem` 访问出现在**容器进程**里 → 直接判定为容器逃逸尝试。
  因此关联规则要把“原始设备访问”与“内核模块加载”“eBPF 程序加载”“内核模块签名失败”“容器逃逸类行为”放在同一条攻击链上评分，而不是孤立看单条告警。

**Go 落地要点**：给每一次告警带上**能力状态快照**（`CapEff`、`lockdown`、设备节点是否存在、内核相关 config 是否可读），客服排查时看一个字段就能判断是“没发生”还是“没看见”。

## 学习要点与知识点速查

- 三个设备同属 `mem` 字符设备家族：`/dev/mem`(1:1)、`/dev/kmem`(1:2)、`/dev/port`(1:4)，分别对应 `CONFIG_DEVMEM` 与 `CONFIG_DEVPORT`。
- 打开统一要求 `CAP_SYS_RAWIO`（位号 17），并受 kernel lockdown 的 `LOCKDOWN_DEV_MEM` 约束。
- `CAP_SYS_RAWIO` ≠ `CAP_SYS_ADMIN`(21) ≠ `CAP_SYS_PTRACE`(19)；能力可用 `setcap` 赋予单个二进制，也会随命名空间变化。
- `CONFIG_STRICT_DEVMEM` 下的 `devmem_is_allowed()` 返回 1（放行）/ 2（放行但读出全 0）/ 0（拒绝 `-EPERM`）；x86 低 1MB 返回 2，通用库实现只放行内存映射外设区域。
- **read 受限不代表 mmap 受限**——这是本主题最容易被忽略的坑。
- procfs 两视图：`/proc/<pid>/fd`（当前打开的 fd 符号链接）与 `/proc/<pid>/maps`（映射区间、权限位、路径）。短命 open→close 无任何残留，所以 procfs 只能是兜底与富化手段。
- 结论必须是多态：`info / suspicious / critical / unknown`，`unknown` 表达采集缺口而不是“干净”。
- 误报治理靠“设备 + 能力位 + 访问方式 + 基线”的组合，而不是单一路径白名单。
- 防护本身可被降级：lockdown 被关闭、auditd 规则被清、udev 规则被改，都应该作为独立事件上报。

## 小练习 / 复盘题

1. 在你的机器上执行 `ls -l /dev/mem /dev/kmem /dev/port` 和 `cat /proc/self/status | grep Cap`，确认主次设备号与 `CapEff` 的含义；如果 `CapEff` 里带上了 `CAP_SYS_RAWIO`，说明你当前 shell 拿到了什么额外能力？
2. 写一个 Go 函数，从 `/proc/<pid>/status` 解析 `Uid` 的四个字段（real/effective/saved/fs），并说明为什么判定“进程身份”要用 **effective uid** 而不是 real uid。
3. 在 `/proc/<pid>/maps` 里手动找一条映射，判断它是否可写（权限位里有没有 `w`），并说明“可写映射”与“只读映射”在风险上的差别。
4. 实现一个 `ParseMaps` 的扩展：识别路径为 `/dev/mem (deleted)` 的行（设备被删除但映射仍在），并给这类映射一个更高的风险权重，解释为什么“节点已删除但映射还在”反而更可疑。
5. 设计一个 eBPF 采集点：在 `sys_enter_openat` 上过滤路径前缀为 `/dev/` 且命中 `mem|kmem|port` 的调用，把 `pid`、`uid`、路径、fd 上报。说明这里为什么要用 `bpf_probe_read_user` 读路径，以及字符串长度上限该怎么设。
6. 为 `devmem`（util-linux 工具）设计一条基线：给出“路径 + 能力位 + 访问方式”的三元组基线，并解释为什么不能只按路径 `/usr/bin/devmem` 加白。
7. 假设某台客户机器上 `/sys/kernel/security/lockdown` 不存在，说明这意味着什么（是“防护没生效”还是“内核没这个特性”），以及你的 Agent 应该上报哪种状态。
8. 做一个攻击链设计题：把“容器内进程打开 `/dev/mem`”与“宿主机进程加载未签名内核模块”关联成一条攻击链，规定各自的加分项与升级条件，并说明在什么情况下这条链只能停留在 `suspicious` 而不能升级。

## 参考资料

- Linux 内核源码 `drivers/char/mem.c`：`CONFIG_DEVMEM` / `CONFIG_DEVPORT` 设备注册、`open_port` 中的 `capable(CAP_SYS_RAWIO)` 与 `security_locked_down(LOCKDOWN_DEV_MEM)` 检查。
- Linux 内核文档 `Documentation/security/lockdown.rst`：lockdown 模式与 `LOCKDOWN_DEV_MEM` 语义。
- `man 7 capabilities`：`CAP_SYS_RAWIO` 的定义与能力位号表。
- `man 5 proc_pid_status`：`CapInh` / `CapPrm` / `CapEff` / `CapAmb` 字段语义。
- `man 5 proc_pid_maps`：映射区间、权限位与路径字段格式。
- 公开研究：Sami Ibrahim 的 BluePill 演示了在 Linux/KVM 客户机中通过 `/dev/mem` 读取宿主物理内存。

> 文中涉及具体内核版本差异的地方（`devmem_is_allowed()` 的架构实现、`CONFIG_STRICT_DEVMEM` 与 mmap 路径的收紧进度），建议在目标客户环境的内核版本上实测确认，不要直接把结论当成通用事实。
