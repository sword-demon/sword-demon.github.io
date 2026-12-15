---
title: "Go 主机安全面试：Linux 动态链接器直接加载执行（ld.so 绕过）检测"
date: 2026-12-13 09:30:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- ld-so
- execve
- detection
---

# Go 主机安全面试：Linux 动态链接器直接加载执行（ld.so 绕过）检测

## 岗位场景

面试官给出一条 Web RCE 之后的取证线索：

> "攻击者在 `/srv/app/uploads/` 里落了一个没有执行权限的 ELF，EDR 的 `execve` 规则一条都没响，但进程列表里确实多了一个 `ld-linux-x86-64` 在跑。这是怎么做到的？你的规则该怎么写？"

答案是：**直接把动态链接器当"启动器"用**：

```bash
/lib64/ld-linux-x86-64.so.2 /srv/app/uploads/payload
```

内核眼里这只是一次普通的 `execve("/lib64/ld-linux-x86-64.so.2", ["ld-linux-x86-64.so.2", "/srv/app/uploads/payload"])`。真正的恶意程序只是 `argv[1]`，由 ld.so 自己 `open` + `mmap` 进来再跳转过去。

这条路径的价值不在"提权"，而在**绕开 execve 之前的各种检查**：文件没有 `x` 位、基于 `exe` 路径或哈希的规则、按"可执行文件"对象做的信誉查询。同时它还有一个流传很广的**错误说法**——"能绕过 noexec 挂载"，面试里这是个很好的区分点。

## 高频面试题

### 1. 内核正常启动程序和 ld.so 直接加载有什么区别？

**简洁答案**

正常路径：`execve(path)` → 内核检查 `x` 权限与 noexec 挂载 → 读 ELF 头 → 如果有 `PT_INTERP`（解释器路径），内核**同时**映射程序本体和解释器，并把控制权先交给解释器 → 解释器加载共享库、重定位、跳到程序入口。

直接加载：`execve` 的对象是解释器自己（ld.so 本身是一个可执行的共享对象），程序本体只是它的命令行参数。ld.so 用普通的 `open`/`mmap` 把目标文件映射进来，再走和上面同样的重定位、跳转流程。

**关键知识点**

- 目标文件在这条路径里被当作"数据文件读取并映射"，内核没有对它做 `execve` 层面的检查——**只需要读权限**。
- 进程 `exe` 指向 ld.so，目标程序只出现在 `argv`、`/proc/<pid>/maps` 里。
- 这是 ld.so 的**设计功能**，不是漏洞；`ld.so(8)` 手册里明确描述了"`ld.so [options] program [arguments]`"这种调用形式。

**Go 落地思路**

EDR 侧要接受"一条 exec 事件里，真实被执行对象 ≠ 事件里的可执行文件"。事件模型里至少要同时保留 `exe`、完整 `argv` 和 `cwd`，别只存一个 `path` 字段。

### 2. "ld.so 能绕过 noexec 挂载"这句话对吗？

**简洁答案**

**在现代内核上不对。** `mount(8)` 手册对 `noexec` 的说明里写得很明确：以前确实可以用 `/lib/ld*.so /mnt/binary` 这种方式在 noexec 文件系统上运行程序，但这个技巧**自 Linux 2.4.25 / 2.6.0 起已经失效**。原因是内核在 `mmap` 时会检查：文件所在挂载是 noexec 时，拒绝带 `PROT_EXEC` 的映射（返回 `EPERM`）。ld.so 加载代码段正好需要可执行映射，所以会失败。

那它真正能绕过什么？

| 场景 | 直接 execve | ld.so 直接加载 |
| --- | --- | --- |
| 文件没有 `x` 位，所在挂载允许执行 | 失败（`EACCES`） | **可以**，只要可读 |
| 文件在 noexec 挂载上 | 失败 | 同样失败（`mmap` 被拒） |
| 规则按 `exe` 路径/哈希匹配 | 命中目标 | **只看到 ld.so** |
| setuid 位 | 内核按 setuid 处理 | **不生效**，目标以调用者身份运行 |

**关键知识点**

