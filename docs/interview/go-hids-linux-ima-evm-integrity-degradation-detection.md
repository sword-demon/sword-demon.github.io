---
title: "Go 主机安全面试：Linux IMA/EVM 完整性度量与策略降级检测"
date: 2026-11-30 17:00:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- ima
- evm
- integrity
---

# Go 主机安全面试：Linux IMA/EVM 完整性度量与策略降级检测

IMA（Integrity Measurement Architecture）经常被误解成“Linux 自带的文件完整性扫描器”。它确实会计算文件哈希，但它的核心不是定时扫盘，而是在内核的文件访问路径上做三件事：**测量（measure）**、**评估（appraise）**、**把度量结果锚定到 TPM**。EVM（Extended Verification Module）则是另一层能力，用来保护 `security.ima` 这类安全扩展属性，防止攻击者绕过 IMA 的本地评估。

这三个能力经常被混在一起：

- 有 measurement，不代表会阻止文件执行；
- 有 appraisal，不代表度量列表一定可信；
- 有 EVM，不代表 IMA 的测量策略没有被人改过；
- 看到 `/sys/kernel/security/ima`，更不代表策略真的生效。

主机安全岗位真正要回答的是：

> 这台机器上的 IMA/EVM 是“启用了”，还是“看起来启用了，实际上已经被降级”？

## 岗位场景

```text
攻击者拿到 root，或控制了启动链
  -> 删除 / 改写 ima_policy=、ima_appraise=、evm= 启动参数
  -> 用 /etc/ima/ima-policy 或运行时的 securityfs 写入宽松策略
  -> 关闭 appraisal，或让 EVM 不加载密钥
  -> 修改二进制、内核模块、kexec 镜像、策略文件
  -> 业务仍然正常，常规 HIDS 只看到“文件被改过”，却说不清完整性能力是否还在

Go Agent
  -> 采集 /proc/cmdline、boot_id、uptime
  -> 只读 /sys/kernel/security/{ima,evm}
  -> 解析 measurement count、violations、policy、EVM bitmask
  -> 与主机角色基线比较：策略、appraisal 模式、EVM 状态、计数增长
  -> 输出 healthy / suspicious / unknown，并保留证据缺口
```

这类题考的不是背 IMA 的命令，而是能否区分**内核能力、策略语义、运行时事实和信任锚**。

## 高频面试题

### 1. IMA 的 measurement、appraisal、EVM 分别解决什么问题？

**简洁答案：** measurement 负责“记录看到了什么”，appraisal 负责“决定是否放行”，EVM 负责“保护 appraisal 依赖的扩展属性”。三者是不同层，不能互相替代。

| 能力 | 触发点 | 作用 | 是否阻断 |
| --- | --- | --- | --- |
| IMA measurement | 文件被 exec、mmap、read、模块加载等 hook | 计算文件哈希，写入内核 measurement list；有 TPM 时扩展 PCR | 不阻断 |
| IMA appraisal | 文件访问前的 hook | 把当前文件与 `security.ima` 中的哈希或签名比较 | 可阻断 |
| EVM | 文件 xattr 被读取或修改时 | 用 HMAC 或数字签名保护 `security.ima`、ACL 等安全 xattr | 可阻断或标记 |
| IMA audit | 策略命中时 | 把文件哈希写入 audit 日志 | 不阻断 |

关键区别：

- measurement 是“检测和证明”的基础，不是访问控制。
- appraisal 依赖文件上已有的 `security.ima`；没有标签的文件在 appraisal 策略下通常会失败，而不是自动放行。
- 没有 EVM 时，能改文件的人也可能改 `security.ima`，让 appraisal 重新“对上”；EVM 的作用是把这类离线改写变成可检测的违规。
- 没有 TPM 时，IMA 仍然可以维护运行时 measurement list，但本地 root 控制内核后，这份列表不再是不可抵赖的硬件证据。

**Go 落地思路：** 在数据模型里把 `measure_enabled`、`appraise_enabled`、`evm_enabled`、`tpm_anchored` 做成四个独立字段。不要用“measurement count > 0”推导“appraisal 正在生效”。

### 2. `ima_policy=` 有哪些值？没有这个参数代表 IMA 关闭吗？

**简洁答案：** `ima_policy=` 选择的是内核内置策略，不等于 IMA 的总开关。没有这个参数，内核默认不加载内置测量规则；但 initramfs 或 systemd 仍然可能从 `/etc/ima/ima-policy` 加载自定义策略，编译期 appraisal 规则也可能存在。

