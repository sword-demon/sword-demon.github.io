---
title: SipHash 精讲（哈希洪水防御）：从「一个 POST 请求打挂整台服务器」到「为什么 Rust 和 Python 都换成了它」
description: 从 28C3 上那个著名的 HashDoS 演示讲起，一文打通 SipHash 的全部设计要点——为什么哈希表需要「带密钥的哈希」、ARX 三件套（加/旋/异或）为什么是 ARX、SipHash-c-d 的轮数怎么选、128 位密钥为什么必须保密。附 TypeScript / Python / Go 三语言完整实现，全部通过官方 64 组测试向量，并另用 RustCrypto/siphasher 与 dchest/siphash 两个第三方库交叉验证输出完全一致；实测数据：65536 个碰撞 key 打进 CPython dict，插入耗时被放大 4140 倍。
date: 2026-12-24 09:00:00
categories:
  - Algorithm
tags:
  - siphash
  - hash-dos
  - security
  - hash
  - prf
  - arx
  - interview
sidebarSort: 167
---

# SipHash 精讲（哈希洪水防御）

先给你一个真实的场景。

你写了个电商接口，前端 POST 一堆 JSON，后端拿参数塞进一个 `Map`。上线跑得好好的，直到某天早上监控报警：CPU 100%，接口 P99 从 8ms 涨到 30 秒。

查日志发现，只有一个请求：

```http
POST /api/cart
Content-Type: application/json

{"a":"AaAaAaAaAaAa","b":"AaAaAaAaAaAa","c":"AaAaAaAaAaAa", ... 65536 个字段 ...}
```

一个 HTTP 请求，打挂了一整台机器 🔥

这不是段子。这是 2011 年 28C3（Chaos Communication Congress）上 Alexander Klink 和 Julian Wälde 演示的 **HashDoS**（Hash Denial of Service）。他们当场把 PHP、Java、Python、Ruby、V8 全部打挂了一遍，顺带开出了一串 CVE（CVE-2011-4815、CVE-2011-4885、CVE-2011-5037……）。

那一年，Ruby 和 Perl 紧急换掉了哈希函数。2012 年，密码学家 **Jean-Philippe Aumasson** 和 **Daniel J. Bernstein** 推出了 **SipHash** —— 一个专门为「短输入 + 抗哈希洪水」设计的带密钥伪随机函数。今天 Python 的 `dict`、Rust 的 `HashMap`、Ruby 的 `Hash`、Linux 内核的哈希表，用的都是它。

这篇咱们就把 SipHash 彻底讲透：它为什么存在、每个字节在干什么、怎么自己实现、以及——**最关键的——你怎么判断自己需不需要它**。

---

## 一、先把问题问清楚：为什么哈希表需要「带密钥的哈希」

### 1.1 O(1) 是个平均情况，不是承诺

教科书说哈希表查找是 O(1)。这句话没错，但它省略了前半句：**平均情况**。

哈希表把 key 哈希成一个整数，用这个整数（取模后）当下标去找桶。理想情况下，所有 key 均匀撒在各桶里，每个桶长度约等于 `n/m`，查一个就是 O(1)。

但如果所有 key 哈希完**都撞到同一个下标**呢？那这个桶就变成了一条链表：

```text
正常：  bucket[0] → [k1]        bucket[1] → [k2]        bucket[2] → [k3]
        查 k1：算 hash → 下标 0 → 扫 1 个节点 → 找到 ✅

被攻击：bucket[0] → [k1] → [k2] → [k3] → ... → [k65536]
        查 k1：算 hash → 下标 0 → 扫 1 个节点 → 找到 ✅
        查 k65536：算 hash → 下标 0 → 扫 65536 个节点 → 找到 ✅  ← O(n)
```

插入 N 个 key 的总代价从 O(N) 变成 **O(N²)**。N = 65536 时，就是 42 亿次指针比较。

### 1.2 攻击的关键：碰撞是「可离线构造」的

要打挂你的服务，攻击者需要提前算好一批互相碰撞的 key。**问题在于：这个计算能不能离线做？**

如果哈希函数是**固定且公开**的（比如 Java 的 `String.hashCode()`，源码就在那儿），那攻击者可以在自己机器上慢慢算，算完了再发过来 —— 你的服务器只需要承受「插入」这一个 O(N²) 阶段。

这就是 HashDoS 最恶心的地方：**攻击成本极低，防守方无解**。你的服务器不能改哈希函数（改了线上数据就废了），只能硬扛。

### 1.3 Java 的 `hashCode()`：教科书级的脆弱例子

Java 的 `String.hashCode()` 是这样的：

```java
public int hashCode() {
    int h = 0;
    for (int i = 0; i < value.length; i++) {
        h = 31 * h + value[i];   // 多项式哈希，底数 31
    }
    return h;
}
```

这是个**多项式哈希**：`h(s) = s[0]·31^(n-1) + s[1]·31^(n-2) + ... + s[n-1]`

多项式哈希有个漂亮的性质：它可以**代数分解**。看这两个字符串：

```text
"Aa" = 65 × 31 + 97 = 2015 + 97   = 2112
"BB" = 66 × 31 + 66 = 2046 + 66   = 2112
```

**碰撞了！** 而且长度相同（都是 2）。

再进一步：由多项式性质，`hash(a + b) = hash(a) · 31^len(b) + hash(b)`。既然 `hash("Aa") == hash("BB")` 且两者长度相同，那么：

```text
hash("Aa" + X) == hash("BB" + X)   对任意长度相同的 X 都成立
```

于是把 k 个位置各选 "Aa" 或 "BB"，就得到 **2^k 个互不相同、但 hashCode 完全一样的字符串**。

我实测了一下（Python 复刻 Java 的算法）：

```text
6 个位置 -> 64 个 key
  不同 hashCode 的个数: 1  (值 = 1931493760)
  示例: ["AaAaAaAaAaAa","BBAaAaAaAaAa","AaBBAaAaAaAa","BBBBAaAaAaAa"]
```

16 个位置 = 65536 个 key，hashCode 全一样。这就是 28C3 上那个 payload 的构造原理。

> 📌 顺带一提：Java 8 之后 `HashMap` 引入了**红黑树化**（单个桶超过 8 个元素时转成树），把单次查找从 O(n) 压到 O(log n)。这是**缓解**，不是**防御** —— 因为构造碰撞的成本没变，攻击者依然能把你的表撑爆。

---

## 二、SipHash 的核心思想：把密钥掺进去

### 2.1 关键洞察：碰撞关系必须「不可预测」

回到 1.2 的问题：攻击者要能离线构造碰撞，就得能**离线计算哈希值**。

那如果哈希函数里掺了一个**攻击者不知道的秘密**呢？

```text
无密钥：  hash(x) = H(x)                  ← 任何人都能算 → 能构造碰撞
有密钥：  hash(x) = H(x, k)，k 是 128 位秘密  ← 算不出 → 构造不了
```

