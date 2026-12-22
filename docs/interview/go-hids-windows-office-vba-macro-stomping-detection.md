---
title: "Go 主机安全面试：Windows Office 宏（VBA / Excel 4.0 XLM / DDE）解析与 VBA Stomping 检测"
date: 2026-12-22 09:40:00
categories:
- Interview
tags:
- go
- interview
- security
- edr
- hids
- windows
- malware-analysis
- detection
---

# Go 主机安全面试：Windows Office 宏（VBA / Excel 4.0 XLM / DDE）解析与 VBA Stomping 检测

## 岗位场景

面试官给你一个客户现场：

> "一台 Windows 终端，Defender 扫描说文件是干净的。但客户坚称点开一个 `.xlsm` 邮件附件之后，电脑弹出了 PowerShell 窗口。你们的 EDR 也没有任何告警。"

然后连续追问：

> "文件确实是恶意宏，你们为什么扫不出来？"
> "你说这是 'VBA Stomping'，那它和普通宏有什么区别？"
> "Excel 4.0 宏、Word 的 DDE 字段，这些和 VBA 宏是一回事吗？"
> "你们是 Go 写的引擎，那 `vbaProject.bin` 这种二进制容器，Go 怎么解析？"

这是主机安全里非常典型的**"文件侧证据 vs 行为侧证据"**问题。宏类威胁的特点是：

- **载荷在文件里，不在内存里**：要判断恶意，必须解析容器（OLE 复合文档 / OOXML 包）+ 解析压缩流 + 解析模块记录。
- **同一份"源码"可以有两种语义**：Office 执行的是 **p-code（PerformanceCache）**，人看到的、扫描器读到的通常是 **源码**。二者可以不一致，这就是 Stomping。
- **不止 VBA 一条路**：Excel 4.0（XLM）宏表、Word/Excel 的 DDE 字段、OLE 嵌入对象，都是能落地执行的入口，而且很多不在 AV 的扫描路径上。

这篇把三个容器/格式（MS-CFB、MS-OVBA、OOXML）串起来，讲清楚"Go 侧怎么把 Office 宏拆开看"，以及"怎么把解析结果变成一条可解释的告警"。

## 先对齐：Office 宏威胁的四个面

在回答任何一道题之前，先把"宏"拆开。面试里最容易被扣分的就是一句"Office 宏就是 VBA"。

| 面 | 载体 | 执行入口 | Go 侧解析对象 |
| --- | --- | --- | --- |
| VBA 宏 | `vbaProject.bin`（CFB 容器） | `Auto_Open` / `Workbook_Open` / `Document_Open` / `Auto_Exec` | MS-CFB → MS-OVBA → dir 流 → 模块流 |
| Excel 4.0 (XLM) 宏 | `xl/macrosheets/*.xml`（OOXML）或 Workbook 流（老 `.xls`） | 宏表公式 `EXEC()` / `CALL()` / `REGISTER()` / `HALT()` | OOXML 部件 / BIFF 记录 |
| DDE | Word 的 `w:instrText` 域、Excel 单元格公式 | `DDEAUTO` / `DDE` / `=cmd\|' /C calc'!A0` | `word/document.xml`、`xl/worksheets/*.xml` |
| 嵌入对象 | `word/embeddings/*.bin`、`xl/embeddings/*.bin` | Office 激活 OLE 对象 | 递归走一遍 CFB/包 |

一个真实的宏攻击链通常横跨其中两三个面：

```
邮件附件 .xlsm
  └─ vbaProject.bin  (VBA: Workbook_Open → Shell "powershell -enc ...")
       └─ 子进程 powershell.exe.exe
            └─ 落地 payload.exe / 发起 C2 外联
```

所以 EDR 侧要做的不是"扫宏"这一件事，而是**文件侧解析结论 + 行为侧进程/网络事件**的关联。这也是本文最后一道题要回答的。

---

## 高频面试题

### Q1：`.docm` / `.xlsm` 和 `.doc` / `.xls` 的容器结构有什么本质区别？Go 里分别怎么读？

**简洁答案：** `.docm` / `.xlsm` / `.pptm` 是 **OOXML 包（ZIP）**，宏工程以 `word/vbaProject.bin`、`xl/vbaProject.bin` 的形式放在包里；而 `.doc` / `.xls` / `.ppt` 是 **OLE 复合文档（CFB）**，整个文件就是一个 CFB，宏工程在其中的 `VBA` storage 里。两层容器完全不同，所以解析代码是两级：**第一级定位载荷，第二级解析载荷**。

**关键知识点：**

- OOXML 包里宏工程的位置：`word/vbaProject.bin`（Word）、`xl/vbaProject.bin`（Excel）、`ppt/vbaProject.bin`（PowerPoint）；宏启用类型的 MIME 在 `[Content_Types].xml` 里表现为 `application/vnd.ms-office.vbaProject`。
- 老的 `.doc`/`.xls` 里，宏工程路径是 `VBA/dir`、`VBA/_VBA_PROJECT`、`VBA/<模块名>`。
- 有一种中间形态：OOXML 里**没有** `vbaProject.bin`，但仍然危险 —— Excel 4.0 宏表在 `xl/macrosheets/sheet1.xml`，Word 的 DDE 域在 `word/document.xml`。**只看 `vbaProject.bin` 会漏。**

