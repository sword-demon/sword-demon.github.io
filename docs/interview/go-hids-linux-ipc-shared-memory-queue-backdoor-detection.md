---
title: "Go 主机安全面试：Linux SysV IPC 与 POSIX IPC 共享内存/消息队列后门通道检测"
date: 2026-12-20 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- ipc
- shared-memory
- detection
---

# Go 主机安全面试：Linux SysV IPC 与 POSIX IPC 共享内存/消息队列后门通道检测

## 岗位场景

面试官给你一段客户现场描述：

> "我们在一台 Java 中间件服务器上发现一个可疑进程，`ls -l /proc/<pid>/fd` 里有个 fd 指向一个叫 `/SYSV0000abcd` 的东西。没有文件、没有网络连接、没有可疑命令行，`netstat` 也是干净的。客户说这不是他们部署的任何程序。"

然后追问：

> "这个 `/SYSV0000abcd` 是什么？为什么 `find /` 找不到它？为什么删掉那个可疑进程之后，另一台机器上的攻击还在继续？"

这是主机安全里非常容易被忽略的一类通道：**IPC（进程间通信）对象**。它不是文件（SysV 共享内存甚至连名字都没有），不是网络流量，也不一定出现在 `ps` 的命令行里。只做"文件 + 进程 + 网络"三元组采集的 Agent，会完整地漏掉它。

再往深一层，是面试官最爱追问的几个点：

> "`/proc/sysvipc/shm` 里那些列到底怎么对应？`cpid` 和 `lpid` 能不能直接当成进程证据？攻击者如果知道 `key`，他怎么复用别人创建的共享内存？POSIX 共享内存被 `unlink` 之后，为什么 `/dev/shm` 里看不到它了它却还能用？"

这篇把 Linux 的两套 IPC（System V 与 POSIX）拆开讲清楚，并给出 Go Agent 的采集、归因与降噪实现思路。

## 先对齐概念：两套 IPC 的对象模型

很多面试答不清楚，不是因为不会写代码，而是没分清"两套 API"和"两种内核对象"。

| 维度 | System V IPC | POSIX IPC |
| --- | --- | --- |
| 系统调用 | `shmget` / `shmat` / `shmctl`、`msgget` / `msgsnd` / `msgrcv`、`semget` / `semop` | `shm_open` / `mmap`、`mq_open` / `mq_send` |
| 内核对象标识 | `key`（整数）+ `shmid` / `msqid` / `semid` | 文件路径名（`shm`）/ 队列名（`mq`） |
| 有无文件视图 | 无。只有 `/proc/sysvipc/*` 和 `/proc/<pid>/fd` | `/dev/shm`（共享内存）、`/dev/mqueue`（消息队列） |
| 权限模型 | 只有低 9 位 `mode`（owner/group/other） | 完整文件权限 + ACL，可 `chmod`/`fchown` |
| 生命周期 | `shmctl(IPC_RMID)` 只是标记删除，最后一个 `shmdt` 之前仍然可用 | `shm_unlink()` 去掉名字，对象在最后一个 unmap 之前仍然存在 |
| 命名空间隔离 | IPC namespace | POSIX 共享内存跟挂载命名空间走（`/dev/shm`）；POSIX 消息队列跟 IPC namespace 走 |

一句话记忆：**SysV 的对象是"编号 + 权限位"，POSIX 的对象是"文件 + 文件权限"**。这决定了二者的采集方式完全不同，也决定了攻击者的滥用方式不同。

## 高频面试题

### 1. SysV IPC 和 POSIX IPC 有哪些系统调用？内核里的对象模型差在哪？

**简洁答案**：SysV 是"先拿句柄，再 attach"的模型（`shmget` 拿到 `shmid`，`shmat` 映射地址）；POSIX 是"按名字打开文件，再 mmap"的模型。内核里 SysV 对象挂在 `ipc_ids` 的 IDR 上，用整数 id 索引；POSIX 共享内存是 shmem（tmpfs）上的一个 inode/dentry，用路径名索引。

**关键知识点**：