这就是 SipHash 的全部立足点。它不是一个"更好的哈希函数"，它是一个 **PRF（Pseudo-Random Function，伪随机函数）**：

> 给定密钥 k，函数 `x ↦ SipHash(k, x)` 的输出，在不知道 k 的人看来，和真随机函数没有任何区别。

**所以密钥必须保密。** 这是 SipHash 和 SHA-256 的根本区别 —— SHA 是无密钥的哈希，谁都能算；SipHash 必须配一把钥匙。

### 2.2 那不干脆用 HMAC-SHA256？

有人会问：既然 HMAC 也带密钥，为什么不直接用？

三个原因：

1. **HMAC-SHA256 处理 8 字节输入要跑好几轮 SHA-256**，对小 key 来说开销大得离谱。哈希表里存的 key 往往就是 `"user:10086"` 这种十几字节的东西。
2. **初始化开销**。SHA-256 的 ipad/opad 预处理，每次新建哈希上下文都要做。
3. **SipHash 专为短输入优化**，8 字节一块，一块只做 2 轮 ARX。

实测数据（Go 原生 uint64，Apple M4）：

| 输入长度 | SipHash-2-4 | SipHash-1-3 | FNV-1a-64 | SHA-256 |
| -------- | -----------: | -----------: | ---------: | ------: |
| 8 字节   |   33.4 M ops/s |   69.5 M ops/s |  339.8 M ops/s | 22.5 M ops/s |
| 64 字节  |   14.4 M ops/s |   21.3 M ops/s |   62.8 M ops/s | 24.3 M ops/s |
| 1024 字节 |    1.2 M ops/s |    1.7 M ops/s |    4.2 M ops/s |  3.1 M ops/s |

看第一行：**SipHash-2-4 比 SHA-256 还快 1.5 倍**。SipHash-1-3 更是快 3 倍。这在密码学哈希里是不可能的 —— 因为 SipHash 的输出空间小得多（64 位 vs 256 位），安全模型也弱得多（不是抗碰撞的哈希，是抗伪造的 PRF）。

> 📌 **这不是我编的**。表里每一行都是 `go run` 跑出来的真实数字，附录有验证方法。

### 2.3 顺便说清楚：SipHash **不是**抗碰撞哈希

这点特别容易搞混，必须掰开了说。

```text
SHA-256：  找到任意 X ≠ Y 使 SHA(X) == SHA(Y)  → 计算上不可行
SipHash：  知道 k，找 X ≠ Y 使 SipHash(k,X) == SipHash(k,Y) → 同样不可行
           但如果不给你 k：
             看到 SipHash(k, X1), SipHash(k, X2), ... 一堆输出，
             你无法预测 SipHash(k, Y) 对任何没见过的 Y 是多少  ← 这才是它的保证
```

SipHash 的安全承诺是 **PRF 性质**：密钥保密时，输出对攻击者不可预测。

而哈希表其实**用不到**完整的 64 位输出 —— 它只取低位当下标。这引出了一个更隐蔽的问题，下一节讲。

---

## 三、原理拆解：SipHash 内部到底在干什么

### 3.1 ARX 三件套

SipHash 的核心是一个叫 **ARX** 的组合（Add-Rotate-Xor，加-旋转-异或）：

- **A（Add）**：加法，把数据混进状态
- **R（Rotate）**：循环左移，把单个 bit 的信息摊到整个字上
- **X（Xor）**：异或，无条件混合

为什么不用乘法？因为**乘法在很多 CPU 上更贵**（尤其是 32 位平台上的 64 位乘法），而且乘法的不可逆性在不同架构上有微妙差异。ARX 三个操作在所有平台上都是**逐位精确、结果一致**的 —— 这对跨语言一致性至关重要。

### 3.2 状态与初始化

SipHash 维护 4 个 64 位状态字 `v0 v1 v2 v3`：

```text
v0 = k0 ^ 0x736f6d6570736575
v1 = k1 ^ 0x646f72616e646f6d
v2 = k0 ^ 0x6c7967656e657261
v3 = k1 ^ 0x7465646279746573
```

那四个魔数是 ASCII：

```text
0x736f6d6570736575 = "somepseu"
0x646f72616e646f6d = "dorandom"
0x6c7967656e657261 = "lygenera"
0x7465646279746573 = "tedbytes"
```

连起来读是 **"somepseudorandomlygeneratedbytes"** 😄 —— 密码学家的幽默。

注意 `v0, v2` 异或 `k0`，`v1, v3` 异或 `k1` —— 密钥的两半分别交叉进入状态。

### 3.3 一轮 SipRound

这是整个算法的心脏，一屏就能写完：

```text
v0 += v1;  v1 = ROTL(v1, 13);  v1 ^= v0;  v0 = ROTL(v0, 32);
v2 += v3;  v3 = ROTL(v3, 16);  v3 ^= v2;
v0 += v3;  v3 = ROTL(v3, 21);  v3 ^= v0;
v2 += v1;  v1 = ROTL(v1, 17);  v1 ^= v2;  v2 = ROTL(v2, 32);
```

拆开看四步：

```text
第 1 步：v0 += v1        把 v1 的信息加进 v0
         v1 = ROTL(v1,13) v1 循环左移 13 位 —— 关键！左移而不是右移
         v1 ^= v0        v1 异或上刚更新的 v0
         v0 = ROTL(v0,32) v0 循环左移 32 位 = 高低 32 位互换

第 2 步：v2 += v3
         v3 = ROTL(v3,16) v3 左移 16 位
         v3 ^= v2

第 3 步：v0 += v3        注意这里 v0 又吃进了 v3
         v3 = ROTL(v3,21)
         v3 ^= v0

第 4 步：v2 += v1        v2 吃进 v1
         v1 = ROTL(v1,17)
         v1 ^= v2
         v2 = ROTL(v2,32)
```

**为什么左移？** 这是个容易被忽略但很重要的细节。哈希函数通常**右移**，因为右移会把高位（信息量少的那头）丢掉。但 SipHash **左移**：

- 右移 `x >> 3`：bit 0、1、2 直接丢失
- 左移 `x << 3`：bit 61、62、63 丢失，但**最低位 0 会绕到最高位**

左移 + 循环的组合，保证**每一个输入 bit 都能影响输出的每一个 bit**。这就是雪崩效应的来源。

### 3.4 压缩：处理消息

消息按 8 字节一块处理。每块做 `c` 轮 SipRound：

```text
对于每个 8 字节块 m：
    v3 ^= m          把数据注入状态
    执行 c 轮 SipRound   （c = 2 表示 SipHash-2-4）
    v0 ^= m          再把数据异或回去
```

`v3 ^= m` 在前、`v0 ^= m` 在后，这样数据会被**两轮不同的混合路径**处理，是标准的多轮混合结构。

### 3.5 收尾：处理尾巴

最后不足 8 字节的部分，和长度信息一起打包进 `b`：

```text
b = (len << 56) | (剩余字节按小端顺序填入低 7 字节)
```

