---
title: "Go 主机安全面试：Linux Proc Connector 进程事件采集的丢失、富化竞态与对账"
date: 2026-12-14 09:00:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- netlink
- proc-connector
- collection
---

# Go 主机安全面试：Linux Proc Connector 进程事件采集的丢失、富化竞态与对账

## 岗位场景

面试官：

> "我们的 Linux Agent 在一些老内核机器上不能用 eBPF，只能走 netlink 的 proc connector（`cn_proc`）收进程事件。客户反馈：一次 Web RCE 之后，告警里只有 `bash`，看不到后面 `curl | sh` 的整条链；还有几台容器宿主机上，Agent 启动后一个进程事件都收不到，日志也没有报错。你怎么排查，又怎么把这条采集链路做可靠？"

`cn_proc` 的好处是**内核主动推送**、不需要加载 BPF 程序、不依赖 auditd，在老内核上依然可用。但它的事件非常"瘦"，丢了也不会自己告诉你，这正是面试里能拉开差距的地方：

- 事件里只有 PID/TGID、时间戳，没有路径、没有 argv，必须回头读 `/proc`，而此时进程可能已经退出，甚至 PID 已被复用。
- 内核发送时用的是不阻塞的分配方式，用户态收得慢会被丢，只留下一次 `ENOBUFS`。
- 订阅请求来自非初始 PID/用户命名空间时被**静默忽略**，没有错误码，也没有 ACK。

> 本文关于内核行为的描述，核对的是 Linux v6.12 的 `drivers/connector/cn_proc.c`、`connector.c`、`include/uapi/linux/cn_proc.h`、`fs/exec.c`、`kernel/fork.c`、`kernel/exit.c`。更老或更新的内核可能有差异，上线前请对照目标内核版本，文中没有做真实多内核实验。

## 高频面试题

### 1. proc connector 和 auditd、eBPF 相比，取舍是什么？

**简洁答案**

`cn_proc` 是内核通过 `NETLINK_CONNECTOR` 向订阅者广播 fork/exec/exit 等进程生命周期事件。它轻、依赖少，但**信息量最小、可靠性最弱、没有过滤能力**；auditd 能在系统调用上记录 `execve` 的 argv 和 exe，eBPF 能在内核里直接带出更多上下文并做预过滤。

**关键知识点**

- `cn_proc` 事件结构里只有 PID/TGID、父进程、退出码、`comm` 等，**没有 exe 路径和命令行**。
- exec 事件在 `fs/exec.c` 的 `exec_binprm()` 里、新映像已经换入之后发出，所以事后读 `/proc/<pid>/exe` 读到的通常是新程序，但这是一个**竞态窗口**，不是保证。
- 没有任何订阅者时内核不构造消息（`proc_event_num_listeners`），所以对未启用的机器没有开销；一旦启用，每次 fork/exec/exit 都要构造并广播一条。

**Go 落地思路**

别把采集方式写死。抽象成 `Collector` 接口，`cn_proc` 只是其中一个实现，事件里带上 `source` 和 `fidelity`（是否带 argv/路径）字段。规则引擎按字段是否存在选择规则，缺字段时降级为"弱证据"，而不是假装拿到了完整事件。这与"采集能力探测与降级"的思路一致。

### 2. 怎么订阅？为什么容器里的 Agent 什么都收不到，还不报错？

**简洁答案**

流程是：创建 `AF_NETLINK / SOCK_DGRAM / NETLINK_CONNECTOR(11)` 的 socket → `bind` 到组 `CN_IDX_PROC(1)` → 给内核发一条 `PROC_CN_MCAST_LISTEN` 的控制消息。**`bind` 成功不等于已订阅**，必须发出 LISTEN 并拿到 ACK 才算开始。

6.12 源码里 `cn_proc_mcast_ctl()` 开头明确写着：事件是相对于初始 PID 命名空间和初始用户命名空间上报的，所以**请求者不在初始命名空间时直接 `return`**，既不订阅也不回 ACK。

**关键知识点**

- `bind` 阶段 `cn_bind()` 对 `CN_IDX_PROC` 这个组放行；真正的门槛在 LISTEN 控制消息的命名空间检查。
- 事件里的 PID 都是**初始 PID 命名空间**的值。Agent 放在容器里、又没做特殊处理时，既收不到事件，PID 也对不上容器内视图。
- ACK 事件的 `what == PROC_EVENT_NONE`，`ack.err` 为错误码。把 ACK 当作"订阅成功"的唯一信号，超时没收到就上报"采集未生效"。
- 没有该内核功能时，创建 socket 通常会失败（协议不支持）；`/proc/net/connector` 能列出已注册的 connector 回调，可用于排障，但具体输出需在目标机器确认。

