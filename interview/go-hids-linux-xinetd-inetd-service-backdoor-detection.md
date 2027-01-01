---
title: Go 主机安全面试：Linux xinetd/inetd 服务化后门与配置-实听端口对账检测
date: 2026-12-30 09:05:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- persistence
- xinetd
---

# Go 主机安全面试：Linux xinetd/inetd 服务化后门与配置-实听端口对账检测

## 岗位场景

你在一家做主机安全产品的公司负责 Linux 端采集与检测。客户报了一台机器"多了一个 4444 端口，进程列表里还看不到任何可疑程序"，应急同学在 `/etc/xinetd.d/` 下发现了一个新文件：

```bash
service backdoor
{
    disable = no
    socket_type = stream
    wait = no
    user = root
    server = /bin/bash
    server_args = -i
    port = 4444
}
```

攻击者只写了一个配置文件，**没有留下独立运行的守护进程**，所以"进程列表里找异常进程"这条思路彻底失效。这类"服务化后门"在应急响应里出现频率很高，面试中也是区分"只会写规则"和"真做过主机侧采集"候选人的高频问题。

本文围绕 xinetd/inetd 展开，回答三个层次的问题：怎么把配置文件读懂、怎么把配置和真实的网络状态对上、怎么在 Go 里把这套对账做成可上线的检测规则。

## 高频面试题

### 1. xinetd 是什么？为什么入侵主机上的后门特别爱用它？

**简洁答案**：xinetd（extended internet services daemon）是"按需拉起服务"的超级守护进程。它自己监听端口，收到连接后再 fork/exec 真正的服务程序。攻击者喜欢它有三个原因：

1. **不留常驻进程**：配置写完后 xinetd 自己负责监听，后门二进制只在有人连进来时才短暂存在。
2. **看起来人畜无害**：`xinetd` 是很多发行版的标准组件，`/etc/xinetd.d/` 目录里有一堆正常配置。
3. **一条命令就能上线**：经典的一句话后门就是把一行 inetd 配置追加进文件再重启服务。

**关键知识点**：

- xinetd 自身监听 socket；真正的服务程序是它 fork 出来的子进程。
- 传统 inetd 与 xinetd 都是"连接驱动型"服务；现代发行版更多用 systemd 托管，所以 xinetd 出现在不该出现的机器上，本身就是一个基线异常信号。
- `disable = no` 是后门作者必须显式写的一行，默认是 `yes`。

**Go 落地思路**：

- 不要试图在进程列表里找后门进程，改为"配置驱动"检测：读配置 → 展开 `included` → 计算最终生效属性 → 审计 `server` 指向的可执行文件。
- 采集侧要同时记录 `xinetd` 主进程和它派生出来的子进程，否则会漏掉 `server` 路径指向的二进制。

### 2. xinetd 的配置文件长什么样？`defaults` 段、`service` 段、`included` 指令分别是什么？

**简洁答案**：`/etc/xinetd.conf` 是主配置，里面有 `defaults` 段（全局默认属性）和若干 `service` 段；`included` 指令把 `/etc/xinetd.d/` 下的分片文件也纳入同一份配置。

典型结构（注意大括号通常单独占一行，属性是 `key = value`）：

```text
defaults
{
    instances = 60
    log_type = SYSLOG authpriv
    log_facility = LOCAL0
    no_access = none
    included = /etc/xinetd.d
}

service telnet
{
    disable = yes
    socket_type = stream
    wait = no
    user = root
    server = /usr/sbin/telnetd
    server_args = -i
}
```

**关键知识点**：

- `service` 段的名字通常对应 `/etc/services` 里的服务名，也可能是自定义名。
- `included` 指向的目录或通配符里的文件，解析时和主配置合并，形成一个"逻辑上的单一配置"。
- service 段的属性会继承 `defaults` 段的值。

**Go 落地思路**：

- 解析器要兼容"大括号独占一行"和"`service x {` 同行"两种写法，真实发行版的 `/etc/xinetd.d/` 文件两种都有。
- `#` 是注释符；解析时逐行剔除注释。
- 合并要**按文件名排序**，保证同样内容的配置每次解析出来的属性顺序一致，否则规则结果会抖动。