常见取值：

| 值 | 语义 | 容易误解的点 |
| --- | --- | --- |
| `tcb` | 测量所有 exec 的程序、以 exec 方式 mmap 的文件，以及 root 读取的文件 | 它主要管 measurement，不负责阻止执行 |
| `appraise_tcb` | 评估所有 root 拥有的文件 | 单独使用时不一定有 measurement 规则 |
| `secure_boot` | 对 kexec 内核镜像、内核模块、固件、策略等需要签名的对象做 appraisal | 它不是“测量所有执行文件”，measurement count 为 0 可能完全正常 |
| `critical_data` | 测量内核关键数据 | 关注的是内核数据，不是普通业务文件 |
| `fail_securely` | 对带 `SB_I_UNVERIFIABLE_SIGNATURE` 标志的特权挂载也强制签名校验失败 | 它是策略修饰项，不是独立的全量策略 |

相关启动参数：

- `ima_appraise=off|enforce|fix|log`：控制 appraisal 行为，默认是 `enforce`。但没有 appraise 规则时，`enforce` 也没有实际对象。
- `ima_appraise=fix`：用于给文件补写 `security.ima`，本质上是“修复标签”，不是持续强制。
- `ima_hash=`、`ima_template=`：影响 measurement 的哈希算法和记录模板，不能假设所有机器都是 SHA-1 或 `ima-ng`。
- `evm=fix`：允许在完整性状态不满足时更新 `security.evm`，通常用于首次打标签；长期保留这个参数会削弱 EVM 的保护意义。

**Go 落地思路：** 解析 `ima_policy` 时要按 `|` 分词后做**精确匹配**。`appraise_tcb` 包含子串 `tcb`，用 `strings.Contains` 会把“只做 appraisal”误判成“也做了 TCB measurement”。

### 3. 怎么从用户态读取 IMA/EVM 的真实状态？

**简洁答案：** 读 securityfs。IMA 通常在 `/sys/kernel/security/integrity/ima`，同时提供 `/sys/kernel/security/ima` 符号链接；EVM 在 `/sys/kernel/security/evm`，也可能表现为 `/sys/kernel/security/integrity/evm/evm`。

常见文件：

| 路径 | 含义 | 注意事项 |
| --- | --- | --- |
| `runtime_measurements_count` | 当前内核 measurement list 的记录数 | 记录数不等于执行次数，同一 inode 可能只测一次 |
| `violations` | 完整性违规计数 | 包含 appraisal 失败，也包含“测量后又被写入”等读写时序违规，不是单纯的攻击次数 |
| `ascii_runtime_measurements` | 文本格式的度量记录 | 可能很大，按需流式读取 |
| `binary_runtime_measurements` | 二进制格式，适合远程证明工具 | 不要用文本解析器硬解 |
| `policy` | 当前策略规则 | 读取通常需要 `CAP_SYS_ADMIN` 和 `CONFIG_IMA_READ_POLICY` |

几个容易踩坑的语义：

- `policy` 文件不一定一直存在。内核根据 `CONFIG_IMA_WRITE_POLICY`、`CONFIG_IMA_READ_POLICY` 的编译配置，可能在自定义策略加载后把它变成只读，或者直接移除。**文件缺失本身不能证明被篡改。**
- securityfs 没挂载、容器里看不到、权限不足，都可能让读取失败。失败要输出 `unknown`，不能把错误吞掉当成 0。
- IMA 是内核能力，不是普通用户态服务；容器里读不到，不代表宿主机没启用。
- `violations` 增长值得调查，但要把计数变化和 audit 日志、文件路径、进程时间线放在一起看。

**Go 落地思路：** 读取顺序先试 `integrity/ima`，再试 `ima`；每个文件单独读、单独保留错误。不要把 `os.ReadFile` 的 `EACCES`、`ENOENT` 统一成“没有异常”。

### 4. 为什么 measurement count 为 0 不一定是攻击？什么时候才可疑？

**简洁答案：** 因为 `secure_boot`、`appraise_tcb` 这类策略本来就可能没有 measurement 规则；机器刚启动、还没有命中测量规则时，计数也可能为 0。只有“基线要求有测量规则、运行时间已经足够长、计数仍然不增长”才值得怀疑。

正常出现 0 的场景：

