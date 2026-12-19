import type { SortDirection } from "../../types/filters.js";
import { readStoredJson, writeStorage } from "../persistence.js";
import type { OrderBookEntry } from "./orderBook.js";
import { matchesSellerStatus, whisperTarget, type SellerStatusFilter } from "./orderRows.js";

/** Ducat values prime parts come in. */
export const DUCAT_TIERS = [15, 25, 45, 65, 100] as const;
/** A trade window holds six items per side, and every copy of a part takes
 *  its own slot (only platinum stacks). */
const SLOTS_PER_TRADE = 6;
/** In-game private messages are cut at 300 characters; keep a margin. */
const WHISPER_MAX_LENGTH = 280;

/** A tradable prime part and what Baro's kiosk pays for it. */
export interface DucatPart {
  slug: string;
  /** English warframe.market name: whispers quote it. */
  name: string;
  ducats: number;
}

/** One seller's cheapest order for one part. */
export interface DucatLine {
  slug: string;
  name: string;
  ducats: number;
  entry: OrderBookEntry;
  /** Ducats per platinum at the order's unit price. */
  ratio: number;
}

export interface DucatSeller {
  userName: string;
  status: string | null;
  lines: DucatLine[];
  totalDucats: number;
  totalPlatinum: number;
  parts: number;
  ratio: number;
}

export type DucatSortKey = "ducats" | "ratio" | "platinum" | "parts" | "seller";

export interface DucatFilter {
  tiers: number[];
  minRatio: number | null;
  status: SellerStatusFilter;
  /** Copies count: each one takes its own trade slot. */
  minParts: number | null;
  maxTotal: number | null;
}

export interface DucatViewPrefs extends DucatFilter {
  sortBy: DucatSortKey;
  sortDirection: SortDirection;
}

const DUCAT_SORT_KEYS: readonly DucatSortKey[] = ["ducats", "ratio", "platinum", "parts", "seller"];

function positive(value: number | null): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/** Whole parts a line buys: bulk orders sell in packs of `perTrade`. */
export function clampLineQuantity(entry: OrderBookEntry, wanted: number): number {
  const step = Math.max(1, entry.perTrade);
  const most = Math.max(step, Math.floor(entry.quantity / step) * step);
  const rounded = Math.round((Number.isFinite(wanted) ? wanted : most) / step) * step;
  return Math.min(most, Math.max(step, rounded));
}

/** Platinum for `quantity` parts of a line; a pack price covers `perTrade` parts. */
export function linePlatinum(entry: OrderBookEntry, quantity: number): number {
  const step = Math.max(1, entry.perTrade);
  return Math.round((entry.platinum * quantity) / step);
}

/** Every seller with at least one line that passes the filter, in no order. Each
 *  seller keeps only their cheapest order per part. */
export function buildDucatSellers(
  books: ReadonlyArray<{ part: DucatPart; sell: readonly OrderBookEntry[] }>,
  filter: DucatFilter,
  ownUserName: string | null = null,
): DucatSeller[] {
  const tiers = new Set(filter.tiers);
  const minRatio = positive(filter.minRatio) ?? 0;
  const own = ownUserName?.toLowerCase() ?? null;
  const bySeller = new Map<string, { status: string | null; lines: Map<string, DucatLine> }>();

  for (const { part, sell } of books) {
    if (!tiers.has(part.ducats)) continue;
    for (const entry of sell) {
      if (!entry.userName || entry.unitPlatinum <= 0) continue;
      if (own && entry.userName.toLowerCase() === own) continue;
      if (!matchesSellerStatus(entry.status, filter.status)) continue;
      const ratio = part.ducats / entry.unitPlatinum;
      if (ratio < minRatio) continue;
      let seller = bySeller.get(entry.userName);
      if (!seller) {
        seller = { status: entry.status, lines: new Map() };
        bySeller.set(entry.userName, seller);
      }
      const previous = seller.lines.get(part.slug);
      if (previous && previous.entry.unitPlatinum <= entry.unitPlatinum) continue;
      seller.lines.set(part.slug, {
        slug: part.slug,
        name: part.name,
        ducats: part.ducats,
        entry,
        ratio,
      });
    }
  }

  const minParts = positive(filter.minParts) ?? 1;
  const maxTotal = positive(filter.maxTotal);
  const out: DucatSeller[] = [];
  for (const [userName, { status, lines }] of bySeller) {
    const sorted = [...lines.values()].sort(
      (a, b) => b.ratio - a.ratio || b.ducats - a.ducats || a.name.localeCompare(b.name),
    );
    const totals = sumLines(sorted.map((line) => ({ line, quantity: line.entry.quantity })));
    if (totals.parts < minParts) continue;
    if (maxTotal != null && totals.platinum > maxTotal) continue;
    out.push({
      userName,
      status,
      lines: sorted,
      totalDucats: totals.ducats,
      totalPlatinum: totals.platinum,
      parts: totals.parts,
      ratio: totals.platinum > 0 ? totals.ducats / totals.platinum : 0,
    });
  }
  return out;
}