**Go 落地思路：**

第一级用标准库 `archive/zip`，第二级自己实现 CFB 读取器（下面 Q2 展开）。入口统一成一个函数，返回统一的 `Artifact`：

```go
// Extract 从文件字节中提取宏工程。
// OOXML（.docm/.xlsm/.pptm）走 zip -> vbaProject.bin；老式 .doc/.xls 直接就是复合文档。
func Extract(path string, data []byte) (*Artifact, error) {
	if bytes.HasPrefix(data, []byte("PK\x03\x04")) {
		return extractOOXML(path, data)
	}
	return extractOLE(path, data)
}

// safeExtract 解析不可信文件时把 panic 收敛成错误，避免单个畸形文件打挂扫描进程。
func safeExtract(path string, data []byte) (art *Artifact, err error) {
	defer func() {
		if r := recover(); r != nil {
			art = nil
			err = fmt.Errorf("parse %s panicked: %v", path, r)
		}
	}()
	return Extract(path, data)
}
```

**注意工程细节：** 不要因为"没找到 VBA 工程"就返回错误 —— 那会让 DDE/XLM 样本被提前判死。`extractOOXML` 在没有 `vbaProject.bin` 时，仍然要把 `word/`、`xl/` 下感兴趣的 XML 部件收集出来继续扫。

---

### Q2：MS-CFB 复合文档怎么解析？FAT / DIFAT / MiniFAT / mini stream 各自解决什么问题？

**简洁答案：** CFB 把文件切成固定大小的 **扇区（sector）**，用 **FAT（文件分配表）** 记录扇区的链式分配关系，**DIFAT** 记录 FAT 本身放在哪些扇区里（因为 FAT 太大放不进头部），**MiniFAT** 则是给"小于 4096 字节的小流"用的第二套分配表，小流的数据统一存放在根目录持有的 **mini stream** 里。

**关键知识点（对着 [MS-CFB] 规范记）：**

- 头部固定 512 字节：签名 `D0 CF 11 E0 A1 B1 1A E1`，Major Version 3 = 512 字节扇区、4 = 4096 字节扇区；扇区 N 的数据从 `(N+1) * sectorSize` 开始（头部本身不算扇区）。
- 头部里的 **DIFAT 数组只有 109 项**（436 字节），FAT 扇区超过 109 个时要靠 DIFAT 扇区链继续挂。
- **FAT 特殊值**：`FREESECT=0xFFFFFFFF`、`ENDOFCHAIN=0xFFFFFFFE`、`FATSECT=0xFFFFFFFD`、`DIFSECT=0xFFFFFFFC`。
- **Mini Stream Cutoff = 4096**：流大小 `< 4096` 走 MiniFAT + mini stream，`>= 4096` 走 FAT 的普通扇区链。**这条规则写错，小文件就读不出来。**
- **目录项固定 128 字节**：名字是 UTF-16LE（最长 31 个字符 + 终止符），`ObjectType` 1=storage / 2=stream / 5=root，后面是红黑树的 left/right/child 指针。
- **红黑树排序规则（MS-CFB 2.6.4）**：先比名字长度（短的在前），长度相同再逐 UTF-16 码点按"大写折叠"比较。所以查流不是线性扫，而是从 `Child` 开始做 BST 下降。

**Go 落地思路：**

```go
// loadFAT 读取头部 DIFAT 数组以及 DIFAT 扇区链，拼出完整 FAT。
func (cf *CompoundFile) loadFAT() error {
	var fatSectors []uint32
	for i := 0; i < 109; i++ {
		v := binary.LittleEndian.Uint32(cf.data[0x4C+4*i:])
		if v == fatFreeSect {
			break
		}
		fatSectors = append(fatSectors, v)
	}
	next := binary.LittleEndian.Uint32(cf.data[0x44:])
	perSector := cf.sectorSize/4 - 1
	for next != fatEndOfChain && next != fatFreeSect {
		buf, err := cf.sector(next)
		if err != nil {
			return err
		}
		for i := 0; i < perSector; i++ {
			v := binary.LittleEndian.Uint32(buf[4*i:])
			if v == fatFreeSect {
				continue
			}
			fatSectors = append(fatSectors, v)
		}
		next = binary.LittleEndian.Uint32(buf[cf.sectorSize-4:])
	}
	cf.fat = make([]uint32, 0, len(fatSectors)*cf.sectorSize/4)
	for _, sec := range fatSectors {
		buf, err := cf.sector(sec)
		if err != nil {
			return err
		}
		for i := 0; i < cf.sectorSize/4; i++ {
			cf.fat = append(cf.fat, binary.LittleEndian.Uint32(buf[4*i:]))
		}
	}
	return nil
}
```

读流的核心是"沿链走 + 区分 mini 与普通扇区"：