- 策略是 `secure_boot`，只做签名 appraisal，不测量普通执行文件。
- 策略是 `appraise_tcb`，只评估 root 文件，没有 measurement 规则。
- 系统刚启动，策略还没有命中任何文件。
- 自定义策略只覆盖了少量对象，业务进程尚未访问这些对象。
- 容器或精简系统没有挂载 securityfs，读到的是“不可见”，不是“0 条”。

更可疑的组合：

- 基线要求 `tcb` 或自定义 measurement 策略，但 `runtime_measurements_count` 长时间为 0。
- `boot_id` 变化后，`/proc/cmdline` 里的 `ima_policy=` 消失或被换成更弱的策略。
- 策略文件里的 `measure` 规则数为 0，但基线期望有测量。
- 计数在没有 `CONFIG_IMA_STAGING` 使用记录的情况下减少。
- `violations` 增长，同时 audit 日志出现完整性失败。
- 策略哈希变化，且变更时间与重启、提权、Web 入侵时间接近。

`CONFIG_IMA_STAGING` 是一个重要例外：新内核允许用户态把 measurement 列表暂存、读取、删除，删除动作需要 `CAP_SYS_ADMIN`。因此“计数变小”可能是合法的远程证明流程，不能单独定性为攻击；必须结合配置、操作者和 TPM quote。

**Go 落地思路：** 基线里不要只写 `min_measurements`，还要写 `require_measure`、`min_uptime_seconds` 和 `boot_id`。重启后的前几分钟应进入观察窗口，而不是直接告警。

### 5. 一条 IMA measurement 记录包含什么？怎么验证它？

**简洁答案：** 一条记录通常包含 PCR 号、模板哈希、文件内容哈希、路径，`ima-sig` 模板还会带文件签名。验证方式不是“看字符串像不像”，而是重放 PCR extend，或者用可信基线比对文件哈希和签名。

以 `ima-ng` 为例，文本记录大致是：

```text
10 <template-hash> ima-ng sha256:<file-hash> /usr/bin/example
```

关键点：

- 默认 PCR 通常是 10，但可以通过 `CONFIG_IMA_MEASURE_PCR_IDX` 调整，不能把 10 写死。
- 第一条记录通常是 `boot_aggregate`，它和启动阶段的 PCR 有关。
- 模板哈希不是文件签名，它是对模板字段的哈希；不要把模板哈希当成“文件已被签名”。
- `ima-sig` 记录里的签名需要对应密钥和格式，验证工具和策略要匹配。
- 没有 TPM 时，measurement list 仍然存在，但没有硬件锚；本地 root 控制内核后可以绕过，所以远程证明需要 TPM quote。
- IMA 对同一 inode 通常会缓存测量结果，重复 exec 不一定重复记录；`ima_audit=1` 可以记录重新测量的尝试，但那会增加日志量。

验证思路：

1. 从记录中取出文件哈希、路径和 PCR。
2. 用相同的哈希算法重放 PCR extend，得到计算值。
3. 与 TPM quote 中的 PCR 值比较。
4. 用签名或已知良好哈希校验文件内容。

**Go 落地思路：** 读 `ascii_runtime_measurements` 时用 `bufio.Scanner` 并设置最大行长度，按字段解析，不要一次性 `ReadFile` 整个列表。计数用 `runtime_measurements_count`，不要为了统计条数反复扫全量记录。

### 6. EVM 的状态怎么读？`0`、`1`、`2`、`3` 分别代表什么？

**简洁答案：** EVM 的状态是一个 bitmask。`/sys/kernel/security/evm` 读到 `0` 表示当前没有启用 HMAC 或数字签名校验；`1` 是 HMAC，`2` 是数字签名，`3` 是两者都启用。最高位还可以表示“禁止后续运行时修改策略”。

按内核 ABI：

| 位 | 含义 |
| --- | --- |
| bit 0 | 启用 HMAC 校验和生成 |
| bit 1 | 启用数字签名校验 |
| bit 2 | 允许运行时修改 EVM 保护的元数据；已废弃，且与 HMAC 不兼容 |
| bit 31 | 禁止后续运行时修改 EVM 策略 |

因此：

- `0`：EVM 文件存在，但当前没有 HMAC/签名保护。
- `1`：HMAC 保护。
- `2`：数字签名保护。
- `3`：HMAC + 数字签名。
- `0x80000003`：两种保护都启用，并且锁定后续修改。

