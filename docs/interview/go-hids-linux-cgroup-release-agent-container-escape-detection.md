---
title: Go 主机安全面试：Linux cgroup v1 release_agent 容器逃逸检测
date: 2026-12-25 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- container
- cgroup
---

# Go 主机安全面试：Linux cgroup v1 release_agent 容器逃逸检测

容器逃逸题里，`cgroup v1 release_agent` 是一个被反复考的经典案例：它不依赖内核漏洞，只靠一个被配置错误暴露出来的内核接口，就能让攻击者从“特权容器里的 root”变成“宿主机上的 root”。对 Go 主机安全/EDR 研发岗位来说，这道题考的不是“你会不会复现”，而是**在不依赖识别完整利用链的前提下，能不能从几个高价值信号里把它抓出来，并和正常的 systemd/dockerd 行为区分开，不把自己的降噪规则写死成“只认已知 payload”**。

## 岗位场景

某客户的容器云平台上线了一批“特权容器”（`--privileged` 或挂了 `CAP_SYS_ADMIN`），用于跑一些需要操作宿主机设备的运维 Pod。安全团队要求 EDR 产品能在攻击者拿到这类容器的 shell 权限后，一旦尝试通过 cgroup v1 的 `release_agent` 机制逃逸到宿主机，就能在“写入阶段”或“触发执行阶段”给出高置信度告警，而不是等到攻击者已经在宿主机上为所欲为才发现。你是负责这块检测能力的 Go 研发，需要和检测规则团队一起把这个场景落地成可上线的规则。

## 高频面试题与通俗答案

### 1. `release_agent` 本来是做什么用的？为什么会被滥用成逃逸手段？

cgroup v1 每个子系统（如 `memory`、`devices`）挂载后，层级根目录下有两个文件：`notify_on_release` 和 `release_agent`。当某个 cgroup 的 `notify_on_release` 被置 1，且这个 cgroup 里最后一个任务退出（`tasks`/`cgroup.procs` 清空）时，内核会通过 `call_usermodehelper` 以 **root 权限、在宿主机的初始命名空间下**执行 `release_agent` 文件里写的那个可执行文件路径，并把被清空的 cgroup 相对路径作为参数传入。这个机制本来是给 systemd 这类管理者做“空 cgroup 目录自动清理”用的——问题在于：`release_agent` 文件只要能写，就等于“能让内核在宿主机 root 身份下执行你指定的任意文件”，而这个执行完全不受容器的 pid/mount/user namespace 限制。

### 2. 完整利用链条是怎样的？描述攻击者从拿到容器 shell 到逃逸的每一步。

典型链路（前提：容器内有 `CAP_SYS_ADMIN`，常见于 `--privileged`）：

1. 在容器内重新挂载一份可写的 cgroup v1 层级，例如 `mount -t cgroup -o rdma cgroup /mnt/cgroup`（随便挑一个当前未被使用、容易挂载的子系统）。
2. `mkdir /mnt/cgroup/x`，再 `echo 1 > /mnt/cgroup/x/notify_on_release`，开启“最后一个任务退出即触发”。
3. 推断出这个 cgroupfs 在**宿主机上**的真实挂载路径（常见技巧：读取容器内 `/etc/mtab` 或 overlay 的 upperdir 信息反推），把要执行的脚本写到一个容器和宿主机都能看到的路径下（比如容器可写层对应宿主机的某个 overlay 目录）。
4. `echo "$host_path/payload.sh" > /mnt/cgroup/release_agent`，把宿主机上那个脚本的绝对路径写进去。
5. 在 `x` 这个 cgroup 里跑一个一次性进程并让它退出（如 `echo $$ > /mnt/cgroup/x/cgroup.procs; sh -c "echo 1 > /mnt/cgroup/x/notify_on_release"`），触发“最后任务退出”。
6. 内核以 root 身份、在宿主机初始命名空间下执行 `payload.sh`——拿到宿主机 shell。

### 3. 作为 Go 研发，你会盯哪些观测点来检测这条链路，而不是等攻击者已经执行成功？

不需要完整还原攻击者的挂载/推断路径技巧，抓两类高价值、罕见的信号就够：