**Go 落地思路**

启动自检要有"订阅成功"的显式状态：`created → bound → listen_sent → acked`。如果 3 秒内没有 ACK，不要默默继续，直接上报 `collector_degraded{reason="no_ack", in_init_ns=...}`，让云端能一眼看出是"容器里部署 Agent 的问题"，而不是怀疑检测规则。部署上，宿主机 Agent 用 `hostPID` + 特权方式运行，或改用 eBPF。

下面是订阅的核心代码，仅 Linux 编译：

```go
// subscribe_linux.go
//go:build linux

package cnproc

import (
	"encoding/binary"
	"os"
	"syscall"
)

const (
	netlinkConnector = 11
	cnIdxProc        = 1
	nlmsgDone        = 3
	procListen       = 1
)

func Subscribe(rcvbuf int) (int, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, netlinkConnector)
	if err != nil {
		return -1, err
	}
	local := &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK, Groups: cnIdxProc, Pid: uint32(os.Getpid())}
	if err := syscall.Bind(fd, local); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	if err := syscall.SetsockoptInt(fd, syscall.SOL_SOCKET, syscall.SO_RCVBUF, rcvbuf); err != nil {
		syscall.Close(fd)
		return -1, err
	}

	order := binary.NativeEndian
	msg := make([]byte, nlmsgHdrLen+cnMsgHdrLen+4)
	order.PutUint32(msg[0:], uint32(len(msg)))
	order.PutUint16(msg[4:], nlmsgDone)
	order.PutUint32(msg[12:], uint32(os.Getpid()))
	order.PutUint32(msg[16:], cnIdxProc)
	order.PutUint32(msg[20:], 1)
	order.PutUint16(msg[32:], 4)
	order.PutUint32(msg[36:], procListen)
	if err := syscall.Sendto(fd, msg, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		syscall.Close(fd)
		return -1, err
	}
	return fd, nil
}
```

这里用 4 字节的老式控制消息，内核会按"订阅全部事件"处理；偏移就是 `nlmsghdr(16) + cn_msg(20) + data`。

### 3. 事件里有什么、没有什么？为什么不能把 exec 事件直接当检测输入？

**简洁答案**

事件头是 `what`、`cpu`、`timestamp_ns`，后面按类型是 fork（父/子的 pid、tgid）、exec（pid、tgid）、exit（pid、tgid、exit_code、exit_signal、父 pid/tgid）等。**exec 事件只有 PID，没有"执行了什么"。**要得到 exe 和 argv，只能事后读 `/proc/<pid>/exe`、`/proc/<pid>/cmdline`，而这中间有三种坏情况：

1. 进程已经退出（短命进程，`id`、`whoami`、一次性 `curl`），读到 `ENOENT`。
2. 进程又 exec 了别的程序，读到的是"下一个"程序。
3. PID 在这段时间内被复用，读到的是**另一个无关进程**。

**关键知识点**

- 攻击链里恰恰大量是短命进程，所以"RCE 之后只剩 bash"通常不是规则问题，是富化竞态。
- 这三种情况里，第 3 种最危险：它不会报错，只会把别人的 exe 贴到告警上，导致误报。
- 事件里的 `timestamp_ns` 来自 `ktime_get_ns()`，是内核单调时钟；`/proc/<pid>/stat` 里的 `starttime` 是开机后的时钟 tick。**两者不是同一个时钟，不要直接相减比较。**

**Go 落地思路**

事件必须带"富化状态"：`full`（完整）、`partial`（部分字段读不到）、`gone`（读不到）、`reused`（PID 被复用）。下游规则只在 `full` 时使用路径和命令行，`partial/gone` 的事件保留 PID 关系和时间线，让规则按"缺信息"处理，而不是把空字符串当成"没有命令行"。

### 4. 富化怎么做才不被 PID 复用骗？

**简洁答案**

用**前后两次读取 `/proc/<pid>/stat` 的 `starttime`**夹住中间读取 `cmdline`、`exe` 的动作：两次一致才认为这是同一个进程；不一致标记 `reused`；读 stat 就失败标记 `gone`。

