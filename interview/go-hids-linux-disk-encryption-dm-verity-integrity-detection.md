---
title: "Go 主机安全面试：Linux 磁盘加密与完整性链路（dm-crypt / LUKS2 / dm-verity）检测"
date: 2026-12-23 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- linux
- disk-encryption
- luks
- dm-verity
- detection
---

# Go 主机安全面试：Linux 磁盘加密与完整性链路（dm-crypt / LUKS2 / dm-verity）检测

## 岗位场景

面试官给的是一段很常见的现场描述：

> "客户一台文件服务器被物理接触了，攻击者拿移动硬盘把整盘做了镜像，回来用同样的 passphrase 解密挂载，改了几个脚本再塞回去。我们上线的 EDR 全程一条告警都没有——因为篡改发生在机器不运行的时候。"

这段话戳中了主机安全最容易回避的盲区：**在线 EDR 只能看见"运行中的系统"**。只要攻击者能拿到块设备写权限（物理接触、虚拟机磁盘文件、云盘快照、备份介质），他完全可以离线改写磁盘，然后把磁盘挂回去。系统正常启动、进程正常、文件路径正常，只有内容变了。

这时候真正能救命的不是"再多采集一条进程事件"，而是**磁盘加密与完整性校验链路**：

- **dm-crypt / LUKS2** 负责机密性：没有密钥，看到的只是密文；
- **dm-verity** 负责完整性：数据被改了就直接读不出来。

对主机安全产品来说，这一层不是"去做加密"，而是**去观测和守护这条加密/完整性链路本身**：加密还在不在、完整性校验还在不在、根哈希有没有被换掉、引导链有没有被改。这条线属于典型的"攻击面在 Agent 之外、但结论必须由 Agent 给"的地带。

下面 10 道题围绕这条主线展开：device-mapper 模型、LUKS2 头部与 JSON 元数据、dm-verity 表参数与超级块、绕过手法与检测点、Go 采集实现、误报治理与现场排障。

## 高频面试题

### 1. 主机安全为什么要在意磁盘加密和 dm-verity？在线 EDR 的盲区到底在哪？

**简洁答案**

因为 EDR 是"在线视角"：它采集进程、文件、网络、系统调用这些**运行时**事件。攻击者一旦能在机器不运行的时候改写块设备（物理接触、拿云盘快照、拿备份镜像、拿虚拟机磁盘文件），在线采集一条都看不到。磁盘加密与只读完整性校验，就是把"离线篡改"从**不可见**变成**不可用或可发现**的关键控制面。

**关键知识点**

- 攻击面要分成两半看：**在线**（用户态提权、漏洞、Web RCE、内核漏洞）和**离线**（块设备、bootloader、固件、initramfs、镜像）。EDR 天然只覆盖前一半。
- **dm-crypt 只给机密性，不给完整性**。攻击者改掉密文块，设备照样能解密，解出来的是攻击者想要的内容。加密磁盘被改是完全正常的，不会有任何报错。
- **dm-verity 给完整性，但前提是根哈希可信**。内核文档把话说得很直白：digest 是 "the cryptographic hash of the root hash block and the salt"，并且 "This hash should be trusted as there is no other authenticity beyond this point."——往后就没有更多信任了。
- 所以产品侧的职责边界很清楚：**我们不负责解密磁盘，也不负责替客户"实现"完整性校验；我们负责回答"这条链路还在不在、有没有被降级、根哈希有没有变"**。

**Go 落地思路**

把加密/完整性层当成一条独立的"安全配置基线"，而不是零散的进程事件。采集对象是**指纹**而不是**内容**：

- 设备指纹：LUKS2 的 `uuid` + `seqid` + keyslot 集合 + KDF 参数 + segment 加密算法；
- 映射指纹：dm 设备名、`uuid`、holders/slaves 关系、挂载点；
- 完整性指纹：dm-verity 的表参数（尤其是根哈希）与超级块字段。

指纹和客户资产台账/基线比对，产生的是**配置漂移类**结论，而不是"某进程做了某事"的行为结论。这个区分在后面第 10 题讲误报治理时非常关键。

### 2. device-mapper 是什么？为什么说"文件路径"不是唯一真相？

**简洁答案**

device-mapper（dm）是内核里的**块设备虚拟化层**。它把一个或多个底层块设备组合成一个新的逻辑块设备 `/dev/mapper/<name>`，这个映射的行为由一张"表"（table）描述，表由若干段组成，每段是 `<起始扇区> <长度> <target> <参数>`。常见 target 有 `linear`、`crypt`、`verity`、`integrity`、`mirror`、`thin`、`snapshot`、`multipath`。

**关键知识点**

- 段的语义由 target 决定：`crypt` 段做加密，`verity` 段做只读完整性校验，`thin`/`snapshot` 段做精简池和写时复制。同一块盘上可以叠好几层：`/dev/sda2 → crypt → root` 或者 `sda → thin-pool → snapshot → verity`。
- **映射关系在 sysfs 里是可读的**：`/sys/dev/block/<major>:<minor>/dm/` 下有 `name`、`uuid`、`holders`、`slaves`。`holders` 是"谁占着我"，`slaves` 是"我占着谁"。顺着这条边就能把一个逻辑设备还原到物理盘。
- **这也是"路径不是真相"的根源**：业务看到的 `/var/www/a.php`，实际落在某个 dm 设备之上的文件系统的某个块上。取证要回答"这个文件到底存在哪块盘上"，必须能沿 dm 栈下钻；反过来，攻击者也可以利用层数隐藏写入位置。
- `dmsetup table` 输出的就是这张表。例如内核文档给的 verity 示例：

  ```text
  0 2097152 verity 1 /dev/sda1 /dev/sda2 4096 4096 262144 1 sha256 <digest> <salt>
  ```

**Go 落地思路**

采集器要能输出"**dm 栈快照**"：设备名、`uuid`、holders/slaves 边、对应挂载点。它不参与检测逻辑本身，而是作为所有文件类事件的**存储层上下文**——只有这样才能回答客户那句"这个被删的 webshell 到底落在哪块物理盘、哪个分区上"。

注意一个安全细节：`dmsetup table` 里有 `--showkeys` 选项，会把 `crypt` 段的密钥打出来。**采集侧永远不要加这个选项**，密钥一旦进了日志就是二次泄露。

### 3. dm-crypt 和 LUKS2 是什么关系？一条完整的加密链路长什么样？

**简洁答案**

它们是**两个层面的东西**：LUKS2 是磁盘上的**元数据格式**，dm-crypt 是内核里的**加密 target**，cryptsetup 是把它们串起来的用户态工具。cryptsetup 读 LUKS2 头部、派生密钥，然后通过 device-mapper 的 ioctl 把 `crypt` target 挂到内核，内核 dm-crypt 从此负责真正的加解密。

**关键知识点**

典型链路：

```text
/dev/sda2  --(LUKS2 头部)-->  dm-crypt(/dev/mapper/root)  -->  ext4  -->  挂载点 /
```

