// ---------------------------------------------------------------------------
// 非终态文档的退避回源。
//
// KB 详情页每次 GET 都会对内存里 queued/parsing/chunking/vectorizing 的文档各回源
// 一次（`/api/knowledge-base/[id]`），而前端还有 3s 轮询兜底。2026-12-04 实测单次
// 回源 ≈8.4ms（doc + 所属 KB 两条 SQL）：一个卡在处理中的文档等于每 3 秒一次额外
// 查询，随处理中文档数线性放大。
//
// 这里做两件事：
//   1. 退避窗口：同一文档在上一次回源后的窗口内不再查库，窗口 1s 起、每次翻倍、
//      上限 10s（状态推进最多晚 10s 被本进程看到；SSE 仍会实时推送）。
//   2. in-flight 去重：并发请求（多标签页、轮询+手动刷新）共用同一个查询。
// ---------------------------------------------------------------------------
import { loadDocFromDb } from "@/lib/db/hydrate/load";
import { deleteGlobalSlot, getGlobalSlot, setGlobalSlot } from "@/lib/db/global-slot";

interface RefreshEntry {
  /** 上次发起回源的时间戳（ms）。 */
  at: number;
  /** 当前退避窗口（ms）。 */
  delay: number;
  /** 进行中的查询；非空时后续调用直接复用。 */
  inflight: Promise<boolean> | null;
}

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 10_000;
/** 超过这个量级就顺手清掉早已终止的文档，避免长跑进程无界增长。 */
const MAX_ENTRIES = 500;

function entries(): Map<string, RefreshEntry> {
  let map = getGlobalSlot<Map<string, RefreshEntry>>("__KAI_DOC_REFRESH__");
  if (!map) {
    map = new Map();
    setGlobalSlot("__KAI_DOC_REFRESH__", map);
  }
  return map;
}

/** 测试/清理钩子：清空退避表。 */
export function resetDocRefreshThrottle(): void {
  deleteGlobalSlot("__KAI_DOC_REFRESH__");
}

/** 对内存中的非终态文档做退避回源；已被跳过或复用的文档不计入查询。 */
export async function refreshDocsWithBackoff(docIds: string[]): Promise<void> {
  const map = entries();
  const now = Date.now();
  const tasks: Promise<boolean>[] = [];

  for (const id of new Set(docIds)) {
    const cur = map.get(id);
    if (cur?.inflight) {
      tasks.push(cur.inflight);
      continue;
    }
    if (cur && now - cur.at < cur.delay) continue;

    const delay = cur ? Math.min(cur.delay * 2, MAX_DELAY_MS) : BASE_DELAY_MS;
    const task = loadDocFromDb(id).finally(() => {
      const entry = map.get(id);
      if (entry) entry.inflight = null;
    });
    map.set(id, { at: now, delay, inflight: task });
    tasks.push(task);
  }

  prune(map, now);
  await Promise.allSettled(tasks);
}

function prune(map: Map<string, RefreshEntry>, now: number): void {
  if (map.size <= MAX_ENTRIES) return;
  for (const [id, entry] of map) {
    if (!entry.inflight && now - entry.at > MAX_DELAY_MS * 6) map.delete(id);
  }
}
