---
title: "Go 主机安全面试：Windows Update 更新通道劫持与补丁防护降级检测"
date: 2026-12-10 10:30:00
categories:
- Interview
tags:
- go
- interview
- security
- edr
- hids
- windows
- wsus
- update
- privilege-escalation
- detection
---

# Go 主机安全面试：Windows Update 更新通道劫持与补丁防护降级检测

前面写过 Defender 排除项、WDAC/AppLocker、Exploit Protection、ACL 弱化，这一串题都在讲同一件事：**攻击者不一定要攻破系统，他也可以把系统的防护改弱**。Windows Update 恰好是最容易被改、也最容易被忽略的一块。

面试官通常会这样问：攻击者把 `WUServer` 改成自己的服务器，系统会发生什么？`wuauserv` 被停掉算不算降级？组策略下发的更新配置和攻击者手写的怎么区分？`UseWUServer` 这个键没读出来，你敢不敢说它没被改？

这类题考的不是背注册表路径，而是**对"更新通道"这个信任链的理解**：谁决定更新从哪来、这个决定被谁写下来的、客户端拿到的更新包在什么身份下执行、以及当这些前提被改动时，你的 Agent 有没有能力说清楚。

## 岗位场景

```text
攻击者 / 内部误配置改动更新通道
  -> 注册表：WUServer / WUServerFallback / UpdateServiceUrlAlternate /
             UseWUServer / NoAutoUpdate / DisableWindowsUpdateAccess /
             DoNotConnectToWindowsUpdateInternetLocations / TargetReleaseVersionInfo
  -> 服务：wuauserv / UsoSvc / WaaSMedicSvc 的 Start 与 Parameters\ServiceDll
  -> 效果：更新包来源被替换（劫持），或更新通道被整体关闭（降级）
  -> Go Agent：采集快照 -> 与可信基线比对 -> 输出三态结论（confirmed / likely / unknown）
  -> 告警：给出偏离项、基线期望值、缺失的采集覆盖
```

## 高频面试题

### 1. 攻击者劫持 `WUServer` 到底能拿到什么？为什么这是提权路径？

**简洁答案：** `WUServer` 指定 Windows 客户端去哪个服务器拉更新包。如果把它指向攻击者控制的服务器，客户端就会用**高权限（SYSTEM）身份**下载并安装攻击者提供的"更新包"，攻击者因此获得 SYSTEM 级代码执行。这条链路的经典公开研究是 Project Zero 的 WSUSpicious（CVE-2020-1013）。

**关键知识点：**
- 客户端从 WSUS 拉取的是**元数据 + 更新包**，包内包含安装脚本与二进制，WSUS 是微软签名信任链的一环。
- WSUS 默认走 HTTP 8530 / HTTPS 8531；走 HTTP 时流量可被劫持修改，走 HTTPS 时需要攻击者掌握受信任证书或让客户端信任自己的证书。
- 更新安装由 `wuauserv` / Update Orchestrator 触发，安装动作发生在 SYSTEM 上下文中，所以"控制更新源"等于"以 SYSTEM 投递任意代码"。
- 同一机器上的其它更新相关面（`WUServerFallback`、`UpdateServiceUrlAlternate`）同样是可替换的入口，不能只盯 `WUServer` 一个键。

**Go 落地思路：** 采集侧把更新源相关键值统一建模成 `UpdatePolicy`，其中每个键值都带 `Present` 标记。判定侧不写死"某键等于某值就是恶意"，而是**和该主机的可信基线比对**：更新源地址是否落在组织允许的 WSUS 白名单内。白名单为空时只能输出"未知"，不能输出"确认劫持"。

### 2. "键不存在"和"键存在但值为 0" 能一样处理吗？

**简洁答案：** 不能。这是这类检测最容易翻车的地方。键缺失通常意味着"回落默认行为"（比如走默认的 Microsoft Update 通道），而键存在且为 0 是"显式关闭某个开关"。把缺失当成 0，会把大量干净主机误报成"被降级"；反过来把缺失当成"正常"，又会漏掉真实改动。

**关键知识点：**
- 注册表读取必须区分三态：值不存在 / 值为 0 / 值为非 0。
- Go 里 `golang.org/x/sys/windows/registry` 的 `GetIntegerValue` 在键不存在时返回错误，直接把错误吞掉当成 0 是典型的错误实现。
- 同一个策略值在不同 Windows 版本、不同安装形态下可能落在不同路径，逐个候选路径尝试比写死单一路径稳健。
- 判定逻辑应当把"缺失"作为一种正常输入建模，而不是异常兜底。