- **写入侧**：对 `release_agent`、`notify_on_release` 这两个文件名的写操作本身极其罕见——正常业务进程几乎不会碰它们，只有 systemd/dockerd 这类管理进程会在初始化时写一次。任何**来自容器 cgroup/mount 命名空间内部**的写入都应该直接判高危，不需要先理解写进去的内容是什么。
- **触发侧**：`release_agent` 真正执行时，新进程是内核通过 `call_usermodehelper` 派生的，它的父进程链条异常——不是经由 `fork+exec` 的正常会话链路，而是挂在内核 worker（`kthreadd` 的后代）下，往往没有控制终端（no controlling tty）、会话 ID 也不对。这种“看起来像是内核自己执行出来的用户态进程”本身就是强信号，再结合前一步的写入事件做时间窗口关联，误报率可以压得很低。

### 4. Go Agent 侧，这个检测用什么采集手段落地？auditd / fanotify / eBPF 各自的取舍是什么？

- `auditd` 的 `-w /sys/fs/cgroup -p wa` watch 规则能拿到路径和发起进程，但粒度太粗（整个 cgroupfs 树下所有写事件都会命中），且拿不到写入的具体内容，无法在采集侧就过滤掉误报。
- `fanotify` 能拿到 `FAN_MODIFY`/`FAN_OPEN_PERM` 之类事件并回读文件内容做二次判断，但 cgroupfs 这种伪文件系统对 fanotify 的支持程度依赖内核版本，上线前要先在目标发行版上验证，不能假设都支持。
- 更稳的做法是 **eBPF**：在 `vfs_write`（或更贴近 cgroup v1 实现的写入路径）挂 kprobe，按 dentry 名字过滤出 `release_agent`/`notify_on_release`，直接拿到写入内容和发起进程的完整上下文（pid、cgroup/mnt ns id、capabilities）；再在 `call_usermodehelper` 或 `do_execve` 挂一个 probe，标注“发起方是内核 helper、父进程是内核线程”的 exec 事件。内核态只做过滤取数，内容判定放到用户态 Go 代码里，方便热更新规则。

### 5. 给出一个 Go 里对“cgroupfs 敏感文件写入事件”做初步判定的简化逻辑。

```go
type CgroupWriteEvent struct {
    Path       string // 写入的文件路径
    Content    string // 写入的内容(截断后)
    MntNSID    uint64 // 发起进程的 mount namespace id
    HostMntNS  uint64 // 宿主机初始 mount namespace id(启动时缓存)
    Comm       string
}

// IsSuspiciousReleaseAgentWrite 判断一次 cgroupfs 写入是否构成高危信号。
// 不依赖识别 payload 内容，只依赖"谁在写"和"写的是不是敏感文件"。
func IsSuspiciousReleaseAgentWrite(e CgroupWriteEvent) bool {
    base := path.Base(e.Path)
    if base != "release_agent" && base != "notify_on_release" {
        return false
    }
    // 来自容器(非宿主机初始 mount namespace)对这两个文件的任何写入，直接判高危。
    if e.MntNSID != e.HostMntNS {
        return true
    }
    // 宿主机自身写入时，再用白名单收窄(见第 6 题)。
    return !isKnownHostReleaseAgentWriter(e)
}
```

### 6. 怎么跟正常的 systemd/dockerd 自身对这两个文件的写入区分开，避免把合法行为也报了？

systemd 在管理 cgroup v1 层级时，本身会在少数几个控制器上写一次 `release_agent`，指向固定的几个受信路径（如 `/usr/lib/systemd/systemd-cgroups-agent`），且发起写入的进程本身就在宿主机的初始 mount namespace 里（PID 1 或其直接管理链路）。降噪策略分两层：第一层按第 5 题的逻辑，**凡是从容器命名空间内部发起的写入，不管内容是什么，直接高危**（因为正常容器业务没有理由碰这两个文件，也不该有 `CAP_SYS_ADMIN` 去重新挂载 cgroupfs）；第二层针对宿主机自身的写入，再按“写入进程可执行文件路径 + 写入内容路径”是否落在一个很短的白名单（systemd/dockerd 的已知路径）里做二次过滤，白名单之外即使来自宿主机命名空间也要升级复核，防止攻击者在拿到宿主机权限后伪装成 systemd 行为。

### 7. 如果主机已经全面切到 cgroup v2 统一层级，这个攻击链还成立吗？Go Agent 的检测逻辑要怎么调整？

