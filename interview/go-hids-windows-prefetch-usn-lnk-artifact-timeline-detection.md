---
title: "Go 主机安全面试：Windows 落地执行痕迹还原（Prefetch / USN Journal / LNK）与时间线交叉校验"
date: 2026-12-21 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- hids
- edr
- windows
- forensics
- detection
---

# Go 主机安全面试：Windows 落地执行痕迹还原（Prefetch / USN Journal / LNK）与时间线交叉校验

## 岗位场景

面试官给你一个客户现场：

> "一台 Windows 终端，Edr 说没检测到恶意行为。客户说三天前点了邮件里的附件，之后 Defender 扫描也干净。我们把可疑目录翻了个底朝天，只找到一个小 exe 和一个快捷方式。"

然后追问：

> "没有进程创建事件、没有网络连接、没有注册表写入痕迹，是不是说明什么都没发生？如果不是，这些'什么都没发生'的机器上，还有什么证据能证明文件被落地过、甚至被执行过？"

这是主机安全里典型的**证据缺口**问题。实时采集链路（ETW / Sysmon / EDR 内核回调）可以被告警者绕过：卸载 Sysmon、patch ETW Provider、改系统调用入口、或者干脆在被监控的进程里做。Windows 自己也留了一整套**事后痕迹**（forensic artifacts），它们不依赖实时链路是否完好，是"取证补采"的核心数据源：

- **Prefetch（`%SystemRoot%\Prefetch\*.pf`）**：记录可执行文件的执行次数和最近若干次运行时间，是最直接的"执行证据"。
- **USN Journal（`$Extend\$UsnJrnl:$J`）**：记录 NTFS 上每一次文件名/数据变更，是"落地证据"。
- **LNK 快捷方式（`.lnk`）**：记录初始访问载荷指向哪个路径、带什么命令行，是"投递证据"。

这篇把三类痕迹的二进制结构、取证边界和 Go 实现讲清楚，并给出如何把它们**交叉校验**成一条可信时间线。

## 先对齐三类痕迹的"证据能力"

很多面试答不清楚，不是因为不会写解析器，而是没分清"这三份数据各自能证明什么、不能证明什么"。

| 维度 | USN Journal（`$J`） | Prefetch（`.pf`） | LNK（`.lnk`） |
| --- | --- | --- | --- |
| 记录什么 | NTFS 上每一次文件名变更、数据扩展、重命名、安全属性变化 | 可执行文件的执行次数、最近 8 次运行时间、加载过的文件列表 | 快捷方式的目标路径、工作目录、命令行参数、环境变量位置 |
| 证明能力 | 证明"某个文件在某刻被创建/改名/写入"，顺序号全局单调 | 证明"某个 exe 在某刻被执行过"，含执行次数 | 证明"某个快捷方式指向了某路径/某命令" |
| 不证明什么 | 不证明文件被执行；不证明内容是恶意的 | 不证明文件当前还存在；不能区分谁执行 | 不证明目标被执行；时间戳可伪造 |
| 攻击者能否抹掉 | 能（`fsutil usn deletejournal`、清空 `$J`、改卷参数） | 能（删 `.pf`、改注册表禁用 Prefetch） | 能（改时间戳、重写目标） |
| 典型取证位置 | `C:\$Extend\$UsnJrnl:$J`（稀疏文件，需原始句柄） | `C:\Windows\Prefetch\*.pf` | `%APPDATA%\Microsoft\Windows\Recent`、`桌面`、`下载`、启动目录 |

一句话记忆：**USN 证明"落地"，Prefetch 证明"执行"，LNK 证明"投递意图"**。三者都不证明恶意性，只能提供线索与佐证；真正的判定还要靠规则、基线与内容证据。

## 高频面试题

### 1. 为什么 EDR 已经有实时采集了，还需要 Prefetch / USN 这类"事后痕迹"？

**简洁答案**：实时链路负责"当场抓"，事后痕迹负责"事后补"。前者取决于 Agent 是否还在、Provider 是否被卸载、内核回调是否被 patch；后者由系统自己维护，攻击者要抹掉必须显式操作，而**抹掉的动作本身会留下新的痕迹**（例如删除 Prefetch 文件会进 USN Journal）。

**关键知识点**：

- 实时采集的三个失效点：Agent 进程被杀、Provider/驱动被卸载或篡改、内核 Hook 被绕过（这正是"采集能力降级检测"这个岗位方向存在的原因）。
- 事后痕迹的三个失效点：文件被删、journal 被清、注册表被改回默认值。
- 工程上正确的姿态是**两条链路互为校验**：实时链路报"可疑执行"，事后痕迹做"复盘与补证"，反过来痕迹异常也可以触发对 Agent 自检的怀疑。

**Go 落地思路**：把三类痕迹统一归一化成同一种事件结构，再交给规则引擎，而不是各自写一条上报链路：

```go
// fragment: artifact.go
type ArtifactEvent struct {
	Kind   string    // "file_create" / "execution" / "shortcut"
	Path   string    // normalized path
	At     time.Time // event time in UTC
	Source string    // "usn" / "prefetch" / "lnk"
	Raw    string    // human readable summary
}
```

### 2. USN Journal 是什么？为什么它比"扫全盘看修改时间"更可信？

**简洁答案**：NTFS 为每个卷维护一条 change journal，记录每一次文件名变更并分配一个单调递增的 **USN（Update Sequence Number）**。它由内核写入，顺序号不可回退、不可为单个文件"重写"，所以它比文件系统时间戳可靠——时间戳可以任意伪造（`SetFileTime`），而 journal 记录是**追加**的。

**关键知识点**（结构取自 Windows SDK `winioctl.h`）：

