---
title: "Go 主机安全面试：Linux 新挂载 API（open_tree / move_mount / mount_setattr）与挂载传播逃逸检测"
date: 2026-12-17 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- mount
- kernel
- container-escape
---

# Go 主机安全面试：Linux 新挂载 API（open_tree / move_mount / mount_setattr）与挂载传播逃逸检测

## 岗位场景

主机安全产品里，“容器逃逸”和“主机文件被篡改”是最容易被客户追问的两类问题。而绝大多数实现这两类检测的 Agent，都有一个共同的心智模型：

> 监控 `mount(2)` / `umount2(2)` 系统调用，再定期读一下 `/proc/<pid>/mountinfo`，就能知道谁动了挂载点。

这个模型在 2019 年之前基本是对的。Linux 5.2 引入“**新挂载 API**”，5.12 又补上了 `mount_setattr`，把“创建挂载”“挂载到哪里”“挂载属性是什么”这三件事拆成了**多个独立系统调用**，并且允许**不经过 `mount(2)` 就地修改一个已有挂载的属性**。于是：

- `mount(2)` 上的 audit 规则和 eBPF 探针**看不到**任何东西；
- 攻击者可以用 `mount_setattr` 把 `/tmp` 上的 `noexec` 悄悄摘掉，再把 payload 放进去执行——全程没有一次 `mount(2)`；
- 攻击者可以把一个挂载点改成 **shared（共享传播组）**，让容器内的挂载操作**反向传播回宿主机**，这是与“容器挂载了 docker.sock”完全不同的一条逃逸路径；
- 更麻烦的是，容器运行时（runc/containerd 这一类）**自己就在用这套 API**，如果规则只按系统调用做白名单，误报会淹没真正的攻击。

所以这类题在面试里真正考察的是三件事：

1. 你知不知道 `mount(2)` 之外还有一整套挂载系统调用，以及它们各自的能力门槛；
2. 你能不能说清楚“**共享传播（MS_SHARED）**”这条内核机制，以及它为什么等价于一条容器逃逸通道；
3. 你能不能在 Go Agent 里把“事件采集（系统调用层）+ 状态对账（mountinfo 层）+ 归因（进程/命名空间层）”三条链路拼成可落地的检测，而不是只报一个 `mount` 事件。

## 高频面试题

### 1. 为什么“只监控 mount(2)”的方案一定会漏报？新挂载 API 有哪些？

**简洁答案**：因为挂载这件事已经不再只有 `mount(2)` 一个入口了。Linux 5.2 起新增了一组“文件系统/挂载上下文”系统调用，5.12 又补上了属性修改用的 `mount_setattr`，它们全部绕开 `mount(2)` 的代码路径。

| 系统调用 | 编号 | 引入版本 | 作用 |
| --- | --- | --- | --- |
| `fsopen` | 430 | 5.2 | 创建 filesystem context，返回一个 ctx fd |
| `fsconfig` | 431 | 5.2 | 给 ctx 设置参数（`source`、`context`、`sboptions` 等） |
| `fsmount` | 432 | 5.2 | 从 ctx 创建挂载，返回一个 **detached mount fd** |
| `fspick` | 433 | 5.2 | 从已有路径“摘”出一个 detached mount fd |
| `open_tree` | 428 | 5.2 | 打开或克隆挂载树，返回 O_PATH / detached mount fd |
| `move_mount` | 429 | 5.2 | 把 detached mount 挂到目标位置，或把整棵挂载树整体移动 |
| `mount_setattr` | 442 | 5.12 | **就地**修改挂载属性、传播类型、idmap 映射 |

（`mount(2)` 是 40，`umount2(2)` 是 39，编号来自 `include/uapi/asm-generic/unistd.h`。）

**关键知识点**：

- 新挂载 API 的设计动机是**把挂载拆成可组合的步骤**：先在用户态把文件系统参数准备好，再一次性“提交”挂载，避免 `mount(2)` 那种路径二次解析带来的 TOCTOU，也避免了在特权进程里拼接挂载参数。
- `fsopen`/`fsconfig`/`fsmount` 三段式让**挂载参数可以被审核、被缓存、被复用**——安全产品可以只对 `fsmount` 这一步做重审计。
- `move_mount` 的语义是“**把一棵已准备好的挂载树放到某个位置**”，它不新建文件系统，只做挂载/移动，因此**审计日志里看到的是一个“挂载出现”，而不是一次“文件系统创建”**。
- `mount_setattr` 更特殊：它**不创建任何东西**，只是改一个已存在挂载的属性。所以传统的“创建/删除挂载点”模型完全看不见它。

**Go 落地要点**：规则引擎里要有一类独立的 `mount_api` 事件类型，字段至少包含 `syscall`（`open_tree`/`move_mount`/`mount_setattr`/`fspick`）、`flags`（原始标志位）、`pid`、`uid`、`cgroup`、`mount_namespace_id`。不要把这几个调用硬塞进 `mount` 事件的字段里，否则后面没法按调用类型做降噪。

### 2. `open_tree(OPEN_TREE_CLONE)` + `move_mount` 到底做了什么？和 `mount(2)` 差在哪？