**Go 落地思路：** 用 `BoolValue{Present, Value}` 和 `StringValue{Present, Value}` 承载读取结果，让"缺失"成为类型系统里的一等公民，而不是靠 error 传播。

```go
// BoolValue 表示一个注册表 DWORD 的读取结果：键值是否存在，以及存在时的取值。
// 区分 "缺失" 与 "存在且为 0" 是更新通道检测的关键：缺失往往意味着回落默认策略，
// 而不是策略被人显式关闭。
type BoolValue struct {
	Present bool
	Value   bool
}

// StringValue 表示一个注册表字符串值的读取结果。
type StringValue struct {
	Present bool
	Value   string
}

// ServiceState 描述一个系统内置服务的关键状态。
type ServiceState struct {
	// Start 对应注册表 Start 值：0=Boot, 1=System, 2=Auto, 3=Manual, 4=Disabled。
	Start uint32
	// ImagePath 是服务可执行文件命令行，来自注册表 ImagePath。
	ImagePath string
	// ServiceDll 是 svchost 共享模式服务实际加载的 DLL 路径，
	// 来自注册表 Parameters\ServiceDll。它才是这类服务的真实劫持目标。
	ServiceDll string
	// Readable 表示当前 Agent 权限下是否成功读取到该服务。
	Readable bool
}

// UpdatePolicy 是一次更新通道策略快照。
type UpdatePolicy struct {
	WUServer                                     StringValue
	WUServerFallback                             StringValue
	UseWUServer                                  BoolValue
	NoAutoUpdate                                 BoolValue
	DisableWindowsUpdateAccess                   BoolValue
	DoNotConnectToWindowsUpdateInternetLocations BoolValue
	TargetReleaseVersionInfo                     StringValue
	UpdateServiceUrlAlternate                    StringValue
	Services                                     map[string]ServiceState
}

// Baseline 是该主机上可信的更新通道基线。
type Baseline struct {
	// AllowedWUServers 是组织内允许的 WSUS 地址，归一化后比较。
	AllowedWUServers []string
	// ExpectServiceStart 记录期望的服务启动类型，键为服务名。
	ExpectServiceStart map[string]uint32
	// ExpectServiceDll 记录期望的服务 ServiceDll 路径。
	ExpectServiceDll map[string]string
	// ExpectTargetRelease 记录期望被允许的版本锁定标识。
	ExpectTargetRelease string
	// AllowPatchManagementDisabled 表示该主机允许关闭自动更新（例如被 SCCM 接管）。
	AllowPatchManagementDisabled bool
}

// Finding 是一条检测结论。
type Finding struct {
	ID         string
	Severity   string
	Confidence string
	Title      string
	Detail     string
}

// NormalizeEndpoint 归一化更新源地址：去空白、转小写、去尾部斜杠。
// 不做 DNS 解析，避免在采集链路引入网络依赖。
func NormalizeEndpoint(raw string) string {
	trimmed := strings.TrimSpace(raw)
	trimmed = strings.TrimRight(trimmed, "/")
	return strings.ToLower(trimmed)
}

func containsEndpoint(list []string, target string) bool {
	for _, item := range list {
		if NormalizeEndpoint(item) == target {
			return true
		}
	}
	return false
}

// Assess 比较当前策略快照与可信基线，输出更新通道降级结论。
// 结论遵循三态：confirmed / likely / unknown。基线缺失时不得直接判定为攻击。
func Assess(base Baseline, cur UpdatePolicy) []Finding {
	var findings []Finding
	add := func(f Finding) {
		findings = append(findings, f)
	}

	ws := NormalizeEndpoint(cur.WUServer.Value)
	useWS := cur.UseWUServer.Present && cur.UseWUServer.Value

	switch {
	case cur.WUServer.Present && ws != "" && useWS:
		if len(base.AllowedWUServers) == 0 {
			add(Finding{
				ID:         "update-source-unknown-baseline",
				Severity:   "medium",
				Confidence: "unknown",
				Title:      "更新源指向 WSUS 服务器，但缺少可信基线",
				Detail: fmt.Sprintf("WUServer=%s 且 UseWUServer=1；未配置基线白名单，无法判定该地址是否被劫持。",
					ws),
			})
		} else if !containsEndpoint(base.AllowedWUServers, ws) {
			add(Finding{
				ID:         "update-source-hijacked",
				Severity:   "high",
				Confidence: "confirmed",
				Title:      "更新源指向基线之外的 WSUS 服务器",
				Detail: fmt.Sprintf("WUServer=%s 不在基线允许列表 [%s] 中，存在更新通道劫持与 SYSTEM 提权风险。",
					ws, strings.Join(base.AllowedWUServers, ", ")),
			})
		}
	case cur.WUServer.Present && ws != "" && !useWS:
		add(Finding{
			ID:         "update-source-residual",
			Severity:   "low",
			Confidence: "likely",
			Title:      "存在 WUServer 配置但 UseWUServer 未启用",
			Detail:     fmt.Sprintf("WUServer=%s 但 UseWUServer 未启用，键残留不等于当前生效路径，不能据此判定劫持。", ws),
		})
	}

	if cur.DisableWindowsUpdateAccess.Present && cur.DisableWindowsUpdateAccess.Value {
		add(Finding{
			ID:         "update-access-disabled",
			Severity:   "high",
			Confidence: "confirmed",
			Title:      "系统被禁止访问 Windows Update",
			Detail:     "DisableWindowsUpdateAccess=1 会切断更新通道，属于明确的防护降级。",
		})
	}

	if cur.NoAutoUpdate.Present && cur.NoAutoUpdate.Value && !base.AllowPatchManagementDisabled {
		add(Finding{
			ID:         "auto-update-disabled",
			Severity:   "medium",
			Confidence: "confirmed",
			Title:      "自动更新被关闭",
			Detail:     "NoAutoUpdate=1 且基线未允许关闭补丁管理，补丁缺口会持续累积。",
		})
	}

	if cur.TargetReleaseVersionInfo.Present && cur.TargetReleaseVersionInfo.Value != "" {
		switch {
		case base.ExpectTargetRelease == "":
			add(Finding{
				ID:         "target-release-unknown-baseline",
				Severity:   "low",
				Confidence: "unknown",
				Title:      "主机存在版本锁定，但基线未定义期望版本",
				Detail: fmt.Sprintf("TargetReleaseVersionInfo=%s；缺少基线，无法判断该锁定是否符合预期。",
					cur.TargetReleaseVersionInfo.Value),
			})
		case base.ExpectTargetRelease != cur.TargetReleaseVersionInfo.Value:
			add(Finding{
				ID:         "target-release-changed",
				Severity:   "medium",
				Confidence: "confirmed",
				Title:      "版本锁定与基线不一致",
				Detail: fmt.Sprintf("TargetReleaseVersionInfo=%s，基线期望 %s；版本锁定会让主机长期停留在旧版本。",
					cur.TargetReleaseVersionInfo.Value, base.ExpectTargetRelease),
			})
		}
	}

	names := make([]string, 0, len(cur.Services))
	for name := range cur.Services {
		names = append(names, name)
	}
	sort.Strings(names)

	for _, name := range names {
		state := cur.Services[name]
		if !state.Readable {
			add(Finding{
				ID:         "service-unreadable",
				Severity:   "info",
				Confidence: "unknown",
				Title:      "更新服务状态不可读",
				Detail:     fmt.Sprintf("服务 %s 的注册表状态读取失败，覆盖缺口导致该服务无法纳入判定。", name),
			})
			continue
		}
		if want, ok := base.ExpectServiceStart[name]; ok && state.Start != want {
			severity, title := "medium", "更新服务启动类型与基线不一致"
			if state.Start == 4 {
				severity, title = "high", "更新服务被禁用"
			}
			add(Finding{
				ID:         "service-start-changed",
				Severity:   severity,
				Confidence: "confirmed",
				Title:      title,
				Detail:     fmt.Sprintf("服务 %s 的 Start=%d，基线期望 Start=%d。", name, state.Start, want),
			})
		}
		if want, ok := base.ExpectServiceDll[name]; ok &&
			!strings.EqualFold(strings.TrimSpace(want), strings.TrimSpace(state.ServiceDll)) {
			add(Finding{
				ID:         "service-dll-changed",
				Severity:   "critical",
				Confidence: "confirmed",
				Title:      "更新服务加载的 DLL 被替换",
				Detail: fmt.Sprintf("服务 %s 的 ServiceDll=%q 与基线 %q 不一致，svchost 共享模式服务由此加载任意 SYSTEM 进程。",
					name, state.ServiceDll, want),
			})
		}
	}

	return findings
}
```