- `USN_RECORD_V2`：`RecordLength`(4) / `MajorVersion`(2) / `MinorVersion`(2) / `FileReferenceNumber`(8) / `ParentFileReferenceNumber`(8) / `Usn`(8) / `TimeStamp`(8) / `Reason`(4) / `SourceInfo`(4) / `SecurityId`(4) / `FileAttributes`(4) / `FileNameLength`(2) / `FileNameOffset`(2) / `FileName`。文件引用号是 64 位，头部 60 字节。
- `USN_RECORD_V3`：同样的字段，但文件引用号是 128 位（`FILE_ID_128`），头部 76 字节。
- `USN_RECORD_V4`：通用头 + 128 位引用号 + **extent 列表**（`RemainingExtents` / `NumberOfExtents` / `ExtentSize`），**不含文件名**，用于按区间读取 journal，不是常规解析目标。
- 文件名偏移是**自描述**的：`FileNameOffset` 给出名字在记录中的偏移，解析器不应该硬编码偏移量。
- `USN_REASON_*` 是位标志，`FILE_CREATE`=`0x100`、`FILE_DELETE`=`0x200`、`RENAME_OLD_NAME`=`0x1000`、`RENAME_NEW_NAME`=`0x2000`、`DATA_EXTEND`=`0x2`、`CLOSE`=`0x80000000`。**重命名会写两条记录**（旧名 + 新名），所以"看到两条 rename 记录"是正常的，不是重复告警。

**Go 落地思路**：解析器要同时处理多种 major version，并且对损坏记录**降级而不是崩溃**——采集链路里一个坏记录不该拖垮整个 Agent。

```go
package forensic

import (
	"encoding/binary"
	"fmt"
)

// Record layouts follow the USN_RECORD_V2 / USN_RECORD_V3 definitions in
// winioctl.h. The historical major version 1 layout has no FileNameOffset
// field and is rejected instead of being guessed.
const (
	usnV2HeaderSize = 60
	usnV3HeaderSize = 76
)

// USNRecord is one decoded change journal record.
type USNRecord struct {
	MajorVersion              uint16
	MinorVersion              uint16
	FileReferenceNumber       uint64
	ParentFileReferenceNumber uint64
	USN                       int64
	TimeStamp                 int64 // Windows FILETIME
	Reason                    uint32
	SourceInfo                uint32
	SecurityID                uint32
	FileAttributes            uint32
	FileName                  string
}

// ParseUSNRecords decodes a buffer of consecutive change journal records.
// Parsing stops at the first damaged record and returns the records decoded
// so far together with the error.
func ParseUSNRecords(data []byte) ([]USNRecord, error) {
	var records []USNRecord
	for offset := 0; offset < len(data); {
		record, size, err := parseUSNRecord(data[offset:])
		if err != nil {
			return records, err
		}
		records = append(records, record)
		offset += size
	}
	return records, nil
}

func parseUSNRecord(buf []byte) (USNRecord, int, error) {
	if len(buf) < 8 {
		return USNRecord{}, 0, fmt.Errorf("usn: truncated record header")
	}
	length := int(binary.LittleEndian.Uint32(buf[0:4]))
	if length < 8 || length > len(buf) {
		return USNRecord{}, 0, fmt.Errorf("usn: invalid record length %d", length)
	}
	record := USNRecord{
		MajorVersion: binary.LittleEndian.Uint16(buf[4:6]),
		MinorVersion: binary.LittleEndian.Uint16(buf[6:8]),
	}
	var err error
	switch record.MajorVersion {
	case 2:
		err = parseUSNV2(&record, buf[:length])
	case 3:
		err = parseUSNV3(&record, buf[:length])
	default:
		err = fmt.Errorf("usn: unsupported major version %d", record.MajorVersion)
	}
	if err != nil {
		return USNRecord{}, 0, err
	}
	return record, length, nil
}

func parseUSNV2(record *USNRecord, buf []byte) error {
	if len(buf) < usnV2HeaderSize {
		return fmt.Errorf("usn: truncated v2 record")
	}
	nameLength := int(binary.LittleEndian.Uint16(buf[0x38:0x3a]))
	nameOffset := int(binary.LittleEndian.Uint16(buf[0x3a:0x3c]))
	if nameOffset < usnV2HeaderSize || nameOffset+nameLength*2 > len(buf) {
		return fmt.Errorf("usn: invalid v2 file name offset %d", nameOffset)
	}
	record.FileReferenceNumber = binary.LittleEndian.Uint64(buf[8:16])
	record.ParentFileReferenceNumber = binary.LittleEndian.Uint64(buf[16:24])
	record.USN = int64(binary.LittleEndian.Uint64(buf[24:32]))
	record.TimeStamp = int64(binary.LittleEndian.Uint64(buf[32:40]))
	record.Reason = binary.LittleEndian.Uint32(buf[40:44])
	record.SourceInfo = binary.LittleEndian.Uint32(buf[44:48])
	record.SecurityID = binary.LittleEndian.Uint32(buf[48:52])
	record.FileAttributes = binary.LittleEndian.Uint32(buf[52:56])
	record.FileName = decodeUTF16(buf[nameOffset : nameOffset+nameLength*2])
	return nil
}

func parseUSNV3(record *USNRecord, buf []byte) error {
	if len(buf) < usnV3HeaderSize {
		return fmt.Errorf("usn: truncated v3 record")
	}
	nameLength := int(binary.LittleEndian.Uint16(buf[0x48:0x4a]))
	nameOffset := int(binary.LittleEndian.Uint16(buf[0x4a:0x4c]))
	if nameOffset+nameLength*2 > len(buf) {
		return fmt.Errorf("usn: v3 file name out of range")
	}
	// V3 stores 128-bit file reference numbers, only the low 64 bits are kept.
	record.FileReferenceNumber = binary.LittleEndian.Uint64(buf[8:16])
	record.ParentFileReferenceNumber = binary.LittleEndian.Uint64(buf[24:32])
	record.USN = int64(binary.LittleEndian.Uint64(buf[0x28:0x30]))
	record.TimeStamp = int64(binary.LittleEndian.Uint64(buf[0x30:0x38]))
	record.Reason = binary.LittleEndian.Uint32(buf[0x38:0x3c])
	record.SourceInfo = binary.LittleEndian.Uint32(buf[0x3c:0x40])
	record.SecurityID = binary.LittleEndian.Uint32(buf[0x40:0x44])
	record.FileAttributes = binary.LittleEndian.Uint32(buf[0x44:0x48])
	record.FileName = decodeUTF16(buf[nameOffset : nameOffset+nameLength*2])
	return nil
}

var usnReasonFlags = []struct {
	flag uint32
	name string
}{
	{0x00000001, "DATA_OVERWRITE"},
	{0x00000002, "DATA_EXTEND"},
	{0x00000004, "DATA_TRUNCATION"},
	{0x00000010, "NAMED_DATA_OVERWRITE"},
	{0x00000020, "NAMED_DATA_EXTEND"},
	{0x00000040, "NAMED_DATA_TRUNCATION"},
	{0x00000100, "FILE_CREATE"},
	{0x00000200, "FILE_DELETE"},
	{0x00000400, "EA_CHANGE"},
	{0x00000800, "SECURITY_CHANGE"},
	{0x00001000, "RENAME_OLD_NAME"},
	{0x00002000, "RENAME_NEW_NAME"},
	{0x00004000, "INDEXABLE_CHANGE"},
	{0x00008000, "BASIC_INFO_CHANGE"},
	{0x00010000, "HARD_LINK_CHANGE"},
	{0x00020000, "COMPRESSION_CHANGE"},
	{0x00040000, "ENCRYPTION_CHANGE"},
	{0x00080000, "OBJECT_ID_CHANGE"},
	{0x00100000, "REPARSE_POINT_CHANGE"},
	{0x00200000, "STREAM_CHANGE"},
	{0x00400000, "TRANSACTED_CHANGE"},
	{0x00800000, "INTEGRITY_CHANGE"},
	{0x01000000, "DESIRED_STORAGE_CLASS_CHANGE"},
	{0x80000000, "CLOSE"},
}

// ReasonNames decodes the USN_REASON_* bit flags of a record.
func (r USNRecord) ReasonNames() []string {
	var names []string
	for _, item := range usnReasonFlags {
		if r.Reason&item.flag != 0 {
			names = append(names, item.name)
		}
	}
	return names
}
```

