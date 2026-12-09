---
title: "Go 主机安全面试：Windows 文件系统 ACL 弱化与 SDDL 权限篡改检测"
date: 2026-12-09 10:30:00
categories:
- Interview
tags:
- go
- interview
- security
- edr
- hids
- windows
- acl
- sddl
- privilege-escalation
- detection
---

# Go 主机安全面试：Windows 文件系统 ACL 弱化与 SDDL 权限篡改检测

前面写过 UAC 绕过、Exploit Protection 降级、Print Spooler 驱动滥用等 Windows 提权题。这类题有个共同特点：**攻击者不一定去攻内核，而是去改"谁能写哪里"**。Windows 文件系统的 ACL（访问控制列表）就是这条路上的核心机制，也是 EDR 里最容易被忽略的一类证据。

面试官通常会这样问：攻击者用 `icacls` 把某个目录改成"所有人完全控制"，EDR 怎么发现？谁改的、改成了什么样、这个改动意味着什么？DACL 的求值规则到底是"拒绝优先"还是"顺序优先"？SDDL 字符串怎么解析？为什么"权限变宽了"比"有人执行了可疑程序"更值得优先告警？

这类题考的不是某个 API，而是**对 Windows 权限模型的推理能力**：ACE 的结构与求值顺序、继承带来的连锁影响、基线差分怎么算、误报怎么压、以及怎么在纯逻辑层与平台 I/O 层之间切分。

## 岗位场景

```text
Windows 主机（普通用户 + 管理员组账号）
  -> 采集：安全描述符变更事件（SACL 审计 4670 / 4656 中的 WRITE_DAC、WRITE_OWNER）、
           受监控路径的 SDDL 快照（owner / DACL / SACL）
  -> 标准化：路径归一化、SID 展开（WD -> S-1-1-0）、ACE 列表
  -> 判定：基线差集（新增加的放行 ACE、被删掉的拒绝 ACE、继承标记）、
           结合路径敏感度（程序目录 / 服务目录 / 系统目录）与后续行为
  -> 输出：谁把哪条权限放宽给了谁、放宽后能不能被高权限主体加载成代码
```

## 高频面试题

### 1. Windows 权限模型里，ACL 到底由哪些部分组成？

简洁答案：一个**安全描述符（Security Descriptor）**包含四部分：**Owner（所有者）**、**Group（主组）**、**DACL（自主访问控制列表）**、**SACL（系统访问控制列表）**。真正决定"谁能访问"的是 DACL，它由若干条 **ACE（访问控制项）** 组成，每条 ACE 回答三个问题：**哪个主体（Trustee / SID）**、**允许还是拒绝**、**允许哪些权限（访问掩码）**。SACL 不做访问控制，它记录审计事件用。

关键知识点：

- 两条常被忽略的性质：**所有者始终可以修改 DACL**；**管理员（SeTakeOwnershipPrivilege / SeRestorePrivilege）可以夺取所有权**。所以"改 owner"本身就是一条高价值线索，不能只看 ACE。
- 权限掩码是位集合：读数据、写数据、追加数据、写入 EA、写属性、删除子项、执行、删除、通用读/写/执行等；`FILE_ALL_ACCESS`、`GENERIC_ALL` 这类是复合值，按位判断时必须先展开。
- 对象类型（Object Type）字段用于 AD/注册表等支持对象专属 ACE 的场景；文件 DACL 里通常是空的。

Go 落地：把 DACL 建模成 `[]Ace`，每条 ACE 至少包含 `Type / Flags / Mask / SID` 四个字段，别用 `map[string]bool` 硬编码；后续的求值和差集都依赖这个结构。

### 2. SDDL 是什么？为什么 EDR 要解析它而不是直接读 ACE 列表？

简洁答案：**SDDL（Security Descriptor Definition Language）** 是 Windows 把安全描述符序列化成文本的格式，形如 `O:<owner>G:<group>D:<DACL>S:<SACL>`。它是 Windows 各工具之间的通用交换格式：`icacls`、安全日志事件、`Get-Acl`/PowerShell 的 `SddlString` 属性、第三方工具输出的都是它。EDR 采集到的事件里、运维截图里、客户发来的排障材料里，ACL 几乎都以 SDDL 文本出现。

关键知识点：

- 一条 ACE 的文本格式是 `type:flags:access_mask:object_type:inheritance_flags:sid`，落盘时常用 `;` 分隔（如 `(A;;FA;;;WD)`），文档里多用 `:`（如 `(A:0x0:FA:0x0:0x0:WD)`）——**两种都要能解析**，否则从不同来源拿到的字符串会解析失败。
- 助记符 SID：`WD`=Everyone、`SY`=SYSTEM、`BA`=Administrators、`BU`=Users、`AU`=Authenticated Users、`IU`=Interactive、`CO`=Creator Owner、`AN`=Anonymous。**`BA`、`WD` 这类缩写与系统语言无关**，但展开成完整 SID 后才能和令牌里的组 SID 做比较。
- 权限掩码也可以是关键字：`FA`/`FR`/`FW`/`FX`（文件语义）与 `GA`/`GR`/`GW`/`GX`（通用语义）。
- 真实字符串经常不带 `D:` 标签，形如 `O:BAG:BAD:P(A;;FA;;;BA)`；也可能带 `S:` 审计段。**解析器要对"第一段连续的 ACE 就是 DACL"这一事实保持鲁棒**，不要假设固定模板。

