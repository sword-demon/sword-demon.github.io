---
title: Yerd 介绍：不用 Docker、不用 sudo、不订阅的开源 PHP 本地环境
description: Yerd 是一个用 Rust 写的本地 PHP 开发环境，macOS 与 Linux 可用，MIT 开源、零订阅。本文讲清它的定位、安装、架构、功能、与 Laravel Herd 的差异，以及它目前不适合谁。
date: 2026-12-13
categories:
  - AI工具
tags:
  - Yerd
  - PHP
  - Laravel
  - 本地开发环境
  - Laravel Herd
  - MCP
---

# Yerd 介绍：不用 Docker、不用 sudo、不订阅的开源 PHP 本地环境

写 PHP 的人，本地环境基本逃不出三条路。

第一条是 Docker。环境一致、团队好对齐，代价是内存和电量——容器运行时还没跑起一个站点，几百兆甚至上 G 就先垫进去了，请求链路也平白多一层。

第二条是 Laravel Herd。原生进程、打开 `https://my-app.test` 就能用，体验确实好。但它是闭源的，只有 macOS 和 Windows，数据库、邮件捕获、dump 调试这些好用的部分要 Pro，一年 99 美元。

第三条是手搓。Homebrew 装 PHP，配 nginx 虚拟主机，用 mkcert 签证书，拿 dnsmasq 做 `.test` 解析。都能跑，直到某天它悄悄坏掉，你才发现是哪一环松了。

Yerd 想走第四条路：原生进程、一个 Rust 守护进程、MIT 开源、完全免费、macOS 和 Linux 都能用。

![Yerd 概念图：一边是沉重的容器堆，一边是一个小小的守护进程](./assets/yerd-cover.jpg)

> 核对日期：2026-12-13。本文的事实来自文末列出的官方文档、GitHub 仓库和第三方目录，价格与版本会变，迁移前请再看当前发行说明。我没有做安装实测、性能跑分或稳定性对比，文中所有判断都是基于机制的分析，不是实测结论。

## 先说清楚：它是谁做的，为什么有两个 yerd