### 3. `disable` 还是 `disabled`？服务端点"被禁用后又启用"意味着什么？

**简洁答案**：现代 xinetd（3.x）的属性名是 `disable = yes`；老版本文档和网上流传的写法里常见 `disabled`，那是 xinetd 2.x 时代的名字。**以目标主机实测为准**，两种写法都值得在检测时兼容。

**关键知识点**：

- 服务默认是禁用的，攻击者必须显式写 `disable = no`。
- 一个正常发行版里，被"启用"的服务通常只有少数几个（telnet/rsh/tftp 这类），或者在全新装的机器上干脆一个都没有。
- `disable = no` 的服务数量突然增加，是非常强的后门信号。

**Go 落地思路**：

- 判定"启用"用**最终生效属性**而不是只看 `service` 段本身，因为 `defaults` 里可能带 `disable`。
- 大小写和取值都要归一（`yes`/`true`/`1`），xinetd 对布尔值的宽容度因版本而异。
- 基线思路：把"启用的服务名集合"做基线，新出现的名字直接告警，而不是逐个服务写规则。

### 4. xinetd 的 `+` / `-` 增量属性是什么意思？为什么它让"读配置文件"变难？

**简洁答案**：xinetd 支持列表型属性（如 `port`、`redirect`、`env`），值前面加 `+` 表示"追加到继承值后面"，加 `-` 表示"从继承值里删掉"。攻击者用它可以让**实际生效的端口集合**和**配置文件里肉眼看到的字符串集合**不一致。

> 具体语义以目标主机上 xinetd 版本的手册为准；本文的 Go 实现按"标量覆盖 + 列表增量"这一模型收敛，遇到实测不符的版本再补分支。

**关键知识点**：

- 标量属性（如 `instances`、`log_type`）在 service 段里出现就是覆盖 `defaults` 的值。
- 列表型属性的 `+` / `-` 是相对于 `defaults` 段的增量操作，不是追加到上一条同属性。
- `env = A=1`（普通）会整体替换继承的 `env` 列表；`env += A=1` 才是追加。

**Go 落地思路**：

- 解析层保留原始字符串，**生效计算**单独一层实现，避免把"文件里写了什么"和"最终跑的是什么"混为一谈。
- 实现时明确区分"覆盖"和"增量"两种语义，这是这类规则最容易写错的地方。

### 5. `server` 字段指向的二进制该怎么审计？哪些信号说明是后门？

**简洁答案**：不要只看 `server` 路径本身，要结合"路径位置 + 文件属主 + 内容基线 + 是不是解释器"四个维度判断。

**高价值信号**：

| 信号 | 为什么可疑 |
| --- | --- |
| `server` 直接是解释器（`/bin/bash`、`/usr/bin/python3`） | `server_args` 里常带 `-i`、`-c`，就是反弹 shell |
| `server` 在 `/tmp`、`/var/tmp`、`/dev/shm`、`/run` 下 | 攻击者落地工具的默认位置 |
| `server` 指向的文件不存在 | 攻击者删了工具，但配置还留着，是典型痕迹 |
| `server` 的属主不是 root 或属组可写 | 任何人可替换就能接管服务 |
| `server` 的内容 hash 与基线不符 | 服务二进制被替换 |
| `server_args` 里出现 `-c`、`-e`、`/dev/tcp`、`bash -i` | 直接暴露执行意图 |

**Go 落地思路**：

- 文件属性用 `os.Stat` + `syscall.Stat_t` 一次拿全（uid/gid/mode/mtime），不要为每个字段单独开一次系统调用。
- hash 基线按"路径 + 包名"维护，升级包后基线要能自动刷新，否则误报会淹没告警。
- 判"是不是解释器"用 `filepath.Base` 匹配名字集合，比字符串前缀匹配稳。

### 6. 关键难点：xinetd 模式下 LISTEN socket 的属主是 xinetd 自己，后门进程根本不是 socket owner，怎么发现？

**简洁答案**：这是 xinetd 检测最容易踩的坑。监听 socket 是 **xinetd** 打开的，`/proc/<pid>/fd` 里拿到 socket inode 的那个进程是 `xinetd`，而真正干坏事的是它 fork 出来的子进程，它的 fd 里没有那个监听 socket。**所以"端口 → 进程"的常规映射在这里指向的是掩护者，不是攻击者。**