Go 落地：把解析写成**纯函数**（输入字符串、输出结构体、返回 error），平台 I/O（取 SDDL 文本）单独一层。这样 Linux CI 上就能用真实样本做单测，不需要 Windows 主机。

### 3. DACL 的求值规则是"拒绝优先"吗？（高频陷阱题）

简洁答案：**不是独立规则，而是"自上而下逐条匹配"的结果**。Windows 遍历 DACL 的 ACE 列表，对请求的**每一位权限**，由**第一条匹配该主体且包含该位掩码的 ACE** 决定允许还是拒绝；没有任何 ACE 允许的位，默认拒绝。所谓的"拒绝优先"来自 **ACE 的规范排序（canonical order）**：显式拒绝 → 显式允许 → 继承的拒绝 → 继承的允许。把显式允许写在显式拒绝前面，拒绝就不会生效。

关键知识点：

- **NULL DACL**（一条 ACE 都没有，等价于 `D:` 后面为空）表示**对所有人开放全部权限**；而 DACL 段存在但没有任何允许项，则一律拒绝。这两个"空"的含义完全相反，解析时必须区分。
- 只有 `IO`（inherit-only）标志的 ACE **不对当前对象生效**，只用于传给子对象；把它算进当前对象的权限是常见 bug。
- 每次修改 DACL 时，系统通常会重新规范化排序，所以现实里"顺序"几乎总是规范的，但**你的解析器不该依赖这个前提**。

Go 落地：求值函数返回 `Decision{Allowed, Granted, Denied, Reason}`，**必须带 Reason**——排障时需要知道"是被哪条 ACE 拒的"或"哪一位没人授权"，否则只有 bool 没法定位问题。

### 4. 继承标志（CI/OI/IO/NP/ID）为什么是排查重点？

简洁答案：这些标志决定 ACE 会不会**传播到子对象**。`CI`（container inherit）作用于目录，`OI`（object inherit）作用于文件，`IO`（inherit-only）表示 ACE 本身不生效、只用于继承，`NP`（no-propagate）在继承时不再继续向下传，`ID`（inherited）表示该 ACE 是从父目录继承来的。攻击者改一个父目录的 ACL，就可能一次性把整棵子树变成"可写"，**只扫当前目录会漏掉影响范围**。

关键知识点：

- DACL 段开头的 `P` 表示"受保护"（禁止从父目录继承 ACE），`A` 表示"自动继承"，`I` 表示"子对象必须继承"。
- 继承来的 ACE 在子对象上是 `ID` 标记的**继承 ACE**：它的 SID 可能是 `CO`（Creator Owner，在子对象上会被替换成实际创建者 SID）或 `WD` 这类原样继承的 SID。
- 排查时要把"当前对象上的显式 ACE"和"继承而来的 ACE"分开统计：前者是攻击者直接改的，后者是被牵连的。

Go 落地：ACE 结构里保留 `Flags`，弱化判定里把"新增了可继承的写权限"单独定级（影响面更大），而不是和普通写权限同级。

### 5. 攻击者怎么利用 ACL 弱化完成提权？完整链路是什么？

简洁答案：典型链路是 **放宽写权限 → 落地载荷 → 由高权限主体加载**。例如攻击者拿到一个低权限 shell 后：

1. `takeown /f C:\Windows\Temp\svc /r /d y` 夺取所有权；
2. `icacls C:\Windows\Temp\svc /grant *S-1-1-0:F /T` 把目录改成所有人完全控制；
3. 把自己准备的 DLL/EXE 写进去；
4. 让一个以 SYSTEM 运行的计划任务、服务或 `LoadLibrary` 路径指向该目录。

关键知识点：

- 只看"谁执行了"会晚一步；**权限被放宽的那一刻，攻击链就已经开始了**——载荷可能几天后才落地。
- 攻击者也可能只放宽**写**权限（不一定要执行），等着后续替换某个高权限程序使用的文件，这就是**写权限比执行权限更危险**的原因。
- 同类手法还包括：把计划任务目录、启动目录、驱动存放目录改成可写，替换二进制；把服务 `ImagePath` 指向可写目录下的文件。
- 反过来也要承认：**ACL 弱化不等于已经被利用**。合规基线调整、装机脚本、补丁流程都会改 ACL。所以结论要分级（弱化事实 / 高危组合 / 已利用），不要一上来就报"提权成功"。

Go 落地：把"弱化事件"和"后续行为"分成两条独立的检测线，靠 `路径 + 时间窗口` 关联；关联时**必须带用户 SID**，否则别的账号的无关变更会被错误关联。

### 6. Agent 怎么采集到 ACL 变更？覆盖缺口怎么处理？

