---
title: Go 主机安全面试：Linux XDG Autostart 自启动项与 systemd 用户级服务持久化检测
date: 2026-12-27 09:20:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- linux
- persistence
- xdg
- systemd
---

# Go 主机安全面试：Linux XDG Autostart 自启动项与 systemd 用户级服务持久化检测

Linux 桌面上有一类"不注册服务、不改 rc 文件、也不写 crontab"的持久化：把一个 `.desktop` 文件丢进 `~/.config/autostart/`，下次登录时它就被自动拉起；再配合 `Hidden=true`、`NoDisplay=true` 这类键，条目在菜单里完全看不见。MITRE ATT&CK 把这条路径单列为 **T1547.013 XDG Autostart Entries**，并特别指出攻击者常常把它和 Masquerading（伪装成正常程序）组合使用。这类持久化对 Go 主机安全/EDR 研发的价值在于：**它不触发任何内核态事件，只会在一次"用户登录"这个低频动作上突然生效**，如果 Agent 只盯着 exec/execve 事件流，很容易只看到"某个可疑程序被启动了"，却说不清它是被谁拉起来的。

这组题目面向 Go 语言的主机安全/EDR 研发岗位，重点不是复现攻击，而是：**怎么按规范解析 `.desktop`、怎么按规范算出"这条到底会不会被执行"、怎么把静态条目和运行时进程关联起来、怎么在成千上万条合法自启动条目里把噪声压下去**。文中引用的条款均对照 Desktop Entry Specification 1.5、Desktop Application Autostart Specification 0.5 与 systemd 官方手册（systemd 263）。

## 岗位场景

某客户是"研发桌面 + CI Runner"混合环境：几千台 Linux 主机上跑着 GNOME/KDE 桌面，业务要求用户登录后自动拉起一堆内部客户端（打印、托盘、同步、监控 Agent）。安全团队的要求很具体：

1. 任何**用户家目录里新出现的 `.desktop` 自启动项**，都要能被采集并给出证据；
2. 客户明确点名一类绕过方式："把系统里那个安全组件的同名 `.desktop` 在用户目录里写一份 `Hidden=true`，让它不启动"——这类**降级型**行为要单独识别，不能混在"新增条目"里；
3. 用户级 systemd 服务 + `loginctl enable-linger`（用户登出后仍常驻）也要纳入检测；
4. 误报预算很紧：发行版自带的自启动条目有上百条，CI Runner 镜像里更多。

你是负责这块的 Go 研发，要和检测规则同学一起把"自启动面"做成一个**可周期性扫描、可做快照对比、可与进程事件关联**的能力。

## 高频面试题与通俗答案

### 1. Linux 上"用户登录即执行"的入口有哪些？XDG Autostart 目录具体在哪？

按 Autostart Specification 0.5，Autostart 目录是 `$XDG_CONFIG_DIRS/autostart`（未设置时默认 `/etc/xdg/autostart`），用户级则是 `$XDG_CONFIG_HOME/autostart`（默认 `~/.config/autostart`）。规范里最关键的一句是：**同名文件只以"最重要的目录"为准**——`~/.config/autostart/foo.desktop` 会覆盖 `/etc/xdg/autostart/foo.desktop`。

除了 XDG Autostart，同族入口还有：systemd 用户级单元（`~/.config/systemd/user/*.service`）、`cron`/`at`、`~/.bashrc`/`~/.profile`、D-Bus 激活（`.service` 文件 + `DBusActivatable=true`）、udev 规则、GNOME/KDE 扩展等。面试时把"自启动"限定在桌面环境登录路径上，回答 XDG Autostart + systemd user unit 两条主线即可，其余作为相关面提一句。

### 2. `.desktop` 文件的格式规范是什么？写解析器要注意什么？

Desktop Entry Specification 1.5 的硬性要求不多，但每一条都容易被忽略：

- 文件是 UTF-8，行分隔；`#` 开头是注释，空行忽略；
- 必须有一个 `[Desktop Entry]` 组，其它组（如 `[Desktop Action Foo]`）可有可无；
- 条目是 `key=value`，等号两侧空格忽略；键名只允许 `A-Za-z0-9-`；**大小写敏感**（`Name` 与 `NAME` 不是一回事）；
- 键可以带 locale 后缀（`Name[zh_CN]`），同一键在不同 locale 下取值不同；
- 值有类型（string / localestring / boolean / string(s) / iconstring / numeric），布尔值是字面量 `true`/`false`；
- 规范还要求实现**不得丢弃自己不认识的字段**，重写文件时必须保留。