```go
func (cf *CompoundFile) readChain(start uint32, size uint64, mini bool) ([]byte, error) {
	if size == 0 {
		return nil, nil
	}
	out := make([]byte, 0, size)
	sec := start
	for uint64(len(out)) < size {
		if mini {
			if int(sec) >= len(cf.miniFat) {
				return nil, errors.New("mini fat chain broken")
			}
			off := int(sec) * miniSectorSize
			if off+miniSectorSize > len(cf.miniStream) {
				return nil, errors.New("mini stream out of range")
			}
			out = append(out, cf.miniStream[off:off+miniSectorSize]...)
			sec = cf.miniFat[sec]
		} else {
			buf, err := cf.sector(sec)
			if err != nil {
				return nil, err
			}
			out = append(out, buf...)
			sec = cf.nextSector(sec)
		}
		if sec == fatEndOfChain || sec == fatFreeSect {
			break
		}
	}
	if uint64(len(out)) < size {
		return nil, fmt.Errorf("stream truncated: got %d want %d", len(out), size)
	}
	return out[:size], nil
}
```

**这里有个很容易踩的坑（我第一次实现就踩了）：** 目录项里的 `Directory Entry Name Length` **包含结尾的 UTF-16 终止符**。如果把终止符留在 `RawName` 里，跟查询名（没有终止符）做长度比较，红黑树永远匹配不上，表现就是"文件明明有 `VBA/dir`，就是读不出来"。正确做法是解析时就把终止符去掉。

---

### Q3：MS-OVBA 的压缩容器怎么解压？CopyToken 的位域怎么算？

**简洁答案：** MS-OVBA 的压缩容器是自研的 LZ77 变体：首字节 `0x01` 是签名，之后是若干 **CompressedChunk**；每个 chunk 前有 2 字节头（低 12 位是长度、中 3 位是固定签名 `0b011`、最高位表示是否压缩）；压缩数据由 **TokenSequence** 组成，每个 TokenSequence 是 1 个 FlagByte + 最多 8 个 Token，FlagByte 的每一位决定该 Token 是**字面量**（1 字节原样拷贝）还是**拷贝令牌**（2 字节，编码"回溯长度 + 距离"）。

**关键知识点：**

- Chunk 头：`CompressedChunkSize = (Header & 0x0FFF) + 3`，`CompressedChunkSignature = (Header >> 12) & 0x07 == 0b011`，`CompressedChunkFlag = (Header >> 15) & 1`。
- 每块解压后最多 4096 字节；**同一个块内的拷贝只能回溯到本块起点**。
- **CopyToken 位域（Q3 的核心）**：
  - `difference = DecompressedCurrent - DecompressedChunkStart`（本块内已解压的字节数）
  - `BitCount = max(ceil(log2(difference)), 4)`
  - `LengthMask = 0xFFFF >> BitCount`，`OffsetMask = ~LengthMask`
  - `Length = (Token & LengthMask) + 3`
  - `Offset = ((Token & OffsetMask) >> (16 - BitCount)) + 1` ← **这个 `+1` 是"距离减一"的历史包袱**，漏掉就整体错位。

**Go 落地思路：**

```go
// unpackCopyToken 实现 MS-OVBA 2.4.1.3.19.1/2.4.1.3.19.2 的位域拆解。
func unpackCopyToken(token uint16, difference int) (length, offset int, err error) {
	bitCount := 4
	for (1 << uint(bitCount)) < difference {
		bitCount++
	}
	lengthMask := uint16(0xFFFF >> uint(bitCount))
	offsetMask := ^lengthMask
	length = int(token&lengthMask) + 3
	offset = int((token&offsetMask)>>(16-uint(bitCount))) + 1
	if offset > difference {
		return 0, 0, fmt.Errorf("copy token offset %d exceeds chunk position %d", offset, difference)
	}
	return length, offset, nil
}
```

解压主循环（注意：拷贝是**逐字节**追加，才能正确处理"重叠回溯"，也就是 RLE 式的连续重复）：

```go
for pos < end {
	flagByte := data[pos]
	pos++
	for i := 0; i < 8 && pos < end; i++ {
		if flagByte&(1<<uint(i)) == 0 {
			out = append(out, data[pos]) // 字面量
			pos++
			continue
		}
		if pos+2 > end {
			return nil, errors.New("truncated copy token")
		}
		token := binary.LittleEndian.Uint16(data[pos:])
		pos += 2
		length, offset, err := unpackCopyToken(token, len(out)-decompressedChunkStart)
		if err != nil {
			return nil, err
		}
		src := len(out) - offset
		for j := 0; j < length; j++ {
			out = append(out, out[src+j]) // 逐字节追加，正确处理重叠
		}
	}
}
```

**验证方式（面试里能加分）：** MS-OVBA 规范第 3.2 节给了三组官方示例向量（无压缩 / 一般压缩 / 最大压缩），把它们做成单测，比自己造数据靠谱得多：

