---
title: "Go 主机安全面试：Linux OverlayFS 写穿、白化与元数据复制语义下的文件可见性与检测盲区"
date: 2026-12-19 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- overlayfs
- filesystem
- detection
---

# Go 主机安全面试：Linux OverlayFS 写穿、白化与元数据复制语义下的文件可见性与检测盲区

## 岗位场景

面试官给出这样一段现场描述：

> "客户说他们的容器里有个 Web 目录被删了，日志也没了，我们的完整性校验显示文件已经不存在。但我们从备份里把宿主机 `/var/lib/containerd/.../upper` 拉出来一看，文件还在那儿，而且是被'删掉了但内容完好'的状态。这到底算不算没删？"

这是容器主机上非常典型的一个误解。**OverlayFS 里的"删除"从来不是删除**，只是在 upper 层留了一个标记；真正被抹掉的是合并视图里那个名字。如果 Agent 只读合并视图（也就是 `/var/www` 这种业务路径），它看到的就是"文件没了"；只有把路径反查到 upper/lower 两层真实目录，才能知道磁盘上到底发生了什么。

再往下问一层，问题更扎手：

> "我们的完整性基线是按路径 + inode 记录的，为什么同一个文件在容器里和在宿主机上 inode 不一样？为什么有时候采集到的文件内容是 0 字节，却又不是被清空了？"

这就必须把 OverlayFS 的三个核心语义讲清楚：**写穿（copy-up）、白化（whiteout）、元数据复制（metacopy）**。这三条同时也是 EDR 在容器场景下的主要检测盲区。

下面 10 道题围绕这条主线展开：合并视图语义、层路径归因、采集实现、误报治理与现场排查。

## 高频面试题

### 1. OverlayFS 到底是什么？upper、lower、workdir 三者是什么关系？

**简洁答案**

OverlayFS 把多层目录合并成一个"合并视图"（merged view）挂载点。`lowerdir` 是只读的底层（可以是多层，用 `:` 分隔，越靠前优先级越高），`upperdir` 是可写层，`workdir` 是内核做 copy-up 时使用的临时工作目录，必须和 upperdir 在同一个文件系统上。

合并规则很朴素：

- **名字在 upper 和 lower 都存在，且两边都是目录** → 合并成一个目录（内容来自两层）；
- **名字在 upper 和 lower 都存在，但有一边不是目录** → upper 胜出，lower 被完全遮住；
- **名字只在 lower 存在** → 直接透出。

**关键知识点**

- lower 层不需要可写，但 upper 层必须支持 `trusted.*` / `user.*` 扩展属性，并在 readdir 时提供有效的 `d_type`，所以 NFS 不适合做 upper。
- lower 层本身可以是另一个 overlay（嵌套 overlay），但这会带来 xattr 命名空间冲突。
- 内核文档明确指出：overlay 是"混合"的，同一个对象在合并视图和底层文件系统上"看起来一样"，最典型的表现就是 `st_dev`。
- 目录的元数据（权限、属主、xattr）只上报 upper 的，lower 目录的这些属性会被隐藏。

**Go 落地思路**

Agent 不要在合并视图上做"唯一真相"的判断，而是为每个文件事件带上三层信息：`merged_path`（业务路径）、`upper_path`（真实可写层路径）、`lower_paths`（只读层路径）。这三条路径一起入库，后面无论是做完整性校验、路径归因还是客户排障，才不会自相矛盾。

### 2. "删除文件"在 OverlayFS 上到底发生了什么？whiteout 是什么？

**简洁答案**

overlay 不允许改 lower，所以 `rm` 一个来自 lower 的文件时，内核会在 **upper 层同名位置**放一个"白化标记"（whiteout）。这个标记有两种表现形式：

- 一个**主/次设备号为 0/0 的字符设备**（内核源码里的 `WHITEOUT_MODE`）；
- 一个**大小为 0 的常规文件**，并带 `trusted.overlay.whiteout` 扩展属性（`userxattr` 挂载时是 `user.overlay.whiteout`）。

合并视图读目录时，遇到 whiteout 就把 lower 的同名对象忽略，同时 whiteout 自己也对用户不可见。

**关键知识点**

- **"文件被删了"不等于"数据没了"**：lower 里的原始文件仍然完整躺在磁盘上，可以被恢复。
- 目录被整体替换时，upper 层对应目录会带上 `trusted.overlay.opaque`（值 `y`），表示这个同名 lower 目录**整体**被屏蔽；如果值是 `x`，表示该合并目录里含有 xwhiteout，readdir 可以走快速路径。
- 这对 EDR 是**利好**：攻击者删 webshell、删日志、删入侵痕迹，在 overlay 语义下其实是在 upper 层"留证据"。这就是检测面的机会点——审计 upper 层而不是只审计合并视图。
- 反过来，whiteout 也是**藏东西**的手段：攻击者可以主动给 lower 里的某个路径打 whiteout，让业务视图看不到它，同时自己从 lower 路径访问。

**Go 落地思路**

白化标记是 `char 0/0` 或 0 字节 + xattr，两种形态都要认。判定逻辑要单独抽成纯函数（输入事实、输出结论），采集侧负责填事实：

