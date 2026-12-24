// ---------------------------------------------------------------------------
// Theme engine: three-mode theme (system / light / dark) + high contrast.
//
// Storage keys (shared with the pre-hydration inline script in index.html):
//   - `kai-theme`  -> "system" | "light" | "dark"  (missing = system)
//   - `kai-hc`     -> "1" when high contrast is on
// The `.dark` / `.high-contrast` classes live on <html>; the brand color is
// applied separately via CSS variables (see brand-colors.ts).
// All functions are SSR-safe (no-op without a DOM).
// ---------------------------------------------------------------------------

export type ThemeMode = "system" | "light" | "dark";

const THEME_KEY = "kai-theme";
const HC_KEY = "kai-hc";
const NO_TRANSITION_CLASS = "theme-no-transition";

let switchSeq = 0;

export function getStoredTheme(): ThemeMode {
  if (typeof window === "undefined") return "system";
  try {
    const t = window.localStorage.getItem(THEME_KEY);
    return t === "light" || t === "dark" || t === "system" ? t : "system";
  } catch {
    return "system";
  }
}

function setStoredTheme(mode: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_KEY, mode);
  } catch {
    /* storage unavailable (private mode) - theme still applies this session */
  }
}

/** Does the OS currently prefer dark? */
function systemPrefersDark(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Resolve the effective mode: "system" follows the OS preference. */
export function resolveMode(mode: ThemeMode): "light" | "dark" {
  return mode === "system" ? (systemPrefersDark() ? "dark" : "light") : mode;
}

/**
 * 在同一帧内原子提交类切换：
 * 1) 先加 theme-no-transition 禁用所有元素级 transition（否则 body/框架先变、
 *    按钮/卡片各自 160/240ms 过渡，画面不同步且整页重绘卡顿）；
 * 2) 同步切换类，整页一次样式计算 + 一次绘制完成（与切换语言一样即时）；
 * 3) 两帧后恢复过渡（此时新配色已绘制，不会出现中间态）。
 * 不用 View Transitions：整页快照本身会阻塞主线程 ~100ms，反而更卡。
 */
function commitClassAtomically(commit: () => void): void {
  const root = document.documentElement;
  root.classList.add(NO_TRANSITION_CLASS);
  commit();
  const seq = ++switchSeq;
  const restore = () => {
    if (seq !== switchSeq) return;
    root.classList.remove(NO_TRANSITION_CLASS);
  };
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(restore);
    });
  } else {
    window.setTimeout(restore, 32);
  }
}

/** Apply a theme mode to <html> and persist it (atomic, no cross-fade). */
export function applyTheme(mode: ThemeMode, opts: { persist?: boolean } = {}): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const dark = resolveMode(mode) === "dark";
  if (opts.persist !== false) setStoredTheme(mode);
  if (root.classList.contains("dark") === dark) return;
  commitClassAtomically(() => root.classList.toggle("dark", dark));
}

/** High contrast mode: `html.high-contrast` + persisted flag. */
export function getHighContrast(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(HC_KEY) === "1";
  } catch {
    return false;
  }
}

export function applyHighContrast(on: boolean, opts: { persist?: boolean } = {}): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (opts.persist !== false) {
    try {
      window.localStorage.setItem(HC_KEY, on ? "1" : "0");
    } catch {
      /* ignore */
    }
  }
  if (root.classList.contains("high-contrast") === on) return;
  commitClassAtomically(() => root.classList.toggle("high-contrast", on));
}

/** Subscribe to OS theme changes; only relevant while in "system" mode. */
export function subscribeSystemTheme(fn: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = () => fn();
  mq.addEventListener("change", handler);
  return () => mq.removeEventListener("change", handler);
}