**关键知识点**：

- 常规做法：读 `/proc/net/tcp` 拿 socket inode → 到 `/proc/<pid>/fd` 反查进程。
- xinetd 模式下这条链路只能定位到 `xinetd`，因此**必须走配置侧**才能拿到真正的目标程序。
- 反过来，`xinetd` 进程本身反而是"可疑进程"而不是"受害进程"：它加载了一个指向 shell 的配置。

**Go 落地思路**：

- 检测结论要能同时表达两个事实：`xinetd` 在监听 4444，且 4444 的 `server` 是 `/bin/bash`。
- 采集侧补一条 `xinetd -> execve(/bin/bash, -i)` 的父子关系证据，让规则能凑出完整攻击链。
- 这也是"配置解析 + 进程采集"必须做关联的典型场景：单看任一侧都平淡无奇。

### 7. 怎么用"配置声明端口"和"实际 LISTEN 端口"做对账？三种差异各说明什么？

**简洁答案**：把配置里**声明会监听**的端口集合和内核里**实际在监听**的端口集合求差集，三类差异各有含义。

| 差异 | 含义 |
| --- | --- |
| 声明了但没监听 | 服务被停用/未生效、xinetd 没跑、或配置写了但被别的组件抢占 |
| 监听了但没声明 | 有绕过 xinetd 的独立后门在监听，是**最硬的证据** |
| 两边都有 | 需要继续看 `server` 路径、属主、hash 判断是不是被劫持 |

**关键知识点**：

- 对账必须限定在"属于 xinetd 管辖的端口"范围内，否则会把 nginx、sshd、docker-proxy 的监听全算成异常。
- UDP 服务（`socket_type = dgram`）要单独和 `/proc/net/udp` 对，不能混进 TCP 集合。
- 端口名（如 `shell`）要先通过 `/etc/services` 解析成数字再比较。

**Go 落地思路**：

- `/proc/net/tcp` 里 `st` 字段为 `0A` 就是 `TCP_LISTEN`，端口是十六进制，直接 `ParseUint(s, 16, 16)`。
- 对账结果要排序后输出，避免每次采集顺序抖动导致告警重复。
- "监听了但没声明"的白名单要走配置：**主机角色 + 已知业务端口基线**，而不是硬编码一份全局名单。

### 8. `accesses`、`rlimit_*`、`nice`、`umask`、`env`、`redirect` 这些字段各有什么安全含义？

**简洁答案**：这些字段平时看着无害，但每一项都能被用来做"服务化后门"或"服务劫持"。

**关键知识点**：

- `accesses = 10.0.0.0/8:1024-2048`：限定服务在指定地址、指定时间窗内可用。**被删掉就变成全天候可用**，这是常见的后门加固动作。
- `redirect = 23 10.0.0.1`：把连接转发到另一台主机。攻击者用它做流量中继。
- `env = VAR=value`：给服务进程注入环境变量，能影响解释器行为（比如 `LD_PRELOAD`、`PATH`）。
- `rlimit_as` / `rlimit_core` / `rlimit_cpu`：资源限制。`rlimit_core = 0` 可以顺手关掉 core dump，防止内存里的东西落盘。
- `nice`、`umask`：影响优先级和默认权限掩码，常被用来让后门文件权限更宽松或更低优先级以免被发现。
- `cps`、`max_load`、`instances`、`per_source`：限流参数。被攻击者调低会拒绝正常流量，被调高则方便暴力破解。

**Go 落地思路**：

- 这些字段的价值在**变化检测**而不是单值判断：基线里 `accesses` 存在、现在没了，本身就是告警。
- 检测规则输出里带上"字段名 + 旧值 + 新值"，客户才能判断是运维变更还是入侵。

### 9. 传统的 inetd（`/etc/inetd.conf`）和 xinetd 有什么区别？怎么统一检测？

**简洁答案**：传统 inetd 是单文件、单行配置的老式超级守护进程，xinetd 是它的功能超集（配置从单文件变成目录 + 分片）。两者后门形态几乎一样，检测逻辑可以共用。

inetd.conf 的行格式：

```text
service_type socket_type protocol wait/nowait user server server_args
```

典型后门行：

