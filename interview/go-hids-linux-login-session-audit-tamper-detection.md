---
title: Go 主机安全面试：Linux 登录会话审计（utmp/wtmp/btmp/lastlog）篡改与痕迹清除检测
date: 2026-12-29 09:20:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- detection
- forensics
---

# Go 主机安全面试：Linux 登录会话审计（utmp/wtmp/btmp/lastlog）篡改与痕迹清除检测

主机被攻陷之后，"抹掉自己来过的痕迹"是几乎必做的一步。Linux 上最容易想到的是 `auth.log`、`secure`、`journald`，但还有一类**二进制**审计数据源，攻击者往往顾不上或者不知道怎么干净地改：`utmp`（当前在线会话）、`wtmp`（历史登录）、`btmp`（失败登录）、`lastlog`（每个 uid 的最后一次登录）。

这类数据的价值对 EDR 特别高：它们是**结构化的登录会话账本**，字段语义稳定（用户名、TTY、来源主机、时间戳、会话 id），天然适合做**跨源对账**——把 `wtmp` 里还原出来的登录会话，和 `auditd` 的登录事件、`journald` 的服务日志、`ss` 的当前连接做交叉验证。任何一方被改，账目就对不上。

这组题目面向 Go 语言的主机安全/EDR 研发岗位，重点不是复现攻击，而是：**怎么在 Go 里安全地解析定长二进制审计文件、怎么增量读而不把机器读挂、怎么把"记录级异常"和"文件级异常"分层表达、怎么用多源对账把单点篡改变成可交付的证据**。

## 岗位场景

某客户做的是**私有化交付的 EDR**，几千台 Linux 主机，其中既有传统的 CentOS 7，也有麒麟、统信、Ubuntu 22.04，还有一批跑在 K8s 里的容器。安全运营团队给的需求是：

1. 主机会话数据（谁、从哪登录、什么时候）在**事后取证**时必须拿得出来，不能因为轮转就丢；
2. 一旦发现某台机器上出现了"**登录痕迹对不上**"，要能立刻告警，而不是等人工翻日志；
3. 客户明确指出一个现实场景：红队拿到 root 后会 `rm -f /var/log/wtmp`、`> /var/log/btmp`，甚至**只删掉自己那几条记录**——"只删特定行"这种手法，单纯看文件大小是发现不了的；
4. 误报预算很紧：容器里没有 `/var/run/utmp`、发行版自带的 `logrotate` 会切 `wtmp`、运维同学手动 `truncate` 过老日志，这些都不能报。

你负责的模块要把"登录会话账本"做成一个**可持续采集、可做增量对账、可产出证据链**的采集项。

## 高频面试题与通俗答案

### 1. Linux 上有哪些登录会话相关的审计文件？分别记录什么、谁写它？

按"当前会话 / 历史会话 / 失败尝试 / 每个用户的最后一次"四条线来记：

| 文件 | 路径（常见） | 记录内容 | 写入方 |
| --- | --- | --- | --- |
| utmp | `/var/run/utmp` | **当前**在线会话，每个会话一条 `USER_PROCESS` | systemd-logind（现代发行版）、`login` |
| wtmp | `/var/log/wtmp` | 历史登录/登出，追加写 | `login`、`sshd`、systemd-logind |
| btmp | `/var/log/btmp` | 失败的登录尝试 | PAM / 登录组件（具体写入者随发行版与 PAM 版本而异） |
| lastlog | `/var/log/lastlog` | **按 uid 索引**的"最后一次登录" | 历史上是 `pam_lastlog` / glibc `login()`，现代发行版多已废弃 |

关键知识点：

- `utmp` 和 `wtmp` **结构完全相同**，都是 `struct utmp` 记录流，只是语义不同：`utmp` 只保留"此刻还在线"的会话，`wtmp` 是全量历史账本；
- `btmp` 也是 `struct utmp`，只是写进去的记录 `ut_user` 为空、`ut_type` 为 `USER_PROCESS`，表示"这次没成功"；
- `lastlog` **不是**记录流，而是**定长记录数组**，下标就是 uid，这是它和前三个最大的结构差异；
- glibc 2.34 起废弃了 `login()`/`logout()` 和 `lastlog` 的更新路径，Linux-PAM 1.4 起移除了 `pam_lastlog`，所以在 Ubuntu 22.04 这类新系统上，`/var/log/lastlog` **可能长期为空甚至不存在**——把它当强证据用会翻车。

Go 落地要点：采集端要**按文件存在性自适应**，不要硬编码路径；`lastlog` 缺失是正常态，不是异常。面试里如果只答"看 `wtmp` 就够了"，基本就落在"没考虑跨源对账"这一档。

