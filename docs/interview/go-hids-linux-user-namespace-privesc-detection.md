++ docs/interview/go-hids-linux-user-namespace-privesc-detection.md
---
title: "Go 主机安全面试：Linux User Namespace UID 映射与权限提升检测"
date: 2026-12-03 17:00:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- namespace
- privesc
---

# Go 主机安全面试：Linux User Namespace UID 映射与权限提升检测

User namespace（`CLONE_NEWUSER`）经常被当成"权限隔离"的同义词，但它真正做的事情更微妙：**它让一个进程在新的身份空间里看起来像 root，同时在创建者所在的旧身份空间里仍然是普通用户**。这个"看起来像 root"不是比喻，而是实打实的 `CAP_*` 能力集合——在新 namespace 内部，这个进程对属于该 namespace 的资源拥有全部特权。

这就引出主机安全岗位最容易被问到的一个判断题：

> 看到某个进程的 `/proc/<pid>/status` 里 `Uid` 是 0，这到底是"真 root"，还是"user namespace 里的映射 root"？两者对主机的实际威胁一样吗？

答案是不一样，而且差异恰恰是过去几年容器逃逸和本地提权链的核心素材之一：很多内核提权漏洞（尤其是网络子系统、文件系统、cgroup 相关的漏洞）的触发条件都写着"attacker needs `CLONE_NEWUSER` or an unprivileged user namespace"，因为进了 user namespace 之后，一些原本要 `CAP_SYS_ADMIN`/`CAP_NET_ADMIN` 才能做的操作会被放宽检查，给漏洞利用腾出了空间。

## 岗位场景

```text
普通用户 / 容器内进程
  -> 调用 unshare(CLONE_NEWUSER) 或 clone(..., CLONE_NEWUSER, ...)
  -> 写 /proc/<pid>/uid_map、/proc/<pid>/gid_map，建立 UID/GID 映射
  -> 在新 namespace 内部，映射到的那个 UID 拥有该 namespace 的 root 能力
  -> 常配合 CLONE_NEWNS/CLONE_NEWPID/CLONE_NEWNET 叠加挂载、进程、网络视图
  -> 作为提权链的"地基"，触发内核子系统漏洞，或滥用嵌套 namespace 掩盖身份

Go Agent 侧
  -> 采集 /proc/<pid>/status 的 NStgid 等字段、/proc/<pid>/ns/user 的 namespace inode
  -> 读取 uid_map/gid_map，还原"namespace 内 UID -> 宿主机真实 UID"的映射关系
  -> 结合 /proc/sys/user/max_user_namespaces、sysctl 限制策略判断主机侧暴露面
  -> 关联 unshare/clone 系统调用、进程树、capabilities，而不是只看 "Uid: 0"
  -> 输出"该进程在宿主机身份空间里到底是不是 root"这类可解释结论
```

这类题考的不是背 `unshare` 的参数，而是能否说清楚：**namespace 是身份的视图，不是身份本身**；UID 0 在不同 namespace 里对应的真实权限可能完全不同。

## 高频面试题

### 1. User namespace 到底隔离了什么？为什么说它和其他 namespace 不一样？

**简洁答案：** User namespace 隔离的是"UID/GID 空间"和"capability 集合"。一个进程可以在新 user namespace 里是 UID 0 并拥有该 namespace 内的全部能力，同时在创建它的父 user namespace（最终追溯到宿主机初始 namespace）里仍然是原来的非特权 UID。它和 mount/pid/net namespace 的关键区别在于：**其他 namespace 的权限检查往往会参照当前进程所属的 user namespace 来决定要不要放宽**，因此 user namespace 常常是"解锁"其他 namespace 更多能力的前提。

**关键知识点：**

- `clone(2)`/`unshare(2)` 的 `CLONE_NEWUSER` 标志创建新的 user namespace；新进程成为该 namespace 的第一个成员。
- 每个 user namespace 都有一个"所有者" user namespace（父 namespace），形成树状层级；capability 检查会沿着这棵树向上找。
- 在自己的 user namespace 内拥有 `CAP_SYS_ADMIN` 等能力，不代表在父 namespace 或宿主机初始 namespace里拥有同样能力；能力是"namespace 相对"的。
- 允许非特权用户创建 user namespace（不需要 `CAP_SYS_ADMIN`）是它和 mount/pid/net namespace 很不同的地方：后几种传统上需要特权才能创建，user namespace 从设计上就是为了让非特权用户也能拿到"看起来是 root"的沙箱。