简洁答案：有三条路。① **系统审计**：启用"审核文件系统"，对象权限变更会产出事件（常见是 4670，字段里带 OldValue/NewValue 的 SDDL；4656/4663 里能看到 `WRITE_DAC`、`WRITE_OWNER` 访问）。② **主动采集**：对受监控路径调用 `GetNamedSecurityInfo` / `ConvertStringSecurityDescriptorToSecurityDescriptor` 取 SDDL 文本做快照。③ **文件系统过滤驱动**：minifilter 或类似机制在写入发生时就拿到路径与主体。

关键知识点：

- **SACL 审计需要 `SE_SECURITY_NAME` 特权，并且要显式开启对象访问审计策略**，默认环境里"没有 ACL 变更事件"往往不是"没人改"，而是"根本没采到"——这是必须显式承认的覆盖缺口。
- 事件里带的 OldValue/NewValue 极适合做差分：直接拿两段 SDDL 做基线对比，比重新拉快照更省资源。
- 快照采集要**事件驱动 + 关键路径白名单**，不要全盘扫描：先订阅"谁在这批受监控目录里写文件"，再对这些路径拉 SDDL，代价才可控。
- 三态结论：`healthy` / `suspicious` / `unknown`。**取不到 SDDL（权限不足、路径已删除、策略未开启）必须落在 `unknown`，不能默认当成 `healthy`**。

Go 落地：平台层用 `//go:build windows` 隔离；逻辑层返回 `(DACL, bool, error)` 形式的三态，取不到时上层显式标记 `unknown`。

### 7. Go 里怎么解析 SDDL？（核心实现题）

简洁答案：拆成三层：**取文本（平台层）→ 解析成 ACE 列表（纯逻辑）→ 求值/差集（纯逻辑）**。解析器要处理四件事：SID 缩写展开、标志字段（助记符 `OICIIOID` 与十六进制都要认）、权限掩码（关键字与十六进制都要认）、以及"描述符里没有 DACL / DACL 为空 = NULL DACL"这个语义。