**简洁答案**：`open_tree` 可以把一棵挂载树克隆成一棵**脱离原命名空间的 detached 挂载树**并返回 fd；`move_mount` 再把这棵 detached 树原子地“挂到”或“移动到”目标位置。两者合起来就等价于一次挂载，但**不经过 `mount(2)`**。

**关键知识点**：

- `open_tree` 有三种用法（`include/uapi/linux/mount.h`）：
  - 不带 `OPEN_TREE_CLONE`：只是以 `O_PATH` 打开挂载点，返回一个 O_PATH fd，**不改变任何状态**；
  - `OPEN_TREE_CLONE`：克隆出一棵 detached 挂载树，返回带 `FMODE_NEED_UNMOUNT` 的 fd；
  - `OPEN_TREE_NAMESPACE`（较新内核新增）：把克隆结果放进**新的 mount namespace**。
- 权限门槛不同，源码 `fs/namespace.c` 里写得很清楚：
  - `OPEN_TREE_CLONE` 需要 `may_mount()`，即 **当前 mount namespace 所属 user namespace 中的 `CAP_SYS_ADMIN`**；
  - `OPEN_TREE_NAMESPACE` 需要 `ns_capable(current_user_ns(), CAP_SYS_ADMIN)`，即**当前 user namespace** 中的 `CAP_SYS_ADMIN`。
- `move_mount` 的能力检查同样是 `may_mount()`；它的 flags 里 `MOVE_MOUNT_SET_GROUP` 与 `MOVE_MOUNT_BENEATH` **互斥**（同时给出返回 `-EINVAL`），`MOVE_MOUNT_F_EMPTY_PATH` / `MOVE_MOUNT_T_EMPTY_PATH` 允许用空路径配合 fd。
- 与 `mount(2)` 的差别：
  - **不用重复解析路径**：fd 已经在手上，避免了“先检查路径、再挂载”之间的竞争；
  - **可以整体移动子树**：把一棵已经搭好的目录树搬到别处，而不是逐个 bind；
  - **可以跨挂载点原子提交**：中间不会出现“挂载了一半”的状态。
- 安全视角：`open_tree` 克隆出来的树可以来自**任意可读路径**，攻击者完全可以克隆一个自己构造的目录树再挂到敏感位置；这类操作在 `mount(2)` 审计视角里是完全隐形的。

**Go 落地要点**：采集端对 `open_tree` 要区分“无 flag 的只读打开”和 `OPEN_TREE_CLONE`——前者只是路径访问（噪音很大），后者才是挂载行为（需要告警面）。`flags` 原始值必须原样上报，别在采集端就丢掉。

### 3. `mount_setattr` 能改哪些属性？为什么它比 `mount -o remount` 更难发现？

**简洁答案**：`mount_setattr` 直接改内核里的 `mnt_flags`，可选属性包括 `RDONLY`、`NOSUID`、`NODEV`、`NOEXEC`、atime 系列、`IDMAP`、`NOSYMFOLLOW`，还可以改**传播类型**。它没有 remount 的中间态，也没有重新指定设备与文件系统类型，所以“监听 mount/umount + 扫 mountinfo 的 rw 位”这类老规则抓不到。

**关键知识点**：

- 属性位（`include/uapi/linux/mount.h`）：
  - `MOUNT_ATTR_RDONLY` 0x1、`MOUNT_ATTR_NOSUID` 0x2、`MOUNT_ATTR_NODEV` 0x4、`MOUNT_ATTR_NOEXEC` 0x8；
  - `MOUNT_ATTR__ATIME` 0x70 组：`RELATIME` 0x0 / `NOATIME` 0x10 / `STRICTATIME` 0x20（三者互斥）；
  - `MOUNT_ATTR_NODIRATIME` 0x80；
  - `MOUNT_ATTR_IDMAP` 0x100000（idmapped mount，需要 `@userns_fd`）；
  - `MOUNT_ATTR_NOSYMFOLLOW` 0x200000（挂载点上不跟随符号链接）。
- 传参方式：`attr_set` / `attr_clr` 两位掩码 + `propagation` 字段 + 可选的 `userns_fd`。`usize` 必须 `>= MOUNT_ATTR_SIZE_VER0`（32）且 `<= PAGE_SIZE`，否则 `-EINVAL` / `-E2BIG`。
- 调用标志只允许 `AT_EMPTY_PATH | AT_RECURSIVE | AT_SYMLINK_NOFOLLOW | AT_NO_AUTOMOUNT`；`AT_RECURSIVE` 表示**递归修改整棵子挂载树**。
- **锁定标志不能被摘掉**：内核 `can_change_locked_flags()` 规定，`MNT_LOCK_READONLY` / `MNT_LOCK_NODEV` / `MNT_LOCK_NOSUID` / `MNT_LOCK_NOEXEC` 一旦被设置就**不可清除**，尝试清除返回 `-EPERM`。容器运行时给挂载打这些锁，正是为了防止容器内用 `mount_setattr` 把 `noexec` 去掉——所以“锁被绕过”本身是强信号。
- 能力门槛与 `mount(2)` 一致：`may_mount()` → 当前 mount namespace 所属 user namespace 中的 `CAP_SYS_ADMIN`。