Go 落地要点：**不要拿 `ini` 库直接套**。Desktop Entry 不是标准 INI（键名不允许 `_`、有 locale 后缀键、有"每组键不能重复"等额外约束），硬套 INI 会把 `Name[zh_CN]` 当成非法键丢掉。更稳的做法是手写一个 40 行的解析器，并且**把未知键原样存进 `Extra` 字段**——取证时未识别键往往就是攻击者自己加的扩展键。

```go
// DesktopEntry 是 .desktop 文件 [Desktop Entry] 组里检测需要的字段。
type DesktopEntry struct {
	Path            string
	Type            string
	Name            string
	Exec            string
	TryExec         string
	Hidden          bool
	NoDisplay       bool
	OnlyShowIn      []string
	NotShowIn       []string
	DBusActivatable bool
	Extra           map[string]string // 未知键原样保留，取证时用
}

// ParseDesktopEntry 按 Desktop Entry Specification 1.5 解析 .desktop：
// UTF-8、行分隔、'#' 注释、[Desktop Entry] 组、key=value、键名只允许 A-Za-z0-9-、大小写敏感。
func ParseDesktopEntry(path string, r io.Reader) (DesktopEntry, error) {
	entry := DesktopEntry{Path: path, Extra: map[string]string{}}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 4096), 64*1024)
	inGroup := false
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			inGroup = strings.TrimSpace(line[1:len(line)-1]) == "Desktop Entry"
			continue
		}
		idx := strings.Index(line, "=")
		if idx <= 0 || !inGroup {
			continue
		}
		key := strings.TrimSpace(line[:idx])
		value := strings.TrimSpace(line[idx+1:])
		if strings.ContainsAny(key, "[]") {
			continue // 带 locale 后缀的键(Name[zh_CN])不是判定关心的字段
		}
		switch key {
		case "Type":
			entry.Type = value
		case "Name":
			entry.Name = value
		case "Exec":
			entry.Exec = value
		case "TryExec":
			entry.TryExec = value
		case "Hidden":
			entry.Hidden = value == "true"
		case "NoDisplay":
			entry.NoDisplay = value == "true"
		case "DBusActivatable":
			entry.DBusActivatable = value == "true"
		case "OnlyShowIn":
			entry.OnlyShowIn = strings.Fields(value)
		case "NotShowIn":
			entry.NotShowIn = strings.Fields(value)
		default:
			entry.Extra[key] = value
		}
	}
	if err := sc.Err(); err != nil {
		return entry, err
	}
	if entry.Type == "" {
		return entry, fmt.Errorf("%s: missing Type key", path)
	}
	return entry, nil
}
```

### 3. 目录优先级这条规则带来了什么攻击面？

三个具体后果：

1. **遮蔽（shadowing）**：攻击者在用户目录放一个与系统条目同名的 `.desktop`，按规范用户那份生效，系统那份被忽略——等于劫持了一个合法应用的启动行为。
2. **静默禁用**：用户目录里放同名 + `Hidden=true` 的条目，按规范**整条被忽略，并且连带压制其它目录里的同名条目**，等于把某个安全/运维组件的自启动关掉，而且用户看不到任何痕迹。
3. **反向利用（需要 root）**：系统级目录写入同名条目压制用户级条目。

因此采集侧不能只报"某目录新增了一个文件"，而要按**文件 basename 跨目录对账**，把"新增 / 遮蔽系统条目 / 禁用系统条目 / 被遮蔽"四种关系分别输出成不同事件。

### 4. `Exec` 字段怎么解析？有哪些坑？

规范第 7 节（Exec key）把规则写得很细：