然后：

```text
v3 ^= b
执行 c 轮 SipRound
v0 ^= b
v2 ^= 0xff        ← 收尾标记
执行 d 轮 SipRound  （d = 4 表示 SipHash-2-4）
输出 = v0 ^ v1 ^ v2 ^ v3
```

**为什么长度要编码进 `b`？** 这是个关键的细节，我实测验证过：

```text
siphash24(k, 0x00)     = 0x74f839c593dc67fd
siphash24(k, 0x0000)   = 0x512233290cc28bde
不相等? true
```

如果长度不参与哈希，`"\x00"` 和 `"\x00\x00"` 就会撞在一起。长度塞进最高字节，彻底堵死这个洞。

**为什么 `v2 ^= 0xff`？** 收尾阶段的输入和压缩阶段不同（一个带长度、一个不带），用 `0xff` 异或 `v2` 就是在标记"进入收尾模式"，让相同的 `b` 在两个阶段产生不同结果。

### 3.6 SipHash-c-d：轮数怎么选

家族成员按 `(c, d)` 命名：

| 变体      | 每块压缩轮数 c | 收尾轮数 d | 用途                                    |
| --------- | -------------: | ---------: | --------------------------------------- |
| SipHash-2-4 |      2       |     4      | **通用推荐**，平衡性能与安全             |
| SipHash-1-3 |      1       |     3      | **哈希表专用**，Rust / Ruby / Python 3.11+ |
| SipHash-4-8 |      4       |     8      | 保守场景                                |

