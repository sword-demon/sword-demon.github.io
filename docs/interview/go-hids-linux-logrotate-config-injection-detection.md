---
title: Go 主机安全面试：Linux logrotate 配置注入与轮转脚本执行链检测
date: 2027-01-02 09:30:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- logrotate
---

# Go 主机安全面试：Linux logrotate 配置注入与轮转脚本执行链检测

## 岗位场景

主机安全产品里最难盖住的一类执行点是：**root 权限、低频、父进程完全合法、没有可疑进程名**。logrotate 就是这种点的教科书案例。

发行版自带它，由 `cron.daily` 或者 `logrotate.timer` 每天以 root 跑一次；它除了搬日志，还会执行配置文件里 **自己写的 shell 脚本**。于是攻击者只要在 `/etc/logrotate.d/` 丢一个文件，就拿到“每天一次的 root 代码执行”，而进程链看起来是：

```
systemd -> cron -> run-parts -> logrotate -> sh -c "..."
```

这条链上没有一行是可疑的；`crontab -l` 里也什么都没有；脚本只在凌晨跑一次，不监听端口、不常驻。这类东西靠“行为异常检测”很难抓，必须靠 **配置完整性 + 脚本指纹 + 触发点对账**。

本文讨论的是 Go Agent 侧怎么把这三件事做对：配置怎么解析才与 logrotate 自己的语义一致、脚本怎么建基线、怎么和状态文件对上、误报从哪来。

## 高频面试题

### Q1：攻击者在 `/etc/logrotate.d/` 里加一段 `postrotate ... endscript`，为什么比 crontab 后门更隐蔽？

简洁答案：因为触发者、执行身份、执行频率全部“合法”，唯一异常的是配置文件里多了几行代码。

- 触发链是发行版自带的：`cron.daily` 或 `logrotate.timer`，不是用户 crontab，`crontab -l` 看不到。
- 脚本以 **调用者身份** 执行。man 页写得很清楚：scripts are run as the invoking user and group, **irrespective of any su directive**。所以运维用 `su` 限权也挡不住脚本。
- 每天一次、固定时刻，没有常驻进程、没有监听端口、没有明显网络行为。
- 配置目录里多一行脚本，人工巡检几乎看不出来。
- 执行痕迹还可能被同一次轮转直接冲掉、压缩、删除。

关键知识点：主机侧检测这个点，不能等“可疑进程”，要先把 **“哪里有一段会被 root 执行的代码”** 建模出来。

### Q2：logrotate 配置文件的语法边界在哪？解析器最容易踩哪几个坑？

简洁答案：顶层只有两类行 —— 以路径字符开头的“日志定义”，和其余的“全局指令”；日志定义后面跟 `{ ... }`；脚本块里是原始 shell 文本。

- 分派规则是 upstream 定的：`config.c` 里判断行首字符是否为 `/`、`"`、`'`、`~`，是则进 `parseGlobString` 读日志定义，否则当指令 key 处理。照这个规则写，才不会把顶层的 `compress` 当成日志路径。
- 日志定义可以跨行：`parseGlobString` 一直读到 `{` 为止，所以 `{` 可以在下一行。一行一条的写法是错的。
- 全局指令是 **顺序敏感** 的：man 页明确 “Global options do not affect preceding include directives”。
- 脚本块内不能用“括号计数”或“去注释”：`endscript` 必须独占一行，块内的 `#` 不是配置注释，块内的 `}` 也不是块结束。
- 指令与值之间 `=` 可选：`rotate 5`、`rotate=5`、`rotate = 5` 等价。
- 注释只在 **行首第一个非空白字符** 是 `#` 时生效，行尾 `#` 不是注释（对配置行无所谓，对脚本必须原样保留）。

### Q3：`include` 目录怎么读？采集侧最容易在哪一步造假数据？

简洁答案：按字母序读普通文件，跳过 taboo 扩展名；采集侧若不复制这套规则，会把“包升级残留”当成生效配置。