**Go 落地要点**：属性变更事件的结论不能只有“调用发生了”，必须有**前后属性对照**（基线 vs 当前）。Agent 侧维护挂载点的安全属性基线（`noexec/nosuid/nodev/ro`），一旦发现被清除，直接按 `critical` 起手，而不是等“真的有文件被执行”才报警。

### 4. 攻击者摘掉 `noexec` / `nosuid`，我们能从哪里看到？

**简洁答案**：三条链路，缺一不可——**系统调用层**（`mount_setattr` 事件）、**状态层**（mountinfo 的挂载选项）、**实例层**（`statx` 的挂载 ID）。

**关键知识点**：

- **系统调用层**：eBPF 挂 `sys_enter_mount_setattr`（或 raw tracepoint `sys_enter`）即可拿到 `dfd`、`path`、`flags` 以及用户态的 `mount_attr` 指针（需要 `bpf_probe_read_user` 读结构体）。auditd 侧对应规则：

```bash
auditctl -a always,exit -F arch=b64 -S open_tree,move_mount,mount_setattr,fspick -F key=mount_api
auditctl -a always,exit -F arch=b32 -S open_tree,move_mount,mount_setattr,fspick -F key=mount_api
```

  注意两点：① 老内核上这些系统调用名不存在，`auditctl` 会直接报错，规则要按目标环境内核版本确认；② 32 位兼容（b32）要单独加，否则 32 位进程的调用是盲区。

- **状态层**：`/proc/<pid>/mountinfo` 每行的第 4 个字段是**该挂载点的选项**（`rw,nosuid,nodev,noexec,relatime`）。属性被摘掉后，这一行会变。注意这是**每个 mount namespace 一份**的视图，Agent 读自己的 `/proc/self/mountinfo` 看不到容器里发生的变化。
- **实例层**：`statx` 暴露了 `STATX_MNT_ID`（0x1000）、`STATX_ATTR_MOUNT_ROOT`（0x2000）、`STATX_MNT_ID_UNIQUE`（0x4000），可以判断“某个路径当前落在哪个挂载实例上、这个实例的根是什么”。这能区分两件容易混淆的事：
  - 路径被**移动**到了另一个挂载实例（mount ID 变了）；
  - 路径还在同一个挂载实例上，但**属性被改了**（mount ID 不变，选项变了）。
- **时间窗问题**：mountinfo 是**轮询快照**，两次轮询之间的属性篡改可能被采样间隔吃掉。所以“快照对账”负责发现持久化后的状态差异，**系统调用事件负责补齐时间窗内的瞬时行为**，两者缺一不可。

**Go 落地要点**：把 `mount_setattr` 事件的四类结论固化成枚举：`property-dropped` / `property-added` / `idmap-changed` / `propagation-changed`，并把 `before`/`after` 属性一起带上，下游规则引擎不需要再回查 mountinfo。

### 5. 挂载传播（MS_SHARED）为什么能变成容器逃逸？

**简洁答案**：shared 挂载点会组成一个**对等组（peer group）**，组内任意一个挂载点上产生的新挂载，会被内核**复制到组内所有对等挂载点上**。如果宿主的某个目录和容器的某个目录在同一个对等组里，那么**容器内的挂载操作会反向传播回宿主机**。

**关键知识点**：

- 传播类型有四种：`MS_SHARED`（对等组，双向传播）、`MS_SLAVE`（只接收，不产生）、`MS_PRIVATE`（不传播）、`MS_UNBINDABLE`（不可 bind）。
- 内核实现（`fs/namespace.c`）：做 bind mount 的 `do_loopback()` 里有一段关键逻辑——

```c
if (IS_MNT_SHARED(dest_mnt)) {
        err = invent_group_ids(source_mnt, true);
        if (err)
                goto out;
        err = propagate_mnt(dest_mnt, dest_mp, source_mnt, &tree_list);
}
```

  即：目标挂载点是 shared 时，先给源树分配新的对等组 ID，再调用 `propagate_mnt()` 把挂载**复制到组内所有对等点**。
- `MS_SHARED` 的赋值路径有两条：`mount(2)` 带 `MS_SHARED`（`do_change_type()` → `invent_group_ids()`），以及 **`mount_setattr` 的 `propagation` 字段**（`mount_setattr_commit()` → `change_mnt_propagation()`）。后者意味着**攻击者不必调用 `mount(2)` 就能把一个挂载点拉进共享组**。
- 典型逃逸链路：
  1. 容器 runtime 以 `--make-rshared` 之类的方式把宿主目录挂进容器（共享组里同时存在宿主视图与容器视图）；
  2. 攻击者在容器内获得 `CAP_SYS_ADMIN`（userns 内的 root 也算，见第 7 题）；
  3. 攻击者用 `mount_setattr` 把容器内某个挂载改成 `MS_SHARED`，或直接用 `move_mount` 把自造目录树挂上去；
  4. 传播机制把这棵挂载**复制回宿主对应路径**，攻击者得到对宿主目录的写权限。
- 这条链路的隐蔽性在于：**宿主侧并没有发生 `mount(2)`**。宿主的 mountinfo 只是多了一个挂载点，看起来像运维操作。