```go
package overlay

import "strings"

// Facts 是判定一个 overlay 路径所需的最小事实集合。
//
// Agent 负责把 procfs / stat / xattr 的原始数据填充进来，
// 判定逻辑本身不碰系统调用，方便单测。
type Facts struct {
	// MergedExists 表示合并视图里能看到这个路径。
	MergedExists bool
	// UpperExists 表示 upper 层存在同名对象。
	UpperExists bool
	// LowerExists 表示至少有一层 lower 存在同名对象。
	LowerExists bool
	// Whiteout 表示 upper 层存在白化标记。
	Whiteout bool
	// Opaque 表示 upper 层目录是不透明的。
	Opaque bool
	// Metacopy 表示 upper 层对象只有元数据，数据尚未 copy-up。
	Metacopy bool
	// Redirect 是 upper 层对象上的重定向目标路径。
	Redirect string
	// UserXattr 表示该 overlay 用的是 user.overlay.* 命名空间。
	UserXattr bool
	// ContainerRuntime 是识别出的容器运行时；为空表示不像容器环境。
	ContainerRuntime string
	// XattrDenied 表示读取 overlay xattr 时被拒绝。
	XattrDenied bool
}

// Verdict 是对 overlay 视图的最终结论。
type Verdict struct {
	// Level 取值：info / suspicious / critical / unknown。
	Level string
	// Reasons 是给出该结论的理由。
	Reasons []string
}

// Assess 依据事实集合给出结论，结论是四态的。
//
// unknown 表示"采集有缺口"，不是"安全"，必须原样上报。
func Assess(facts Facts) Verdict {
	if facts.XattrDenied {
		return Verdict{
			Level:   "unknown",
			Reasons: []string{"读取 overlay xattr 被拒绝，白化/重定向/元数据复制状态不可判定"},
		}
	}
	if facts.Whiteout {
		return Verdict{
			Level:   "suspicious",
			Reasons: []string{"upper 层存在白化标记：合并视图中已删除，lower 层原始文件仍在磁盘上"},
		}
	}
	if facts.Opaque {
		return Verdict{
			Level:   "suspicious",
			Reasons: []string{"upper 层目录不透明：同名 lower 目录被整体屏蔽"},
		}
	}
	if facts.Redirect != "" {
		return Verdict{
			Level:   "suspicious",
			Reasons: []string{"upper 层对象带重定向属性，路径可被改写到其他位置"},
		}
	}
	if facts.Metacopy {
		return Verdict{
			Level:   "unknown",
			Reasons: []string{"upper 层只有元数据副本，内容需按需 copy-up，此时读取到的文件可能是空文件"},
		}
	}
	if facts.UserXattr && facts.ContainerRuntime == "" {
		return Verdict{
			Level:   "suspicious",
			Reasons: []string{"overlay 以 userxattr 挂载且未识别出容器运行时，存在非特权叠加视图隐藏文件的风险"},
		}
	}
	if facts.UpperExists && facts.LowerExists {
		return Verdict{
			Level:   "info",
			Reasons: []string{"该路径已发生写穿：upper 与 lower 同时存在同名对象，磁盘上是两份数据"},
		}
	}
	return Verdict{Level: "info", Reasons: []string{"未发现 overlay 层语义异常"}}
}

// Describe 把结论渲染成一行可读文本。
func (v Verdict) Describe() string {
	return v.Level + ": " + strings.Join(v.Reasons, "; ")
}
```

`Assess` 里最值得注意的是 `unknown` 的位置：读取 xattr 被拒绝（`trusted.*` 需要 `CAP_SYS_ADMIN`）时，结论必须落到 `unknown` 而不是 `info`。**"没采集到"和"没异常"是两件事**，混淆这两者是主机安全产品最常见的漏报来源。

### 3. copy-up（写穿）是什么？为什么它会让完整性和 inode 关联失效？

**简洁答案**

当 lower 层的文件被写入（打开写、改属主、改权限、创建硬链接）时，内核会先把它**复制到 upper 层**，这个过程叫 copy-up。copy-up 会复制内容、属主、模式、mtime、符号链接目标和扩展属性。完成之后，overlay 直接提供 upper 副本的访问，后续写操作内核基本不再感知。

结果是：**同一个逻辑文件在磁盘上存在两份**（lower 一份只读、upper 一份可写），而且两份的 inode 不同。

**关键知识点**

- copy-up 可能是不必要的——文件以读写方式打开但没修改数据时，内核仍可能已经做了一次 copy-up。
- 内核文档明确写着：非目录对象的 `st_ino` **只有和 `st_dev` 组合起来才唯一**，并且在对象生命周期内**可能变化**。只有"所有层都在同一个底层文件系统"这种配置下，`st_ino` 才来自底层文件系统并且稳定。
- 如果各层不在同一个文件系统上，可以用 `xino=on` / `xino=auto`：内核把 fsid 编进 inode 号的高位，从而保证唯一；只有底层都支持 NFS file handle 时，inode 号才兼具持久性。
- 由此得出 EDR 侧的第一条硬规矩：**文件事件的主键不能用 inode 单独做**，至少是 `(st_dev, st_ino)`，而且要带路径。

**Go 落地思路**