- SysV 的 `key` 是用户态给的 32 位整数，`IPC_PRIVATE`（值为 0）表示"私有段，不进 IDR 查找"，别人也就无法按 key 找到它。
- POSIX 共享内存有内核持久性：`shm_overview(7)` 明确写了"一个共享内存对象会一直存在，直到系统关机，或者所有进程都 unmap 并且调用了 `shm_unlink(3)`"。这意味着 **`unlink` 不等于销毁**。
- SysV 段的权限在创建时被截断为 `shmflg & S_IRWXUGO`（低 9 位），创建后无法再 chmod。

**Go 落地思路**：采集层要同时覆盖三个目录/文件族，并把它们归一化成同一个事件结构，别为 SysV 和 POSIX 各写一套下游：

```go
type IpcObjectKind string

const (
	KindShmSysV  IpcObjectKind = "shm_sysv"
	KindShmPosix IpcObjectKind = "shm_posix"
	KindMsgSysV  IpcObjectKind = "msg_sysv"
	KindMsgPosix IpcObjectKind = "msg_posix"
	KindSemSysV  IpcObjectKind = "sem_sysv"
)
```

### 2. `/proc/sysvipc/shm` 的列怎么解析？为什么不能硬编码列下标？

**简洁答案**：内核先打印一行 header，再打印数据行。解析时要用 header 里的**列名**去定位，而不是写死第 3 列、第 4 列。

**关键知识点**（以下格式取自 Linux v6.12 `ipc/shm.c` 的 `sysvipc_shm_proc_show`）：

```
       key      shmid perms                  size  cpid  lpid nattch   uid   gid  cuid  cgid      atime      dtime      ctime                   rss                  swap
         0        123  600                1048576   811   822      2     0     0     0     0 1750000000          0 1750000000              1048576                     0
```

- 列的**顺序**稳定，但**宽度**随架构变化：`size` / `rss` / `swap` 在 64 位上是 `%21lu`，32 位上是 `%10lu`（`BITS_PER_LONG <= 32` 分支）。所以固定列宽的解析一定会踩坑。
- `perms` 是 `%4o`，**八进制**；`key` 是 `%10d`，**十进制有符号**。
- `uid` / `gid` 走的是 `from_kuid_munged()`：当 uid 映射不成立时会显示 `65534`（`overflowuid`），不能当成真实用户。
- `atime` / `dtime` / `ctime` 是秒级时间戳，`dtime` 是最后一次 detach 的时间。

**Go 落地思路**：按 header 建索引，值用 `strings.Fields` 切即可（列之间只用空格填充，字段本身不含空格）。

```go
package ipc

import (
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// Table is a parsed /proc/sysvipc table. The kernel prints a header line
// first, so columns are resolved by name instead of by position.
type Table struct {
	Columns []string
	Rows    [][]string
}

// ParseTable parses a /proc/sysvipc/{shm,msg,sem} file.
func ParseTable(r io.Reader) (*Table, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	table := &Table{}
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if table.Columns == nil {
			table.Columns = fields
			continue
		}
		if len(fields) != len(table.Columns) {
			return nil, fmt.Errorf("ipc: row has %d fields, header has %d", len(fields), len(table.Columns))
		}
		table.Rows = append(table.Rows, fields)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if table.Columns == nil {
		return nil, fmt.Errorf("ipc: empty table")
	}
	return table, nil
}

// Has reports whether the table exposes the given column.
func (t *Table) Has(column string) bool {
	for _, name := range t.Columns {
		if name == column {
			return true
		}
	}
	return false
}

// Field returns one cell of a row by column name.
func (t *Table) Field(row []string, column string) (string, bool) {
	for i, name := range t.Columns {
		if name == column && i < len(row) {
			return row[i], true
		}
	}
	return "", false
}

// Int64 parses one cell as a decimal integer.
func (t *Table) Int64(row []string, column string) (int64, bool) {
	raw, ok := t.Field(row, column)
	if !ok {
		return 0, false
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return 0, false
	}
	return value, true
}

// Octal parses one cell as an octal permission mask.
func (t *Table) Octal(row []string, column string) (uint32, bool) {
	raw, ok := t.Field(row, column)
	if !ok {
		return 0, false
	}
	value, err := strconv.ParseUint(raw, 8, 32)
	if err != nil {
		return 0, false
	}
	return uint32(value), true
}
```

