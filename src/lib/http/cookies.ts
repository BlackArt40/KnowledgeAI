// ---------------------------------------------------------------------------
// Cookie 读取单源（proxy / guard / 路由 / workspace store 共用）。
//
// 读取口径：拆 `;`、逐项 trim、按**第一个** `=` 切分（值里可能含 `=`，
// 例如 base64 padding，不能按 `.split("=")[1]` 截断）。所有模块共用这一份实现。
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