- 把它描述成"绕过 noexec"会在客户沟通和面试里直接丢分；准确说法是"绕过 **execve 前置检查和基于 exe 的检测**"。
- 在 noexec 目录里发现有人用 ld.so 加载程序，价值反而很高：这是**一次失败的尝试**，说明有人在试探，应该上报。
- memfd 是一个相关的例外面：`memfd_create` 创建的匿名文件默认不在 noexec 挂载上，攻击者可以 `ld.so /proc/self/fd/<n>`。内核较新版本提供了控制 memfd 可执行性的 sysctl（`vm.memfd_noexec`，6.3 起），具体版本与取值请在目标环境核对。

**Go 落地思路**

规则里把"失败的尝试"和"成功的执行"分开：execve 事件拿到加载器 + 目标路径后，如果能结合后续 `mmap` 失败（`EPERM`）或进程很快退出，可以提升为"绕过尝试"，不要因为"没成功"就丢弃。

### 3. 直接加载后，进程在 `/proc` 里长什么样？哪些规则会失明？

**简洁答案**

以 `ld.so /srv/app/uploads/payload --flag` 为例：

- `/proc/<pid>/exe` → `/usr/lib64/ld-linux-x86-64.so.2`（符号链接指向加载器）
- `/proc/<pid>/cmdline` → `ld-linux-x86-64.so.2\0/srv/app/uploads/payload\0--flag\0`
- `/proc/<pid>/comm` → 取自 execve 文件名的基名并截断到 15 字符，是加载器名而不是目标名
- `/proc/<pid>/maps` → 能看到目标文件被映射的区域

所以**只看 `exe` 的规则全部失明**：

- "exe 位于 /tmp、/dev/shm 就告警"：exe 是系统目录里的 ld.so，不会命中。
- "exe 哈希不在信誉库就告警"：ld.so 本身是可信的。
- "进程名/exe 是 `ld-linux-x86-64` 看起来很正常"：正常动态程序的 ld.so 是在同一进程内被内核映射的，不会成为 `execve` 的目标，所以它出现在 exe 位置本身就是异常信号。

**关键知识点**

- 关键差异：**`execve` 的 `filename` 本身就是加载器**。正常程序的 execve filename 不会是 ld.so，所以"execve 目标是加载器"这个条件区分度很高，误报面小。
- 有了这个条件后，真正的目标要从 `argv` 里解析，不能靠 `exe`。
- 用 `maps` 交叉验证可以确认 ld.so 确实把目标映射了进来（防止只是 `--list`、`--help` 一类的查询调用），但 `maps` 读取有竞态，进程可能已经退出。

**Go 落地思路**

采集用 eBPF 的 `sched_process_exec` 或 `sys_enter_execve` 拿到 `filename` 与 `argv`。用户态规则分两步：先判断 `filename` 是不是加载器（基名模式），再解析 argv。这样 99.9% 的事件在第一步就被丢弃，不增加管线成本。

### 4. ld.so 的命令行怎么解析？有哪些容易写错的地方？

**简洁答案**

形式是 `ld.so [OPTION]... PROGRAM [ARGUMENTS]...`。以 glibc 较新版本为例，选项分三类（具体集合随版本变化，musl 的选项集更小）：

- **带值选项**：`--library-path PATH`、`--preload LIST`、`--audit LIST`、`--argv0 STRING`、`--inhibit-rpath LIST`、`--glibc-hwcaps-prepend LIST`、`--glibc-hwcaps-mask LIST`
- **无值标志**：`--inhibit-cache`
- **查询类**：`--list`、`--verify`、`--list-tunables`、`--list-diagnostics`、`--help`、`--version`

第一个不以 `-` 开头的参数就是目标程序，之后的全是目标的参数。

**易错点**

1. 直接取 `argv[1]` 当目标 → `ld.so --library-path /opt/lib /bin/true` 会把 `--library-path` 当目标。
2. 不处理带值选项 → 把 `/opt/lib` 当成目标。
3. 遇到不认识的选项还硬猜 → 新版本加了选项就会解析错，应当**直接输出 unknown** 而不是猜。
4. 目标是相对路径时要拼接 **进程的 `cwd`**，不是 Agent 的 `cwd`。
5. 目标路径在容器/chroot 里时，要通过 `/proc/<pid>/root/<path>` 访问，否则读到的是宿主机上的另一个文件。