- **LUKS2 头部里没有明文密钥**。它装的是：keyslots（口令派生的密钥区）、tokens（指向内核 keyring 等外部密钥的引用）、segments（数据段：加密算法、扇区大小、IV 策略）、digests（当前激活的摘要与 keyslot 的绑定关系）。
- **dm-crypt 的表参数**（内核 `dm-crypt.rst`）是 `<cipher> <key> <iv_offset> <device path> <offset>`，其中 key 可以写成 `:keyring_name` 的形式，表示密钥放在内核 keyring 里——这也是**开机自解密**的常见实现。
- 这条链路上真正有"身份"意义的是 LUKS2 头部的 `uuid`：它是这块加密卷的稳定标识，`/etc/crypttab`、云盘配置、备份脚本都用它，而不是 `/dev/sda2` 这种会漂移的设备路径。

**Go 落地思路**

做**"加密卷身份"解析**：从 dm 设备出发，找到它下面的 LUKS2 分区，解析出 `uuid`，输出成一条稳定资产记录：

```text
资产：加密卷 luks-3f2b9c11  ->  dm 设备 cryptroot(253:0)  ->  物理分区 /dev/sda2  ->  挂载点 /
```

有了这个稳定标识，后面的所有比对（根哈希是否变了、keyslot 是否多了、这个 UUID 在这台机器上是不是唯一的）才有意义。

### 4. LUKS2 头部是什么格式？Go 怎么解析？哪些字段是检测信号？

**简洁答案**

LUKS2 头部 = **4096 字节二进制区 + JSON 元数据区**。二进制区全是**大端序**（这点和后面 dm-verity 超级块的小端序正好相反，面试时值得主动提一句）。字段布局如下（全部偏移相对头部起点）：

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 6 | magic | 主头 `LUKS\xba\xbe`，二级头 `SKUL\xba\xbe` |
| 6 | 2 | version | 固定为 2 |
| 8 | 8 | hdr_size | 头部总长度（含 JSON 区），源码校验范围 0x4000–0x400000 |
| 16 | 8 | seqid | 每次更新头部递增，用于回滚检测 |
| 24 | 48 | label | 人类可读标签 |
| 72 | 32 | checksum_alg | 头部校验算法 |
| 104 | 64 | salt | 该头部的随机盐 |
| 168 | 40 | uuid | 加密卷稳定标识 |
| 208 | 48 | subsystem | 归属子系统标签 |
| 256 | 8 | hdr_offset | 二级头所在偏移 |
| 448 | 64 | csum | 头部校验和 |

JSON 区从偏移 4096 开始，长度由 `hdr_size` 决定。二级头位于偏移 `hdr_size` 处（magic 是 `SKUL\xba\xbe`），合法落点是 0x4000 / 0x8000 / 0x100000 / 0x200000 / 0x400000。

**Go 落地思路**

解析成结构体，再从"字段变化"里挖检测信号：

- `seqid` **变小** → 头部回滚（用旧副本覆盖了新头），高危；
- `uuid` 变了 → 这块盘被换过或者被"重格式化"，需要和资产台账核对；
- `checksum_alg` 被换成更弱的算法 → 校验降级；
- `hdr_size` 越界或 magic 不对 → 头部损坏，或者根本不是 LUKS2（别把它当成"加密盘被破坏"直接告警，很多设备上根本没有 LUKS）。

下面是可直接用的解析实现（`luks2.go`）：

```go
package dmsec

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const (
	// LUKS2BinaryLen 是 LUKS2 主头部二进制区的长度，JSON 元数据区紧随其后。
	LUKS2BinaryLen = 4096
	// LUKS2MinHeaderSize 是源码校验的最小头部尺寸（含 JSON 区）。
	LUKS2MinHeaderSize = 0x4000
	// LUKS2MaxHeaderSize 是源码校验的最大头部尺寸（含 JSON 区）。
	LUKS2MaxHeaderSize = 0x400000
)

var (
	// LUKS2Magic 是 LUKS2 主头部的 magic。
	LUKS2Magic = []byte("LUKS\xba\xbe")
	// LUKS2SecondaryMagic 是 LUKS2 二级头部的 magic。
	LUKS2SecondaryMagic = []byte("SKUL\xba\xbe")
)

// LUKS2Header 是 LUKS2 主头部的解析结果，字段全部按大端序读取。
type LUKS2Header struct {
	Magic        string
	Version      uint16
	HeaderSize   uint64
	SeqID        uint64
	Label        string
	ChecksumAlg  string
	Salt         []byte
	UUID         string
	Subsystem    string
	HeaderOffset uint64
	Metadata     LUKS2Metadata
}

// LUKS2Metadata 只保留与检测相关的 JSON 元数据字段。
type LUKS2Metadata struct {
	Keyslots map[string]LUKS2Keyslot `json:"keyslots"`
	Tokens   map[string]LUKS2Token   `json:"tokens"`
	Segments map[string]LUKS2Segment `json:"segments"`
	Digests  map[string]LUKS2Digest  `json:"digests"`
}

// LUKS2Keyslot 描述一个密钥槽及其 KDF 参数。
type LUKS2Keyslot struct {
	Type    string `json:"type"`
	KeySize int    `json:"key_size"`
	AF      struct {
		Type    string `json:"type"`
		Stripes int    `json:"stripes"`
		Hash    string `json:"hash"`
	} `json:"af"`
	Area struct {
		Type   string `json:"type"`
		Offset string `json:"offset"`
		Size   string `json:"size"`
	} `json:"area"`
	KDF struct {
		Type   string `json:"type"`
		Time   int    `json:"time"`
		Memory int    `json:"memory"`
		CPUs   int    `json:"cpus"`
		Hash   string `json:"hash"`
	} `json:"kdf"`
}

// LUKS2Token 描述一个 token（keyring 等外部密钥引用）。
type LUKS2Token struct {
	Type string `json:"type"`
}

// LUKS2Segment 描述一个数据段（crypt / plain 等）。
type LUKS2Segment struct {
	Type       string `json:"type"`
	Encryption string `json:"encryption"`
	SectorSize int    `json:"sector_size"`
	IVTweak    string `json:"iv_tweak"`
	Offset     string `json:"offset"`
	Size       string `json:"size"`
	VolumeKey  string `json:"volume_key"`
	Device     string `json:"device"`
	Mapping    string `json:"mapping"`
}

// LUKS2Digest 描述一个已激活的 digest 及其绑定的 keyslot。
type LUKS2Digest struct {
	Type     string   `json:"type"`
	Keyslots []string `json:"keyslots"`
}

// ParseLUKS2 解析 LUKS2 主头部：前 4096 字节二进制区 + 其后的 JSON 元数据区。
func ParseLUKS2(data []byte) (LUKS2Header, error) {
	if len(data) < LUKS2BinaryLen {
		return LUKS2Header{}, fmt.Errorf("luks2: 数据不足 %d 字节", LUKS2BinaryLen)
	}
	if string(data[:len(LUKS2Magic)]) != string(LUKS2Magic) {
		return LUKS2Header{}, errors.New("luks2: magic 不匹配，不是 LUKS2 主头部")
	}
	hdr := LUKS2Header{
		Magic:        string(LUKS2Magic),
		Version:      binary.BigEndian.Uint16(data[6:8]),
		HeaderSize:   binary.BigEndian.Uint64(data[8:16]),
		SeqID:        binary.BigEndian.Uint64(data[16:24]),
		Label:        cstring(data[24:72]),
		ChecksumAlg:  cstring(data[72:104]),
		Salt:         data[104:168],
		UUID:         cstring(data[168:208]),
		Subsystem:    cstring(data[208:256]),
		HeaderOffset: binary.BigEndian.Uint64(data[256:264]),
	}
	if hdr.Version != 2 {
		return LUKS2Header{}, fmt.Errorf("luks2: 不支持的版本 %d", hdr.Version)
	}
	if hdr.HeaderSize < LUKS2MinHeaderSize || hdr.HeaderSize > LUKS2MaxHeaderSize {
		return LUKS2Header{}, fmt.Errorf("luks2: 头部尺寸越界 %d", hdr.HeaderSize)
	}
	if uint64(len(data)) < hdr.HeaderSize {
		return LUKS2Header{}, fmt.Errorf("luks2: 头部被截断，需要 %d 字节，实际 %d", hdr.HeaderSize, len(data))
	}
	if err := json.Unmarshal(trimJSON(data[LUKS2BinaryLen:hdr.HeaderSize]), &hdr.Metadata); err != nil {
		return LUKS2Header{}, fmt.Errorf("luks2: JSON 元数据解析失败: %w", err)
	}
	return hdr, nil
}

// HasSecondaryHeader 判断二级头部是否存在于给定偏移处。
func HasSecondaryHeader(data []byte, offset int) bool {
	if offset < 0 || offset+len(LUKS2SecondaryMagic) > len(data) {
		return false
	}
	return string(data[offset:offset+len(LUKS2SecondaryMagic)]) == string(LUKS2SecondaryMagic)
}

func cstring(b []byte) string {
	if i := indexByte(b, 0); i >= 0 {
		b = b[:i]
	}
	return strings.TrimSpace(string(b))
}

func indexByte(b []byte, c byte) int {
	for i := range b {
		if b[i] == c {
			return i
		}
	}
	return -1
}

func trimJSON(b []byte) []byte {
	if i := indexByte(b, 0); i >= 0 {
		b = b[:i]
	}
	return []byte(strings.TrimSpace(string(b)))
}
```