注意：

- EVM 需要密钥。HMAC 使用内核 keyring 里的 trusted/encrypted key；数字签名使用非对称密钥。没有密钥，EVM 不能完成校验。
- `security.evm` 保护的是安全 xattr，包括 `security.ima` 依赖的元数据；它不替代 IMA 的文件哈希策略。
- EVM 状态文件缺失，可能是内核没编 EVM，也可能是 securityfs 没挂载；不要直接等同于“被攻击者关闭”。
- `evm=fix` 启动参数允许更新 `security.evm`，适合首次打标签或恢复；如果主机长期带着它启动，应视为保护降级信号。

**Go 落地思路：** 用 `strconv.ParseUint(..., 0, 64)` 同时支持十进制和十六进制；把 `EVMState` 原样保留，另外提供 `HMAC()`、`Signature()`、`Locked()` 三个判断方法，不要把 bitmask 压成一个布尔值。

### 7. 攻击者会怎样降级 IMA/EVM？哪些动作最值得告警？

**简洁答案：** 最有效的方式不是“攻击 IMA 进程”，而是改启动参数、换策略、关 appraisal、让 EVM 不生效，或者控制启动链。IMA 是内核能力，拿到足够权限的攻击者可以从配置层绕开它。

常见路径：

1. **改启动参数。** 删除 `ima_policy=`，把 `ima_appraise=enforce` 改成 `off`、`log` 或 `fix`，或者加上 `evm=fix`。这通常需要控制 bootloader 或内核命令行。
2. **替换自定义策略。** initramfs 或 systemd 可能从 `/etc/ima/ima-policy` 加载策略；攻击者把它换成只 `dont_measure`、`dont_appraise` 的宽松规则，Agent 启动时看到的已经是降级后的状态。
3. **运行时写 securityfs。** 有 `CAP_SYS_ADMIN` 时可以向 `/sys/kernel/security/ima/policy` 写规则。自定义策略一旦加载，后续规则通常是追加，不能删除已有规则；但在默认策略或允许写策略的配置下，攻击者仍可能把策略改成更宽松的集合。
4. **关闭 appraisal。** 只保留 measurement，让文件被记录但不被阻止；或者用 `fix` 模式重新给恶意文件打标签。
5. **让 EVM 失效。** 不加载 HMAC/签名密钥，或使用 `evm=fix` 放宽元数据更新，从而让 `security.ima` 可被重写。
6. **控制启动链。** 替换内核、initramfs、kexec 镜像或引导配置，让 IMA 在 Agent 启动前就按攻击者的策略运行。这类问题要和引导链完整性检测一起看。
7. **特权容器或宿主 securityfs。** 如果容器能访问宿主的 securityfs 并具备 `CAP_SYS_ADMIN`，也可能修改策略；具体取决于运行时挂载和权限，不能一概而论。

检测时不要只搜 `dont_measure`。默认策略里本来就有针对 `proc`、`sysfs`、`debugfs`、`tmpfs` 等伪文件系统的 `dont_measure` 例外。真正高价值的是**没有条件的全局 deny**、策略哈希变化、`appraise` 规则消失、`ima_appraise` 不再 enforce，以及重启后启动参数变弱。

**Go 落地思路：** 把“策略变化”拆成三类证据：启动参数变化、策略内容哈希变化、策略语义变化（measure/appraise 规则数、全局 deny）。三者同时出现时，优先级应高于单纯的计数波动。

### 8. 怎么设计低误报的 Go 检测？

**简洁答案：** 用“基线 + 变化 + 证据完整度”三件事，而不是单条规则。基线描述这台机器应该是什么状态；变化看 boot_id、策略哈希、计数和 violations；证据完整度决定输出 healthy、suspicious 还是 unknown。

建议的基线字段：

| 字段 | 作用 |
| --- | --- |
| `RequireCmdlinePolicy` | 是否要求启动命令行必须出现 `ima_policy=` |
| `ExpectedPolicies` | 允许的启动策略集合，如 `tcb`、`appraise_tcb`、`secure_boot` |
| `RequireMeasure` | 是否期望存在 measurement 规则和计数增长 |
| `RequireAppraise` | 是否期望 appraisal 处于 enforce |
| `RequireEVM` | 是否期望 EVM 至少启用 HMAC 或签名 |
| `MinUptimeSeconds` | 重启后的观察窗口，避免刚启动就误报 |
| `MinMeasurements` | 观察窗口结束后的最低记录数 |
| `ExpectedPolicyHash` | 期望的策略指纹，用于发现内容变化 |
| `RequirePolicyRead` | 是否要求 Agent 能读到策略；读不到时输出 unknown |