```text
shell stream tcp nowait root /bin/bash -i
```

**关键知识点**：

- inetd 时代的 `wait/nowait` 对应 xinetd 的 `wait = yes/no`。
- inetd 没有 `disable` 属性，所有行都是"生效"的，所以"突然多了一行"就是强信号。
- 老系统上 inetd 和 xinetd 可能同时存在，只要 inetd 没被替换掉就还能起后门。

**Go 落地思路**：

- 用同一套"声明端口 → server 路径 → 审计"的模型处理 inetd.conf，输出格式保持一致，方便在同一条告警里合并。
- 注意 inetd 的 `server_args` 是**空格分隔的一整串**，切分时要处理转义；xinetd 的 `server_args` 也是空格分隔字符串，两者语义相近。

### 10. 这类检测怎么控制误报和性能？

**简洁答案**：配置侧几乎零成本，真正的开销在"文件变更监听 + 端口对账"，两者都要做缓存。

**关键知识点**：

- **基线优先**：`xinetd` 存在本身就该是异常项（现代发行版默认用 systemd），先看"这台机器为什么有 xinetd"。
- **角色白名单**：容器镜像、CI 机器、嵌入式设备上 xinetd 可能合法；Web 服务器通常不允许它存在。
- **性能**：`/etc/xinetd.d/` 下的文件几乎不变，按"目录内容 + 文件内容 hash"做缓存，只有变化才重新解析。
- **对账频率**：端口对账不必和进程采集同频，几十秒到几分钟一次足够。

**Go 落地思路**：

- 解析结果做成不可变的快照对象，用 `sync.RWMutex` 保护热更新，采集侧只读快照，避免并发解析。
- 采集失败要区分"文件不存在"（正常跳过）和"解析失败"（要告警，攻击者可能故意写坏配置让解析器崩掉）。
- 单个文件解析失败不能中断整轮采集，但必须把失败原因带进事件。

## 通俗答案

一句话：**xinetd 把"启动服务"这件事变成了"读配置文件"，所以后门也变成了"写配置文件"；检测就得顺着同一个模型反着来。**

- 看到 xinetd 进程，先别急着找它的可疑子进程——那可能是 `telnetd` 这类正常服务。
- 真正该看的是 `/etc/xinetd.d/` 里哪些服务是**启用**状态、`server` 指向什么、`server` 文件本身干不干净。
- 再和 `/proc/net/tcp` 里的实际监听对账：**配置说没有、实际在听**的端口是最硬的证据。
- 最后把 `xinetd -> shell` 这条父子关系和进程采集、文件落地事件关联起来，才能给客户讲出一条完整攻击链，而不是甩一堆孤立的配置告警。

## Go 落地设计要点

下面几段代码构成一个最小可用的解析 + 对账内核，统一放在 `package xinetd` 下，可直接拆成独立包。

### 解析层：配置 → 结构化

```go
package xinetd

import (
	"bufio"
	"fmt"
	"io"
	"strings"
)

// Conf 是一份解析后的 xinetd 配置。
type Conf struct {
	Defaults map[string][]string
	Services map[string]*Service
}

// Service 表示一个 service 段。
type Service struct {
	Name  string
	Attrs map[string][]string
}

// parseXinetdConf 解析 xinetd.conf 风格的配置文本。
// 只覆盖本检测需要的子集：defaults 段、service 段、key = value 属性。
func parseXinetdConf(r io.Reader) (*Conf, error) {
	conf := &Conf{
		Defaults: map[string][]string{},
		Services: map[string]*Service{},
	}
	sc := bufio.NewScanner(r)
	scope := ""
	var cur *Service
	pending := ""
	lineNo := 0
	for sc.Scan() {
		lineNo++
		text := strings.TrimSpace(sc.Text())
		if i := strings.IndexByte(text, '#'); i >= 0 {
			text = strings.TrimSpace(text[:i])
		}
		if text == "" {
			continue
		}
		// 兼容 "service x {" 与 "service x" + "{" 两种写法。
		if strings.HasSuffix(text, "{") {
			head := strings.TrimSpace(strings.TrimSuffix(text, "{"))
			if head == "" {
				head = pending
			}
			pending = ""
			switch {
			case head == "defaults":
				scope, cur = "defaults", nil
			case strings.HasPrefix(head, "service "):
				name := strings.TrimSpace(strings.TrimPrefix(head, "service "))
				cur = &Service{Name: name, Attrs: map[string][]string{}}
				conf.Services[name] = cur
				scope = name
			default:
				return nil, fmt.Errorf("line %d: 未知配置段 %q", lineNo, head)
			}
			continue
		}
		if text == "}" {
			scope, cur = "", nil
			continue
		}
		if text == "defaults" {
			pending = "defaults"
			continue
		}
		if strings.HasPrefix(text, "service ") {
			pending = text
			continue
		}
		key, value, ok := strings.Cut(text, "=")
		if !ok {
			return nil, fmt.Errorf("line %d: 非法属性行 %q", lineNo, text)
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		switch {
		case cur != nil:
			cur.Attrs[key] = append(cur.Attrs[key], value)
		case scope == "defaults":
			conf.Defaults[key] = append(conf.Defaults[key], value)
		default:
			return nil, fmt.Errorf("line %d: 属性 %q 出现在任何段之外", lineNo, key)
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return conf, nil
}
```