配套的最小用例（`luks2_test.go`）：

```go
package dmsec

import (
	"encoding/binary"
	"strings"
	"testing"
)

func buildLUKS2(headerSize uint64, label, uuid, alg string, seqid uint64) []byte {
	buf := make([]byte, headerSize)
	copy(buf[0:6], LUKS2Magic)
	binary.BigEndian.PutUint16(buf[6:8], 2)
	binary.BigEndian.PutUint64(buf[8:16], headerSize)
	binary.BigEndian.PutUint64(buf[16:24], seqid)
	copy(buf[24:24+len(label)], label)
	copy(buf[72:72+len(alg)], alg)
	for i := 104; i < 168; i++ {
		buf[i] = byte(i)
	}
	copy(buf[168:168+len(uuid)], uuid)
	copy(buf[208:213], "cryptsetup")
	binary.BigEndian.PutUint64(buf[256:264], 0)
	meta := `{"keyslots":{"0":{"type":"luks2","key_size":64,"af":{"type":"luks1","stripes":4000,"hash":"sha256"},"area":{"type":"raw","offset":"32768","size":"258048"},"kdf":{"type":"argon2id","time":4,"memory":1048576,"cpus":4,"hash":"sha256"}}},"tokens":{"0":{"type":"keyring"}},"segments":{"0":{"type":"crypt","encryption":"aes-xts-plain64","sector_size":4096,"iv_tweak":"0","volume_key":"00","encryption_key":"00"}},"digests":{"0":{"type":"pbkdf2","keyslots":["0"]}}}`
	copy(buf[LUKS2BinaryLen:], meta)
	return buf
}

func TestParseLUKS2(t *testing.T) {
	data := buildLUKS2(0x4000, "data-disk", "3f2b9c11-2222-4444-8888-aabbccddeeff", "sha256", 7)
	hdr, err := ParseLUKS2(data)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if hdr.Version != 2 || hdr.HeaderSize != 0x4000 || hdr.SeqID != 7 {
		t.Fatalf("头部字段不对: %+v", hdr)
	}
	if hdr.Label != "data-disk" || hdr.ChecksumAlg != "sha256" {
		t.Fatalf("标签/校验算法不对: %q %q", hdr.Label, hdr.ChecksumAlg)
	}
	if !strings.HasPrefix(hdr.UUID, "3f2b9c11-") {
		t.Fatalf("uuid 不对: %q", hdr.UUID)
	}
	if len(hdr.Salt) != 64 || hdr.Salt[0] != 104 {
		t.Fatalf("salt 不对: %v", hdr.Salt[:4])
	}
	if len(hdr.Metadata.Keyslots) != 1 {
		t.Fatalf("keyslot 数量不对: %d", len(hdr.Metadata.Keyslots))
	}
	slot := hdr.Metadata.Keyslots["0"]
	if slot.KDF.Type != "argon2id" || slot.KDF.Memory != 1048576 || slot.Area.Offset != "32768" {
		t.Fatalf("keyslot 参数不对: %+v", slot)
	}
	if hdr.Metadata.Tokens["0"].Type != "keyring" {
		t.Fatalf("token 类型不对: %+v", hdr.Metadata.Tokens["0"])
	}
	if hdr.Metadata.Segments["0"].Encryption != "aes-xts-plain64" {
		t.Fatalf("segment 加密算法不对: %+v", hdr.Metadata.Segments["0"])
	}
}

func TestParseLUKS2Rejects(t *testing.T) {
	data := buildLUKS2(0x4000, "x", "y", "sha256", 1)
	if _, err := ParseLUKS2(data[:100]); err == nil {
		t.Fatal("截断数据应当报错")
	}
	bad := append([]byte{}, data...)
	copy(bad[0:6], "XXXXXX")
	if _, err := ParseLUKS2(bad); err == nil {
		t.Fatal("magic 不匹配应当报错")
	}
	bad = append([]byte{}, data...)
	binary.BigEndian.PutUint16(bad[6:8], 1)
	if _, err := ParseLUKS2(bad); err == nil {
		t.Fatal("版本不为 2 应当报错")
	}
	bad = append([]byte{}, data...)
	binary.BigEndian.PutUint64(bad[8:16], 0x1000)
	if _, err := ParseLUKS2(bad); err == nil {
		t.Fatal("头部尺寸过小应当报错")
	}
}

func TestHasSecondaryHeader(t *testing.T) {
	data := buildLUKS2(0x4000, "x", "y", "sha256", 1)
	if HasSecondaryHeader(data, 0x4000) {
		t.Fatal("0x4000 处不应存在二级头")
	}
	data = append(data, make([]byte, 16)...)
	copy(data[0x4000:0x4000+6], LUKS2SecondaryMagic)
	if !HasSecondaryHeader(data, 0x4000) {
		t.Fatal("0x4000 处应识别出二级头")
	}
	if HasSecondaryHeader(data, -1) {
		t.Fatal("负偏移应当返回 false")
	}
}
```