```go
package logic

import (
	"fmt"
	"strconv"
	"strings"
)

// AceType 表示 ACE 的类型。
type AceType uint8

const (
	AceAllow AceType = iota
	AceDeny
	AceAudit
	AceAlarm
)

// AceFlags 表示 ACE 的继承与审计标志。
type AceFlags uint16

const (
	FlagObjectInherit    AceFlags = 0x01
	FlagContainerInherit AceFlags = 0x02
	FlagNoPropagate      AceFlags = 0x04
	FlagInheritOnly      AceFlags = 0x08
	FlagInherited        AceFlags = 0x10
)

// Ace 是解析后的一条访问控制项。
type Ace struct {
	Type  AceType
	Flags AceFlags
	Mask  uint32
	SID   string
}

// DACL 是解析后的访问控制表。
type DACL struct {
	Null           bool // NULL DACL：对所有主体授予全部权限
	Protected      bool // P：禁止继承父目录 ACE
	AutoInherited  bool // A：由系统自动继承而来
	InheritRequire bool // I：子对象必须继承
	Aces           []Ace
}

var sidAbbreviations = map[string]string{
	"WD": "S-1-1-0",      // Everyone
	"SY": "S-1-5-18",     // LocalSystem
	"BA": "S-1-5-32-544", // Administrators
	"BU": "S-1-5-32-545", // Users
	"AU": "S-1-5-11",     // Authenticated Users
	"IU": "S-1-5-4",      // Interactive
	"AN": "S-1-5-7",      // Anonymous
	"CO": "S-1-3-4",      // Creator Owner
	"SU": "S-1-5-19",     // LocalService
	"NU": "S-1-5-20",     // NetworkService
}

var maskKeywords = map[string]uint32{
	"FA": 0x001F01FF, // FILE_ALL_ACCESS
	"FR": 0x00120089, // FILE_GENERIC_READ
	"FW": 0x00120116, // FILE_GENERIC_WRITE
	"FX": 0x001200A0, // FILE_GENERIC_EXECUTE
	"GA": 0x10000000, // GENERIC_ALL
	"GR": 0x80000000, // GENERIC_READ
	"GW": 0x40000000, // GENERIC_WRITE
	"GX": 0x20000000, // GENERIC_EXECUTE
}

// NormalizeSID 把 SDDL 里的 SID 缩写展开成标准 SID 字符串。
func NormalizeSID(raw string) string {
	raw = strings.TrimSpace(raw)
	if full, ok := sidAbbreviations[strings.ToUpper(raw)]; ok {
		return full
	}
	return raw
}

// ParseMask 解析访问掩码，支持十六进制与 FA/FR/GW 这类关键字。
func ParseMask(raw string) (uint32, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, fmt.Errorf("empty access mask")
	}
	if value, ok := maskKeywords[strings.ToUpper(raw)]; ok {
		return value, nil
	}
	value, err := strconv.ParseUint(strings.TrimPrefix(raw, "0x"), 16, 32)
	if err != nil {
		return 0, fmt.Errorf("bad access mask %q: %w", raw, err)
	}
	return uint32(value), nil
}

// parseFlags 解析 ACE 标志字段：既支持 "OICIIOID" 这类助记符，也支持 "03" 这类十六进制。
func parseFlags(raw string) (AceFlags, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0, nil
	}
	if len(raw) == 2 && isHex(raw) {
		value, err := strconv.ParseUint(raw, 16, 16)
		if err != nil {
			return 0, err
		}
		return AceFlags(value), nil
	}
	var flags AceFlags
	for len(raw) > 0 {
		matched := false
		for _, mnemonic := range []struct {
			text string
			flag AceFlags
		}{
			{"CI", FlagContainerInherit},
			{"OI", FlagObjectInherit},
			{"IO", FlagInheritOnly},
			{"NP", FlagNoPropagate},
			{"ID", FlagInherited},
		} {
			if strings.HasPrefix(raw, mnemonic.text) {
				flags |= mnemonic.flag
				raw = raw[len(mnemonic.text):]
				matched = true
				break
			}
		}
		if !matched {
			return 0, fmt.Errorf("bad ace flags %q", raw)
		}
	}
	return flags, nil
}

func isHex(s string) bool {
	for _, c := range s {
		switch {
		case c >= '0' && c <= '9':
		case c >= 'a' && c <= 'f':
		case c >= 'A' && c <= 'F':
		default:
			return false
		}
	}
	return true
}

// ParseAce 解析 "(A;;FA;;;BA)" 或 "(A:0x0:FA:0x0:0x0:BA)" 形式的一条 ACE。
func ParseAce(raw string) (Ace, error) {
	inner := strings.TrimSpace(raw)
	inner = strings.TrimPrefix(inner, "(")
	inner = strings.TrimSuffix(inner, ")")
	// 落盘的 SDDL 常用 ";" 分隔字段，文档里多用 ":"，两种都接受。
	fields := strings.Split(strings.ReplaceAll(inner, ";", ":"), ":")
	if len(fields) < 6 {
		return Ace{}, fmt.Errorf("ace needs 6 fields, got %d: %q", len(fields), raw)
	}
	var ace Ace
	switch strings.ToUpper(strings.TrimSpace(fields[0])) {
	case "A":
		ace.Type = AceAllow
	case "D":
		ace.Type = AceDeny
	case "S":
		ace.Type = AceAudit
	case "R":
		ace.Type = AceAlarm
	default:
		return Ace{}, fmt.Errorf("unknown ace type %q", fields[0])
	}
	flags, err := parseFlags(fields[1])
	if err != nil {
		return Ace{}, err
	}
	ace.Flags = flags
	if extra, err := parseFlags(fields[4]); err == nil {
		ace.Flags |= extra
	}
	mask, err := ParseMask(fields[2])
	if err != nil {
		return Ace{}, err
	}
	ace.Mask = mask
	ace.SID = NormalizeSID(fields[5])
	return ace, nil
}

// ParseDacl 解析安全描述符字符串里的 DACL 段。
//
// 兼容几种常见写法：带 "D:" 标签的、带 "S:" 审计段的，以及省略 "D:" 标签的
// （形如 "O:BAG:BAD:P(A;;FA;;;BA)"）；无论哪种写法，DACL 都是第一段连续的 ACE。
func ParseDacl(sddl string) (DACL, error) {
	dacl := DACL{}
	start := strings.Index(sddl, "(")
	if start < 0 {
		// 描述符里没有任何 ACE，等价于 NULL DACL。
		dacl.Null = true
		return dacl, nil
	}
	prefix := sddl[:start]
	if colon := strings.LastIndex(prefix, ":"); colon >= 0 {
		prefix = prefix[colon+1:]
	}
	for _, c := range prefix {
		switch c {
		case 'P':
			dacl.Protected = true
		case 'A':
			dacl.AutoInherited = true
		case 'I':
			dacl.InheritRequire = true
		case 'N', 'O':
		default:
			return DACL{}, fmt.Errorf("bad dacl flags %q", prefix)
		}
	}
	rest := sddl[start:]
	for len(rest) > 0 {
		// SACL 段形如 "S:(AU;FA;FA;;;WD)"，紧跟在 DACL 之后，不参与 DACL 求值。
		if len(rest) > 1 && (rest[0] == 'S' || rest[0] == 's') && rest[1] == ':' {
			break
		}
		if rest[0] == ':' {
			if len(rest) > 1 && (rest[1] == 'S' || rest[1] == 's') {
				break
			}
			return DACL{}, fmt.Errorf("unexpected dacl tail %q", rest)
		}
		if rest[0] != '(' {
			return DACL{}, fmt.Errorf("bad dacl body %q", rest)
		}
		end := strings.Index(rest, ")")
		if end < 0 {
			return DACL{}, fmt.Errorf("unterminated ace in %q", sddl)
		}
		ace, err := ParseAce(rest[:end+1])
		if err != nil {
			return DACL{}, err
		}
		dacl.Aces = append(dacl.Aces, ace)
		rest = rest[end+1:]
	}
	if len(dacl.Aces) == 0 {
		// 一条 ACE 都没有，同样按 NULL DACL 处理（完全放开）。
		dacl.Null = true
	}
	return dacl, nil
}
```

关键知识点：