### 合并与继承层：`included` 展开 + `+` / `-` 增量

```go
package xinetd

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// mergeConf 把 src 合并进 dst：同名段的同名属性按顺序拼接。
func mergeConf(dst, src *Conf) {
	for k, v := range src.Defaults {
		dst.Defaults[k] = append(dst.Defaults[k], v...)
	}
	for name, svc := range src.Services {
		dstSvc, ok := dst.Services[name]
		if !ok {
			dstSvc = &Service{Name: name, Attrs: map[string][]string{}}
			dst.Services[name] = dstSvc
		}
		for k, v := range svc.Attrs {
			dstSvc.Attrs[k] = append(dstSvc.Attrs[k], v...)
		}
	}
}

// listAttrs 是支持多值的属性，这些属性上的 "+"/"-" 前缀表示相对继承值增量。
var listAttrs = map[string]bool{
	"port": true, "redirect": true, "env": true, "per_source": true,
}

// effectiveAttrs 计算 service 段的最终生效属性。
// 标量属性被 service 段覆盖；列表型属性支持 "+" 追加、"-" 移除，普通值整体替换。
func effectiveAttrs(defaults, svc map[string][]string) map[string][]string {
	out := make(map[string][]string, len(defaults)+len(svc))
	for k, v := range defaults {
		out[k] = append([]string(nil), v...)
	}
	for k, vals := range svc {
		if !listAttrs[k] {
			out[k] = append([]string(nil), vals...)
			continue
		}
		for _, v := range vals {
			switch {
			case strings.HasPrefix(v, "+"):
				out[k] = append(out[k], strings.TrimPrefix(v, "+"))
			case strings.HasPrefix(v, "-"):
				out[k] = removeAll(out[k], strings.TrimPrefix(v, "-"))
			default:
				out[k] = []string{v}
			}
		}
	}
	return out
}

// removeAll 从列表中删除所有等于 value 的元素。
func removeAll(list []string, value string) []string {
	out := make([]string, 0, len(list))
	for _, v := range list {
		if v != value {
			out = append(out, v)
		}
	}
	return out
}

// loadXinetdConfig 加载主配置与 included 目录下的所有分片。
// 主配置里的 included 属性优先于调用方传入的默认目录。
func loadXinetdConfig(mainPath string, defaultDirs []string) (*Conf, error) {
	merged := &Conf{Defaults: map[string][]string{}, Services: map[string]*Service{}}
	if mainPath != "" {
		f, err := os.Open(mainPath)
		if err != nil {
			return nil, err
		}
		c, err := parseXinetdConf(f)
		f.Close()
		if err != nil {
			return nil, err
		}
		mergeConf(merged, c)
	}
	patterns := defaultDirs
	if inc, ok := merged.Defaults["included"]; ok && len(inc) > 0 {
		patterns = inc
	}
	for _, pattern := range patterns {
		files, err := filepath.Glob(pattern)
		if err != nil {
			return nil, err
		}
		sort.Strings(files)
		for _, path := range files {
			f, err := os.Open(path)
			if err != nil {
				return nil, err
			}
			c, err := parseXinetdConf(f)
			f.Close()
			if err != nil {
				return nil, err
			}
			mergeConf(merged, c)
		}
	}
	return merged, nil
}
```