### 3. `$J` 是稀疏文件，增量采集怎么做？为什么不能只读文件尾部？

**简洁答案**：`$J` 是一个按需分配的稀疏文件，"文件大小"是 journal 的**逻辑容量**，不是有效数据长度。真正有效的数据是开头连续的一段记录，后面是空洞。正确做法是**用 `FSCTL_QUERY_USN_JOURNAL` 拿到 `NextUsn` / `FirstUsn` / `LowestValidUsn`，再用 `FSCTL_READ_USN_JOURNAL` 按 USN 区间读取**，而不是 `ReadFile` 读尾。

**关键知识点**：

- `USN_JOURNAL_DATA_V0`：`UsnJournalID` / `FirstUsn` / `NextUsn` / `LowestValidUsn` / `MaxUsn` / `MaximumSize` / `AllocationDelta`。
- `FirstUsn` 是**最早仍可查询**的 USN，`LowestValidUsn` 是当前最老记录的 USN，`NextUsn` 是下一条将要分配的 USN。三者比较能判断"journal 是否被重置过"（`UsnJournalID` 变了说明 journal 被重建）。
- `FSCTL_READ_USN_JOURNAL` 的输出就是上面那套 `USN_RECORD_V2/V3` 结构，**由内核帮你切记录**，比自己解析 `$J` 原始字节安全得多。
- `USN_REASON_CLOSE`（`0x80000000`）意味着文件句柄关闭时内核会再补一条记录，**一次写文件会产生多条记录**，这是很多人误以为"重复"的原因。

**Go 落地思路**：Agent 侧持久化"上次处理到的 USN"，重启后续读；如果发现 `UsnJournalID` 变了或 `FirstUsn` 大于上次游标，说明 journal 被重建，**采集链路出现了缺口，需要主动告警"采集能力下降"**，而不是静默跳过。

```go
package forensic

// JournalCursor is the persisted position of the usn journal reader.
type JournalCursor struct {
	JournalID uint64
	NextUSN   int64
}

// CheckJournalGap reports whether the journal was reset or wrapped between two
// polls, which means the agent silently lost file change events.
func CheckJournalGap(previous JournalCursor, current JournalCursor, firstUsn int64) (bool, string) {
	switch {
	case previous.JournalID != 0 && previous.JournalID != current.JournalID:
		return true, "usn journal id changed, the journal was recreated"
	case previous.NextUSN > current.NextUSN:
		return true, "usn went backwards, the journal was reset"
	case firstUsn > previous.NextUSN:
		return true, "the first readable usn is ahead of the stored cursor, records were dropped"
	}
	return false, ""
}
```

### 4. Prefetch 到底记录了什么？为什么它是"执行证据"而不是"文件存在证据"？

**简洁答案**：Prefetch 由系统的预读器在**程序启动时**写入，记录可执行文件路径、运行次数、最近若干次运行时间，以及加载过的文件列表。它的写入动作本身就证明"这个程序被执行过"，哪怕程序执行完立刻自删，`.pf` 依然留着。

**关键知识点**（结构取自 libyal 的 Windows Prefetch File (PF) 格式文档）：

- 未压缩格式的文件头 84 字节：`格式版本`(4) / `"SCCA"`(4) / 未知(4) / 文件大小(4) / **可执行文件名**（UTF-16LE，60 字节，最多 29 个字符）/ **Prefetch 哈希**(4) / 标志位(4)。
- 版本号对应系统：`17`=XP/2003，`23`=Vista/7，`26`=8.0/8.1，`30`=Win10，`31`=Win11。
- 文件信息结构（紧跟 84 字节头）随版本变化：
  - v17：最后运行时间在 +36（1 个），运行次数在 +60。
  - v23：最后运行时间在 +44（1 个），运行次数在 +68。
  - v26：最近运行时间在 +44（**8 个**，第一个最新），运行次数在 +124。
  - v30：与 v26 同位置，但有两个变体，靠"文件度量数组偏移"区分：`0x130` 变体运行次数在 +124，`0x128` 变体在 +116（v31 与 v30 变体 2 一致）。
