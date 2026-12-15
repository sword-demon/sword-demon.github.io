---
title: "Go 主机安全面试：Windows UAC 绕过与自动提升程序劫持检测"
date: 2026-12-08 10:30:00
categories:
- Interview
tags:
- go
- interview
- security
- edr
- hids
- windows
- uac
- privilege-escalation
- detection
---

# Go 主机安全面试：Windows UAC 绕过与自动提升程序劫持检测

前面写过令牌模拟、Print Spooler、BYOVD 等 Windows 提权题。**UAC（用户账户控制）绕过**是另一类高频题：攻击者已经以"管理员组成员"身份跑着一个**中等完整性**的进程，想悄悄拿到**高完整性**（完全管理员权限），又不想弹出那个确认框。

面试官常追问：UAC 到底是不是安全边界？什么叫"自动提升（autoElevate）"？`fodhelper.exe` 这类绕过为什么只需要写 HKCU？Go Agent 怎么把"写注册表 -> 启动系统程序 -> 出现高权限子进程"串起来，又不误伤正常软件？

## 岗位场景

```text
Windows 终端（管理员组用户日常登录）
  -> 采集：HKCU\Software\Classes 下的注册表写入、进程创建（含完整性级别、令牌提升类型）、
           系统自动提升程序的启动、UAC 相关策略值
  -> 标准化 actor、父子进程、UserSID、IntegrityLevel、ElevationType
  -> 按时间窗口关联"写入 -> 自动提升程序启动 -> 高完整性子进程"
  -> 输出：谁在什么时候借谁提升了权限、UAC 策略是否被削弱
```

这类题考的不是背某个工具名，而是**对令牌/完整性模型的理解、对"为什么 HKCU 可被利用"的机制推理、证据链关联与误报治理**。

## 高频面试题

### 1. UAC 做了什么？它是安全边界吗？

简洁答案：管理员组用户登录后，系统给他**两个令牌**：一个被过滤的**受限令牌**（中等完整性，日常使用）和一个**完整令牌**（高完整性）。需要管理员权限时，通过 UAC 提升（弹窗确认，或符合条件时自动提升）才用完整令牌。UAC 的目标是**让用户"有感知地"使用管理员权限**，而不是隔离恶意代码——微软自己的服务准则也不把 UAC 绕过当作安全边界漏洞（需按最新官方说明核验）。

关键知识点：
- 令牌属性：`TokenElevationType`（Default / Full / Limited）、`TokenIntegrityLevel`（Medium / High / System）、`TokenLinkedToken`（受限令牌关联的完整令牌）。
- 标准用户没有完整令牌可关联，提升时需要输入管理员凭据；管理员组用户则是"点一下确认"。
- 因此"UAC 绕过"检测的价值在于**发现攻击者在无提示地提权**，而不是指望它挡住攻击。

Go 落地：事件模型里同时保存 `IntegrityLevel` 和 `ElevationType`，两者组合判断"这个进程是不是被提升过"，不要只看是否管理员组成员。

### 2. 什么是自动提升（autoElevate）程序？为什么它们是攻击面？

简洁答案：部分 Windows 自带程序在清单（manifest）里声明 `autoElevate`，并且位于受信目录（如 `System32`）、由微软签名，由 Application Information 服务（`appinfo`）启动时**不弹窗就直接以高完整性运行**。攻击者如果能让这类程序"去执行我指定的东西"，就拿到了无提示的高权限执行。

关键知识点：
- 自动提升有条件：受信目录、有效签名、清单声明，且（在默认设置下）调用者是管理员组的中等完整性进程。具体判定细节随版本变化，需按目标系统核验。
- 常见被借用的程序有 `fodhelper.exe`、`eventvwr.exe`、`sdclt.exe`、`computerdefaults.exe` 等；具体清单会随系统版本和补丁变化，**不要把名单写死当作完整**。
- 攻击面不在程序本身有漏洞，而在**它启动时会去读取当前用户可写的位置**（注册表 HKCU、环境变量、搜索路径）。

