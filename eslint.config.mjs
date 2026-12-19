import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // 生成物 / 工具目录（P6-3: .claude worktrees 内含构建产物，曾导致 lint 误扫数万行）
    ".claude/**",
    ".zcode/**",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
    ".playwright/**",
    // P7-1: vendored swagger-ui assets (minified third-party bundle copied
    // from node_modules by scripts/tools/copy-swagger-ui.mjs)
    "public/vendor/**",
    // 单镜像部署：Vue 构建产物在 build 时复制到 public/assets（minified）。
    "public/assets/**",
    // V0 (Vue 3 重写): frontend/ 有独立 eslint flat config + vue-tsc 门禁，
    // 根 ESLint（next 规则集）不适用，避免 Vue SFC 误报
    "frontend/**",
    // P7-2: standalone integration products (VS Code extension uses CommonJS
    // require - VS Code host API; Chrome extension + widget are plain JS).
    "integrations/**",
    // P0-7: vitepress build artifacts (generated .vue files) - local `pnpm
    // lint` used to fail with 1000+ errors from this dir on a clean checkout.
    ".vitepress/**",
  ]),
  // Unused-vars policy: keep the warn level but exempt the repo's `_`-prefix
  // convention (e.g. `_redisUrl` params kept for API stability) and
  // rest-sibling field stripping (`const { tokenHash: _t, ...rest } = bot`).
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
    },
  },
  // P1-6: workspace 包（packages/shared）必须走 `@kai/shared/*` 别名，
  // 禁止相对路径穿透到 packages/shared/src（历史上 orchestrator 与 5 个测试
  // 用过 `../../../packages/shared/src/...`，构建/移动目录时脆弱）。
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/packages/shared/**"],
              message: "Import from the @kai/shared/* alias instead of crossing into packages/shared by relative path.",
            },
          ],
        },
      ],
    },
  },
  // Manual smoke scripts + seed use @ts-nocheck (per AGENTS.md convention).
  // These are standalone tsx/node scripts, not app code, so relax
  // type-strictness rules. (*.mjs smoke suites get the same relaxation as
  // their .ts siblings - they are equally standalone, run only by hand.)
  {
    files: ["scripts/**/*.ts", "scripts/**/*.tsx", "scripts/**/*.mjs", "prisma/seed.ts"],
    rules: {
      "@typescript-eslint/ban-ts-comment": "off",
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-expressions": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
]);

export default eslintConfig;