上面这段是纯判定逻辑，不碰任何平台 API，可以在本地跑表驱动测试。几个设计点值得在面试里讲：

- `NormalizeEndpoint` 只做去空白、转小写、去尾斜杠，**不做 DNS 解析**。采集链路里引入网络依赖会引入超时和不确定性问题，地址归一化应在字符串层完成。
- `UseWUServer` 必须读**存在且为真**才算启用；键缺失时按"未启用"处理，走 `update-source-residual` 这条低危结论，而不是直接判定劫持。
- 基线缺失时（`AllowedWUServers` 为空）输出 `unknown` 而不是 `confirmed`。这是"证据不足"和"确认攻击"的区别。

### 3. 哪些注册表键会构成更新通道降级？它们的语义有什么区别？

**简洁答案：** 大致分三类：**改更新源**（`WUServer`、`WUServerFallback`、`UpdateServiceUrlAlternate`）、**关更新能力**（`DisableWindowsUpdateAccess`、`DoNotConnectToWindowsUpdateInternetLocations`、`NoAutoUpdate`）、**钉死版本**（`TargetReleaseVersion` / `TargetReleaseVersionInfo`）。

**关键知识点：**
- `DisableWindowsUpdateAccess` 语义是"系统被禁止访问 Windows Update"，属于能力剥夺，风险高。
- `DoNotConnectToWindowsUpdateInternetLocations` 是"不允许连接公网更新源"，在内网隔离环境里可能是**合法配置**，所以它单独看只能定到中等风险，需要结合"是否配了内网 WSUS"一起看。
- `NoAutoUpdate` 表示不自动安装更新。但在被 SCCM / Intune 等第三方补丁管理接管的主机上，关闭自动更新是**正常运维行为**，把它当攻击会产生典型误报。
- `TargetReleaseVersionInfo` 用于把系统锁在某个版本。如果基线期望的是新版本而现场锁在旧版本，意味着这台机器实际上不会再收到该版本之后的补丁。
- 这些键分布在机器策略路径（`Policies\...`）和当前版本路径（`CurrentVersion\...`）下，采集时都要覆盖。