### 5. LUKS2 的 JSON 元数据里藏着哪些提权与持久化信号？

**简洁答案**

JSON 区是 LUKS2 的"业务大脑"，四个顶层对象各自对应一类攻击面：

- `keyslots`：每个槽位是一把"能用某个口令打开的钥匙"，带 KDF 参数、抗条带参数和密钥区布局；
- `tokens`：外部密钥引用，比如 `keyring` 类型的 token 表示"开机流程从内核 keyring 取密钥"；
- `segments`：数据段，描述加密算法、扇区大小、IV 策略；
- `digests`：当前激活的摘要，以及它绑定了哪些 keyslot。

**关键知识点**

值得盯的检测信号：

- **keyslot 数量比基线多**：多出来的槽位很可能就是攻击者留下的自己的口令；
- **KDF 参数显著低于基线**（argon2id 的 time/memory/cpus/hash 被调小）：这是典型的"弱化口令保护，方便离线爆破"；
- **出现基线之外的 token**：尤其是 `keyring` 类型 token，等于给了持久化一把"开机即用"的后门钥匙；
- **digests 里绑定了基线之外的 keyslot**：说明现在不止一把钥匙能解锁这盘；
- **segment 的加密算法被改**（例如从 `aes-xts-plain64` 换成其它），需要确认是不是有意的重加密作业。

**安全边界（这条一定要说）**

`segments` 里带有 `volume_key`、`encryption_key` 字段，`keyslots.area` 里带具体偏移。**这些是密钥材料，采集侧必须显式丢弃**，不能进日志、不能进上报报文、不能落库。表结构里保留字段是为了结构完整，实际只用 `type`/`encryption`/`sector_size` 这类非敏感字段。

**Go 落地思路**

把 JSON 元数据解析成一个"**密钥策略摘要**"上报，只含非敏感字段：

```text
keyslots: 3 个 (argon2id/sha256, time=4, memory=1048576, cpus=4)
tokens:   1 个 (keyring)
segments: aes-xts-plain64, sector_size=4096
digests:  激活 keyslot [0]
```

这样客服和排障同学一眼能看出"这台机器的口令保护强度是不是被改过"，同时不泄露任何密钥。

### 6. dm-verity 的表参数与哈希树是怎么回事？内核到底校验什么？

**简洁答案**

dm-verity 是**只读**的完整性 target。表参数（内核 `Documentation/admin-guide/device-mapper/verity.rst`）是：

```text
<version> <dev> <hash_dev> <data_block_size> <hash_block_size> <num_data_blocks> <hash_start_block> <algorithm> <digest> <salt>
```

- `<dev>` 是被保护的数据设备，`<hash_dev>` 是提供哈希树数据的设备；
- 哈希树是逐层聚合的：叶子节点是数据块的哈希，中间节点是子节点的哈希，根节点就是整棵树的哈希；
- `<digest>` 是**根块 + salt 的哈希**，也就是我们平时说的"根哈希"；
- `<hash_start_block>` 是以哈希块为单位、相对 `hash_dev` 起点到哈希树根块的偏移。

**关键知识点**

- **version 0 与 version 1 的差别**：0 是原始 Chromium OS 格式（salt 后置、摘要连续存放）；1 是当前格式（salt 前置、每个摘要按 2 的幂补零）。新建设备都用 1。
- `hash_dev` **允许和 `dev` 是同一个设备**，但内核文档明确要求"hash_start 应该落在被配置的 dm-verity 设备之外"（哈希区放在数据区之后）。这正是绕过的第一个入口。
- **内核只读哈希块，不读头部**。内核文档原话：verity kernel code 不读 on-disk header，只读紧随头部之后的哈希块，"It is expected that a user-space tool will verify the integrity of the verity header."。所以头部完整性是**用户态的责任**。
- 校验失败时读操作直接失败（EIO），dm 设备状态返回 `C`（Corruption），全部正常时返回 `V`。
- `check_at_most_once` 只是个**降级开关**：只校验首次读到的数据块，官方文档写得很清楚，这会 "provide a reduced level of security"，只能发现离线篡改，发现不了在线篡改。

**Go 落地思路**

采集 verity 段的全部参数并结构化上报，同时保留根哈希——它是后面所有"完整性是否被换掉"判断的锚。同时把 `check_at_most_once` 这类降级开关单独拎出来标记，因为它是**主动降低保护等级**的配置项，属于典型的"安全基线被削弱"。

### 7. dm-verity 超级块长什么样？为什么"内核不读它"这件事很重要？

**简洁答案**

超级块是 512 字节、**小端序**的结构，布局如下：

| 偏移 | 长度 | 字段 | 说明 |
| --- | --- | --- | --- |
| 0 | 8 | signature | 固定 `verity\0\0` |
| 8 | 4 | version | 固定 1 |
| 12 | 4 | hash_type | 0 = Chromium OS，1 = 普通 |
| 16 | 16 | uuid | 哈希设备的 UUID |
| 32 | 32 | algorithm | 哈希算法名，如 `sha256` |
| 64 | 4 | data_block_size | 数据块大小 |
| 68 | 4 | hash_block_size | 哈希块大小 |
| 72 | 8 | data_blocks | 数据块数量 |
| 80 | 2 | salt_size | salt 长度 |
| 88 | 256 | salt | salt 内容 |

块大小必须是 512 的整数倍、2 的幂且不超过 512 KiB；`salt_size` 不超过 256。cryptsetup 计算哈希树根块偏移时，会在超级块之后按哈希块向上对齐，所以默认 `hash_start_block = 1`（第 0 块留给超级块）。

**关键知识点**

- "内核不读它"直接引出两个检测点：
  1. **超级块本身可以被改而内核无感**——内核只信 dm 表里的 `<digest>` 参数；
  2. **超级块与表参数必须自洽**——`algorithm`、两个块大小、`data_blocks`、salt 都应该在表参数里有对应项。两边对不上，说明有人动过其中一边。
- 用户的正确使用姿势应该是：先由用户态工具校验头部与哈希树，再用可信的根哈希激活 dm 设备。**顺序反了，保护就失效了**。

**Go 落地思路**

用用户态代码完成内核不做的那部分校验，把"超级块 vs 表参数"的一致性检查做成显式规则。实现（`verity.go`）：