cgroup v2 从设计上去掉了全局的 `release_agent` 文件和逐 cgroup 的 `notify_on_release`，清理通知改用 `cgroup.events` 里的 `populated` 字段配合用户态监听，不再存在“写一个文件就能让内核执行任意程序”的接口，这个具体漏洞类在纯 v2 环境下不成立。但现实中很多发行版是 **v1/v2 混合挂载（hybrid）**，只要还有遗留的 v1 层级被挂载且可写，攻击链依旧成立。因此 Go Agent 不能只做事件检测，还应该做一次**资产暴露面画像**：定期枚举 `/proc/self/mountinfo`，识别出哪些 cgroup v1 子系统仍然挂载、是否存在可被非特权视角写入的路径，作为一条独立的"配置风险"发现项上报，而不是只等攻击事件触发才响应。

## Go 落地思路

把这类"单一敏感文件写入 + 后续异常执行"的攻击，统一抽象成一种可复用的检测模式，而不是给 `release_agent` 单独写一套逻辑：

```go
// SensitiveWriteRule 描述一类"写入即高危"的敏感接口，release_agent 只是其中一种实例。
type SensitiveWriteRule struct {
    Name          string
    MatchPath     func(path string) bool
    RequireNonHostNS bool // true: 只要来自非宿主机命名空间就直接判高危
    Whitelist     func(e CgroupWriteEvent) bool
}

var cgroupReleaseAgentRule = SensitiveWriteRule{
    Name: "cgroup_release_agent_write",
    MatchPath: func(p string) bool {
        b := path.Base(p)
        return b == "release_agent" || b == "notify_on_release"
    },
    RequireNonHostNS: true,
    Whitelist:        isKnownHostReleaseAgentWriter,
}
```

两类事件（写入事件、异常 exec 事件）分别进采集管道后，用一个短时间窗口（如 10 秒）按 cgroup 路径/容器 ID 做关联：先有可疑写入、随后出现"父进程异常的新 exec"，才升级为高置信度逃逸告警；只命中其中一个单独上报为低置信度观察项，避免因为采集时序抖动（写入和触发执行中间可能隔了几秒）而漏报，也避免单点误报直接打扰客户。

## 学习要点/知识点

- cgroup v1 的 `notify_on_release` + `release_agent` 机制，以及它和 `call_usermodehelper` 的关系（以 root 身份、脱离容器命名空间执行）。
- cgroup v2 统一层级用 `cgroup.events`(`populated`) 替代了这个机制，从根源上收窄了攻击面；注意 v1/v2 混合挂载场景依然暴露风险。
- 这类容器逃逸检测的通用范式：**敏感内核接口的写入事件 + 写入之后出现的异常执行行为，做时间窗口关联**，比单独检测任何一侧都更稳健。
- 识别"内核发起的用户态执行"的信号：父进程挂在内核 worker/`kthreadd` 下、缺少控制终端、会话链路异常。
- 采集手段选型对比：`auditd` watch 规则粒度粗、拿不到内容；`fanotify` 对特殊文件系统的支持要先验证；eBPF 能在内核态精确过滤、把内容判定留在用户态，便于规则热更新。
- 降噪设计：先按"命名空间来源"一刀切地区分容器侧/宿主机侧，再对宿主机侧做小范围白名单，而不是反过来对所有写入都做复杂的内容解析。

## 小练习/复盘题

1. 本文的 `IsSuspiciousReleaseAgentWrite` 只比较了 mount namespace id，如果攻击者先把自己逃逸出的 shell 伪装成从宿主机 mount namespace 发起写入（比如利用另一个已经被攻陷的宿主机进程代写），这个判断会不会被绕过？你会再补充哪个维度的校验？
2. 设计一下"写入事件"和"异常 exec 事件"做关联时的时间窗口应该定多长：太短会漏掉什么场景，太长又会带来什么副作用？
3. 复盘场景：客户环境里，EDR 对 `notify_on_release` 的写入告警大量误报，排查后发现是某个合法的 cgroup 管理工具在批量清理空 cgroup 时会主动写 0/1。在不放弃对容器内写入保持高度敏感的前提下，你会怎么调整宿主机侧的白名单逻辑？
4. 如果你只能选择"写入侧"或"触发侧"其中一类事件作为唯一告警依据（采集资源受限，不能两类都做），你会选哪一类？分别说明理由和各自的漏报/误报风险。