把表解析成强类型结构体时，缺列要降级成"未知"而不是填 0 硬判：

```go
package ipc

import (
	"io"
)

// ShmSegment is one System V shared memory segment.
type ShmSegment struct {
	Key           int64
	ShmID         int64
	Perms         uint32
	Size          uint64
	CreatorPID    int64
	LastAttachPID int64
	NAttach       uint64
	UID           uint64
	GID           uint64
	CUID          uint64
	CGID          uint64
	Atime         uint64
	Dtime         uint64
	Ctime         uint64
	RSS           uint64
	Swap          uint64
}

// ParseShm parses /proc/sysvipc/shm.
func ParseShm(r io.Reader) ([]ShmSegment, error) {
	table, err := ParseTable(r)
	if err != nil {
		return nil, err
	}
	segments := make([]ShmSegment, 0, len(table.Rows))
	for _, row := range table.Rows {
		segment := ShmSegment{}
		segment.Key, _ = table.Int64(row, "key")
		segment.ShmID, _ = table.Int64(row, "shmid")
		segment.Perms, _ = table.Octal(row, "perms")
		segment.CreatorPID, _ = table.Int64(row, "cpid")
		segment.LastAttachPID, _ = table.Int64(row, "lpid")
		if value, ok := table.Int64(row, "size"); ok && value > 0 {
			segment.Size = uint64(value)
		}
		if value, ok := table.Int64(row, "nattch"); ok && value > 0 {
			segment.NAttach = uint64(value)
		}
		if value, ok := table.Int64(row, "uid"); ok && value > 0 {
			segment.UID = uint64(value)
		}
		if value, ok := table.Int64(row, "gid"); ok && value > 0 {
			segment.GID = uint64(value)
		}
		if value, ok := table.Int64(row, "cuid"); ok && value > 0 {
			segment.CUID = uint64(value)
		}
		if value, ok := table.Int64(row, "cgid"); ok && value > 0 {
			segment.CGID = uint64(value)
		}
		if value, ok := table.Int64(row, "atime"); ok && value > 0 {
			segment.Atime = uint64(value)
		}
		if value, ok := table.Int64(row, "dtime"); ok && value > 0 {
			segment.Dtime = uint64(value)
		}
		if value, ok := table.Int64(row, "ctime"); ok && value > 0 {
			segment.Ctime = uint64(value)
		}
		if value, ok := table.Int64(row, "rss"); ok && value > 0 {
			segment.RSS = uint64(value)
		}
		if value, ok := table.Int64(row, "swap"); ok && value > 0 {
			segment.Swap = uint64(value)
		}
		segments = append(segments, segment)
	}
	return segments, nil
}

// IsWorldWritable reports whether any non-owner user can write the segment.
func (s ShmSegment) IsWorldWritable() bool {
	return s.Perms&0o002 != 0
}

// IsGroupWritable reports whether members of the owning group can write.
func (s ShmSegment) IsGroupWritable() bool {
	return s.Perms&0o020 != 0
}
```

> 注意 `size` 与 `nattch` 的处理：只有解析成功且大于 0 才赋值，否则保持 0（表示"未知"）。0 大小的共享内存段是合法的，但 `/proc/sysvipc/shm` 里 size 为 0 通常意味着这一列没取到值，两者不要混为一谈。

### 3. `cpid` / `lpid` 是什么？能不能直接当进程证据？

**简洁答案**：`cpid` 是创建者（内核字段 `shm_cprid`），`lpid` 是**最近一次 attach** 的进程（`shm_lprid`）。消息队列对应的是 `lspid`（最后一次 `msgsnd` 的进程）和 `lrpid`（最后一次 `msgrcv` 的进程）。它们是很好的线索，但不能直接当定罪证据。

**关键知识点**：

- 内核对 pid 持有引用（`struct pid *`），所以进程退出后 `cpid` / `lpid` 仍然显示那个数字，**pid 会被系统复用**。
- `lpid` 只记录"最后一个"，不是全部使用者。一个段被 10 个进程 attach 过，表里只留下最后一个。
- 这些 pid 是通过 `pid_nr_ns()` 换算的，属于**读取 `/proc/sysvipc` 的那个进程的 PID namespace**。如果 Agent 在宿主 namespace 而目标进程在容器 namespace 里，pid 可能显示为 0 或者对不上。