export interface DucatTotals {
  items: number;
  parts: number;
  ducats: number;
  platinum: number;
}

export function sumLines(picks: ReadonlyArray<{ line: DucatLine; quantity: number }>): DucatTotals {
  let parts = 0;
  let ducats = 0;
  let platinum = 0;
  for (const { line, quantity } of picks) {
    parts += quantity;
    ducats += line.ducats * quantity;
    platinum += linePlatinum(line.entry, quantity);
  }
  return { items: picks.length, parts, ducats, platinum };
}

/** Trades to receive `parts` parts: one slot per copy. */
export function tradesNeeded(parts: number): number {
  return Math.ceil(parts / SLOTS_PER_TRADE);
}

/** Direction a sort starts at: totals read biggest first, names A to Z. */
export function ducatSortStart(sortBy: DucatSortKey): SortDirection {
  return sortBy === "seller" || sortBy === "platinum" ? "asc" : "desc";
}

function bestDealFirst(a: DucatSeller, b: DucatSeller): number {
  return (
    b.totalDucats - a.totalDucats ||
    b.ratio - a.ratio ||
    a.totalPlatinum - b.totalPlatinum ||
    a.userName.localeCompare(b.userName)
  );
}

/** Ties fall back to the default order, so a re-sort never shuffles equal sellers. */
export function sortDucatSellers(
  sellers: readonly DucatSeller[],
  sortBy: DucatSortKey,
  direction: SortDirection,
): DucatSeller[] {
  const compare = (a: DucatSeller, b: DucatSeller): number => {
    switch (sortBy) {
      case "ducats":
        return a.totalDucats - b.totalDucats;
      case "ratio":
        return a.ratio - b.ratio;
      case "platinum":
        return a.totalPlatinum - b.totalPlatinum;
      case "parts":
        return a.parts - b.parts;
      case "seller":
        return a.userName.localeCompare(b.userName, undefined, { sensitivity: "base" });
    }
  };
  const sign = direction === "asc" ? 1 : -1;
  return [...sellers].sort((a, b) => sign * compare(a, b) || bestDealFirst(a, b));
}

const BLUEPRINT_SUFFIX = " Blueprint";
/** A blueprint for one of these builds the whole item, not a part. */
const WHOLE_ITEM_RE = / Prime$| Collar$/;

/** Item text the game accepts in chat. Only items, never blueprints, link:
 *  "[Caliban Prime Blueprint]" is refused as not linkable and the message is
 *  not sent. A part blueprint links its part, "[Caliban Prime Neuroptics]
 *  Blueprint"; the main blueprint of a frame, weapon or companion builds an
 *  item that never links either, so it stays plain text. Checked against the
 *  game's recipe data for every prime part on warframe.market. */
export function whisperItemText(name: string): string {
  if (!name.endsWith(BLUEPRINT_SUFFIX)) return `[${name}]`;
  const built = name.slice(0, -BLUEPRINT_SUFFIX.length);
  return WHOLE_ITEM_RE.test(built) ? name : `[${built}]${BLUEPRINT_SUFFIX}`;
}

/** "[Name] x3 9p": the count only when buying more than one. */
export function whisperLineText(name: string, quantity: number, platinum: number): string {
  return `${whisperItemText(name)}${quantity > 1 ? ` x${quantity}` : ""} ${platinum}p`;
}

