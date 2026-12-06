---
title: "Go 主机安全面试：Windows AppCompat Shim 应用兼容性垫片持久化检测"
date: 2026-12-06 10:30:00
categories:
- Interview
tags:
- go
- interview
- security
- edr
- hids
- windows
- appcompat
- persistence
- detection
---

# Go 主机安全面试：Windows AppCompat Shim 应用兼容性垫片持久化检测

前面写过 Run Key、服务、计划任务/WMI、IFEO、COM 劫持、AppInit_DLLs 等 Windows 持久化检测。这些位置大多是"系统启动或进程启动时去读某个配置"。**AppCompat Shim（应用兼容性垫片）** 属于同一思路，但更隐蔽：它是微软为了让老程序在新系统上跑起来而设计的机制，攻击者可以借它让**指定进程在启动时被塞进一个任意 DLL**，既实现持久化，又实现进程内代码执行。

面试官常追问：Shim 是什么？安装后会留下哪些痕迹？怎么和合法的兼容性修复区分？Go Agent 怎么采集和评估？

## 岗位场景

```text
Windows 主机
  -> 采集 sdbinst.exe 执行、.sdb 文件落地、AppCompatFlags 注册表写入
  -> 标准化 guid、database_path、sha256、target_exe、creator
  -> 与基线（GUID + 文件哈希）比对，评估目标进程与写入者
  -> 关联目标进程之后加载的非常规 DLL
  -> 输出：谁装的、装了什么、影响哪些进程、如何回滚
```

这类题考的不是背注册表路径，而是**机制理解（谁在什么时刻读这些配置）、证据链拼接、基线治理和 Go 工程分层**。

## 高频面试题

### 1. AppCompat Shim 是什么？为什么能被用来做持久化？

简洁答案：Shim 是 Windows 应用兼容性框架的一部分。开发者/IT 用 Compatibility Administrator 把"某个程序需要某种兼容修复"写进一个 `.sdb` 数据库（Shim Database），再安装到系统。之后每次该程序**创建进程时**，加载器会查询这些数据库，命中就应用对应的修复（垫片）。其中有些垫片类型可以让目标进程**加载指定 DLL**，所以被攻击者滥用。

关键知识点：
- 触发时机是**目标进程创建时**，已经在运行的进程不受影响；重启后目标进程再启动依然生效，这就是持久化。
- 代码在**目标进程内**执行，进程树上看不到新的父子关系。
- 它不依赖 Run Key、服务、计划任务，所以只盯那些位置的规则会漏掉。
- 具体有哪些垫片类型、对受保护进程是否生效，随系统版本有差异，文中这类细节需在目标系统核验。

Go 落地：把 Shim 当作一条独立的持久化线索，采集链路只关心"数据库安装"和"目标进程"，不要尝试在 Agent 里复刻 apphelp 的匹配逻辑。

### 2. 安装一个 Shim 会留下哪些痕迹？

简洁答案：至少有四类证据——**进程、文件、注册表、卸载项**。

| 证据 | 内容 | 采集方式 |
| --- | --- | --- |
| 进程 | `sdbinst.exe` 带 `.sdb` 参数（`-q` 静默、`-u` 卸载） | 进程创建事件（如 Sysmon 事件 1 或 EDR 自采集） |
| 文件 | `.sdb` 被复制到 `%WINDIR%\AppPatch\Custom`（64 位另有 `Custom64` 子目录） | 文件创建/写入事件 |
| 注册表 | `HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\InstalledSDB\{GUID}`，含 `DatabasePath`、`DatabaseDescription`、安装时间等值 | 注册表写入事件 |
| 注册表 | `...\AppCompatFlags\Custom\<目标 exe 名>`，下面以 `{GUID}.sdb` 为值名，指向"哪个程序被垫" | 注册表写入事件 |
| 卸载项 | 常规"程序和功能"卸载项里会多出一条数据库描述 | 注册表枚举 |