```go
func TestDecompressSpecExamples(t *testing.T) {
	cases := []struct{ name, hex, want string }{
		{"no compression", "0119B000616263646566676800696A6B6C6D6E6F70007172737475762E", "abcdefghijklmnopqrstuv."},
		{"normal compression", "012FB000236161616263646582660070616768696A013808616B6C00206D6E6F700671027004007273747576107778797A002C", "#aaabcdefaaaaghijaaaaaklaaamnopqaaaaaaaaaaaarstuvwxyzaaa"},
		{"maximum compression", "0103B0026145 00", string(bytes.Repeat([]byte{'a'}, 73))},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, _ := hex.DecodeString(strings.ReplaceAll(tc.hex, " ", ""))
			got, err := Decompress(raw)
			if err != nil {
				t.Fatalf("decompress: %v", err)
			}
			if string(got) != tc.want {
				t.Fatalf("got %q want %q", got, tc.want)
			}
		})
	}
}
```

> 最后一个向量特别值得记：`01 03 B0 02 61 45 00` 里，FlagByte=`0x02` 表示"第 1 个 token 是拷贝令牌"，令牌字节 `45 00` 按小端读成 `0x0045`，在 `difference=1` 时解出 **长度 72、距离 1**，最终得到 73 个 `a`。这题在面试里现场推演，比背结论强。

---

### Q4：dir 流是什么？`MODULEOFFSET` 里的 `TextOffset` 指的是什么？为什么它是 VBA Stomping 的关键？

**简洁答案：** `dir` 流是宏工程的**元数据目录**，它本身是 MS-OVBA 压缩容器，解压后是一串"Id + Size + 数据"的记录。其中 `MODULE` 记录（Id `0x002B` 结束）描述每个模块：模块名、模块流名、**`TextOffset`（`MODULEOFFSET` 记录，Id `0x0031`）**。`TextOffset` 是**源码压缩块在模块流中的起始偏移** —— 也就是说，模块流 = `[0, TextOffset)` 的 **PerformanceCache（p-code）** + `[TextOffset, end)` 的**压缩源码**。

**关键知识点（dir 流里值得记的记录 Id）：**

| 记录 | Id | 说明 |
| --- | --- | --- |
| `PROJECTMODULES` | `0x000F` | 模块数量 |
| `MODULENAME` | `0x0019` | 模块名（MBCS） |
| `MODULENAMEUNICODE` | `0x0047` | 模块名（UTF-16） |
| `MODULESTREAMNAME` | `0x001A` | 模块在 CFB 里的流名 |
| `MODULEDOCSTRING` | `0x001C` | 文档字符串 |
| `MODULEOFFSET` | `0x0031` | **`TextOffset`：源码块在模块流中的偏移** |
| `MODULEHELPCONTEXT` | `0x001E` | 帮助上下文 |
| `MODULECOOKIE` | `0x002C` | 编译 cookie |
| `MODULETYPE` | `0x0021` / `0x0022` | 过程模块 / 文档模块 |
| `MODULEREADONLY` / `MODULEPRIVATE` | `0x0025` / `0x0028` | 只读 / 私有 |
| 结束符 | `0x002B` | MODULE 记录结束 |

**Go 落地思路：**

工程上不要用"严格顺序解析 + 遇错即停"，因为真实文件里引用记录（REFERENCE）结构很杂，容易被解析器"带偏"。**更稳的做法是"锚点扫描"**：在解压后的 dir 流里扫描 `MODULE` 记录起点（`0x0019`），命中后按字段顺序解析，直到读到 `0x002B` 结束符。

```go
// parseModuleRecord 按 MODULE 记录的字段顺序解析，遇到 0x002B 结束符返回。
func parseModuleRecord(dir []byte, pos int) (Module, int, bool) {
	var m Module
	p := pos
	for p+6 <= len(dir) {
		id := binary.LittleEndian.Uint16(dir[p:])
		switch id {
		case 0x0019: // MODULENAME
			size := int(binary.LittleEndian.Uint32(dir[p+2:]))
			if p+6+size > len(dir) {
				return m, p, false
			}
			m.Name = string(dir[p+6 : p+6+size])
			p += 6 + size
		case 0x0047: // MODULENAMEUNICODE
			size := int(binary.LittleEndian.Uint32(dir[p+2:]))
			if p+6+size > len(dir) {
				return m, p, false
			}
			units := make([]uint16, 0, size/2)
			for i := 0; i+1 < size; i += 2 {
				units = append(units, binary.LittleEndian.Uint16(dir[p+6+i:]))
			}
			if m.Name == "" {
				m.Name = string(utf16.Decode(units))
			}
			p += 6 + size
		case 0x001A: // MODULESTREAMNAME
			size := int(binary.LittleEndian.Uint32(dir[p+2:]))
			if p+6+size > len(dir) {
				return m, p, false
			}
			m.StreamName = string(dir[p+6 : p+6+size])
			p += 6 + size
			if p+6 <= len(dir) { // Reserved + SizeOfStreamNameUnicode + unicode name
				uSize := int(binary.LittleEndian.Uint32(dir[p+2:]))
				if p+6+uSize <= len(dir) {
					p += 6 + uSize
				}
			}
		case 0x001C: // MODULEDOCSTRING
			size := int(binary.LittleEndian.Uint32(dir[p+2:]))
			if p+6+size > len(dir) {
				return m, p, false
			}
			p += 6 + size
			if p+6 <= len(dir) {
				uSize := int(binary.LittleEndian.Uint32(dir[p+2:]))
				if p+6+uSize <= len(dir) {
					p += 6 + uSize
				}
			}
		case 0x0031: // MODULEOFFSET
			if p+10 > len(dir) {
				return m, p, false
			}
			m.TextOffset = binary.LittleEndian.Uint32(dir[p+6:])
			p += 10
		case 0x001E, 0x002C: // MODULEHELPCONTEXT / MODULECOOKIE
			size := int(binary.LittleEndian.Uint32(dir[p+2:]))
			if p+6+size > len(dir) {
				return m, p, false
			}
			p += 6 + size
		case 0x0021, 0x0022: // MODULETYPE：只有 Id + Reserved
			p += 6
		case 0x0025, 0x0028: // MODULEREADONLY / MODULEPRIVATE：只有 Id + Reserved
			p += 6
		case 0x002B: // MODULE 记录结束
			return m, p + 6, true
		default:
			return m, p, false
		}
	}
	return m, p, false
}
```