**Go 落地思路：** 事件模型里要把 `apparent_uid`（namespace 内看到的 UID）和 `resolved_root_uid`（追溯到宿主机初始 namespace 的真实 UID）分成两个字段，不能只存一个 `uid`。

### 2. `uid_map` / `gid_map` 的格式是什么？怎么用它还原"真实身份"？

**简洁答案：** `/proc/<pid>/uid_map` 和 `/proc/<pid>/gid_map` 每行三个数字：`ns_id`（namespace 内起始 ID）、`host_id`（父 namespace 里对应的起始 ID）、`count`（映射的连续区间长度）。要知道 namespace 内某个 UID 对应父 namespace 的哪个 UID，只需要在这些区间里查表。

**关键知识点：**

```text
# 示例：namespace 内 UID 0 映射到宿主机 UID 1000，映射 1 个 ID
cat /proc/12345/uid_map
0  1000  1
```

- 映射文件在 namespace 创建后、且该 namespace 内还没有进程 `exec` 之前，由具备相应权限的进程写入一次；写入后映射通常不能再更改。
- 一个 namespace 可以有多条映射区间（多行），覆盖不连续的 UID 段；查询时要按区间匹配，不能假设只有一行。
- 映射是单向可逆的：知道 `ns_id` 能查到 `host_id`，反过来也能用于判断"宿主机某个 UID 在这个 namespace 里叫什么"。
- 要追溯到宿主机"初始 user namespace"的真实 UID，需要递归：从目标进程的 namespace 查到父 namespace 对应的 UID，再在父 namespace 里重复这个过程，直到到达初始 namespace。
- `/proc/<pid>/uid_map` 本身要从**能看到该 namespace** 的身份去读；跨 namespace 读取的权限边界需要在目标环境核验，不同内核版本和 LSM 策略可能有差异。

**Go 落地思路：** 写一个纯函数 `ResolveHostUID(nsUID, mappings)`，输入命名空间 UID 和映射表，输出宿主机 UID 或"未映射"；再在采集侧递归多层 namespace 时复用它，不要在业务代码里重复写区间查找。

### 3. 为什么说"新 namespace 里是 UID 0"不代表拥有宿主机 root 权限？

**简洁答案：** Capability 检查是相对于进程所在的 user namespace 来判断的。进程在自己 namespace 里是 UID 0、持有全部 capability，但这些 capability 只在"属于这个 namespace 的资源"上生效；访问父 namespace 或宿主机初始 namespace 拥有的资源（比如宿主机上不属于该 namespace 的文件、未被映射的其他 UID 拥有的对象、全局内核状态）时，仍然要按它在父 namespace 里的真实身份做检查。

**关键知识点：**

- `CAP_SYS_ADMIN`、`CAP_NET_ADMIN` 等能力在 user namespace 内是"局部有效"的，不能跨越到祖先 namespace。
- 典型对比：容器内 `id` 显示 `uid=0(root)`，但容器进程读取宿主机上属于其他 UID 的文件时，仍然会被标准 Unix 权限检查拦住，除非该文件恰好映射到了"namespace 内 root 对应的宿主机 UID"。
- 一些内核对象（例如某些 `/proc`、`/sys` 节点，或内核态全局配置）即使进程在自己 namespace 里是 root，也可能因为该资源不属于这个 namespace 而继续按宿主机身份检查，或者直接拒绝访问。
- 正是因为"局部 root"听起来可怕但实际受限，所以真正的风险不是"获得了局部 root"本身，而是局部 root + 其他 namespace（mount/pid/net）叠加 + 内核子系统漏洞，三者组合才能突破边界。

**Go 落地思路：** 告警文案避免写"进程已获得 root 权限"，改写成"进程在其 user namespace 内拥有 root 等价能力，宿主机身份为 UID {host_uid}"，把两种身份显式区分开，减少分析人员误判。