完整性基线不要写成"路径 → 期望哈希"这种单值映射。至少要记录：合并视图路径、upper 路径、lower 路径、`st_dev`、`st_ino`、采样时刻的哈希，并且把"copy-up 发生"（upper 与 lower 同名同时存在）作为一个显式状态，而不是让上层去猜。

### 4. 同一份文件为什么在容器里和宿主机上 inode 不一样？EDR 的事件主键该怎么设计？

**简洁答案**

因为容器里看到的是 overlay 合并视图，宿主机上看到的是 upper/lower 目录本身，两者是不同的 inode 空间；再加上 overlay 本身在跨文件系统时 inode 不唯一、也不持久，所以"用 inode 做跨视图关联"在 overlay 上天然不可靠。

**关键知识点**

内核文档给了完整的性质表，可以直接作为设计依据：

| 配置 | st_ino 持久 | st_dev 一致 | `st_ino == d_ino` | `d_ino == i_ino` |
| --- | --- | --- | --- | --- |
| 所有层在同一文件系统 | 是 | 是 | 是 | 是 |
| 跨文件系统，`xino=off` | 否（非目录） | 目录一致 | 目录一致 | 目录一致 |
| 跨文件系统，`xino=on/auto` | 是 | 是 | 是 | 是 |
| `xino=on/auto` 但 inode 高位溢出 | 否（非目录） | 目录一致 | 目录一致 | 目录一致 |

（表中"是"指目录与非目录都成立；`i_ino` 会通过 `/proc/locks`、`/proc/self/fdinfo/<fd>` 这类接口暴露，nfsd v3 的 readdirplus 还会校验 `d_ino == i_ino`。）

**Go 落地思路**

事件模型建议这样定：

- **文件身份**：`st_dev` + `st_ino` + 生成时刻，只用于**同一挂载视图内**的短期关联；
- **跨视图身份**：用 `(hash, size, 路径归因链)` 做软关联，并允许 Agent 明确声明"这是软关联"；
- **跨 Agent/跨主机身份**：不要用 inode，用采集端生成的 UUID + 文件指纹。

这样客户问"为什么这个文件在两台机器上 id 不一样"时，客服能一句话解释，而不是背 inode。

### 5. metacopy（元数据复制）是什么？为什么 Agent 会读到 0 字节文件？

**简洁答案**

开启 metacopy 后，只做元数据操作（`chown`、`chmod` 等）时，内核**只复制元数据，不复制数据内容**，upper 层文件被标记 `trusted.overlay.metacopy`，表示"这个 upper 文件没有数据"。等真正要写数据时，才发生数据 copy-up，完成后该 xattr 被移除。

**关键知识点**

- 结果就是：**upper 层可能存在一个大小为 0 的同名文件，但业务文件内容完好**。Agent 在 upper 层做完整性校验，读到的是 0 字节。
- 如果 Agent 因此上报"文件被清空"，就是**典型的误报**；反过来，如果 Agent 只信合并视图，又可能永远看不到 upper 层的异常。
- 内核文档明确警告：**不要在不可信的 upper/lower 上使用 `metacopy=on`**，否则攻击者可以构造带 `REDIRECT` / `METACOPY` xattr 的文件，拿到 lower 层指向文件的访问能力。
- `redirect_dir={off|nofollow|followdata|follow}` 与 `nfs_export=on` 都和 `metacopy=on` 冲突，挂载会直接失败。

**Go 落地思路**

完整性采集必须区分三种状态：**数据在 upper**、**只有元数据在 upper（metacopy）**、**数据在 lower**。metacopy 状态下正确的结论是 `unknown`（内容未确定），不是"文件为空"。这条正好也是第 2 题里 `Assess` 的分支顺序体现出来的：whiteout / opaque / redirect 先判，metacopy 落到 `unknown`。

### 6. redirect_dir 是什么？它怎么破坏攻击链关联？

**简洁答案**

重命名一个位于 lower 层或合并层的目录时，overlay 默认直接返回 `EXDEV`（跨文件系统错误），`mv` 会退化成"复制 + 删除"。开启 `redirect_dir` 后，内核会把该目录 **copy-up（但不复制内容）**，在 upper 层目录上写入 `trusted.overlay.redirect` 扩展属性，值为该目录**在 overlay 根下的原始路径**，然后再把目录移到新位置。

**关键知识点**

- redirect 的值是 overlay 根的相对路径，不是绝对路径；模块参数 `redirect_max` 默认 256 字节，限制了它能表达的长度。
- 挂载选项有五档：`on`（创建并跟随）、`follow`（只跟随不创建）、`followdata`（只跟随 lower→data-only 的跳转）、`nofollow`（都不）、`off`（不创建，跟随与否取决于 `redirect_always_follow` 等配置）。
- 攻击面：攻击者可以把目录挪到别处，让**合并视图里的路径**和**磁盘上的真实路径**对不上——路径告警、路径基线、父子目录关系全部错位，攻击链关联也就断了。
- 内核的防护：redirect 目标必须落在 lower 根之内，长度受限；官方对"metacopy + 不可信层"给出了明确警告。

**Go 落地思路**