**Go 落地思路：** 每个降级项单独成一个 `Finding`，带 `Severity`、`Confidence`、`Detail`。`Detail` 里要同时写出"当前值"和"基线期望值"，客服和客户才能自己判断要不要处置。

### 4. `wuauserv` 被禁用和 `ImagePath` 被改，哪个更危险？

**简洁答案：** 都危险，但机制不同。`Start=4`（Disabled）意味着更新服务根本不启动，属于**降级**；而服务可执行文件或加载的 DLL 被替换则是**直接提权**，因为这些服务以 SYSTEM 运行。

**关键知识点：**
- `wuauserv`（Windows Update）、`UsoSvc`（Update Orchestrator Service）、`WaaSMedicSvc`（Windows Update Medic Service）是更新链路上三个关键服务，其中 Medic 角色负责修复损坏的更新组件，是攻击者关闭更新后用来"自愈"的对象，因此也常被一并针对。
- 这三个服务大多跑在 **svchost 共享模式**下：`ImagePath` 通常是 `%SystemRoot%\system32\svchost.exe -k <组名>`，各服务通过注册表 `Parameters\ServiceDll` 指定自己真正加载的 DLL。
- 因此**只看 `ImagePath` 会漏掉真正的劫持点**。真正该盯的是 `HKLM\SYSTEM\CurrentControlSet\Services\<服务名>\Parameters\ServiceDll`——把它指向攻击者 DLL，服务启动时就会以 SYSTEM 加载它。
- 服务 `Start` 取值：`0=Boot, 1=System, 2=Auto, 3=Manual, 4=Disabled`。`Manual` 与 `Disabled` 的区别在于前者仍可被触发启动。

**Go 落地思路：** 服务采集要同时取 `Start`、`ImagePath` 和 `Parameters\ServiceDll`。基线里对三者的期望值分开存，命中 DLL 变更直接给 critical。