**关键知识点**

- `/proc/<pid>/stat` 第二个字段 `comm` 放在括号里，可以含空格甚至括号，**要用最后一个 `)` 切分**，之后的第 20 个字段（从状态字段算起，下标 19）才是 `starttime`。
- 这只能把误判**降低**，不能消除：如果前后两次都在同一个 PID 的下一个"生命"里读到，仍然可能搞错；所以高价值场景（提权、反弹 shell）要靠更强的采集手段交叉验证。
- 读 `/proc` 本身有成本：每条 exec 事件要多次 `open`/`read`/`readlink` 系统调用，高峰期要限流和合并。

**Go 落地思路**

把文件系统访问抽成接口，生产实现读真实 `/proc`，测试实现伪造"读到一半进程消失"的各种序列：

```go
// enrich.go
package cnproc

import (
	"fmt"
	"strconv"
	"strings"
)

type Status string

const (
	Full    Status = "full"
	Partial Status = "partial"
	Gone    Status = "gone"
	Reused  Status = "reused"
)

type Proc struct {
	Exe       string
	Cmdline   []string
	StartTime uint64
	Status    Status
}

type ProcFS interface {
	ReadFile(path string) ([]byte, error)
	Readlink(path string) (string, error)
}

func startTime(stat []byte) (uint64, error) {
	s := string(stat)
	end := strings.LastIndexByte(s, ')')
	if end < 0 {
		return 0, fmt.Errorf("bad stat")
	}
	fields := strings.Fields(s[end+1:])
	if len(fields) < 20 {
		return 0, fmt.Errorf("bad stat")
	}
	return strconv.ParseUint(fields[19], 10, 64)
}

func Enrich(fs ProcFS, pid int32) Proc {
	base := "/proc/" + strconv.Itoa(int(pid))
	stat, err := fs.ReadFile(base + "/stat")
	if err != nil {
		return Proc{Status: Gone}
	}
	before, err := startTime(stat)
	if err != nil {
		return Proc{Status: Gone}
	}
	out := Proc{StartTime: before, Status: Full}
	if raw, err := fs.ReadFile(base + "/cmdline"); err == nil {
		out.Cmdline = strings.Split(strings.TrimRight(string(raw), "\x00"), "\x00")
	} else {
		out.Status = Partial
	}
	if exe, err := fs.Readlink(base + "/exe"); err == nil {
		out.Exe = exe
	} else {
		out.Status = Partial
	}
	stat, err = fs.ReadFile(base + "/stat")
	if err != nil {
		out.Status = Partial
		return out
	}
	if after, err := startTime(stat); err != nil || after != before {
		return Proc{Status: Reused}
	}
	return out
}
```

### 5. fork 和 exit 事件里，线程和进程怎么区分？

**简洁答案**

内核头文件的注释写得很清楚：用户态眼里的 PID 是线程组 ID（`tgid`），"线程 ID"才是内核的 `pid`。**fork 事件在 `copy_process` 之后对每个新建的 task 都会发**，线程（`clone(CLONE_THREAD)`）也算；exit 事件在 `do_exit()` 里对**每个 task**发。所以要用 `pid == tgid` 区分"新进程"和"新线程"。

**关键知识点**

- 把每个 fork 事件都当新进程，会让进程树里出现大量"进程"，其实是线程，一个多线程 Go 程序就能刷出几十个。
- exit 事件同理：线程退出会触发，不代表进程退出。`pid == tgid` 的退出是线程组 leader 退出，严谨起见还要结合 `/proc/<tgid>` 是否仍存在，或自己维护线程计数。
- exit 事件发在 `exit_notify()` 之后，此刻 `/proc/<pid>` 可能已是僵尸或消失，**不要在 exit 之后再去读进程信息**；该记的东西应该在 exec 时就缓存。

**Go 落地思路**

解码后立刻定标：`Event.IsProcess()`。进程表以 `(tgid, starttime)` 为键，不以 PID 为键；线程只用于统计，不进规则图。解码器的核心代码如下：