```go
package dmsec

import (
	"encoding/binary"
	"errors"
	"fmt"
)

const (
	// VeritySuperblockLen 是 dm-verity 超级块的长度。
	VeritySuperblockLen = 512
	// VerityHashTypeNormal 是普通（ChromiumOS 之外）的 hash 类型。
	VerityHashTypeNormal = 1
)

// VerityMagic 是 dm-verity 超级块的签名。
var VerityMagic = []byte("verity\x00\x00")

// VeritySuperblock 是 dm-verity 超级块的解析结果，字段全部按小端序读取。
type VeritySuperblock struct {
	Signature     string
	Version       uint32
	HashType      uint32
	UUID          string
	Algorithm     string
	DataBlockSize uint32
	HashBlockSize uint32
	DataBlocks    uint64
	SaltSize      uint16
	Salt          []byte
}

// ParseVeritySuperblock 解析 512 字节的 dm-verity 超级块。
func ParseVeritySuperblock(data []byte) (VeritySuperblock, error) {
	if len(data) < VeritySuperblockLen {
		return VeritySuperblock{}, fmt.Errorf("verity: 数据不足 %d 字节", VeritySuperblockLen)
	}
	if string(data[:len(VerityMagic)]) != string(VerityMagic) {
		return VeritySuperblock{}, errors.New("verity: 签名不匹配，不是 verity 超级块")
	}
	sb := VeritySuperblock{
		Signature:     string(VerityMagic),
		Version:       binary.LittleEndian.Uint32(data[8:12]),
		HashType:      binary.LittleEndian.Uint32(data[12:16]),
		UUID:          formatUUID(data[16:32]),
		Algorithm:     cstring(data[32:64]),
		DataBlockSize: binary.LittleEndian.Uint32(data[64:68]),
		HashBlockSize: binary.LittleEndian.Uint32(data[68:72]),
		DataBlocks:    binary.LittleEndian.Uint64(data[72:80]),
		SaltSize:      binary.LittleEndian.Uint16(data[80:82]),
	}
	if sb.Version != 1 {
		return VeritySuperblock{}, fmt.Errorf("verity: 不支持的超级块版本 %d", sb.Version)
	}
	if sb.HashType > VerityHashTypeNormal {
		return VeritySuperblock{}, fmt.Errorf("verity: 不支持的 hash 类型 %d", sb.HashType)
	}
	if !verityBlockSizeOK(sb.DataBlockSize) || !verityBlockSizeOK(sb.HashBlockSize) {
		return VeritySuperblock{}, fmt.Errorf("verity: 块大小非法 data=%d hash=%d", sb.DataBlockSize, sb.HashBlockSize)
	}
	if int(sb.SaltSize) > 256 {
		return VeritySuperblock{}, fmt.Errorf("verity: salt 长度越界 %d", sb.SaltSize)
	}
	sb.Salt = data[88 : 88+int(sb.SaltSize)]
	return sb, nil
}

// verityBlockSizeOK 对齐 cryptsetup 的校验：512 的整数倍、2 的幂、不超过 512 KiB。
func verityBlockSizeOK(size uint32) bool {
	if size < 512 || size > 512*1024 {
		return false
	}
	return size&(size-1) == 0
}

func formatUUID(b []byte) string {
	const hex = "0123456789abcdef"
	out := make([]byte, 0, 36)
	for i, c := range b {
		if i == 4 || i == 6 || i == 8 || i == 10 {
			out = append(out, '-')
		}
		out = append(out, hex[c>>4], hex[c&0x0f])
	}
	return string(out)
}
```

配套用例（`verity_test.go`）：

```go
package dmsec

import (
	"encoding/binary"
	"testing"
)

func buildVeritySB() []byte {
	buf := make([]byte, VeritySuperblockLen)
	copy(buf[0:8], VerityMagic)
	binary.LittleEndian.PutUint32(buf[8:12], 1)
	binary.LittleEndian.PutUint32(buf[12:16], 1)
	copy(buf[16:32], []byte{0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0x10, 0x32, 0x54, 0x76, 0x98, 0xba, 0xdc, 0xfe})
	copy(buf[32:38], "sha256")
	binary.LittleEndian.PutUint32(buf[64:68], 4096)
	binary.LittleEndian.PutUint32(buf[68:72], 4096)
	binary.LittleEndian.PutUint64(buf[72:80], 1024)
	binary.LittleEndian.PutUint16(buf[80:82], 8)
	copy(buf[88:96], []byte{1, 2, 3, 4, 5, 6, 7, 8})
	return buf
}

func TestParseVeritySuperblock(t *testing.T) {
	sb, err := ParseVeritySuperblock(buildVeritySB())
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if sb.Algorithm != "sha256" || sb.DataBlockSize != 4096 || sb.HashBlockSize != 4096 {
		t.Fatalf("字段不对: %+v", sb)
	}
	if sb.DataBlocks != 1024 || sb.SaltSize != 8 {
		t.Fatalf("数据块/salt 不对: %+v", sb)
	}
	if sb.UUID != "01234567-89ab-cdef-1032-547698badcfe" {
		t.Fatalf("uuid 不对: %q", sb.UUID)
	}
	if len(sb.Salt) != 8 || sb.Salt[7] != 8 {
		t.Fatalf("salt 不对: %v", sb.Salt)
	}
}

func TestParseVeritySuperblockRejects(t *testing.T) {
	if _, err := ParseVeritySuperblock(make([]byte, 100)); err == nil {
		t.Fatal("截断数据应当报错")
	}
	bad := buildVeritySB()
	copy(bad[0:8], "notaver!")
	if _, err := ParseVeritySuperblock(bad); err == nil {
		t.Fatal("签名不匹配应当报错")
	}
	bad = buildVeritySB()
	binary.LittleEndian.PutUint32(bad[8:12], 2)
	if _, err := ParseVeritySuperblock(bad); err == nil {
		t.Fatal("版本不为 1 应当报错")
	}
	bad = buildVeritySB()
	binary.LittleEndian.PutUint32(bad[64:68], 4095)
	if _, err := ParseVeritySuperblock(bad); err == nil {
		t.Fatal("非 2 的幂块大小应当报错")
	}
	bad = buildVeritySB()
	binary.LittleEndian.PutUint16(bad[80:82], 300)
	if _, err := ParseVeritySuperblock(bad); err == nil {
		t.Fatal("salt 越界应当报错")
	}
}
```

### 8. 攻击者能怎么绕过 dm-verity / LUKS2？我们的检测点应该放在哪？

**简洁答案**

一句话：**dm-verity 挡不住已经拿到 root 的攻击者，它只是把"篡改"变成"可检测"**。能重算哈希树的人，也能改掉根哈希；能改掉根哈希的人，只要同时改了引导链让内核加载这个新根哈希，dm-verity 就变成了自证自明的摆设。所以真正的防护是"根哈希锚定到可信链"，检测点则是"锚还牢不牢"。

**关键知识点**

常见的绕过手法与对应的检测点：