**Go 落地思路**：把 pid 换成 `(pid, start_time)` 复合键再关联。读 `/proc/<pid>/stat` 第 22 个字段（`starttime`）拿到进程启动时刻，之后所有 pid 归因都带 starttime，进程退出或者被复用时判为"证据失效"，而不是错配到新进程。

### 4. SysV 共享内存没有文件名，攻击者怎么复用别人创建的段？`ftok` 是什么？

**简洁答案**：`shmget(key, 0, 0)` 不带 `IPC_CREAT` 时，如果 `key` 对应的段已经存在，就直接返回它的 `shmid`。所以攻击者只要知道 `key`，就能挂上别人的段。`ftok(path, proj_id)` 是最常见的 `key` 生成方式：它用文件身份（`st_dev` / `st_ino`）加上 `proj_id` 的低 8 位算出 `key`。路径和 `proj_id` 一旦可预测，`key` 就可以被预测出来。

**关键知识点**：

- `IPC_CREAT | IPC_EXCL` 只能保证"自己不重复创建"，防不住**别人先创建、受害者后 attach**的抢 key 攻击。
- `IPC_PRIVATE`（0）创建的段不会进入按 key 查找的路径，别的进程无法通过 key 拿到它。
- 段被 `shmctl(IPC_RMID)` 标记删除后，只要还有进程 attach 着（`nattch > 0`），内存仍然存活——**"已删除"的段依然可以被读写**，这是取证时必须记住的坑。

**Go 落地思路**：把 `key` 当成跨进程、跨采集周期的主键。`key == 0` 且 `nattch > 1` 的段要重点看：要么是 `IPC_PRIVATE` 通过 fd 传递（父子进程继承），要么是有人用 `ftok` 猜中了 key。

### 5. `perms` 权限位怎么读？哪些组合危险？

**简洁答案**：`perms` 是 `shmflg & S_IRWXUGO` 截断后的低 9 位，内核用 `%4o` 打印。`0600` 是正常值；`0666` / `0777` 意味着**任意本地用户可读写**，任何进程都能往里塞内容或者把里面的东西读走。

**关键知识点**（内核 `ipc/util.c` 的 `ipcperms()`）：

- 权限检查按"创建者/属主 → 属组 → 其他"依次右移匹配：`granted_mode >>= 6`（属主）、`>>= 3`（属组）、其他用原值。
- 检查不通过时，如果调用者拥有 `CAP_IPC_OWNER`，仍然放行。也就是说**有 `CAP_IPC_OWNER` 的进程可以无视 `perms` 挂上任何段**——容器逃逸和提权场景里这是个值得盯的能力位。
- `ipcperms()` 里还会调用 `audit_ipc_obj()`，所以命中审计规则时，除普通的 `AUDIT_SYSCALL` 记录外，还会多出一条带 `mode` / `ouid` / `ogid` 的 `AUDIT_IPC_SET_PERM` 记录，权限维度的分析价值更高。

**Go 落地思路**：权限位是最便宜、最稳定的强信号。世界可写直接判高危，组可写判可疑，权限位解析失败时判未知而不是判正常。

### 6. POSIX 共享内存 `unlink` 之后为什么还能用？`/dev/shm` 里看不到就安全了吗？

**简洁答案**：POSIX 共享内存有内核持久性。`shm_unlink()` 只是把 `/dev/shm` 里的目录项删掉；只要还有进程持有 fd 或者映射着这块内存，对象就活得好好的，可以继续读写。**`/dev/shm` 里看不到不等于对象不存在。**

**关键知识点**：

- `shm_overview(7)`：对象会一直存在到"所有进程都 unmap 并且调用了 `shm_unlink()`"。
- 内核对已 unlink 的对象会在 `readlink` 结果后面加 `" (deleted)"` 后缀，所以 `/proc/<pid>/fd` 里能看到 `/dev/shm/xxx (deleted)`。这就是"已删除但仍被使用"的直接证据。
- 这和 OverlayFS 的 whiteout 语义**不同**：whiteout 是"名字被遮蔽、lower 数据仍在磁盘"；这里是"名字没了、对象本身还在内存里"。