```go
// decode.go
package cnproc

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	nlmsgHdrLen = 16
	cnMsgHdrLen = 20
	evHdrLen    = 16

	EventFork uint32 = 0x1
	EventExec uint32 = 0x2
	EventExit uint32 = 0x80000000
)

var (
	ErrShort       = errors.New("cnproc: short message")
	ErrUnsupported = errors.New("cnproc: unsupported event")
)

type Event struct {
	What        uint32
	CPU         uint32
	Seq         uint32
	TimestampNS uint64
	PID, TGID   int32
	PPID, PTGID int32
	ExitCode    uint32
}

func (e Event) IsProcess() bool { return e.PID == e.TGID }

func Decode(buf []byte) (Event, error) {
	order := binary.NativeEndian
	if len(buf) < nlmsgHdrLen+cnMsgHdrLen+evHdrLen {
		return Event{}, ErrShort
	}
	if int(order.Uint32(buf[0:4])) > len(buf) {
		return Event{}, ErrShort
	}
	cn := buf[nlmsgHdrLen:]
	if order.Uint32(cn[0:4]) != 1 || order.Uint32(cn[4:8]) != 1 {
		return Event{}, fmt.Errorf("cnproc: not a proc event")
	}
	dataLen := int(order.Uint16(cn[16:18]))
	data := cn[cnMsgHdrLen:]
	if dataLen < evHdrLen || dataLen > len(data) {
		return Event{}, ErrShort
	}
	data = data[:dataLen]

	ev := Event{
		Seq:         order.Uint32(cn[8:12]),
		What:        order.Uint32(data[0:4]),
		CPU:         order.Uint32(data[4:8]),
		TimestampNS: order.Uint64(data[8:16]),
	}
	body := data[evHdrLen:]
	need, known := map[uint32]int{EventFork: 16, EventExec: 8, EventExit: 24}[ev.What]
	if !known {
		return ev, ErrUnsupported
	}
	if len(body) < need {
		return Event{}, ErrShort
	}
	i32 := func(off int) int32 { return int32(order.Uint32(body[off:])) }
	switch ev.What {
	case EventFork:
		ev.PPID, ev.PTGID, ev.PID, ev.TGID = i32(0), i32(4), i32(8), i32(12)
	case EventExec:
		ev.PID, ev.TGID = i32(0), i32(4)
	case EventExit:
		ev.PID, ev.TGID = i32(0), i32(4)
		ev.ExitCode = order.Uint32(body[8:])
		ev.PPID, ev.PTGID = i32(16), i32(20)
	}
	return ev, nil
}
```

注意：解码遇到 UID/GID/COMM 等当前不关心的事件返回 `ErrUnsupported`，但**头部（`CPU`、`Seq`）仍然被填好**，因为它们同样占用序号，丢事件检测需要它们（见下一题）。

### 6. 怎么发现丢事件？`ENOBUFS` 和 `seq` 缺口各说明什么？

**简洁答案**

两个信号：

1. **`recvfrom` 返回 `ENOBUFS`**：netlink 接收队列溢出过，至少丢了一批，但**不知道丢了多少**。
2. **`cn_msg.seq` 缺口**：6.12 的 `send_msg()` 里 `seq` 是**每 CPU 一个计数器**（`local_event.count`），事件头里还带 `cpu`。按 CPU 分别检查 `seq` 是否连续，就能算出丢了多少条。

**关键知识点**

- 序号在**过滤前**就分配了：所有 fork/exec/exit/uid/gid/comm/ACK 等事件都占一个序号。所以如果用带过滤掩码的订阅（只要 exec/exit），其他类型事件会在序号上造成"缺口"，**这种缺口不是丢包**。要用缺口统计，就订阅全部事件。
- 内核发送用 `GFP_NOWAIT`，内存紧张时分配失败会直接丢，并不会重试。这类丢失也表现为序号缺口，不一定伴随 `ENOBUFS`。
- 序号是 `uint32`，要用无符号减法处理回绕；回退（乱序）的包不能记作负丢失。
- 断线重连后别重置序号基线：内核计数器一直在走，保留基线才能量化"重连期间的盲区有多大"。

**Go 落地思路**

```go
// gap.go
package cnproc

type GapTracker struct {
	next map[uint32]uint32
}

func NewGapTracker() *GapTracker { return &GapTracker{next: map[uint32]uint32{}} }

func (t *GapTracker) Observe(cpu, seq uint32) (lost uint32) {
	want, ok := t.next[cpu]
	t.next[cpu] = seq + 1
	if !ok {
		return 0
	}
	if gap := seq - want; gap < 1<<31 {
		return gap
	}
	t.next[cpu] = want
	return 0
}
```