| 绕过手法 | 检测点 |
| --- | --- |
| 重算哈希树并替换根哈希 | 根哈希与基线/签名锚定比对；没有锚定就报"未锚定"这一配置结论 |
| 哈希树和数据放同一设备，攻击者一起改 | 表参数里 `hash_dev == dev` 且哈希区与数据区重叠 → 高危 |
| `dmsetup remove` 再用新根哈希重建 verity 设备 | dm 设备集合漂移 + DM_UEVENT 事件序列；重启后消失说明是运行期动作 |
| 卸载 verity，直接挂底层分区 | `/proc/mounts` 里出现底层设备直挂；verity 设备消失 |
| 改 initramfs / initrd 脚本 | initrd 与内核包版本对应关系校验（属于引导链，见 kexec 引导链那篇） |
| `luksConvert` 把 LUKS2 降级成 LUKS1 | 头部格式类型变化 + 二级头/备份头残留检测 |
| 用内核 keyring 承载 dm-crypt 密钥 | keyring 侧事件（见 Keyring 那篇） |
| `check_at_most_once` 之类降级开关 | dm 表参数本身，直接采集 |

**Go 落地思路**

检测点分三层落地：

1. **配置层**（周期采集）：dm 表参数、verity 超级块、LUKS2 头部与 JSON 元数据 → 和基线比对，出"配置漂移"；
2. **事件层**（netlink 驱动）：device-mapper 的 uevent 会带上 `DM_TARGET`、`DM_ACTION`、`DM_SEQNUM`、`DM_PATH`，dm 设备被删了、被改了，都能收到事件 → 出"设备拓扑变化"；
3. **关联层**：dm 事件 + 文件事件 + 进程事件按时间线和 `DM_SEQNUM` 串起来 → 出"攻击链"。

第 3 层是关键：单独一条"verity 设备被重建"可能只是运维；"verity 设备被重建" + "同进程随后写入了 web 目录下的文件" + "web 目录挂载点消失"，才是需要报警的组合。

### 9. 这套东西在 Go 里怎么落地采集？性能、权限、稳定性怎么权衡？

**简洁答案**

分三层采，成本递增、价值也递增：

1. **sysfs 层**（最便宜）：读 `/sys/dev/block/<maj:min>/dm/{name,uuid,holders,slaves}` + `/proc/mounts`，纯字符串解析，无特权也能读大部分；
2. **dm 表层**：`dmsetup table`（或直接 DM ioctl），拿到段的语义和参数；
3. **头部层**：读块设备头部（LUKS2 前 4096 字节、verity 超级块 512 字节），需要相应权限。

**关键知识点**

- **不要全盘 hash**。头部读取是固定长度的小读，代价可控；一旦扩展成"校验整棵哈希树"，成本是 O(整盘)，在生产环境不可能常态化。
- **权限与降级**：Agent 常以 root 运行，但容器/K8s 场景下可能只有部分设备的访问权。要做"能力探测 + 覆盖缺口上报"，让"没采到"和"采到了没异常"在数据上可区分——否则排障时会得出"没告警=没问题"的错误结论。
- **设备号漂移与 udev 竞态**：`/dev/sdaX` 的顺序会变，`/dev/mapper/<name>` 也会在设备重建期间短暂消失。所有读取都要处理"路径不存在"这个常态，不能 panic；sysfs 枚举和 dm 表读取之间也可能出现"设备已被删"的窗口。
- **性能策略**：缓存上次的指纹，只在 `uuid`/`seqid`/挂载关系变化时重读头部；把重读放到周期任务而不是每次事件都做。

**Go 落地思路**

用"快照 + 增量"两段式：

- 快照：定期枚举 sysfs + 解析 `/proc/mounts`，构建 dm 设备图；
- 增量：收到 DM uevent 或文件事件时，用快照里的 `DM_SEQNUM` 和挂载关系做归因。

下面这段是 dm 栈采集与挂载关联的实现（`dmstack.go`，节选）：

```go
// ReadDMSysfs 枚举 sysfs 中所有 device-mapper 设备。
func ReadDMSysfs(root string) ([]DMDevice, error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败: %w", root, err)
	}
	var devices []DMDevice
	for _, entry := range entries {
		dmDir := filepath.Join(root, entry.Name(), "dm")
		if fi, err := os.Stat(dmDir); err != nil || !fi.IsDir() {
			continue
		}
		dev := DMDevice{Dev: entry.Name()}
		dev.Name = readSysfsField(filepath.Join(dmDir, "name"))
		dev.UUID = readSysfsField(filepath.Join(dmDir, "uuid"))
		dev.Holders = readSysfsList(filepath.Join(dmDir, "holders"))
		dev.Slaves = readSysfsList(filepath.Join(dmDir, "slaves"))
		devices = append(devices, dev)
	}
	sort.Slice(devices, func(i, j int) bool { return devices[i].Dev < devices[j].Dev })
	return devices, nil
}

// Mount 是 /proc/mounts 中的一条挂载记录。
type Mount struct {
	Source  string
	Target  string
	FSType  string
	Options string
}
```

以及表解析与 verity 判定（`dmtable.go`）：

```go
package dmsec

import (
	"fmt"
	"strconv"
	"strings"
)

// DMSegment 是 device-mapper 表中的一个段。
type DMSegment struct {
	Start  uint64
	Length uint64
	Target string
	Params []string
}

// ParseDMTable 解析 `dmsetup table` 的输出，每行形如
// "0 2097152 crypt aes-xts-plain64 <key> 0 8:1 4096"。
func ParseDMTable(out string) ([]DMSegment, error) {
	var segs []DMSegment
	for i, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			return nil, fmt.Errorf("dmsetup table: 第 %d 行字段不足: %q", i+1, line)
		}
		start, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("dmsetup table: 第 %d 行起始扇区非法: %q", i+1, fields[0])
		}
		length, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("dmsetup table: 第 %d 行扇区数非法: %q", i+1, fields[1])
		}
		segs = append(segs, DMSegment{
			Start:  start,
			Length: length,
			Target: fields[2],
			Params: fields[3:],
		})
	}
	return segs, nil
}

// VerityParams 是 verity target 的参数，顺序与内核 dm-verity 解析顺序一致。
type VerityParams struct {
	Version        uint64
	DataDev        string
	HashDev        string
	DataBlockSize  uint64
	HashBlockSize  uint64
	DataBlocks     uint64
	HashStartBlock uint64
	Algorithm      string
	RootHash       string
	Salt           string
}

// ParseVerityParams 解析 verity target 的 10 个位置参数。
func ParseVerityParams(params []string) (VerityParams, error) {
	if len(params) != 10 {
		return VerityParams{}, fmt.Errorf("verity: 参数个数应为 10，实际 %d", len(params))
	}
	nums := make([]uint64, 7)
	for i, idx := range []int{0, 3, 4, 5, 6} {
		v, err := strconv.ParseUint(params[idx], 10, 64)
		if err != nil {
			return VerityParams{}, fmt.Errorf("verity: 第 %d 个参数 %q 不是整数", idx+1, params[idx])
		}
		nums[i] = v
	}
	return VerityParams{
		Version:        nums[0],
		DataDev:        params[1],
		HashDev:        params[2],
		DataBlockSize:  nums[1],
		HashBlockSize:  nums[2],
		DataBlocks:     nums[3],
		HashStartBlock: nums[4],
		Algorithm:      params[7],
		RootHash:       params[8],
		Salt:           params[9],
	}, nil
}

// Risk 是一条检测结论。
type Risk struct {
	Level  string
	Code   string
	Detail string
}

// AssessVerity 依据 verity 表项与期望的根哈希给出检测结论。
func AssessVerity(segs []DMSegment, expectedRootHash string, devices map[string]DMDevice) []Risk {
	var risks []Risk
	for _, seg := range segs {
		if seg.Target != "verity" {
			continue
		}
		params, err := ParseVerityParams(seg.Params)
		if err != nil {
			risks = append(risks, Risk{Level: "medium", Code: "verity_params_unparsable", Detail: err.Error()})
			continue
		}
		if params.DataDev == params.HashDev {
			// 内核允许数据与哈希同设备，但要求哈希区落在 verity 设备之外；
			// 重叠意味着篡改数据的同时就能改哈希树，校验形同虚设。
			hashOffset := params.HashStartBlock * params.HashBlockSize
			dataLen := params.DataBlocks * params.DataBlockSize
			if hashOffset < dataLen {
				risks = append(risks, Risk{
					Level:  "high",
					Code:   "verity_hash_overlaps_data",
					Detail: fmt.Sprintf("哈希区起点 %d 落在数据区内（数据长度 %d），数据与哈希可被同时篡改", hashOffset, dataLen),
				})
			} else {
				risks = append(risks, Risk{
					Level:  "medium",
					Code:   "verity_hash_on_same_device",
					Detail: fmt.Sprintf("数据与哈希同在 %s，离线攻击者可同时改写两侧", params.DataDev),
				})
			}
		}
		switch {
		case expectedRootHash == "":
			risks = append(risks, Risk{
				Level:  "medium",
				Code:   "verity_root_hash_unpinned",
				Detail: "未提供可信的期望根哈希，无法判断根哈希是否被替换",
			})
		case !strings.EqualFold(params.RootHash, expectedRootHash):
			risks = append(risks, Risk{
				Level:  "high",
				Code:   "verity_root_hash_mismatch",
				Detail: fmt.Sprintf("根哈希与期望不一致，期望 %s 实际 %s", expectedRootHash, params.RootHash),
			})
		}
		if dev, ok := devices[params.DataDev]; ok && dev.UUID == "" {
			risks = append(risks, Risk{
				Level:  "low",
				Code:   "verity_device_without_uuid",
				Detail: fmt.Sprintf("数据设备 %s 的 dm uuid 为空，无法与资产台账对齐", params.DataDev),
			})
		}
	}
	return risks
}
```

