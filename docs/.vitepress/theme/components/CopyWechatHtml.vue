<template>
  <div class="tk-article-share">
    <button
      class="tk-article-share__button flx-center"
      :class="{ copied: state === 'copied', error: state === 'error' }"
      aria-label="复制 Markdown 源码"
      aria-live="polite"
      @click="copyMarkdown"
    >
      <span style="margin-right: 4px; font-size: 14px">{{ icon }}</span>
      {{ label }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import { useData, withBase } from "vitepress";

type State = "idle" | "loading" | "copied" | "error";

const { page } = useData();
const state = ref<State>("idle");

const icon = computed(() => {
  if (state.value === "copied") return "👍";
  if (state.value === "error") return "❌";
  if (state.value === "loading") return "⏳";
  return "📋";
});

const label = computed(() => {
  if (state.value === "copied") return "复制成功！";
  if (state.value === "error") return "复制失败";
  if (state.value === "loading") return "读取中…";
  return "复制 Markdown";
});

function setState(s: State, duration = 2000) {
  state.value = s;
  if (s !== "loading") setTimeout(() => (state.value = "idle"), duration);
}

function encodePath(path: string) {
  return path.split("/").map(encodeURIComponent).join("/");
}

async function copyMarkdown() {
  if (state.value === "loading") return;
  const relativePath = page.value.relativePath;
  if (!relativePath) {
    setState("error");
    return;
  }
  setState("loading");
  try {
    // page.relativePath 形如 "posts/foo.md"，与 buildEnd 复制到产物中的源文件路径一致
    const srcPath = withBase("/" + encodePath(relativePath));
    const res = await fetch(srcPath);
    if (!res.ok) throw new Error(`${res.status}`);
    const md = await res.text();
    await navigator.clipboard.writeText(md);
    setState("copied");
  } catch {
    setState("error");
  }
}
</script>