**Go 落地思路**：把 `/dev/shm` 的目录项集合和所有进程的 fd 目标集合做差集。差集里的对象就是"已经 unlink、但仍被进程持有"——这类对象在基于文件的检测里是彻底看不见的。

### 7. POSIX 消息队列怎么枚举？

**简洁答案**：POSIX 消息队列是 `mqueue` 文件系统（内核里 `mqueue_fs_type.name = "mqueue"`），一般挂载在 `/dev/mqueue`，每个队列是一个 dentry 名字。系统级限制在 `/proc/sys/fs/mqueue/`（`queues_max`、`msg_max`、`msgsize_max` 等）。

**关键知识点**：

- `mq_overview(7)` 里列出的 `/proc` 接口是 `/proc/sys/fs/mqueue/*` 这些 sysctl；队列本身要看 `/dev/mqueue`。
- POSIX 消息队列**和 SysV IPC 一样受 IPC namespace 隔离**（`ipc_namespaces(7)`：IPC namespace 隔离 System V IPC 对象以及 Linux 2.6.30 起的 POSIX 消息队列，每个 namespace 有自己的 ID 集合和自己的 POSIX 消息队列文件系统）。
- POSIX 共享内存不在 `ipc_namespaces(7)` 的隔离清单里，它挂在 `/dev/shm` 上，归属挂载命名空间。

**Go 落地思路**：队列名本身就是最有价值的特征（正常业务的名字通常是固定前缀，攻击者的名字随机或者伪装成业务名）：

```go
package ipc

import (
	"os"
	"strings"
)

// PosixObject is one POSIX shared memory object listed under /dev/shm.
type PosixObject struct {
	Name string
	Mode uint32
	Size int64
}

// ListPosixShm enumerates POSIX shared memory objects in a /dev/shm mount.
func ListPosixShm(dir string) ([]PosixObject, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	objects := make([]PosixObject, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		objects = append(objects, PosixObject{
			Name: entry.Name(),
			Mode: uint32(info.Mode().Perm()),
			Size: info.Size(),
		})
	}
	return objects, nil
}

// ListPosixQueues enumerates POSIX message queue names under /dev/mqueue.
func ListPosixQueues(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	queues := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		queues = append(queues, entry.Name())
	}
	return queues, nil
}

// IsDeletedTarget reports whether a readlink target was unlinked.
func IsDeletedTarget(target string) bool {
	return strings.HasSuffix(target, " (deleted)")
}
```

### 8. 怎么把共享内存对象关联到具体进程？

**简洁答案**：看 `/proc/<pid>/fd`。SysV 段的 fd 目标形如 `/SYSV0000abcd`，POSIX 共享内存的 fd 目标形如 `/dev/shm/<name>`。

**关键知识点**（易错点）：`/SYSV` 后面那 8 位十六进制是 **`key`，不是 `shmid`**。内核在 `ipc/shm.c` 里用 `sprintf(name, "SYSV%08x", key)` 生成内部 shmem 文件名，再通过 `shmem_kernel_file_setup()` 建立这个内部文件。所以：

- 同一个 key 在不同 namespace 下可以对应不同的段；
- 段被删除重建后 key 可能被复用，`key` 不是全局唯一 ID，`(namespace, key)` 才是；
- key 用 `%08x` 打印，若 key 是负数会呈现为补码的十六进制，解析时按 `uint32` 转回有符号 `int32` 再比较。

**Go 落地思路**：