告警里的路径不能只有 `merged_path`。当 upper 层对象带 redirect 属性时，应该同时上报"重定向前的原始路径"，并且把这种路径**显式标记为路径不可信**，让依赖路径的规则降级或转人工。攻击链关联里，路径类证据在 redirect 存在时应降权，改用 inode 之外的指纹（哈希 + 时间戳 + 进程上下文）。

### 7. userxattr 是什么？为什么它把 overlay 变成了非特权攻击面？

**简洁答案**

`-o userxattr` 让 overlay 改用 `user.overlay.*` 命名空间存白化、重定向、opaque 等扩展属性，而不是默认的 `trusted.overlay.*`。因为 `user.*` 扩展属性属主自己就能写，**非特权用户也能挂载 overlay**，内核文档把它的用途直接写成"便于非特权挂载"。

**关键知识点**

- 这带来两个方向的风险：
  - **叠加视图隐藏**：攻击者在自己可控的目录上挂一层 overlay，把某个路径"叠加"成看起来干净的样子，绕开基于路径的扫描；
  - **伪造元数据**：属主可以给自己的文件写 `user.overlay.whiteout` / `user.overlay.opaque`，在别的 overlay 视图里制造"文件被删"的假象。
- 但"userxattr"本身不是恶意特征：rootless podman、rootless docker、`fuse-overlayfs` 的替代方案都会用到它。所以判定必须结合上下文，而不是见 `userxattr` 就告警。
- 与之配套的还有 `metacopy` 的官方警告：不可信层 + metacopy = 可被构造 xattr 攻击。

**Go 落地思路**

判定要"挂载来源 + 环境上下文"双因子：

- 上层挂载参数里有 `userxattr`，**且**挂载点不在已知容器 runtime 的挂载清单里 → `suspicious`；
- 能识别出 containerd / docker / podman 的标准挂载路径（如 `/var/lib/docker/overlay2`、`/var/lib/containers/storage/overlay`）→ `info`；
- 判定不出 runtime → `unknown`，而不是默认 `info`。

这就是 `Assess` 里 `UserXattr && ContainerRuntime == ""` 这一条分支的由来。

### 8. Overlay 的挂载参数怎么采集？哪些参数值得重点看？

**简洁答案**

`/proc/<pid>/mountinfo` 的 super options 段（`-` 之后的第三段）就是 overlay 的挂载选项，包含 `lowerdir=`、`upperdir=`、`workdir=` 以及 `index=`、`redirect_dir=`、`metacopy=`、`userxattr`、`xino=`、`nfs_export=`、`volatile` 等开关。

**关键知识点**

- mountinfo 的路径字段做了转义：空格是 `\040`、制表符 `\011`、换行 `\012`、反斜杠 `\134`，解析时必须还原，否则带空格的挂载点会被拆错。
- `workdir` 必须和 `upperdir` 在同一个文件系统，否则挂载失败。
- upperdir 有"独占"保护：如果它已经被别的 overlay 当作 upper 使用，内核会拒绝，除非显式 `index=off`。
- `index` 依赖底层文件系统支持 file handle，否则内核会打印警告并回落到 `index=off`。
- `volatile` 挂载表示每次挂载都用新的空 upper/work 目录，容器重启后"写穿"痕迹会消失——**这对取证是致命的**，值得单独标记。
- `lowerdir` 用 `:` 分隔多层；路径自身含 `:` 时要在挂载参数里写成 `\:`，内核解析时保留这份转义（`ovl_parse_param_split_lowerdirs` 的注释就写着 *keep esc chars in split lowerdir*），所以采集侧不能直接 `strings.Split(value, ":")`，否则一层会被拆成两层。
- **内核只在选项与默认值不同时才打印它**（`ovl_show_options`）：mountinfo 里没有 `index=`、`redirect_dir=`、`metacopy=`，含义是"用的是默认值"，而不是"被关掉了"；`userxattr` 是无值开关，出现即开启。

**Go 落地思路**

解析逻辑要写成纯函数，方便用真实 mountinfo 样本做表驱动测试；切分 lowerdir 时按未转义的 `:` 处理：

