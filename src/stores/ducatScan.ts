import { get, writable } from "svelte/store";

import { normalizeDucats } from "../../config/shared/numeric.js";
import { WFM_HEADERS } from "../../config/shared/wfm.js";
import { normalizeWfmOrderBookSide } from "../../config/shared/wfmOrders.js";
import { withAbortTimeout } from "../../config/shared/fetchWithTimeout.js";
import type { DucatPart } from "../lib/wfm/ducatDeals.js";
import {
  clearOrderBookCache,
  fetchItemOrderBookBySlug,
  type OrderBookEntry,
} from "../lib/wfm/orderBook.js";
import { readStoredJson, writeStorage } from "../lib/persistence.js";
import { log } from "../lib/log.js";
import type { ItemDbLookup, WfmItemsLookup } from "../types/ipc.js";

// warframe.market allows about 3 requests a second; every ducat request shares
// one gap so a seller refresh and a background scan together stay under it.
const REQUEST_GAP_MS = 350;
const FETCH_TIMEOUT_MS = 20_000;
/** Everything is scanned again this often while the tab is open. */
export const FULL_SCAN_EVERY_MS = 30 * 60 * 1000;
/** Parts that had a deal are re-checked this often. */
export const DEAL_CHECK_EVERY_MS = 2 * 60 * 1000;
/** A seller's parts are re-checked when the card opens, if older than this. */
export const SELLER_FRESH_MS = 2 * 60 * 1000;
/** A part counts as a deal candidate at this share of the minimum ratio, so an
 *  order a little above the line still gets re-checked. */
const DEAL_MARGIN = 0.8;
/** Only orders that could still be a deal are kept between sessions: an
 *  offline seller or a poor ratio is refetched by the next scan anyway. */
const PERSIST_MIN_RATIO = 10;
const PERSIST_STATUSES: ReadonlySet<string | null> = new Set(["ingame", "online"]);
const PERSIST_KEY = "wf_market_ducat_books_v1";
const PERSIST_DELAY_MS = 3_000;

export interface DucatBook {
  sell: readonly OrderBookEntry[];
  loadedAt: number;
}

export type DucatScanMode = "deals" | "all";

export interface DucatScanState {
  /** Null until the part list is known. */
  parts: DucatPart[] | null;
  partsFailed: boolean;
  books: Record<string, DucatBook>;
  scanning: DucatScanMode | null;
  done: number;
  total: number;
  /** Parts whose book failed in the latest scan. */
  failed: number;
  lastFullScanAt: number | null;
  lastDealCheckAt: number | null;
  /** Latest poll of new listings across every item. */
  lastRecentAt: number | null;
  sellerChecking: Record<string, boolean>;
  sellerCheckedAt: Record<string, number>;
}

function initialState(): DucatScanState {
  const saved = restoreBooks();
  return {
    parts: null,
    partsFailed: false,
    books: saved.books,
    scanning: null,
    done: 0,
    total: 0,
    failed: 0,
    lastFullScanAt: saved.lastFullScanAt,
    lastDealCheckAt: saved.lastDealCheckAt,
    lastRecentAt: null,
    sellerChecking: {},
    sellerCheckedAt: {},
  };
}

// Module state outlives the tab, so switching sub-tabs keeps a running scan
// and its results.
export const ducatScan = writable<DucatScanState>(initialState());

let generation = 0;
let partsRequest: Promise<void> | null = null;
let slugById = new Map<string, string>();
let nextSlotAt = 0;
let interactiveWaiting = 0;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for the next free request slot; a seller refresh goes before the scan. */
async function requestSlot(priority: "interactive" | "background"): Promise<void> {
  if (priority === "interactive") interactiveWaiting += 1;
  try {
    for (;;) {
      if (priority === "background" && interactiveWaiting > 0) {
        await sleep(100);
        continue;
      }
      const now = Date.now();
      if (now >= nextSlotAt) {
        nextSlotAt = now + REQUEST_GAP_MS;
        return;
      }
      await sleep(nextSlotAt - now);
    }
  } finally {
    if (priority === "interactive") interactiveWaiting -= 1;
  }
}