### 2. `struct utmp` 的二进制布局长什么样？Go 里解析有什么坑？

glibc 的 `struct utmp`（64 位 x86_64）大致是：

```c
struct utmp {
  short ut_type;          // 记录类型
  pid_t ut_pid;           // 登录进程 pid
  char  ut_line[32];      // 终端名，如 pts/0、tty1
  char  ut_id[4];         // 会话标识字段
  char  ut_user[32];      // 用户名
  char  ut_host[256];     // 来源主机
  struct { short e_termination, e_exit; } ut_exit;
  int32_t ut_session;     // 会话 id，配对 USER_PROCESS / DEAD_PROCESS 用
  struct { int32_t tv_sec, tv_usec; } ut_tv;   // 登录时间
  int32_t ut_addr_v6[4];  // 远端地址（sshd 会写 IPv4-mapped IPv6）
  char  __unused[20];
};
```

在 x86_64 上这条记录**固定 384 字节**，全部按小端。

Go 解析的三个坑：

1. **不能直接 `binary.Read` 到一个 Go struct**。Go 的字段对齐规则和 C 不同，`short` 后面 Go 会补 2 字节再放 `int32`，C 的 `struct utmp` 在 `ut_type` 和 `ut_pid` 之间也有 padding，但两边的"补法"和字段顺序组合出来的整体布局未必相同——Go 里 `binary.Read` 对定长结构体是**按字段顺序紧密排列**、忽略 C 的对齐规则，整体大小算出来是 384 但**每个字段的偏移全错**。可靠做法是**显式写死偏移**，用 `binary.LittleEndian.Uint32/Uint16` 按字节取；
2. **定长字符数组不是 C 字符串**，靠 NUL 结尾，取出来要用 `TrimSpace` 之外再自己截 NUL；
3. **`struct` 大小和偏移随架构/libc 变化**，32 位平台、`musl` 与 glibc 的布局不一样。文中偏移针对 **glibc x86_64**，落地时必须在目标发行版上实测校正（或者干脆做运行时探测）。

```go
package utmpaudit

import (
	"encoding/binary"
	"errors"
	"strings"
)

// utmpRecordSize 是 glibc struct utmp 在 64 位 Linux 上的字节数。
// 不同 libc / 架构可能不同，落地时应按目标主机实测校正。
const utmpRecordSize = 384

// ut_type 取值，来自 glibc utmp.h 的枚举定义。
const (
	typeEmpty        int16 = 0
	typeBootTime     int16 = 1
	typeNewTime      int16 = 2
	typeOldTime      int16 = 3
	typeInitProcess  int16 = 4
	typeLoginProcess int16 = 5
	typeUserProcess  int16 = 6
	typeDeadProcess  int16 = 7
	typeAccounting   int16 = 8
)

// UtmpRecord 是 utmp/wtmp/btmp 共用的记录结构。
type UtmpRecord struct {
	Type       int16
	PID        int32
	Line       string
	ID         string
	User       string
	Host       string
	ExitTerm   int16
	ExitStatus int16
	Session    int32
	TvSec      int32
	TvUsec     int32
	AddrV6     [4]int32
}

// 字段偏移按 glibc x86_64 的 struct utmp 布局显式写死，而不是用 Go struct
// 直接 binary.Read：Go 的字段对齐规则与 C 不同，直接读会因 padding 错位。
const (
	offType     = 0
	offPID      = 4
	offLine     = 8
	offID       = 40
	offUser     = 44
	offHost     = 76
	offExitTerm = 332
	offExitStat = 334
	offSession  = 336
	offTvSec    = 340
	offTvUsec   = 344
	offAddrV6   = 348
)

// cstring 去掉定长字符数组里的 NUL 结尾和空白。
func cstring(b []byte) string {
	for i, c := range b {
		if c == 0 {
			b = b[:i]
			break
		}
	}
	return strings.TrimSpace(string(b))
}

// ParseUtmpRecord 解析一条定长 utmp 记录。
func ParseUtmpRecord(b []byte) (UtmpRecord, error) {
	if len(b) < utmpRecordSize {
		return UtmpRecord{}, errors.New("utmp: short record")
	}
	le := binary.LittleEndian
	r := UtmpRecord{
		Type:       int16(le.Uint16(b[offType:])),
		PID:        int32(le.Uint32(b[offPID:])),
		Line:       cstring(b[offLine : offLine+32]),
		ID:         cstring(b[offID : offID+4]),
		User:       cstring(b[offUser : offUser+32]),
		Host:       cstring(b[offHost : offHost+256]),
		ExitTerm:   int16(le.Uint16(b[offExitTerm:])),
		ExitStatus: int16(le.Uint16(b[offExitStat:])),
		Session:    int32(le.Uint32(b[offSession:])),
		TvSec:      int32(le.Uint32(b[offTvSec:])),
		TvUsec:     int32(le.Uint32(b[offTvUsec:])),
	}
	for i := 0; i < 4; i++ {
		r.AddrV6[i] = int32(le.Uint32(b[offAddrV6+i*4:]))
	}
	return r, nil
}
```