拿到 `TextOffset` 之后，模块流就被切成两半：

```go
mods[i].PerfCache = stream[:offset]              // p-code 区域
src, err := Decompress(stream[offset:])           // 源码区域（解压）
mods[i].Source = decodeModuleSource(src)
```

**这就是 Stomping 的入口**：同一份文件里，**机器执行的是左边，人看的是右边**。

---

### Q5：什么是 VBA Stomping？为什么能骗过 AV 和大多数静态扫描？工程上怎么检出？

**简洁答案：** Office 执行 VBA 时，**如果模块流里存在 PerformanceCache，就执行 p-code；没有才编译源码执行**。VBA Stomping 就是攻击者把**良性的源码**留在源码区（给人和扫描器看），把**恶意的 p-code**写进 PerformanceCache。多数 AV/静态分析只解压源码做关键字匹配，于是"看到的是干净的宏"。

**关键知识点：**

- 触发前提：目标 Office 版本能用该 p-code 重新编译/复用缓存（版本不一致时可能回退到源码，反而无害）。
- 为什么难：p-code 是 Office 私有的中间表示，没有公开规范，只能靠反汇编工具（如 `pcodedmp` 一类）还原；单靠字符串匹配看不出全貌。
- **工程上可用的信号**：p-code 区域里的**字符串字面量**（如 `powershell.exe`、`http://…`、`cmd /c`）在**源码里不存在**。两者不一致 ⇒ 强证据。
- 另一类相近手法：**VBA Purging**（删掉源码只留 p-code，源码区为空）和 **EvilClippy**（改 p-code 的类型/偏移，让 Office 反汇编时触发自己的漏洞）—— 后者本质上是"利用 Office 自身的宏解释器"。

**Go 落地思路：**

```go
// pcodeOnlyStrings 找出只出现在 p-code（PerformanceCache）里、源码中没有的可疑字符串。
func pcodeOnlyStrings(perf []byte, source string) []string {
	if len(perf) == 0 {
		return nil
	}
	lowerSource := strings.ToLower(source)
	var hits []string
	seen := map[string]bool{}
	for _, s := range extractStrings(perf) {
		sl := strings.ToLower(s)
		if len(sl) < 5 || seen[sl] {
			continue
		}
		if !isSuspiciousToken(sl) {
			continue
		}
		if strings.Contains(lowerSource, sl) {
			continue
		}
		seen[sl] = true
		hits = append(hits, s)
		if len(hits) >= 5 {
			break
		}
	}
	return hits
}
```

告警时要把**证据说清楚**，而不是只说"疑似 Stomping"：

```
rule=vba.stomping module=Module1 pcode_only=["powershell.exe","http://1.2.3.4/x.txt"] src_len=118 perf_cache_len=2048
```

**误报边界（面试常追问）：** 正常宏也可能出现"p-code 里有、源码里没有"的字符串 —— 例如**字符串拼接**、**字符串字面量被条件编译剔除**、**残留的旧版本常量**。所以这一条不能单独定罪，要配合"自动执行入口 + 可执行 API + 外联"一起加权（见 Q8）。

---

### Q6：Excel 4.0（XLM）宏和 VBA 宏有什么区别？为什么它更危险？工程上怎么发现？

**简洁答案：** XLM 是 Excel 4.0 的**宏表**（macro sheet），本质是"**单元格公式组成的程序**"，不是 VBA 代码。它能调用 `EXEC()`、`CALL()`、`REGISTER()`、`HALT()`、`FORMULA()`、`GET.WORKSPACE()` 等函数，直接起进程、注册 DLL、访问注册表。更麻烦的是：**微软的 AMSI 支持矩阵对 XLM 的覆盖明显窄于 VBA**（XLM 只在 Microsoft 365 Apps 版本上被扫描，VBA 在 Office 2016+ 普遍被扫；具体矩阵见本系列《Windows AMSI 绕过与扫描降级检测》一文引用的 Microsoft 文档）。

**关键知识点：**

