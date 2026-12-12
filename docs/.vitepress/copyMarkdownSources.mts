import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

/** 不参与复制的目录：主题/缓存/产物目录里不会有页面源文件 */
const IGNORED_DIRS = new Set([".vitepress", "node_modules", "dist"]);

function collectMarkdownFiles(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) collectMarkdownFiles(join(dir, entry.name), files);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) files.push(join(dir, entry.name));
  }
  return files;
}

/**
 * 把 Markdown 源文件按相对路径复制进构建产物，供文章页的「复制 Markdown」按钮读取。
 * 同时写入 .nojekyll：GitHub Pages 的分支型部署默认经过 Jekyll，会忽略/转换 .md 文件。
 */
export function emitMarkdownSources(srcDir: string, outDir: string): number {
  const files = collectMarkdownFiles(srcDir);
  for (const source of files) {
    const target = join(outDir, relative(srcDir, source));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  writeFileSync(join(outDir, ".nojekyll"), "");
  return files.length;
}