- 目录按字母序展开，跳过非普通文件（目录、管道等）。
- 跳过名字命中 **taboo 列表** 的文件。默认列表很长：`,v .bak .cfsaved .disabled .dpkg-bak .dpkg-new .dpkg-old .dpkg-dist .new .old .orig .pacnew .rpmnew .rpmorig .rpmsave .swp .ucf-new` 等等，还有结尾的 `~ `（备份文件）。
- `tabooext` 与 `taboopat` 可以改这个集合，`+` 前缀是追加而不是替换。
- 采集侧不做过滤的后果很具体：把 `xxx.conf.rpmnew` 也解析进来（内容往往不完整，直接报语法错），或者把一次 `apt/dnf` 升级报成“配置被篡改”。
- 反向也成立：`tabooext` 突然被改成追加某个后缀，基本不是运维手笔。

### Q4：为什么要区分 `prerotate` / `postrotate` / `firstaction` / `lastaction`？

简洁答案：四者的时机、次数、参数、失败传播都不同；这些差异直接决定“一次触发会执行几次脚本、脚本和哪个日志绑定”。

- `firstaction`：整组 pattern 轮转前跑一次；`lastaction`：整组结束后跑一次。
- `prerotate` / `postrotate`：默认 **每个文件** 轮转前后各跑一次（`nosharedscripts` 是默认）。
- 参数不同：`$1` 是日志绝对路径，`postrotate` 还有 `$2` 指向轮转后的文件；用了 `sharedscripts` 时只跑一次，`$1` 变成整条 pattern。
- 失败语义不同：`sharedscripts` 下脚本失败会让剩余动作全停；per-file 模式只影响该文件。
- 检测意义：`$1/$2` 是天然的归因字段，能把脚本和具体日志、具体业务绑定；`sharedscripts` 决定告警要不要按文件去重。

### Q5：`copytruncate`、`allowhardlink`、`shred` 这类指令被改，为什么更需要盯？

简洁答案：它们不引入新代码，但会 **破坏日志的可追溯性**；改动只有一行，比新增脚本安静得多。

- `copytruncate`：先拷贝再原地截断，路径和 inode 都不变。日志“突然归零”看起来和正常轮转一模一样，所有基于 inode 的检测都会失效。
- `allowhardlink` 默认是关闭的：带多重硬链接的文件不会被轮转。攻击者把目标日志做成硬链接，就能让这份日志永远不被搬走、不被压缩、不被删除。
- `shred`：删除前覆写，等于把轮转出的历史日志物理销毁，证据链直接断。
- 它们都属于“少人关注的指令翻转”，所以基线里除了脚本指纹，还要有 **危险指令集合** 的存在性检查。

### Q6：脚本基线怎么建才不会天天误报？为什么这里不能用“顺序无关摘要”？

简洁答案：按 `(pattern, phase)` 建 **脚本指纹**，而不是整文件 hash；对脚本内容必须字节敏感。

- 用整文件 hash 的后果：运维把 `rotate 5` 改成 `rotate 3`、`daily` 改成 `weekly`，全线告警。
- 用 `(pattern, phase) -> sha256(脚本正文)` 的效果：调参数不报，新增或改写脚本必报。
- 这里 **不能** 排序或去空白：脚本是要被 `/bin/sh` 执行的字节，缩进和换行都是语义。做“顺序无关摘要”的前提是数据本身无序（比如注册表键值对的集合），配置文件恰好相反。
- 再叠两个独立信号：**包归属**（`/etc/logrotate.d/*` 正常属于某个软件包，装出来的文件有包管理器记录）和 **文件权限**。man 页明确：配置组可写或其他可写时 logrotate 会拒绝读取；所以权限变宽要么是有人手改了，要么是攻击者在预置。

### Q7：怎么把“配置被改”和“真的被执行了”串成一条链？

简洁答案：三段对账 —— 写入事件、触发事件、脚本子进程；再用 `/var/lib/logrotate.status` 验证“这条配置到底轮转过没有”。