```go
package overlay

import (
	"bufio"
	"io"
	"os"
	"strconv"
	"strings"
)

// Mount 是 /proc/<pid>/mountinfo 中的一条挂载记录。
//
// 字段顺序与内核 proc_namespace.c 的输出保持一致：前 6 个字段是固定字段，
// 之后是可选字段，直到遇到 "-" 分隔符，再后面是 fstype、source、super options。
type Mount struct {
	MountID      int
	ParentID     int
	Major        int
	Minor        int
	Root         string
	MountPoint   string
	MountOptions string
	Optional     string
	FSType       string
	Source       string
	SuperOptions string
}

// ParseMountInfo 解析 mountinfo 流，解析失败的行会被跳过。
func ParseMountInfo(r io.Reader) ([]Mount, error) {
	var mounts []Mount
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		mount, ok := parseMountInfoLine(scanner.Text())
		if !ok {
			continue
		}
		mounts = append(mounts, mount)
	}
	return mounts, scanner.Err()
}

// ReadMountInfo 读取指定进程的 mountinfo。
func ReadMountInfo(pid int) ([]Mount, error) {
	path := "/proc/self/mountinfo"
	if pid > 0 {
		path = "/proc/" + strconv.Itoa(pid) + "/mountinfo"
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return ParseMountInfo(file)
}

func parseMountInfoLine(line string) (Mount, bool) {
	fields := strings.Fields(line)
	if len(fields) < 10 {
		return Mount{}, false
	}
	separator := -1
	for i := 6; i < len(fields); i++ {
		if fields[i] == "-" {
			separator = i
			break
		}
	}
	if separator < 0 || separator+2 >= len(fields) {
		return Mount{}, false
	}
	mountID, err := strconv.Atoi(fields[0])
	if err != nil {
		return Mount{}, false
	}
	parentID, err := strconv.Atoi(fields[1])
	if err != nil {
		return Mount{}, false
	}
	major, err := strconv.Atoi(strings.Split(fields[2], ":")[0])
	if err != nil {
		return Mount{}, false
	}
	minor, err := strconv.Atoi(strings.Split(fields[2], ":")[1])
	if err != nil {
		return Mount{}, false
	}
	optional := ""
	if separator > 6 {
		optional = strings.Join(fields[7:separator], " ")
	}
	superOptions := ""
	if separator+3 < len(fields) {
		superOptions = fields[separator+3]
	}
	return Mount{
		MountID:      mountID,
		ParentID:     parentID,
		Major:        major,
		Minor:        minor,
		Root:         unescapeMountField(fields[3]),
		MountPoint:   unescapeMountField(fields[4]),
		MountOptions: fields[5],
		Optional:     optional,
		FSType:       fields[separator+1],
		Source:       unescapeMountField(fields[separator+2]),
		SuperOptions: superOptions,
	}, true
}

// unescapeMountField 解码 mountinfo 的转义序列：\040 空格、\011 制表符、
// \012 换行、\134 反斜杠。内核对路径字段统一做这层转义。
func unescapeMountField(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	var builder strings.Builder
	builder.Grow(len(field))
	for i := 0; i < len(field); i++ {
		if field[i] != '\\' || i+3 >= len(field) {
			builder.WriteByte(field[i])
			continue
		}
		switch field[i+1 : i+4] {
		case "040":
			builder.WriteByte(' ')
			i += 3
		case "011":
			builder.WriteByte('\t')
			i += 3
		case "012":
			builder.WriteByte('\n')
			i += 3
		case "134":
			builder.WriteByte('\\')
			i += 3
		default:
			builder.WriteByte(field[i])
		}
	}
	return builder.String()
}

// OverlayOptions 是 overlay 超级块选项里和检测相关的部分。
type OverlayOptions struct {
	LowerDirs   []string
	UpperDir    string
	WorkDir     string
	Index       string
	RedirectDir string
	Metacopy    bool
	UserXattr   bool
	Xino        string
	NFSExport   bool
	Volatile    bool
}

// ParseOverlayOptions 解析 overlay 超级块选项。
//
// 两点坑：
//  1. 内核只在选项与默认值不同时才打印它（见 ovl_show_options），
//     所以 mountinfo 里没有 "index=" 不代表 index=off，而是"用的默认值"。
//  2. lowerdir 用 ":" 分隔多个层，路径自身含 ":" 时要写成 "\:"，
//     内核会原样保留这份转义，因此不能直接 strings.Split。
func ParseOverlayOptions(superOptions string) OverlayOptions {
	options := OverlayOptions{}
	for _, item := range strings.Split(superOptions, ",") {
		key, value, found := strings.Cut(item, "=")
		if !found {
			// 形如 userxattr 的开关没有取值，直接当布尔项处理。
			key, value = item, ""
		}
		switch key {
		case "lowerdir", "lowerdir+":
			for _, dir := range splitLowerDirs(value) {
				if dir != "" {
					options.LowerDirs = append(options.LowerDirs, dir)
				}
			}
		case "upperdir":
			options.UpperDir = value
		case "workdir":
			options.WorkDir = value
		case "index":
			options.Index = value
		case "redirect_dir":
			options.RedirectDir = value
		case "metacopy":
			options.Metacopy = value == "on"
		case "userxattr":
			options.UserXattr = value == "" || value == "on"
		case "xino":
			options.Xino = value
		case "nfs_export":
			options.NFSExport = value == "on"
		case "volatile":
			options.Volatile = value == "" || value == "on"
		}
	}
	return options
}

// OverlayMounts 返回 mountinfo 中的全部 overlay 挂载。
func OverlayMounts(mounts []Mount) []Mount {
	var result []Mount
	for _, mount := range mounts {
		if mount.FSType == "overlay" {
			result = append(result, mount)
		}
	}
	return result
}

// splitLowerDirs 按未转义的 ":" 切分 lowerdir 列表，并保留每段里的转义。
//
// 内核解析挂载参数时同样保留转义字符（见 ovl_parse_param_split_lowerdirs），
// 所以路径里的 "\:" 不会被误当成层分隔符。
func splitLowerDirs(value string) []string {
	var (
		parts   []string
		current strings.Builder
	)
	for i := 0; i < len(value); i++ {
		switch value[i] {
		case '\\':
			current.WriteByte('\\')
			if i+1 < len(value) {
				i++
				current.WriteByte(value[i])
			}
		case ':':
			parts = append(parts, current.String())
			current.Reset()
		default:
			current.WriteByte(value[i])
		}
	}
	return append(parts, current.String())
}
```