```go
var (
	// policyUpdatePaths 列出 Windows Update 机器策略的候选注册表路径。
	// Policies 路径由组策略写入，CurrentVersion 路径部分安装会使用。
	policyUpdatePaths = []string{
		`SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate`,
		`SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate`,
	}
	// policyUpdateAUPaths 列出自动更新高级策略（AU 子键）的候选路径。
	policyUpdateAUPaths = []string{
		`SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU`,
		`SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update`,
	}
)

const servicesKey = `SYSTEM\CurrentControlSet\Services`

// readDWORD 从注册表读取一个 DWORD 值。键值缺失时返回 Present=false，
// 而不是当作 0 —— 缺失与显式为 0 的含义完全不同。
func readDWORD(root registry.Key, path, name string) logic.BoolValue {
	key, err := registry.OpenKey(root, path, registry.QUERY_VALUE)
	if err != nil {
		return logic.BoolValue{}
	}
	defer key.Close()

	value, _, err := key.GetIntegerValue(name)
	if err != nil {
		return logic.BoolValue{}
	}
	return logic.BoolValue{Present: true, Value: value != 0}
}

// readDWORDFrom 从多个候选路径依次读取 DWORD，返回第一个命中项。
// 同一个策略值在部分版本上会落在不同路径下，逐个尝试比写死单一路径稳健。
func readDWORDFrom(root registry.Key, paths []string, name string) logic.BoolValue {
	for _, path := range paths {
		if value := readDWORD(root, path, name); value.Present {
			return value
		}
	}
	return logic.BoolValue{}
}

// readString 从注册表读取一个字符串值。
func readString(root registry.Key, path, name string) logic.StringValue {
	key, err := registry.OpenKey(root, path, registry.QUERY_VALUE)
	if err != nil {
		return logic.StringValue{}
	}
	defer key.Close()

	value, _, err := key.GetStringValue(name)
	if err != nil {
		return logic.StringValue{}
	}
	return logic.StringValue{Present: true, Value: value}
}

// readService 读取服务的 Start、ImagePath 与 ServiceDll。
func readService(name string) logic.ServiceState {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, servicesKey+`\`+name, registry.QUERY_VALUE)
	if err != nil {
		return logic.ServiceState{Readable: false}
	}
	defer key.Close()

	start, _, err := key.GetIntegerValue("Start")
	if err != nil {
		return logic.ServiceState{Readable: false}
	}
	imagePath, _, err := key.GetStringValue("ImagePath")
	if err != nil {
		imagePath = ""
	}

	serviceDll := ""
	if params, err := registry.OpenKey(registry.LOCAL_MACHINE,
		servicesKey+`\`+name+`\Parameters`, registry.QUERY_VALUE); err == nil {
		serviceDll, _, _ = params.GetStringValue("ServiceDll")
		params.Close()
	}

	return logic.ServiceState{
		Start:      uint32(start),
		ImagePath:  imagePath,
		ServiceDll: serviceDll,
		Readable:   true,
	}
}

// CollectUpdatePolicy 采集一次更新通道策略快照。
func CollectUpdatePolicy() (logic.UpdatePolicy, error) {
	policy := logic.UpdatePolicy{
		WUServer:         readString(registry.LOCAL_MACHINE, policyUpdatePaths[0], "WUServer"),
		WUServerFallback: readString(registry.LOCAL_MACHINE, policyUpdatePaths[0], "WUServerFallback"),
		UseWUServer:      readDWORDFrom(registry.LOCAL_MACHINE, policyUpdateAUPaths, "UseWUServer"),
		NoAutoUpdate:     readDWORDFrom(registry.LOCAL_MACHINE, policyUpdateAUPaths, "NoAutoUpdate"),
		DisableWindowsUpdateAccess: readDWORDFrom(registry.LOCAL_MACHINE, policyUpdatePaths,
			"DisableWindowsUpdateAccess"),
		DoNotConnectToWindowsUpdateInternetLocations: readDWORDFrom(registry.LOCAL_MACHINE, policyUpdatePaths,
			"DoNotConnectToWindowsUpdateInternetLocations"),
		TargetReleaseVersionInfo: readString(registry.LOCAL_MACHINE, policyUpdatePaths[0],
			"TargetReleaseVersionInfo"),
		UpdateServiceUrlAlternate: readString(registry.LOCAL_MACHINE, policyUpdatePaths[0],
			"UpdateServiceUrlAlternate"),
		Services: map[string]logic.ServiceState{},
	}

	for _, name := range []string{"wuauserv", "UsoSvc", "WaaSMedicSvc"} {
		policy.Services[name] = readService(name)
	}

	return policy, nil
}

// DescribePolicy 生成人类可读的一行摘要，便于写入日志与告警证据。
func DescribePolicy(policy logic.UpdatePolicy) string {
	parts := []string{
		fmt.Sprintf("WUServer=%s(present=%t)", policy.WUServer.Value, policy.WUServer.Present),
		fmt.Sprintf("UseWUServer=%t", policy.UseWUServer.Value),
		fmt.Sprintf("NoAutoUpdate=%t", policy.NoAutoUpdate.Value),
		fmt.Sprintf("DisableWindowsUpdateAccess=%t", policy.DisableWindowsUpdateAccess.Value),
	}
	names := make([]string, 0, len(policy.Services))
	for name := range policy.Services {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		state := policy.Services[name]
		if !state.Readable {
			parts = append(parts, fmt.Sprintf("%s=unreadable", name))
			continue
		}
		parts = append(parts, fmt.Sprintf("%s(start=%d,image=%s,dll=%s)", name, state.Start,
			strings.TrimSpace(state.ImagePath), strings.TrimSpace(state.ServiceDll)))
	}
	return strings.Join(parts, " ")
}
```