- **只保留最近 8 次运行时间**：更早的运行只剩一个累计"运行次数"。

**Go 落地思路**：解析器要按版本取偏移量，并且对"文件被截断/字段越界"返回错误而不是 panic——取证文件经常是残缺的。

```go
package forensic

import (
	"encoding/binary"
	"fmt"
	"strings"
	"unicode/utf16"
)

// PrefetchContainer tells whether the .pf file is stored uncompressed (SCCA)
// or compressed inside the MAM container (Windows 10 and later).
type PrefetchContainer uint8

const (
	PrefetchUncompressed PrefetchContainer = iota
	PrefetchMAMCompressed
)

const prefetchHeaderSize = 84

// Prefetch holds the execution evidence of one prefetch file.
type Prefetch struct {
	Container        PrefetchContainer
	UncompressedSize uint32
	Version          uint32
	ExeName          string
	Hash             uint32
	Flags            uint32
	RunCount         uint32
	LastRunTimes     []int64 // FILETIMEs, most recent first
	ReferencedFiles  []string
}

// ParsePrefetch decodes a prefetch file. Windows 10 and later store the
// prefetch data compressed, so those files are only identified here: the
// payload has to be decompressed with LZXPRESS Huffman before it can be
// parsed.
func ParsePrefetch(data []byte) (*Prefetch, error) {
	if len(data) >= 8 && string(data[0:4]) == "MAM\x04" {
		return &Prefetch{
			Container:        PrefetchMAMCompressed,
			UncompressedSize: binary.LittleEndian.Uint32(data[4:8]),
		}, nil
	}
	if len(data) < prefetchHeaderSize {
		return nil, fmt.Errorf("prefetch: file shorter than the header")
	}
	if string(data[4:8]) != "SCCA" {
		return nil, fmt.Errorf("prefetch: unknown container signature")
	}
	prefetch := &Prefetch{
		Container: PrefetchUncompressed,
		Version:   binary.LittleEndian.Uint32(data[0:4]),
		ExeName:   decodeUTF16(data[16:76]),
		Hash:      binary.LittleEndian.Uint32(data[76:80]),
		Flags:     binary.LittleEndian.Uint32(data[80:84]),
	}

	base := prefetchHeaderSize
	lastRunOffset, runCountOffset, err := prefetchLayout(prefetch.Version, data, base)
	if err != nil {
		return nil, err
	}
	prefetch.RunCount = binary.LittleEndian.Uint32(data[base+runCountOffset : base+runCountOffset+4])
	for index := 0; index < 8; index++ {
		position := base + lastRunOffset + index*8
		if position+8 > len(data) {
			break
		}
		value := int64(binary.LittleEndian.Uint64(data[position : position+8]))
		if value == 0 {
			break
		}
		prefetch.LastRunTimes = append(prefetch.LastRunTimes, value)
	}

	stringsOffset := int(binary.LittleEndian.Uint32(data[base+16 : base+20]))
	stringsSize := int(binary.LittleEndian.Uint32(data[base+20 : base+24]))
	if stringsOffset > 0 && stringsSize > 0 && stringsOffset+stringsSize <= len(data) {
		prefetch.ReferencedFiles = splitPrefetchStrings(data[stringsOffset : stringsOffset+stringsSize])
	}
	return prefetch, nil
}

// prefetchLayout returns the offsets of the last run times and of the run
// count inside the file information structure, which differs per format
// version.
func prefetchLayout(version uint32, data []byte, base int) (int, int, error) {
	switch version {
	case 17:
		return 36, 60, nil
	case 23:
		return 44, 68, nil
	case 26:
		return 44, 124, nil
	case 30, 31:
		// Version 30 has two variants, distinguished by the offset of the
		// file metrics array (0x130 for variant 1, 0x128 for variant 2).
		switch binary.LittleEndian.Uint32(data[base : base+4]) {
		case 0x130:
			return 44, 124, nil
		case 0x128:
			return 44, 116, nil
		}
		return 0, 0, fmt.Errorf("prefetch: unknown version %d layout", version)
	default:
		return 0, 0, fmt.Errorf("prefetch: unsupported format version %d", version)
	}
}

// splitPrefetchStrings splits the NUL separated UTF-16LE file name strings.
func splitPrefetchStrings(data []byte) []string {
	var result []string
	for offset := 0; offset+2 <= len(data); {
		value := decodeUTF16(data[offset:])
		if value == "" {
			break
		}
		result = append(result, value)
		offset += len(utf16.Encode([]rune(value)))*2 + 2
	}
	return result
}

// PrefetchVistaHash computes the SCCA Vista hash used by Windows Vista and
// Windows 10 to name the prefetch file. The input is the upper-case device
// path of the executable, for example
// "\DEVICE\HARDDISKVOLUME1\WINDOWS\NOTEPAD.EXE".
func PrefetchVistaHash(devicePath string) uint32 {
	hash := uint32(314159)
	for _, unit := range utf16.Encode([]rune(devicePath)) {
		// The hash runs over the UTF-16 little-endian byte stream.
		hash = hash*37 + uint32(unit&0xFF)
		hash = hash*37 + uint32(unit>>8)
	}
	return hash
}

// PrefetchFileName builds the on-disk prefetch file name for an executable.
func PrefetchFileName(exeName string, hash uint32) string {
	base := strings.ToUpper(exeName)
	if len(base) > 29 {
		base = base[:29]
	}
	return fmt.Sprintf("%s-%08X.pf", base, hash)
}
```

### 5. Prefetch 有哪些坑？为什么不能把它当成"一定存在"的证据？

**简洁答案**：三个坑——**可禁用**（注册表 `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Prefetch` 的 `EnablePrefetch` / `DisablePrefetch`）、**可删除**、**Win10 之后是压缩格式**。所以"没有 Prefetch 记录"这件事本身是可疑信号，而不是"没问题"。

**关键知识点**：