- 第一段：`/etc/logrotate.d` 的写入（fanotify / inotify / auditd watch），拿到写入进程、uid、目标文件。
- 第二段：`logrotate` 进程的启动（进程执行采集或 auditd `execve`），以及它的父链（`cron`、`run-parts`、`systemd`）。
- 第三段：`logrotate` 派生的子进程，重点是 `sh -c` 下的下载、解码、写 `/tmp`、加持久化。
- 状态对账：`/var/lib/logrotate.status` 记录每个日志的上次轮转时间。带脚本的条目在状态文件里 **完全没有任何记录**，说明这条配置要么路径写错、要么一直没轮到、要么状态文件被换过（攻击者用 `-s /tmp/x` 自定义状态文件手动触发时也不会写默认状态文件）。
- 两侧都要做：只做配置完整性会漏“改了但还没触发”，只做进程检测会漏“每天只跑一次的 root 脚本”。

### Q8：这个采集的代价怎么控？为什么要看 `ctime`？

简洁答案：触发粒度是天级，所以用 `stat` 做变更门限、只在变更时解析；`ctime` 必须有，因为保留 `mtime` 的改写骗得过 `mtime`。

- 变更判据用 `(dev, ino, size, mtime, ctime)`。`touch -r` 能把 `mtime` 改回去，但改不回 `ctime`。
- 监控点很少：`/etc/logrotate.conf` 加 `/etc/logrotate.d` 一个目录，目录级 inotify 就够，不需要递归。
- 没有 fanotify/inotify 权限时，降级成 10 分钟级轮询完全可接受 —— 因为攻击者要等下一个触发点才生效。
- `/var/lib/logrotate.status` **不能** 当变更信号：logrotate 每次运行都整体重写它，每天必然变化；只能当对账数据。
- 脚本块可能包含很长的 heredoc，单文件读取要设上限并标 `truncated`，否则一台机器上一个几百 MB 的怪配置就能把 Agent 拖死。

## Go 落地思路

目标：把一个目录变成“可对账的脚本清单”，再做三类比对（基线、危险指令、状态文件）。下面 6 段代码是同一个包里真实跑通的代码，import 省略。

### 1. 先把配置建模出来

`Entry` 只保留检测需要的东西：pattern、指令参数、四类脚本、来源行。`Config` 把全局指令和条目分开 —— 因为 `include` 是全局指令，必须在展开时用上。

```go
type Phase string

const (
	PhasePre   Phase = "prerotate"
	PhasePost  Phase = "postrotate"
	PhaseFirst Phase = "firstaction"
	PhaseLast  Phase = "lastaction"
)

var scriptKeywords = map[string]Phase{
	"prerotate":   PhasePre,
	"postrotate":  PhasePost,
	"firstaction": PhaseFirst,
	"lastaction":  PhaseLast,
}

type Directive struct {
	Name string
	Args []string
}

type Entry struct {
	Pattern []string
	Opts    map[string][]string
	Scripts map[Phase]string
	Source  string
}

type Config struct {
	Globals []Directive
	Entries []Entry
}
```

### 2. 解析主循环：跟着 upstream 的分派规则走

关键点只有三个：行首是路径字符才当日志定义、`{` 可以晚一行到、`endscript` 之前的一切原样进脚本缓冲区。

```go
func Parse(r io.Reader, source string) (*Config, error) {
	cfg := &Config{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	var (
		cur    *Entry
		hdr    []string
		phase  Phase
		script strings.Builder
		inBody bool
	)
	for line := 1; sc.Scan(); line++ {
		raw := sc.Text()
		trim := strings.TrimSpace(raw)
		if inBody {
			if trim == "endscript" {
				cur.Scripts[phase] = strings.TrimRight(script.String(), "\n")
				inBody = false
				script.Reset()
				continue
			}
			script.WriteString(raw + "\n")
			continue
		}
		if trim == "" || strings.HasPrefix(trim, "#") {
			continue
		}
		if strings.HasPrefix(trim, "}") {
			if cur == nil {
				return nil, fmt.Errorf("%s:%d 多余的右花括号", source, line)
			}
			cfg.Entries = append(cfg.Entries, *cur)
			cur = nil
			continue
		}
		if cur == nil {
			// 以路径字符开头的才是日志定义，upstream 也是这么分派的
			if strings.ContainsAny(trim[:1], "/\"'~") || (len(hdr) > 0 && strings.HasPrefix(trim, "{")) {
				if i := strings.IndexByte(trim, '{'); i >= 0 {
					hdr = append(hdr, splitArgs(trim[:i])...)
					cur = &Entry{Pattern: hdr, Opts: map[string][]string{}, Scripts: map[Phase]string{}, Source: fmt.Sprintf("%s:%d", source, line)}
					hdr = nil
					continue
				}
				hdr = append(hdr, splitArgs(trim)...)
				continue
			}
			name, args := splitDirective(splitArgs(trim))
			cfg.Globals = append(cfg.Globals, Directive{Name: name, Args: args})
			continue
		}
		fields := splitArgs(trim)
		if p, ok := scriptKeywords[fields[0]]; ok && len(fields) == 1 {
			phase, inBody = p, true
			continue
		}
		name, args := splitDirective(fields)
		cur.Opts[name] = args
	}
	switch {
	case sc.Err() != nil:
		return nil, sc.Err()
	case inBody:
		return nil, fmt.Errorf("%s: 脚本块缺少 endscript", source)
	case cur != nil:
		return nil, fmt.Errorf("%s: 日志块缺少右花括号", source)
	case len(hdr) > 0:
		return nil, fmt.Errorf("%s: 日志块缺少左花括号", source)
	}
	return cfg, nil
}
```