检测顺序：

1. securityfs 不存在：`unknown`，不要报“IMA 被关闭”。
2. 启动参数缺失或被替换：`suspicious`。
3. `ima_appraise` 不是 `enforce`：`suspicious`。
4. EVM 状态为 0 或读不到：分别输出 `suspicious` 或 `unknown`。
5. 策略哈希和基线不一致：`suspicious`。
6. 策略里有全局 `dont_measure` / `dont_appraise`：`suspicious`。
7. 观察窗口结束后 measurement 仍低于基线：`suspicious`。
8. violations 超过基线：`suspicious`。
9. 以上都没有，但关键文件读不到：`unknown`。
10. 证据完整且符合基线：`healthy`。

采集侧的原则：

- 只读 securityfs，不写 policy，不修改 EVM，不做 staging/delete。
- 计数文件每次采集；策略文件只在需要时读，并缓存哈希。
- 读 measurement list 要流式、限长、限并发。
- 事件里保留 `boot_id`、`uptime`、策略哈希、EVM 原始 bitmask、各文件读取错误。
- 结论要能解释“为什么是 suspicious”，不要只输出一个分数。

### 9. IMA 记录能和进程事件关联吗？关联不上时怎么办？

**简洁答案：** IMA measurement 记录里通常没有 PID，只有 PCR、模板哈希、文件哈希和路径。它能证明“某个文件被测量过”，但不能单独证明“哪个进程在什么时候执行了它”。要做行为归因，必须和 audit、eBPF、进程树或文件访问事件做时间与路径关联。

关键限制：

- IMA 对同一 inode 可能只记录一次，重复 exec 不一定产生新记录；“没有新记录”不等于“没有执行”。
- `violations` 只有计数，没有路径和 PID；真正的违规对象要去 audit 日志或 appraisal 失败日志里找。
- IMA 记录的是文件内容完整性，不是进程命令行、父进程、容器 ID 或网络行为。
- 文件被 exec 前的路径、挂载命名空间和实际打开的文件可能不同；容器场景尤其要小心路径歧义。
- memfd、匿名文件、脚本解释器等场景的覆盖范围取决于内核版本、策略和 hook，不能假设 IMA 一定能看到。

可行的关联方式：

1. 用 `boot_id + 时间窗口 + 文件路径` 把 IMA 记录与 exec/open 事件放到同一时间线。
2. 用 audit 的 `INTEGRITY_*` 记录补充违规对象和策略信息。
3. 用 eBPF 的 `execve`、`openat`、`mmap` 事件补充 PID、PPID、UID、cgroup、容器 ID。
4. 对同一路径的多次执行，优先相信带进程上下文的事件；IMA 记录作为内容完整性证据。
5. 关联不上时输出“内容完整性证据存在，但行为归因不足”，不要硬编一个 PID。

**Go 落地思路：** 事件模型里分开存 `ima_measurement` 和 `process_exec`，用 `path + boot_id + 时间窗口` 做低置信度 join；只有命中同一进程的 open/exec 事件时才提升置信度。关联结果要带 `confidence` 字段，避免下游把推测当事实。

### 10. 客户说“HIDS 报了 IMA 异常，但业务正常”，怎么排查？

**简洁答案：** 先确认告警说的是“能力缺失”“策略变化”还是“完整性违规”，再按 securityfs、启动参数、策略、EVM、计数、audit 的顺序取证。业务正常只能说明文件访问没有被阻断，不能说明 IMA 没有降级。

常见症状与判断：

| 症状 | 可能原因 | 结论方向 |
| --- | --- | --- |
| `/sys/kernel/security/ima` 不存在 | 内核没编 IMA、securityfs 没挂载、容器不可见 | `unknown` 或“不支持”，不是“被关闭” |
| `ima_policy=` 为空，但 measurement count 在增长 | initramfs/systemd 加载了 `/etc/ima/ima-policy` | 可能是正常自定义策略，查策略内容 |
| `ima_policy=secure_boot`，count 为 0 | 该策略主要做签名 appraisal，不测量普通执行文件 | 可能正常，查基线是否要求 measurement |
| `ima_appraise=off`，但没有 appraise 规则 | 参数存在，实际没有评估对象 | 不能只凭参数定性，查策略 |
| EVM 状态为 0 | EVM 未启用，或主机本来就不用 EVM | 看基线是否要求 EVM |
| `violations` 增长 | appraisal 失败或读写时序违规 | 高优先级，查 audit 和文件路径 |
| count 突然下降 | `CONFIG_IMA_STAGING` 的正常删除，或异常清理 | 查操作者、配置和 TPM quote |
| `policy` 读不到 | 权限不足、`CONFIG_IMA_READ_POLICY` 未开、策略文件已移除 | 证据不足，输出 `unknown` |