### 3. `ut_type` 有哪些取值？怎么从 `wtmp` 还原出"一次登录会话"？

glibc 的取值是 `EMPTY=0, RUN_LVL=1, BOOT_TIME=2, NEW_TIME=3, OLD_TIME=4, INIT_PROCESS=5, LOGIN_PROCESS=6, USER_PROCESS=7, DEAD_PROCESS=8, ACCOUNTING=9`。

会话还原靠 **`ut_session` 配对**：`USER_PROCESS` 表示会话开始，`DEAD_PROCESS` 表示同一 `ut_session` 结束（其 `ut_exit` 里带退出状态）。`wtmp` 里就是"开始一条、结束一条"交错出现。

于是有三种典型的**账目不平**：

- 出现 `DEAD_PROCESS` 却找不到配对的 `USER_PROCESS` → **开头被裁**（`wtmp` 头部被 `dd` 截掉，或被选择性删除过开头行）；
- 出现 `USER_PROCESS` 却没有对应 `DEAD_PROCESS` → **结尾被裁**（正常情况下正在在线的会话也长这样，要结合"当前时间"和 `utmp` 交叉判断）；
- 同一个 `ut_session` 出现两条 `USER_PROCESS` → 记录被**伪造插入**或原记录被改写。

Go 落地要点：把"配对"做成一个**纯函数**（输入记录切片，输出会话列表 + 异常列表），输入输出都是可测的结构体，这样表驱动测试能覆盖所有边界；采集侧只负责"拿到记录"，判定侧只负责"算账"，规则才能独立热更新。

```go
package utmpaudit

import (
	"fmt"
	"sort"
)

// Session 是一条由 utmp/wtmp 记录配对出来的登录会话。
type Session struct {
	User      string
	Line      string
	Host      string
	SessionID int32
	LoginAt   int32
	LogoutAt  int32
	Closed    bool
}

// Reconcile 把 wtmp/utmp 的原始记录配对成会话，并挑出对不上的地方。
// utmp/wtmp 的语义：USER_PROCESS 表示会话开始，DEAD_PROCESS 表示同一 session 的结束。
func Reconcile(records []UtmpRecord) ([]Session, []string) {
	open := map[int32]*Session{}
	var sessions []Session
	var problems []string

	for _, rec := range records {
		switch rec.Type {
		case typeUserProcess:
			if prev, ok := open[rec.Session]; ok {
				problems = append(problems, fmt.Sprintf(
					"session %d 重复出现 USER_PROCESS（前一条 user=%q 未闭合）", rec.Session, prev.User))
			}
			s := Session{
				User:      rec.User,
				Line:      rec.Line,
				Host:      rec.Host,
				SessionID: rec.Session,
				LoginAt:   rec.TvSec,
			}
			open[rec.Session] = &s
		case typeDeadProcess:
			s, ok := open[rec.Session]
			if !ok {
				problems = append(problems, fmt.Sprintf(
					"session %d 出现 DEAD_PROCESS 但没有对应的 USER_PROCESS（记录可能被删）", rec.Session))
				continue
			}
			s.LogoutAt = rec.TvSec
			s.Closed = true
			sessions = append(sessions, *s)
			delete(open, rec.Session)
		}
	}

	// 还没有 DEAD_PROCESS 的会话：要么是当前在线会话，要么是退出记录被抹掉。
	ids := make([]int, 0, len(open))
	for id := range open {
		ids = append(ids, int(id))
	}
	sort.Ints(ids)
	for _, id := range ids {
		s := open[int32(id)]
		sessions = append(sessions, *s)
	}

	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].LoginAt != sessions[j].LoginAt {
			return sessions[i].LoginAt < sessions[j].LoginAt
		}
		return sessions[i].SessionID < sessions[j].SessionID
	})
	return sessions, problems
}
```

### 4. 攻击者清理登录痕迹有哪几种手法？各自能被什么信号发现？

按"清理粒度"分，从粗到细：