### 生效视图层：端口声明与服务名解析

```go
package xinetd

import (
	"bufio"
	"os"
	"sort"
	"strconv"
	"strings"
)

// DeclaredPort 是一条由配置声明的端口记录。
type DeclaredPort struct {
	Service string
	Port    int
	Proto   string
	Server  string
}

// parseServices 解析 /etc/services，返回 "服务名 -> 端口" 映射。
func parseServices(path string) (map[string]int, error) {
	out := map[string]int{}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = strings.TrimSpace(line[:i])
		}
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		portStr, _, _ := strings.Cut(fields[1], "/")
		port, err := strconv.Atoi(portStr)
		if err != nil {
			continue
		}
		if _, ok := out[fields[0]]; !ok {
			out[fields[0]] = port
		}
	}
	return out, sc.Err()
}

// declaredPorts 汇总所有未禁用服务声明的端口。
func declaredPorts(conf *Conf, services map[string]int) []DeclaredPort {
	names := make([]string, 0, len(conf.Services))
	for name := range conf.Services {
		names = append(names, name)
	}
	sort.Strings(names)
	var out []DeclaredPort
	for _, name := range names {
		svc := conf.Services[name]
		attrs := effectiveAttrs(conf.Defaults, svc.Attrs)
		if isDisabled(attrs) {
			continue
		}
		proto := protoOf(attrs)
		server := firstValue(attrs, "server")
		for _, port := range resolvePorts(attrs, name, services) {
			out = append(out, DeclaredPort{Service: name, Port: port, Proto: proto, Server: server})
		}
	}
	return out
}

// isDisabled 判断服务是否被显式禁用。
func isDisabled(attrs map[string][]string) bool {
	switch strings.ToLower(firstValue(attrs, "disable")) {
	case "yes", "true", "1":
		return true
	}
	return false
}

// protoOf 由 socket_type 推导协议。
func protoOf(attrs map[string][]string) string {
	if strings.ToLower(firstValue(attrs, "socket_type")) == "dgram" {
		return "udp"
	}
	return "tcp"
}

// resolvePorts 解析服务端口：优先 port 属性，其次用服务名查 /etc/services。
func resolvePorts(attrs map[string][]string, name string, services map[string]int) []int {
	var out []int
	for _, v := range attrs["port"] {
		if p, err := strconv.Atoi(v); err == nil {
			out = append(out, p)
			continue
		}
		if p, ok := services[v]; ok {
			out = append(out, p)
		}
	}
	if len(out) == 0 {
		if p, ok := services[name]; ok {
			out = append(out, p)
		}
	}
	return out
}

// firstValue 取属性的第一个值。
func firstValue(attrs map[string][]string, key string) string {
	if v, ok := attrs[key]; ok && len(v) > 0 {
		return v[0]
	}
	return ""
}
```

### 采集层：实际 LISTEN 端口

```go
package xinetd

import (
	"bufio"
	"os"
	"strconv"
	"strings"
)

// listenPorts 解析 /proc/net/tcp 与 /proc/net/tcp6，返回处于 LISTEN 状态的端口集合。
// 状态字段 0A 即 TCP_LISTEN，端口是十六进制表示。
func listenPorts(paths ...string) (map[int]bool, error) {
	out := map[int]bool{}
	for _, path := range paths {
		f, err := os.Open(path)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		sc := bufio.NewScanner(f)
		for sc.Scan() {
			fields := strings.Fields(sc.Text())
			if len(fields) < 4 || fields[3] != "0A" {
				continue
			}
			_, portHex, ok := strings.Cut(fields[1], ":")
			if !ok {
				continue
			}
			port, err := strconv.ParseUint(portHex, 16, 16)
			if err != nil {
				continue
			}
			out[int(port)] = true
		}
		f.Close()
		if err := sc.Err(); err != nil {
			return nil, err
		}
	}
	return out, nil
}
```

### 检测层：对账 + 规则