排查顺序：

1. 确认 securityfs 是否挂载，IMA 目录是否存在。
2. 读 `/proc/cmdline` 和 `boot_id`，和上次启动基线比较。
3. 读 `policy`、`runtime_measurements_count`、`violations`、EVM 状态。
4. 查发行版默认策略、`/etc/ima/ima-policy`、initramfs 和 systemd 的加载路径。
5. 查近期重启、内核升级、策略发布、远程证明 Agent 的 staging 操作。
6. 如果 `violations` 增长，保留 audit 日志、measurement 记录和涉事文件，先隔离再清理。
7. 如果只是基线过期，走变更流程更新基线，不要在客户现场直接关告警。

**Go 落地思路：** 把诊断结果按“事实、推断、缺口”三段输出：`facts` 记录读到的原始值，`findings` 记录触发的规则，`gaps` 记录读不到或无法证明的部分。这样客户看到的不只是一个“异常”标签，而是可复核的证据链。

## Go 落地：只读采集 + 三态判定

下面的代码是一个最小骨架：解析启动参数、读取 securityfs、摘要策略、按基线输出三态结论。它不写 securityfs，也不执行 `ima` 命令，适合放在 Agent 的采集侧。

```go
package imacheck

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// BootParams 只保留与 IMA/EVM 判定相关的启动参数。
type BootParams struct {
	Policy   []string
	Appraise string
	EVM      string
}

func ParseBootParams(cmdline string) BootParams {
	var b BootParams
	for _, field := range strings.Fields(cmdline) {
		key, value, ok := strings.Cut(field, "=")
		if !ok {
			continue
		}
		switch key {
		case "ima_policy":
			for _, name := range strings.Split(value, "|") {
				if name = strings.TrimSpace(name); name != "" {
					b.Policy = append(b.Policy, name)
				}
			}
		case "ima_appraise":
			b.Appraise = value
		case "evm":
			b.EVM = value
		}
	}
	return b
}

type Status string

const (
	Healthy    Status = "healthy"
	Suspicious Status = "suspicious"
	Unknown    Status = "unknown"
)

// Snapshot 是一次只读采集；错误字段必须保留，不能把读失败当成 0。
type Snapshot struct {
	Dir             string
	Found           bool
	Measurements    uint64
	MeasurementsErr error
	Violations      uint64
	ViolationsErr   error
	Policy          []byte
	PolicyErr       error
	EVMState        uint64
	EVMAvailable    bool
}

func ReadSnapshot(root string) Snapshot {
	if root == "" {
		root = "/sys/kernel/security"
	}
	var s Snapshot
	for _, dir := range []string{
		filepath.Join(root, "integrity", "ima"),
		filepath.Join(root, "ima"),
	} {
		if info, err := os.Stat(dir); err == nil && info.IsDir() {
			s.Dir, s.Found = dir, true
			break
		}
	}
	if !s.Found {
		return s
	}

	s.Measurements, s.MeasurementsErr = readUint(filepath.Join(s.Dir, "runtime_measurements_count"))
	s.Violations, s.ViolationsErr = readUint(filepath.Join(s.Dir, "violations"))
	s.Policy, s.PolicyErr = os.ReadFile(filepath.Join(s.Dir, "policy"))

	for _, path := range []string{
		filepath.Join(root, "evm"),
		filepath.Join(root, "integrity", "evm", "evm"),
	} {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		state, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 0, 64)
		if err == nil {
			s.EVMState, s.EVMAvailable = state, true
			break
		}
	}
	return s
}

func readUint(path string) (uint64, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(raw)), 0, 64)
}

// PolicySummary 是策略的结构化摘要；Hash 用于和基线比较。
type PolicySummary struct {
	Rules             int
	Measure           int
	Appraise          int
	BroadDontMeasure  bool
	BroadDontAppraise bool
	Hash              string
}

func SummarizePolicy(data []byte) PolicySummary {
	var s PolicySummary
	var normalized []string
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		if i := strings.IndexByte(line, '#'); i >= 0 {
			line = line[:i]
		}
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		s.Rules++
		normalized = append(normalized, strings.Join(fields, " "))
		switch fields[0] {
		case "measure":
			s.Measure++
		case "appraise":
			s.Appraise++
		case "dont_measure":
			s.BroadDontMeasure = s.BroadDontMeasure || len(fields) == 1
		case "dont_appraise":
			s.BroadDontAppraise = s.BroadDontAppraise || len(fields) == 1
		}
	}
	sum := sha256.Sum256([]byte(strings.Join(normalized, "\n")))
	s.Hash = hex.EncodeToString(sum[:])
	return s
}

// Baseline 按主机角色配置；不要用同一套期望值套所有机器。
type Baseline struct {
	RequireCmdlinePolicy bool
	ExpectedPolicies     []string
	RequireMeasure       bool
	RequireAppraise      bool
	RequireEVM           bool
	MinMeasurements      uint64
	MaxViolations        uint64
	CheckViolations      bool
	MinUptimeSeconds     uint64
	ExpectedPolicyHash   string
	RequirePolicyRead    bool
}

type Observation struct {
	Boot          BootParams
	Snapshot      Snapshot
	Policy        PolicySummary
	UptimeSeconds uint64
}

func Evaluate(obs Observation, base Baseline) (Status, []string) {
	if !obs.Snapshot.Found {
		return Unknown, []string{"ima_securityfs_unavailable"}
	}

	var bad, missing []string
	if base.RequireCmdlinePolicy && len(obs.Boot.Policy) == 0 {
		bad = append(bad, "ima_policy_missing_from_cmdline")
	}
	if len(base.ExpectedPolicies) > 0 && len(obs.Boot.Policy) > 0 && !containsAny(obs.Boot.Policy, base.ExpectedPolicies) {
		bad = append(bad, "unexpected_ima_policy")
	}
	if base.RequireAppraise && obs.Boot.Appraise != "" && obs.Boot.Appraise != "enforce" {
		bad = append(bad, "ima_appraise_not_enforcing")
	}
	if base.RequireEVM && obs.Boot.EVM == "fix" {
		bad = append(bad, "evm_fix_boot_parameter")
	}

	if obs.Snapshot.MeasurementsErr != nil && base.RequireMeasure {
		missing = append(missing, "measurement_count_unreadable")
	} else if base.RequireMeasure && obs.UptimeSeconds >= base.MinUptimeSeconds && obs.Snapshot.Measurements < base.MinMeasurements {
		bad = append(bad, "measurement_count_below_baseline")
	}
	if obs.Snapshot.ViolationsErr != nil {
		missing = append(missing, "violations_unreadable")
	} else if base.CheckViolations && obs.Snapshot.Violations > base.MaxViolations {
		bad = append(bad, "ima_violations_above_baseline")
	}
	if base.RequireEVM {
		if !obs.Snapshot.EVMAvailable {
			missing = append(missing, "evm_state_unavailable")
		} else if obs.Snapshot.EVMState&0x3 == 0 {
			bad = append(bad, "evm_not_enabled")
		}
	}

	if obs.Snapshot.PolicyErr != nil {
		if base.RequirePolicyRead {
			missing = append(missing, "ima_policy_unreadable")
		}
	} else {
		if base.ExpectedPolicyHash != "" && obs.Policy.Hash != base.ExpectedPolicyHash {
			bad = append(bad, "ima_policy_hash_changed")
		}
		if obs.Policy.BroadDontMeasure {
			bad = append(bad, "broad_dont_measure_rule")
		}
		if obs.Policy.BroadDontAppraise {
			bad = append(bad, "broad_dont_appraise_rule")
		}
		if base.RequireMeasure && obs.Policy.Measure == 0 {
			bad = append(bad, "no_measure_rule")
		}
		if base.RequireAppraise && obs.Policy.Appraise == 0 {
			bad = append(bad, "no_appraise_rule")
		}
	}

	if len(bad) > 0 {
		sort.Strings(bad)
		return Suspicious, append(bad, missing...)
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return Unknown, missing
	}
	if base.MinUptimeSeconds > 0 && obs.UptimeSeconds < base.MinUptimeSeconds {
		return Unknown, []string{"observation_window_too_short"}
	}
	return Healthy, nil
}

func containsAny(got, want []string) bool {
	for _, w := range want {
		for _, g := range got {
			if g == w {
				return true
			}
		}
	}
	return false
}
```

