import { defineConfig } from "vitepress";
import { emitMarkdownSources } from "./copyMarkdownSources.mts";
import { teekConfig } from "./teekConfig.mts";

const descriptionTxt = "wxvirus blog and note";

export default defineConfig({
  extends: teekConfig,
  lang: "zh-CN",
  title: "无解的博客",
  description: descriptionTxt,
  base: "/",
  head: [
    ["link", { rel: "icon", href: "/favicon.ico" }],
    ["meta", { name: "author", content: "wxvirus" }],
    ["meta", { property: "og:description", descriptionTxt }],
    ["meta", { name: "description", descriptionTxt }],
    ["meta", { name: "keywords", descriptionTxt }],
  ],
  markdown: {
    languageAlias: {
      flow: "bash",
      conf: "ini",
      m: "objc",
      纯文本: "bash",
    },
    // 开启行号
    lineNumbers: true,
    image: {
      // 默认禁用；设置为 true 可为所有图片启用懒加载。
      lazyLoading: true,
    },
    // 更改容器默认值标题
    container: {
      tipLabel: "提示",
      warningLabel: "警告",
      dangerLabel: "危险",
      infoLabel: "信息",
      detailsLabel: "详细信息",
    },
  },
  themeConfig: {
    logo: "/logo.png",
    nav: [
      { text: "首页", link: "/" },
      {
        text: "AI",
        link: "/ai/tools/ccdesktop",
        activeMatch: "/ai/",
      },
      {
        text: "Python",
        items: [
          {
            text: "基础",
            link: "/python/base/",
          },
        ],
      },
      {
        text: "算法",
        link: "/algo/",
        activeMatch: "/algo/",
      },
      {
        text: "技术栈学习笔记",
        items: [
          { text: "Go语言", link: "/go/" },
          { text: "运维技术", link: "/views/deploy/" },
          { text: "Rust语言", link: "/views/rust/" },
          { text: "Java技术", link: "/views/java/" },
          { text: "Redis", link: "/views/redis/" },
          { text: "RabbitMQ", link: "/views/rabbitmq/" },
          { text: "消息队列", link: "/queue/" },
          { text: "Vue3", link: "/views/vue3/" },
          { text: "React", link: "/views/react/" },
          { text: "AdonisJS", link: "/views/adonisjs/" },
          { text: "网络编程", link: "/views/socket/" },
          { text: "WebChat项目学习", link: "/webchat/" },
          { text: "Java 深度学习", link: "/java/" },
          { text: "PHP/Laravel", link: "/php/" },
        ],
      },
      {
        text: "Linux",
        items: [
          { text: "Linux基础", link: "/linux/" },
          { text: "Linux C Core", link: "/linux/c-core/" },
          { text: "Linux PHP多进程", link: "/linux/process/" },
        ],
      },
      { text: "随笔", link: "/posts/" },
      { text: "面试", link: "/interview/" },
      {
        text: "功能页",
        items: [
          { text: "归档页", link: "/archives" },
          { text: "分类页", link: "/categories" },
          { text: "标签页", link: "/tags" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/sword-demon" }],
    search: {
      provider: "local",
    },
  },
  buildEnd(siteConfig) {
    // 「复制 Markdown」按钮在运行时按页面相对路径 fetch 源文件，需随产物一起发布
    const copied = emitMarkdownSources(siteConfig.srcDir, siteConfig.outDir);
    siteConfig.logger.info(`copied ${copied} markdown source files to outDir`);
  },
});