这里能看出两个容易写错的地方：一是把顶层 `compress` 当成 pattern，导致所有条目错位；二是脚本块里遇到 `}` 就提前结束。测试里专门放了一行 `if [ -f /run/x ]; then echo ok; fi # 行尾的 } 不是结构` 来守这条。

### 3. 参数切分：引号与 `=` 都要兼容

```go
func splitDirective(fields []string) (string, []string) {
	name, rest := fields[0], fields[1:]
	if i := strings.IndexByte(name, '='); i > 0 {
		return name[:i], append([]string{name[i+1:]}, rest...)
	}
	if len(rest) > 0 && rest[0] == "=" {
		return name, rest[1:]
	}
	return name, rest
}

func splitArgs(s string) []string {
	var (
		out   []string
		b     strings.Builder
		quote rune
	)
	flush := func() {
		if b.Len() > 0 {
			out = append(out, b.String())
			b.Reset()
		}
	}
	for _, r := range s {
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
			} else {
				b.WriteRune(r)
			}
		case r == 0x22 || r == 0x27:
			quote = r
		case r == ' ' || r == '\t':
			flush()
		default:
			b.WriteRune(r)
		}
	}
	flush()
	return out
}
```

`splitArgs` 要处理带空格的引号路径（`"/var/log/a b.log"`），`splitDirective` 把 `rotate=7` 和 `rotate = 7` 统一成 `name + args`。

### 4. include 展开与 taboo 过滤

```go
const defaultTaboo = ",v .bak .cfsaved .disabled .dpkg-bak .dpkg-del .dpkg-dist .dpkg-new .dpkg-old .dpkg-tmp .new .old .orig .pacnew .pacorig .pacsave .rhn-cfg-tmp-* .rpmnew .rpmorig .rpmsave .swp .ucf-dist .ucf-new .ucf-old ~"

func tabooList() []string { return strings.Fields(defaultTaboo) }

func isTaboo(name string, taboo []string) bool {
	for _, p := range taboo {
		if strings.HasSuffix(p, "*") {
			if strings.HasPrefix(name, strings.TrimSuffix(p, "*")) {
				return true
			}
			continue
		}
		if strings.HasSuffix(name, p) {
			return true
		}
	}
	return false
}

func Load(path string) (*Config, error) { return load(path, 0) }

func load(path string, depth int) (*Config, error) {
	if depth > 8 {
		return nil, fmt.Errorf("include 嵌套过深: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	cfg, err := Parse(f, path)
	if err != nil {
		return nil, err
	}
	out := &Config{Globals: cfg.Globals}
	for _, g := range cfg.Globals {
		if g.Name != "include" {
			continue
		}
		for _, arg := range g.Args {
			entries, err := loadInclude(arg, depth+1)
			if err != nil {
				return nil, err
			}
			out.Entries = append(out.Entries, entries...)
		}
	}
	out.Entries = append(out.Entries, cfg.Entries...)
	return out, nil
}

func loadInclude(arg string, depth int) ([]Entry, error) {
	info, err := os.Stat(arg)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		cfg, err := load(arg, depth)
		if err != nil {
			return nil, err
		}
		return cfg.Entries, nil
	}
	items, err := os.ReadDir(arg)
	if err != nil {
		return nil, err
	}
	var out []Entry
	for _, item := range items {
		if !item.Type().IsRegular() || isTaboo(item.Name(), tabooList()) {
			continue
		}
		cfg, err := load(filepath.Join(arg, item.Name()), depth+1)
		if err != nil {
			return nil, err
		}
		out = append(out, cfg.Entries...)
	}
	return out, nil
}
```