代码里有两个刻意设计：

- `ReadSnapshot` 对每个文件的读取错误分别保留，避免把“没权限”误当成“计数为 0”。
- `Evaluate` 先收集可疑项，再收集证据缺口；只要出现可疑项就输出 `suspicious`，否则证据缺口输出 `unknown`。这比“一个布尔值 + 一条告警”更适合客户现场复盘。

## 学习要点

- IMA 的核心是 measurement、appraisal、attestation、audit，不是定时文件扫描。
- `ima_policy=` 缺失不等于 IMA 关闭，自定义策略和编译期规则仍可能存在。
- `ima_policy=secure_boot` 主要做签名 appraisal，不等同于“测量所有执行文件”。
- measurement count 不是执行次数，也不等于安全评分；它受策略、inode 缓存和 staging 影响。
- appraisal 需要 `security.ima`，EVM 保护 `security.ima` 等安全 xattr；两者不能互相替代。
- 没有 TPM 时，本地 measurement list 不是不可抵赖的硬件证据；远程证明要看 PCR quote。
- 策略文件可能因为编译配置在加载后被移除或只读，缺失不是天然的攻击信号。
- `CONFIG_IMA_STAGING` 允许合法删除 measurement 记录，计数下降要结合操作者和 TPM quote 判断。
- 低误报的关键是主机角色基线、boot_id、观察窗口和三态结论，而不是单条 `grep` 规则。
- Agent 应只读 securityfs，不要为了“验证”去写策略、改 EVM 或删除测量记录。