- 解析器**只做解析，不做判定**。判定规则放在另一层，才能被单独测试和单独调参。
- 对**未知 ACE 类型**（比如某些回调型 ACE、`0x9`/`0xA` 这类复合类型）要返回 error 而不是静默跳过——静默跳过等于把"看不懂的权限"当成"没有权限"，是最危险的失败模式。
- 解析失败必须能定位到**原始字符串**，排障时直接贴给客户看。

Go 落地：解析器用表驱动测试喂真实样本（`icacls` 输出、日志事件里的 SDDL、客户提供的 SDDL），断言 ACE 数量、SID 展开结果、掩码值、标志位。

### 8. 怎么判断"这次 ACL 变更是弱化"？

简洁答案：**不要用绝对值判断，用差集判断**。把新 DACL 和基线 DACL 比：新增了给**非管理员主体**的写/执行 ACE → 弱化；删掉了原有的**拒绝 ACE** → 弱化；新增 ACE 带 `CI/OI` 继承标记 → 影响整棵子树，级别更高；新 DACL 是 NULL DACL → 最严重。再叠加**路径敏感度**（程序目录、系统目录、服务目录、计划任务目录）定级。

```go
package logic

import "strconv"

// SIDEveryone 是 Everyone 的标准 SID。
const SIDEveryone = "S-1-1-0"

// 常用的文件权限位（Windows ACCESS_MASK 中与文件对象相关的部分）。
const (
	FileReadData      uint32 = 0x00000001
	FileWriteData     uint32 = 0x00000002
	FileAppendData    uint32 = 0x00000004
	FileReadEA        uint32 = 0x00000008
	FileWriteEA       uint32 = 0x00000010
	FileExecute       uint32 = 0x00000020
	FileDeleteChild   uint32 = 0x00000040
	FileWriteAttr     uint32 = 0x00000100
	FileDelete        uint32 = 0x00010000
	GenericAll        uint32 = 0x10000000
	GenericExecute    uint32 = 0x20000000
	GenericWrite      uint32 = 0x40000000
	GenericRead       uint32 = 0x80000000
	sidAdministrators        = "S-1-5-32-544"
)

var (
	writeBits    = FileWriteData | FileAppendData | FileWriteEA | FileWriteAttr | GenericWrite
	execBits     = FileExecute | GenericExecute
	decisionBits = []uint32{
		FileReadData, FileWriteData, FileAppendData, FileReadEA, FileWriteEA,
		FileExecute, FileDeleteChild, FileWriteAttr, FileDelete,
		GenericRead, GenericWrite, GenericExecute,
	}
)

// expandMask 把 GENERIC_ALL 这类复合权限展开成具体位，便于按位求值。
func expandMask(mask uint32) uint32 {
	if mask&GenericAll != 0 {
		mask |= GenericRead | GenericWrite | GenericExecute
	}
	return mask
}

// Token 表示一次访问请求的主体身份。
type Token struct {
	UserSID   string
	GroupSIDs []string
}

// Has 判断主体是否命中某个 ACE 的受信任者。
func (t Token) Has(sid string) bool {
	if sid == SIDEveryone {
		return true
	}
	if t.UserSID == sid {
		return true
	}
	for _, group := range t.GroupSIDs {
		if group == sid {
			return true
		}
	}
	return false
}

// Decision 是一次访问求值的结果。
type Decision struct {
	Allowed bool
	Granted uint32
	Denied  uint32
	Reason  string
}

// Evaluate 按 DACL 中 ACE 的先后顺序逐位求值。
//
// Windows 的规则是"自上而下、逐个 ACE 匹配"，而不是独立的"拒绝优先"：
// 同一位权限由第一条命中的 ACE 决定，规范化排序只是让显式拒绝排在前面。
func (d DACL) Evaluate(token Token, requested uint32) Decision {
	if d.Null {
		return Decision{Allowed: true, Granted: requested, Reason: "null dacl grants everything"}
	}
	requested = expandMask(requested)
	var granted uint32
	for _, ace := range d.Aces {
		if ace.Flags&FlagInheritOnly != 0 {
			// 仅继承给子对象的 ACE 对当前对象不生效。
			continue
		}
		if !token.Has(ace.SID) {
			continue
		}
		mask := expandMask(ace.Mask)
		for _, bit := range decisionBits {
			if requested&bit == 0 || mask&bit == 0 {
				continue
			}
			if ace.Type == AceDeny {
				return Decision{Allowed: false, Granted: granted, Denied: bit,
					Reason: "denied by ace"}
			}
			granted |= bit
			requested &^= bit
		}
		if requested == 0 {
			break
		}
	}
	if requested != 0 {
		return Decision{Allowed: false, Granted: granted, Denied: requested,
			Reason: "no matching allow ace"}
	}
	return Decision{Allowed: true, Granted: granted, Reason: "granted by dacl"}
}

// AclOptions 是弱化判定需要的上下文。
type AclOptions struct {
	ProtectedPath bool     // 是否是受保护路径（程序目录、系统目录、服务目录等）
	AdminSIDs     []string // 额外视为"管理员主体"的 SID
}

// Finding 是一条弱化结论。
type Finding struct {
	Severity string
	Reason   string
	SID      string
}

// AssessAclChange 对比基线 DACL 与当前 DACL，找出权限弱化。
func AssessAclChange(oldDacl, newDacl DACL, opts AclOptions) []Finding {
	var findings []Finding
	admins := map[string]bool{sidAdministrators: true, "S-1-5-18": true}
	for _, sid := range opts.AdminSIDs {
		admins[sid] = true
	}
	if newDacl.Null {
		return []Finding{{Severity: "critical",
			Reason: "dacl replaced with null dacl: everyone gets full control"}}
	}
	oldKeys := map[string]bool{}
	for _, ace := range oldDacl.Aces {
		oldKeys[aceKey(ace)] = true
	}
	for _, ace := range newDacl.Aces {
		if oldKeys[aceKey(ace)] || ace.Type != AceAllow {
			continue
		}
		if admins[ace.SID] {
			continue
		}
		mask := expandMask(ace.Mask)
		write := mask & writeBits
		exec := mask & execBits
		switch {
		case write != 0 && exec != 0:
			findings = append(findings, Finding{Severity: "high", SID: ace.SID,
				Reason: "new allow ace grants write+execute to non-admin principal"})
		case write != 0:
			findings = append(findings, Finding{Severity: "high", SID: ace.SID,
				Reason: "new allow ace grants write to non-admin principal"})
		case exec != 0 && opts.ProtectedPath:
			findings = append(findings, Finding{Severity: "medium", SID: ace.SID,
				Reason: "new allow ace grants execute on protected path"})
		}
		if ace.Flags&(FlagContainerInherit|FlagObjectInherit) != 0 && write != 0 {
			findings = append(findings, Finding{Severity: "high", SID: ace.SID,
				Reason: "new inheritable write ace propagates to child objects"})
		}
	}
	for _, ace := range oldDacl.Aces {
		if ace.Type != AceDeny {
			continue
		}
		if _, ok := findAce(newDacl.Aces, aceKey(ace)); !ok {
			findings = append(findings, Finding{Severity: "medium", SID: ace.SID,
				Reason: "deny ace removed from dacl"})
		}
	}
	return findings
}

func aceKey(ace Ace) string {
	return strconv.Itoa(int(ace.Type)) + "|" + strconv.FormatUint(uint64(ace.Flags), 16) + "|" +
		strconv.FormatUint(uint64(ace.Mask), 16) + "|" + ace.SID
}

func findAce(aces []Ace, key string) (Ace, bool) {
	for _, ace := range aces {
		if aceKey(ace) == key {
			return ace, true
		}
	}
	return Ace{}, false
}
```