Go 落地：维护一份"自动提升程序 -> 它所读取的用户可写配置位置"的映射表（数据驱动，可热更新），而不是在代码里写 if 链。

### 3. 为什么只写 HKCU 就能完成绕过？

简洁答案：Windows 读取类注册（COM / 文件关联 / 协议处理）时，会把 `HKLM\Software\Classes` 和 `HKCU\Software\Classes` **合并**成 `HKCR` 视图，且**用户层优先**。中等完整性进程对自己的 HKCU 有写权限，于是可以为某个协议或文件类型**抢先登记一个处理命令**。自动提升程序在高完整性下读取该位置，就会执行攻击者指定的命令，且继承高完整性。

关键知识点：
- 经典例子：`fodhelper.exe` 启动时查询 `ms-settings` 协议的处理命令，对应键 `HKCU\Software\Classes\ms-settings\Shell\Open\command`；`eventvwr.exe` 对应 `mscfile`。这些键默认在 HKCU 下并不存在，**"本来不存在、被突然创建"本身就是强信号**。
- 有的变种需要在键里放一个空的 `DelegateExecute` 值，让系统走默认命令分支；是否需要取决于具体程序，需核验。
- 写入的主体是普通中等完整性进程，操作本身（写自己的 HKCU）**完全合法**，所以不能靠"拦截写入"来防，要靠**关联**。

Go 落地：注册表事件要保留完整键路径和写入方进程，规范化时把 `HKU\<SID>\...` 与 `HKCU\...` 统一成同一种形式，否则同一个键会匹配不上。

### 4. 除了 HKCU 劫持，还有哪些常见手法？

简洁答案：大致三类思路——**劫持自动提升程序读取的位置**（注册表、环境变量如 `windir`、DLL 搜索路径）、**滥用提升型 COM 接口**（部分 COM 类允许通过 elevation moniker 以高完整性实例化，被借用来执行命令）、**伪造受信目录**（例如构造带尾部空格的 `C:\Windows \System32` 目录，欺骗"是否在受信目录"的判定，曾被公开讨论，是否仍有效需核验补丁状态）。

关键知识点：
- 环境变量类：自动或计划任务以高权限展开 `%windir%` 一类变量时，若来源可被用户覆盖，就能改变执行目标。
- COM 类：关注 `CMSTPLUA` 一类提升型 COM 对象被非常规进程实例化；Agent 能否看到取决于是否采集 COM 激活事件，往往拿不到，需要退化为"异常进程 -> 高权限子进程"的结果型检测。
- 各变种会被补丁逐个堵上，也会有新的出现，**检测不要绑定单个变种的特征**，要抓共同点：**中等完整性进程做了铺垫，随后某个自动提升程序派生出高完整性子进程**。

Go 落地：规则分两层——变种特征规则（精确、低误报、易过期）与结果型规则（"自动提升程序 -> 高完整性非常规子进程"，覆盖面广）。

### 5. 怎么把写入、启动、子进程关联起来？（核心题）

简洁答案：以**高完整性子进程**为锚点——它的父进程是自动提升程序、令牌是完整提升、且不是该程序的正常子进程。然后回溯一个短窗口（几秒），找**同一用户**对**该程序对应劫持键**的写入。三者齐全是高置信，只有第一项是中置信（可能键已被清理或事件丢失），写入存在但没出现子进程说明可能尝试失败。

关键知识点：
- 攻击者常在得手后**立即删除劫持键**，所以不能只做定时快照扫描，要吃事件流。
- 关联必须带上 UserSID：否则别的用户的无关写入会被错误关联。
- 要有"正常子进程白名单"：例如 `eventvwr.exe` 正常会启动 `mmc.exe`，不能一见高权限子进程就报警。