## 小练习 / 复盘题

1. 写一个函数，把 `/proc/cmdline` 中的 `ima_policy` 按 `|` 拆开，并说明为什么不能用 `strings.Contains(policy, "tcb")` 判断 `tcb`。
2. 给定 `ima_policy=secure_boot` 且 `runtime_measurements_count=0`，判断这是否异常，并说明还需要哪些信息。
3. 解释 `ima_appraise=fix` 和 `ima_appraise=enforce` 的区别；为什么 `fix` 长期存在值得告警？
4. 读取 `/sys/kernel/security/evm` 得到 `0x80000003`，逐位解释它的含义。
5. 设计一条规则：主机重启后 `ima_policy=` 从 `tcb|appraise_tcb` 变成空，应该输出什么结论？需要哪些证据？
6. 为什么 `policy` 文件读不到时不能直接报“策略被删除”？请列出至少三种原因。
7. 如果客户说“业务正常，所以 IMA 一定没问题”，你会如何解释 measurement、appraisal 和业务可用性的区别？
8. 设计一个低误报的 staging 删除检测：如何区分远程证明 Agent 的正常删除和攻击者的清理？
9. 给 `Evaluate` 增加一条“策略哈希变化但 boot_id 未变化”的规则，并说明它和“重启后策略变化”的优先级差异。
10. 复盘：如果攻击者控制了启动链，为什么仅靠用户态 Agent 无法证明 IMA 没有被降级？需要什么外部信任根？

## 参考资料

1. [Linux Kernel ABI: ima_policy](https://www.kernel.org/doc/html/latest/ABI/testing/ima_policy.html)：策略动作、条件、默认策略和 `policy` 文件写入语义。
2. [Linux Kernel ABI: evm](https://www.kernel.org/doc/html/latest/ABI/testing/evm.html)：EVM 状态 bitmask、HMAC/签名模式和 `security.evm`。
3. [Linux kernel parameters: ima_policy / ima_appraise / evm](https://www.kernel.org/doc/html/latest/admin-guide/kernel-parameters.html)：启动参数取值和默认行为。
4. [IMA Measurements Export and Delete](https://docs.kernel.org/security/IMA-export-delete.html)：`CONFIG_IMA_STAGING`、measurement 暂存与删除接口。
5. [Linux IMA Wiki](https://sourceforge.net/p/linux-ima/wiki/Home/)：measurement、appraisal、EVM 的整体关系和运行时测量列表。
6. [systemd ima-setup](https://github.com/systemd/systemd/blob/main/src/core/ima-setup.c)：`/etc/ima/ima-policy` 的加载路径和启动期策略来源。