**关键知识点**

- `--preload` / `--audit` 等同于给目标注入 `LD_PRELOAD` / `LD_AUDIT`，但**不会出现在环境变量里**——只扫环境变量的 LD_PRELOAD 检测规则对它失明（此前 [LD_PRELOAD rootkit](go-hids-ld-preload-rootkit-detection.md) 一文的检测面要补这一条）。
- `--argv0` 可以改目标看到的 `argv[0]`，是一种轻量进程名伪装，但 `exe` 和 `cmdline` 里仍然留有痕迹。

**Go 落地思路**

解析器写成纯函数，输入 `(exe, argv)`，输出 `Invocation{Target, Preload, Audit, Argv0, QueryOnly, Unparsed}`。"不认识就 Unparsed"是核心设计，下文给出实现。

### 5. 合法场景有哪些？怎么降误报？

**简洁答案**

直接调用 ld.so 在合法环境里并不少见：

- **指定另一套 glibc 跑程序**：Nix、Guix、Steam Runtime、Flatpak、跨发行版兼容层，常见形式是 `ld.so --library-path ... program`。
- **构建与打包工具**：`patchelf` 之类的流程、交叉编译与测试脚本。
- **依赖查询**：`ldd` 的实现随发行版和 glibc 版本不同，有的会直接调用加载器的 `--list`，所以**查询类调用必须单独降级**，不能和执行混为一谈。
- **容器镜像里的 glibc 版本兼容**。

**降噪思路**

1. 查询类（`--list`/`--verify`/`--help`/`--version`）直接降到 info。
2. **基线**：按"目标路径前缀"（如 `/nix/store/`、`/opt/toolchain/`）建白名单；命中基线降 info。
3. **危险特征不受基线保护**：目标在 `/tmp`、`/dev/shm`、`/run/user/`、`/proc/*/fd/*`、`/memfd:`；目标缺少 `x` 位；使用 `--preload`/`--audit`。这些就算在基线内也不应静默。
4. 基线为空必须输出 **unknown**（缺基线），不能当作"全部可信"也不能当作"全部可疑"。

**关键知识点**

- 好的降噪规则是"**危险特征 > 基线 > 默认可疑**"的分层，而不是单一白名单。
- 目标没有 `x` 位这一条特征极其有效：合法场景几乎都是对可执行文件调用加载器，没人有理由给自己要跑的程序去掉 `x` 位。

### 6. 这是提权手段吗？和 setuid 的关系是什么？

**简洁答案**

不是。它**不提权**：ld.so 以调用者身份运行，目标也以调用者身份运行，目标文件上的 setuid/setgid 位**不会被应用**，因为内核只在 `execve` 目标是该文件时才处理这两位。把它当提权去检测会方向错误。

它是**规避手段**：绕过 `execve` 链路上的检查与基于 `exe` 的信誉判断，或者让"没有 `x` 位的 Web 上传文件"也能跑起来。

**MAC / 完整性机制会怎样？**

- SELinux、AppArmor 的 exec 规则以 `execve` 对象（这里是 ld.so）为准；目标文件被映射为可执行时是否被拦截，取决于 `file_mmap`/`execute` 一类权限与具体策略，**需要在目标环境实测**。
- IMA 的 `MMAP_CHECK` 类策略会对"被映射为可执行"的文件做度量/评估，所以开启后这条路径并非无痕；但默认策略是否包含它取决于发行版配置。

**关键知识点**

- 先搞清"绕过的是什么"：**execve 前置检查**，不是权限模型。
- 对客户的建议是：除了 EDR 规则，还应该在运行时策略里限制"可被映射为可执行的文件来源"（如 Landlock/MAC），参见 [Landlock 沙箱检测](go-hids-linux-landlock-sandbox-detection.md)。

### 7. 静态链接的程序（比如 Go 编译出来的二进制）也能这样加载吗？

**简洁答案**

