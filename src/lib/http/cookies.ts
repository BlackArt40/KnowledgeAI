// ---------------------------------------------------------------------------
// Cookie 读取单源（proxy / guard / 路由 / workspace store 共用）。
//
// 旧实现有三套：guard.ts 的 readCookie、proxy.ts / auth 路由各自 inline split、
// workspace/store.ts 的正则。口径差异：`.split("=")[1]` 遇到值里含 `=`（base64
// padding 等）会被截断。这里统一为：拆 `;`、逐项 trim、按**第一个** `=` 切分。
// ---------------------------------------------------------------------------

/** 从 Cookie 头读取指定名称的值；不存在或为空串返回 null。 */
export function readCookie(
  cookieHeader: string | null | undefined,
  name: string
): string | null {
  if (!cookieHeader) return null;
  const prefix = `${name}=`;
  for (const part of cookieHeader.split(";")) {
    const item = part.trim();
    if (!item.startsWith(prefix)) continue;
    const value = item.slice(prefix.length).trim();
    return value || null;
  }
  return null;
}

/** 从 Request 读取 cookie（取第一个匹配项，与浏览器重复 cookie 语义一致）。 */
export function readRequestCookie(req: Request, name: string): string | null {
  return readCookie(req.headers.get("cookie"), name);
}