```go
package ipc

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ShmFD is a shared memory related file descriptor held by a process.
type ShmFD struct {
	PID    int
	FD     int
	Target string
	Key    int64
	IsSysV bool
}

// ListShmFDs lists the shared memory file descriptors of one process.
func ListShmFDs(procRoot string, pid int) ([]ShmFD, error) {
	dir := filepath.Join(procRoot, strconv.Itoa(pid), "fd")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	fds := make([]ShmFD, 0, len(entries))
	for _, entry := range entries {
		fd, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		target, err := os.Readlink(filepath.Join(dir, entry.Name()))
		if err != nil {
			continue
		}
		if key, ok := SysVKeyFromTarget(target); ok {
			fds = append(fds, ShmFD{PID: pid, FD: fd, Target: target, Key: key, IsSysV: true})
			continue
		}
		if strings.HasPrefix(target, "/dev/shm/") {
			fds = append(fds, ShmFD{PID: pid, FD: fd, Target: target})
		}
	}
	return fds, nil
}

// SysVKeyFromTarget parses /SYSV<key-hex> file descriptor targets.
//
// The kernel names the internal shmem file of a System V segment
// "SYSV%08x" with the IPC key, so the target encodes the key.
func SysVKeyFromTarget(target string) (int64, bool) {
	const prefix = "/SYSV"
	if !strings.HasPrefix(target, prefix) {
		return 0, false
	}
	encoded := strings.TrimPrefix(target, prefix)
	if len(encoded) == 0 || len(encoded) > 8 {
		return 0, false
	}
	raw, err := strconv.ParseUint(encoded, 16, 32)
	if err != nil {
		return 0, false
	}
	return int64(int32(uint32(raw))), true
}
```

拿到 fd 目标后还要落到进程画像：`/proc/<pid>/exe`（可执行文件路径 + hash）、`/proc/<pid>/cmdline`、`/proc/<pid>/status`（Uid/Gid）、`/proc/<pid>/maps`（是否真的映射了这块段）。只有 `maps` 命中才能说"这个进程确实在用这块内存"。

### 9. 只轮询 `/proc/sysvipc` 够吗？行为侧怎么采？

**简洁答案**：不够。轮询是**快照**，只能回答"现在有什么、谁最后碰过"，回答不了"谁在什么时候调了 `shmget` / `msgsnd`"。行为侧用 eBPF kprobe/tracepoint 挂内核实现，或者用 auditd 的 syscall 过滤规则。

**关键知识点**：

- 这些系统调用在内核里是 `SYSCALL_DEFINE`（`ipc/shm.c`：`shmget` / `shmat` / `shmdt` / `shmctl`；`ipc/msg.c`：`msgget` / `msgsnd` / `msgrcv` / `msgctl`；`ipc/sem.c`：`semget` / `semop` / `semctl`）。eBPF 可以挂到对应的系统调用入口函数上（x86_64 上 `SYSCALL_DEFINE3(shmget, ...)` 会展开出 `__x64_sys_shmget`，**具体符号名要按目标架构确认**）。
- auditd 侧可以用 syscall 过滤（`-a always,exit -F arch=b64 -S shmget -S shmat ...`）拿到 `AUDIT_SYSCALL` 记录；再叠加权限检查时内核额外产生的 `AUDIT_IPC_SET_PERM` 记录，能直接看到 `mode` / `ouid` / `ogid`。
- 快照与事件要分工：快照负责"对象存在性和当前状态"，事件负责"行为序列和归因"。只有事件能发现"创建 → 写入 → 传给另一个进程"的完整链路。

**Go 落地思路**：Agent 分两条线——低频（30~60 秒）全量快照 + 事件触发的按需富化。避免高频全量扫描 `/proc/*/fd`（进程多时开销明显）；正常情况下用 `cpid` / `lpid` 反查进程，只有异常对象才全量扫 fd。

### 10. IPC namespace 和容器对可见性有什么影响？

**简洁答案**：IPC namespace 隔离 SysV IPC 对象和 POSIX 消息队列，每个 namespace 有独立的 ID 集合和独立的 mqueue 文件系统；namespace 销毁时，里面的 IPC 对象全部自动销毁。POSIX 共享内存不在这个清单里，它跟着挂载命名空间走。

**关键知识点**：

- `/proc/sysvipc` 是按**读取者的 IPC namespace** 呈现的（内核 `ipc/util.c` 的 `sysvipc_proc_open()` 取 `current->nsproxy->ipc_ns`）。宿主 Agent 默认看不到容器 IPC namespace 里的段。
- 想跨 namespace 对账，可以用 `/proc/<pid>/root/proc/sysvipc/shm` 读到目标进程视角的那一份。
- 容器场景还有一层：容器一旦退出，它 IPC namespace 里的对象随之全部销毁——这既是攻击者的"自动清痕"手段（把载荷放在容器 IPC namespace 里，容器删了载荷就没了），也是取证时"东西突然消失"的解释。