两个细节值得在面试里讲：`os.ReadDir` 本身已按名字排序，别再排一次；taboo 判定要支持两种形式 —— 纯后缀（`.rpmnew`、`~`）和通配（`.rhn-cfg-tmp-*`）。

### 5. 脚本指纹 + 三类发现

```go
func (c *Config) Fingerprints() map[string]string {
	fp := make(map[string]string, len(c.Entries))
	for _, e := range c.Entries {
		key := strings.Join(e.Pattern, " ")
		for p, body := range e.Scripts {
			sum := sha256.Sum256([]byte(body))
			fp[key+"|"+string(p)] = hex.EncodeToString(sum[:8])
		}
	}
	return fp
}

type Finding struct {
	Rule     string
	Key      string
	Severity string
	Detail   string
}

var riskyOpts = []string{"copytruncate", "allowhardlink", "shred"}

func Audit(cfg *Config, base map[string]string) []Finding {
	var out []Finding
	cur := cfg.Fingerprints()
	for k, v := range cur {
		old, ok := base[k]
		switch {
		case !ok:
			out = append(out, Finding{Rule: "script_new", Key: k, Severity: "high", Detail: "基线里没有这段轮转脚本"})
		case old != v:
			out = append(out, Finding{Rule: "script_changed", Key: k, Severity: "high", Detail: old + " -> " + v})
		}
	}
	for k := range base {
		if _, ok := cur[k]; !ok {
			out = append(out, Finding{Rule: "script_removed", Key: k, Severity: "low", Detail: "脚本从配置里消失，可能是清理痕迹"})
		}
	}
	for _, e := range cfg.Entries {
		key := strings.Join(e.Pattern, " ")
		for _, name := range riskyOpts {
			if _, ok := e.Opts[name]; ok {
				out = append(out, Finding{Rule: "risky_option", Key: key + "|" + name, Severity: "medium", Detail: "削弱日志可追溯性的指令"})
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func PermFinding(path string) (Finding, bool) {
	info, err := os.Stat(path)
	if err != nil {
		return Finding{}, false
	}
	if info.Mode().Perm()&0o022 != 0 {
		return Finding{Rule: "config_writable", Key: path, Severity: "high", Detail: "组或其他用户可写，logrotate 会拒绝读取该配置"}, true
	}
	return Finding{}, false
}
```

`Fingerprints` 的 key 是 `pattern|phase`，value 是脚本正文的 sha256。`Audit` 只报“新增/改写/删除脚本”和“危险指令存在”，参数类改动一律不报 —— 这就是降噪的全部秘诀。指纹截成 8 字节只是为了索引短，不是安全强度。

### 6. 状态文件对账

```go
func ParseStatus(r io.Reader) (map[string]time.Time, error) {
	out := map[string]time.Time{}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "logrotate state") {
			continue
		}
		end := strings.LastIndexByte(line, 0x22)
		if !strings.HasPrefix(line, "\"") || end < 1 {
			continue
		}
		t, err := time.ParseInLocation("2006-1-2-15:4:5", strings.TrimSpace(line[end+1:]), time.Local)
		if err != nil {
			continue
		}
		out[line[1:end]] = t
	}
	return out, sc.Err()
}

func Reconcile(cfg *Config, status map[string]time.Time, now time.Time) []Finding {
	var out []Finding
	for _, e := range cfg.Entries {
		if len(e.Scripts) == 0 {
			continue
		}
		hit := false
		for p := range status {
			for _, pat := range e.Pattern {
				if ok, _ := filepath.Match(pat, p); ok {
					hit = true
				}
			}
		}
		if !hit {
			out = append(out, Finding{Rule: "script_never_rotated", Key: strings.Join(e.Pattern, " "), Severity: "medium", Detail: "带脚本的条目在状态文件里没有任何轮转记录"})
		}
	}
	for p, t := range status {
		if t.After(now) {
			out = append(out, Finding{Rule: "status_future", Key: p, Severity: "medium", Detail: "状态文件里的轮转时间在未来"})
		}
	}
	return out
}
```