```go
package xinetd

import (
	"path/filepath"
	"sort"
	"strings"
)

// Reconcile 汇总"配置声明"与"实际监听"之间的差异。
type Reconcile struct {
	DeclaredNotListening []DeclaredPort
	ListeningNotDeclared []int
}

// reconcile 对账配置声明端口与实际监听端口。
func reconcile(declared []DeclaredPort, listening map[int]bool) Reconcile {
	res := Reconcile{}
	declaredSet := map[int]bool{}
	for _, d := range declared {
		declaredSet[d.Port] = true
		if !listening[d.Port] {
			res.DeclaredNotListening = append(res.DeclaredNotListening, d)
		}
	}
	for port := range listening {
		if !declaredSet[port] {
			res.ListeningNotDeclared = append(res.ListeningNotDeclared, port)
		}
	}
	sort.Ints(res.ListeningNotDeclared)
	return res
}

// Rule 是检测结论；Reason 用固定枚举，便于后续聚合与降噪。
type Rule struct {
	Service string
	Port    int
	Reason  string
	Detail  string
}

// tempPathPrefixes 是常见的后门落地目录。
var tempPathPrefixes = []string{"/tmp/", "/var/tmp/", "/dev/shm/", "/run/"}

// shellNames 是常见的解释器与网络工具，直接作为 server 时高度可疑。
var shellNames = map[string]bool{
	"bash": true, "sh": true, "dash": true, "zsh": true, "ksh": true,
	"python": true, "python3": true, "perl": true, "ruby": true,
	"nc": true, "ncat": true, "netcat": true, "socat": true,
}

// evaluateServices 对每个启用服务产出检测结论。
func evaluateServices(declared []DeclaredPort) []Rule {
	var rules []Rule
	for _, d := range declared {
		if d.Server == "" {
			rules = append(rules, Rule{
				Service: d.Service, Port: d.Port, Reason: "server_missing",
			})
			continue
		}
		base := filepath.Base(d.Server)
		if shellNames[base] {
			rules = append(rules, Rule{
				Service: d.Service, Port: d.Port,
				Reason: "server_is_shell", Detail: d.Server,
			})
		}
		for _, p := range tempPathPrefixes {
			if strings.HasPrefix(d.Server, p) {
				rules = append(rules, Rule{
					Service: d.Service, Port: d.Port,
					Reason: "server_in_temp_path", Detail: d.Server,
				})
				break
			}
		}
	}
	return rules
}
```

### 自检：表驱动测试

```go
package xinetd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseXinetdConf(t *testing.T) {
	const raw = `
# 注释行
defaults
{
	instances = 60
	log_type = SYSLOG authpriv
}

service telnet
{
	disable = yes
	server = /usr/sbin/telnetd
}