| 手法 | 典型命令 | 能发现的信号 | 置信度 |
| --- | --- | --- | --- |
| 删文件 | `rm -f /var/log/wtmp` | 文件消失 / inode 变化 / 与 `utmp`、auditd 矛盾 | 高 |
| 整体截断 | `> /var/log/wtmp`、`truncate -s 0` | 文件大小相对基线变小、mtime 变新 | 高 |
| 轮转伪装 | `mv wtmp wtmp.0` | inode 变化、目录出现异常 `wtmp.*` | 中 |
| 只删特定行 | 脚本按 `ut_user`/`ut_host` 过滤重写文件 | **文件大小变化很小甚至不变**、记录级配对断裂、跨源对账矛盾 | 高（最难） |
| 原地改写 | `dd conv=notrunc` 覆盖某条记录 | **大小不变但 mtime 变新** | 高 |
| 伪造记录 | 构造 `USER_PROCESS` 补齐被删的行 | 记录级"多出来的登录"、与 `auditd`/`journald` 无对应 | 高 |

关键洞察：**"只删特定行"和"原地改写"这两种手法，用文件大小这一维度几乎必然漏掉**。前者会把记录替换成别的内容（大小可能只差几个字节），后者大小完全不变。所以检测必须下沉到**记录级**——每条 `USER_PROCESS` 都要能找到一个独立的外部证据（auditd 的 `USER_LOGIN`/`USER_START` 事件、journald 的 `session-open`、auth.log 的 `Accepted password`）。

Go 落地要点：把"文件级信号"和"记录级信号"分成两层数据结构上报，运营侧一眼能区分"文件被删了"（粗暴）和"某几条记录对不上"（精细），也避免把所有信号塞进一个大字符串里导致没法做聚合统计。

### 5. 只看 `wtmp` 内部一致性能发现什么？为什么必须做跨源对账？

只看 `wtmp` 内部，最多能发现"**记录被删了**"这类破坏性证据，但有两类问题它天然看不见：

1. **被删记录本身**。删掉一条 `USER_PROCESS`，账本是"平的"——你根本不知道曾经有过这次登录，只能靠"应该有却没有"来发现；
2. **审计面被整体关掉**。`auditd` 停了、`wtmp` 被清空、`journald` 被 vacuum，这时 `wtmp` 内部是自洽的。

跨源对账的思路是：**用不受攻击者控制或难以同时控制的多个来源，交叉验证同一个事实**。

以"一次 SSH 登录"为例，可对账的源：

- `wtmp` 里的 `USER_PROCESS`（用户、来源、TTY、时间）；
- `auditd` 的 `USER_LOGIN` / `USER_START` 事件（pid、时间、uid、auid、exe）；
- `journald` 里 `sshd` 的 `session opened` / `Accepted publickey`；
- `auth.log` / `secure` 的 `Accepted password for ... from ...`；
- 运行态的 `utmp`（当前在线会话）与 `ss -tnp` 的 ESTABLISHED 连接；
- `lastlog` 里该 uid 的最后一次登录时间。

其中 `auditd` 的 **auid（audit uid）**特别关键：`auid` 是登录用户的**原始登录身份**，即使攻击者 `su` 到 root 也改不掉；`uid` 只是当前有效身份。所以"登录后提权"和"直接 root 登录"在 auditd 事件里是能区分开的。

Go 落地要点：对账逻辑写成**两侧证据的 join**，输出"左侧有、右侧无"和"右侧有、左侧无"两种缺失，而不是布尔判断。差集本身就是告警素材。

### 6. `lastlog` 有什么特殊之处？它的坑在哪？

`lastlog` 是**按 uid 索引的定长记录数组**（不是记录流），每条包含"最后一次登录时间、TTY、来源主机"，**不含用户名**——用户名要从 `passwd` 里按 uid 反查。

坑有三个：

1. **步长随实现而异**。glibc 的 `struct lastlog` 用 32 位时间戳（292 字节），内核侧的结构在 64 位下用 `long` 时间戳（296 字节）。写死步长会在某些机器上全盘错位。稳妥做法是**运行时探测**：按候选步长试读 uid 0 的记录，看时间戳是否落在合理区间、TTY 字段是否可打印，再用能解释最多记录的步长；
2. **现代发行版上它经常是空的**。glibc 2.34 移除了 `lastlog` 的更新路径，Linux-PAM 1.4 移除了 `pam_lastlog`。所以"lastlog 和 wtmp 对不上"在 Ubuntu 22.04 上可能是**正常态**，不能作为高置信信号；
3. **它天然是"每个用户一条"的**，天然适合做"这个账号最近一次从哪登录"的用户画像基线，而不是会话级证据。