`ParseStatus` 有个隐蔽的坑：状态文件里的时间是 **不补零** 的（`2027-1-2-3:5:1`），用 `2006-01-02 15:04:05` 解析会全部失败，必须用 `2006-1-2-15:4:5`。另一条规则是“带脚本却从未轮转过”和“轮转时间在未来”，前者是配置写好没生效，后者多半是改过系统时间或伪造过状态文件。

## 学习要点

- 检测一个“root 执行点”，先看它由谁触发：`logrotate` 的触发者是 `cron.daily` / `logrotate.timer`，所以配置本身就是攻击面。
- 解析器要跟 upstream 一致，而不是跟在别的服务后面猜：本文的路径字符分派、taboo 列表、`{` 可跨行，都是从 `config.c` 与 man 页核对的。
- 脚本块是原始字节，不做任何归一化；基线按 `(pattern, phase)` 切片，参数变化不告警。
- 危险指令（`copytruncate` / `allowhardlink` / `shred`）和权限变宽，要当作和“新脚本”同级的信号。
- 变更门限用 `(dev, ino, size, mtime, ctime)`；`status` 文件只能对账，不能当信号。
- 这类“低频 root 执行”必须三侧对账：配置、触发、子进程，缺一侧就漏。

## 小练习

1. 给 `Audit` 加一条规则：同一条 `pattern` 在两个不同文件里重复定义（upstream 会用后出现的覆盖前一个），输出 `duplicate_pattern`。
2. 把 `Parse` 改成返回每个脚本的起始行号，用来在告警里直接给出 `/etc/logrotate.d/xxx.conf:12`。
3. 写一个 `DiffEntries(base, cur *Config) []Finding`，报“某个日志的 `rotate` 次数被调小”这种低危但要留痕的变化，注意別把所有参数变化都报出来。
4. 给 `Reconcile` 加一条：带脚本的条目已经在状态文件里记录，但它的日志文件 `mtime` 早于记录时间（说明日志被换过）。
5. 拿一台真实 Linux 机器，用 `logrotate -d -f` 跑一遍自制配置，把你的解析结果和 `-d` 输出里的文件列表对一遍。
6. 设计一条规则：`logrotate` 进程的父链不是 `cron`/`systemd`，而是 `sshd -> bash`（说明有人在会话里手动 `-f` 触发）。

## 边界与验证说明

- 语法语义来源：`logrotate(8)` man 页（3.22.0）与 upstream `config.c`，本轮已实际拉取核对，包括脚本以调用者身份执行、`include` 的 taboo 与字母序、`nosharedscripts` 默认值、`copytruncate` 的原地截断语义。
- 代码验证：同目录下 `logcfg.go` + `logcfg_test.go` 在 go1.27 上用 `gofmt -l`（无输出）、`go vet`、`go test -count=1` 全部通过，7 个用例覆盖：多 pattern 块与脚本块保留、缺 `endscript` / 缺右括号 / 缺左括号三种报错、引号路径切分、`include` 跳过 `.rpmnew` 与目录且按字母序、脚本新增与 `copytruncate` 告警且 `rotate` 变化不告警、权限 `0666` 命中、不补零时间解析与 `script_never_rotated` / `status_future`。
- 未验证：没有在真实 Linux 主机上装 logrotate 跑过完整一轮（本文开发环境是 macOS），`/var/lib/logrotate.status` 的测试数据是手工构造的；`logrotate.service` 的 `ProtectSystem=full` 对采集路径的影响未实测；没有核对发行版（Debian/RHEL）自带 `/etc/logrotate.d` 的具体内容差异。
- 已知取舍：`Fingerprints` 用 `pattern|phase` 做 key，同一 pattern 在多个文件里重复定义时会碰撞，检测只看“这一段脚本变了没有”，不区分来源文件；要精确归因就改用 `Source + phase`。