读循环里的使用方式：`Decode` 返回 `nil` **或** `ErrUnsupported` 时都调用 `Observe(ev.CPU, ev.Seq)`；`lost > 0` 或收到 `ENOBUFS` 时递增指标，并触发一次对账（见第 9 题）。对应的单测要覆盖"正常递增、缺口、乱序回退、多 CPU 独立、`uint32` 回绕"：

```go
func TestGapTracker(t *testing.T) {
	tr := NewGapTracker()
	steps := []struct{ cpu, seq, lost uint32 }{
		{0, 10, 0}, {0, 11, 0}, {0, 14, 2}, {1, 5, 0}, {0, 13, 0},
		{0, 15, 0}, {1, 9, 3}, {2, 1<<32 - 1, 0}, {2, 0, 0}, {2, 3, 2},
	}
	for _, s := range steps {
		if got := tr.Observe(s.cpu, s.seq); got != s.lost {
			t.Fatalf("cpu=%d seq=%d lost=%d want %d", s.cpu, s.seq, got, s.lost)
		}
	}
}
```

### 7. 读循环和缓冲区怎么设计，才能少丢？

**简洁答案**

原则是：**收包线程只做"收、解码、入队"，不做任何慢操作**。`/proc` 富化、规则匹配、上报都放到后面的 worker 池，队列有上限，满了就丢并计数，而不是反压到 socket。同时把 `SO_RCVBUF` 调大。

**关键知识点**

- `SO_RCVBUF` 受 `net.core.rmem_max` 上限约束，超过的部分会被截断；有 `CAP_NET_ADMIN` 时可以用 `SO_RCVBUFFORCE` 绕过上限。设置之后用 `getsockopt` 读回实际值（Linux 会把请求值翻倍作为内部记账）并上报。
- 收到 `ENOBUFS` 不能让读循环退出，也不能把它当致命错误；记录后继续读。`NETLINK_NO_ENOBUFS` 能让内核不再返回这个错误，但会让你**失去丢失信号**，这里不应开启。
- fork 炸弹、构建任务、编译、`find -exec` 会在毫秒内产生数万事件，这时应当保护 Agent：丢弃低价值事件（线程 fork、纯 exit），保留 exec 事件。
- Go 里读 netlink socket 用 `syscall.Recvfrom` 或 `golang.org/x/sys/unix`，每次读用预分配的大缓冲，不要每次 `make`。

**Go 落地思路**

```text
[recv goroutine] -> decode -> Observe(gap) -> ringbuf(有界)
                                        └─> [N 个 enrich worker] -> 进程表 -> 规则引擎
```

队列溢出走"丢弃并计数"，并在下一次对账窗口补偿。固定的指标：`recv_total`、`enobufs_total`、`seq_lost_total{cpu}`、`queue_drop_total`、`enrich_status_total{status}`、`rcvbuf_effective_bytes`。

### 8. 多个 CPU 的事件顺序可信吗？时间戳怎么用？

**简洁答案**

**同一个 CPU 内**序号保证先后；**不同 CPU 之间没有全局顺序保证**，到达 Agent 的顺序不等于发生顺序。时间戳 `timestamp_ns` 可以做粗排序，但不同 CPU 之间有微小差异，不能拿它精确判断"谁先谁后"。

**关键知识点**

- `send_msg()` 里用 `local_lock` 保证"本 CPU 上消息按序号发出"，这是它能提供的全部顺序保证。
- 父子关系不要依赖"fork 事件一定先于 exec 事件到达"。更稳妥：进程表允许"孤儿 exec"先建一个占位节点，等 fork 事件到达再补父子关系，设置超时后标记为 `parent_unknown`。
- `timestamp_ns` 是单调时钟（开机后经过的时间，不含挂起），与 `/proc/<pid>/stat` 的 `starttime`、系统墙上时钟都不是同一个时钟，换算要显式处理或干脆只用于同一来源内排序。

**Go 落地思路**

事件对象里同时保存 `recv_at`（Agent 收到的时间）和 `kernel_ts`（内核时间戳）。云端展示时间线用转换后的墙钟时间，并在文档里写清"同一进程内按序号，跨进程按近似时间"，避免客户拿它当司法级时间线。

### 9. 客户说漏报了，你怎么排查？丢了之后怎么补？

**简洁答案**

按"订阅是否生效 → 是否在丢 → 丢的是什么 → 富化质量 → 怎么补偿"的顺序排查。补偿用 `/proc` 全量扫描与进程表**对账**：发现丢失（`ENOBUFS` 或序号缺口）后，限速触发一次扫描，把扫描到但表里没有的进程补进去，标记 `source=reconcile`、`fidelity=low`。