function setBook(slug: string, book: DucatBook): void {
  ducatScan.update((state) => ({ ...state, books: { ...state.books, [slug]: book } }));
  schedulePersist();
}

/** Fetches one part's sell orders; a part nobody lists counts as loaded. */
async function loadBook(
  slug: string,
  priority: "interactive" | "background",
): Promise<"ok" | "error"> {
  await requestSlot(priority);
  clearOrderBookCache(slug);
  const result = await fetchItemOrderBookBySlug(slug, { priority });
  if (result.status === "ok") {
    setBook(slug, { sell: result.data.sell, loadedAt: result.data.timestamp });
    return "ok";
  }
  if (result.status === "not_found") {
    setBook(slug, { sell: [], loadedAt: Date.now() });
    return "ok";
  }
  return "error";
}

interface MarketPart {
  ducats: number;
  id: string | null;
}

/** Ducat values (and item ids) straight from warframe.market, so a part the
 *  bundled item database doesn't know yet still counts. */
async function fetchMarketDucats(): Promise<Map<string, MarketPart>> {
  return withAbortTimeout(FETCH_TIMEOUT_MS, async (signal) => {
    const response = await fetch("https://api.warframe.market/v2/items", {
      headers: WFM_HEADERS,
      signal,
    });
    if (!response.ok) throw new Error(`v2/items ${response.status}`);
    const body = (await response.json()) as { data?: unknown };
    const out = new Map<string, MarketPart>();
    if (!Array.isArray(body.data)) return out;
    for (const raw of body.data) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as { slug?: unknown; ducats?: unknown; id?: unknown };
      const ducats = normalizeDucats(item.ducats);
      if (typeof item.slug === "string" && ducats != null && ducats > 0) {
        out.set(item.slug, { ducats, id: typeof item.id === "string" ? item.id : null });
      }
    }
    return out;
  });
}

/** Tradable prime parts with a ducat value; sets go to no kiosk. */
function buildDucatParts(
  lookup: WfmItemsLookup,
  db: ItemDbLookup,
  market: ReadonlyMap<string, MarketPart>,
): DucatPart[] {
  const bySlug = new Map<string, DucatPart>();
  for (const entry of Object.values(lookup)) {
    const slug = entry.url_name;
    if (!slug || bySlug.has(slug) || slug.endsWith("_set")) continue;
    const ducats =
      market.get(slug)?.ducats ??
      (entry.gameRef ? normalizeDucats(db[entry.gameRef]?.ducats) : null);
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
    let market = new Map<string, MarketPart>();
    try {
      market = await fetchMarketDucats();
    } catch (error) {
      // The item database still knows the ducats of every part but the newest.
      log.warn("[DucatDeals] v2/items failed, using the item database:", error);
    }
    const parts = buildDucatParts(lookup, db, market);
    const known = new Set(parts.map((part) => part.slug));
    slugById = new Map();
    for (const [slug, { id }] of market) if (id && known.has(slug)) slugById.set(id, slug);
    ducatScan.update((state) => ({ ...state, parts, partsFailed: parts.length === 0 }));
  })().finally(() => {
    partsRequest = null;
  });
  return partsRequest;
}

/** Parts worth re-checking often: any order near the ratio line, plus parts
 *  never loaded. Without a minimum ratio every part counts. */
export function dealCandidates(
  state: Pick<DucatScanState, "books">,
  scope: readonly DucatPart[],
  minRatio: number | null,
): string[] {
  if (minRatio == null || minRatio <= 0) return scope.map((part) => part.slug);
  const floor = minRatio * DEAL_MARGIN;
  return scope
    .filter((part) => {
      const book = state.books[part.slug];
      if (!book) return true;
      return book.sell.some(
        (entry) => entry.unitPlatinum > 0 && part.ducats / entry.unitPlatinum >= floor,
      );
    })
    .map((part) => part.slug);
}