Linux 侧真正读 xattr 的部分要注意权限边界：`trusted.overlay.*` 需要 `CAP_SYS_ADMIN`，普通 Agent 进程大概率读不到；`user.overlay.*` 只有属主能读。所以**权限不足必须显式记为 `XattrDenied`**，让结论落到 `unknown`。

```go
//go:build linux

package overlay

import (
	"errors"
	"os"
	"syscall"
)

// xattrNamespaces 是 overlay 使用的两套扩展属性命名空间。
//
// trusted.overlay.* 需要 CAP_SYS_ADMIN，user.overlay.* 由 userxattr 挂载选项启用，
// 普通属主即可读写——这也是攻击者能自己叠加一层视图的关键。
var xattrNamespaces = []string{"trusted.overlay.", "user.overlay."}

// Probe 采集 overlay 相关事实。
//
// mergedPath 是合并视图里的路径，upperPath 是同一路径在 upper 层的真实路径；
// upperPath 为空时只判断合并视图是否存在。
func Probe(mergedPath string, upperPath string) (Facts, error) {
	facts := Facts{}
	if _, err := os.Lstat(mergedPath); err == nil {
		facts.MergedExists = true
	} else if !errors.Is(err, os.ErrNotExist) {
		return facts, err
	}
	if upperPath == "" {
		return facts, nil
	}
	var stat syscall.Stat_t
	if err := syscall.Lstat(upperPath, &stat); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return facts, nil
		}
		return facts, err
	}
	facts.UpperExists = true
	if stat.Mode&syscall.S_IFMT == syscall.S_IFCHR {
		major, minor := decodeDev(uint64(stat.Rdev))
		// 白化在早期内核里表现为 0/0 的字符设备。
		if major == 0 && minor == 0 {
			facts.Whiteout = true
		}
	}
	for _, namespace := range xattrNamespaces {
		if present, err := hasXattr(upperPath, namespace+"whiteout"); err != nil {
			facts.XattrDenied = true
		} else if present {
			facts.Whiteout = true
		}
		if present, err := hasXattr(upperPath, namespace+"opaque"); err != nil {
			facts.XattrDenied = true
		} else if present {
			facts.Opaque = true
		}
		if present, err := hasXattr(upperPath, namespace+"metacopy"); err != nil {
			facts.XattrDenied = true
		} else if present {
			facts.Metacopy = true
		}
		value, present, err := readXattr(upperPath, namespace+"redirect")
		if err != nil {
			facts.XattrDenied = true
		} else if present {
			facts.Redirect = string(value)
		}
	}
	return facts, nil
}

// readXattr 读取扩展属性，返回值是否存在以及是否被拒绝。
func readXattr(path string, name string) ([]byte, bool, error) {
	buffer := make([]byte, 512)
	size, err := syscall.Getxattr(path, name, buffer)
	if err != nil {
		switch {
		case errors.Is(err, syscall.ENODATA), errors.Is(err, syscall.ENOTSUP):
			return nil, false, nil
		case errors.Is(err, syscall.EACCES), errors.Is(err, syscall.EPERM):
			return nil, false, err
		default:
			return nil, false, err
		}
	}
	return buffer[:size], true, nil
}

// hasXattr 只关心扩展属性是否存在。
func hasXattr(path string, name string) (bool, error) {
	_, present, err := readXattr(path, name)
	return present, err
}

// decodeDev 把 Linux 的 dev_t 拆成主设备号和次设备号。
func decodeDev(dev uint64) (uint64, uint64) {
	major := (dev >> 8) & 0xfff
	minor := dev & 0xff
	major |= (dev >> 32) & ^uint64(0xfff)
	minor |= (dev >> 12) & ^uint64(0xff)
	return major, minor
}
```

### 9. 怎么把"合并视图路径"归因到真实的上层/下层路径？

**简洁答案**

先在 mountinfo 里找到覆盖该路径的挂载点（**最长前缀匹配**，注意 `/var/lib` 和 `/var/libfoo` 不能混），再按 `upperdir` / `lowerdir` 加上相对路径展开即可。lower 层顺序和内核一致：`lowerdir` 里第一个优先级最高。

**关键知识点**

- 路径比较前必须 `filepath.Clean`，否则前缀匹配会误命中。
- 如果路径落在 overlay 挂载点之下，但上层没有 `upperdir`（纯只读 overlay），就只可能有 lower 层。
- 归因链条要保留到事件里：`merged_path → mount_point → upper_path / lower_paths`，这是客服排障时最短的路径。

**Go 落地思路**

