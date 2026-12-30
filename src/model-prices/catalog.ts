import { z } from "zod";
import { untilAborted } from "../core";
import type { CatalogModel, CatalogSnapshot, ModelCatalog } from "../plugins";

const rate = z
  .number()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER / 1_000_000);
const text = z
  .string()
  .min(1)
  .max(1_024)
  .refine((value) => !value.includes("\0"));
const model = z.object({
  provider: text,
  listing: text,
  id: text,
  label: text,
  status: text.nullable(),
  contextTokens: z.int().positive().nullable(),
  tools: z.boolean(),
  usdPerMillionTokens: z
    .object({
      input: rate,
      output: rate,
      cacheRead: rate.optional(),
      cacheWrite: rate.optional(),
    })
    .nullable(),
});

function snapshot(rows: readonly CatalogModel[]): CatalogSnapshot {
  if (!Array.isArray(rows) || rows.length > 100_000)
    throw new Error("The model catalog must return at most 100,000 models.");
  const providers = new Map<string, Map<string, CatalogModel>>();
  for (const row of rows) {
    const parsed = model.safeParse(row);
    if (!parsed.success) continue;
    const entry = parsed.data;
    const listings = providers.get(entry.provider) ?? new Map<string, CatalogModel>();
    if (entry.usdPerMillionTokens) Object.freeze(entry.usdPerMillionTokens);
    listings.set(entry.listing, Object.freeze(entry));
    providers.set(entry.provider, listings);
  }
  if (!providers.size) throw new Error("The model catalog returned no usable models.");
  return providers;
}

/* Why: The daily suggestions and six-hour prices can run in adjacent job ticks. Keep a
 * successful refresh briefly for that overlap, but never retain an error or a removed source. */
export function createSharedCatalog(
  source: () => ModelCatalog | undefined | Promise<ModelCatalog | undefined>,
  {
    now = Date.now,
    timeoutMs = 30_000,
    shareMs = 60_000,
    shutdown,
  }: {
    now?: () => number;
    timeoutMs?: number;
    shareMs?: number;
    shutdown?: AbortSignal;
  } = {},
): () => Promise<CatalogSnapshot> {
  let recent: { source: ModelCatalog; until: number; data: CatalogSnapshot } | undefined;
  let pending: Promise<CatalogSnapshot> | undefined;
  async function read() {
    shutdown?.throwIfAborted();
    const current = await source();
    if (!current) {
      recent = undefined;
      throw new Error(
        "Install or enable a model catalog under Workspace › Plugins to refresh models and prices.",
      );
    }
    if (current === recent?.source && now() < recent.until) return recent.data;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout;
    const data = snapshot(await untilAborted(signal, () => current.read(signal)));
    recent = { source: current, until: now() + shareMs, data };
    return data;
  }
  return () =>
    (pending ??= read().finally(() => {
      pending = undefined;
    }));
}