/** Fetches `slugs` one after another. A new scan replaces a running one. */
export async function scanDucatBooks(slugs: readonly string[], mode: DucatScanMode): Promise<void> {
  const token = ++generation;
  if (slugs.length === 0) {
    ducatScan.update((state) => ({ ...state, scanning: null }));
    return;
  }
  ducatScan.update((state) => ({
    ...state,
    scanning: mode,
    done: 0,
    total: slugs.length,
    failed: 0,
  }));
  let failed = 0;
  for (const slug of slugs) {
    if (token !== generation) return;
    const result = await loadBook(slug, "background");
    if (token !== generation) return;
    if (result === "error") failed += 1;
    ducatScan.update((state) => ({ ...state, done: state.done + 1, failed }));
  }
  const now = Date.now();
  ducatScan.update((state) => ({
    ...state,
    scanning: null,
    failed,
    lastDealCheckAt: now,
    lastFullScanAt: mode === "all" ? now : state.lastFullScanAt,
  }));
  schedulePersist();
}

/** Stops a running scan; books already fetched stay. */
export function stopDucatScan(): void {
  generation += 1;
  ducatScan.update((state) => ({ ...state, scanning: null }));
}

/** Replaces everything one seller lists in the loaded books with `fresh`
 *  (sell orders by part). A part that isn't loaded is left alone: a book with
 *  only his order would look complete. */
export function applySellerOrders(
  books: Readonly<Record<string, DucatBook>>,
  userName: string,
  fresh: ReadonlyMap<string, readonly OrderBookEntry[]>,
): Record<string, DucatBook> {
  const out: Record<string, DucatBook> = { ...books };
  const name = userName.toLowerCase();
  for (const [slug, book] of Object.entries(books)) {
    const others = book.sell.filter((entry) => entry.userName.toLowerCase() !== name);
    const his = fresh.get(slug) ?? [];
    if (others.length === book.sell.length && his.length === 0) continue;
    out[slug] = { ...book, sell: [...others, ...his] };
  }
  return out;
}

async function fetchWfmData(url: string): Promise<{ status: number; data: unknown }> {
  await requestSlot("interactive");
  return withAbortTimeout(FETCH_TIMEOUT_MS, async (signal) => {
    const response = await fetch(url, { headers: WFM_HEADERS, signal });
    if (!response.ok) return { status: response.status, data: null };
    const body = (await response.json()) as { data?: unknown };
    return { status: response.status, data: body.data ?? null };
  });
}

/** One seller's whole listing and status in two requests: what he sold or
 *  deleted drops out, changed prices and quantities update, and new parts he
 *  listed since the last scan show up. A seller without a known profile slug
 *  (an old saved scan) falls back to fetching each part's book. */
async function loadSellerListing(userName: string, userSlug: string): Promise<boolean> {
  const slug = encodeURIComponent(userSlug);
  const [orders, profile] = [
    await fetchWfmData(`https://api.warframe.market/v2/orders/user/${slug}`),
    await fetchWfmData(`https://api.warframe.market/v2/user/${slug}`),
  ];
  const gone = orders.status === 404 || profile.status === 404;
  if (!gone && (!Array.isArray(orders.data) || !profile.data || typeof profile.data !== "object")) {
    return false;
  }
  const user = (profile.data ?? {}) as Record<string, unknown>;
  const owner = {
    ingameName: typeof user.ingameName === "string" ? user.ingameName : userName,
    slug: userSlug,
    status: typeof user.status === "string" ? user.status : null,
  };
  const bySlug = new Map<string, unknown[]>();
  for (const raw of gone ? [] : (orders.data as unknown[])) {
    const itemId = (raw as { itemId?: unknown } | null)?.itemId;
    const part = typeof itemId === "string" ? slugById.get(itemId) : undefined;
    if (!part) continue;
    bySlug.set(part, [...(bySlug.get(part) ?? []), { ...(raw as object), user: owner }]);
  }
  const fresh = new Map<string, OrderBookEntry[]>();
  for (const [part, raw] of bySlug) {
    fresh.set(part, normalizeWfmOrderBookSide(raw, "sell", null, Number.MAX_SAFE_INTEGER));
  }
  ducatScan.update((state) => ({
    ...state,
    books: applySellerOrders(state.books, userName, fresh),
  }));
  schedulePersist();
  return true;
}