**Go 落地思路**：采集时同时记录 `/proc/<pid>/ns/ipc`（inode 号），把"同一个 key 在不同 namespace"区分开；namespace 变化要作为对象生命周期事件上报，而不是当成对象凭空消失。

### 11. 误报治理怎么做？客户说"我们业务里到处都是共享内存"。

**简洁答案**：共享内存是正常业务的重度用户（数据库、Java/.NET 运行时、中间件、桌面环境、浏览器），**不能见共享内存就报**。要分层，并且允许"基线缺失 = 未知"这种结论存在。

**关键知识点**：

- 强信号（高置信）：世界可写且 owner 不是受信业务账号；段内容含 ELF/PE 头且被非受信进程映射；`/dev/shm` 里出现随机名对象且创建者是 web 服务进程。
- 偏离基线（可疑）：新增 `key` 且没有对应业务进程；`cpid` 指向 web/容器内进程但 `lpid` 指向交互式 shell；`/dev/mqueue` 出现随机队列名。
- 正常：owner、创建者、映射者都在基线名单内。
- 未知：**基线缺失就不要下结论**。新装机器、刚扩容的集群、刚升级的中间件都会出现大量"没基线"的对象，硬判必然误报。

**Go 落地思路**：四态结论，别用布尔：

```go
package ipc

// Verdict is the outcome of a shared memory rule evaluation.
type Verdict string

const (
	// VerdictMalicious means the object is exposed to arbitrary local users.
	VerdictMalicious Verdict = "malicious"
	// VerdictSuspicious means the object deviates from the host baseline.
	VerdictSuspicious Verdict = "suspicious"
	// VerdictNormal means the object matches the host baseline.
	VerdictNormal Verdict = "normal"
	// VerdictUnknown means the baseline is missing, so no verdict is possible.
	VerdictUnknown Verdict = "unknown"
)

// AssessInput carries the facts needed to judge a shared memory segment.
type AssessInput struct {
	Segment        ShmSegment
	CreatorTrusted bool
	AttachTrusted  bool
	BaselineKnown  bool
}

// Assess judges one System V shared memory segment.
func Assess(in AssessInput) Verdict {
	if !in.BaselineKnown {
		return VerdictUnknown
	}
	if in.CreatorTrusted && in.AttachTrusted {
		return VerdictNormal
	}
	if in.Segment.IsWorldWritable() {
		return VerdictMalicious
	}
	if in.Segment.IsGroupWritable() {
		return VerdictSuspicious
	}
	if !in.CreatorTrusted || !in.AttachTrusted {
		return VerdictSuspicious
	}
	return VerdictNormal
}

// AssessPosixObject judges one POSIX shared memory object.
func AssessPosixObject(object PosixObject, trusted bool) Verdict {
	if object.Mode&0o002 != 0 {
		return VerdictMalicious
	}
	if !trusted {
		return VerdictSuspicious
	}
	return VerdictNormal
}
```

**客户排障话术**：先问"这段内存属于哪个中间件"（多数情况下能自证清白），再看 `cpid` / `lpid` 对应的 exe 路径，最后确认 `/proc/<pid>/maps` 里是不是真的有映射。**不要一上来就把共享内存内容 dump 出来上报**——里面可能有数据库连接串、口令、业务数据。

## Go 落地思路：采集、归因、留证的分工

1. **三层采集**
   - 对象层：`/proc/sysvipc/{shm,msg,sem}`、`/dev/shm`、`/dev/mqueue`——回答"存在什么"。
   - 行为层：eBPF kprobe/tracepoint 或 auditd 规则——回答"谁在什么时候做了什么"。
   - 画像层：`/proc/<pid>/{exe,cmdline,status,maps,fd}`——回答"是谁在用"。