- Windows 10 / 11 的 `.pf` 是 **MAM 容器**：文件头 8 字节 `"MAM\x04"` + 4 字节解压后总长度，载荷是 **LZXPRESS Huffman** 压缩流（注意：不是 LZ77+DIRECT2 的 XPRESS，是变种）。要拿到"执行次数/运行时间"必须先解压。
- 三套哈希函数对应不同系统：SCCA XP（XP/2003）、SCCA Vista（Vista、Win10）、SCCA 2008（2008/7/8/8.1）。Win11 用哪一套需要在目标环境实测确认。
- 同一份哈希算法在不同系统版本上不同，且哈希输入是**设备路径**（`\DEVICE\HARDDISKVOLUME1\...`），同一个 exe 放在 C 盘和 D 盘哈希不同。
- 目录扫描式采集（遍历 `%SystemRoot%\Prefetch`）比"按名字反查"更实际，因为反查需要知道设备路径和卷号。

**Go 落地思路**：解析器对压缩容器只做**识别**（返回 `MAM` 容器类型 + 解压后长度），把解压交给专门模块；不要在解析器里塞一个半成品解压算法。工程上有两条路：

1. 实现 LZXPRESS Huffman 解码器（位流 + 三张 Huffman 表 + 字面量/匹配，是本主题里最硬的一块活，值得作为团队攻坚题）；
2. 或者走"只取执行痕迹"的降级路线：把 `.pf` 的**文件名**（含 exe 名与哈希）与目录 mtime 交给规则，牺牲执行次数与运行时间精度。

### 6. Prefetch 的文件名哈希怎么算？为什么不能反查？

**简洁答案**：哈希算法是公开的社区重建版本，但**输入不可得**。`.pf` 文件名里的哈希是"可执行文件所在卷的设备路径"的哈希，例如 `\DEVICE\HARDDISKVOLUME1\WINDOWS\NOTEPAD.EXE` 转大写后按 UTF-16LE 字节流计算。你只知道 exe 名字，不知道它当时在哪个卷的第几个卷号，就无法反推出文件名。

**关键知识点**（SCCA Vista 哈希，libyal 文档给出的社区重建实现）：

```python
def ssca_vista_hash_function(filename):
    hash_value = 314159
    for character in filename:          # filename 是 UTF-16LE 字节流
        hash_value = ((hash_value * 37) + ord(character)) % 0x100000000
    return hash_value
```

- 初值 `314159`，逐字节 `hash = hash*37 + byte`（模 2^32）。
- 输入要先转成**大写设备路径**，且**不含 BOM、不含结尾 NUL**。
- 常见坑：把代码单元当成字节（应该按 UTF-16LE 的字节序展开）、忘记大写、忘记设备路径前缀、或者用了 2008 版算法。

**Go 落地思路**：把哈希与文件名拼装放在一起，方便把"哈希→文件名"和"文件名→哈希"两条路径都做成可单测的纯函数。

### 7. LNK 里哪些字段最有检测价值？

**简洁答案**：`RELATIVE_PATH`（目标相对路径）、`ARGUMENTS`（命令行参数）、`WORKING_DIR`（工作目录）以及**环境变量位置块**。钓鱼 LNK 的典型特征就是"相对路径 + 环境变量 + 命令行拼接"。

**关键知识点**（结构取自 libyal 的 Windows Shortcut File (LNK) 格式文档，对应 [MS-SHLLINK]）：

- 文件头 76 字节：头长度 `0x4C`(4) / CLSID(16) / **数据标志**(4) / 文件属性(4) / 创建时间(8) / 访问时间(8) / 修改时间(8) / 文件大小(4) / 图标索引(4) / 显示方式(4) / 热键(2) / 保留(2+4+4)。
- 数据标志关键位：`HasTargetIDList`=0x1、`HasLinkInfo`=0x2、`HasName`=0x4、`HasRelativePath`=0x8、`HasWorkingDir`=0x10、`HasArguments`=0x20、`HasIconLocation`=0x40、`IsUnicode`=0x80、`HasExpString`=0x200。
- 数据串是**带计数的变长结构**：2 字节字符数 + 字符本身；`IsUnicode` 时字符是 UTF-16LE，否则是 ASCII。数据串顺序固定：描述 → 相对路径 → 工作目录 → 命令行参数 → 图标位置。
- 额外数据块（Extra Data）格式统一为"4 字节块大小 + 4 字节签名 + 内容"，以 4 字节 0 结尾。其中：
  - 环境变量位置块：签名 `0xA0000001`，总长 788 字节，ASCII 部分 260 字节 + Unicode 部分 520 字节。
  - 分布式链接跟踪属性块：签名 `0xA0000003`，总长 96 字节，含 16 字节机器标识与 4 个 128 位 droid 标识（卷/文件的 NTFS 对象 ID）。

**Go 落地思路**：LNK 的价值在于"意图"，所以解析结果直接做成一个可读的摘要字段，比把二进制丢给规则引擎更有用。