**Go 落地要点**：把“**对等组数量**”作为一个一等指标：同一个 `shared` 组 ID 出现在多个挂载点，就说明存在传播面。如果其中至少一个挂载点位于敏感前缀（`/etc`、`/usr/bin`、`/var/lib/kubelet`、`/root` 等），这条组就应该单独出一条 `propagation-risk` 事件。

### 6. `mountinfo` 里的 `shared:N`、`master:N`、`propagate_from:N` 到底怎么读？

**简洁答案**：这三个是**可选字段**（在 `-` 分隔符之前），内核 `fs/proc_namespace.c` 的 `show_mountinfo()` 直接打印：`shared:%i` 打印的是挂载的 `mnt_group_id`，`master:%i` 打印 master 对等组 ID，`propagate_from:%i` 打印事件来源的 peer 组 ID，`unbindable` 是一个无值标记。

**关键知识点**：

- `shared:N`：该挂载点所属的**对等组 ID**。同一组内的挂载点互为 peer，其中一个上面产生的新挂载会传播给其他 peer。`N` 为 0 表示该挂载不是 shared。
- `master:N`：该挂载是一个 **slave**，其 master 所在的组 ID 是 `N`。slave 只接收 master 组的传播事件。
- `propagate_from:N`：这个 slave 最近一次是从哪个 peer 组接收到传播事件的。
- `unbindable`：该挂载不能被 bind。
- 解析要点：**必须按 ` - ` 切分左右两段**。左侧是 `mount ID / parent ID / major:minor / root / mount point / mount options` 加上可选字段；右侧是 `fs type / mount source / super options`。直接把整行 `strings.Fields` 后按下标取会把可选字段错位——**可选字段的数量是变的**，这正是很多自研解析器翻车的地方。
- 一条真实的行长这样：

```
25 30 0:23 / /sys rw,nosuid,nodev,noexec,relatime shared:7 master:3 propagate_from:2 - sysfs sysfs rw
```

- 判读要点：
  - 同一组 ID 出现在**多个挂载点** = 存在传播面；
  - 某挂载点的 `shared` 从 0 变成非 0 = **有人把它变成了 shared**，这是高价值信号；
  - `master` 变化 = 挂载点的从属关系被改了。

**Go 落地要点**：解析器要把“可选字段”建模成结构化字段（而不是留一坨原始字符串），否则下游规则没法写“shared 从 0 变 7”这种判定。下面第 8 题给了完整的解析实现。

### 7. 权限模型：为什么“容器里的 root”也能挂载？

**简洁答案**：因为挂载能力的判定基准是“**当前 mount namespace 所属的 user namespace**”，而不是 init user namespace。

**关键知识点**：

- 内核 `fs/namespace.c`：

```c
bool may_mount(void)
{
        return ns_capable(current->nsproxy->mnt_ns->user_ns, CAP_SYS_ADMIN);
}
```

  `may_mount()` 被 `open_tree(OPEN_TREE_CLONE)`、`move_mount`、`mount(2)`、`mount_setattr` 共用。
- 结论：**在 user namespace 内创建的 root，拥有该 user namespace 内的 `CAP_SYS_ADMIN`**，因此可以挂载、可以 `open_tree` + `move_mount`、可以在自己的 mount namespace 里 `mount_setattr`。
- 这条结论对 Agent 有两个直接后果：
  1. **“是不是 root”不能作为判定依据**。判定要看进程的 `CapEff` 里有没有 `CAP_SYS_ADMIN`，以及它处在哪个 user namespace / mount namespace。
  2. **Agent 的视角决定覆盖率**。Agent 跑在宿主 namespace 里，才能看到宿主 + 容器的完整挂载视图；跑在容器内的 Agent 只能看到自己的 mount namespace，看不到别的容器的挂载变化。
- 归因手段：比较 `/proc/<pid>/ns/mnt` 与 `/proc/<pid>/ns/user` 的 **inode 号**，就能判断两个进程是否处在同一个 mount namespace / user namespace。同 ns = 挂载变化会互相可见。

**Go 落地要点**：`/proc/<pid>/ns/*` 的读取结果是一个 `stat` 里的 inode 号，Go 里用 `os.Stat` 拿到 `Sys().(*syscall.Stat_t).Ino` 即可。事件里带上 `mntns_id` / `userns_id` 两个字段，规则引擎就能做“同命名空间”的聚合与降噪。

### 8. Go Agent 侧怎么落地“挂载对账”？

**简洁答案**：把 `/proc/<pid>/mountinfo` 解析成结构化快照，保留基线快照，周期性对比，输出四类变化：**新增挂载点、挂载点消失、安全属性被摘、传播关系变化**。

**关键知识点**：

- 快照对象要选对：监控宿主时读 `/proc/self/mountinfo`；要追某个容器内的变化，必须读**那个进程**的 `/proc/<pid>/mountinfo`（每个 mount namespace 一份）。
- 解析必须容忍可选字段数量可变：