2. **归因用复合键**：`(pid, starttime)` 解决 pid 复用；`(ipc_ns_inode, key)` 解决同名不同 namespace；需要对象级唯一性时用 `(ipc_ns_inode, key, shmid)`。
3. **竞态当成常态**：采集中进程退出、`/proc/<pid>/fd` 读不到、段刚好被删——这些是正常竞态，记为"证据缺失"，不要当成采集失败一直重试。
4. **元数据上报，内容留证**：上报只带 `key / shmid / perms / size / nattch / cpid / lpid / ns / 路径名 / mode`。确实需要取证内容时，在本地加密落盘、按策略脱敏，并记录取证动作本身（who/when/why），避免变成新的数据泄露面。
5. **性能红线**：`/proc/sysvipc` 是 seq_file，读取成本低；`/dev/shm`、`/dev/mqueue` 是目录遍历，成本也低；**`/proc/*/fd` 全量扫描才是贵的**，只在异常对象或事件触发时做。

## 学习要点

| 知识点 | 必记结论 |
| --- | --- |
| `/proc/sysvipc` 解析 | 按 header 列名映射；`perms` 是八进制；`uid` 可能是 65534 |
| 字段语义 | `cpid`=创建者，`lpid`=最后 attach；msg 的 `lspid`/`lrpid`=最后发送/接收者 |
| `/SYSV%08x` | 里面是 **key**，不是 shmid；`key` 不是全局唯一 |
| 生命周期 | SysV `IPC_RMID` 与 POSIX `shm_unlink` 都**不是立即销毁** |
| 权限 | 低 9 位；owner/group/other 三级；`CAP_IPC_OWNER` 可绕过 |
| 命名空间 | SysV + POSIX mq 受 IPC ns 隔离；POSIX shm 跟挂载 ns 走 |
| 可见性盲区 | unlink 后 `/dev/shm` 不可见但 fd 仍在（带 `(deleted)` 后缀） |
| 审计 | `ipcperms()` 会触发 `AUDIT_IPC_SET_PERM`，比普通 syscall 记录更有用 |

## 小练习 / 复盘题

1. 给你一段 `/proc/sysvipc/shm` 的原始输出（header + 3 行），写一个函数把它解析成结构体，并说明为什么不能按固定列偏移取值。
2. `/proc/<pid>/fd` 里出现 `/SYSV0000abcd`，这个 `abcd` 是什么？如果两个 namespace 里都有 `key=0xabcd`，会不会混淆？
3. 客户说"我们把可疑进程 kill 掉了，段就没了"——从内核语义上讲这句话可能错在哪？`nattch` 归零之前到底发生了什么？
4. 设计一个采集流程，让它能发现"已经被 `shm_unlink`、但仍被某进程持有"的 POSIX 共享内存对象。
5. 为什么 `cpid` 指向的进程早就退出了，`/proc/sysvipc/shm` 里还能看到它的 pid？你会在归因代码里怎么防护？
6. 容器场景下，宿主 Agent 看不到容器 IPC namespace 里的段，你会怎么补齐可见性？`/proc/<pid>/root/proc/sysvipc/shm` 能解决哪些问题、不能解决哪些问题？
7. 一个段 `perms=0666`、`cuid` 是 root、`lpid` 指向一个 nobody 用户的进程。请写出你的四态结论和理由，并说明还需要补哪些证据才能升级为高危。
8. 如果客户环境里 `/dev/mqueue` 没有挂载，你的 POSIX 消息队列采集该怎么降级？降级后结论应该是"没有队列"还是"未知"？

## 参考资料

- Linux v6.12 内核源码：`ipc/util.c`（`ipcperms`、`sysvipc_proc_open`）、`ipc/shm.c`（`SYSV%08x` 命名、`shm_cprid`/`shm_lprid`、seq 输出格式）、`ipc/msg.c`（`q_lspid`/`q_lrpid`）、`ipc/sem.c`、`ipc/mqueue.c`（`mqueue` 文件系统）
- man-pages：`ipcs(1)`（`/proc/sysvipc` 是 ipcs 的数据来源）、`ipc_namespaces(7)`、`shm_overview(7)`、`mq_overview(7)`、`shmget(2)`、`shm_open(3)`、`ftok(3)`