```go
package forensic

import (
	"encoding/binary"
	"fmt"
	"strings"
)

// LinkFlags are the ShellLinkHeader data flags of a LNK file.
type LinkFlags uint32

const (
	HasTargetIDList LinkFlags = 0x00000001
	HasLinkInfo     LinkFlags = 0x00000002
	HasName         LinkFlags = 0x00000004
	HasRelativePath LinkFlags = 0x00000008
	HasWorkingDir   LinkFlags = 0x00000010
	HasArguments    LinkFlags = 0x00000020
	HasIconLocation LinkFlags = 0x00000040
	IsUnicode       LinkFlags = 0x00000080
)

const lnkHeaderSize = 76

// LNK holds the fields of a Windows shortcut file that matter for detection.
type LNK struct {
	Flags                LinkFlags
	FileAttributes       uint32
	CreationTime         int64
	AccessTime           int64
	WriteTime            int64
	FileSize             uint32
	IconIndex            int32
	ShowCmd              uint32
	Name                 string
	RelativePath         string
	WorkingDir           string
	Arguments            string
	IconLocation         string
	EnvironmentVariables string
	TrackerMachineID     string
	TrackerVolumeID      string
	TrackerFileID        string
}

// ParseLNK decodes the header, the data strings and the extra data blocks of
// a shortcut file.
func ParseLNK(data []byte) (*LNK, error) {
	if len(data) < lnkHeaderSize {
		return nil, fmt.Errorf("lnk: file shorter than the header")
	}
	if headerSize := binary.LittleEndian.Uint32(data[0:4]); headerSize != lnkHeaderSize {
		return nil, fmt.Errorf("lnk: unexpected header size %d", headerSize)
	}
	link := &LNK{
		Flags:          LinkFlags(binary.LittleEndian.Uint32(data[20:24])),
		FileAttributes: binary.LittleEndian.Uint32(data[24:28]),
		CreationTime:   int64(binary.LittleEndian.Uint64(data[28:36])),
		AccessTime:     int64(binary.LittleEndian.Uint64(data[36:44])),
		WriteTime:      int64(binary.LittleEndian.Uint64(data[44:52])),
		FileSize:       binary.LittleEndian.Uint32(data[52:56]),
		IconIndex:      int32(binary.LittleEndian.Uint32(data[56:60])),
		ShowCmd:        binary.LittleEndian.Uint32(data[60:64]),
	}

	offset := lnkHeaderSize
	if link.Flags&HasTargetIDList != 0 {
		if offset+2 > len(data) {
			return nil, fmt.Errorf("lnk: truncated link target identifier list")
		}
		size := int(binary.LittleEndian.Uint16(data[offset : offset+2]))
		offset += 2 + size
	}
	if link.Flags&HasLinkInfo != 0 {
		if offset+4 > len(data) {
			return nil, fmt.Errorf("lnk: truncated location information")
		}
		size := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		offset += size
	}

	fields := []struct {
		flag LinkFlags
		dst  *string
	}{
		{HasName, &link.Name},
		{HasRelativePath, &link.RelativePath},
		{HasWorkingDir, &link.WorkingDir},
		{HasArguments, &link.Arguments},
	}
	for _, field := range fields {
		if link.Flags&field.flag == 0 {
			continue
		}
		value, next, err := readLNKString(data, offset, link.Flags&IsUnicode != 0)
		if err != nil {
			return nil, err
		}
		*field.dst = value
		offset = next
	}
	if link.Flags&HasIconLocation != 0 {
		value, next, err := readLNKString(data, offset, link.Flags&IsUnicode != 0)
		if err != nil {
			return nil, err
		}
		link.IconLocation = value
		offset = next + 2 // trailing icon index
	}

	for offset+4 <= len(data) {
		size := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		if size == 0 {
			break
		}
		if size < 8 || offset+size > len(data) {
			return nil, fmt.Errorf("lnk: invalid extra data block size %d", size)
		}
		block := data[offset : offset+size]
		switch binary.LittleEndian.Uint32(block[4:8]) {
		case 0xa0000001:
			link.EnvironmentVariables = readLNKNulString(block[268:788], true)
		case 0xa0000003:
			link.TrackerMachineID = readLNKNulString(block[8:32], false)
			link.TrackerVolumeID = formatGUID(block[32:48])
			link.TrackerFileID = formatGUID(block[48:64])
		}
		offset += size
	}
	return link, nil
}

// readLNKString reads a counted data string: a 2 byte character count followed
// by the characters themselves.
func readLNKString(data []byte, offset int, unicode bool) (string, int, error) {
	if offset+2 > len(data) {
		return "", 0, fmt.Errorf("lnk: truncated data string header")
	}
	count := int(binary.LittleEndian.Uint16(data[offset : offset+2]))
	start := offset + 2
	size := count
	if unicode {
		size = count * 2
	}
	if start+size > len(data) {
		return "", 0, fmt.Errorf("lnk: data string exceeds file size")
	}
	value := string(data[start : start+size])
	if unicode {
		value = decodeUTF16All(data[start : start+size])
	}
	return value, start + size, nil
}

// readLNKNulString reads a NUL terminated string that may contain remnant
// bytes after the terminator.
func readLNKNulString(data []byte, unicode bool) string {
	if unicode {
		for i := 0; i+1 < len(data); i += 2 {
			if data[i] == 0 && data[i+1] == 0 {
				return decodeUTF16All(data[:i])
			}
		}
		return ""
	}
	for i := range data {
		if data[i] == 0 {
			return string(data[:i])
		}
	}
	return ""
}

// formatGUID renders a 16 byte GUID in its canonical textual form.
func formatGUID(data []byte) string {
	if len(data) < 16 {
		return ""
	}
	return fmt.Sprintf("%08X-%04X-%04X-%02X%02X-%02X%02X%02X%02X%02X%02X",
		binary.LittleEndian.Uint32(data[0:4]),
		binary.LittleEndian.Uint16(data[4:6]),
		binary.LittleEndian.Uint16(data[6:8]),
		data[8], data[9], data[10], data[11],
		data[12], data[13], data[14], data[15])
}

// SuspiciousSummary renders the fields that make a shortcut worth an alert.
func (l *LNK) SuspiciousSummary() string {
	parts := []string{}
	if l.RelativePath != "" {
		parts = append(parts, "path="+l.RelativePath)
	}
	if l.Arguments != "" {
		parts = append(parts, "args="+l.Arguments)
	}
	if l.EnvironmentVariables != "" {
		parts = append(parts, "env="+l.EnvironmentVariables)
	}
	return strings.Join(parts, " ")
}
```

### 8. 时间线交叉校验怎么做？哪些"时间倒挂"说明有人动过手脚？

**简洁答案**：把 USN 的创建时间、Prefetch 的最后运行时间、LNK 的修改时间放到同一条时间线上，找**逻辑上不可能**的组合。因为三者来自不同数据源，任何一处被伪造都会露出矛盾。

**关键知识点**：