```go
package logic

import (
	"bufio"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// MountInfo is one parsed line of /proc/<pid>/mountinfo.
type MountInfo struct {
	MountID       int
	ParentID      int
	MajorMinor    string
	Root          string
	MountPoint    string
	Options       string
	Optional      string
	Shared        int
	Master        int
	PropagateFrom int
	Unbindable    bool
}

// ParseMountInfo parses the mountinfo table of one mount namespace.
func ParseMountInfo(r io.Reader) ([]MountInfo, error) {
	var out []MountInfo
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		m, err := parseMountInfoLine(line)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, sc.Err()
}

func parseMountInfoLine(line string) (MountInfo, error) {
	parts := strings.SplitN(line, " - ", 2)
	if len(parts) != 2 {
		return MountInfo{}, fmt.Errorf("malformed mountinfo line: %q", line)
	}
	left := strings.Fields(parts[0])
	right := strings.Fields(parts[1])
	if len(left) < 6 || len(right) < 3 {
		return MountInfo{}, fmt.Errorf("malformed mountinfo line: %q", line)
	}
	mountID, err := strconv.Atoi(left[0])
	if err != nil {
		return MountInfo{}, fmt.Errorf("bad mount id in %q: %w", line, err)
	}
	parentID, err := strconv.Atoi(left[1])
	if err != nil {
		return MountInfo{}, fmt.Errorf("bad parent id in %q: %w", line, err)
	}
	m := MountInfo{
		MountID:    mountID,
		ParentID:   parentID,
		MajorMinor: left[2],
		Root:       left[3],
		MountPoint: left[4],
		Options:    left[5],
	}
	if len(left) > 6 {
		m.Optional = strings.Join(left[6:], " ")
		for _, field := range left[6:] {
			key, value, found := strings.Cut(field, ":")
			if !found {
				if key == "unbindable" {
					m.Unbindable = true
				}
				continue
			}
			id, err := strconv.Atoi(value)
			if err != nil {
				continue
			}
			switch key {
			case "shared":
				m.Shared = id
			case "master":
				m.Master = id
			case "propagate_from":
				m.PropagateFrom = id
			}
		}
	}
	return m, nil
}

// OptionSet returns the per-mount option flags as a set.
func (m MountInfo) OptionSet() map[string]bool {
	set := map[string]bool{}
	for _, opt := range strings.Split(m.Options, ",") {
		if opt != "" {
			set[opt] = true
		}
	}
	return set
}
```

- 差异判定（把安全属性的“消失”当成核心信号）：

```go
package logic

import (
	"fmt"
	"sort"
	"strings"
)

// Severity levels used by mount change events.
const (
	SeverityInfo       = "info"
	SeveritySuspicious = "suspicious"
	SeverityCritical   = "critical"
)

// Change describes one difference between two mountinfo snapshots.
type Change struct {
	Kind       string
	MountPoint string
	Detail     string
	Severity   string
}

// protectedOptions maps a mount option to the risk of dropping it.
var protectedOptions = []struct {
	Option   string
	Severity string
}{
	{"noexec", SeverityCritical},
	{"nosuid", SeveritySuspicious},
	{"nodev", SeveritySuspicious},
	{"ro", SeveritySuspicious},
}

// DiffMounts compares a baseline snapshot with the current one.
func DiffMounts(baseline, current []MountInfo) []Change {
	baseByPoint := map[string]MountInfo{}
	for _, m := range baseline {
		baseByPoint[m.MountPoint] = m
	}
	curByPoint := map[string]MountInfo{}
	for _, m := range current {
		curByPoint[m.MountPoint] = m
	}

	var changes []Change
	for _, m := range current {
		old, ok := baseByPoint[m.MountPoint]
		if !ok {
			changes = append(changes, Change{
				Kind:       "mount-added",
				MountPoint: m.MountPoint,
				Detail:     fmt.Sprintf("new mount point, options=%s", m.Options),
				Severity:   SeverityInfo,
			})
			continue
		}
		changes = append(changes, diffOne(old, m)...)
	}
	for _, m := range baseline {
		if _, ok := curByPoint[m.MountPoint]; !ok {
			changes = append(changes, Change{
				Kind:       "mount-removed",
				MountPoint: m.MountPoint,
				Detail:     fmt.Sprintf("mount point gone, options=%s", m.Options),
				Severity:   SeveritySuspicious,
			})
		}
	}
	sort.Slice(changes, func(i, j int) bool { return changes[i].MountPoint < changes[j].MountPoint })
	return changes
}

func diffOne(old, cur MountInfo) []Change {
	var changes []Change
	oldOpts, curOpts := old.OptionSet(), cur.OptionSet()
	for _, protected := range protectedOptions {
		if oldOpts[protected.Option] && !curOpts[protected.Option] {
			changes = append(changes, Change{
				Kind:       "mount-option-dropped",
				MountPoint: cur.MountPoint,
				Detail:     fmt.Sprintf("%s was set and is now cleared", protected.Option),
				Severity:   protected.Severity,
			})
		}
	}
	if old.Shared != cur.Shared {
		severity := SeverityInfo
		detail := fmt.Sprintf("shared group %d -> %d", old.Shared, cur.Shared)
		if cur.Shared != 0 && old.Shared == 0 {
			severity = SeveritySuspicious
			detail = "mount became shared, peer group propagation is now possible"
		}
		changes = append(changes, Change{
			Kind:       "mount-propagation-changed",
			MountPoint: cur.MountPoint,
			Detail:     detail,
			Severity:   severity,
		})
	}
	if old.Master != cur.Master {
		changes = append(changes, Change{
			Kind:       "mount-propagation-changed",
			MountPoint: cur.MountPoint,
			Detail:     fmt.Sprintf("master group %d -> %d", old.Master, cur.Master),
			Severity:   SeveritySuspicious,
		})
	}
	return changes
}

// PropagationPeer reports the peer mounts that share a propagation group.
func PropagationPeer(current []MountInfo, point string) []string {
	target, ok := findByPoint(current, point)
	if !ok || target.Shared == 0 {
		return nil
	}
	var peers []string
	for _, m := range current {
		if m.MountPoint != point && m.Shared == target.Shared {
			peers = append(peers, m.MountPoint)
		}
	}
	sort.Strings(peers)
	return peers
}

func findByPoint(mounts []MountInfo, point string) (MountInfo, bool) {
	for _, m := range mounts {
		if m.MountPoint == point {
			return m, true
		}
	}
	return MountInfo{}, false
}

// SensitiveMountPoint marks a mount point that hosts files worth protecting.
func SensitiveMountPoint(point string, sensitivePrefixes []string) bool {
	for _, prefix := range sensitivePrefixes {
		if strings.HasPrefix(point, prefix) {
			return true
		}
	}
	return false
}
```