用例（`dmtable_test.go`）：

```go
package dmsec

import (
	"strings"
	"testing"
)

const sampleTable = `0 2097152 crypt aes-xts-plain64 0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000 0 8:3 4096
0 2097152 verity 1 8:1 8:2 4096 4096 1024 1 sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 5fb0b1a3d0a2e4d9f9c8b7a6d5e4f3a2
`

func TestParseDMTable(t *testing.T) {
	segs, err := ParseDMTable(sampleTable)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if len(segs) != 2 {
		t.Fatalf("段数量不对: %d", len(segs))
	}
	if segs[0].Target != "crypt" || segs[0].Length != 2097152 {
		t.Fatalf("第一段不对: %+v", segs[0])
	}
	params, err := ParseVerityParams(segs[1].Params)
	if err != nil {
		t.Fatalf("verity 参数解析失败: %v", err)
	}
	if params.Version != 1 || params.DataDev != "8:1" || params.HashDev != "8:2" {
		t.Fatalf("verity 设备参数不对: %+v", params)
	}
	if params.DataBlockSize != 4096 || params.HashBlockSize != 4096 || params.DataBlocks != 1024 {
		t.Fatalf("verity 块参数不对: %+v", params)
	}
	if params.HashStartBlock != 1 || params.Algorithm != "sha256" {
		t.Fatalf("verity 树参数不对: %+v", params)
	}
	if !strings.HasPrefix(params.RootHash, "9f86d081") {
		t.Fatalf("根哈希不对: %q", params.RootHash)
	}
}

func TestParseDMTableRejects(t *testing.T) {
	if _, err := ParseDMTable("0 abc linear /dev/sda1\n"); err == nil {
		t.Fatal("非法扇区数应当报错")
	}
	if _, err := ParseDMTable("0 100\n"); err == nil {
		t.Fatal("字段不足应当报错")
	}
	if _, err := ParseVerityParams([]string{"1", "8:1"}); err == nil {
		t.Fatal("verity 参数个数不对应当报错")
	}
	if _, err := ParseVerityParams([]string{"1", "8:1", "8:2", "x", "4096", "1024", "1", "sha256", "aa", "bb"}); err == nil {
		t.Fatal("verity 非数字参数应当报错")
	}
}

func TestAssessVerity(t *testing.T) {
	segs, err := ParseDMTable(sampleTable)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	devices := map[string]DMDevice{"8:1": {Dev: "8:1", Name: "vdata", UUID: "CRYPT-LUKS2-xxx"}}

	risks := AssessVerity(segs, "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", devices)
	for _, r := range risks {
		if r.Code == "verity_root_hash_mismatch" {
			t.Fatal("相同根哈希不应报不一致")
		}
	}

	risks = AssessVerity(segs, "0000", devices)
	found := false
	for _, r := range risks {
		if r.Code == "verity_root_hash_mismatch" && r.Level == "high" {
			found = true
		}
	}
	if !found {
		t.Fatalf("根哈希不一致应当报 high: %+v", risks)
	}

	// 哈希区起点落在数据区内：数据与哈希可被同时篡改。
	overlap := []DMSegment{{
		Start: 0, Length: 100, Target: "verity",
		Params: []string{"1", "8:1", "8:1", "4096", "4096", "1024", "1", "sha256", "aa", "bb"},
	}}
	risks = AssessVerity(overlap, "", devices)
	foundOverlap, foundUnpinned := false, false
	for _, r := range risks {
		if r.Code == "verity_hash_overlaps_data" && r.Level == "high" {
			foundOverlap = true
		}
		if r.Code == "verity_root_hash_unpinned" {
			foundUnpinned = true
		}
	}
	if !foundOverlap || !foundUnpinned {
		t.Fatalf("哈希区重叠与未锚定结论缺失: %+v", risks)
	}

	// 哈希区在数据区之后：仍属同一物理设备，离线攻击者可同时改写两侧。
	sameDev := []DMSegment{{
		Start: 0, Length: 100, Target: "verity",
		Params: []string{"1", "8:1", "8:1", "4096", "4096", "1024", "2048", "sha256", "aa", "bb"},
	}}
	risks = AssessVerity(sameDev, "", devices)
	foundSame := false
	for _, r := range risks {
		if r.Code == "verity_hash_on_same_device" && r.Level == "medium" {
			foundSame = true
		}
	}
	if !foundSame {
		t.Fatalf("同设备哈希结论缺失: %+v", risks)
	}
}
```

### 10. 误报怎么治理？客户现场排障怎么走？

**简洁答案**

这一层的绝大多数结论都是"**配置漂移**"而不是"攻击行为"，误报来源集中在**基线管理**和**语义混淆**上。