```go
package overlay

import (
	"path/filepath"
	"strings"
)

// LayerPath 是 overlay 某一层上的真实路径。
type LayerPath struct {
	// Kind 是 "upper" 或 "lower"。
	Kind string
	// Index 是 lower 层的序号，从 0 开始；upper 恒为 -1。
	Index int
	// Path 是该层上的真实路径。
	Path string
}

// FindMount 用最长前缀匹配找到 path 所属的挂载点。
//
// 挂载点比较前必须做路径归一化，否则 "/var/lib" 会被 "/var/libfoo" 误命中。
func FindMount(path string, mounts []Mount) (Mount, bool) {
	cleaned := filepath.Clean(path)
	var (
		best   Mount
		bestOK bool
	)
	for _, mount := range mounts {
		mountPoint := filepath.Clean(mount.MountPoint)
		if !isUnder(cleaned, mountPoint) {
			continue
		}
		if !bestOK || len(mountPoint) > len(filepath.Clean(best.MountPoint)) {
			best = mount
			bestOK = true
		}
	}
	return best, bestOK
}

// isUnder 判断 path 是否位于 mountPoint 之下（目录本身也算）。
func isUnder(path string, mountPoint string) bool {
	if path == mountPoint {
		return true
	}
	return strings.HasPrefix(path, mountPoint+"/")
}

// ResolveLayers 把合并视图路径展开为 upper 与各 lower 层的真实路径。
//
// merged 路径 /merged/a/b 对应 upperdir/a/b 与每层 lowerdir/a/b；
// lower 层顺序与内核一致（第一个 lowerdir 优先级最高）。
func ResolveLayers(mount Mount, path string) []LayerPath {
	options := ParseOverlayOptions(mount.SuperOptions)
	mountPoint := filepath.Clean(mount.MountPoint)
	relative := strings.TrimPrefix(filepath.Clean(path), mountPoint)
	relative = strings.TrimPrefix(relative, "/")

	var layers []LayerPath
	if options.UpperDir != "" {
		layers = append(layers, LayerPath{
			Kind:  "upper",
			Index: -1,
			Path:  filepath.Join(options.UpperDir, relative),
		})
	}
	for index, lower := range options.LowerDirs {
		layers = append(layers, LayerPath{
			Kind:  "lower",
			Index: index,
			Path:  filepath.Join(lower, relative),
		})
	}
	return layers
}

// FindLayer 按层类型取出真实路径。
func FindLayer(layers []LayerPath, kind string, index int) (string, bool) {
	for _, layer := range layers {
		if layer.Kind == kind && layer.Index == index {
			return layer.Path, true
		}
	}
	return "", false
}
```

有了这层归因，采集侧就能对每个可疑路径回答三个问题：**合并视图里看得到吗？upper 层有没有对应对象？lower 层有没有对应对象？** 三者组合起来，whiteout（upper 有、合并视图没有）、copy-up（upper 与 lower 都有）、纯 lower（只有 lower 有）三种形态立刻分开。

### 10. 客户现场"文件明明被删了但磁盘上还在"、"完整性校验读到 0 字节"、"同一文件两个路径"，怎么排查？

**简洁答案**

按"**读到的视图对不对 → 采集到的是哪一层 → 判定逻辑是否理解 overlay 语义**"三步排查，不要一上来就改完整性规则。

**关键知识点**

- **视图层**：Agent 跑在容器里还是宿主机上？容器里看到的是容器 overlay，宿主机文件在宿主的 upper/lower，两个视图的路径和 inode 天然不同。先确认 Agent 的 mount namespace。
- **采集层**：采的是合并视图还是 upper 层？只采合并视图，就永远看不到 whiteout；只采 upper 层，就会漏掉"还没写穿"的 lower 文件。
- **能力层**：
  - `trusted.overlay.*` 读不到（没有 `CAP_SYS_ADMIN`）→ 白化/重定向/opaque 状态不可知，结论必须是 `unknown`；
  - 内核太老，没有 metacopy / redirect_dir / xino 特性 → 对应状态不可判，也要标 `unknown`；
  - Agent 装在容器里，`/proc/<pid>/mountinfo` 读到的是容器视图，宿主的 overlay 挂载根本看不到。
- **判定层**：metacopy 状态的 0 字节文件不是"被清空"，copy-up 造成的双份数据不是"文件被复制投毒"。
- **取证层**：`volatile` 挂载重启即丢 upper 内容；`redirect_dir` 会让路径失真；这两点都要在客户沟通时明确说明。

**Go 落地思路**

给每次 overlay 相关告警带上**能力快照**：mountpoint、upperdir、lowerdir、命中的 overlay 选项、`userxattr`/`metacopy`/`redirect_dir`/`index`/`volatile` 的取值、xattr 是否被拒绝、能否识别出容器 runtime。客服看一眼快照就能判断这是"真实风险"、"正常容器行为"还是"采集缺口"，而不是上来就问客户"你是不是误报了"。

## 学习要点与知识点速查