/** Buy whisper for one seller with a price per line, plus the total when there
 *  is more than one line. Trade chat is English, so this text is never
 *  translated. A message longer than the in-game limit is split; only the last
 *  part carries the total. */
export function ducatWhisper(
  userName: string,
  lines: readonly string[],
  totalPlatinum: number,
  maxLength = WHISPER_MAX_LENGTH,
): string[] {
  if (lines.length === 0) return [];
  const target = whisperTarget(userName);
  const total = lines.length > 1 ? ` - total ${totalPlatinum}p` : "";
  const single = `/w ${target} Hi! WTB: ${lines.join(", ")}${total}`;
  if (single.length <= maxLength) return [single];

  // Room for the "(n/m)" marker is reserved up front so a chunk never overflows.
  const head = (index: number, count: number): string =>
    `/w ${target} Hi! WTB (${index}/${count}): `;
  const chunks: string[][] = [];
  let current: string[] = [];
  const budget = (isLast: boolean): number =>
    maxLength - head(9, 9).length - (isLast ? total.length : 0);
  for (const line of lines) {
    const next = [...current, line].join(", ");
    if (current.length > 0 && next.length > budget(false)) {
      chunks.push(current);
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    // The total has to fit beside the last chunk too.
    if (current.length > 1 && current.join(", ").length > budget(true)) {
      const last = current.pop() as string;
      chunks.push(current);
      current = [last];
    }
    chunks.push(current);
  }
  return chunks.map(
    (chunk, index) =>
      head(index + 1, chunks.length) +
      chunk.join(", ") +
      (index === chunks.length - 1 ? total : ""),
  );
}

const PREFS_KEY = "wf_market_ducat_view";
const DIRECTIONS: readonly SortDirection[] = ["asc", "desc"];
const STATUS_FILTERS: readonly SellerStatusFilter[] = ["ingame", "onsite", "all"];

export function defaultDucatViewPrefs(): DucatViewPrefs {
  return {
    tiers: [45, 65, 100],
    minRatio: 15,
    status: "ingame",
    minParts: null,
    maxTotal: null,
    sortBy: "ducats",
    sortDirection: "desc",
  };
}

function isOneOf<T extends string>(allowed: readonly T[], value: unknown): value is T {
  return (allowed as readonly unknown[]).includes(value);
}

function storedNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Any field that is missing or no longer valid takes its default on its own. */
function normalizeDucatViewPrefs(parsed: unknown): DucatViewPrefs {
  const fallback = defaultDucatViewPrefs();
  if (!parsed || typeof parsed !== "object") return fallback;
  const saved = parsed as Record<string, unknown>;
  const tiers = Array.isArray(saved.tiers)
    ? DUCAT_TIERS.filter((tier) => (saved.tiers as unknown[]).includes(tier))
    : fallback.tiers;
  return {
    tiers: tiers.length > 0 ? tiers : fallback.tiers,
    minRatio: "minRatio" in saved ? storedNumber(saved.minRatio) : fallback.minRatio,
    status: isOneOf(STATUS_FILTERS, saved.status) ? saved.status : fallback.status,
    // Older builds counted distinct items as "minItems".
    minParts: storedNumber(saved.minParts ?? saved.minItems),
    maxTotal: storedNumber(saved.maxTotal),
    // "items" was the sort before it counted parts.
    sortBy:
      saved.sortBy === "items"
        ? "parts"
        : isOneOf(DUCAT_SORT_KEYS, saved.sortBy)
          ? saved.sortBy
          : fallback.sortBy,
    sortDirection: isOneOf(DIRECTIONS, saved.sortDirection)
      ? saved.sortDirection
      : fallback.sortDirection,
  };
}

export function loadDucatViewPrefs(): DucatViewPrefs {
  return readStoredJson(PREFS_KEY, normalizeDucatViewPrefs, defaultDucatViewPrefs);
}

export function saveDucatViewPrefs(prefs: DucatViewPrefs): void {
  writeStorage(PREFS_KEY, JSON.stringify(prefs));
}
