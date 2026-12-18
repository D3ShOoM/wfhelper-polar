import { get, writable } from "svelte/store";

import { normalizeDucats } from "../../config/shared/numeric.js";
import { WFM_HEADERS } from "../../config/shared/wfm.js";
import { withAbortTimeout } from "../../config/shared/fetchWithTimeout.js";
import type { DucatPart } from "../lib/wfm/ducatDeals.js";
import {
  clearOrderBookCache,
  fetchItemOrderBookBySlug,
  type OrderBookEntry,
} from "../lib/wfm/orderBook.js";
import { loadQueueMarketData } from "../lib/tradeWorkbench/queueModel.js";
import { log } from "../lib/log.js";
import type { ItemDbLookup, WfmItemsLookup } from "../types/ipc.js";

/** A scanned book this old is fetched again when the tab opens. */
const DUCAT_BOOK_STALE_MS = 10 * 60 * 1000;
const ITEMS_TIMEOUT_MS = 20_000;

export interface DucatBook {
  sell: readonly OrderBookEntry[];
  loadedAt: number;
}

export interface DucatScanState {
  /** Null until the part list is known. */
  parts: DucatPart[] | null;
  partsFailed: boolean;
  books: Record<string, DucatBook>;
  scanning: boolean;
  done: number;
  total: number;
  /** Parts whose book failed in the latest scan. */
  failed: number;
}

const initial: DucatScanState = {
  parts: null,
  partsFailed: false,
  books: {},
  scanning: false,
  done: 0,
  total: 0,
  failed: 0,
};

// Module state outlives the tab, so switching sub-tabs keeps a running scan
// and its results.
export const ducatScan = writable<DucatScanState>(initial);

let generation = 0;
let partsRequest: Promise<void> | null = null;

/** Ducat values straight from warframe.market, so a part the bundled item
 *  database doesn't know yet still counts. */
async function fetchMarketDucats(): Promise<Map<string, number>> {
  return withAbortTimeout(ITEMS_TIMEOUT_MS, async (signal) => {
    const response = await fetch("https://api.warframe.market/v2/items", {
      headers: WFM_HEADERS,
      signal,
    });
    if (!response.ok) throw new Error(`v2/items ${response.status}`);
    const body = (await response.json()) as { data?: unknown };
    const out = new Map<string, number>();
    if (!Array.isArray(body.data)) return out;
    for (const raw of body.data) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { slug?: unknown; ducats?: unknown };
      const ducats = normalizeDucats(item.ducats);
      if (typeof item.slug === "string" && ducats != null && ducats > 0) {
        out.set(item.slug, ducats);
      }
    }
    return out;
  });
}

/** Tradable prime parts with a ducat value; sets go to no kiosk. */
function buildDucatParts(
  lookup: WfmItemsLookup,
  db: ItemDbLookup,
  marketDucats: ReadonlyMap<string, number>,
): DucatPart[] {
  const bySlug = new Map<string, DucatPart>();
  for (const entry of Object.values(lookup)) {
    const slug = entry.url_name;
    if (!slug || bySlug.has(slug) || slug.endsWith("_set")) continue;
    const ducats =
      marketDucats.get(slug) ?? (entry.gameRef ? normalizeDucats(db[entry.gameRef]?.ducats) : null);
    if (ducats == null || ducats <= 0) continue;
    bySlug.set(slug, { slug, name: entry.item_name || slug, ducats });
  }
  return [...bySlug.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Loads the part list once; a failure is retried on the next call. */
export function ensureDucatParts(lookup: WfmItemsLookup, db: ItemDbLookup): Promise<void> {
  if (get(ducatScan).parts && !get(ducatScan).partsFailed) return Promise.resolve();
  if (Object.keys(lookup).length === 0) return Promise.resolve();
  partsRequest ??= (async () => {
    let marketDucats = new Map<string, number>();
    try {
      marketDucats = await fetchMarketDucats();
    } catch (error) {
      // The item database still knows the ducats of every part but the newest.
      log.warn("[DucatDeals] v2/items failed, using the item database:", error);
    }
    const parts = buildDucatParts(lookup, db, marketDucats);
    ducatScan.update((state) => ({ ...state, parts, partsFailed: parts.length === 0 }));
  })().finally(() => {
    partsRequest = null;
  });
  return partsRequest;
}

/** Fetches the books of `slugs` one after another at the app's market pace.
 *  Without `force`, books fetched in the last few minutes are kept. */
export async function scanDucatBooks(slugs: readonly string[], force: boolean): Promise<void> {
  const token = ++generation;
  const now = Date.now();
  const books = get(ducatScan).books;
  const targets = slugs.filter(
    (slug) => force || !books[slug] || now - books[slug].loadedAt > DUCAT_BOOK_STALE_MS,
  );
  if (targets.length === 0) {
    ducatScan.update((state) => ({ ...state, scanning: false }));
    return;
  }
  ducatScan.update((state) => ({
    ...state,
    scanning: true,
    done: 0,
    total: targets.length,
    failed: 0,
  }));
  let failed = 0;
  await loadQueueMarketData(
    targets.map((slug) => ({ rowId: slug })),
    {
      isCancelled: () => token !== generation,
      fetchBook: async ({ rowId }) => {
        if (force) clearOrderBookCache(rowId);
        const result = await fetchItemOrderBookBySlug(rowId, { priority: "background" });
        if (token !== generation) return null;
        if (result.status === "ok") {
          const book: DucatBook = { sell: result.data.sell, loadedAt: result.data.timestamp };
          ducatScan.update((state) => ({ ...state, books: { ...state.books, [rowId]: book } }));
          return { sell: result.data.sell, buy: result.data.buy };
        }
        // A part nobody lists has no book; only a real failure counts.
        if (result.status === "error") failed += 1;
        return null;
      },
      onRow: () => {
        if (token !== generation) return;
        ducatScan.update((state) => ({ ...state, done: state.done + 1, failed }));
      },
    },
  );
  if (token !== generation) return;
  ducatScan.update((state) => ({ ...state, scanning: false, failed }));
}

/** Stops a running scan; books already fetched stay. */
export function stopDucatScan(): void {
  generation += 1;
  ducatScan.update((state) => ({ ...state, scanning: false }));
}

/** Oldest book among `slugs`, so nothing on screen is older. */
export function oldestDucatBook(state: DucatScanState, slugs: readonly string[]): number | null {
  let oldest: number | null = null;
  for (const slug of slugs) {
    const book = state.books[slug];
    if (book) oldest = Math.min(oldest ?? Infinity, book.loadedAt);
  }
  return oldest;
}