/** Re-checks one seller, ahead of any background scan. False when it failed. */
export async function refreshDucatSeller(
  userName: string,
  userSlug: string | null,
  slugs: readonly string[],
): Promise<boolean> {
  if (get(ducatScan).sellerChecking[userName]) return true;
  ducatScan.update((state) => ({
    ...state,
    sellerChecking: { ...state.sellerChecking, [userName]: true },
  }));
  let ok = true;
  try {
    if (userSlug && slugById.size > 0) {
      ok = await loadSellerListing(userName, userSlug);
    } else {
      for (const slug of slugs) {
        if ((await loadBook(slug, "interactive")) === "error") ok = false;
      }
    }
  } catch (error) {
    log.warn("[DucatDeals] seller refresh failed:", error);
    ok = false;
  } finally {
    ducatScan.update((state) => ({
      ...state,
      sellerChecking: { ...state.sellerChecking, [userName]: false },
      sellerCheckedAt: ok
        ? { ...state.sellerCheckedAt, [userName]: Date.now() }
        : state.sellerCheckedAt,
    }));
  }
  return ok;
}

/** Feed orders not acted on yet; the feed repeats an order for several minutes. */
let seenRecentIds = new Set<string>();

/** Parts whose book should be fetched again because the feed shows a new sell
 *  order near the ratio line. Only parts already loaded count: a scan picks up
 *  the rest. Returns the order ids of this feed so the next call skips them. */
export function recentDealSlugs(
  feed: readonly unknown[],
  slugOfItem: ReadonlyMap<string, string>,
  ducatsOf: ReadonlyMap<string, number>,
  loaded: (slug: string) => boolean,
  seen: ReadonlySet<string>,
  floor: number,
): { slugs: string[]; ids: Set<string> } {
  const slugs = new Set<string>();
  const ids = new Set<string>();
  for (const raw of feed) {
    if (!raw || typeof raw !== "object") continue;
    const order = raw as Record<string, unknown>;
    if (typeof order.id === "string") ids.add(order.id);
    if (typeof order.id === "string" && seen.has(order.id)) continue;
    const slug = typeof order.itemId === "string" ? slugOfItem.get(order.itemId) : undefined;
    const ducats = slug ? ducatsOf.get(slug) : undefined;
    if (!slug || ducats == null || !loaded(slug)) continue;
    const [entry] = normalizeWfmOrderBookSide([order], "sell", null, 1);
    if (entry && entry.unitPlatinum > 0 && ducats / entry.unitPlatinum >= floor) slugs.add(slug);
  }
  return { slugs: [...slugs], ids };
}

/** Looks at the newest listings across every item and re-fetches the parts
 *  that got a possible deal, so a cheap part listed a minute ago shows without
 *  a scan. The feed itself is a cached snapshot that keeps sold and deleted
 *  orders for minutes, so its orders are never copied into a book: only the
 *  part's own order book decides what is listed. */
export async function pollRecentDucatOrders(minRatio: number | null): Promise<void> {
  if (slugById.size === 0) return;
  await requestSlot("background");
  let raw: unknown[];
  try {
    raw = await withAbortTimeout(FETCH_TIMEOUT_MS, async (signal) => {
      const response = await fetch("https://api.warframe.market/v2/orders/recent", {
        headers: WFM_HEADERS,
        signal,
      });
      if (!response.ok) throw new Error(`orders/recent ${response.status}`);
      const body = (await response.json()) as { data?: unknown };
      return Array.isArray(body.data) ? body.data : [];
    });
  } catch (error) {
    log.warn("[DucatDeals] recent orders failed:", error);
    return;
  }
  const state = get(ducatScan);
  const ducatsOf = new Map((state.parts ?? []).map((part) => [part.slug, part.ducats]));
  const floor = minRatio != null && minRatio > 0 ? minRatio * DEAL_MARGIN : 0;
  const { slugs, ids } = recentDealSlugs(
    raw,
    slugById,
    ducatsOf,
    (slug) => Boolean(get(ducatScan).books[slug]),
    seenRecentIds,
    floor,
  );
  seenRecentIds = ids;
  for (const slug of slugs) await loadBook(slug, "background");
  ducatScan.update((current) => ({ ...current, lastRecentAt: Date.now() }));
}