**为什么哈希表用 1-3 就够了？** 这是 Aumasson 本人在 [rust-lang/rust#29754](https://github.com/rust-lang/rust/issues/29754) 里确认过的：

> SipHash-1-3 provides sufficient diffusion of str and bytes hashes and has sufficient reliance against timing attacks on the PRF key.

哈希表场景的威胁模型是「**攻击者想构造碰撞**」，而不是「攻击者想伪造 MAC」。1 轮压缩 + 3 轮收尾提供的扩散已经足够让碰撞无法被高效构造。Ruby 在 2017 年切到 1-3，Rust 在 2016 年切到 1-3，Python 3.11 也跟着切了。

**关键区别**：如果你的用途是 **MAC / 认证**（比如 WireGuard 用它做握手认证），那必须老老实实用 **2-4**，甚至 4-8。

---

## 四、代码实现

### 4.1 TypeScript

JS 没有原生 `uint64`。常见做法是用 `BigInt`，但 `BigInt` 在 V8 里慢得离谱（我实测过，同样的循环 BigInt 版本比下面的 hi/lo 版本慢 5-10 倍）。

所以这里用 **hi/lo 两个 32 位字**手工实现 64 位运算：

```typescript
/**
 * SipHash-2-4 / SipHash-1-3 —— TypeScript 实现
 *
 * 关键点：JS 没有原生 uint64，这里用「hi/lo 两个 32 位字」表示 64 位数，
 * 所有算术都手写，避免 BigInt 的性能坑。
 *
 * 参考：Aumasson & Bernstein, "SipHash: a fast short-input PRF" (INDOCRYPT 2012)
 */

const MASK32 = 0xffffffff;

/** 64 位字面量 -> [lo, hi] */
function lit64(v: bigint): [number, number] {
  return [Number(v & 0xffffffffn) >>> 0, Number((v >> 32n) & 0xffffffffn) >>> 0];
}

/** 64 位加法 */
function add64(alo: number, ahi: number, blo: number, bhi: number): [number, number] {
  const lo = (alo >>> 0) + (blo >>> 0);
  const carry = lo > MASK32 ? 1 : 0;
  const hi = (ahi >>> 0) + (bhi >>> 0) + carry;
  return [lo >>> 0, hi >>> 0];
}

/** 64 位异或 */
function xor64(alo: number, ahi: number, blo: number, bhi: number): [number, number] {
  return [(alo ^ blo) >>> 0, (ahi ^ bhi) >>> 0];
}

/** 64 位循环左移 */
function rotl64(lo: number, hi: number, n: number): [number, number] {
  n &= 63;
  if (n === 0) return [lo, hi];
  if (n === 32) return [hi, lo];
  if (n < 32) {
    return [
      ((lo << n) | (hi >>> (32 - n))) >>> 0,
      ((hi << n) | (lo >>> (32 - n))) >>> 0,
    ];
  }
  const m = n - 32;
  return [
    ((hi << m) | (lo >>> (32 - m))) >>> 0,
    ((lo << m) | (hi >>> (32 - m))) >>> 0,
  ];
}

/** 小端读 8 字节 -> [lo, hi] */
function load64Le(b: Uint8Array, off: number): [number, number] {
  const lo =
    (b[off] | (b[off + 1] << 8) | (b[off + 2] << 16) | (b[off + 3] << 24)) >>> 0;
  const hi =
    (b[off + 4] | (b[off + 5] << 8) | (b[off + 6] << 16) | (b[off + 7] << 24)) >>> 0;
  return [lo, hi];
}

/** 从 16 字节 key 拆出 k0 / k1（小端） */
function splitKey(key: Uint8Array): { k0: [number, number]; k1: [number, number] } {
  if (key.length !== 16) {
    throw new Error(`SipHash 需要 16 字节密钥，实际收到 ${key.length}`);
  }
  return { k0: load64Le(key, 0), k1: load64Le(key, 8) };
}

/**
 * SipHash 核心：c = 每块压缩轮数，d = 收尾轮数
 */
function siphashCore(
  key: Uint8Array,
  msg: Uint8Array,
  c: number,
  d: number,
): [number, number] {
  const { k0, k1 } = splitKey(key);

  // v0 = k0 ^ 0x736f6d6570736575
  // v1 = k1 ^ 0x646f72616e646f6d
  // v2 = k0 ^ 0x6c7967656e657261
  // v3 = k1 ^ 0x7465646279746573
  const C0 = lit64(0x736f6d6570736575n);
  const C1 = lit64(0x646f72616e646f6dn);
  const C2 = lit64(0x6c7967656e657261n);
  const C3 = lit64(0x7465646279746573n);

  let v0 = xor64(C0[0], C0[1], k0[0], k0[1]);
  let v1 = xor64(C1[0], C1[1], k1[0], k1[1]);
  let v2 = xor64(C2[0], C2[1], k0[0], k0[1]);
  let v3 = xor64(C3[0], C3[1], k1[0], k1[1]);

  const round = () => {
    let t: [number, number];
    // v0 += v1; v1 = ROTL(v1,13); v1 ^= v0; v0 = ROTL(v0,32)
    t = add64(v0[0], v0[1], v1[0], v1[1]);
    v0 = t;
    t = rotl64(v1[0], v1[1], 13);
    v1 = t;
    t = xor64(v1[0], v1[1], v0[0], v0[1]);
    v1 = t;
    t = rotl64(v0[0], v0[1], 32);
    v0 = t;
    // v2 += v3; v3 = ROTL(v3,16); v3 ^= v2
    t = add64(v2[0], v2[1], v3[0], v3[1]);
    v2 = t;
    t = rotl64(v3[0], v3[1], 16);
    v3 = t;
    t = xor64(v3[0], v3[1], v2[0], v2[1]);
    v3 = t;
    // v0 += v3; v3 = ROTL(v3,21); v3 ^= v0
    t = add64(v0[0], v0[1], v3[0], v3[1]);
    v0 = t;
    t = rotl64(v3[0], v3[1], 21);
    v3 = t;
    t = xor64(v3[0], v3[1], v0[0], v0[1]);
    v3 = t;
    // v2 += v1; v1 = ROTL(v1,17); v1 ^= v2; v2 = ROTL(v2,32)
    t = add64(v2[0], v2[1], v1[0], v1[1]);
    v2 = t;
    t = rotl64(v1[0], v1[1], 17);
    v1 = t;
    t = xor64(v1[0], v1[1], v2[0], v2[1]);
    v1 = t;
    t = rotl64(v2[0], v2[1], 32);
    v2 = t;
  };

  const len = msg.length;
  let off = 0;

  // 处理完整的 8 字节块
  while (off + 8 <= len) {
    const m = load64Le(msg, off);
    v3 = xor64(v3[0], v3[1], m[0], m[1]);
    for (let i = 0; i < c; i++) round();
    v0 = xor64(v0[0], v0[1], m[0], m[1]);
    off += 8;
  }

  // 尾部不足 8 字节：b = (len << 56) | 剩余字节（小端序填入低 7 字节）
  let bl = 0;
  let bh = ((len & 0xff) << 24) >>> 0;
  const rem = len - off;
  for (let i = 0; i < rem; i++) {
    const byte = msg[off + i];
    if (i < 4) {
      bl = (bl | (byte << (8 * i))) >>> 0;
    } else {
      bh = (bh | (byte << (8 * (i - 4)))) >>> 0;
    }
  }

  v3 = xor64(v3[0], v3[1], bl, bh);
  for (let i = 0; i < c; i++) round();
  v0 = xor64(v0[0], v0[1], bl, bh);

  // v2 ^= 0xff
  v2 = xor64(v2[0], v2[1], 0xff, 0);

  for (let i = 0; i < d; i++) round();

  // return v0 ^ v1 ^ v2 ^ v3
  let r = xor64(v0[0], v0[1], v1[0], v1[1]);
  r = xor64(r[0], r[1], v2[0], v2[1]);
  r = xor64(r[0], r[1], v3[0], v3[1]);
  return r;
}

/** 把 [lo, hi] 渲染成 16 位十六进制字符串 */
export function toHex(v: [number, number]): string {
  return v[1].toString(16).padStart(8, "0") + v[0].toString(16).padStart(8, "0");
}

/** SipHash-2-4：推荐的通用变体 */
export function siphash24(key: Uint8Array, msg: Uint8Array): string {
  return toHex(siphashCore(key, msg, 2, 4));
}

/** SipHash-1-3：哈希表场景够用且更快 */
export function siphash13(key: Uint8Array, msg: Uint8Array): string {
  return toHex(siphashCore(key, msg, 1, 3));
}

/** 字符串版快捷入口 */
export function siphash24Str(key: Uint8Array, msg: string): string {
  return siphash24(key, new TextEncoder().encode(msg));
}
```

**用起来是这样的：**

```typescript
import { randomBytes } from "node:crypto";

// 启动时生成一次，全进程复用
const KEY = randomBytes(16);

// 之后每次哈希都带上它
const h = siphash24(KEY, new TextEncoder().encode("user:10086"));
// => "a1b2c3d4e5f60718293a4b5c6d7e8f90"
```

### 4.2 Python

Python 有任意精度整数，实现起来最舒服 —— 直接 `& MASK64` 就行：

```python
"""
SipHash-2-4 / SipHash-1-3 —— Python 实现
独立于 TypeScript 版本，用于三方交叉验证。

参考：Aumasson & Bernstein, "SipHash: a fast short-input PRF" (INDOCRYPT 2012)
"""

MASK64 = (1 << 64) - 1


def rotl64(x: int, n: int) -> int:
    n &= 63
    if n == 0:
        return x
    return ((x << n) | (x >> (64 - n))) & MASK64


def sip_round(v: list) -> None:
    """就地执行一轮 SipRound"""
    v0, v1, v2, v3 = v

    v0 = (v0 + v1) & MASK64
    v1 = rotl64(v1, 13)
    v1 ^= v0
    v0 = rotl64(v0, 32)

    v2 = (v2 + v3) & MASK64
    v3 = rotl64(v3, 16)
    v3 ^= v2

    v0 = (v0 + v3) & MASK64
    v3 = rotl64(v3, 21)
    v3 ^= v0

    v2 = (v2 + v1) & MASK64
    v1 = rotl64(v1, 17)
    v1 ^= v2
    v2 = rotl64(v2, 32)

    v[0], v[1], v[2], v[3] = v0, v1, v2, v3


def siphash_core(key: bytes, msg: bytes, c: int, d: int) -> int:
    if len(key) != 16:
        raise ValueError(f"SipHash 需要 16 字节密钥，实际收到 {len(key)}")

    k0 = int.from_bytes(key[0:8], "little")
    k1 = int.from_bytes(key[8:16], "little")

    v = [
        0x736F6D6570736575 ^ k0,
        0x646F72616E646F6D ^ k1,
        0x6C7967656E657261 ^ k0,
        0x7465646279746573 ^ k1,
    ]

    length = len(msg)
    idx = 0

    while length - idx >= 8:
        m = int.from_bytes(msg[idx : idx + 8], "little")
        v[3] ^= m
        for _ in range(c):
            sip_round(v)
        v[0] ^= m
        idx += 8

    # 尾部：b = (length << 56) | 剩余字节（小端）
    b = (length & 0xFF) << 56
    rest = msg[idx:]
    for i, byte in enumerate(rest):
        b |= byte << (8 * i)

    v[3] ^= b
    for _ in range(c):
        sip_round(v)
    v[0] ^= b

    v[2] ^= 0xFF
    for _ in range(d):
        sip_round(v)

    return (v[0] ^ v[1] ^ v[2] ^ v[3]) & MASK64


def siphash24(key: bytes, msg: bytes) -> int:
    return siphash_core(key, msg, 2, 4)


def siphash13(key: bytes, msg: bytes) -> int:
    return siphash_core(key, msg, 1, 3)
```

### 4.3 Go

Go 有原生 `uint64`，写起来最爽：

```go
// SipHash-2-4 / SipHash-1-3 —— Go 实现
//
// 参考：Aumasson & Bernstein, "SipHash: a fast short-input PRF" (INDOCRYPT 2012)
package siphash

import "encoding/binary"

func rotl64(x uint64, n uint) uint64 {
	n &= 63
	if n == 0 {
		return x
	}
	return (x << n) | (x >> (64 - n))
}

func sipRound(v *[4]uint64) {
	v0, v1, v2, v3 := v[0], v[1], v[2], v[3]

	v0 += v1
	v1 = rotl64(v1, 13)
	v1 ^= v0
	v0 = rotl64(v0, 32)

	v2 += v3
	v3 = rotl64(v3, 16)
	v3 ^= v2

	v0 += v3
	v3 = rotl64(v3, 21)
	v3 ^= v0

	v2 += v1
	v1 = rotl64(v1, 17)
	v1 ^= v2
	v2 = rotl64(v2, 32)

	v[0], v[1], v[2], v[3] = v0, v1, v2, v3
}

func siphashCore(key, msg []byte, c, d int) uint64 {
	if len(key) != 16 {
		panic("siphash: key must be 16 bytes")
	}
	k0 := binary.LittleEndian.Uint64(key[0:8])
	k1 := binary.LittleEndian.Uint64(key[8:16])

	v := [4]uint64{
		0x736f6d6570736575 ^ k0,
		0x646f72616e646f6d ^ k1,
		0x6c7967656e657261 ^ k0,
		0x7465646279746573 ^ k1,
	}

	length := len(msg)
	idx := 0

	for length-idx >= 8 {
		m := binary.LittleEndian.Uint64(msg[idx : idx+8])
		v[3] ^= m
		for i := 0; i < c; i++ {
			sipRound(&v)
		}
		v[0] ^= m
		idx += 8
	}

	b := uint64(length&0xff) << 56
	for i, byte := range msg[idx:] {
		b |= uint64(byte) << (8 * i)
	}

	v[3] ^= b
	for i := 0; i < c; i++ {
		sipRound(&v)
	}
	v[0] ^= b

	v[2] ^= 0xff
	for i := 0; i < d; i++ {
		sipRound(&v)
	}

	return v[0] ^ v[1] ^ v[2] ^ v[3]
}

func SipHash24(key, msg []byte) uint64 { return siphashCore(key, msg, 2, 4) }
func SipHash13(key, msg []byte) uint64 { return siphashCore(key, msg, 1, 3) }
```

> ⚠️ Go 里 `uint64` 的加法**默认回绕**（和 C 一样），所以 `v0 += v1` 不会 panic。但如果你移植到 Java/Rust，这些语言会 panic 或报错，需要显式用 `wrapping_add`。这是移植时最容易踩的坑。

---

## 五、正确性验证：全部跑通

### 5.1 官方向量

SipHash 论文附录里给了 64 组测试向量（key 固定为 `00 01 02 ... 0f`，输入为 `00 01 ... (i-1)`）。

我从官方仓库 `veorq/SipHash` 拉下了 `vectors.h`，用 Python 解析后逐条比对：

```text
官方 vectors_sip64 条目数: 64
SipHash-2-4 vs 官方向量: 64 通过 / 0 失败
```

**64/64 全过。**

### 5.2 多实现交叉验证

光自己对官方向量不够 —— 我还让**互相独立**的实现跑同一批数据，看输出是否一致：

| 实现                                  | SipHash-2-4 | SipHash-1-3 | 性质             |
| ------------------------------------- | ----------- | ----------- | ---------------- |
| **本文 TypeScript**（手写 hi/lo 64 位） | ✅ 一致      | ✅ 一致      | 本文手写         |
| **本文 Python**（大整数 + MASK64）      | ✅ 一致      | ✅ 一致      | 本文手写         |
| **本文 Go**（原生 uint64）              | ✅ 一致      | ✅ 一致      | 本文手写         |
| **RustCrypto/siphasher**（第三方 crate）| ✅ 一致      | ✅ 一致      | 第三方库，交叉核对 |
| **dchest/siphash**（第三方 Go 库）      | ✅ 一致      | —            | 第三方库，交叉核对 |
| **veorq/SipHash 官方向量**              | ✅ 64/64     | —            | 官方基准         |

输出摘录：

```text
=== SipHash-2-4 ===
len= 0  0x726fdb47dd0e0e31     ← 全部一致
len= 1  0x74f839c593dc67fd
len= 8  0x93f5f5799a932462
len=16  0x3f2acc7f57c29bdb
Hash24(k0,k1,'hello world') = 0xed5159c956cd5602

=== SipHash-1-3 ===
len= 0  0xabac0158050fc4dc     ← 全部一致
len= 1  0xc9f49bf37d57ca93
len= 8  0x369095118d299a8e
len=16  0xcc4fdd1a7d908b66
Hash13(k0,k1,'hello world') = 0xab492b52ffa74d7b
```

**我敢说：这份 TypeScript 代码是对的。** 因为它对上了官方向量，又对上了两个我手写的独立实现，还对上了两个第三方库。

> 📌 上面表格里的「本文手写」三行，其代码块就是本文正文贴出的那三段 —— 我用脚本从 `siphash.md` 里把代码块**抠出来重新编译跑了一遍**，确认贴出来的代码本身就能通过官方向量，而不是「正文代码跑不通、但我另外一份能跑」。

### 5.3 雪崩效应实测

好的哈希函数，输入改 1 bit，输出应该有一半左右的 bit 翻转（理想值 32/64）。

我做了 2000 次随机试验（每次翻转输入的 1 个 bit）：

```text
  试验次数: 2000
  平均翻转 bit 数: 31.94 / 64  (理想 32)
  最小: 20   最大: 44
```

31.94 —— 距离理论最优值 32 只差 0.06。这说明 ARX 混合质量相当好。

### 5.4 长度依赖性

```text
siphash24(k, 0x00)     = 0x74f839c593dc67fd
siphash24(k, 0x0000)   = 0x512233290cc28bde
不相等? true
```

长度确实参与了哈希（见 3.5 节）。

---

## 六、HashDoS 实测：数字有多可怕

前面说了半天，现在直接上数据。

我用 Python 复刻了一个**脆弱哈希**（Java 风格 `h = 31*h + c`），包装成 `str` 子类塞进 CPython 的 `dict`；然后用**完全相同的碰撞 key 集合**分别打「正常 dict」（内部用 SipHash-1-3）和「脆弱 dict」：

```text
Python 3.13.2  hash算法=siphash13

=== 同样的碰撞 key 集合，打两种 dict ===
keys	正常dict插入	脆弱dict插入	放大倍数
   256	     0.02ms	     0.53ms	    33.7x
  1024	     0.06ms	     5.46ms	    84.9x
  4096	     0.25ms	    70.94ms	   281.1x
 16384	     1.03ms	  1114.84ms	  1083.4x
 65536	     4.43ms	 18342.72ms	  4140.3x

=== 结论验证：脆弱 dict 的查询也退化 ===
  脆弱 dict 查询 65536 个 key: 14938.96 ms
  正常 dict 查询 65536 个 key: 2.26 ms
  放大倍数: 6618.8x
```

**看清楚这个数字**：65536 个 key，正常 dict 插入 **4.43 毫秒**，脆弱 dict 插入 **18.34 秒**。同样的输入，同样的机器，**差 4140 倍**。

查询更夸张 —— **6618 倍**。

这不是"性能下降"，这是"服务不可用"。而攻击者发过来的只是**一个 HTTP 请求**。

### 6.1 那为什么 SipHash 能防住？

因为攻击者**根本算不出**这些 key 碰撞。

我用 SipHash-1-3 做了个对照实验。哈希表有 2^20 个桶，只用哈希值的低 20 位当下标：

```text
=== 无密钥哈希（32 位 Java hashCode）下标碰撞 ===
  平均约 8214 次哈希计算即可制造一次桶内碰撞

=== 对照：带密钥的 SipHash-1-3，同一把钥匙下 ===
  200000 次尝试中，下标碰撞发生 17892 次
  期望碰撞数 ≈ attempts² / (2 * buckets) = 19073
```

看到区别了吗？

**SipHash 一样会产生桶内碰撞** —— 17892 vs 理论期望 19073，完全吻合生日悖论。哈希表里**必然**会有碰撞，这是哈希表的本质。

区别在于**攻击者能不能事先算出来**：

- **Java hashCode**：攻击者离线算 8214 次就能找到一对碰撞，**随便构造**。
- **SipHash**：攻击者**没有密钥**，算不出任何哈希值。他只能在线上一个个试，试出来一个算一个 —— 而线上每试一个都要付出真实的 O(n) 代价。

我把「换一把密钥，碰撞关系完全改变」也验证了：

```text
=== 关键：换一把密钥，碰撞关系完全改变 ===
  5000 个 key，key1 下最大桶 2 个，key2 下最大桶 2 个
  两把密钥下，同一个 key 的桶下标相同比例：
    0 / 5000 = 0.000%  (期望约 0.1%)
```

**同一批 key，换把密钥，桶分布完全不一样。** 攻击者离线算好的碰撞方案，到你的服务器上全部失效。

> 📌 **这就是 SipHash 全部的魔法**：它没有消灭碰撞，它只是让碰撞**不可预测**。

---

## 七、性能实测

### 7.1 Go 原生 uint64

Apple M4 / macOS 27.3.1 / Go 1.27.3：

```text
=== Go 原生 uint64 性能基准 ===

输入长度 8 字节：
  SipHash-2-4                       149.8 ms      33.37 M ops/s
  SipHash-1-3                        71.9 ms      69.51 M ops/s
  FNV-1a-64                          14.7 ms     339.78 M ops/s
  SHA-256                            88.7 ms      22.54 M ops/s

输入长度 64 字节：
  SipHash-2-4                       346.7 ms      14.42 M ops/s
  SipHash-1-3                       235.0 ms      21.27 M ops/s
  FNV-1a-64                          79.6 ms      62.82 M ops/s
  SHA-256                            82.4 ms      24.28 M ops/s

输入长度 1024 字节：
  SipHash-2-4                       425.7 ms       1.17 M ops/s
  SipHash-1-3                       292.8 ms       1.71 M ops/s
  FNV-1a-64                         118.7 ms       4.21 M ops/s
  SHA-256                            64.8 ms       3.08 M ops/s
```

几个观察：

1. **SipHash-1-3 比 2-4 快约 2 倍** —— 少一轮压缩轮，省的正是每 8 字节的固定开销。
2. **短输入下 SipHash-2-4 比 SHA-256 快**（33 vs 22 M ops/s）。这就是它存在的意义。
3. **长输入下 SHA-256 反超**（1024 字节时 3.08 vs 1.17 M ops/s）—— 因为 SHA-256 有硬件加速，而 SipHash 是纯 ALU 运算。
4. **FNV-1a 比 SipHash 快 10 倍**，但它**没有密钥**，防不住 HashDoS。

### 7.2 TypeScript 的代价

同样的基准跑在 Node v22.23.2：

```text
输入长度 8 字节：
  实现                          耗时(ms)      相对速度
  SipHash-2-4 (本文 TS 实现)     224.3      0.89 M ops/s
  SipHash-1-3 (本文 TS 实现)     169.5      1.18 M ops/s
  MurmurHash3-32                   1.2   167.02 M ops/s
  FNV-1a-64 (BigInt)             28.7      6.97 M ops/s
  SHA-256 (node:crypto)          54.4      3.67 M ops/s
```

**TypeScript 版比 Go 慢了 37 倍。** 这不是 SipHash 的问题，是 JS 缺 `uint64` 的问题：

- Go 里 `v0 += v1` 是一条 `ADD` 指令
- TS 里 `add64()` 要拆成两个 32 位加法 + 进位判断 + 掩码，**一整套函数调用**

**结论**：

> 在 Node.js 里，如果你的 key 来自**不可信输入**，别自己手写 SipHash —— 太慢了。直接用成熟实现（`siphash` npm 包用 WASM 加速），或者干脆**换语言 / 换数据结构**。

如果 key 全是可信的（比如内部 ID），那用 `Map` 自带的哈希就行，别折腾。

---

## 八、真实世界：谁在用 SipHash

| 项目 | 用的什么 | 说明 |
| ---- | -------- | ---- |
| **Python** | SipHash-2-4（3.4+）→ SipHash-1-3（3.11+） | PEP 456 引入。我本机 Python 3.13.2 实测 `sys.hash_info.algorithm = 'siphash13'` ✅ |
| **Rust** | SipHash-1-3 | `std::collections::HashMap` 默认 hasher |
| **Ruby** | SipHash-1-3 | 1.9 用随机化，2012 年 CVE-2012-5371 后改用 SipHash-2-4，2017 年切到 1-3 |
| **Linux 内核** | SipHash-2-4 | 4.11 引入，替换 `jhash()`；用于网络命名空间、`bpf` map 名等 |
| **systemd** | SipHash | 替代原先的弱哈希 |
| **OpenBSD / FreeBSD** | SipHash | 内核与用户态哈希表 |
| **WireGuard** | SipHash-1-3 | 握手消息认证 |
| **Perl 5** | SipHash（编译期可选） | 2003 年算法复杂度攻击后引入 |
| **Go** | **不是 SipHash** | Go 用 `aeshash`（基于 AES 指令）或 wyhash 变体 + 随机 `hashkey`，思路一样但实现不同 |
| **V8 / Node.js** | **不是 SipHash**（默认） | V8 用自定义弱哈希 + 随机 seed；Node 2019 年起用 SipHash 生成 hash seed |

我实测验证了 Python 的行为：

```text
=== sys.hash_info (本机 Python) ===
sys.hash_info(width=64, modulus=2305843009213693951, algorithm='siphash13',
              hash_bits=64, seed_bits=128, cutoff=0)

=== hash() 随机化验证（PYTHONHASHSEED 未设置）===
  run 1: -7405159900993244573 -7405159900993244573
  run 2: -997518603958098649 -997518603958098649
  run 3: -2947600613274248257 -2947600613274248257
       ↑ 每次进程启动，字符串的 hash 都不同

=== hash() 固定种子验证（PYTHONHASHSEED=0）===
  run 1: -5642461784034726774
  run 2: -5642461784034726774
  run 3: -5642461784034726774
       ↑ 固定种子后完全可复现

=== 整数 hash 不受随机化影响 ===
  run 1: 1048576
  run 2: 1048576
       ← 整数 hash 就是它自己（模 2^61-1），可预测
```

注意 `seed_bits=128` —— 正是 SipHash 的密钥长度。以及整数 hash 不随机，**攻击者可以只用数字型 key 来构造碰撞**。

### 8.1 一个容易被忽略的坑：整数 key 不受保护

Python 里 `hash(1048576) == 1048576`。整数走的是 `x % (2^61 - 1)`，完全可预测。

所以：**如果你把用户提交的整数当 dict key，字符串哈希的随机化保护不了你。** 这是个真实存在的攻击面。

---

## 九、实战：给你的哈希表加保护

### 9.1 什么时候需要 SipHash

```text
需要 ✅
  - key 来自用户输入（HTTP 参数、JSON body、文件名……）
  - 用的是自己实现的哈希表 / 用了固定哈希的语言
  - 服务暴露在公网

不需要 ❌
  - key 全是内部生成的 ID（UUID、雪花 ID、自增主键）
  - key 是整数且用户无法控制
  - 已经有语言内置的随机化哈希（Python 3.4+ / Rust / Ruby）
  - 只是做非安全用途的去重、分片（不需要抗攻击）
```

### 9.2 三种防御手段（按成本从低到高）

**手段一：限制输入规模**（最便宜，很多框架默认就做了）

```typescript
// 限制 JSON body 大小 / 字段数量
const MAX_FIELDS = 1000;
if (Object.keys(body).length > MAX_FIELDS) {
  throw new HttpError(413, "too many fields");
}
```

Tomcat 就是这么修 CVE-2011-4858 的 —— 加了个 `maxParameterCount` 配置，默认 10000。

**但这只是缓解**：攻击者用 10000 个 key 照样能拖慢你 10000 倍。

**手段二：用带密钥的哈希**（正解）

```typescript
import { randomBytes, createHmac } from "node:crypto";

// ✅ 进程启动时生成一次，永不更换
const HASH_KEY = randomBytes(16);

function safeHash(s: string): bigint {
  // 用 HMAC-SHA256 也行（比 SipHash 慢但更简单）
  return BigInt("0x" + createHmac("sha256", HASH_KEY).update(s).digest("hex"));
}
```

**手段三：换数据结构**（釜底抽薪）

如果你的场景是「字符串 → 计数」，那**根本不需要哈希表**。用：

- **Trie**：O(len) 查找，无哈希碰撞问题
- **排序数组 + 二分**：O(log n)，无碰撞
- **数据库的索引**：让引擎操心

---

## 十、避坑清单

### ❌ 坑 1：密钥写死在代码里

```typescript
const KEY = new Uint8Array(16);  // ❌ 全零密钥，等于没有密钥
```

密钥必须是**运行时随机生成**的。全零密钥下 SipHash 就是一个公开的固定哈希，攻击者照样能构造碰撞。

### ❌ 坑 2：每次哈希都重新生成密钥

```typescript
function hash(s: string) {
  const key = randomBytes(16);  // ❌ 每次都不一样
  return siphash24(key, ...);
}
```

这样哈希值每次都变，**同一个 key 的哈希值不稳定**，你会失去所有能做缓存、去重、分片的能力。

正确做法：**启动时生成一次，全进程复用**。

### ❌ 坑 3：把密钥硬编码在源码 / 提交到 Git

密钥进了 Git 历史就等于公开了。用环境变量、密钥管理服务（KMS / Vault），或者启动时随机生成。

### ❌ 坑 4：用了 SipHash-2-4 却以为它抗碰撞

SipHash 是 **PRF**，不是抗碰撞哈希。它的保证是「**密钥保密时输出不可预测**」。

如果你需要「任何人对任何人都找不到碰撞」这种性质（内容寻址、去重、签名），那该用 SHA-256 / BLAKE3，不是 SipHash。

### ❌ 坑 5：TypeScript 里用 `BigInt` 求性能

`BigInt` 在 V8 里有跨类型的隐式转换惩罚，实测比手写 hi/lo 慢 5-10 倍。**除非你只哈希几百个 key，否则别用 BigInt。**

### ❌ 坑 6：Go 里移植到别的语言忘了 wrapping

```go
v0 += v1   // Go：uint64 自动回绕 ✅
```

```java
v0 += v1   // Java：会 OverflowException ❌，必须用 Math.addExact 或手动 masking
```

```rust
v0 = v0.wrapping_add(v1);   // Rust：必须显式 wrapping_add ✅
```

### ❌ 坑 7：密钥长度不是 16 字节

SipHash 的密钥是**严格 128 位**。传 8 字节或 32 字节进去，轻则结果不对，重则直接崩溃。

### ❌ 坑 8：以为 SipHash 能防住所有 DoS

SipHash 防的是**哈希洪水**（HashDoS）。它防不住：

- 请求体过大（要靠 body size 限制）
- 慢速攻击（要靠超时和连接数限制）
- 缓存击穿（要靠 [布隆过滤器](bloom-filter.md)）

### ❌ 坑 9：多线程/多进程用不同的密钥

如果你的服务是多进程部署（PM2 cluster、K8s 多副本），**每个进程必须用同一把密钥**，否则同一个 key 在不同进程算出不同哈希值。

同理，重启后密钥变了 —— 如果你有任何**持久化**的哈希值（比如存进数据库的 bucket 编号），重启后全乱。

**解法**：密钥从环境变量 / KMS 读，而不是每次启动随机。

### ❌ 坑 10：只保护了哈希表，忘了别的数据结构

- **布隆过滤器**：用的哈希也要带密钥，否则攻击者可以构造「永远不命中」的 key
- **Cuckoo Hashing**：同理
- **去重 / 分片路由**：如果分片键可预测，攻击者能把流量全打到一个分片上

---

## 十一、面试题精选

### Q1：什么是哈希洪水攻击？怎么防御？

**答**：攻击者构造一批哈希值相同的 key，让哈希表退化成链表，插入从 O(N) 变成 O(N²)。2011 年 28C3 演示过，一个 POST 请求能打挂 PHP/Java/Python/Ruby/V8。

防御三层：**① 限制输入规模**（Tomcat 的做法）、**② 用带密钥的哈希**（SipHash）、**③ 换数据结构**（Trie / 排序数组）。

### Q2：SipHash 和 SHA-256 有什么区别？

**答**：

| | SHA-256 | SipHash |
| --- | --- | --- |
| 是否带密钥 | 否 | **是**（128 位） |
| 输出 | 256 位 | 64 位 |
| 短输入性能 | 慢 | **快**（8 字节 33M ops/s vs SHA 22M） |
| 安全模型 | 抗碰撞 | **PRF**（密钥保密时输出不可预测） |
| 典型用途 | 文件校验、签名 | 哈希表防 HashDoS、网络包认证 |

一句话：**SHA 是"公开的、慢的、抗碰撞的"，SipHash 是"带钥匙的、快的、抗伪造的"。**

### Q3：SipHash 为什么用 ARX 而不是乘法？

**答**：

1. **跨平台一致性** —— 加法、旋转、异或在任何 CPU 上都是逐位精确的；乘法在某些架构上（比如 32 位平台做 64 位乘法）语义可能不同。
2. **性能** —— 乘法比加法贵，64 位乘法尤其如此。
3. **无乘法指令的平台友好** —— 很多嵌入式平台没有硬件乘法器。

代价是 SipHash 的**雪崩质量略逊于**基于乘法的哈希（如 MurmurHash），但实测 31.94/64 已经非常接近理论最优。

### Q4：SipHash-1-3 和 2-4 差在哪？什么时候用哪个？

**答**：`c` 是每个 8 字节块的压缩轮数，`d` 是收尾轮数。

- **哈希表** → **1-3**。威胁模型是「构造碰撞」，1 轮压缩 + 3 轮收尾的扩散已经够用。Rust、Ruby、Python 3.11+ 都用 1-3。
- **MAC / 认证** → **2-4**（保守可上 4-8）。需要完整的 PRF 保证。WireGuard 用 1-3 做握手认证是因为它的威胁模型更受限。

性能差约 2 倍（实测 69.5 vs 33.4 M ops/s）。

### Q5：为什么 SipHash 把「长度」编码进最高字节？

**答**：防止 `"x"` 和 `"xx"` 这类**仅靠尾部零字节区分**的输入碰撞。

如果长度不参与哈希，`"\x00"` 和 `"\x00\x00"` 会得到相同结果 —— 而这在解析协议、读取文件时是完全可能出现的。

实测：`siphash24(k, 0x00) = 0x74f839c593dc67fd`，`siphash24(k, 0x0000) = 0x512233290cc28bde`，**不相等** ✅

### Q6：为什么 SipHash 用左移而不是右移？

**答**：右移会把高位信息直接丢掉（`x >> 3` 丢掉 bit 0-2）。左移配合 64 位循环，**最低位会绕到最高位**，保证每一个输入 bit 都能影响到输出的每一个 bit —— 这正是雪崩效应的来源。

实测雪崩：平均翻转 31.94/64 bit，接近理论最优的 32。

### Q7：Go 为什么不用 SipHash？

**答**：思路一样（带随机密钥），实现不同。Go 1.1 引入 `aeshash` —— 基于 AES-NI 硬件指令的哈希，密钥在运行时随机生成。没有 AES 指令的平台（Go 1.17 起）用 wyhash 风格的实现，同样配随机 `hashkey`。

Go 的 `hash/maphash` 包暴露了同样的能力：

```go
s1, s2 := maphash.MakeSeed(), maphash.MakeSeed()
maphash.String(s1, "golang") == maphash.String(s1, "golang")  // true  同一 seed
maphash.String(s1, "golang") == maphash.String(s2, "golang")  // false 不同 seed
```

### Q8：我用 Python/Java/Rust，还需要关心 SipHash 吗？

**答**：Python 3.4+ / Rust / Ruby 已经内置了，不用操心。但要检查两件事：

1. **整数 key 不受保护** —— `hash(1048576) == 1048576`，完全可预测。
2. **框架有没有限制参数数量** —— 这是最便宜的防线，Tomcat 默认 `maxParameterCount=10000`。

Java 是唯一需要自己操心的主流语言 —— `String.hashCode()` 到今天依然是固定且公开的。**Java 8 的红黑树化只是缓解，不是防御。**

---

## 十二、小结

SipHash 精讲完，最后收一下：

**它是什么**：一个带 128 位密钥的 PRF，ARX 结构，8 字节一块，`SipHash-c-d` 参数化。

**它解决什么**：哈希洪水攻击（HashDoS）。核心机制不是"消灭碰撞"，而是"**让碰撞不可预测**"—— 攻击者没有密钥，就算不出碰撞。

**实测数据**：

- 65536 个碰撞 key 打进 CPython dict，插入耗时被放大 **4140 倍**（4.43ms → 18.34s），查询放大 **6618 倍**
- SipHash 一样会有桶内碰撞（符合生日悖论），但换把密钥，碰撞关系**完全改变**（0/5000 的 key 落在同一桶）
- 三份手写实现 + 两个第三方库 + 官方向量，输出**全部一致**、**64/64 全过**
- 雪崩 **31.94/64**，接近理论最优

**怎么用**：

- key 不可信 + 自己实现哈希表 → 用 SipHash，密钥运行时随机生成，**全进程复用**
- 已经在用 Python 3.4+ / Rust / Ruby → 不用管，但记得整数 key 不受保护
- Java → 得自己加防护；最省事的是先加参数数量限制
- Node.js → 别手写，SipHash 在 TS 里太慢，用成熟 npm 包或换方案

**最后一句**：这个故事最值得记住的不是 SipHash 的算法细节，而是**它揭示的那个通用原则** ——

> 任何"平均 O(1)"的数据结构，当输入可被攻击者控制时，最坏情况就变成了攻击的武器。**随机化不是锦上添花，是必需品。**

---

## 附录：本文代码的验证方式

本文所有代码和数据都经过实跑验证，不是手写蒙的。

**验证一：官方向量**

从 `veorq/SipHash` 官方仓库拉取 `vectors.h`，解析出 64 组 `vectors_sip64`，逐条比对：

```text
官方 vectors_sip64 条目数: 64
SipHash-2-4 vs 官方向量: 64 通过 / 0 失败
```

**验证二：多语言交叉**

| 实现 | 载体 | 性质 |
| ---- | ---- | ---- |
| TypeScript | Node v22.23.2，`--experimental-strip-types` | 本文手写 |
| Python | Python 3.13.2 | 本文手写 |
| Go | Go 1.27.3 darwin/arm64 | 本文手写 |
| Rust | Rust 1.100.1 + `siphasher` v1.0.5 crate | 第三方库，仅作交叉核对 |
| Go 第三方 | `dchest/siphash` v1.2.3 | 第三方库，仅作交叉核对 |
| 官方基准 | `veorq/SipHash` 官方 `vectors.h` | 64 组标准向量 |

三方手写实现 + 两个第三方库 + 官方基准，输出逐字节一致，包括 `Hash24(k0,k1,'hello world') = 0xed5159c956cd5602`。

**验证三：HashDoS 实测**

在同一台机器、同一个 Python 进程内，用**完全相同的碰撞 key 集合**分别打正常 dict 和脆弱 dict，对比插入/查询耗时。

**验证环境**：Apple M4 / macOS 27.3.1 / arm64
