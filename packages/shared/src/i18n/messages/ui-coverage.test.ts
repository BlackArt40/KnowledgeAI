// 守卫：i18n UI 文案覆盖（原 scripts/smoke/test-i18n-coverage.ts 迁入单测）。
//   - zh-CN 每个键都有独立 en 译文（语言名键除外）；
//   - en.json 无孤儿键；
//   - frontend/src 下无非 t() 包裹的残留中文字面量（注释/测试/语言包/API 除外）；
//   - t() 调用点存在（提取确实发生过）。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Messages = Record<string, unknown>;
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../../../..");
const FRONTEND_ROOT = join(ROOT, "frontend/src");

function load(file: string): Messages {
  return JSON.parse(readFileSync(join(HERE, file), "utf8")) as Messages;
}

const ZH = load("zh-CN.json");
const EN = load("en.json");

function collectKeys(obj: unknown, prefix = ""): string[] {
  if (!obj || typeof obj !== "object") return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === "object") out.push(...collectKeys(v, key));
    else out.push(key);
  }
  return out;
}

function getVal(obj: unknown, key: string): Json | undefined {
  return key.split(".").reduce<unknown>((o, p) => {
    return o && typeof o === "object" ? (o as Record<string, unknown>)[p] : undefined;
  }, obj) as Json | undefined;
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name.startsWith(".")) continue;
    if (statSync(p).isDirectory()) {
      if (p.includes("i18n/messages")) continue;
      if (p.includes("/api")) continue; // server API error messages are out of UI scope
      out.push(...collectSourceFiles(p));
    } else if (/\.(tsx|ts|vue)$/.test(name)) {
      if (/\.test\.(ts|tsx)$/.test(name)) continue;
      out.push(p);
    }
  }
  return out;
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

function scanResidualChinese(): { offenders: string[]; tCallSites: number } {
  const offenders: string[] = [];
  let tCallSites = 0;
  for (const f of collectSourceFiles(FRONTEND_ROOT)) {
    const src = readFileSync(f, "utf8");
    const metaStart = src.indexOf("generateMetadata");
    let clean = stripComments(src);
    if (metaStart !== -1) {
      const open = src.indexOf("{", metaStart);
      if (open !== -1) {
        let depth = 0;
        let end = open;
        for (let i = open; i < src.length; i++) {
          if (src[i] === "{") depth++;
          else if (src[i] === "}") {
            depth--;
            if (depth === 0) {
              end = i + 1;
              break;
            }
          }
        }
        clean = clean.slice(0, metaStart) + " ".repeat(end - metaStart) + clean.slice(end);
      }
    }
    tCallSites += (clean.match(/t\("([^"]+)"\)/g) ?? []).length;
    for (const line of clean.split("\n")) {
      const noTemplates = line.replace(/`[^`]*`/g, "");
      for (const m of noTemplates.matchAll(/"([^"\n<>]*[\u4e00-\u9fff][^"\n<>]*)"/g)) {
        const lit = m[1];
        const before = noTemplates.slice(Math.max(0, m.index - 40), m.index);
        if (/t\($/.test(before.replace(/\s/g, ""))) continue;
        if (lit.length > 0 && /[\u4e00-\u9fff]/.test(lit)) {
          offenders.push(`${f}: "${lit.slice(0, 60)}"`);
        }
      }
      for (const m of line.matchAll(/>([^<>{}]{0,120}[\u4e00-\u9fff][^<>{}]{0,120})</g)) {
        const txt = m[1].trim();
        if (txt) offenders.push(`${f}: text> ${txt.slice(0, 60)}`);
      }
      for (const m of line.matchAll(/`([^`\n]*[\u4e00-\u9fff][^`\n]*)`/g)) {
        offenders.push(`${f}: tmpl> ${m[1].slice(0, 60)}`);
      }
      const stripped = line
        .replace(/`[^`]*`/g, "")
        .replace(/"[^"]*"/g, "")
        .replace(/'[^']*'/g, "")
        .replace(/\/\/.*$/, "");
      if (/[\u4e00-\u9fff]/.test(stripped)) {
        offenders.push(`${f}: raw> ${stripped.trim().slice(0, 60)}`);
      }
    }
  }
  return { offenders, tCallSites };
}

describe("i18n UI coverage", () => {
  it("every zh key has a distinct en translation (language-name keys excluded)", () => {
    const exempt = ["common.chinese", "common.english", "page.settings.languageChinese"];
    const missingEn = collectKeys(ZH).filter((k) => {
      const enVal = getVal(EN, k);
      return enVal === undefined || (enVal === getVal(ZH, k) && !exempt.includes(k));
    });
    expect(missingEn).toEqual([]);
  });

  it("has no orphan keys in en.json", () => {
    const orphans = collectKeys(EN).filter((k) => getVal(ZH, k) === undefined);
    expect(orphans).toEqual([]);
  });

  it("has no residual hardcoded Chinese UI strings and plenty of t() call sites", () => {
    const { offenders, tCallSites } = scanResidualChinese();
    expect(offenders).toEqual([]);
    expect(tCallSites).toBeGreaterThan(300);
  });
});