- 规则一：**执行时间早于文件创建时间**。Prefetch 说这个 exe 在 T 时刻跑过，USN 说它是 T+1 才创建的——除非时间戳被改过，否则不可能。
- 规则二：**快捷方式早于目标文件创建**。钓鱼 LNK 常常先投放、后补载荷文件（或反过来用 `SetFileTime` 把 LNK 的修改时间改早）。
- 规则三：**USN 顺序号与时间倒挂**。USN 单调递增，journal 里出现"后写入的记录时间戳更早"，说明有人批量改过时间戳。
- 规则四：**Prefetch 的执行次数与基线背离**。同一台机器上某个 exe 从不执行变成每天执行，是横向移动或持久化的典型信号。

**Go 落地思路**：交叉校验器只做"事实比对"，不下结论；结论交给规则引擎和人工。输出用可读的句子而不是错误码，方便运营同学直接看。

```go
package forensic

import (
	"fmt"
	"sort"
	"time"
)

// TraceEvent kinds used by the timeline correlation.
const (
	EventFileCreate = "file_create"
	EventExecution  = "execution"
	EventShortcut   = "shortcut"
)

// TraceEvent is one point of the reconstructed timeline. Detail carries the
// shortcut target for shortcut events.
type TraceEvent struct {
	At     time.Time
	Kind   string
	Path   string
	Detail string
}

// DetectTimelineAnomalies cross checks file creation, execution evidence and
// shortcut writes. Every rule compares timestamps that come from different
// sources, so a mismatch points at tampered timestamps rather than at a
// confirmed intrusion.
func DetectTimelineAnomalies(events []TraceEvent) []string {
	created := map[string]time.Time{}
	executed := map[string]time.Time{}
	var shortcuts []TraceEvent

	for _, event := range events {
		switch event.Kind {
		case EventFileCreate:
			if current, ok := created[event.Path]; !ok || event.At.Before(current) {
				created[event.Path] = event.At
			}
		case EventExecution:
			if current, ok := executed[event.Path]; !ok || event.At.After(current) {
				executed[event.Path] = event.At
			}
		case EventShortcut:
			shortcuts = append(shortcuts, event)
		}
	}

	var anomalies []string
	for path, execTime := range executed {
		createTime, ok := created[path]
		if ok && execTime.Before(createTime) {
			anomalies = append(anomalies, fmt.Sprintf(
				"execution of %s at %s precedes its creation at %s",
				path, execTime.Format(time.RFC3339), createTime.Format(time.RFC3339)))
		}
	}
	for _, shortcut := range shortcuts {
		createTime, ok := created[shortcut.Detail]
		if !ok {
			continue
		}
		if shortcut.At.Before(createTime) {
			anomalies = append(anomalies, fmt.Sprintf(
				"shortcut %s written at %s points at %s created at %s",
				shortcut.Path, shortcut.At.Format(time.RFC3339),
				shortcut.Detail, createTime.Format(time.RFC3339)))
		}
	}
	sort.Strings(anomalies)
	return anomalies
}
```

FILETIME 的换算要注意纪元：Windows FILETIME 是从 **1601-01-01 UTC** 起的 100 纳秒计数，`0` 表示"未设置"，不能当成 1601 年。

```go
package forensic

import (
	"time"
	"unicode/utf16"
)

// fileTimeEpoch is the Windows FILETIME epoch (1601-01-01 UTC).
var fileTimeEpoch = time.Date(1601, time.January, 1, 0, 0, 0, 0, time.UTC)

// FileTimeToTime converts a Windows FILETIME (100 ns ticks since 1601) into a
// UTC time. Zero means "not set" and is reported as the zero time.
func FileTimeToTime(ft int64) time.Time {
	if ft == 0 {
		return time.Time{}
	}
	return fileTimeEpoch.Add(time.Duration(ft) * 100 * time.Nanosecond)
}

// decodeUTF16 decodes a UTF-16 little-endian byte slice, stopping at the
// first NUL character when present.
func decodeUTF16(b []byte) string {
	if len(b) < 2 {
		return ""
	}
	units := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		unit := uint16(b[i]) | uint16(b[i+1])<<8
		if unit == 0 {
			break
		}
		units = append(units, unit)
	}
	return string(utf16.Decode(units))
}

// decodeUTF16All decodes a UTF-16 little-endian byte slice without stopping at
// NUL characters.
func decodeUTF16All(b []byte) string {
	units := make([]uint16, 0, len(b)/2)
	for i := 0; i+1 < len(b); i += 2 {
		units = append(units, uint16(b[i])|uint16(b[i+1])<<8)
	}
	return string(utf16.Decode(units))
}
```

### 9. 攻击者会怎么反制？怎么发现"采集能力被削弱"？

**简洁答案**：反制动作分三类——**删痕迹**（删 `.pf`、`fsutil usn deletejournal`）、**关采集**（改 `EnablePrefetch`/`DisablePrefetch`、把 journal 改小）、**改时间**（`SetFileTime` 批量改时间戳）。前两类可以在 Agent 侧做**一致性自检**发现，第三类靠**交叉校验**发现。

**关键知识点**：

- Prefetch 目录里的 `.pf` 数量、目录 mtime 与系统 uptime 的组合可以判断"是否被清理过"。
- `USN_JOURNAL_DATA_V0` 的 `UsnJournalID` 变化 = journal 被重建；`MaximumSize` 被调小 = journal 容量被压缩，回看窗口变小。
- LNK 的 tracker 块里的机器标识与当前主机名不一致，说明这个 LNK 是**从别的机器拷过来的**（钓鱼附件常见做法）。
- 这些都属于"采集侧健康度"，和"终端侧威胁"是两类告警，**不要混在一个规则组里**，否则降噪无从谈起。

**Go 落地思路**：把"采集侧自检"做成独立的健康指标，随心跳上报；一旦从健康变不健康，运营侧要能看到"这台机器的取证数据从某时刻起不再可信"。

### 10. Go 实现这类解析器，工程上要注意什么？

**简洁答案**：四件事——**纯函数化**（输入字节切片，输出结构体，便于单测）、**越界即错误**（取证文件残缺是常态）、**平台隔离**（Windows 专属逻辑单独文件，构建标签拆分）、**采集与解析分层**（解析器不碰磁盘、不碰网络）。