- 参数用空格分隔；参数含保留字符（空格、制表符、`"`、`'`、`\`、`>`、`<`、`~`、`|`、`&`、`;`、`$`、`*`、`?`、`#`、`(`、`)`、`` ` ``）时必须用双引号整体包裹；
- 双引号内要转义 `"`、`` ` ``、`$`、`\`；且**字符串值的反斜杠转义规则先于引用规则**（要表示一个字面反斜杠需要写四个反斜杠）；
- field code：`%f %F %u %U %i %c %k`（`%d %D %n %N %v %m` 已废弃），`%%` 表示字面 `%`；一条命令行里 `%f/%u/%F/%U` 最多出现一个；**field code 不得出现在引号内部**；
- 规范顺序是：先解除引用（undo quoting），再展开 field code；
- **出现规范未定义的 field code，整条命令行非法，实现必须拒绝处理**。

Go 落地要点：不能用 `strings.Fields`（会拆散引号里的空格），也不要用 shell 解析（`.desktop` 的引号规则和 shell 不一样）。要自己写 tokenizer：按引号与反斜杠切分 → 解除引用 → 移除 field code。最后那条"未定义 field code 即非法"对检测特别有用：**非法 field code 是很强的可疑信号**，正常软件不会写出规范之外的 `%x`。

```go
// ParseExec 按 Desktop Entry Specification 1.5 第 7 节切分 Exec：
// 先按引号/转义切分并解除引用，再移除 field code。
func ParseExec(execLine string) ([]string, error) {
	tokens, err := tokenizeExec(execLine)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(tokens))
	for _, tok := range tokens {
		tok, err = stripFieldCodes(tok)
		if err != nil {
			return nil, err
		}
		out = append(out, tok)
	}
	return out, nil
}

// tokenizeExec 按双引号与反斜杠切分参数，并解除引用。
func tokenizeExec(s string) ([]string, error) {
	var tokens []string
	var cur strings.Builder
	inQuotes, started := false, false
	flush := func() {
		if started {
			tokens = append(tokens, cur.String())
			cur.Reset()
			started = false
		}
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '"':
			inQuotes = !inQuotes
			started = true
		case c == '\\' && i+1 < len(s):
			next := s[i+1]
			if inQuotes && (next == '"' || next == '`' || next == '$' || next == '\\') {
				cur.WriteByte(next)
				i++
			} else {
				cur.WriteByte(c)
			}
			started = true
		case !inQuotes && (c == ' ' || c == '\t'):
			flush()
		default:
			cur.WriteByte(c)
			started = true
		}
	}
	if inQuotes {
		return nil, fmt.Errorf("unbalanced quote in Exec: %s", s)
	}
	flush()
	return tokens, nil
}

// stripFieldCodes 移除 field code：%% 是字面 %；规范未定义的 field code 会让整条命令非法。
func stripFieldCodes(arg string) (string, error) {
	var b strings.Builder
	for i := 0; i < len(arg); i++ {
		if arg[i] != '%' {
			b.WriteByte(arg[i])
			continue
		}
		if i+1 >= len(arg) {
			return "", fmt.Errorf("dangling %% in Exec")
		}
		i++
		switch arg[i] {
		case '%':
			b.WriteByte('%')
		case 'f', 'F', 'u', 'U', 'i', 'c', 'k':
			// 展开成文件名/图标名等参数，检测只需要可执行路径，这里直接丢弃。
		case 'd', 'D', 'n', 'N', 'v', 'm':
			// 规范里已废弃的 field code：移除并忽略。
		default:
			return "", fmt.Errorf("undefined field code %%%c", arg[i])
		}
	}
	return b.String(), nil
}
```

### 5. `Hidden` / `NoDisplay` / `OnlyShowIn` / `NotShowIn` / `TryExec` / `DBusActivatable` 分别是什么语义？

- `Hidden=true`：该条目被忽略，等价于文件不存在；在 autostart 目录里还会连带压制其它目录的同名条目（见第 3 题）。
- `NoDisplay=true`：**只是不显示在菜单里，完全不影响 autostart**。这是最常见的误判点——很多"这个条目在菜单里看不到，说明它不执行"的推理是错的。
- `OnlyShowIn=` / `NotShowIn=`：按 `$XDG_CURRENT_DESKTOP`（冒号分隔的桌面环境列表）匹配；两者只能出现其一。
- `TryExec=`：非空且在 `$PATH` 里找不到对应可执行程序时，该条目**不 autostart**。攻击者会把 `TryExec` 指到一个确实存在的路径来"过门"。
- `DBusActivatable=true`：实现应当**忽略 `Exec`，改为发送 D-Bus 消息启动**。这意味着 `Exec` 字段可能完全是幌子，真正的启动路径在 D-Bus 侧。

Go 落地要点：**采集侧要算"有效自启动集合"，而不是"目录里有哪些文件"**。也就是：先按目录优先级选赢家，再依次套 `Hidden` → `OnlyShowIn/NotShowIn` → `TryExec` 的判定，得到"这条会不会被拉起 + 为什么不会"。同时把"被 `Hidden` 压制"的关系统一保留下来，作为独立的降级信号。

```go
// AutostartCandidate 是 autostart 目录里的一个 .desktop 文件。
type AutostartCandidate struct {
	Path  string
	Entry DesktopEntry
}