- 采集循环（一次快照 = 一次系统调用级别的读，按预算轮询）：

```go
package logic

import (
	"fmt"
	"os"
	"time"
)

// Collector polls the mount table of one mount namespace and reports changes.
type Collector struct {
	Path      string
	Interval  time.Duration
	Baseline  []MountInfo
	Sensitive []string
}

// NewCollector builds a collector for a mountinfo file such as /proc/self/mountinfo.
func NewCollector(path string, interval time.Duration) *Collector {
	return &Collector{Path: path, Interval: interval}
}

// Poll takes one snapshot and returns the changes against the baseline.
func (c *Collector) Poll() ([]Change, error) {
	file, err := os.Open(c.Path)
	if err != nil {
		return nil, fmt.Errorf("open mountinfo: %w", err)
	}
	defer file.Close()

	current, err := ParseMountInfo(file)
	if err != nil {
		return nil, fmt.Errorf("parse mountinfo: %w", err)
	}
	if c.Baseline == nil {
		c.Baseline = current
		return nil, nil
	}
	return DiffMounts(c.Baseline, current), nil
}
```

- 别忘了给这套逻辑留一个自检测试（下面是可直接跑通的表驱动用例）：

```go
package logic

import (
	"strings"
	"testing"
)

const sample = `25 30 0:23 / /sys rw,nosuid,nodev,noexec,relatime shared:7 master:3 propagate_from:2 - sysfs sysfs rw
26 25 0:24 / /sys/fs/cgroup rw,nosuid,nodev,noexec shared:7 - tmpfs tmpfs rw
30 1 254:1 / / rw,relatime shared:1 master:1 - ext4 /dev/sda1 rw
`

func TestParseMountInfo(t *testing.T) {
	mounts, err := ParseMountInfo(strings.NewReader(sample))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(mounts) != 3 {
		t.Fatalf("want 3 mounts, got %d", len(mounts))
	}
	if mounts[0].Shared != 7 || mounts[0].Master != 3 || mounts[0].PropagateFrom != 2 {
		t.Fatalf("optional fields parsed wrong: %+v", mounts[0])
	}
	if !mounts[0].OptionSet()["noexec"] {
		t.Fatal("noexec option not parsed")
	}
}

func TestDiffMountsDropsNoexec(t *testing.T) {
	before, _ := ParseMountInfo(strings.NewReader(sample))
	after, _ := ParseMountInfo(strings.NewReader(strings.Replace(sample,
		"/sys rw,nosuid,nodev,noexec,relatime", "/sys rw,nosuid,nodev,relatime", 1)))
	changes := DiffMounts(before, after)
	if len(changes) != 1 {
		t.Fatalf("want 1 change, got %d: %+v", len(changes), changes)
	}
	if changes[0].Kind != "mount-option-dropped" || changes[0].Severity != SeverityCritical {
		t.Fatalf("unexpected change: %+v", changes[0])
	}
}

func TestPropagationPeer(t *testing.T) {
	mounts, _ := ParseMountInfo(strings.NewReader(sample))
	peers := PropagationPeer(mounts, "/sys")
	if len(peers) != 1 || peers[0] != "/sys/fs/cgroup" {
		t.Fatalf("unexpected peers: %v", peers)
	}
}
```

**关键知识点（工程侧）**：

- **性能**：一轮轮询的开销主要在读 `/proc/<pid>/mountinfo`（大机器上几百行）。策略应该是“低频基线轮询 + 事件触发加密”：平时 30~60 秒一轮，收到 `mount_setattr` / `move_mount` 事件后立刻补一轮快照做归因。
- **不要全量扫所有 pid**：每个 pid 一份 mountinfo 是 O(进程数 × 挂载数)。用 `/proc/<pid>/ns/mnt` 的 inode 做去重，**每个 mount namespace 只采一份**。
- **基线要分环境**：容器宿主机、容器内部、CI 机器的挂载拓扑完全不同，基线不能共用一份，否则“新增挂载点”全是噪音。