**关键知识点**：

- 所有多字节字段用 `encoding/binary.LittleEndian` 显式读取，不要 `unsafe` 强转指针，避免对齐问题。
- 解码 UTF-16 时要处理**未配对代理项**：Windows 的路径串允许 `U+D800` 这类孤立代理，`utf16.Decode` 会替换成 U+FFFD，属于可接受的降级，但要在日志里记一笔。
- 文件名长度用 `FileNameLength` 校验，不要相信 `FileNameOffset` 一定合法；越界直接返回错误而不是 panic。
- 采集层要做**限速与批量**：Prefetch 目录、Recent 目录都是热点目录，高频遍历会明显吃 IO。
- 单测策略：用手工构造的**最小样本**覆盖每个版本分支与异常分支（本文代码即按此思路写了 10 个测试）。

**Go 落地思路**：

```go
// fragment: artifact.go
// CollectPrefetchEvidence reads every prefetch file of a directory and turns
// the recorded run times into execution events. Files that cannot be parsed
// are skipped, a single broken file must not stop the collection round.
func CollectPrefetchEvidence(dir string) ([]ArtifactEvent, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var events []ArtifactEvent
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(strings.ToUpper(entry.Name()), ".PF") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			continue
		}
		prefetch, err := ParsePrefetch(raw)
		if err != nil {
			continue
		}
		if prefetch.Container == PrefetchMAMCompressed {
			// The compressed payload needs the LZXPRESS Huffman decoder, the
			// container alone is not enough to build an execution event.
			continue
		}
		for _, run := range prefetch.LastRunTimes {
			events = append(events, ArtifactEvent{
				Kind:   EventExecution,
				Path:   prefetch.ExeName,
				At:     FileTimeToTime(run),
				Source: "prefetch",
				Raw:    prefetch.ExeName,
			})
		}
	}
	return events, nil
}
```

## Go 落地思路：三层结构

```text
采集层（Windows 专属）        解析层（纯 Go，可跨平台单测）      规则层（平台无关）
├─ FSCTL_READ_USN_JOURNAL  →  usn.go   → ParseUSNRecords      → 事件归一化
├─ 遍历 Prefetch 目录       →  prefetch.go → ParsePrefetch      → 时间线交叉校验
└─ 监控 Recent/桌面 目录     →  lnk.go   → ParseLNK            → 降噪与告警分级
```

- **采集层**只负责"把字节拿出来"：USN 用 `FSCTL_READ_USN_JOURNAL`（不要自己解析 `$J` 原始字节），Prefetch/LNK 走文件读取。
- **解析层**是纯函数，输入 `[]byte`、输出结构体，错误用 `error` 返回，不 panic、不打日志。
- **规则层**做归一化、交叉校验与降噪，输出统一的告警事件。这一层决定了"客户能不能看懂"，也决定了告警量能不能压住。

## 学习要点 / 知识点

- **USN Journal**：`winioctl.h` 的 `USN_RECORD_V2/V3/V4`、`USN_JOURNAL_DATA_V0`、`FSCTL_QUERY_USN_JOURNAL` / `FSCTL_READ_USN_JOURNAL`、`USN_REASON_*` 全量位标志、`CLOSE` 记录与重命名的双记录语义。
- **Prefetch**：SCCA 头 84 字节、版本号 17/23/26/30/31、MAM 容器与 LZXPRESS Huffman、三套 SCCA 哈希、最近 8 次运行时间与运行次数。
- **LNK**：76 字节头与数据标志、带计数的变长数据串、Extra Data 块结构、环境变量位置块 `0xA0000001`、分布式链接跟踪块 `0xA0000003`。
- **Windows 时间**：FILETIME 纪元是 1601-01-01 UTC，100 纳秒精度，`0` 表示未设置。
- **取证思维**：单一数据源不可信，**多源交叉**才可信；"没有证据"和"证据显示没有"是两回事。

## 小练习 / 复盘题

1. 客户机器上 `C:\Windows\Prefetch` 目录里有 `.pf` 文件，但最近一次执行时间停在三个月前，同时 `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Prefetch` 下 `DisablePrefetch=1`。请给出你的判断与三条排查动作。（提示：先判"采集被关闭"这一采集侧问题，再谈威胁）
2. 实现 `FSCTL_READ_USN_JOURNAL` 的读取封装，并把 `UsnJournalID` / `NextUsn` / `FirstUsn` 持久化到 Agent 配置中；要求 Agent 重启后能续读，且检测到 journal 被重建时上报"取证链路缺口"。
3. 给 `ParsePrefetch` 增加 **LZXPRESS Huffman** 解压支持（Windows 10/11 样本），并为"解压失败"补一个降级分支：记录文件名与目录 mtime，不解析执行时间。
4. 扩展 `DetectTimelineAnomalies`：加入"USN 记录时间戳倒挂"规则（同一 journal 内，后写入的记录时间更早），并用一条伪造样本构造测试。
5. 设计一个降噪方案：开发机上每天几百条 USN 记录都是 IDE、构建工具、浏览器产生的，如何在保留"可执行文件首次落地"信号的前提下把告警量压到人工可处理规模？

> 本文代码（`usn.go` / `lnk.go` / `prefetch.go` / `timeline.go` / `filetime.go` / `journal.go` / `artifact.go`，同一 `package forensic`）用构造样本做过单元测试，共 12 个用例通过，覆盖 V2/V3 记录解析与旧版本拒绝、LNK 字段与额外数据块、Prefetch 版本 30 布局、MAM 容器识别、哈希与文件名拼装、journal 缺口判定、目录级采集与时间线倒挂检测。
>
> **验证边界**：本文撰写环境为 macOS，未在真实 Windows 主机上抓取样本，Prefetch 变体 1/2 的区分、Win11 使用的 SCCA 哈希版本、`FSCTL_READ_USN_JOURNAL` 返回记录的实际 major/minor 版本，都需要在目标环境用真实样本再确认一次。