### 4. 非特权用户创建 user namespace 为什么会成为提权链的"地基"？

**简洁答案：** 因为很多内核子系统在允许"非特权 user namespace 内的 root"做一些操作时，会放宽原本需要全局特权的检查（设计目的是让容器化更轻量），这些放宽的检查面本身就是额外的攻击面。历史上多次出现的内核提权漏洞，触发前提都写着"需要能创建 user namespace"或"需要在非特权 user namespace 内"。

**关键知识点：**

- 攻击链的典型形态：`unshare -U`（或程序内 `clone(CLONE_NEWUSER|...)`）建立 user namespace → 在其中拥有局部 root → 以局部 root 身份触发某个内核子系统（网络、文件系统、cgroup 等）里对"user namespace 内 root"放宽校验的代码路径 → 利用该路径里的漏洞完成提权或容器逃逸。
- 这也是不少 Linux 发行版默认限制 `unshare -U`/非特权 user namespace 的原因之一：通过内核参数（例如控制"是否允许非特权进程创建 user namespace"的 sysctl）收窄这条攻击链的入口，但具体的 sysctl 名称、默认值在不同发行版和内核版本上不完全一致，需要在目标主机实测确认。
- `/proc/sys/user/max_user_namespaces` 控制整个系统允许存在的 user namespace 总数上限；把它设成 0 能从数量上直接掐断新建 user namespace 的能力，但也会影响依赖它的合法容器运行时，需要结合业务评估。
- 容器运行时默认是否给容器内进程 `CLONE_NEWUSER` 能力、是否默认启用"rootless"模式，取决于具体运行时和配置；这些行为属于高变动信息，不能凭经验下结论，应该在目标环境里用实际配置核实。

**Go 落地思路：** 不要尝试在 Agent 里"复现"漏洞利用逻辑，而是把"谁在什么时间创建了 user namespace、映射到了哪个宿主机 UID、之后做了什么系统调用"这条时间线采全；提权漏洞本身的判断留给补丁和漏洞情报，Agent 负责提供可追溯的行为证据。

### 5. Go Agent 如何采集和还原 user namespace 的映射关系？

**简洁答案：** 核心数据源是 `/proc/<pid>/ns/user`（namespace 标识）、`/proc/<pid>/uid_map`、`/proc/<pid>/gid_map`，以及进程树里父子 namespace 的继承关系。采集时只读这些文件，不需要也不应该尝试 `setns` 进入目标 namespace。

**关键知识点：**

- `/proc/<pid>/ns/user` 是一个符号链接，其内容包含该 namespace 的类型和 inode 号（形如 `user:[4026531837]`），可以用来判断两个进程是否共享同一个 user namespace，而不用管它们的 PID 是什么。
- `readlink("/proc/<pid>/ns/user")` 即可拿到这个标识，不需要打开或进入该 namespace。
- 读取目标进程的 `uid_map`/`gid_map` 通常需要采集进程对目标进程有一定的可见性/权限；只读采集器拿不到时要记录"unknown"，不能假设映射是默认的 1:1。
- namespace 之间是树状继承关系：子 namespace 的"父 namespace"在创建时确定，之后不会改变；要往上追溯真实宿主机 UID，需要沿着这棵树逐层应用映射，而不是只看最外层一次映射。

**Go 落地思路：**

```go
// UIDMapEntry 对应 uid_map/gid_map 文件里的一行。
type UIDMapEntry struct {
    NSStart   uint32 // namespace 内起始 ID
    HostStart uint32 // 父 namespace 内起始 ID
    Count     uint32 // 映射的连续区间长度
}

// ResolveToParent 把某个 namespace 内的 UID 翻译成父 namespace 里的 UID。
// 找不到匹配区间时返回 ok=false，调用方应输出 "unmapped"，不能当作 0。
func ResolveToParent(nsUID uint32, entries []UIDMapEntry) (hostUID uint32, ok bool) {
    for _, e := range entries {
        if nsUID >= e.NSStart && nsUID < e.NSStart+e.Count {
            return e.HostStart + (nsUID - e.NSStart), true
        }
    }
    return 0, false
}
```

这段代码故意只做纯粹的区间查找，不涉及任何系统调用；平台相关的文件读取放在单独的采集层，方便在非 Linux 环境做单测。