### 9. 误报与降噪：容器运行时自己就在用这套 API

**简洁答案**：白名单不能是“某个系统调用”，而必须是“**进程身份 + 调用链上下文 + 容器归属**”的组合；并且结论要三态化。

**关键知识点**：

- 容器运行时在 rootfs 挂载路径上确实会使用 `open_tree` / `move_mount` / `mount_setattr` 这类调用（具体是否使用、在哪个版本使用，需要在目标环境的 runtime 上核实）。如果按 syscall 做白名单，必然误报。
- 正确的归因维度：
  1. **发起进程**：`pid` / `uid` / `CapEff`（有没有 `CAP_SYS_ADMIN`）/ 可执行文件路径与签名；
  2. **调用链**：是否是 `containerd` / `runc` / `systemd` 的后代进程；
  3. **容器归属**：进程的 cgroup 是否落在已登记的容器 cgroup 里；
  4. **命名空间**：进程的 `mntns_id` 是否是已登记容器的 mount namespace。
- 结论分级建议：
  - `info`：runtime 进程在已知容器 mount namespace 内的正常挂载操作；
  - `suspicious`：**容器内非 runtime 进程**调用了 `mount_setattr` / `move_mount` / `open_tree(OPEN_TREE_CLONE)`；
  - `critical`：安全属性被摘（`noexec`/`nosuid`/`nodev`/`ro` 失效）或敏感路径上的 shared 传播面出现；
  - `unknown`：**采集缺口**（Agent 没有权限读目标 namespace 的 mountinfo、tracepoint 没挂上、内核太老没有这些系统调用）。`unknown` 必须显式上报，不能被当成“干净”。
- 误报治理的落点：**“属性降级”和“传播面变化”才是高价值信号，“新增挂载点”本身只是 info**。把告警重心放在前者，客户才会认。

**Go 落地要点**：降噪逻辑放在规则引擎侧，不要在采集端做。采集端只负责“如实上报”，规则引擎负责结合白名单、容器归属、父子关系做判定，这样调策略不用重新发版。

### 10. 这类问题面试官期待的“完整链路”是什么样？

**简洁答案**：一条能落地的链路由四层组成，缺一层就会漏。

1. **事件层**：eBPF/auditd 采集 `open_tree` / `move_mount` / `mount_setattr` / `fspick` / `fsopen` / `fsconfig` / `fsmount` 的调用与参数；补齐 `mount(2)` / `umount2(2)`。
2. **状态层**：`/proc/<pid>/mountinfo` 快照对账，发现属性降级与传播关系变化；`statx` 的 `STATX_MNT_ID` 定位挂载实例。
3. **归因层**：进程身份（uid / CapEff / 签名）、命名空间（`mntns_id` / `userns_id`）、容器归属（cgroup）、调用链（父进程）。
4. **判定层**：属性降级 → critical；容器内非 runtime 进程调用挂载 API → suspicious；传播面出现在敏感路径 → suspicious/critical；采集不全 → unknown。

**关键知识点**：面试里把这四层讲清楚，比背 syscall 编号有用得多。客户真正会问的是：“你们说没被入侵，那如果攻击者用了 `mount_setattr`，你们拿什么证据反驳？”——答案就是这四层里的具体信号。

## 学习要点与知识点速查

- 新挂载 API（Linux 5.2）：`fsopen`(430) → `fsconfig`(431) → `fsmount`(432)；`fspick`(433)；`open_tree`(428)；`move_mount`(429)。`mount_setattr`(442) 自 5.12 引入。
- `mount(2)` 是 40、`umount2(2)` 是 39；**只监控 `mount(2)` 必然漏报**。
- `open_tree` 三种用法：O_PATH 打开 / `OPEN_TREE_CLONE` 克隆 detached 树 / `OPEN_TREE_NAMESPACE` 克隆进新 mount namespace；后两者需要 `CAP_SYS_ADMIN`（判定基准不同）。
- `may_mount()` = `ns_capable(current->nsproxy->mnt_ns->user_ns, CAP_SYS_ADMIN)`：**user namespace 内的 root 也能挂载**。
- `mount_setattr` 属性位：`RDONLY` 0x1、`NOSUID` 0x2、`NODEV` 0x4、`NOEXEC` 0x8、atime 组 0x70、`NODIRATIME` 0x80、`IDMAP` 0x100000、`NOSYMFOLLOW` 0x200000；`MOUNT_ATTR_SIZE_VER0` = 32。
- `mount_setattr` 的 `propagation` 字段可以直接改传播类型 —— **这是 `mount(2)` 之外的第二条传播变更路径**。
- 锁定标志 `MNT_LOCK_READONLY/NODEV/NOSUID/NOEXEC/ATIME` **不可清除**，尝试清除返回 `-EPERM`（`can_change_locked_flags()`）。
- shared 传播的实现：`do_loopback()` 中 `IS_MNT_SHARED(dest_mnt)` → `invent_group_ids()` + `propagate_mnt()`；`MS_SHARED` 赋值路径：`do_change_type()`（mount）与 `mount_setattr` 的 propagation 字段。
- `mountinfo` 可选字段：`shared:N`（`mnt_group_id`）、`master:N`、`propagate_from:N`、`unbindable`；**可选字段数量可变，解析必须按 ` - ` 切分左右两段**。
- `statx` 挂载标识：`STATX_MNT_ID`(0x1000)、`STATX_ATTR_MOUNT_ROOT`(0x2000)、`STATX_MNT_ID_UNIQUE`(0x4000)。
- 结论必须三态：`info / suspicious / critical / unknown`，其中 `unknown` 表达采集缺口，而不是“干净”。
- 性能原则：每个 **mount namespace** 只采一份 mountinfo（用 `/proc/<pid>/ns/mnt` 的 inode 去重），低频轮询 + 事件触发加密。