注意这段采集代码里的两个细节：

- `readDWORDFrom` / `readStringFrom` 逐个候选路径尝试，命中即返回；`readDWORD` / `readString` 自身不吞错误语义，而是把"键不存在"翻译成 `Present=false`。
- `readService` 对 `ServiceDll` 单独开子键读取，读不到时留空字符串而不是报错——因为 `ServiceDll` 缺失本身是合法的，只是不提供该证据。

### 5. 组策略下发的合法更新配置，怎么和攻击者手写的区分？

**简洁答案：** 靠**来源与变更链**，不靠最终值。同一个 `WUServer` 值可能来自域组策略、SCCM/MDM 下发，也可能来自本地管理员或攻击者手工写。必须把"策略来源"和"变更过程"作为独立证据采集。

**关键知识点：**
- 机器策略路径下的值通常由组策略刷新写入；组策略刷新本身有 Windows 日志与事件可查。
- 注册表审计（`Microsoft-Windows-Security-Auditing`，对象访问事件）可以捕获对策略键的写入，需要提前开启相应子 auditing 策略，否则属于**采集覆盖缺口**。
- 进程维度同样重要：谁写了这个键？是 `svchost`（组策略刷新）、某个补丁管理 agent，还是一个从用户目录运行的命令行工具？
- 合法变更与攻击的差别往往不在键值本身，而在**上下文**：有没有域、有没有对应的管理面、变更进程是否可信、变更之后有没有后续的落地与提权行为。

**Go 落地思路：** 在事件模型里把更新策略变更拆成独立的事件类型，`source` 字段显式区分 `group_policy` / `management_agent` / `local_process` / `unknown`。判定层对 `source=unknown` 的变更给 `likely` 而不是 `confirmed`。白名单要绑定"来源 + 键 + 值 + 时间窗"，不要只看值。

### 6. Go Agent 怎么把这类规则跑得又快又省？

**简洁答案：** 采集与判定分层。采集层负责把平台差异（注册表、服务）封装成不可变快照，判定层是纯函数，吃快照和基线吐结论。

**关键知识点：**
- 纯函数判定层可以直接用表驱动测试覆盖各种组合，也方便离线 replay 历史快照做规则回归。
- 判定层的输入应该是**结构化快照**，不是"边查边判"。边查边判会让同一次扫描里前后读到不同状态，结论不可复现。
- 注册表读取是相对慢的 I/O。快照应当低频采集（例如几分钟一次或事件驱动），而不是每次判定都读一遍。
- 结论要带规则版本号和 Agent 版本，便于线上问题定位时判断"是旧规则漏报还是采集没覆盖"。

**Go 落地思路：** `CollectUpdatePolicy` 返回一个快照，`Assess(base, cur)` 是纯函数。表驱动测试如下：