- overlay 三要素：`lowerdir`（可多层，`:` 分隔，越前优先级越高）、`upperdir`（必须支持 xattr）、`workdir`（必须与 upperdir 同文件系统）。
- 合并语义：两边都是目录 → 合并；有一边不是目录 → upper 胜出；只在 lower → 透出。目录元数据只报 upper 的。
- **copy-up**：任何写操作都会把 lower 文件复制到 upper，磁盘上从此有两份数据。
- **whiteout**：`char 0/0` 或 0 字节常规文件 + `trusted.overlay.whiteout`（userxattr 下是 `user.overlay.whiteout`）。删除只是"在 upper 留标记"，lower 数据仍在磁盘。
- **opaque**：upper 目录带 `trusted.overlay.opaque=y`（值 `x` 表示含 xwhiteout 的快速路径），同名 lower 目录整体被屏蔽。
- **redirect_dir**：重命名 lower/merged 目录时，upper 目录被 copy-up 并写入 `trusted.overlay.redirect`（相对 overlay 根的原路径，`redirect_max` 默认 256 字节）。挂载档位：`on` / `follow` / `followdata` / `nofollow` / `off`。
- **metacopy**：只复制元数据，upper 文件带 `trusted.overlay.metacopy` 且无数据；写数据时才真正 copy-up。**官方警告不可信层不要开**。
- **userxattr**：改用 `user.overlay.*`，支持非特权挂载，是 overlay 的非特权攻击面。
- **inode 语义**：跨文件系统时 `st_ino` 可能重复、可能变化；`xino=on/auto` 用高位编 fsid 换取唯一性，底层支持 NFS file handle 时才持久。事件主键别只用 inode。
- mountinfo 转义：`\040` 空格、`\011` 制表符、`\012` 换行、`\134` 反斜杠；overlay 选项在 `-` 之后的第三段。
- `lowerdir` 各层用 `:` 分隔，路径内的 `:` 写成 `\:`，内核保留转义形式，解析时按未转义分隔符切分。
- overlay 选项**只在与默认值不同时才出现在 mountinfo 里**，缺失即默认值——这是最容易被误读的一点。
- `volatile` 挂载重启即丢 upper 内容，取证前要确认。
- 结论必须四态：`info` / `suspicious` / `critical` / `unknown`；`unknown` 是采集缺口，不是安全。
- 误报治理：容器 runtime（containerd / docker / podman）的 overlay 属正常行为，判定要结合挂载来源与环境上下文，不能见 overlay 就告警。

## 小练习 / 复盘题

1. 在你的机器上执行 `cat /proc/self/mountinfo | grep overlay`，找出 super options 里 `lowerdir`、`upperdir`、`workdir` 的值，并说明前两个字段分别属于哪一段（super options 还是 mount options）。
2. 写一个 Go 函数，从 mountinfo 一行里解析出挂载点并把 `\040` 还原成空格，然后说明为什么解析时不能用 `strings.Fields` 之后再简单 `strings.Join` 的方式处理可选字段。
3. 用 Go 实现"最长前缀匹配找挂载点"，并构造一组包含 `/var`、`/var/lib`、`/var/libfoo` 的用例，说明为什么必须先 `filepath.Clean` 再比较。
4. 在测试环境用 `mount -t overlay` 手工挂一层（lower 为只读目录、upper 为可写目录），然后在 lower 目录里放一个文件 `a.txt`，执行 `rm /merged/a.txt`，用 `ls -l` 分别查看 upper 层和 lower 层的 `a.txt`，说明两者分别是什么。
5. 给出一个用 `mount -t overlay -o metacopy=on` 的实验步骤，说明在什么操作之后 upper 层文件会被打上 `trusted.overlay.metacopy`，以及为什么此时用 `cat` 读到的内容可能与你预期不同。
6. 设计一个 Agent 侧的事件字段集（至少 8 个字段），要求能同时表达"合并视图路径""upper 路径""lower 路径""whiteout 状态""metacopy 状态""redirect 目标""xattr 采集是否被拒绝""容器 runtime 识别结果"。
7. 为 `redirect_dir=off` 的主机写一条基线：给出哪些 overlay 操作会被降级到 `EXDEV` 语义，以及这对路径类检测规则的影响。
8. 做一次攻击链设计：把"容器内 webshell 文件被删（合并视图不可见）"与"宿主机 upper 层出现 whiteout 标记"关联成一条链，规定各自的分值与升级条件，并说明在 Agent 只有 `CAP_SYS_ADMIN` 缺失的情况下这条链能到什么结论（应该停在什么状态）。

## 参考资料

- Linux 内核文档 `Documentation/filesystems/overlayfs.rst`：合并视图语义、whiteout 与 opaque 目录、readdir 合并、inode/st_dev 性质表、copy-up、redirect_dir、metacopy、index、xino、user xattr。
- Linux 内核源码 `fs/overlayfs/overlayfs.h`：`OVL_XATTR_*` 命名空间与 xattr 后缀（`opaque`、`redirect`、`origin`、`upper`、`uuid`、`metacopy`、`protattr`、`whiteout`）。
- Linux 内核源码 `fs/overlayfs/util.c`：`ovl_path_check_xwhiteout_xattr()` —— xattr 形式的 whiteout 必须是 0 字节常规文件。
- Linux 内核源码 `fs/overlayfs/dir.c`：`ovl_whiteout()` —— whiteout 以 `S_IFCHR | WHITEOUT_MODE` 创建，并共享 inode 优化。
- Linux 内核源码 `fs/overlayfs/super.c`：`ovl_show_options()` 与挂载参数回落逻辑（`index=off`、`metacopy=off`、`redirect_dir` 回落）。
- `man 5 proc_pid_mountinfo`：mountinfo 字段定义与转义规则。

> 文中涉及的内核特性（metacopy、redirect_dir、xino、userxattr、volatile）随内核版本演进差异较大，且不同发行版的默认挂载参数不同（例如是否默认 `redirect_dir`、`xino=auto`），建议在目标客户环境的内核版本与容器 runtime 上实测确认，不要把结论当成通用事实。