## 小练习 / 复盘题

1. 在你的机器上执行 `cat /proc/self/mountinfo | head -20`，找出哪些行带 `shared:`，哪些带 `master:`；挑一个 `shared:N` 的挂载点，说明它和哪些挂载点互为 peer，以及“谁在上面挂东西会影响到谁”。
2. 实现一个 `ParseMountInfo` 的健壮版：遇到没有 ` - ` 分隔符、字段数不足、`shared:` 值不是数字的行时，**跳过并计数**，而不是整份文件解析失败；说明为什么挂载表解析必须“尽力而为”。
3. 写一个表驱动测试，覆盖四种传播关系变化：`0 → N`（变为 shared）、`N → 0`（退出共享组）、`N → M`（换组）、`master` 变化；分别给出你建议的严重级别和理由。
4. 假设攻击者对 `/tmp` 执行了清除 `noexec` 的操作：① 系统调用层能拿到什么？② mountinfo 层会看到什么变化？③ 用 `statx` 的 `STATX_MNT_ID` 能额外确认什么？④ 三层证据里哪一层可能因为采样间隔而漏掉？
5. 设计一个 eBPF 采集点覆盖 `mount_setattr`：说明要读哪几个参数、`mount_attr` 这个用户态结构体指针为什么要用 `bpf_probe_read_user`、以及怎么把 `attr_set` / `attr_clr` 两个 64 位掩码提取出来（注意指针是用户地址）。
6. 给 `open_tree` 写一条降噪规则：区分“不带 flag 的只读打开”和 `OPEN_TREE_CLONE`，并说明为什么前者不应该进入告警面。
7. 容器逃逸场景题：某个容器内的进程调用了 `mount_setattr`，请列出你会采集的全部证据（进程、命名空间、cgroup、挂载属性变化、传播组），并说明每条证据在攻击链中的位置。
8. 做一个“误报复盘”设计题：客户机器上每天有 2000 条 `move_mount` 事件，其中绝大多数来自 containerd；给出你的降噪步骤顺序，并说明每一步过滤掉的是什么、会不会误伤真实攻击。
9. 讨论题：如果你的 Agent 部署在容器里而不是宿主机，第 7 题里的哪些证据会拿不到？产品上应该怎么向客户解释这个覆盖缺口？

## 参考资料

- Linux 内核源码 `fs/namespace.c`：`may_mount()`（约 2063 行）、`do_loopback()` 中的 shared 传播（约 2718 行）、`do_change_type()`（约 3010 行）、`vfs_open_tree()`（约 3360 行）、`SYSCALL_DEFINE5(move_mount)`（约 4795 行）、`do_mount_setattr()`（约 5147 行）、`wants_mount_setattr()`（约 5336 行）、`SYSCALL_DEFINE5(mount_setattr)`（约 5370 行）。
- Linux 内核源码 `fs/proc_namespace.c`：`show_mountinfo()` 打印 `shared:` / `master:` / `propagate_from:` / `unbindable`。
- Linux 内核源码 `include/uapi/linux/mount.h`：`OPEN_TREE_*`、`MOVE_MOUNT_*`、`MOUNT_ATTR_*`、`MOUNT_ATTR_SIZE_VER0`。
- Linux 内核源码 `include/uapi/asm-generic/unistd.h`：新挂载 API 的系统调用编号。
- Linux 内核源码 `include/uapi/linux/stat.h`：`STATX_MNT_ID` / `STATX_ATTR_MOUNT_ROOT` / `STATX_MNT_ID_UNIQUE`。
- Linux 内核文档 `Documentation/filesystems/mount_api.rst`：文件系统上下文 API 的多步骤挂载模型。
- `man 5 proc_pid_mountinfo`：`/proc/<pid>/mountinfo` 字段定义。

> 文中内核行为基于 `torvalds/linux` 主线源码（`fs/namespace.c`、`fs/proc_namespace.c`、`include/uapi/linux/mount.h`）核对；`OPEN_TREE_NAMESPACE`、`OPEN_TREE_DROP_MNTNS_MOUNTS`、`MOVE_MOUNT_SET_GROUP`、`MOVE_MOUNT_BENEATH` 等标志属于较新内核，请按目标环境的内核版本确认。容器运行时是否以及在哪个版本使用 `open_tree`/`move_mount`/`mount_setattr`，也需要在客户实际使用的 runtime 上核实，不要把本文结论当成通用事实。