通常不能。ld.so 要处理的是带动态段、需要它去做重定位的对象；传统静态可执行文件没有 `PT_INTERP`，也没有动态段，被 ld.so 加载时一般会报错退出。静态 PIE 之类的特殊形态行为可能不同，**请在目标发行版实测，不要凭印象下结论**。

这给检测一个实用信息：攻击者用这种手法时，载荷更多是**动态链接的 C/Rust 程序**，而 Go 程序在不依赖 cgo（如 `CGO_ENABLED=0`）时产出的是静态二进制，通常用不上这条路径。分析这类事件时，要记得静态 Go 载荷常常根本不走 ld.so。

**关键知识点**

- 完全不经过 ld.so 的执行路径依然存在：自实现的反射式加载（自己解析 ELF 再 mmap）、`memfd_create` + `execve("/proc/self/fd/N")`，见 [memfd 无文件执行](go-hids-linux-fileless-memfd-detection.md)。
- 这条规则只覆盖"借用系统加载器"的这一种形态，别把它写成"加载器检测 = 无文件执行检测"。

### 8. 线上排查：规则命中了/没命中，怎么判断？"没告警"是不是就安全？

**简洁答案**

**命中了**，先看这几项再定级：

1. 目标路径与基线的关系（是不是 Nix/Steam 之类的合法工具）。
2. 目标是否缺 `x` 位、在不在 `/tmp`/`/dev/shm`/memfd。
3. 父进程是谁（Web 服务进程、数据库、cron 还是交互 shell）。
4. 是否带 `--preload`/`--audit`/`--argv0`。
5. 目标文件的**落盘时间**与 Web 上传/写入事件的关联。

**没命中**不等于安全，原因包括：

- 事件丢失（ring buffer 溢出）或 Agent 起得比攻击晚。
- 攻击者走的是**别的执行路径**（反射加载、memfd + execve）。
- 加载器路径不在规则的基名模式里（自带一份 ld.so 拷贝，改名后基名不匹配）。

最后一条是真实的：攻击者可以把 ld.so 复制成别的名字再用。因此除基名模式之外，**还应该按文件内容/哈希识别加载器**（对系统里已知的加载器文件做哈希集合，命中则视为加载器），基名只是第一道廉价过滤。

**关键知识点**

- 结论永远三态：`suspicious/high`（有证据）、`unknown`（解析不全或基线缺失）、`info`（查询类/基线内）。
- 规则文档里写清"覆盖了什么、没覆盖什么"，比宣称"能检测"更专业。

## Go 落地思路

整体拆成三层，都保持纯函数 + 薄采集：

1. **解析层**（`logic/ldso.go`）：识别加载器、解析 argv，不认识就 `Unparsed`。
2. **判定层**（`logic/assess.go`）：按"危险特征 > 基线 > 默认可疑"的顺序短路返回，保证每条规则可单测。
3. **采集层**（`procfs/snapshot_linux.go`）：从 `/proc/<pid>` 读 `exe`/`cmdline`/`cwd`，再通过 `/proc/<pid>/root/` 访问目标文件拿权限位，任何一步失败都返回错误，由上层归为 unknown，不要吞掉。

### 解析层：识别加载器并解析 argv