```go
package utmpaudit

import (
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"time"
)

// lastlog 记录步长候选：glibc struct lastlog 的 ll_time 是 __time_t，
// 64 位为 296 字节、32 位为 292 字节。发行版不一致，运行时探测更稳。
var lastlogStrides = []int64{296, 292}

// LastlogEntry 是 /var/log/lastlog 中某个 uid 的定长记录。
// lastlog 是按 uid 索引的定长数组，记录里没有用户名，只有时间、tty 和来源主机。
type LastlogEntry struct {
	Time int64
	Line string
	Host string
}

// LastlogReader 按 uid 随机读取 /var/log/lastlog。
type LastlogReader struct {
	f      *os.File
	siz    int64
	stride int64
}

// OpenLastlog 打开 lastlog 并探测记录步长。
func OpenLastlog(path string) (*LastlogReader, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	stride, err := detectLastlogStride(f, info.Size())
	if err != nil {
		f.Close()
		return nil, err
	}
	return &LastlogReader{f: f, siz: info.Size(), stride: stride}, nil
}

func (r *LastlogReader) Close() error { return r.f.Close() }

// Stride 返回探测到的记录步长，便于在告警里说明口径。
func (r *LastlogReader) Stride() int64 { return r.stride }

// Lookup 返回某个 uid 的最后一次登录记录。
func (r *LastlogReader) Lookup(uid int32) (LastlogEntry, bool, error) {
	off := int64(uid) * r.stride
	if off+r.stride > r.siz {
		return LastlogEntry{}, false, nil // 该 uid 没有记录，可能从未登录过
	}
	buf := make([]byte, r.stride)
	if _, err := io.ReadFull(io.NewSectionReader(r.f, off, r.stride), buf); err != nil {
		return LastlogEntry{}, false, err
	}
	return parseLastlogEntry(buf, r.stride), true, nil
}

func parseLastlogEntry(buf []byte, stride int64) LastlogEntry {
	le := binary.LittleEndian
	ts := int64(le.Uint32(buf[0:4]))
	lineOff := 4
	if stride == 296 {
		ts = int64(le.Uint64(buf[0:8]))
		lineOff = 8
	}
	return LastlogEntry{
		Time: ts,
		Line: cstring(buf[lineOff : lineOff+32]),
		Host: cstring(buf[lineOff+32 : lineOff+288]),
	}
}

// detectLastlogStride 在候选步长中挑一个最合理的：文件大小整除、
// 且抽样记录的字段（时间戳、tty、主机）都讲得通。
func detectLastlogStride(f *os.File, size int64) (int64, error) {
	minTime := time.Now().AddDate(-10, 0, 0).Unix()
	maxTime := time.Now().AddDate(1, 0, 0).Unix()

	best, bestScore := int64(0), -1
	for _, stride := range lastlogStrides {
		if size < stride || size%stride != 0 {
			continue
		}
		score := 0
		count := size / stride
		if count > 64 {
			count = 64
		}
		for uid := int64(0); uid < count; uid++ {
			buf := make([]byte, stride)
			if _, err := io.ReadFull(io.NewSectionReader(f, uid*stride, stride), buf); err != nil {
				break
			}
			entry := parseLastlogEntry(buf, stride)
			if entry.Time == 0 {
				// 从未登录：整条记录应当基本为空。
				if entry.Line == "" && entry.Host == "" {
					score++
				}
				continue
			}
			if entry.Time < minTime || entry.Time > maxTime {
				continue
			}
			score++
		}
		if score > bestScore {
			best, bestScore = stride, score
		}
	}
	if bestScore <= 0 {
		return 0, fmt.Errorf("lastlog: 无法确定记录步长，文件大小 %d", size)
	}
	return best, nil
}
```

### 7. Go 里怎么增量读 `wtmp`？`logrotate` 的两种行为都要处理

`wtmp` 是追加写的记录流，`logrotate` 对它的处理有两种典型方式，**游标行为完全不同**：

- **rename + create**（默认 `create` 模式）：`wtmp` 被重命名成 `wtmp.1`，新的 `wtmp` 是**全新 inode**。此时旧游标指向的是老文件，新文件必须**从头读**；
- **copytruncate**：先把内容拷到 `wtmp.1`，再**原地截断** `wtmp`。inode 不变，但**新文件大小小于旧游标位置**，此时如果不重置游标，就会永远卡在"读不到新数据"的状态。