// Decision 是求值结果：这条条目到底会不会被自动拉起。
type Decision struct {
	Path      string
	Autostart bool
	Reason    string   // hidden / onlyshowin / notshowin / tryexec / ok
	Shadowed  []string // 被本条目的 Hidden=true 压制的其它目录同名文件
}

// EffectiveAutostart 按 Autostart Specification 0.5 求值。
// candidates 必须按"目录重要度"从高到低排序（用户目录 > 系统目录）。
func EffectiveAutostart(cands []AutostartCandidate, currentDesktop string, tryExecOK func(string) bool) []Decision {
	winner := map[string]AutostartCandidate{}
	shadowed := map[string][]string{}
	var order []string
	for _, c := range cands {
		base := filepath.Base(c.Path)
		if _, ok := winner[base]; !ok {
			winner[base] = c
			order = append(order, base)
			continue
		}
		// 同名文件：只有最重要目录的那份生效。
		shadowed[base] = append(shadowed[base], c.Path)
	}
	out := make([]Decision, 0, len(order))
	for _, base := range order {
		c := winner[base]
		d := Decision{Path: c.Path}
		switch {
		case c.Entry.Hidden:
			// Hidden=true：整条被忽略，并连带压制其它目录的同名条目。
			d.Reason = "hidden"
			d.Shadowed = shadowed[base]
		case len(c.Entry.OnlyShowIn) > 0 && !matchesDesktop(c.Entry.OnlyShowIn, currentDesktop):
			d.Reason = "onlyshowin"
		case len(c.Entry.NotShowIn) > 0 && matchesDesktop(c.Entry.NotShowIn, currentDesktop):
			d.Reason = "notshowin"
		case c.Entry.TryExec != "" && !tryExecOK(c.Entry.TryExec):
			d.Reason = "tryexec"
		default:
			d.Autostart = true
			d.Reason = "ok"
		}
		out = append(out, d)
	}
	return out
}