```go
package logic

import (
	"path/filepath"
	"strings"
	"time"
)

type RegWrite struct {
	PID     uint32
	UserSID string
	Image   string
	Key     string
	Time    time.Time
}

type ProcStart struct {
	PID         uint32
	UserSID     string
	Image       string
	ParentImage string
	Integrity   string
	Elevation   string
	Time        time.Time
}

type Finding struct {
	Level   string
	Reasons []string
}

var hijackTargets = map[string]string{
	`software\classes\ms-settings\shell\open\command`: "fodhelper.exe",
	`software\classes\mscfile\shell\open\command`:     "eventvwr.exe",
	`software\classes\folder\shell\open\command`:      "sdclt.exe",
}

var legitChildren = map[string]map[string]bool{
	"eventvwr.exe": {"mmc.exe": true},
}

func NormalizeKey(raw string) string {
	key := strings.ToLower(strings.ReplaceAll(raw, "/", `\`))
	if strings.HasPrefix(key, `hku\`) {
		parts := strings.SplitN(key, `\`, 3)
		if len(parts) == 3 {
			return parts[2]
		}
	}
	return strings.TrimPrefix(key, `hkcu\`)
}

func isAutoElevateTarget(image string) bool {
	for _, target := range hijackTargets {
		if target == image {
			return true
		}
	}
	return false
}

func base(path string) string {
	return strings.ToLower(filepath.Base(strings.ReplaceAll(path, `\`, "/")))
}

func Assess(writes []RegWrite, start ProcStart, window time.Duration) Finding {
	parent := base(start.ParentImage)
	if !isAutoElevateTarget(parent) {
		return Finding{Level: "none"}
	}
	if start.Integrity != "high" || start.Elevation != "full" {
		return Finding{Level: "none"}
	}
	if legitChildren[parent][base(start.Image)] {
		return Finding{Level: "none"}
	}
	reasons := []string{"高完整性子进程由自动提升程序 " + parent + " 派生"}
	for _, write := range writes {
		key := NormalizeKey(write.Key)
		if hijackTargets[key] != parent || write.UserSID != start.UserSID {
			continue
		}
		gap := start.Time.Sub(write.Time)
		if gap < 0 || gap > window {
			continue
		}
		reasons = append(reasons, "同用户在 "+gap.Round(time.Millisecond).String()+" 前写入 "+key+"，写入方 "+write.Image)
		return Finding{Level: "high", Reasons: reasons}
	}
	reasons = append(reasons, "窗口内未见对应 HKCU 劫持写入，可能键已被清理或事件丢失")
	return Finding{Level: "medium", Reasons: reasons}
}
```

这段只做纯判定：输入是已经标准化的事件，没有任何 I/O，所以单测可以直接覆盖"高/中/无/过期写入/他人写入/合法子进程/非提升进程"。

### 6. 怎么检查 UAC 本身有没有被削弱？

简洁答案：读取 `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System` 下的关键值：`EnableLUA`（0 表示关闭管理员批准模式）、`ConsentPromptBehaviorAdmin`（0 表示管理员提升不提示，2 表示在安全桌面提示同意，5 是常见默认，具体取值含义需按官方文档核验）、`PromptOnSecureDesktop`（0 表示提示不在安全桌面显示）。关闭或降低这些项，等于让"绕过"变成"无需绕过"。

关键知识点：
- 这些值多数修改后需要重启或重新登录才完全生效；注册表值是"意图"，当前进程令牌才是"事实"。
- **值缺失 != 被关闭**：缺失走系统默认，应输出 `unknown`，而不是当作异常或正常。
- 同时关注 `FilterAdministratorToken`、`LocalAccountTokenFilterPolicy` 等与远程管理令牌过滤相关的值，它们影响的是网络登录场景，不要和本地 UAC 混为一谈。