关键知识点：
- 攻击者也可能不用 `sdbinst.exe`，直接写注册表 + 放文件，所以**不能只靠进程规则**。
- `InstalledSDB` 回答"装了哪些库"，`Custom` 回答"哪些程序被命中"。两者都要采，才能算出影响面。
- 同样也存在按用户安装的位置（HKCU 下的对应路径），具体键名需在目标环境核验。

Go 落地：采集结果统一标准化成一条 `SDBInstall` 记录，字段包含 GUID、数据库路径、文件哈希、目标进程列表、写入者镜像。后面的评估只依赖这个结构。

### 3. `InstalledSDB`、`Custom`、`Layers` 三个位置有什么区别？

简洁答案：`InstalledSDB` 是"库的登记表"；`Custom` 是"哪个 exe 绑了哪个库"；`Layers` 是另一回事——它记录的是**按程序路径设置的兼容性模式标志**（如 Windows 7 兼容模式、以管理员身份运行），不涉及 sdb 数据库。

关键知识点：
- `Layers` 在企业里**非常常见**（用户勾选"兼容模式"或"以管理员身份运行"就会写入），直接告警会产生大量噪音。
- 环境变量 `__COMPAT_LAYER` 可以对单个进程临时指定兼容层，常见滥用是配合 `RunAsInvoker` 之类的值去规避提权弹窗，这属于"防护绕过"线索，不是 sdb 持久化，规则要分开写。
- 只有 `InstalledSDB` + `Custom` 的组合才是真正的"自定义垫片持久化"主线。

Go 落地：规则按三类拆分——sdb 安装、Layers 变更、`__COMPAT_LAYER` 进程环境，各自配权重，不要揉成一条"AppCompat 相关就告警"。

### 4. 怎么区分合法的兼容性修复和恶意垫片？

简洁答案：合法垫片通常是**企业 IT 或软件厂商为老业务软件做的修复**，特征是：来源可追溯（软件分发系统、MSI）、目标是具体业务程序、全网一致；恶意垫片往往是**临时落地、用户目录来源、目标是系统进程或安全软件进程**。

可用的判断维度：
1. **写入者**：是否是 `msiexec.exe`、软件分发 Agent 这类可信安装器；是否来自 `\Users\`、`\Temp\`。
2. **数据库位置**：正常安装后位于 `AppPatch` 下；指向其他目录很可疑。
3. **目标进程**：是业务程序，还是 `explorer.exe`、`lsass.exe`、本机安全 Agent。
4. **基线**：GUID + 文件哈希是否在企业基线内；GUID 在而哈希变了，说明文件被替换。
5. **后续行为**：目标进程启动后是否加载了不在其正常模块基线里的 DLL。

关键知识点：
- `.sdb` 通常不带签名，所以"签名可信"这个维度基本用不上，要靠**来源 + 基线 + 目标**。
- 单一维度都不够。比如厂商修复也可能不在基线里（第一次部署），所以评分要叠加，不是单点判决。

Go 落地：用"可累加的评分 + 原因列表"，让告警解释时能直接给出每条依据。

### 5. Go Agent 里怎么设计评估逻辑？

简洁答案：把评估写成**纯函数**——输入 `SDBInstall`、基线和受保护进程集合，输出分数和原因。采集（注册表、文件）和评估分离，这样可以脱离 Windows 做单测。

```go
package logic

import "strings"

type SDBInstall struct {
	GUID         string
	DatabasePath string
	SHA256       string
	Targets      []string
	Creator      string
}

type Baseline struct {
	KnownSHA256  map[string]string
	TrustedMaker map[string]bool
}

type Verdict struct {
	Score   int
	Reasons []string
}