// matchesDesktop 按 $XDG_CURRENT_DESKTOP（冒号分隔的桌面环境列表）匹配。
func matchesDesktop(list []string, currentDesktop string) bool {
	for _, d := range strings.Split(currentDesktop, ":") {
		for _, want := range list {
			if d == want {
				return true
			}
		}
	}
	return false
}
```

### 6. Go Agent 怎么采集这类文件的创建/修改？选型和边界分别是什么？

现实里没有单一最优解，主流是"事件触发 + 周期扫描"双轨：

- **inotify**：对 `~/.config/autostart`、`/etc/xdg/autostart`、`~/.config/systemd/user` 等目录加 watch，能拿到 `IN_CREATE`/`IN_CLOSE_WRITE`/`IN_MOVED_TO`，实现简单。边界：`inotify` watch 数量有上限、目录被删除重建后 watch 会丢（需要重新挂 watch）、用户的家目录可能被加密/挂载延迟出现。
- **fanotify**：能拿到更细的写事件并回读文件内容，但需要较高权限，且目标发行版/文件系统（overlayfs、NFS）支持程度要实测。
- **auditd**：`-w 目录 -p wa` 这种目录级 watch 粒度太粗、拿不到文件内容，只能当"有变化"的提示。
- **周期扫描**：这是**基线**的主要来源。真正决定"这条是不是新东西"的，是和上一次快照做差异，而不是事件本身。

Go 落地要点：Agent 一般以 root 运行，可以遍历所有用户家目录；但要注意**不要把"用户家目录很多"变成一次全量深扫**——按目录枚举 + 单层读取 + 限长读取（`.desktop` 本来就很小），并把扫描做成可中断、可分片的周期性任务。

### 7. 怎么判断一条 `.desktop` 是恶意的？

不要靠单条特征拍板，用组合判据：

1. **来源**：文件是否属于某个已安装包（`rpm -qf` / `dpkg -S`）？"不属于任何包 + 出现在用户家目录 + 刚写入"权重最高。
2. **`Exec` 目标**：指向 `/tmp`、`/var/tmp`、`/dev/shm`、`~/.cache`、用户家目录下的可执行文件，或者 `sh -c 'curl … | bash'` 这类下载执行链。
3. **文件属主与权限**：属主既不是 root 也不是该条目所在目录的属主；权限 777/world-writable。
4. **时间对齐**：是否落在一次用户登录（session 创建）前后的短窗口内。
5. **静默伪装**：`NoDisplay=true` + 名字模仿正常组件（T1547.013 明确提到与 Masquerading 组合）。
6. **遮蔽关系**：与系统条目同名 → 劫持或降级。

Go 落地要点：证据分层上报——**文件属性（路径/属主/权限/时间/大小）+ 解析结果（Exec/字段码/可见性）+ 包归属 + 关联进程**，让客户能自己判断，而不是只给一个"恶意"标签。

### 8. 怎么和运行时关联，确认"这条自启动项到底跑没跑"？

静态条目本身只能证明"存在一个会被执行的配置"。要证明"被执行了"，需要和进程事件对齐：

1. 采集 exec/execve 事件（eBPF 或 fanotify 侧），拿到可执行路径、argv、pid、会话/审计 session id；
2. 把 `Exec` 解析出的可执行路径（`argv[0]`，注意可能只是名字，需要按 `$PATH` 展开）与 exec 事件匹配；
3. 用**登录事件时间**做窗口约束：登录后短窗口内出现的 exec，才可能是 autostart 拉起的；
4. 反向也要做：**登录后出现、但任何 `.desktop`/unit 都解释不了的 exec**，本身就是一个"无来源启动进程"信号——很多恶意持久化根本不走 `.desktop`。

Go 落地要点：归因要考虑 `DBusActivatable=true` 的例外——它的启动发生在 D-Bus 侧而不是 exec 侧，需要和 D-Bus 消息采集联动，否则会出现"有条目但没有对应 exec"的解释不了的现象。

### 9. systemd 用户级服务和 linger 怎么查？为什么它比 `.desktop` 更值得优先做？

systemd 的**用户级单元搜索路径**（systemd.unit(5)）包括：`~/.config/systemd/user`、`/etc/xdg/systemd/user`（即 `$XDG_CONFIG_DIRS/systemd/user`）、`/etc/systemd/user`、`$XDG_RUNTIME_DIR/systemd/user`、`/run/systemd/user`、`~/.local/share/systemd/user`、`/usr/local/lib/systemd/user`、`/usr/lib/systemd/user` 等；实际路径用 `systemd-analyze --user unit-paths` 查，别硬编码。

两个关键机制：

- `systemctl --user enable` 会创建 `~/.config/systemd/user/default.target.wants/<unit>` 软链，**软链才是"开机/登录就拉起"的开关**，只看单元文件会误判。
- `loginctl enable-linger <user>` 会让该用户的 user manager **在开机时被拉起并在登出后保留**，于是"用户根本没登录也能跑长驻服务"。用 `loginctl show-user <user> --property=Linger` 读状态；磁盘上一般也会留下 `/var/lib/systemd/linger/<uid>` 之类的标记（具体路径随版本/发行版变化，Agent 侧建议实测或直接用 D-Bus 属性）。

为什么优先级更高：`.desktop` 只在"人真的登录了桌面"时生效，而且用户可以在登录前看到可疑条目；systemd user unit + linger 是**开机即生效、人未登录也生效**，而且单元文件里还有 `ExecStart=`、drop-in（`foo.service.d/*.conf`）、`.wants/` 软链三层可篡改点。

Go 落地要点：单元文件是 ini 风格（`[Unit]`/`[Service]`/`[Install]` 分组），解析逻辑和 `.desktop` 不同，别复用同一个解析器；但"快照 diff + 包归属 + 关联进程"的判定框架可以共用。

```go
// UnitFacts 是一个用户级 systemd 单元的关键事实。
type UnitFacts struct {
	Path      string
	ExecStart string
	Enabled   bool // 是否被 default.target.wants/ 软链引用(真正会拉起)
	Linger    bool // 该用户是否开了 linger(登出后仍常驻)
}

// ReadUnitFacts 读 ExecStart，并检查 default.target.wants/ 里有没有指向它的软链。
// linger 建议用 loginctl show-user <u> --property=Linger 取值。
func ReadUnitFacts(path, wantsDir string, linger bool) UnitFacts {
	facts := UnitFacts{Path: path, Linger: linger}
	data, err := os.ReadFile(path)
	if err != nil {
		return facts
	}
	sc := bufio.NewScanner(strings.NewReader(string(data)))
	section := ""
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.Trim(line, "[]")
			continue
		}
		if section != "Service" {
			continue
		}
		if strings.HasPrefix(line, "ExecStart=") {
			facts.ExecStart = strings.TrimSpace(strings.TrimPrefix(line, "ExecStart="))
		}
	}
	if _, err := os.Readlink(filepath.Join(wantsDir, filepath.Base(path))); err == nil {
		facts.Enabled = true
	}
	return facts
}
```

### 10. 误报怎么压下去？

发行版自带的自启动条目、输入法、打印、托盘、CI 镜像里的自研客户端，加起来轻松上百条。降噪手段：

- **基线快照**：首次全量入库，之后只上报四类变化——新增条目、消失条目、`Exec` 变更、属主/权限变更；
- **包归属**：能被 `rpm/dpkg` 认领的文件默认视为可信，除非其 `Exec` 被改写；
- **可信路径**：`/usr/bin`、`/usr/libexec` 下由包管理的可执行文件给低权重，用户家目录下的可执行文件给高权重；
- **用户维度基线**：同一个用户在基线里已存在的条目不再重复报；
- **严重度分层**："改写 `Exec`" / "禁用系统条目" / "指向用户家目录可执行" → 高；"新增一个看起来正常的条目" → 低。

Go 落地要点：把"有效自启动集合"做成**幂等的快照**，采集端只负责生成快照，判定端只负责 diff。这样规则可以热更新，也便于客户侧回放历史快照做复盘。

## Go 落地思路

把"自启动面"拆成三层，每层都可独立测试：

```text
扫描层：枚举候选目录 -> 读文件 -> 产出 RawEntry（路径、目录、属主、时间、内容）
  ↓
求值层：按规范算 EffectiveSet（是否执行/为什么/压制了谁）
  ↓
关联层：EffectiveSet + 进程事件 + 登录事件 + 包归属 -> 告警
```

扫描层是幂等的、可分片的；求值层是纯函数，最好写表驱动测试（Hidden/TryExec/OnlyShowIn 各一组）；关联层消费快照差异与进程流。**不要把"读文件"和"判恶意"写在一个函数里**——前者是采集，后者是策略，中间用结构体隔开，规则才能热更新。

统一模型也很重要：`.desktop`、systemd user unit、cron、shell rc 最终都映射成同一种"持久化条目"（触发时机 / 目标程序 / 属主 / 可见性 / 静默程度），共用一套基线、降噪和证据模型，新增来源类型时不用重写判定逻辑。

## 学习要点/知识点

- Desktop Entry Specification 1.5：文件格式、`[Desktop Entry]` 组、大小写敏感、locale 后缀键、保留字符与引用规则、field code 与"未定义 field code 即非法"。
- Desktop Application Autostart Specification 0.5：autostart 目录定义、"最重要目录胜出"、`Hidden` 的连带压制语义、`TryExec` 门控。
- MITRE ATT&CK **T1547.013**：XDG Autostart Entries，以及它与 Masquerading 的组合用法。
- systemd：用户级单元搜索路径、`.wants/` 软链启用语义、drop-in `*.service.d/*.conf`、mask（软链到 `/dev/null`）、`loginctl enable-linger` 的"开机拉起 + 登出保留"语义、`systemd-analyze --user unit-paths`。
- 检测范式：**规范驱动的解析 + 有效集合求值 + 快照 diff + 进程/登录关联 + 包归属降噪**。
- 常见误区：`NoDisplay` 不等于不执行；同名遮蔽与 `Hidden` 压制是两类不同的降级；`.desktop` 只是入口之一，systemd user unit + linger 优先级更高。

## 小练习/复盘题

1. 用户目录下出现 `foo.desktop`（`Hidden=true`），系统目录里本来有 `foo.desktop`。你的采集结果里，这应该被表达成"新增条目"还是"禁用了系统条目"？如果系统那条本来就在基线里，快照 diff 要怎么表达这个关系才能让客户一眼看懂？
2. 写一个符合规范的 `Exec` tokenizer：处理双引号、`\` 转义、`%%`、以及 `%f/%F/%u/%U/%i/%c/%k`；遇到未定义 field code 时返回错误而不是忽略——这个错误在检测里应该判成什么级别？
3. `DBusActivatable=true` 的条目，`Exec` 字段写的是假命令。要让"归因到具体条目"成立，你的采集链路还需要接哪一个数据源？如果这条走的是 D-Bus 激活，exec 侧会看到什么？
4. 客户说"我们没装过这个 `.desktop`"，请给出可交付的取证链：至少四个证据点，以及每个证据点能证明什么、不能证明什么。
5. CI Runner 镜像每次构建都会重新生成一批自启动条目，快照 diff 天天报。怎么做既不放弃检测，又不让客户每天收到几十条告警？