```go
package logic

type UACPolicy struct {
	EnableLUA                  *uint32
	ConsentPromptBehaviorAdmin *uint32
	PromptOnSecureDesktop      *uint32
}

type Posture struct {
	Level   string
	Reasons []string
}

func EvaluatePosture(policy UACPolicy) Posture {
	if policy.EnableLUA == nil {
		return Posture{Level: "unknown", Reasons: []string{"EnableLUA 缺失，无法判断 UAC 是否启用"}}
	}
	if *policy.EnableLUA == 0 {
		return Posture{Level: "critical", Reasons: []string{"EnableLUA=0：管理员批准模式关闭，所有管理员进程默认高完整性"}}
	}
	if policy.ConsentPromptBehaviorAdmin == nil {
		return Posture{Level: "unknown", Reasons: []string{"ConsentPromptBehaviorAdmin 缺失，默认值需按系统版本核验"}}
	}
	if *policy.ConsentPromptBehaviorAdmin == 0 {
		return Posture{Level: "weak", Reasons: []string{"ConsentPromptBehaviorAdmin=0：管理员提升不再提示"}}
	}
	if policy.PromptOnSecureDesktop != nil && *policy.PromptOnSecureDesktop == 0 {
		return Posture{Level: "reduced", Reasons: []string{"PromptOnSecureDesktop=0：提示不在安全桌面显示"}}
	}
	return Posture{Level: "ok"}
}
```

### 7. Go 里怎么读这些策略值？

简洁答案：用 `golang.org/x/sys/windows/registry` 读 `REG_DWORD`，**区分"键/值不存在"和"读取失败"**：不存在返回 `nil`（对应 `unknown`），其他错误向上返回，不要吞掉。

```go
//go:build windows

package winio

import (
	"errors"

	"golang.org/x/sys/windows/registry"

	"uaccheck/logic"
)

const systemPolicyKey = `SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System`

func readDWORD(key registry.Key, name string) (*uint32, error) {
	value, _, err := key.GetIntegerValue(name)
	if errors.Is(err, registry.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	dword := uint32(value)
	return &dword, nil
}

func ReadUACPolicy() (logic.UACPolicy, error) {
	var policy logic.UACPolicy
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, systemPolicyKey, registry.QUERY_VALUE)
	if err != nil {
		return policy, err
	}
	defer key.Close()

	if policy.EnableLUA, err = readDWORD(key, "EnableLUA"); err != nil {
		return policy, err
	}
	if policy.ConsentPromptBehaviorAdmin, err = readDWORD(key, "ConsentPromptBehaviorAdmin"); err != nil {
		return policy, err
	}
	policy.PromptOnSecureDesktop, err = readDWORD(key, "PromptOnSecureDesktop")
	return policy, err
}
```

关键知识点：
- 用 `errors.Is(err, registry.ErrNotExist)` 判断缺失。
- 只请求 `QUERY_VALUE` 最小权限，Agent 自己不应该为了读而要求写权限。
- 文件带 `//go:build windows`，核心判定逻辑放在跨平台的 `logic` 包，方便在 Linux/macOS 的 CI 上做单测。

### 8. 如何降低 UAC 绕过规则的误报？

简洁答案：核心是**限定对象 + 要求关联 + 允许正常行为**。

- **限定对象**：只监控 Windows 自带的协议/文件类（如 `ms-settings`、`mscfile`）被写入 HKCU；第三方软件登记**自己的**协议（如 `myapp://`）是正常行为，不应报警。
- **要求关联**：单独的"写入 HKCU 类键"置信度低；叠加"自动提升程序启动"才升级；再叠加"出现高完整性非常规子进程"才报高危。
- **允许正常行为**：为每个自动提升程序维护合法子进程清单（如 `eventvwr.exe -> mmc.exe`），并用基线记录企业内部管理工具的合法提升路径。
- **看写入方**：写入方是已知安装器/管理工具且签名可信时降级，而不是直接放行。

关键知识点：
- 回溯窗口不是越大越好：窗口太大，把无关写入也拉进来；太小则可能因为事件乱序或延迟漏关联。建议先用实际延迟分布确定，并允许事件按时间戳而非到达顺序排序。
- 对于只出现"中置信"的告警，可以先**只记录不推送**，让规则在灰度环境里积累数据再调整。

### 9. 发现高置信告警后能做什么？Agent 有哪些边界？