判断方法很简单：用 `os.SameFile(旧 FileInfo, 新 FileInfo)` 判断 inode 是否换过（换过 → 重置游标），再用 `新 size < 旧游标` 判断是否被截断（截断 → 重置游标）。这是纯文件元数据判断，不需要读内容，也不受 `logrotate` 具体实现影响。

另外两个工程细节：

- **不要 `os.ReadFile` 全量读**。长期运行的机器上 `wtmp` 几百 MB 很常见，一次性读进内存会直接制造 OOM 风险。用 `ReadAt` 按 `384` 字节步进，最后一条不足 384 字节的部分当作"正在写入的半条记录"丢弃（下一轮再读）；
- **游标要持久化**。Agent 重启后如果从 0 开始全量重扫，几千台机器的启动风暴会把磁盘打满。至少记住"上次扫到的文件 inode + 字节偏移"，并在 inode 变化时重置。

```go
package utmpaudit

import (
	"io"
	"os"
)

// SessionEvent 是一条会话记录加上它在该文件中的字节偏移。
type SessionEvent struct {
	Record UtmpRecord
	Offset int64
}

// Tailer 增量读取 utmp/wtmp/btmp 这类定长记录文件。
// 关键点：文件会被 logrotate 替换或截断，游标必须能在这两种情况下正确重置。
type Tailer struct {
	path   string
	cursor int64
	last   os.FileInfo
}

func NewTailer(path string) *Tailer {
	return &Tailer{path: path}
}

// Poll 返回上次游标之后新增的记录。
func (t *Tailer) Poll() ([]SessionEvent, error) {
	f, err := os.Open(t.path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}

	switch {
	case t.last == nil:
		// 首次：整文件从头扫一遍。
	case !os.SameFile(t.last, info):
		// 文件被替换（logrotate rename + create）：重新从头扫。
		t.cursor = 0
	case info.Size() < t.cursor:
		// 文件被截断（copytruncate）：同样要重置游标。
		t.cursor = 0
	}
	t.last = info

	if info.Size() <= t.cursor {
		return nil, nil
	}

	buf := make([]byte, utmpRecordSize)
	var events []SessionEvent
	for {
		off := t.cursor
		n, err := f.ReadAt(buf, off)
		if n == utmpRecordSize {
			rec, perr := ParseUtmpRecord(buf)
			if perr != nil {
				return events, perr
			}
			events = append(events, SessionEvent{Record: rec, Offset: off})
			t.cursor += utmpRecordSize
			continue
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return events, err
		}
		break
	}
	return events, nil
}
```

### 8. 文件级信号怎么设计？注意 `utmp` 和 `wtmp` 的语义差别

基线对比是最便宜的信号：记录上一次的 `(size, mtime)`，本轮再取一次比。

- `size` 变小 → 截断；
- `size` 不变但 `mtime` 变新 → **原地改写**（追加写一定让 size 变大，所以这个组合很可疑）；
- `size` 变大 → 正常追加，或"删了 N 条又补了 M 条"（M≈N 时 size 不变或变化极小——这正是"只删特定行"最难被发现的原因）；
- inode 变了 → 轮转或替换。

关键坑：**`utmp` 不能用同一套判断**。`utmp` 是"当前会话"文件，systemd-logind 会**定期重写**它（会话结束就整体刷新），`size` 不变而 `mtime` 变新是**正常行为**。所以：

- `wtmp` / `btmp`（历史/失败，追加语义）→ 适用"原地改写"判据；
- `utmp`（当前态，整体重写语义）→ 只适用"文件消失"和"内容与已知在线会话矛盾"。

这一条是面试里的高频区分点：很多实现会把同一套规则无差别套到三个文件上，然后被客户的 systemd-logind 刷出大量误报。

```go
package utmpaudit

import (
	"fmt"
	"os"
	"time"
)

// FileBaseline 保存上次观测到的文件状态，用于识别截断与原地改写。
type FileBaseline struct {
	Size    int64
	ModTime time.Time
}

// DetectTamper 判断定长记录文件是否出现截断或原地改写。
// 前提：wtmp/btmp 正常情况下只追加，不原地改写；utmp 是例外（当前会话文件会被重写），
// 所以这个判断只适合对 wtmp/btmp 使用。
func DetectTamper(base FileBaseline, curSize int64, curMod time.Time) string {
	switch {
	case curSize < base.Size:
		return fmt.Sprintf("文件被截断：%d -> %d 字节（少了 %d 字节）", base.Size, curSize, base.Size-curSize)
	case curSize == base.Size && curMod.After(base.ModTime):
		return fmt.Sprintf("文件被原地改写：大小仍为 %d 字节，但 mtime 从 %s 变为 %s",
			curSize, base.ModTime.Format(time.RFC3339), curMod.Format(time.RFC3339))
	}
	return ""
}

// Baseline 返回当前文件状态，作为下次比较的基线。
func Baseline(path string) (FileBaseline, error) {
	info, err := os.Stat(path)
	if err != nil {
		return FileBaseline{}, err
	}
	return FileBaseline{Size: info.Size(), ModTime: info.ModTime()}, nil
}
```