- XLM 宏表在 OOXML 里存成 `xl/macrosheets/sheet1.xml`（公式在 `<f>` 元素里），在老 `.xls` 里存进 `Workbook` 流的 BIFF 记录。
- XLM 的执行入口不是 `Auto_Open` 这类 VBA 事件，而是**打开即执行 / 手动触发宏表**。
- XLM 可以被**混淆**（把公式拆到多个单元格、用 `FORMULA()` 拼接），纯关键字匹配容易失效。

**Go 落地思路：**

对 OOXML 来说，**"存在 `xl/macrosheets/` 部件"本身就是强信号**，再叠加公式特征：

```go
xlmRe = regexp.MustCompile(`(?i)(=\s*CALL\s*\(|=\s*EXEC\s*\(|=\s*HALT\s*\(|=\s*FORMULA\s*\(|=\s*GET\.WORKSPACE\s*\(|=\s*REGISTER\s*\()`)
```

```go
if strings.Contains(strings.ToLower(name), "macrosheets/") {
	findings = append(findings, Finding{RuleID: "vba.xlm4", Severity: "high",
		Title: "发现 Excel 4.0 宏表", Evidence: name, Score: 40})
	if xlmRe.MatchString(text) {
		findings = append(findings, Finding{RuleID: "vba.xlm4_exec", Severity: "high",
			Title: "XLM 宏包含执行类函数", Evidence: name + " " + matchEvidence(xlmRe, text), Score: 30})
	}
}
```

**工程边界要说清楚：** 老 `.xls` 里的 XLM 宏在 `Workbook` 流的 BIFF 记录里，要解 BIFF 才能看到，属于本文没实现的范围 —— 面试里主动说出这个边界，比含糊其辞"我们都能扫"更可信。

---

### Q7：DDE 是怎么被滥用的？在 OOXML 文件里 DDE 藏在哪里？Go 里怎么提取？

**简洁答案：** DDE（Dynamic Data Exchange）是 Office 的老式进程间通信机制，攻击者用它把**命令塞进域代码**或**单元格公式**里，让 Office 自己去启动 `cmd.exe` / `PowerShell` / `mshta`。典型载荷：

- Word 域：`{ DDEAUTO c:\windows\system32\cmd.exe "/k calc.exe" }` — 在 OOXML 里表现为 `word/document.xml` 中的 `<w:instrText>`。
- Excel 公式：`=cmd|' /C calc'!A0`；或 `=ms-msdt:...`（Follina 链，2022 年已被微软打补丁）。
- Word 的 `MACROBUTTON`、`INCLUDEPICTURE` 变体。

**关键知识点：**

- DDE 触发通常需要**用户交互**（打开文档 + 确认更新链接/允许外部内容），但**只要确认了一次，后续可无交互复现**。
- 现在 Office 对 DDE 有安全提示和默认限制，但**老版本、域控策略放开、用户习惯点"是"**的场景依然高发。
- 检测上，**DDE 是"字符串"而不是"行为"**，文件侧就能判，这也是它比 VBA 更适合做前置拦截的原因。

**Go 落地思路：**

```go
ddeRe = regexp.MustCompile(`(?i)(ddeauto\s|=\s*cmd\s*\|'|=cmd\|'|ms-msdt:|ms-excel:|ms-word:|\|\s*'!\w)`)
```

对 OOXML，遍历 zip 里的 `word/`、`xl/` 部件并做正则匹配即可：

```go
for name, data := range art.Parts {
	text := string(data)
	if ddeRe.MatchString(text) {
		findings = append(findings, Finding{RuleID: "vba.dde", Severity: "high",
			Title: "发现 DDE 命令执行", Evidence: name + " " + matchEvidence(ddeRe, text), Score: 40})
	}
}
```

**踩坑提醒：** DDE 指令在 XML 里可能被拆成多个 `<w:instrText>` 节点或被 HTML 实体转义，所以**不要只对单个 XML 节点做正则**，要么先把 XML 文本拼起来再匹配，要么做"标签无关"的裸文本匹配。

---

### Q8：误报怎么治理？企业里大量正常宏，怎么把"有宏"和"恶意宏"分开？

**简洁答案：** 宏本身不是恶意信号，**判定要落在"行为组合"上**：自动执行入口 + 可执行 API + 外联/落地，三者叠加才升为高危；同时用**签名/哈希白名单、企业内部宏库基线**压掉噪声。

**关键知识点（降噪维度）：**

1. **分层判定**：把结论分成"文件事实"（有 VBA、有 XLM、有 DDE、有自动执行入口）和"风险判定"（是否起进程、是否外联）。前者进情报，后者才进告警。
2. **签名与来源基线**：Office 签名（VBA 项目的 `_VBA_PROJECT` 里有签名信息）、内部宏库哈希白名单、文件所在目录（用户下载目录 vs 部门共享盘）。
3. **企业宏的真实画像**：财务、HR、运维部门大量 Excel 宏模板，特征是**签名可信 + 无外联 + 无 LOLBin 调用**。用"签名可信 + 无危险 API"直接豁免，比对宏名做黑名单靠谱得多。
4. **行为侧兜底**：即使文件侧判可疑，如果对应进程没有产生子进程/外联，可以降级为"观察"。
5. **告警合并**：同一封邮件批量投递的宏文件，应该合并成"一次投递事件"，而不是每个文件一条告警。

**Go 落地思路：**

用加权评分代替"命中即告警"，并把证据结构化：

```go
func Verdict(findings []Finding) string {
	score := 0
	for _, f := range findings {
		score += f.Score
	}
	switch {
	case score >= 80:
		return "malicious"
	case score >= 40:
		return "suspicious"
	default:
		return "benign"
	}
}
```

评分权重要**成对设计**："自动执行入口"40 + "命令执行/LOLBIN"35 + "外部 URL"20 → 命中即恶意；而单独一个"COM 对象调用"只有 25，只能到 suspicious。这套权重要在客户环境上用真实样本回归调整，别拍脑袋。

---

### Q9：工程化问题：文件可能几百 MB，也可能构造得专门坑解析器。解析时要注意什么？

**简洁答案：** 解析不可信文件的核心是**"有界"**：每一层都要有上限（读多少字节、解压膨胀多少倍、递归几层、单条规则扫多少字节），任何异常都要收敛成"解析失败"而不是 panic。

**关键知识点（具体的上限建议）：**

| 风险 | 控制手段 |
| --- | --- |
| ZIP bomb（几百 KB 展开成几 GB） | `io.LimitReader` 限制单部件读取（本文用 2MB）；限制 zip 条目总数；拒绝压缩比异常条目 |
| MS-OVBA 解压膨胀 | 限制解压输出总长度（正常宏工程源码是几 KB 到几百 KB 量级，超过阈值基本是构造样本）；限制 chunk 数量 |
| CFB 里的伪造长度 | `Stream Size` 与实际链长度不一致时**以链为准并报错**，不要直接 `make([]byte, size)`（size 可被改成 4GB 直接 OOM） |
| 递归嵌套（docm 里再套 docm 里再套） | 限制递归深度（本文只做一层 CFB，遇到嵌入对象最多再递归 1~2 层） |
| 畸形文件 panic | 每个文件解析外面包一层 `recover()`，把 panic 转成"解析失败"事件 |
| CPU 消耗（解析风暴） | 单文件解析超时 + worker pool + 全局限流；文件 SHA-256 去重，避免同一文件被反复解析 |

**Go 落地思路：**

每个文件解析外面包一层 `recover()`（见 Q1 的 `safeExtract`），把 panic 转成"解析失败"事件。

另外提醒一个 Go 特有的坑：**`make([]byte, size)` 的 size 来自文件内容**。上面的 `readChain` 里我是 `make([]byte, 0, size)` 然后按链追加并在最后校验长度，就是为了避免被一个伪造的 `Stream Size` 直接撑爆内存。

---

### Q10：客户现场说"AV 说干净"，你怎么把证据链讲清楚？检测结论应该怎么组织？

**简洁答案：** 不要只输出一个"恶意/良性"的二值结论，要输出**可复现的证据链**：文件哈希 → 容器结构 → 命中的宏载体 → 具体规则与命中片段 → 对应的行为侧事件（进程/外联）→ 最终判定。客户要能照着你的结论一步步自己复现。

**关键知识点（结论的结构化字段）：**

```
file.sha256        = 3f2a...
file.type          = ooxml / ole
macro.carrier      = vba | xlm4 | dde | ole_object
macro.modules      = [ThisDocument, Module1]
rule.vba.auto_exec = Workbook_Open (module=Module1, line=3)
rule.vba.command_exec = "cmd.exe /c" (module=Module1, line=4)
rule.vba.stomping  = pcode_only=["powershell.exe"]  src_len=118 perf_cache_len=2048
behavior.child_process = winword.exe(1234) -> powershell.exe(5678) cmdline="powershell -enc ..."
behavior.network       = 1.2.3.4:443 (powershell.exe)
verdict            = malicious
```

**Go 落地思路：**

- 解析层只负责产出**结构化事实**（`Artifact` + `Finding`），不下判定；
- 判定层（评分/关联/白名单）单独一层，可以独立灰度、独立调权重；
- 落库时把"文件哈希 + 规则 ID + 命中片段"一起存，这样客户来问"为什么报我"时，可以直接复现。

这也是**降噪与可解释性同时落地**的关键：白名单命中与否、哪个规则贡献了多少分，都要有记录。

---

## Go 落地代码骨架

把上面几段拼起来，整体结构是这样的（全部只用标准库，不引入第三方依赖；下面各代码块是工程实现的核心片段，省略了日志字段与部分错误包装）：

```
vbasc/
├── cfb.go        # MS-CFB 复合文档只读解析：FAT/DIFAT/MiniFAT/目录树/取流
├── ovba.go       # MS-OVBA 压缩解压 + dir 流模块解析
├── extract.go    # 文件入口：OOXML(zip) / OLE(CFB) -> Artifact
└── scan.go       # 规则扫描：VBA / XLM / DDE / 嵌入对象 / stomping
```

统一出口长这样：

```go
// Artifact 是一次扫描的输入：文件本体 + 解析出的 VBA 模块 + 相关部件。
type Artifact struct {
	Path         string
	Format       string // "ole" 或 "ooxml"
	MacroEnabled bool
	Project      string
	Modules      []Module
	Parts        map[string][]byte
}

// 调用侧：
findings := Scan(art) // 规则层：VBA / XLM / DDE / 嵌入对象 / stomping
verdict := Verdict(findings)
```

**上线前我会做的三件事（工程化清单）：**

1. **回归样本集**：把规范里的三组解压向量、若干真实 `.docm/.xlsm/.xls`（良性 + 恶意 + 加密 + 畸形）做成固定回归集，每次改解析逻辑都跑一遍。**我这次就是用 `olefile`/`oletools` 做交叉验证**：同一份 `.docm`，Go 解出的 4 个模块（源码长度 285/519/389/73）与 `olevba` 完全一致；同一份 `.doc` 的每个流 SHA-256 与 `olefile` 逐字节相同。
2. **超时与限流**：单文件解析超时 + worker pool + 文件哈希去重。
3. **证据落库**：文件哈希、规则 ID、命中片段、模块名与行号一起存，支持客户复现。

---

## 学习要点 / 知识点清单

- **MS-CFB**：512 字节头、DIFAT(109 项) + DIFAT 扇区链、FAT 特殊值、MiniFAT 与 4096 字节 cutoff、128 字节目录项、红黑树排序规则（长度优先 + 大写折叠比较）。
- **MS-OVBA**：压缩容器签名 `0x01`、Chunk 头三段式、FlagByte + TokenSequence、CopyToken 位域（`BitCount`/`LengthMask`/`OffsetMask`、距离 +1）、官方示例向量。
- **VBA 工程结构**：`dir` 流记录 Id 表、`MODULEOFFSET.TextOffset`、模块流 = PerformanceCache + 压缩源码、`PROJECT` 流读工程名。
- **攻击手法**：VBA Stomping、VBA Purging、Excel 4.0 (XLM) 宏、DDE（`DDEAUTO` / `=cmd|'` / `ms-msdt:`）、OLE 嵌入对象、AMSI 绕过（见同系列的 AMSI 检测文章）。
- **Go 工程实践**：标准库 `archive/zip` + 自研 CFB 读；解析层与判定层分离；加权评分代替黑名单；解析不可信输入的"有界"设计（限额、限深、recover、哈希去重）。
- **相关规范与工具**：Microsoft Open Specifications 的 MS-CFB / MS-OVBA；`oletools`（olevba、msodde）、`olefile` 作为交叉验证参考。

---

## 小练习 / 复盘题

1. **（基础）** 画出 CFB 里一个 100 字节的流和它的访问路径：它存在哪个扇区？FAT 和 MiniFAT 分别发生了什么？把 `Stream Size` 改成 1000 会怎样？
2. **（基础）** 手工推演 MS-OVBA 3.2.3 的示例 `01 03 B0 02 61 45 00`：写出 FlagByte、每个 token 的类型、CopyToken 的 `Length`/`Offset`，以及最终输出长度。
3. **（进阶）** `BitCount` 为什么取 `max(ceil(log2(difference)), 4)`？如果去掉 `max(..., 4)`，`difference=1` 时会发生什么？
4. **（进阶）** `MODULEOFFSET.TextOffset` 指向模块流的压缩源码起点。请说明：如果攻击者把 `TextOffset` 改成 0（整个模块流都当源码），解析器会发生什么？这本身能不能作为一个检测信号？
5. **（进阶）** 你的解析器读到一个模块的 `PerfCache` 里有 `http://evil.tld/x`，源码里没有。列出至少三条"这仍然可能是误报"的理由，并给出你会怎么补充证据才能定罪。
6. **（工程）** 客户反馈"我们有几个财务部门的 Excel 宏模板被误报"。请给出一个**不依赖宏名黑名单**的降噪方案，并说明它在什么情况下会失效。
7. **（工程）** 一个 40MB 的 `.xlsm` 在你的 Go 解析器里跑 8 秒，CPU 打满。给出至少 4 个优化方向（提示：能不读就别读、能不扫就别扫、能并行就并行、能缓存就缓存）。
8. **（综合）** 设计一个"文件侧 + 行为侧"的关联规则：文件侧判定为宏可疑，行为侧需要看到什么才升级为高危？如果行为侧缺失（例如文件还没被执行），你的结论应该怎么表述才既不漏报也不误报？

---

## 参考

- [MS-CFB: Compound File Binary File Format](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-cfb/53989ce4-7b05-4f8d-829b-d08d6148375b)
- [MS-OVBA: Compression and Decompression (2.4.1)](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-ovba/4742b896-b32b-4eb0-8372-fbf01e3c65fd)
- [MS-OVBA 2.4.1.3.19.1 CopyToken Help](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-ovba/220bde4c-02b5-41ef-9f9a-8608718ce913)
- [oletools（olevba / msodde）](https://github.com/decalage2/oletools)
- [Microsoft Learn：AMSI 概览](https://learn.microsoft.com/en-us/windows/win32/amsi/amsi-overview)