// Saved compactly: [user, status, platinum, quantity, perTrade, user slug] per order.
type SavedOrder = [string, string | null, number, number, number, string?];
interface SavedBooks {
  lastFullScanAt: number | null;
  lastDealCheckAt: number | null;
  books: Record<string, { t: number; o: SavedOrder[] }>;
}

function schedulePersist(): void {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistBooks(get(ducatScan));
  }, PERSIST_DELAY_MS);
}

function persistBooks(state: DucatScanState): void {
  const ducats = new Map((state.parts ?? []).map((part) => [part.slug, part.ducats]));
  if (ducats.size === 0) return;
  const books: SavedBooks["books"] = {};
  for (const [slug, book] of Object.entries(state.books)) {
    const value = ducats.get(slug);
    if (value == null) continue;
    books[slug] = {
      t: book.loadedAt,
      o: book.sell
        .filter(
          (entry) =>
            PERSIST_STATUSES.has(entry.status) &&
            entry.unitPlatinum > 0 &&
            value / entry.unitPlatinum >= PERSIST_MIN_RATIO,
        )
        .map((entry): SavedOrder => {
          const order: SavedOrder = [
            entry.userName,
            entry.status,
            entry.platinum,
            entry.quantity,
            entry.perTrade,
          ];
          if (entry.userSlug) order.push(entry.userSlug);
          return order;
        }),
    };
  }
  const saved: SavedBooks = {
    lastFullScanAt: state.lastFullScanAt,
    lastDealCheckAt: state.lastDealCheckAt,
    books,
  };
  writeStorage(PERSIST_KEY, JSON.stringify(saved));
}

function positiveOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

interface RestoredBooks {
  books: Record<string, DucatBook>;
  lastFullScanAt: number | null;
  lastDealCheckAt: number | null;
}

function restoreOrder(order: unknown): OrderBookEntry | null {
  if (!Array.isArray(order)) return null;
  const [userName, status, platinum, quantity, perTrade, userSlug] = order as unknown[];
  if (typeof userName !== "string" || !userName) return null;
  const price = positiveOrNull(platinum);
  if (price == null) return null;
  const pack = positiveOrNull(perTrade) ?? 1;
  return {
    userName,
    status: typeof status === "string" ? status : null,
    platinum: price,
    quantity: positiveOrNull(quantity) ?? 1,
    perTrade: pack,
    unitPlatinum: price / pack,
    rank: null,
    avatar: null,
    ...(typeof userSlug === "string" && userSlug ? { userSlug } : {}),
  };
}

/** A broken save only costs the cached scan. */
function normalizeSavedBooks(parsed: unknown): RestoredBooks {
  const out: RestoredBooks = { books: {}, lastFullScanAt: null, lastDealCheckAt: null };
  if (!parsed || typeof parsed !== "object") return out;
  const saved = parsed as Record<string, unknown>;
  out.lastFullScanAt = positiveOrNull(saved.lastFullScanAt);
  out.lastDealCheckAt = positiveOrNull(saved.lastDealCheckAt);
  if (!saved.books || typeof saved.books !== "object") return out;
  for (const [slug, raw] of Object.entries(saved.books as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { t?: unknown; o?: unknown };
    const loadedAt = positiveOrNull(entry.t);
    if (loadedAt == null || !Array.isArray(entry.o)) continue;
    const sell = entry.o.map(restoreOrder).filter((order) => order !== null);
    out.books[slug] = { sell, loadedAt };
  }
  return out;
}

function restoreBooks(): RestoredBooks {
  return readStoredJson(PERSIST_KEY, normalizeSavedBooks, () => normalizeSavedBooks(null));
}
