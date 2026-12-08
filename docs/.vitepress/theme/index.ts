import Teek from "vitepress-theme-teek";
import "vitepress-theme-teek/index.css";
import { initComponent } from "vitepress-plugin-legend/component";
// 导入 CSS
import "vitepress-plugin-legend/dist/index.css";
import { h } from "vue";
import CopyWechatHtml from "./components/CopyWechatHtml.vue";

export default {
  extends: Teek,
  Layout() {
    return h(Teek.Layout, null, {
      "teek-article-share-before": () => h(CopyWechatHtml),
    });
  },
  enhanceApp(ctx) {
    initComponent(ctx.app);
  },
};