简洁答案：先**保留证据**（进程树、命令行、劫持键内容、写入方文件哈希），再按策略选择**挂起/终止高权限子进程**、**清理劫持键**、**隔离写入方文件**，并通知管理员。不要因为命中就直接结束 `fodhelper.exe` 这类系统程序——它本身是正常的系统组件，终止它既不解决问题，又可能影响用户。

关键知识点：
- 处置对象应该是**被劫持后派生出的子进程**和**写入方进程**，而不是自动提升程序本身。
- 清理注册表键前先**备份并上报**键值内容，它往往直接包含攻击者要执行的命令，是重要线索。
- 误报代价：管理员正在做合法的自动化运维时，终止其进程会造成业务影响。高危处置建议保留"灰度/观察"开关和审批策略。
- Agent 无法保证一定拦在前面：如果子进程已启动，只能响应而非预防，诚实说明"检测与响应"和"阻止"的区别。

### 10. 怎么验证检测规则真的有效？

简洁答案：在**隔离的测试虚拟机**里，用无害载荷（例如只启动 `calc.exe` 或写一个标记文件）复现各变种，回放事件流到规则引擎，检查**命中率**、**无写入场景的降级**、**合法使用场景的不误报**。

关键知识点：
- 不要在生产机器上做绕过实验；也不要拿别人的环境测试。
- 事件乱序、丢失、延迟三类场景都要覆盖：例如劫持键已被删除、只有子进程事件。
- 补丁与系统版本差异：同一手法在不同版本上可能已失效，应在测试矩阵里标注版本，避免"规则对已修复手法持续告警"或"对仍有效手法漏检"。
- 本文的映射表、策略取值和部分手法是否仍然有效，**都需要在目标版本上实测核验**；本文未在真实 Windows 主机上做提升实验。

## 学习要点

- **令牌模型**：受限令牌、完整令牌、完整性级别、提升类型，是理解一切 UAC 题的起点。
- **UAC 不是边界**：它的价值是让提权"可见"，检测要抓"无提示提权"。
- **机制推理**：HKCR = HKLM 与 HKCU 合并，用户层优先 -> 低权限铺垫 + 高权限程序读取 = 绕过。
- **结果型检测**：不绑定变种，抓"自动提升程序派生非常规高完整性子进程"。
- **证据链**：写入 -> 启动 -> 子进程，带 UserSID 和时间窗口；键常被清理，所以要吃事件流。
- **策略判定**：缺失输出 `unknown`；注册表是意图，令牌是事实。
- **Go 设计**：纯判定函数 + 平台 I/O 分离，规则/映射表数据化。

## 小练习 / 复盘题

1. 给 `Assess` 加一个"写入方签名可信则降级"的参数，并补一个单测，说明为什么不是直接放行。
2. `hijackTargets` 目前是"键 -> 单个程序"。`fodhelper.exe` 和 `computerdefaults.exe` 读取同一个键，如何改成"键 -> 程序集合"？
3. 设计一个事件乱序缓冲：子进程事件先到、注册表写入后到时，怎么在 2 秒内补关联？
4. 为 `EvaluatePosture` 增加 `FilterAdministratorToken` 的判断，并解释为什么它与 `EnableLUA` 的语义不同。
5. 如果 Agent 拿不到 COM 激活事件，对"提升型 COM 滥用"你会怎么设计退化检测？
6. 画出"检测 -> 取证 -> 处置"流程，标出哪些步骤需要审批，哪些可以自动执行。
7. 攻击者写入键后 100ms 内删除，快照扫描会漏掉。你会如何保证事件流不丢？背压时优先保留哪些事件？

## 复盘清单

- 能不能用一句话说清 UAC 绕过的共同点？
- 能不能解释为什么"写自己的 HKCU"是合法操作，却能被利用？
- 规则的置信度分层是什么？每层对应什么处置？
- 缺失、读取失败、策略异常三种情况是否分别处理？
- 白名单、基线、灰度是否都准备好了？
- 哪些结论是在真实系统上验证过的，哪些仍需核验？