```go
package logic

import "path"

type Invocation struct {
	Loader    string
	Target    string
	Args      []string
	QueryOnly bool
	Preload   string
	Audit     string
	Argv0     string
	Unparsed  bool
}

var valueOptions = map[string]bool{
	"--library-path":         true,
	"--preload":              true,
	"--audit":                true,
	"--argv0":                true,
	"--inhibit-rpath":        true,
	"--glibc-hwcaps-prepend": true,
	"--glibc-hwcaps-mask":    true,
}

var flagOptions = map[string]bool{
	"--inhibit-cache": true,
}

var queryOptions = map[string]bool{
	"--list":             true,
	"--verify":           true,
	"--list-tunables":    true,
	"--list-diagnostics": true,
	"--help":             true,
	"--version":          true,
}

var loaderPatterns = []string{"ld-linux*", "ld64.so*", "ld.so*", "ld-musl-*"}

func IsLoader(exe string) bool {
	base := path.Base(exe)
	for _, pattern := range loaderPatterns {
		if ok, _ := path.Match(pattern, base); ok {
			return true
		}
	}
	return false
}

func ParseInvocation(exe string, argv []string) (Invocation, bool) {
	if !IsLoader(exe) {
		return Invocation{}, false
	}
	inv := Invocation{Loader: exe}
	for i := 1; i < len(argv); i++ {
		arg := argv[i]
		switch {
		case queryOptions[arg]:
			inv.QueryOnly = true
		case flagOptions[arg]:
		case valueOptions[arg]:
			if i+1 >= len(argv) {
				inv.Unparsed = true
				return inv, true
			}
			i++
			switch arg {
			case "--preload":
				inv.Preload = argv[i]
			case "--audit":
				inv.Audit = argv[i]
			case "--argv0":
				inv.Argv0 = argv[i]
			}
		case len(arg) > 1 && arg[0] == '-':
			inv.Unparsed = true
			return inv, true
		default:
			inv.Target = arg
			inv.Args = argv[i+1:]
			return inv, true
		}
	}
	return inv, true
}
```

### 判定层：危险特征优先、基线其次

```go
package logic

import (
	"path"
	"strings"
)

type Level string

const (
	LevelNone       Level = ""
	LevelInfo       Level = "info"
	LevelUnknown    Level = "unknown"
	LevelSuspicious Level = "suspicious"
	LevelHigh       Level = "high"
)

type Facts struct {
	Exe        string
	Argv       []string
	Cwd        string
	TargetMode uint32
	ModeKnown  bool
}

type Baseline struct {
	Loaded         bool
	TargetPrefixes []string
}

type Finding struct {
	Level  Level
	Rule   string
	Target string
}

var volatilePrefixes = []string{"/tmp/", "/var/tmp/", "/dev/shm/", "/run/user/"}

func ResolveTarget(cwd, target string) string {
	if target == "" || path.IsAbs(target) {
		return path.Clean(target)
	}
	return path.Join(cwd, target)
}

func isFilelessPath(target string) bool {
	return strings.HasPrefix(target, "/proc/") && strings.Contains(target, "/fd/") ||
		strings.HasPrefix(target, "/memfd:")
}

func hasPrefix(target string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if strings.HasPrefix(target, prefix) {
			return true
		}
	}
	return false
}

func Assess(facts Facts, base Baseline) Finding {
	inv, ok := ParseInvocation(facts.Exe, facts.Argv)
	if !ok {
		return Finding{}
	}
	if inv.Unparsed {
		return Finding{Level: LevelUnknown, Rule: "loader-args-unparsed"}
	}
	if inv.Target == "" || inv.QueryOnly {
		return Finding{Level: LevelInfo, Rule: "loader-query", Target: inv.Target}
	}
	target := ResolveTarget(facts.Cwd, inv.Target)
	switch {
	case isFilelessPath(target):
		return Finding{Level: LevelHigh, Rule: "loader-exec-fileless", Target: target}
	case hasPrefix(target, volatilePrefixes):
		return Finding{Level: LevelHigh, Rule: "loader-exec-volatile-dir", Target: target}
	case facts.ModeKnown && facts.TargetMode&0o111 == 0:
		return Finding{Level: LevelHigh, Rule: "loader-exec-without-x-bit", Target: target}
	case inv.Preload != "" || inv.Audit != "":
		return Finding{Level: LevelSuspicious, Rule: "loader-injects-library", Target: target}
	case inv.Argv0 != "" && inv.Argv0 != path.Base(target):
		return Finding{Level: LevelSuspicious, Rule: "loader-argv0-masquerade", Target: target}
	case !base.Loaded:
		return Finding{Level: LevelUnknown, Rule: "loader-baseline-missing", Target: target}
	case hasPrefix(target, base.TargetPrefixes):
		return Finding{Level: LevelInfo, Rule: "loader-exec-baselined", Target: target}
	}
	return Finding{Level: LevelSuspicious, Rule: "loader-exec-unbaselined", Target: target}
}
```

### 采集层：读 procfs 并带上 mount namespace