**关键知识点**

- 排查清单：
  1. Agent 是否在初始 PID/用户命名空间里（订阅静默失败）？有没有 ACK？
  2. 内核是否具备 connector/proc events 功能？
  3. `enobufs_total`、`seq_lost_total` 在漏报时间点是否增长？
  4. `rcvbuf_effective_bytes` 是否被 `rmem_max` 截断？
  5. `enrich_status_total` 里 `gone` 的占比是否在异常高？
  6. 机器当时是否有 fork 风暴（构建、批处理、攻击者批量命令）？
- 对账能补"仍然存活的进程"，补不回已经退出的短命进程，这类只能在报告里声明"该时段采集有损，覆盖率不完整"。
- 对账扫描本身有开销，要限速，且和 `ENOBUFS` 风暴联动时要有冷却时间，避免"丢包 → 扫描 → 更卡 → 更丢包"。

**Go 落地思路**

对账结果和 `cn_proc` 事件走同一条进程表接口，用 `(tgid, starttime)` 去重。**覆盖率状态**要作为一等数据：每 N 秒上报 `collection_coverage{window, lost, reconciled}`，在告警详情里显示"此时段事件可能不完整"，这比悄悄漏掉更能获得客户信任。

## Go 落地小结

| 问题 | 处理方式 |
| --- | --- |
| 订阅静默失败 | 订阅状态机 + ACK 超时上报 |
| 事件信息不足 | 解码即定标，富化状态分级 |
| 短命进程/PID 复用 | `starttime` 夹读，`(tgid, starttime)` 作键 |
| 丢事件无感知 | 按 CPU 的序号缺口 + `ENOBUFS` 指标 |
| 慢处理拖垮收包 | 收包线程只入队，有界队列，丢弃并计数 |
| 丢失后的补偿 | 限速 `/proc` 对账，标记低保真来源 |

## 学习要点

1. `cn_proc` 的本质是**不可靠的通知**，不是可靠的审计日志；把它当成"线索"，再富化成"证据"。
2. 事件瘦，意味着富化竞态是常态，**必须**有富化状态和 PID 复用保护。
3. 序号是每 CPU 独立的，并且在过滤前分配；做丢失检测要订阅全部事件，并且把不关心的事件也算进序号。
4. 命名空间决定订阅是否生效，容器化部署要单独验证。
5. 采集有损时要如实上报覆盖率，而不是让规则在缺数据的情况下"沉默"。

## 小练习与复盘题

1. 在 Linux 虚拟机里写一个 Go 小程序订阅 `cn_proc`，打印 exec 事件，同时 `for i in $(seq 1 1000); do /bin/true; done`，统计有多少条 exec 事件在读取 `/proc/<pid>/exe` 时已经 `ENOENT`。
2. 把 `SO_RCVBUF` 分别设置为 `64KB` 和 `8MB`，用 fork 压测观察 `ENOBUFS` 与序号缺口的差别。
3. 把订阅改成只要 `EXEC|EXIT`（需要 8 字节的 `proc_input` 控制消息），看序号缺口为什么出现，却没有真实丢事件。
4. 为 `Enrich` 补测试：读 `cmdline` 之后进程消失、PID 被复用、`comm` 里含空格和 `)`。
5. 在容器里（不带宿主机 PID 命名空间）运行 Agent，验证它收不到 ACK，并设计一个对客户可读的报错文案。
6. 设计一次对账：当 `seq_lost_total` 增长时，如何避免连续触发多次全量扫描？
7. 复盘：如果 Agent 的收包 goroutine 卡死、socket 仍然存在，你怎么发现采集已经失效？（提示：自检金丝雀，定期启动一个带唯一标记的无害子进程，限时内必须在事件流里看到对应的 exec。）
8. 讨论：什么时候应该放弃 `cn_proc`，直接要求客户升级内核并启用 eBPF？

## 参考资料

- Linux 内核 `drivers/connector/cn_proc.c`、`connector.c`、`include/uapi/linux/cn_proc.h`（v6.12）
- Linux 内核 `fs/exec.c`、`kernel/fork.c`、`kernel/exit.c`（v6.12，事件发出位置）
- `netlink(7)`、`socket(7)`、`proc_pid_stat(5)` man page