Yerd 是 Forjed 团队的产品，主要开发者是联合创始人 Richard Anderson，2026 年 7 月 8 日在 Product Hunt 上线。仓库是 [forjedio/yerd](https://github.com/forjedio/yerd)，Rust 编写，MIT 许可。

这里有个容易踩的坑：**搜 "yerd" 会搜到另一个同名项目**。`LumoSolutions/yerd` 是同一个团队早先用 Go 写的 v1，sudo 安装、systemd 管 FPM、源码编译 PHP。现在的 Yerd v2 是把 v1 推翻重写的 Rust 版本，官方明确说两者不共享任何命令和配置。Arch 用户升级前还得先删掉 v1 留下的 `/usr/bin/yerd`，否则包管理器装不上去。

截至 2026-12-13，v2 仓库 578 star、48 fork、15 个 open issue，建库时间是 2026-05-30，最新正式版 v2.1.1 发布于 2026-12-10。半年时间到这个数字，说明它还年轻，但也说明确实有人在用。

商业模式很简单：没有付费层，没有账号，不卖订阅。文档里写得很直白——数据库、邮件捕获、Insights 全都免费。

## 三条命令，一个站点

安装方式按平台分。macOS 只有 Apple Silicon 版，拖个 dmg 进 Applications 就行，Intel Mac 官方明确不支持。Linux 提供 `.deb`（x86-64 / arm64）、`.rpm`（x86-64 / arm64）、Arch 的 `.pkg.tar.zst`（仅 x86-64）。只有 SSH 的服务器可以用 headless 安装，一条 `curl -fsSL https://yerd.app/install.sh | sh` 搞定，装到 `~/.yerd/bin`，以你自己的用户身份运行。

装完打开桌面应用，会走一个五步引导：装守护进程、装一个 PHP 版本、选一个项目目录、授予系统权限、完成。除了第一步，其余都能跳过。

命令行用户的三条命令是这样的：

```bash
yerd install php 8.5     # 按需下载预编译 PHP，并设为默认
yerd park ~/Sites        # 目录里每个项目立刻拥有自己的 .test 域名
yerd secure my-app       # 打开可信 HTTPS
```

PHP 不随安装包分发，你选哪个版本它才下载哪个静态构建，所以安装包本身很小。park 之后 `~/Sites/blog` 就直接是 `blog.test`，不用写虚拟主机配置，也不用改 hosts。

![浏览器里的 .test 站点与绿色小锁](./assets/yerd-site.jpg)

### 那句「不用 sudo」到底是什么意思

这是 Yerd 宣传里最容易被误解的一句。准确的说法是：**日常使用全程不提权，但首次配置需要一次管理员权限。**

需要提权的只有三件事，而且都是操作系统层面、普通用户做不到的：

1. 把 Yerd 的本地 CA 装进系统信任库，否则浏览器不认它签的证书；
2. 配置系统解析器，让 `*.test` 指向 Yerd 自己的 DNS 响应器（macOS 写 `/etc/resolver/test`，Linux 用 systemd-resolved 的 drop-in 或 NetworkManager 的 dnsmasq 插件）；
3. 让服务能绑定 80 和 443 这两个特权端口。

这三件事用一条 `sudo yerd elevate` 一次做完，也可以分开做。文档里说得很实在：Herd 和 Valet 也需要同样的管理员步骤，原因一样。

![一次性提权：钥匙只在配置时用一次](./assets/yerd-elevate.jpg)

更关键的是，**不提权它照样能用**。跳过端口授权，守护进程会回落到 8080 / 8443；连解析器都装不了（公司锁死的机器），还能用 `http://localhost:8080/~my-app.test` 访问。提权买的是「直接敲 URL」的体验，不是基本功能。

而且都能回滚：`sudo yerd unelevate` 撤销，卸载时用 `sudo yerd uninstall` 会连带把信任库、解析器、端口转发一起清掉。文档里有个细节挺让人放心——撤销 CA 信任时，特权组件是按指纹删证书的，删之前会确认这张证书的 Subject CN 确实是 `Yerd Local CA`，对不上就拒绝执行。

## 它到底怎么工作

Yerd 的架构出奇地简单，一张图就能说完：

```
 ┌─────────────┐   ┌─────────────┐   ┌─────────────┐
 │ 桌面应用     │   │  yerd CLI   │   │  MCP server │   ← 三个瘦客户端
 └──────┬──────┘   └──────┬──────┘   └──────┬──────┘
        └─────────────────┼─────────────────┘
                          ▼  per-user socket
               ┌─────────────────────┐
               │   yerdd（你的用户）   │  代理 · TLS · DNS · PHP-FPM
               │      < 32 MB        │  服务 · 邮件 · Insights
               └─────────────────────┘
                          ▲  仅在配置时
               ┌─────────────────────┐
               │     yerd-helper     │  一次性、参数类型化、可审计
               └─────────────────────┘
```

当你打开 `https://my-app.test`，链路是这样的：Yerd 自带的 DNS 响应器把 `*.test` 解析到 127.0.0.1；它的反向代理按域名匹配到站点，把请求交给对应版本的 PHP-FPM；HTTPS 用的证书来自 Yerd 自己的本地 CA。整个过程都在一个守护进程里。

![三个客户端连接到同一个守护进程](./assets/yerd-arch.jpg)

几个我觉得值得单独说的设计：

**状态只有一个主人。** 守护进程 `yerdd` 持有全部状态，桌面应用、CLI、MCP server 都只是它的客户端，不重复实现逻辑。所以你在界面上点的和在命令行里敲的永远一致，不会出现「界面说 8.4、命令行说 8.3」这种事。

**全栈 Rust，不借外力。** 反向代理是基于 rustls 手写的，DNS 响应器是自己的，不依赖 OpenSSL、nginx、Homebrew 或 Valet。少一层依赖就少一处会坏的地方。

**特权被压到最小。** 唯一以 root 身份运行的 `yerd-helper` 是一次性二进制：每次调用只做一件经过校验的事，做完就退出。它不 shell out，不碰网络，参数是冻结的类型化契约（`install-ca`、`setcap`、`install-port-redirect` 这类），CA 安装还要校验 SHA-256 指纹。macOS 上还有个 `yerd-forward`，由 launchd 拉起来转发 80/443 到守护进程的高位端口，它明确拒绝以 root 运行。

**网络行为很安静。** 除了你主动要求下载的东西和更新检查，它不联网；更新只提示不自动装，下载都走你配置的企业代理。

顺便提一个官方口径不一致的地方：README、介绍页和架构图都写守护进程「低于 32 MB」，但官网首页的不同版本文案出现过约 8 MB、约 16 MB。营销页的数字更漂亮，文档口径更保守，真实占用得自己实测。

## 功能上它装了什么

按官方 README 和文档，v2.1.x 的能力大致是这些：

**PHP 与运行时。** PHP 8.2 到 8.5，7.4 / 8.0 / 8.1 作为可选的旧版本保留；每个站点可以固定自己的版本；每个版本有独立的 ini 设置、扩展管理、pcov 覆盖率，Xdebug 一个开关切。Node 按项目的 `.nvmrc` 选版本。Composer、Bun、pnpm、Laravel installer、WP-CLI、rustup、Go 都是按需安装的独立二进制，装到 Yerd 管的 PATH 上，不跟全局安装打架。

**原生服务。** MySQL、MariaDB、PostgreSQL、MongoDB、Redis（实际是 Valkey）、Meilisearch、S3 兼容存储、Laravel Reverb，都作为原生进程由守护进程监管，随守护进程启动。可以建库、备份，危险迁移前还能打快照。

![一排原生服务挂在同一个守护进程上](./assets/yerd-services.jpg)

**Insights。** 这是 2.1.1 的重头戏：每个请求的延迟、吞吐、时间花在哪儿，还会自动标出 N+1 查询；dump、query、日志实时流到一个独立窗口，靠一个原生 PHP 扩展捕获，不用改代码。

**按需进程。** Vite、Horizon、队列 worker、调度器在站点第一次请求时才启动，空闲就停，日志自动轮转。不用再开一堆终端窗口挂着 `npm run dev`。

**邮件捕获与 Tinker。** 应用发出的每封邮件都被本机拦下来，在界面里就能看，一封都不会发到外网。Tinker 可以从界面或终端对任意 Laravel 站点跑片段。

**对外共享。** 通过 Cloudflare Tunnel、ngrok 或 zrok 一条命令生成公开链接，可以加密码；也可以开局域网访问，用手机看 `.test` 站点。

**路由与团队配置。** 任意本地端口可以反代成 `.test` 域名，支持路径前缀路由（嵌套前端控制器、SPA）和自定义响应头。`yerd init` 生成 `.yerd.toml` 提交进仓库，队友拿到同样的 PHP 版本、域名和进程配置。

**Laravel Rust / Laravel Go。** 这两个新框架的应用同样拿得到 `.test` 域名和 HTTPS，Yerd 会自己构建并管理它们的开发服务器。

### 配套的命令行长什么样

界面能点的，命令行都能敲，而且每条命令加 `--json` 就能拿到机器可读的结果，方便写脚本：

```bash
yerd use blog 8.4                                   # 把某个站点钉到 PHP 8.4
yerd domain add blog '*.blog.test'                  # 给站点加通配子域名
yerd proxy add reverb http://127.0.0.1:8080         # 本地端口反代成 reverb.test
yerd db create mysql blog                           # 建库
yerd db snapshot create mysql blog before-upgrade   # 危险迁移前打快照
yerd processes add blog vite "npm run dev"          # 站点首次请求时自动起 Vite
yerd tinker blog -e 'User::count()'                 # 对某个站点跑一段 Tinker
yerd tunnel share blog                              # 一条命令生成公开链接
yerd doctor                                         # 哪里坏了、怎么修
```

`yerd doctor` 这条值得单独提一下：它会告诉你环境哪里不对，并且把「安全的问题」直接修掉。`yerd status` 看当前在跑什么。前面说的端口被别的 Web 服务器占住、CA 没被浏览器信任这类坑，都是它先报出来。

## 内置 MCP：一个克制的设计

对现在天天用 AI 编码代理的人来说，这条可能比功能表更值得关注。

Yerd 内置了 MCP server，默认关闭，要在「设置 → Integrations and security → AI agents (MCP)」里打开。打开之后，Claude Code、Cursor、VS Code Copilot 之类的客户端就能直接操作你的本地环境：列站点、建站点、设 PHP 版本、装 PHP、建数据库、读捕获的邮件、查慢请求、重启进程。

Claude Code 的注册命令是：

```bash
claude mcp add --scope user yerd -- yerd mcp
```

![AI 代理与本地环境之间隔着一道权限护栏](./assets/yerd-mcp.jpg)

有意思的是它**故意不给破坏性工具**。代理能创建和配置，但不能删库、不能卸载 PHP 或服务、不能解绑站点、不能清空邮件和 dump 数据、不能开公网隧道；能启动和重启服务，但不能停；能打数据库快照，但不能恢复、删除或改名。代理规则的上游被限制在本机（localhost、127.0.0.0/8、::1）——官方给的理由很实在：一条指向远程服务器的代理规则，会让浏览器在一个系统已经信任的源上把站点的 cookie 和 token 交出去。

文档也坦率说明：这个开关是便利控制，不是安全边界。任何以你用户身份运行的程序本来就能通过 socket 跟守护进程说话，关掉它只是让代理发现不了工具。

## 和 Herd 摆在一起看

Yerd 官方对比表的数据来自各项目自己的文档（标注为 2026 年 12 月），我把它和第三方目录的信息对了一遍：

| | Yerd | Laravel Herd |
|---|---|---|
| 价格 | 免费，无付费层 | Basic 免费；Pro 99 美元/年；Teams 299 美元/年（10 席位） |
| 开源 | MIT | 闭源 |
| macOS | 仅 Apple Silicon | 支持（需 macOS 12+） |
| Linux | Debian / Ubuntu / Arch / Fedora | 暂不可用 |
| Windows | 计划中 | 支持 |
| 无容器运行 | 是 | 是 |
| 数据库、邮件捕获、dump 调试 | 免费 | Pro |
| 日常免提权 | 是 | 需管理员辅助服务 |
| 提交到仓库的项目配置 | `.yerd.toml` | `herd.yml` |
| 公开共享 | Cloudflare / ngrok / zrok | Expose |

表里「日常免提权」那一行是 Yerd 对 Herd 的描述，我没有独立验证；其余各行与第三方目录的口径一致。

Herd 的定价我没能直接核对官网——抓取时被 Cloudflare 拦了。99 美元/年这个数字来自多家第三方目录（均标注引自 herd.laravel.com，2026 年 10–11 月核对），并与 Yerd 自己的对比表一致，可以认为可靠。

Linux 那一行也需要说明：Yerd 的对比页说 Herd 官网表示 Linux 支持「在做但未就绪」，而几家第三方目录写的是「没有 Linux 计划」。两种说法都指向同一个事实——截至 2026 年 12 月，Herd 没有可用的 Linux 版。

Herd 仍然有它明显更强的地方：Windows 支持、Forge 和 Laravel Cloud 集成、Typesense、内置 SPX 性能分析，以及「Laravel 官方出品」这个背书。Yerd 官方自己在对比页里也列了这几条「选 Herd 更合适」的理由，没有回避。

### 从 Herd 或 Valet 搬过来

官方 FAQ 的说法是：项目本身不用改。Yerd 是按目录提供服务的，把同一个目录 park 进去，站点保留原来的 `.test` 名字；PHP 是它自己装的构建，把项目用到的版本装上就行。

真正会撞车的只有端口。同一台 Mac 上 Yerd 和 Herd 不能同时占用 80/443：要么先停掉 Herd 再给 Yerd 提权，要么先让 Yerd 跑在 8080/8443 上试用一段时间。

除了 Herd，Yerd 的对比表还列了 Lerd（免费、MIT，但 macOS 上要 Podman VM）、Flock（免费、AGPL-3.0）、EnvKit（免费、闭源）。这几家我这次没有深入核对，感兴趣的可以自己去翻。

## 几个要提前知道的短板

**没有 Windows 版。** 路线图里有，但现在没有。

**不支持 Intel Mac。** 只有 Apple Silicon 构建。

**项目很新。** 建库半年，15 个 open issue，文档还在补。官方自己的对比页和 CLI 文档就有没跟上代码的地方。

**中文支持要打个问号。** README 写应用和 CLI 支持简体中文，源码里也确实有 `crates/yerd-i18n/locales/zh` 目录、15 个 `.ftl` 文件齐全；但官方 CLI 文档目前只列了英、法、西、荷、德五种语言，i18n crate 的文档也只描述了这五种。中文到底覆盖到什么程度，需要自己装一遍看界面。

**Linux 上有 glibc 门槛。** Headless 安装要求 glibc 2.34+，数据库和搜索引擎还需要 2.38+。

**headless 升级要补一步。** Linux 的端口授权是给 `yerdd` 二进制加 `cap_net_bind_service`，升级替换二进制后能力就失效了。用 deb/rpm/Arch 包安装的会自动重设；headless 安装走 `yerd update` 不带 root，更新后得手动重跑一次 `sudo ~/.yerd/bin/yerd elevate ports`，否则服务会退回 8080/8443。

**没有容器。** 这既是优点也是代价：轻快、原生，但如果你需要团队环境完全一致、或者依赖自定义 Linux 内核模块，Docker / DDEV 那条路更合适。

## 我的判断

如果你在 Linux 上写 PHP 或 Laravel，Yerd 值得现在就去试——它填的是 Herd 长期空着的那块，而且不用付订阅。

如果你主要烦恼是「本地环境太重」，又不想为数据库、邮件捕获、dump 调试付钱，Yerd 的免费完整度是眼下最划算的。

如果你想让 AI 代理帮你搭本地环境、查慢查询，它那个「只给非破坏性工具」的 MCP 设计，比我见过的大多数同类工具想得更清楚。

但如果你是 Windows 用户、Intel Mac、或者团队要求环境可复现，那现在就别折腾——等 Windows 版，或者继续用容器。

最后重复一次：以上都是基于官方文档和源码结构的分析，我没有真的装一遍跑一遍。它到底顺不顺手、32 MB 是不是真的、中文界面全不全，这些问题的答案在你自己的机器上。

## 参考资料

- 官网：https://yerd.app/
- 介绍：https://yerd.app/guide/introduction
- 快速开始：https://yerd.app/guide/getting-started
- 提权与权限：https://yerd.app/guide/elevation
- AI 代理（MCP）：https://yerd.app/guide/ai-agents
- CLI 语言设置：https://yerd.app/reference/cli/language
- 与 Herd 的对比：https://yerd.app/vs/laravel-herd
- GitHub 仓库：https://github.com/forjedio/yerd
- Releases：https://github.com/forjedio/yerd/releases
- v1（Go 版，命令配置不通用）：https://github.com/LumoSolutions/yerd
- Product Hunt 上线页：https://www.producthunt.com/p/yerd/yerd
- Herd 定价（第三方目录，引自 herd.laravel.com）：https://appbreakup.com/apps/laravel-herd 、 https://techyorker.com/products/laravel-herd/pricing