### 9. `lastlog` 和 `wtmp` 对不上，能说明什么？

理论上，如果 `lastlog` 还在被更新，那么"某 uid 的最后一次登录时间"应该等于 `wtmp` 里该用户**最近一次 `USER_PROCESS`** 的时间。两者不一致，可能的原因：

- `wtmp` 被删过（`lastlog` 没同步删）→ **痕迹清除**；
- `lastlog` 被改过（`wtmp` 保持完整）→ **伪造**；
- `lastlog` 是陈旧的（现代发行版不再更新）→ **正常态**，不是攻击。

所以这个对账的价值在于"**多一个独立证据源**"，但**不能单独作为高置信告警**。工程上正确的做法是把它作为**佐证信号**：当 `wtmp` 已被判定异常时，用 `lastlog` 的差异去**加强**结论（"不仅 wtmp 缺了这条，lastlog 里还留着这条登录的时间戳，说明文件是被选择性删除的"）；而不是当 `wtmp` 正常时，仅凭 `lastlog` 陈旧就报警。

Go 落地要点：对账函数要返回**方向**（谁比谁新、差多少秒），而不只是一个布尔值。方向本身就是证据：`wtmp` 比 `lastlog` 旧 → 有人删了 `wtmp`；`lastlog` 比 `wtmp` 旧 → `lastlog` 陈旧或被改。

```go
package utmpaudit

import (
	"fmt"
	"sort"
)

// CompareLastlog 用 wtmp 里解析出的最近登录时间去对账 lastlog。
// lastlog 由特权进程单独维护，攻击者常改得掉 wtmp 却顾不上同步改 lastlog。
func CompareLastlog(usersByUID map[int32]string, lastlog map[int32]LastlogEntry, sessions []Session) []string {
	latest := map[string]int32{}
	for _, s := range sessions {
		if s.User == "" {
			continue
		}
		if cur, ok := latest[s.User]; !ok || s.LoginAt > cur {
			latest[s.User] = s.LoginAt
		}
	}

	var out []string
	for uid, entry := range lastlog {
		user, ok := usersByUID[uid]
		if !ok {
			continue
		}
		want, ok := latest[user]
		if !ok {
			continue
		}
		if int64(want) != entry.Time {
			out = append(out, fmt.Sprintf(
				"uid=%d(%s) lastlog 最近登录=%d，wtmp 推导=%d，差异 %d 秒",
				uid, user, entry.Time, want, int64(want)-entry.Time))
		}
	}
	sort.Strings(out)
	return out
}
```

### 10. 线上出问题、客户说"这台机器没人登录过"，怎么排查？

这是很典型的客户问题场景，答题时把它当成"取证流程题"来答：

1. **先确认数据源是否可信**：Agent 有没有真的采到 `wtmp`？采集失败/游标卡死/文件被轮转没被感知，都会让 Agent 侧的账本是空的——**先排除自己的问题**；
2. **看文件级基线**：`wtmp` 的 size/mtime/inode 历史，有没有断崖式变小或者"大小不变但 mtime 变新"；
3. **看记录级配对**：`Reconcile` 给出的"有 `DEAD_PROCESS` 无 `USER_PROCESS`"和"重复 `USER_PROCESS`"，直接指向被删的行；
4. **跨源对账**：`auditd` 的 `USER_LOGIN`/`USER_START`、journald 的 sshd 日志、`auth.log` 的 `Accepted ...` 里有没有对应的登录。有 → `wtmp` 被改了；没有 → 可能是审计面整体被关；
5. **看攻击链上游**：谁执行了 `rm`/`truncate`/`dd`？用 auditd 的 `SYSCALL` 事件按 `exe`/`pathname` 回溯，拿到执行进程的 pid、ppid、auid，向上追到 sshd 会话；
6. **给客户可交付的结论**：明确区分"**证据**"（哪些记录对不上、差多少字节、哪个 inode、哪个时间点）和"**推断**"（可能被谁删除、置信度多少）。

Go 落地要点：这条链路对 Agent 架构的要求是——**采集层只负责把原始事实（文件状态 + 记录 + 事件）如实落盘并上报，判定层在服务端做**。客户端做重判定会让"当时到底发生了什么"无法回溯，规则更新也追不回历史。

