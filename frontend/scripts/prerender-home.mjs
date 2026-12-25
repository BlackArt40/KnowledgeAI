// 构建期首页预渲染（V5，SEO 保线）：用 Vite SSR 构建（仅含 HomeView 的最小
// 应用）+ @vue/server-renderer renderToString，把营销首页的静态 HTML 注入
// dist/home.html。生产单镜像由 Next 对 `/` rewrite 到 home.html。
// 浏览器端挂载仍走 createApp 客户端接管（挂载时替换容器 DOM，非 hydration），
// 因此 home.html 必须同时预置 HomeView 懒加载 chunk 的 CSS 与 JS 预加载链接——
// 否则刷新 `/` 时首屏会先画出缺样式的裸 HTML（FOUC），等懒加载 chunk 到位才跳样式。
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(here, "..");
const distDir = join(root, "dist");

if (!existsSync(join(distDir, "index.html"))) {
  console.error("[prerender-home] dist/index.html 不存在——先执行 vite build");
  process.exit(1);
}

// 1) SSR 构建：入口只挂 HomeView（i18n 插件注入共享语言包单例）。
//    继承项目 vite.config.ts（获得 @/@shared alias 与 vue 插件），仅覆盖 build。
//    产物放 node_modules/.kai-prerender——SSR bundle 外部化 vue/i18next 等裸导入，
//    只有放进 node_modules 树内才能被 Node 的解析链找到（临时目录不行）。
const outDir = join(root, "node_modules/.kai-prerender");
rmSync(outDir, { recursive: true, force: true });
try {
  await build({
    root,
    // 继承项目 vite.config.ts（获得 @/@shared alias 与 vue 插件），仅覆盖 build
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "warn",
    build: {
      ssr: resolve(root, "src/prerender/home-entry.ts"),
      outDir,
      rollupOptions: {
        output: { format: "esm", entryFileNames: "home-entry.mjs" },
      },
    },
  });

  // 2) 渲染
  const { renderHome } = await import(`file://${join(outDir, "home-entry.mjs")}`);
  const appHtml = await renderHome();

  // 3) 从 client manifest（vite build --manifest）收集 HomeView 懒加载 chunk
  //    及其静态 import 链的 CSS 与 JS。HomeView 的 scoped CSS 在独立的
  //    HomeView-*.css 中，模板 index.html 只引了入口 index-*.css；不预置这些
  //    链接会让 home.html 先以裸 HTML 绘制（FOUC）再跳样式。
  const manifestPath = join(distDir, ".vite", "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`[prerender-home] 缺少 client manifest：${manifestPath}（请确认 vite build 带 --manifest）`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const homeKey = Object.keys(manifest).find(
    (k) => k === "src/views/HomeView.vue" || k.endsWith("/views/HomeView.vue")
  );
  if (!homeKey) {
    throw new Error("[prerender-home] client manifest 中未找到 HomeView.vue 条目");
  }
  const cssFiles = [];
  const jsFiles = [];
  const visited = new Set();
  const walk = (key) => {
    if (!key || visited.has(key) || !manifest[key]) return;
    visited.add(key);
    for (const imp of manifest[key].imports || []) walk(imp); // 依赖在前
    for (const c of manifest[key].css || []) if (!cssFiles.includes(c)) cssFiles.push(c);
    const f = manifest[key].file;
    if (f && f.endsWith(".js") && !jsFiles.includes(f)) jsFiles.push(f);
  };
  walk(homeKey);

  // 4) 注入：以 dist/index.html 为模板，在 </head> 前补上首页 CSS 与 modulepreload
  //    （追加在入口 CSS 之后，与 Vite 运行时动态注入 CSS 的顺序一致），再替换
  //    <div id="app"></div> 的内容；浏览器端应用照常启动并接管交互。
  const template = readFileSync(join(distDir, "index.html"), "utf8");
  const marker = '<div id="app"></div>';
  if (!template.includes(marker)) {
    console.error("[prerender-home] 模板中未找到 <div id=\"app\"></div>，跳过预渲染");
    process.exit(1);
  }
  const extraTags = [
    ...cssFiles
      .filter((c) => !template.includes(`href="/${c}"`))
      .map((c) => `<link rel="stylesheet" crossorigin href="/${c}">`),
    ...jsFiles
      .filter((f) => !template.includes(`href="/${f}"`))
      .map((f) => `<link rel="modulepreload" crossorigin href="/${f}">`),
  ];
  const withHead = template.replace("</head>", `${extraTags.join("")}</head>`);
  writeFileSync(join(distDir, "home.html"), withHead.replace(marker, `<div id="app">${appHtml}</div>`));
  console.log(
    `[prerender-home] dist/home.html 生成完成（SEO 静态首页；预置 ${cssFiles.length} 个 CSS 链接）`
  );
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