关键知识点：

- **"谁能写"比"谁能执行"更值得优先告警**：写权限是替换高权限二进制的前置条件，而执行往往只是最后一步。
- 给"Everyone / Users / Authenticated Users"放行和给某个具体管理员组放行，风险完全不同；前者几乎可以直接定性为弱化，后者可能是合规基线调整。
- 判定要**结合路径敏感度**：把 `C:\Program Files`、`C:\Windows` 下的目录和某个应用自己的数据目录区别对待，后者本来就是应用自己管理的可写目录。
- 别忘了 **owner 变更**：owner 变了，即使 ACE 没变，攻击者也已经拿到了改 DACL 的能力。

Go 落地：基线来源三选一——安装时的初始快照、EDR 首次学习后固化、人工维护的黄金基线。**基线本身要版本化**，否则升级后整片目录都会被判成"弱化"。

### 9. 怎么写测试证明这套判定是对的？

简洁答案：三层测试。① **单元测试**：表驱动喂真实 SDDL 样本，断言 ACE 数量、SID 展开、掩码、标志、求值结果、差集结论。② **回放测试**：把线上采集到的 SDDL 样本做成 golden 文件，改了判定逻辑后跑回归。③ **复现验证**：在测试机上用 `icacls` / `takeown` 真实制造变更，确认事件和快照都能采到。