service backdoor
{
	disable = no
	socket_type = stream
	server = /bin/bash
	server_args = -i
	port = 4444
}
`
	conf, err := parseXinetdConf(strings.NewReader(raw))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(conf.Services) != 2 {
		t.Fatalf("want 2 services, got %d", len(conf.Services))
	}
	if got := conf.Defaults["instances"]; len(got) != 1 || got[0] != "60" {
		t.Fatalf("bad defaults: %v", conf.Defaults)
	}
	attrs := effectiveAttrs(conf.Defaults, conf.Services["backdoor"].Attrs)
	if got := attrs["port"]; len(got) != 1 || got[0] != "4444" {
		t.Fatalf("bad port: %v", got)
	}
}

func TestEffectiveAttrsListDelta(t *testing.T) {
	defaults := map[string][]string{"port": {"23"}, "instances": {"60"}}
	svc := map[string][]string{"port": {"+4444"}, "instances": {"120"}}
	attrs := effectiveAttrs(defaults, svc)
	if len(attrs["port"]) != 2 || attrs["port"][1] != "4444" {
		t.Fatalf("bad list delta: %v", attrs["port"])
	}
	if attrs["instances"][0] != "120" {
		t.Fatalf("bad scalar override: %v", attrs["instances"])
	}
}

func TestParseInlineHeaderForm(t *testing.T) {
	const raw = "service backdoor {\n\tdisable = no\n\tport = 4444\n}\n"
	conf, err := parseXinetdConf(strings.NewReader(raw))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	svc, ok := conf.Services["backdoor"]
	if !ok {
		t.Fatalf("missing service: %+v", conf.Services)
	}
	if got := svc.Attrs["port"]; len(got) != 1 || got[0] != "4444" {
		t.Fatalf("bad port: %v", got)
	}
}

func TestDeclaredPortsSkipDisabled(t *testing.T) {
	conf := &Conf{
		Defaults: map[string][]string{},
		Services: map[string]*Service{
			"telnet": {Name: "telnet", Attrs: map[string][]string{
				"disable": {"yes"}, "port": {"23"},
			}},
			"backdoor": {Name: "backdoor", Attrs: map[string][]string{
				"disable": {"no"}, "port": {"4444"}, "server": {"/bin/bash"},
			}},
		},
	}
	declared := declaredPorts(conf, map[string]int{})
	if len(declared) != 1 || declared[0].Port != 4444 {
		t.Fatalf("want only backdoor port, got %+v", declared)
	}
	rules := evaluateServices(declared)
	if len(rules) != 1 || rules[0].Reason != "server_is_shell" {
		t.Fatalf("want server_is_shell, got %+v", rules)
	}
}

func TestListenPortsAndReconcile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "tcp")
	// 1F90 = 8080，0A = TCP_LISTEN，01 = TCP_ESTABLISHED
	content := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
		"   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 2 3 4\n" +
		"   1: 0100007F:1F91 00000000:0000 01 00000000:00000000 00:00000000 00000000     0        0 1 2 3 4\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	listening, err := listenPorts(path)
	if err != nil {
		t.Fatalf("listenPorts: %v", err)
	}
	if !listening[8080] || listening[8081] {
		t.Fatalf("bad listen set: %v", listening)
	}
	res := reconcile([]DeclaredPort{{Service: "backdoor", Port: 4444}}, listening)
	if len(res.DeclaredNotListening) != 1 {
		t.Fatalf("want 1 declared-not-listening, got %+v", res)
	}
	if len(res.ListeningNotDeclared) != 1 || res.ListeningNotDeclared[0] != 8080 {
		t.Fatalf("want 8080 not declared, got %+v", res.ListeningNotDeclared)
	}
}
```

## 学习要点

- xinetd 的模型是"配置驱动、按需拉起"，所以攻击面在**配置**而不是进程。
- 监听 socket 属于 `xinetd` 而不是后门程序，常规的"端口 → 进程"映射在这里会指错方向。
- `defaults` 继承、`included` 展开、`+` / `-` 增量，三者叠加后"配置里写的"和"实际生效的"可能不同。
- `disable` 属性名在 xinetd 2.x / 3.x 之间变过，检测实现最好兼容两种写法。
- 配置-实听对账产出三类差异，其中"实听但未声明"是最硬的证据。
- `accesses`、`redirect`、`env`、`rlimit_*` 这些"看起来无害"的字段，是后门作者做加固的常见落点。
- 性能上配置侧几乎免费，端口对账要做缓存和降频；解析结果适合做成带 `RWMutex` 的不可变快照。

## 小练习/复盘题

1. 实现一个 `parseInetdConf`，解析传统 `/etc/inetd.conf` 的 `service_type socket_type protocol wait/nowait user server server_args`，并复用本文的 `evaluateServices` 输出同一套规则。
2. 给 `effectiveAttrs` 补上 xinetd 2.x 的 `disabled` 属性别名，让 `disable` 和 `disabled` 都能判定为禁用。
3. 写一个 `resolvePorts` 的边界测试：`port = 0`、`port = 65535`、`port` 为服务名但 `/etc/services` 里没有、同一服务名同时出现在 tcp/udp 两种记录里。
4. 设计"启用服务集合基线"：给定某台机器历史采集到的启用服务名集合，说明新增一个服务名时如何判定为后门，如何避免运维批量安装 `telnet` 时误报。
5. 说明 `wait = yes`（inetd 模式）和 `wait = no`（多进程模式）在**并发行为**和**取证痕迹**上的区别，以及哪种模式更适合攻击者藏匿。
6. 设计一条端到端规则：`xinetd` 加载配置 → fork → exec `/bin/bash -i`，需要采集哪些事件才能把"配置声明"和"进程行为"关联成一条攻击链？
7. 思考一个反例：某些容器基础镜像自带 `xinetd` 且业务确实在用，你的规则应该怎么写才既不漏报也不被客户投诉？