```go
func TestAssessUpdateSourceHijack(t *testing.T) {
	cases := []struct {
		name      string
		base      Baseline
		cur       UpdatePolicy
		wantID    string
		wantFound bool
		wantConf  string
	}{
		{
			name: "wuserver not in baseline is confirmed hijack",
			base: Baseline{AllowedWUServers: []string{"http://wsus.corp.example:8530"}},
			cur: UpdatePolicy{
				WUServer:    StringValue{Present: true, Value: "HTTP://WSUS.EVIL.example:8530/"},
				UseWUServer: BoolValue{Present: true, Value: true},
			},
			wantID:    "update-source-hijacked",
			wantFound: true,
			wantConf:  "confirmed",
		},
		{
			name: "wuserver in baseline produces no finding",
			base: Baseline{AllowedWUServers: []string{"http://wsus.corp.example:8530"}},
			cur: UpdatePolicy{
				WUServer:    StringValue{Present: true, Value: "http://wsus.corp.example:8530"},
				UseWUServer: BoolValue{Present: true, Value: true},
			},
			wantFound: false,
		},
		{
			name: "missing baseline yields unknown confidence",
			base: Baseline{},
			cur: UpdatePolicy{
				WUServer:    StringValue{Present: true, Value: "http://wsus.corp.example:8530"},
				UseWUServer: BoolValue{Present: true, Value: true},
			},
			wantID:    "update-source-unknown-baseline",
			wantFound: true,
			wantConf:  "unknown",
		},
		{
			name: "missing UseWUServer key is not treated as enabled",
			base: Baseline{AllowedWUServers: []string{"http://wsus.corp.example:8530"}},
			cur: UpdatePolicy{
				WUServer: StringValue{Present: true, Value: "http://attacker.example:8530"},
			},
			wantID:    "update-source-residual",
			wantFound: true,
			wantConf:  "likely",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			findings := Assess(tc.base, tc.cur)
			var got *Finding
			for i := range findings {
				if findings[i].ID == tc.wantID {
					got = &findings[i]
					break
				}
			}
			if !tc.wantFound {
				if got != nil {
					t.Fatalf("did not expect finding %s, got %+v", tc.wantID, got)
				}
				return
			}
			if got == nil {
				t.Fatalf("expected finding %s, got %+v", tc.wantID, findings)
			}
			if got.Confidence != tc.wantConf {
				t.Fatalf("confidence = %s, want %s", got.Confidence, tc.wantConf)
			}
		})
	}
}

func TestAssessServiceTampering(t *testing.T) {
	base := Baseline{
		ExpectServiceStart: map[string]uint32{"wuauserv": 3},
		ExpectServiceDll:   map[string]string{"wuauserv": `%SystemRoot%\system32\svchost.exe`},
	}

	t.Run("disabled service is high severity", func(t *testing.T) {
		findings := Assess(base, UpdatePolicy{Services: map[string]ServiceState{
			"wuauserv": {Start: 4, Readable: true},
		}})
		var hit *Finding
		for i := range findings {
			if findings[i].ID == "service-start-changed" {
				hit = &findings[i]
			}
		}
		if hit == nil {
			t.Fatalf("expected service-start-changed, got %+v", findings)
		}
		if hit.Severity != "high" {
			t.Fatalf("severity = %s, want high", hit.Severity)
		}
	})

	t.Run("service dll change is critical", func(t *testing.T) {
		findings := Assess(base, UpdatePolicy{Services: map[string]ServiceState{
			"wuauserv": {Start: 3, ServiceDll: `C:\Users\Public\evil.dll`, Readable: true},
		}})
		var hit *Finding
		for i := range findings {
			if findings[i].ID == "service-dll-changed" {
				hit = &findings[i]
			}
		}
		if hit == nil {
			t.Fatalf("expected service-dll-changed, got %+v", findings)
		}
		if hit.Severity != "critical" {
			t.Fatalf("severity = %s, want critical", hit.Severity)
		}
	})

	t.Run("unreadable service yields unknown not silent pass", func(t *testing.T) {
		findings := Assess(base, UpdatePolicy{Services: map[string]ServiceState{
			"wuauserv": {Readable: false},
		}})
		var hit *Finding
		for i := range findings {
			if findings[i].ID == "service-unreadable" {
				hit = &findings[i]
			}
		}
		if hit == nil {
			t.Fatalf("expected service-unreadable, got %+v", findings)
		}
		if hit.Confidence != "unknown" {
			t.Fatalf("confidence = %s, want unknown", hit.Confidence)
		}
	})
}
```

### 7. 线上客户反馈"更新策略被改了"，你怎么排查？

**简洁答案：** 按"确认事实 → 定位来源 → 判断影响 → 给出处置"四步走，并且全程区分已确认事实和推测。