**关键知识点**

高频误报来源：

- **云镜像批量装机**：同一个模板刷出来的机器，UUID、根哈希、KDF 参数完全一致。不能拿"全局唯一"当安全属性。
- **头部被合法重写**：cryptsetup 升级、`luksConvert`、header repair、passphrase 变更，都会让 `seqid` 变化。
- **dm 栈层数多**：LVM thin + snapshot + verity 叠在一起时，"同设备"这类判定必须按层算，不能拍脑袋。
- **容器叠加**：K8s 节点上 overlayfs 常常就落在 dm 设备之上，路径归因要按层展开（可参考 OverlayFS 那篇）。

治理手段：

- 基线以"**单台机器**"为单位挂在资产台账上，不做跨机器唯一性判断；
- **分级**：配置漂移默认是巡检级（low/medium），只有和进程/文件事件关联起来才升级为告警；
- **可解释**：每条结论都要能展示"和上次相比变了什么"，让客服和客户自己就能判断是不是运维。

现场排障清单：

| 现象 | 排查方向 |
| --- | --- |
| 开机报 `device-mapper: table: no such device` | `/etc/crypttab` 的 UUID 与实际设备对不上；`dmsetup ls` 为空 |
| 开机报 cryptsetup 找不到设备 | initramfs 里没带 dm-crypt 模块或 `/etc/crypttab` 没被收进去 |
| 系统起来但挂载是空目录 | dm 映射建了但没挂上，检查 `/proc/mounts` 里挂载点来源 |
| IO 明显变慢 | verity 校验开销 + 缓存策略，确认是否开了 `check_at_most_once` |
| 加密盘"自己变了" | 先比对 LUKS2 `seqid` 与基线，再比对 verity 根哈希，最后看 initramfs |

**Go 落地思路**

给每台主机留一条"**加密层指纹历史**"（时间、指纹、变更项、变更来源是否已确认运维），排障时直接拉历史比对；同时把"未锚定根哈希"这类结论写成**可解释的文案**（"该设备配置了 dm-verity，但根哈希未与可信锚绑定，具备 root 权限的攻击者可重算哈希树并替换根哈希"），而不是一个没有上下文的告警码。

## 学习要点与知识点

术语速查：

| 术语 | 一句话 |
| --- | --- |
| device-mapper / dm | 内核块设备虚拟化层，用"表"描述映射 |
| `dmsetup table` | 打印映射表，段格式 `<起始扇区> <长度> <target> <参数>` |
| dm-crypt | 内核加密 target，参数含 cipher、key、iv_offset、设备、偏移 |
| LUKS2 | 磁盘上的加密卷元数据格式，4096 字节二进制区 + JSON 区，大端序 |
| keyslot / token / segment / digest | LUKS2 JSON 的四类对象：口令槽位、外部密钥引用、数据段、激活摘要 |
| dm-verity | 只读完整性 target，参数含数据设备、哈希设备、块大小、根哈希、salt |
| 根哈希（root hash） | 哈希树根的摘要，是整条完整性链的信任锚 |
| 哈希树 | 叶子是数据块哈希、逐层向上聚合的 Merkle 式结构 |
| `DM_UEVENT` | device-mapper 的 uevent，带 `DM_TARGET`/`DM_ACTION`/`DM_SEQNUM`/`DM_PATH` |
| `/sys/dev/block/<maj:min>/dm/` | dm 设备的 name/uuid/holders/slaves |

采集面清单：

| 采集对象 | 路径/命令 | 需要的权限 | 频率 |
| --- | --- | --- | --- |
| dm 设备拓扑 | `/sys/dev/block/*/dm/{name,uuid,holders,slaves}` | 只读 | 周期 + 事件 |
| 挂载关系 | `/proc/mounts` | 只读 | 周期 |
| dm 表参数 | `dmsetup table`（禁用 `--showkeys`） | root | 周期 + 事件 |
| LUKS2 头部 | 块设备前 4096 字节 | 块设备读权限 | 指纹变化时 |
| verity 超级块 | 哈希设备前 512 字节 | 块设备读权限 | 指纹变化时 |

检测项清单（对应第 8 题）：

- 根哈希与可信锚不一致（high）
- 哈希区与数据区重叠（high）
- LUKS2 `seqid` 回退（high）
- 出现基线外的 keyslot / token / digest 绑定（medium）
- KDF 参数低于基线（medium）
- verity 设备被重建 / 底层分区被直挂（medium）
- 加密映射存在但无挂载点（low）
- 根哈希未锚定（medium，属于配置结论而非事件）

## 小练习 / 复盘题

1. 写一个只解析 `magic`/`version`/`seqid`/`uuid` 的最小 `ParseLUKS2`，并补齐三个用例：正常头部、magic 不匹配、数据被截断。
2. LUKS2 头部用大端序、dm-verity 超级块用小端序——查一下这两个选择各自的来源（提示：一个有明确的跨平台历史包袱，一个是沿用 Chromium OS 的既有布局），并在文档里写清"读之前必须确认字节序"。
3. 实现一个"超级块 vs dm 表参数"的一致性校验函数，至少覆盖 5 种不一致情形（算法名、块大小、数据块数、salt、根哈希）。
4. 用内核 `verity.rst` 里的官方示例表参数作为测试用例，验证你的表解析器能正确切出 10 个位置参数。
5. 设计一个"加密卷指纹"结构体，明确哪些字段进长期存储、哪些只做内存缓存——考虑 `seqid`、`salt`、`keyslot` 的合法变化频率。
6. 用 `DM_SEQNUM` 设计一个增量采集流程，处理"dm 设备被创建后又在采集前被删除"的竞态。
7. 给"根哈希未锚定"写一条告警文案，说明为什么它的等级应该是 medium 而不是 high，以及它不应该和"根哈希被篡改"共用一个告警码。
8. 客户说"我们上了 dm-verity，为什么还是被改了"——写一份 6 条以内的诊断清单，覆盖引导链、initramfs、dm 表参数、超级块、LUKS2 头部五个层面。

## 参考资料

- Linux kernel `Documentation/admin-guide/device-mapper/verity.rst`（v6.12）：dm-verity 表参数、哈希树、on-disk 格式说明
- Linux kernel `drivers/md/dm-verity-target.c`（v6.12）：verity target 参数解析与校验模式
- Linux kernel `drivers/md/dm-uevent.c`（v6.12）：`DM_TARGET`/`DM_ACTION`/`DM_SEQNUM`/`DM_PATH` uevent 变量
- Linux kernel `Documentation/admin-guide/device-mapper/dm-crypt.rst`（v6.12）：crypt target 参数与 keyring 密钥引用
- cryptsetup `lib/luks2/luks2.h`、`lib/luks2/luks2_disk_metadata.c`：LUKS2 磁盘头部布局、二级头与 JSON 区
- cryptsetup `lib/verity/verity.c`、`lib/verity/verity.h`：verity 超级块布局、哈希树偏移计算
- man pages：`dmsetup(8)`、`cryptsetup(8)`、`crypttab(5)`