## Go 落地思路

把"登录会话审计"拆成四层，每层都可独立测试、独立降级：

```text
采集层：Tailer 增量读 wtmp/btmp/utmp -> SessionEvent{记录, 偏移, inode, size, mtime}
  ↓
结构层：ParseUtmpRecord 解析定长记录 -> UtmpRecord（按目标机实测校正偏移）
  ↓
账本层：Reconcile 配对会话 + DetectTamper 文件级基线 -> Session / FileAnomaly
  ↓
对账层：wtmp × auditd × journald × auth.log × lastlog -> 差异证据
```

几个必须守住的工程约束：

- **结构层和判定层分离**。解析出的 `UtmpRecord` 是原始事实，"这条记录可不可信"是策略问题。混在一起写，规则就热更新不了，历史数据也没法回放。
- **偏移必须可配置**。不同架构/libc 的 `struct utmp` 布局不同，把偏移抽成配置项或运行时探测，不要硬编码在解析逻辑里。
- **文件缺失是常态，不是异常**。容器里没有 `/var/run/utmp`，新发行版没有可用的 `lastlog`——采集端要能优雅降级，判定端才不会被大量"文件不存在"淹没。
- **文件级和记录级信号分开建模**。前者回答"文件被动过吗"，后者回答"哪条记录对不上"。运营看到的应该是两个维度，不是一坨文本。

## 学习要点/知识点

- `struct utmp` 的字段布局（glibc x86_64 上定长 384 字节、小端）、`ut_type` 全部取值、`ut_session` 配对语义、`ut_addr_v6` 的 IPv4-mapped IPv6 形式。
- `utmp`（当前态，整体重写）/ `wtmp`（历史，追加）/ `btmp`（失败，追加）/ `lastlog`（按 uid 索引的定长数组）四者的**结构与写入语义差异**。
- glibc 2.34 废弃 `login()`/`logout()`/`lastlog` 更新路径、Linux-PAM 1.4 移除 `pam_lastlog` 带来的"数据源消失"问题。
- 篡改手法的粒度谱系：删文件 → 截断 → 轮转 → 选择性删行 → 原地覆盖 → 伪造补齐，以及各自能被哪一层信号覆盖。
- 跨源对账方法论：`wtmp` × `auditd`(`USER_LOGIN`/`USER_START`、**auid**) × `journald` × `auth.log` × `utmp` × `lastlog`；join 出"缺失"而不是布尔值。
- Go 侧：定长二进制协议的手写偏移解析、`os.SameFile` + size 比较识别轮转/截断、`ReadAt` 增量读避免全量入内存、游标持久化避免重启风暴。
- 常见误区：把 `utmp` 当追加文件做"原地改写"检测（必误报）、把 `lastlog` 陈旧当攻击、只看文件大小不下沉到记录级、把审计文件缺失当成"没发生过"。

## 小练习/复盘题

1. 客户机器上 `wtmp` 大小是 384×100 = 38400 字节，Agent 上一轮基线也是 38400，但 mtime 变了。分别给出三种可能解释，并说明各自的验证方法。
2. 写一个 `Reconcile` 的表驱动测试，至少覆盖：正常开始+结束、只有开始（在线中）、只有结束（开头被裁）、同 session 重复开始、session id 为 0 的边界。断言除了会话列表，还要断言异常列表的**条数和顺序**。
3. `lastlog` 的步长候选是 292 和 296。设计一个运行时探测函数：给定文件字节流和文件大小，输出最可能的步长，并说明"文件全零"和"文件不存在"这两种边界应该返回什么。
4. `auditd` 里有一条 `USER_LOGIN`（auid=1001, uid=1001, exe=/usr/sbin/sshd, tty=pts/3），但 `wtmp` 里找不到对应时间的 `USER_PROCESS`；同时 `btmp` 里有同一时刻的大量失败记录。给出至少三种可能的解释，以及你会怎么进一步区分它们。
5. 设计"只删特定行"的检测方案：攻击者把 `wtmp` 里 `ut_user=root` 且来自某个 IP 的记录删掉，再补一条看起来正常的记录，让 size 几乎不变。你的检测需要哪些外部数据源？如果 `auditd` 也被关掉了，还剩什么可用？
6. 你的 Agent 需要在 5000 台机器上跑，`wtmp` 平均 200MB，5 分钟采一次。请给出内存占用、磁盘 IO、启动风暴三个维度的设计约束，并说明为什么不能每次全量重扫。