**关键知识点：**
- 先看 Agent 的原始快照与告警证据，确认是哪个键、哪个服务、偏离了哪条基线。
- 再看变更来源：这个值是组策略刷新的、还是某个进程写的？查注册表审计事件和进程创建事件。
- 再看影响面：`WUServer` 被换但服务仍正常，客户端可能已经拉到过恶意包，要**回溯历史更新记录**，而不只是修当前配置。
- 如果 `ServiceDll` 被改，说明已经发生过 SYSTEM 级代码执行，需要按入侵事件处理（排查落地文件、横向移动、凭据使用），不能只改注册表了事。
- 修复动作要考虑 GPO 会把本地值改回去，需要在策略源头上修。

**Go 落地思路：** 结论里保留 `Detail`（当前值 vs 基线期望）、`Confidence`、以及基线版本，方便客服直接向客户复述。修复后重新采集快照，用同一个 `Assess` 验证结论消失——这本身就是一条可回归的验收用例。

### 8. 这类检测在产品上怎么定位比较合适？

**简洁答案：** 定位为**补丁防护基线偏离**，而不是"入侵告警"。它的价值在于回答"这台机器还在正常打补丁吗"，往往与资产、合规、漏洞管理联动。

**关键知识点：**
- 单独看"更新被关闭"不是入侵证据，大量主机因为业务稳定性要求关闭自动更新。所以默认应该是**状态类结论 + 中低风险**，只有在叠加"服务被篡改""更新源被替换"这类强证据时才升级为高危。
- 与其他检测联动更有价值：更新通道被改 + 出现异常 SYSTEM 进程 + 可疑落地文件，三者叠加才构成完整的入侵叙事。
- 产品化形态可以是"补丁健康度"面板：最后成功更新时间、补丁滞后天数、更新源健康度、被策略接管的设备占比。

**Go 落地思路：** 把 `Severity` 与 `Confidence` 分开输出，不要合成一个分数。前者回答"如果这是攻击，后果多大"，后者回答"我们有多确定"。合成单一分数会丢掉"缺基线所以不确定"这个重要信息。

## 学习要点与知识点

| 方向 | 要点 |
| --- | --- |
| Windows 更新机制 | WSUS 更新源、Update Orchestrator、Windows Update Medic、svchost 共享服务模式 |
| 注册表 | 机器策略路径 vs 当前版本路径、DWORD 与 SZ 的读取差异、键缺失语义 |
| 服务 | `Start` 取值、`ImagePath` 与 `Parameters\ServiceDll` 的区别、SYSTEM 运行上下文 |
| 攻击面 | WSUS 劫持（CVE-2020-1013 / WSUSpicious）、更新源替换、补丁通道关闭 |
| 检测工程 | 三态结论、基线差分、来源归因、采集覆盖缺口显式建模 |
| Go 工程 | 纯函数判定层 + 平台采集层、表驱动测试、快照不可变、离线 replay |

## 小练习

1. 扩展 `UpdatePolicy`，采集 `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate` 下的 `UpdateServiceUrlAlternate`，并为"地址不在白名单"写一条 `Finding`。
2. 把 `Start` 的判定从"与基线不一致"扩展成三态：基线期望 Manual 但实际 Disabled 记 high，实际 Auto（异常常驻）记 medium，实际 Manual 记正常。写表驱动测试覆盖这四种情况。
3. 设计一个 `ServiceState` 的快照扩展：增加 `LastWriteTime`（服务注册表键最后写入时间）和 `SvnRevision`，用于在"基线不一致"之外判断"近期刚被改过"。
4. 为 `TargetReleaseVersionInfo` 增加解析：把 `23H2`、`24H2` 这类标识解析成可比较的版本序号，并支持基线为"不低于某版本"这种区间基线。
5. 写一个纯函数 `DiffPolicy(before, after UpdatePolicy) []Finding`，只报告两次快照之间**发生变化**的项，用于"策略变更事件"场景而不是"定时巡检"场景。
6. 设计一个降噪规则：某主机已由 SCCM 接管（存在对应的管理 agent 且策略来源为 management_agent）时，`NoAutoUpdate=1` 不再单独告警，但要在资产视图里标注"补丁管理由第三方接管"。

## 参考

- Project Zero, *Using Windows Update for defense evasion and privilege escalation*（WSUSpicious / CVE-2020-1013）
- Microsoft Learn, Windows Update Client 事件与更新代理排障文档
- Microsoft Learn, `UpdateServiceUrlAlternate` 与更新服务注册相关组策略说明