```go
package logic

import "testing"

func TestParseDaclCanonical(t *testing.T) {
	dacl, err := ParseDacl("O:BAG:BAD:P(A;OICIIOID;GA;;;BA)(A;OICIIOID;GA;;;SY)(A;OICI;0x1200a9;;;BU)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if dacl.Null {
		t.Fatal("expected explicit dacl")
	}
	if !dacl.Protected {
		t.Fatal("expected protected flag")
	}
	if len(dacl.Aces) != 3 {
		t.Fatalf("expected 3 aces, got %d", len(dacl.Aces))
	}
	admin := dacl.Aces[0]
	if admin.SID != "S-1-5-32-544" {
		t.Fatalf("unexpected admin sid %q", admin.SID)
	}
	if admin.Mask != GenericAll {
		t.Fatalf("unexpected admin mask %#x", admin.Mask)
	}
	if admin.Flags != FlagObjectInherit|FlagContainerInherit|FlagInheritOnly|FlagInherited {
		t.Fatalf("unexpected admin flags %#x", admin.Flags)
	}
	users := dacl.Aces[2]
	if users.SID != "S-1-5-32-545" {
		t.Fatalf("unexpected users sid %q", users.SID)
	}
	if users.Mask != 0x1200a9 {
		t.Fatalf("unexpected users mask %#x", users.Mask)
	}
}

func TestParseDaclWithTagAndSacl(t *testing.T) {
	dacl, err := ParseDacl("O:S-1-5-21-1-2-3-1001:G:S-1-5-21-1-2-3-513:D:AI(A;;FA;;;WD)S:(AU;FA;FA;;;WD)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(dacl.Aces) != 1 {
		t.Fatalf("expected 1 ace, got %d", len(dacl.Aces))
	}
	if dacl.Aces[0].SID != SIDEveryone {
		t.Fatalf("unexpected sid %q", dacl.Aces[0].SID)
	}
	if dacl.Aces[0].Mask != 0x1F01FF {
		t.Fatalf("unexpected mask %#x", dacl.Aces[0].Mask)
	}
	if !dacl.AutoInherited {
		t.Fatal("expected auto inherited flag")
	}
}

func TestParseDaclNull(t *testing.T) {
	dacl, err := ParseDacl("O:BAG:BAD:")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if !dacl.Null {
		t.Fatal("expected null dacl")
	}
}

func TestParseDaclBadAce(t *testing.T) {
	if _, err := ParseDacl("D:(A;;ZZ;;;WD)"); err == nil {
		t.Fatal("expected error for bad access mask")
	}
}

func TestEvaluateEveryoneWrite(t *testing.T) {
	dacl, err := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;WD)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	token := Token{UserSID: "S-1-5-21-1-2-3-1005", GroupSIDs: []string{"S-1-5-32-545"}}
	decision := dacl.Evaluate(token, FileWriteData)
	if !decision.Allowed {
		t.Fatalf("expected allowed, got %+v", decision)
	}
}

func TestEvaluateDenyWinsWhenListedFirst(t *testing.T) {
	dacl, err := ParseDacl("D:(D;;FR;;;WD)(A;;FA;;;WD)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	token := Token{UserSID: "S-1-5-21-1-2-3-1005"}
	decision := dacl.Evaluate(token, FileReadData)
	if decision.Allowed {
		t.Fatalf("expected denied, got %+v", decision)
	}
}

func TestEvaluateAllowWinsWhenListedFirst(t *testing.T) {
	dacl, err := ParseDacl("D:(A;;FA;;;WD)(D;;FR;;;WD)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	token := Token{UserSID: "S-1-5-21-1-2-3-1005"}
	decision := dacl.Evaluate(token, FileReadData)
	if !decision.Allowed {
		t.Fatalf("expected allowed by first matching ace, got %+v", decision)
	}
}

func TestEvaluateInheritOnlyAceDoesNotApply(t *testing.T) {
	dacl, err := ParseDacl("D:(A;IO;FA;;;WD)")
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	token := Token{UserSID: "S-1-5-21-1-2-3-1005"}
	decision := dacl.Evaluate(token, FileWriteData)
	if decision.Allowed {
		t.Fatalf("inherit-only ace must not grant access on the object itself: %+v", decision)
	}
}

func TestAssessAclChangeEveryoneFullControl(t *testing.T) {
	base, err := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)")
	if err != nil {
		t.Fatalf("parse base: %v", err)
	}
	changed, err := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;WD)")
	if err != nil {
		t.Fatalf("parse changed: %v", err)
	}
	findings := AssessAclChange(base, changed, AclOptions{ProtectedPath: true})
	if len(findings) == 0 {
		t.Fatal("expected findings")
	}
	if findings[0].Severity != "high" || findings[0].SID != SIDEveryone {
		t.Fatalf("unexpected findings %+v", findings)
	}
}

func TestAssessAclChangeNoChange(t *testing.T) {
	base, _ := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)")
	findings := AssessAclChange(base, base, AclOptions{ProtectedPath: true})
	if len(findings) != 0 {
		t.Fatalf("expected no findings, got %+v", findings)
	}
}

func TestAssessAclChangeInheritableWrite(t *testing.T) {
	base, _ := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)")
	changed, _ := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)(A;OICI;FA;;;BU)")
	findings := AssessAclChange(base, changed, AclOptions{ProtectedPath: true})
	if len(findings) < 2 {
		t.Fatalf("expected write and inheritance findings, got %+v", findings)
	}
}

func TestAssessAclChangeNullDacl(t *testing.T) {
	base, _ := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)")
	changed, _ := ParseDacl("O:BAG:BAD:")
	findings := AssessAclChange(base, changed, AclOptions{ProtectedPath: true})
	if len(findings) != 1 || findings[0].Severity != "critical" {
		t.Fatalf("unexpected findings %+v", findings)
	}
}

func TestAssessAclChangeRemovedDeny(t *testing.T) {
	base, _ := ParseDacl("O:BAG:BAD:(D;;FR;;;WD)(A;;FA;;;BA)(A;;FA;;;SY)")
	changed, _ := ParseDacl("O:BAG:BAD:(A;;FA;;;BA)(A;;FA;;;SY)")
	findings := AssessAclChange(base, changed, AclOptions{ProtectedPath: true})
	if len(findings) != 1 || findings[0].Reason != "deny ace removed from dacl" {
		t.Fatalf("unexpected findings %+v", findings)
	}
}
```

