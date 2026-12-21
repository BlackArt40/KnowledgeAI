// ---------------------------------------------------------------------------
// Typed access to process-global slots owned by the in-memory stores.
//
// The stores register themselves on `globalThis` (keys like __KAI_*_STORE__)
// so web, proxy bundle and worker share one instance per process. `globalThis`
// has no index signature for those slots; keep the widening in this one helper
// instead of scattering `globalThis as unknown as { ... }` across persist and
// hydrate modules.
// ---------------------------------------------------------------------------

export function getGlobalSlot<T>(key: string): T | undefined {
  return (globalThis as Record<string, unknown>)[key] as T | undefined;
}

export function setGlobalSlot<T>(key: string, value: T): void {
  (globalThis as Record<string, unknown>)[key] = value;
}

export function deleteGlobalSlot(key: string): void {
  delete (globalThis as Record<string, unknown>)[key];
}
