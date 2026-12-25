---
title: Google 2026 年 70 条实用技巧怎么用
date: 2026-12-25 20:30:00
tags:
  - Gemini
  - Google
  - 提示词
categories:
  - AI
---

# Google 2026 年 70 条实用技巧怎么用

Google 官方账号 [@NewsFromGoogle](https://x.com/NewsFromGoogle) 在 2026-12-23 发了一篇长文，把全年 70 条 Gemini、搜索、地图、Chrome、相册和账号安全用法收在一起。中文全文整理是 [@hongyangchun](https://x.com/hongyangchun/status/2136321372049858588)。[@bozhou_ai](https://x.com/bozhou_ai/status/2136484065180307659) 从中只抽出 8 个功能：Docs MCP、文件切片、Antigravity、AI Studio、Gemma 4、Chrome Skills、Sheets 填表和 Vids 额度。英文原帖是 [2135763894199050439](https://x.com/NewsFromGoogle/status/2135763894199050439)。

下面按使用场景重排，不逐条复述。产品名、数字和提示词来自这篇整理，**我没有在本机逐条点开验证**；地区、账号套餐和客户端版本都会改变入口。

## 先记住三个入口

多数技巧不是新模型，而是同一个 Gemini 接到了不同产品里：

- **聊天里的工作台**：Gemini 应用的 Notebooks、Canvas、Agent 和 Live。Notebook 管项目上下文，Canvas 出可交互结果，Agent 跑跨 Gmail、日历的后台任务，Live 用摄像头和语音处理眼前的东西。
- **已经打开的页面**：Gemini in Chrome、Gmail、Docs、Sheets、Meet。适合总结、填表、记笔记，不必先把内容复制出去。
- **持续盯梢**：Search AI Mode、Ask Maps、航班和商品价格追踪。适合“条件出现再通知我”，不适合一次性问答。

## 办公和学习

能直接复用的是这几条：

1. 简历不要只丢经历。把零散成果和目标岗位一起给 Gemini，要求每条以动词开头、量化结果，并对齐 ATS。
2. Sheets 的 Fill with Gemini 和 `=AI` 一次最多填 3,000 个单元格，并给网页来源。适合分类和补资料，不适合把未核对的数字直接当结论。
3. Docs 和 Drive 已能原生协作 Markdown。提示词和技术文档不必再在外部编辑器与云文档之间来回转换。
4. Chrome Skills 把常用提示词存成斜杠命令，例如跨标签对比商品、在菜谱页算营养。
5. Gemini Notebook 把聊天、PDF、笔记和自定义指令放在一个项目空间；手机端还能录音，录音和资料放在一起提问。
6. Canvas 可以把课堂 PDF 变成测验，或把纸上草图拍成可运行的网页原型。原型能看，不等于可以上线。

Google 还给了导入旧助手记忆的路径：用它提供的偏好提取提示词，让原来的助手导出习惯，再把 ZIP 交给 Gemini。这只迁移偏好和上下文，不保证工具权限一起过来。

## 开发和资料处理

和写代码直接相关的只有六条，值得单独看：

- **Google AI Studio** 能从提示词生成 Web 或 Android 应用，并接 Firebase 做登录和数据库。网页应用在符合条件时可部署到 Google Cloud；Android 用 Kotlin 与 Jetpack Compose，在浏览器模拟器里预览。
- **Antigravity** 提供桌面端和 CLI。符合条件的方案能把 Remote Agents 放到云端虚拟机，回来看测试和 PR。`/swarm` 把一个会话装不下的任务拆给多个隔离工作区。
- **Gemini Docs MCP + Agent Skills** 用来避开训练数据过期。整理文引用 2026 年 4 月评测：相对普通提示词，通过率 96.3%，每个正确答案的 token 降 63%。这是文中转述的数字，不是我复现的结果。
- **文件切片** 让 API 只读 PDF 页、表格区域或音视频时间段，并按实际查看量计费。
- **Gemma 4** 采用 Apache 2.0。文中给出的本地门槛是：E2B/E4B 可上手机和树莓派；12B 需要约 16 GB 显存或统一内存；量化后的 26B MoE 与 31B 面向消费级显卡。模型从 Hugging Face、Kaggle 或 Ollama 获取。
- **Google Vids** 接入 Gemini Omni 1.2 Flash 后，可生成更长片段、做精细编辑并提升到 1080p。整理文称所有 Google 账号在 2027-01-31 前每月额度从 4 条增至 25 条，到期后是否保留未知。

这些数字和资格限制都以 Google 当时的文档为准。真正接入前先看对应 SDK 页，不要按这篇笔记里的模型名直接写死。

## 购物、旅行和相册

这组功能的共同点是 Google 已经有目录、价格或相册数据，AI 只是查询层：

- Universal Cart 汇总跨站商品、优惠码和 Wallet 里的卡片权益；Price Insights 标记价格高低并追踪降价。
- 航班用 Flight Deals 描述弹性行程，再用 AI Mode 的价格追踪接收邮件。
- Ask Maps 结合地点数据和用户收藏，回答“附近现在还能坐的店”这类问题，并附天气、停车和出发前提示。
- Photos 的数字衣橱、Try it on、Video Remix 和年度 Recap 都依赖已开启的 Gemini 相册能力。Nano Banana 3 支持局部重绘、十六进制改色和透明背景贴纸。

个人智能需要用户主动授权 Wallet、Drive 和 Photos。不授权时，这些回答不会读取个人文件。

## 安全相关的几条值得单独做

70 条里真正应该照做的是账号和家庭控制，而不是生成类功能：

- 用 Security Checkup 清理不再使用的第三方授权，并改用 passkeys。
- Recovery Contacts 最多 10 人，只帮助证明身份，不能进入账号或读取数据。
- SynthID Detector 只能检查文件是否带有 Google 或其合作方写入的水印。没有水印不等于内容不是 AI 生成的。
- Pixel 11 的来电筛查、Circle to Search 查可疑短信，都属于“先看判断再决定是否点链接”。
- Android 17 把家长控制放进系统设置：PIN、每日时长、夜间停用、Play 分级和单应用限制。Family Link 里也可以用对话改这些设置。

## 不要误读的地方

这篇合集是功能清单，不是兼容性矩阵。Meet 的 63 种语言互译、Vids 到 2027-01-31 的每月 25 条视频额度、翻译发音练习的国家限制、Pixel 与 Android 版本要求，都只在对应设备和地区出现。

另外，中文帖中的浏览、点赞和收藏数会继续变化。我核对英文原帖时看到的公开计数是 16,555,600 次浏览、56,524 次点赞、147,080 次收藏，只说明抓取当时的接口结果。

## 资料

- 英文原帖：<https://x.com/NewsFromGoogle/status/2135763894199050439>
- 中文全文：<https://x.com/hongyangchun/status/2136321372049858588>
- 8 个功能筛选：<https://x.com/bozhou_ai/status/2136484065180307659>