```go
//go:build linux

package procfs

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	"ldsoart/logic"
)

func Snapshot(pid int) (logic.Facts, error) {
	root := filepath.Join("/proc", strconv.Itoa(pid))
	exe, err := os.Readlink(filepath.Join(root, "exe"))
	if err != nil {
		return logic.Facts{}, fmt.Errorf("read exe: %w", err)
	}
	if !logic.IsLoader(exe) {
		return logic.Facts{Exe: exe}, nil
	}
	raw, err := os.ReadFile(filepath.Join(root, "cmdline"))
	if err != nil {
		return logic.Facts{}, fmt.Errorf("read cmdline: %w", err)
	}
	cwd, err := os.Readlink(filepath.Join(root, "cwd"))
	if err != nil {
		return logic.Facts{}, fmt.Errorf("read cwd: %w", err)
	}
	facts := logic.Facts{Exe: exe, Cwd: cwd}
	for _, part := range bytes.Split(bytes.TrimRight(raw, "\x00"), []byte{0}) {
		facts.Argv = append(facts.Argv, string(part))
	}
	inv, _ := logic.ParseInvocation(exe, facts.Argv)
	if inv.Target != "" {
		target := logic.ResolveTarget(cwd, inv.Target)
		info, err := os.Stat(filepath.Join(root, "root", target))
		if err == nil {
			facts.TargetMode = uint32(info.Mode().Perm())
			facts.ModeKnown = true
		}
	}
	return facts, nil
}
```

### 表驱动测试要覆盖的边界

```go
package logic

import "testing"

const ld = "/lib64/ld-linux-x86-64.so.2"

func TestAssess(t *testing.T) {
	loaded := Baseline{Loaded: true, TargetPrefixes: []string{"/nix/store/"}}
	cases := []struct {
		name  string
		facts Facts
		base  Baseline
		rule  string
		level Level
	}{
		{"not loader", Facts{Exe: "/bin/ls", Argv: []string{"ls"}}, loaded, "", LevelNone},
		{"ldd style", Facts{Exe: ld, Argv: []string{ld, "--list", "/bin/ls"}}, loaded, "loader-query", LevelInfo},
		{"bare", Facts{Exe: ld, Argv: []string{ld}}, loaded, "loader-query", LevelInfo},
		{"unparsed", Facts{Exe: ld, Argv: []string{ld, "--zzz", "/x"}}, loaded, "loader-args-unparsed", LevelUnknown},
		{"fileless", Facts{Exe: ld, Argv: []string{ld, "/proc/self/fd/3"}}, loaded, "loader-exec-fileless", LevelHigh},
		{"memfd", Facts{Exe: ld, Argv: []string{ld, "/memfd:x (deleted)"}}, loaded, "loader-exec-fileless", LevelHigh},
		{"tmp", Facts{Exe: ld, Argv: []string{ld, "/tmp/a"}}, loaded, "loader-exec-volatile-dir", LevelHigh},
		{"relative tmp", Facts{Exe: ld, Argv: []string{ld, "./a"}, Cwd: "/dev/shm"}, loaded, "loader-exec-volatile-dir", LevelHigh},
		{"no x bit", Facts{Exe: ld, Argv: []string{ld, "/srv/a"}, TargetMode: 0o644, ModeKnown: true}, loaded, "loader-exec-without-x-bit", LevelHigh},
		{"mode unknown stays below high", Facts{Exe: ld, Argv: []string{ld, "/srv/a"}}, loaded, "loader-exec-unbaselined", LevelSuspicious},
		{"preload", Facts{Exe: ld, Argv: []string{ld, "--preload", "/srv/x.so", "/nix/store/a"}, TargetMode: 0o755, ModeKnown: true}, loaded, "loader-injects-library", LevelSuspicious},
		{"argv0", Facts{Exe: ld, Argv: []string{ld, "--argv0", "kworker", "/nix/store/a"}, TargetMode: 0o755, ModeKnown: true}, loaded, "loader-argv0-masquerade", LevelSuspicious},
		{"baselined", Facts{Exe: ld, Argv: []string{ld, "/nix/store/a"}, TargetMode: 0o755, ModeKnown: true}, loaded, "loader-exec-baselined", LevelInfo},
		{"no baseline", Facts{Exe: ld, Argv: []string{ld, "/nix/store/a"}, TargetMode: 0o755, ModeKnown: true}, Baseline{}, "loader-baseline-missing", LevelUnknown},
	}
	for _, tc := range cases {
		got := Assess(tc.facts, tc.base)
		if got.Rule != tc.rule || got.Level != tc.level {
			t.Errorf("%s: got %+v want %s/%s", tc.name, got, tc.rule, tc.level)
		}
	}
}
```