### 6. 怎么判断一次 user namespace 创建行为是合法容器化行为，还是可疑的本地提权准备？

**简洁答案：** 不能靠"创建了 user namespace"这一个事实下结论——容器运行时、浏览器沙箱、部分开发工具都会合法地创建。要看创建者进程的身份、是否在已知容器运行时/沙箱的进程树下、随后是否还叠加了 mount/pid/net namespace、映射关系是否异常（比如把 namespace 内 root 映射到宿主机上一个高权限 UID），以及后续系统调用行为。

**关键知识点：**

- 合法场景：主流容器运行时的 rootless 模式、部分浏览器的沙箱进程、`bwrap`/`flatpak` 之类的应用沙箱工具、一些 CI/构建工具的隔离执行。
- 可疑信号组合：非常规父进程（例如来自 Web 服务进程、反弹 shell 进程）直接调用 `unshare -U`；映射关系把 namespace 内 ID 映射到宿主机上的特权账户；创建后立刻尝试访问明显超出"容器化"语义的路径或设备。
- 误报高发点：很多合法工具的进程名、命令行参数本身就包含 `unshare`/`--userns`，直接按命令行字符串匹配容易既漏报又误报，需要结合进程树和行为序列。
- 单次事件的解释力有限，这类检测更依赖"创建 namespace → 映射写入 → 后续行为"的序列关联，而不是单点规则。

**Go 落地思路：** 用进程树 + namespace 创建事件 + uid_map 写入事件三者做关联规则，而不是对 `unshare` 命令行做字符串黑名单；对合法容器运行时建立进程路径/cgroup 前缀白名单，减少日常噪音。

## 学习要点

- User namespace 隔离的是 UID/GID 空间和 capability 集合，不是文件系统或网络视图；后者靠 mount/net namespace 实现，经常叠加使用。
- "namespace 内 UID 0"和"宿主机真实 root"是两个概念，Agent 的事件模型必须能区分。
- `uid_map`/`gid_map` 用区间表示映射，查询要按区间匹配，并支持多层 namespace 递归还原。
- 非特权用户创建 user namespace 本身是设计特性，但它是很多内核提权漏洞的触发前提之一，检测价值在于行为序列关联，不在于"创建行为"本身。
- `/proc/<pid>/ns/user` 的 inode 号是判断 namespace 归属关系的可靠标识，比较时不要依赖 PID。
- 发行版默认限制策略、容器运行时默认行为都是高变动信息，结论要以目标环境实测为准，不能凭经验直接下判断。

## 小练习

1. 写一个函数，递归应用多层 `uid_map`，把某个深层 namespace 内的 UID 一路翻译回最初的宿主机 UID。
2. 如果 `uid_map` 有多行且区间有重叠（理论上不应该发生），你的解析器应该如何处理？为什么不能静默取第一条匹配结果就返回。
3. 设计一条关联规则：进程 A 创建 user namespace 后，哪些后续系统调用序列应该升级告警优先级？
4. 为什么只根据命令行里出现 `unshare` 或 `--userns` 字符串做黑名单容易产生大量误报？请给出至少两个合法但会命中的例子。
5. 如果采集器没有权限读取某个目标进程的 `uid_map`，应该在事件里如何表达这种"证据缺口"，而不是假设默认 1:1 映射？
6. 复盘：客户反馈"容器里看到的 UID 是 0，我们认为这就是 root 权限被拿到了"，你会如何用 namespace 身份模型解释这个判断的问题所在，并给出进一步需要核实的证据清单？

## 参考资料

1. [Linux man-pages: user_namespaces(7)](https://man7.org/linux/man-pages/man7/user_namespaces.7.html)
2. [Linux man-pages: namespaces(7)](https://man7.org/linux/man-pages/man7/namespaces.7.html)
3. [Linux man-pages: unshare(2)](https://man7.org/linux/man-pages/man2/unshare.2.html)
4. [Linux man-pages: clone(2)](https://man7.org/linux/man-pages/man2/clone.2.html)
5. [Linux man-pages: proc(5)](https://man7.org/linux/man-pages/man5/proc.5.html)