关键知识点：

- 测试里**必须有一条"顺序敏感"的用例**（允许在前 vs 拒绝在前），否则求值逻辑写反了也不会被发现。
- 解析失败要有用例覆盖，且断言返回 error 而不是空结果。
- golden 回放样本要**脱敏**：把客户环境里的真实路径替换成占位符，但保留 SDDL 结构原样。

### 10. 误报怎么压？性能怎么控？

简洁答案：**误报**主要来自四类合法变更——安装器/升级包调整自己目录的权限、补丁与 GPO 下发基线、安全加固脚本收权限、IT 团队手工调整共享目录。治理手段：签名进程白名单（安装器签名可信才放行）、按路径分基线（系统目录严格基线、应用数据目录宽松基线）、把"收权限"和"放权限"分开（收权限是加固不是攻击）、给单用户 SID 开白名单学习期。

简洁答案（性能）：**ACL 快照是最贵的采集之一**，三条原则：① 事件驱动优先，只有"受监控路径上发生写入"或"收到 ACL 变更事件"才拉 SDDL；② 缓存以 `(路径, 文件引用号/修改时间)` 为键，避免重复查询同一路径；③ 解析层加长度上限和超时保护，**单个路径解析失败只跳过它，不能拖垮整轮采集**。

关键知识点：

- **"权限被收紧"不是攻击**，很多规则把"任何 DACL 变化"都当告警，是最典型的噪声来源。
- 要给规则设"最小必要条件"：非管理员主体 + 写权限 + 受保护路径，三者同时满足才升级为高危。
- Agent 侧要能解释"为什么这是弱化"：把新增 ACE 的原文、命中的路径敏感度规则、基线版本一起带上，客户和同事才看得懂。

Go 落地：规则参数走配置（基线路径表、管理员 SID 集合、白名单签名列表），热更新；**规则数据与判定逻辑分离**，不要为加一个白名单重新编译 Agent。

## 学习要点

- Windows 权限模型：`安全描述符 = Owner + Group + DACL + SACL`，DACL 由 ACE 组成，ACE = 类型 + 标志 + 掩码 + SID。
- 求值是**顺序匹配**，不是独立的"拒绝优先"；拒绝排在前面只是规范排序的副作用。
- **NULL DACL = 所有人全权**，与"存在 DACL 但没有允许项"完全相反。
- `IO`（inherit-only）的 ACE 不作用于当前对象；`CI/OI` 会把影响扩散到整棵子树。
- 权限弱化的主信号是**差集**：新增给非管理员主体的写/执行 ACE、删除拒绝 ACE、owner 变更，而不是某个绝对权限值。
- 取 SDDL 的可靠来源是事件里的 OldValue/NewValue（4670 等）；**审计策略没开就是覆盖缺口，必须落到 `unknown`**。
- 平台 I/O 与纯逻辑分离，解析/判定层用表驱动测试和 golden 回放保证正确性。

## 小练习 / 复盘题

1. 给定 `D:(A;;FA;;;BA)(A;;FA;;;SY)(A;OICI;FA;;;WD)`，用上面的 `Evaluate` 判断一个属于 `S-1-5-32-545` 的普通用户能否写该目录，并说明 `OICI` 对**当前对象**和**新建子对象**分别意味着什么。
2. 某客户环境里 `C:\ProgramData\VendorApp` 的 DACL 是 `O:BAG:BAD:(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;BU)`，Agent 报"新增可写 ACE"。请说明这大概率是误报还是攻击，以及你会补充哪些上下文才能定性。
3. 事件里 OldValue 为 `D:P(A;;FA;;;BA)(A;;FA;;;SY)`，NewValue 为 `D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;WD)`，同时 30 秒后 `C:\Windows\Temp\svc\` 下出现一个新 DLL。写出一个把这三段证据串起来、且不会误报正常安装的关联规则。
4. 说明"owner 变成攻击者账号，但 ACE 完全没变"为什么仍然是高危，以及你会怎么在 Go 里把它落到 `Finding`。
5. 设计一个纯 Go 的表驱动测试用例集合，至少覆盖：带 `D:` 标签、带 `S:` 段、省略 `D:` 标签、十六进制与关键字混用、非法掩码、NULL DACL 六种输入。
6. 你的 Agent 需要在 10 万台机器上每天采集 ACL 变更。给出采集触发条件、缓存键、以及"单路径失败不影响整体"的错误处理策略。

## 复盘清单

- [ ] 能不能说清 DACL 求值是顺序匹配，并用一个例子证明"拒绝在前才生效"？
- [ ] 能不能区分 NULL DACL 与空 DACL？
- [ ] 能不能解释 `IO` / `CI` / `OI` / `ID` 各自的影响范围？
- [ ] 弱化判定用的是基线差集还是绝对值？基线怎么版本化？
- [ ] 采集不到 SDDL 时，结论是 `unknown` 还是 `healthy`？
- [ ] 误报治理是否区分了"收紧权限"和"放宽权限"？
- [ ] 告警里能不能给出可读的证据：新增 ACE 原文、命中规则、基线版本？