实现与测试在本地独立模块中验证过（见文末说明）；此处测试只摘录核心用例，剩余边界见"练习"。

## 学习要点与知识点

- ld.so 直接加载是 **ld.so(8) 的设计功能**，滥用面在于绕过 execve 前置检查和基于 `exe` 的规则，不是漏洞，也不是提权。
- "绕过 noexec"是**过时说法**：`mount(8)` 说明该技巧自 2.4.25 / 2.6.0 起失效；真正能绕过的是"无 `x` 位但挂载允许执行"。
- 事件模型要保留 `exe + argv + cwd`；只存 `path` 会让这类事件在源头就丢失信息。
- 解析 argv 必须区分带值选项、无值标志、查询选项；遇到不认识的选项输出 `unknown`，不要猜。
- 相对路径用**进程**的 `cwd` 拼接，访问目标文件用 `/proc/<pid>/root/` 处理容器与 chroot。
- `--preload` / `--audit` 是环境变量之外的第二个注入入口，LD_PRELOAD 类规则要补上。
- 降噪分层：危险特征（volatile 目录、无 `x` 位、fileless、注入）> 基线 > 默认可疑；基线缺失输出 `unknown`。
- 覆盖边界要写清：静态程序用不上、反射加载与 memfd execve 不经过 ld.so、加载器拷贝改名会绕过基名匹配。

## 小练习 / 复盘题

1. 给 `ParseInvocation` 加上 musl 加载器的选项差异，并说明为什么"未知选项 = Unparsed"比维护全量选项表更稳。
2. 把"按文件哈希识别加载器"加进 `IsLoader`：设计一个启动时扫描 `/lib*`、`/usr/lib*` 下加载器文件并建立哈希集合的流程，并考虑发行版升级后集合如何刷新。
3. 用 eBPF `sched_process_exec` 采集到的事件里，`filename` 与 `argv[0]` 不一致时意味着什么？写出三种合法原因与一种可疑原因。
4. 结合 `/proc/<pid>/maps`，设计"目标确实被映射为可执行"的二次确认，并说明进程已退出时如何降级为 `unknown`。
5. 设计一条规则把"在 noexec 目录里尝试 ld.so 加载"识别为**失败的绕过尝试**，需要哪些额外事件（如 `mmap` 失败码、进程存活时间）？
6. 复盘：如果客户机器的 Nix 目录里每天有大量 ld.so 调用，你的基线要怎么建、怎么避免攻击者把载荷放进基线前缀下？

## 验证与边界说明

- 解析层、判定层、测试在本地独立模块中用 `gofmt`、`go vet`、`go test` 验证；采集层以 `GOOS=linux` 交叉编译与 `go vet` 通过。
- **没有在真实 Linux 主机上执行过 ld.so 直接加载**，也没有实测各发行版 `ldd` 的实现方式、静态 PIE 行为、SELinux/AppArmor/IMA 对映射执行的拦截效果和 `vm.memfd_noexec` 的具体行为，文中相关处已标注"需在目标环境核对"。
- 选项清单以 glibc 较新版本为例，随版本变化；以目标系统 `ld.so --help` 输出为准。

## 参考

- `ld.so(8)`：动态链接器/加载器的命令行形式与选项
- `mount(8)`：`noexec` 选项说明（包含 ld.so 技巧自 2.4.25 / 2.6.0 起失效的说明）
- `proc(5)`：`/proc/<pid>/exe`、`cmdline`、`cwd`、`maps`、`root`
- `memfd_create(2)`：匿名文件与可执行性