func Assess(in SDBInstall, base Baseline, protected map[string]bool) Verdict {
	var v Verdict
	add := func(n int, why string) {
		v.Score += n
		v.Reasons = append(v.Reasons, why)
	}

	if want, ok := base.KnownSHA256[in.GUID]; ok {
		if strings.EqualFold(want, in.SHA256) {
			return v
		}
		add(40, "基线内 GUID 的 sdb 内容被替换")
	}

	path := strings.ToLower(in.DatabasePath)
	if !strings.Contains(path, `\apppatch\`) {
		add(30, "数据库不在 AppPatch 目录")
	}
	for _, target := range in.Targets {
		if protected[strings.ToLower(target)] {
			add(50, "目标是受保护进程: "+target)
		}
	}

	creator := strings.ToLower(in.Creator)
	switch {
	case creator == "":
		add(10, "写入者未知")
	case strings.Contains(creator, `\users\`) || strings.Contains(creator, `\temp\`):
		add(20, "写入者位于用户可写目录")
	case !base.TrustedMaker[creator]:
		add(15, "写入者不在可信安装器名单")
	}
	return v
}

func (v Verdict) High() bool { return v.Score >= 60 }
```

关键知识点：
- 基线命中且哈希一致直接返回 0 分，避免对已知厂商修复反复告警。
- 路径比较统一转小写，Windows 路径大小写不敏感。
- 分数阈值是经验值，需要用真实环境的灰度数据调。
- 文件哈希必须在**采集时**计算；只靠路径无法发现"同名文件被替换"。

配套单测至少覆盖四种：基线命中且哈希一致（0 分）、基线内 GUID 文件被替换（只加 40 分、不直接判高危）、用户目录写入 + 目标是受保护进程（高危）、厂商经 `msiexec` 安装的业务修复（0 分）。这四个用例我在本地抽取后运行通过。

### 6. 目标进程里被塞了 DLL，进程树上看不到异常，怎么归因？

简洁答案：用**数据库安装 → 目标进程创建 → 模块加载**的时间序列做关联，而不是依赖父子关系。

关联步骤：
1. 注册表 `Custom` 命中某 exe（如 `foo.exe`）。
2. 之后 `foo.exe` 创建进程时，镜像加载事件里出现**不在该进程模块基线中的 DLL**，尤其是来自用户可写目录或无签名的 DLL。
3. 该 DLL 路径与 sdb 内容里的字符串能对上，就构成强证据。

关键知识点：
- `.sdb` 是二进制格式，完整解析成本高；工程上可先做**哈希 + 提取其中 UTF-16 可打印字符串**（找 `.dll` 路径）作为启发式，不要承诺完整解析。
- 进程模块基线按"镜像名 + 版本"建立，容器化或补丁升级后要允许合理漂移。
- 只有"DLL 来源不明 + 绑定关系存在"同时成立才升级告警，只看到其一保持中低。

Go 落地：事件流里用 `target_exe` 做关联键，设置时间窗（例如数据库安装后 24 小时内），窗口和键都要做成配置。

### 7. 攻击者把 Shim 绑到我们自己的 Agent 进程上怎么办？

简洁答案：这是**自保护**问题。Agent 应当在启动和周期自检时，检查 `Custom` 下有没有自己的镜像名；一旦发现，视为高危并上报，同时降低对自身进程内模块的信任。

关键知识点：
- 把本机安全 Agent 的镜像名放进 `protected` 集合，评估时自动 +50 分。
- 自检要比较"我自己进程里实际加载的模块"和"期望模块清单"，发现多余 DLL 立刻上报（上报通道要尽量走不依赖被篡改模块的路径）。
- 若 Agent 已经被注入，本机上报可能不可信，服务端要结合"心跳突然丢失/行为变更"做旁证。

Go 落地：Agent 启动时读 `os.Args[0]` 或自己的镜像名加入受保护集合；Go 静态链接，被注入的主要是进程外加载的 DLL，所以模块基线检查比较直接。

### 8. 发现恶意 Shim 后怎么处置和回滚？客户说"这是厂商装的"怎么排查？

简洁答案：**先留证，再回滚**。留证包括 `.sdb` 文件副本和哈希、`InstalledSDB`/`Custom` 注册表导出、写入者进程及其父链。回滚用官方方式 `sdbinst -u` 卸载（对应数据库），只删文件或只删 `Custom` 项会留下残余。

客户反馈"厂商装的"时：
1. 查写入者是否是客户的软件分发系统或厂商安装包（`msiexec` 或其子进程）。
2. 查同一 GUID 是否在多台同类机器上出现（全网一致更像合法部署）。
3. 查目标进程是否是该厂商的业务程序。
4. 查 sdb 里字符串/DLL 是否由厂商签名或来自厂商安装目录。
5. 以上都吻合，就把 GUID + 哈希加入基线，而不是降低全局规则阈值。

关键知识点：
- 加基线用 **GUID + 哈希**，不要只按 GUID，否则被替换文件也会被放过。
- 回滚前先确认目标进程是否仍在运行，避免业务程序在修复被撤销时异常。
- 处置动作要可审计，记录谁在什么时间对哪个 GUID 执行了卸载。

## Go 落地思路

注册表读取层只做最薄的一层，保持可编译、可替换：

```go
//go:build windows

package winio

import "golang.org/x/sys/windows/registry"

const installedSDB = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\InstalledSDB`

type Entry struct {
	GUID         string
	DatabasePath string
}

func ListInstalledSDB() ([]Entry, error) {
	root, err := registry.OpenKey(registry.LOCAL_MACHINE, installedSDB, registry.ENUMERATE_SUB_KEYS)
	if err != nil {
		if err == registry.ErrNotExist {
			return nil, nil
		}
		return nil, err
	}
	defer root.Close()

	names, err := root.ReadSubKeyNames(-1)
	if err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(names))
	for _, name := range names {
		sub, err := registry.OpenKey(root, name, registry.QUERY_VALUE)
		if err != nil {
			out = append(out, Entry{GUID: name})
			continue
		}
		path, _, _ := sub.GetStringValue("DatabasePath")
		sub.Close()
		out = append(out, Entry{GUID: name, DatabasePath: path})
	}
	return out, nil
}
```

分层建议：
- **采集层**：注册表枚举 + 文件哈希 + 进程创建/注册表写入事件；打开失败记 `unknown`，不要当成"没有"。
- **标准化层**：统一成 `SDBInstall`，补充写入者、目标进程列表。
- **评估层**：纯函数 `Assess`，可单测、可回放。
- **关联层**：与镜像加载事件按 `target_exe` + 时间窗关联。
- **响应层**：先留证后回滚，所有动作带审计。

## 学习要点

- Shim 的核心是"**目标进程创建时被查询的兼容性数据库**"，触发点在进程创建而不是系统启动。
- 证据要成套：`sdbinst.exe` 进程、`.sdb` 文件、`InstalledSDB`、`Custom`、卸载项。
- `Layers` 和 `__COMPAT_LAYER` 是不同问题，不要和 sdb 持久化揉在一起。
- 基线用 **GUID + 文件哈希**；评分叠加来源、位置、目标、写入者。
- `.sdb` 无签名，别指望靠签名判断；完整解析成本高，先做哈希和字符串启发式。
- 要保护自己：Agent 镜像名出现在 `Custom` 下属高危。
- 本文提到的具体参数、键名变体（如 HKCU 位置）、垫片类型对受保护进程的效果，需在目标系统核验，未在真实主机实验。

## 小练习

1. 写一个函数，从 `Custom` 子键下的值名（形如 `{GUID}.sdb`）中提取 GUID，并补单测（大小写、花括号缺失、非 sdb 后缀）。
2. 给 `Assess` 增加"目标是系统进程（`explorer.exe`、`svchost.exe`）"的权重，并说明为什么它不应该和"安全 Agent"同权重。
3. 设计 `.sdb` 的"字符串提取"函数：从二进制里找 UTF-16LE 的 `.dll` 路径，说明误报来源。
4. 画出"数据库安装 → 目标进程创建 → 模块加载"的关联时序，并写出时间窗和键的配置项。
5. 客户全网部署了一个厂商 sdb，你怎么把它安全地纳入基线？需要哪些审批字段？
6. 如果 Agent 自检时发现自己被垫了，上报通道和降级策略怎么设计？
7. 怎么区分 `Layers` 里的 `RUNASADMIN` 是用户手动勾选还是脚本批量写入？
