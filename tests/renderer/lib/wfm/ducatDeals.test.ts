import { describe, expect, it } from "vitest";

import {
  buildDucatSellers,
  clampLineQuantity,
  defaultDucatViewPrefs,
  ducatWhisper,
  linePlatinum,
  sortDucatSellers,
  sumLines,
  tradesNeeded,
  whisperItemText,
  whisperLineText,
  type DucatFilter,
  type DucatPart,
} from "../../../../src/lib/wfm/ducatDeals";
import type { OrderBookEntry } from "../../../../src/lib/wfm/orderBook";
import { orderWhisper } from "../../../../src/lib/wfm/orderRows";
import {
  applySellerOrders,
  dealCandidates,
  recentDealSlugs,
} from "../../../../src/stores/ducatScan";

function order(
  userName: string,
  platinum: number,
  extra: Partial<OrderBookEntry> = {},
): OrderBookEntry {
  const perTrade = extra.perTrade ?? 1;
  return {
    userName,
    platinum,
    status: "ingame",
    quantity: 1,
    perTrade,
    unitPlatinum: platinum / perTrade,
    rank: null,
    avatar: null,
    ...extra,
  } as OrderBookEntry;
}

const BLADE: DucatPart = { slug: "orthos_prime_blade", name: "Orthos Prime Blade", ducats: 45 };
const GRIP: DucatPart = { slug: "paris_prime_grip", name: "Paris Prime Grip", ducats: 45 };
const BP: DucatPart = { slug: "lavos_prime_blueprint", name: "Lavos Prime Blueprint", ducats: 100 };
const CHEAP: DucatPart = { slug: "bo_prime_handle", name: "Bo Prime Handle", ducats: 15 };

const FILTER: DucatFilter = {
  tiers: [15, 45, 65, 100],
  minRatio: null,
  status: "ingame",
  minParts: null,
  maxTotal: null,
};

describe("buildDucatSellers", () => {
  const books = [
    {
      part: BLADE,
      sell: [
        order("Alpha", 3),
        order("Alpha", 2, { quantity: 3 }),
        order("Bravo", 5),
        order("Away", 1, { status: "offline" }),
      ],
    },
    { part: GRIP, sell: [order("Alpha", 3), order("Bravo", 2)] },
    { part: BP, sell: [order("Bravo", 10)] },
    { part: CHEAP, sell: [order("Alpha", 1)] },
  ];

  it("groups each seller's cheapest order per part and totals the bundle", () => {
    const sellers = buildDucatSellers(books, FILTER);
    const alpha = sellers.find((seller) => seller.userName === "Alpha")!;
    expect(alpha.lines.map((line) => [line.slug, line.entry.platinum])).toEqual([
      ["orthos_prime_blade", 2],
      ["paris_prime_grip", 3],
      ["bo_prime_handle", 1],
    ]);
    // 3 blades at 2p + a 1p handle + a 3p grip.
    expect(alpha.totalPlatinum).toBe(10);
    expect(alpha.totalDucats).toBe(45 * 3 + 15 + 45);
    expect(alpha.parts).toBe(5);
    expect(alpha.ratio).toBeCloseTo(19.5);
    expect(sellers.map((seller) => seller.userName).sort()).toEqual(["Alpha", "Bravo"]);
  });

  it("applies the ratio, value, size and total filters", () => {
    const ratio = buildDucatSellers(books, { ...FILTER, minRatio: 15 });
    expect(ratio.find((s) => s.userName === "Bravo")!.lines.map((l) => l.slug)).toEqual([
      "paris_prime_grip",
    ]);
    const tiers = buildDucatSellers(books, { ...FILTER, tiers: [100] });
    expect(tiers.map((s) => s.userName)).toEqual(["Bravo"]);
    // Alpha: 3 blades + grip + handle = 5 parts; Bravo: 3 single parts.
    const size = buildDucatSellers(books, { ...FILTER, minParts: 3 });
    expect(size.map((s) => s.userName).sort()).toEqual(["Alpha", "Bravo"]);
    const bigger = buildDucatSellers(books, { ...FILTER, minParts: 4 });
    expect(bigger.map((s) => s.userName)).toEqual(["Alpha"]);
    const total = buildDucatSellers(books, { ...FILTER, maxTotal: 12 });
    expect(total.map((s) => s.userName)).toEqual(["Alpha"]);
    const everyone = buildDucatSellers(books, { ...FILTER, status: "all" });
    expect(everyone.map((s) => s.userName)).toContain("Away");
  });

  it("leaves out the signed-in user's own orders", () => {
    const sellers = buildDucatSellers(books, FILTER, "alpha");
    expect(sellers.map((s) => s.userName)).toEqual(["Bravo"]);
  });
});

describe("sortDucatSellers", () => {
  const sellers = buildDucatSellers(
    [
      { part: BLADE, sell: [order("Alpha", 2), order("Bravo", 3), order("Charlie", 1)] },
      { part: GRIP, sell: [order("Bravo", 3)] },
    ],
    FILTER,
  );

  it("sorts by any column both ways", () => {
    const names = (key: Parameters<typeof sortDucatSellers>[1], dir: "asc" | "desc") =>
      sortDucatSellers(sellers, key, dir).map((s) => s.userName);
    expect(names("ducats", "desc")).toEqual(["Bravo", "Charlie", "Alpha"]);
    expect(names("ratio", "desc")).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(names("ratio", "asc")).toEqual(["Bravo", "Alpha", "Charlie"]);
    expect(names("platinum", "asc")).toEqual(["Charlie", "Alpha", "Bravo"]);
    // Bravo lists two parts, the others one each.
    expect(names("parts", "desc")[0]).toBe("Bravo");
    expect(names("seller", "desc")).toEqual(["Charlie", "Bravo", "Alpha"]);
  });
});

describe("part count", () => {
  it("counts every copy, since each copy takes its own trade slot", () => {
    const sellers = buildDucatSellers(
      [
        { part: BLADE, sell: [order("Stack", 2, { quantity: 4 }), order("Pair", 2)] },
        { part: GRIP, sell: [order("Pair", 2)] },
      ],
      FILTER,
    );
    expect(sortDucatSellers(sellers, "parts", "desc").map((s) => s.userName)).toEqual([
      "Stack",
      "Pair",
    ]);
    // Four copies of one part fill four of the six slots; seven need two trades.
    expect(tradesNeeded(4)).toBe(1);
    expect(tradesNeeded(7)).toBe(2);
  });
});

describe("line quantities", () => {
  it("keeps whole packs of a bulk order and prices them per pack", () => {
    const bulk = order("Pack", 12, { perTrade: 6, quantity: 18 });
    expect(clampLineQuantity(bulk, 7)).toBe(6);
    expect(clampLineQuantity(bulk, 100)).toBe(18);
    expect(clampLineQuantity(bulk, 0)).toBe(6);
    expect(linePlatinum(bulk, 12)).toBe(24);
    const single = order("One", 3, { quantity: 4 });
    expect(clampLineQuantity(single, 2)).toBe(2);
    expect(linePlatinum(single, 2)).toBe(6);
  });

  it("totals picked lines, trades and the bazaar tax", () => {
    const [seller] = buildDucatSellers(
      [{ part: BLADE, sell: [order("Alpha", 2, { quantity: 3 })] }],
      FILTER,
    );
    const totals = sumLines([{ line: seller.lines[0], quantity: 2 }]);
    expect(totals).toEqual({ items: 1, parts: 2, ducats: 90, platinum: 4 });
    expect(tradesNeeded(6)).toBe(1);
    expect(tradesNeeded(7)).toBe(2);
  });
});

describe("whisperItemText", () => {
  it("links parts, links the part a part blueprint builds and leaves main blueprints plain", () => {
    expect(whisperItemText("Orthos Prime Blade")).toBe("[Orthos Prime Blade]");
    expect(whisperItemText("Kavasa Prime Band")).toBe("[Kavasa Prime Band]");
    expect(whisperItemText("Caliban Prime Neuroptics Blueprint")).toBe(
      "[Caliban Prime Neuroptics] Blueprint",
    );
    expect(whisperItemText("Odonata Prime Harness Blueprint")).toBe(
      "[Odonata Prime Harness] Blueprint",
    );
    expect(whisperItemText("Caliban Prime Blueprint")).toBe("Caliban Prime Blueprint");
    expect(whisperItemText("Orthos Prime Blueprint")).toBe("Orthos Prime Blueprint");
    expect(whisperItemText("Kavasa Prime Kubrow Collar Blueprint")).toBe(
      "Kavasa Prime Kubrow Collar Blueprint",
    );
  });
});

describe("ducatWhisper", () => {
  it("links each item in brackets with its price and adds the total", () => {
    const lines = [
      whisperLineText("Orthos Prime Blade", 1, 2),
      whisperLineText("Orthos Prime Blueprint", 3, 6),
    ];
    expect(ducatWhisper("Seller", lines, 8)).toEqual([
      "/w Seller Hi! WTB: [Orthos Prime Blade] 2p, Orthos Prime Blueprint x3 6p - total 8p",
    ]);
    expect(ducatWhisper("Seller", [], 0)).toEqual([]);
  });

  it("leaves the total out for one item", () => {
    expect(ducatWhisper("Seller", [whisperLineText("Paris Prime Grip", 2, 6)], 6)).toEqual([
      "/w Seller Hi! WTB: [Paris Prime Grip] x2 6p",
    ]);
  });

  it("quotes a seller name with a space", () => {
    expect(ducatWhisper("Big Seller", [whisperLineText("Paris Prime Grip", 1, 3)], 3)).toEqual([
      '/w "Big Seller" Hi! WTB: [Paris Prime Grip] 3p',
    ]);
  });

  it("splits a long list so every message fits the chat limit", () => {
    const lines = Array.from({ length: 14 }, (_, i) =>
      whisperLineText(`Voruna Prime Neuroptics Blueprint ${i}`, 1, 3),
    );
    const messages = ducatWhisper("SomeLongSellerName", lines, 42);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) expect(message.length).toBeLessThanOrEqual(280);
    expect(messages[0]).toMatch(/^\/w SomeLongSellerName Hi! WTB \(1\/\d\): /);
    expect(messages[messages.length - 1]).toMatch(/ - total 42p$/);
    expect(messages.slice(0, -1).some((m) => m.includes("total"))).toBe(false);
    const joined = messages.map((m) => m.replace(/^.*?\): /, "").replace(/ - total 42p$/, ""));
    expect(joined.join(", ").split(", ")).toEqual(lines);
  });
});

describe("view prefs", () => {
  it("defaults to high-value parts, in-game sellers and most ducats first", () => {
    expect(defaultDucatViewPrefs()).toMatchObject({
      tiers: [45, 65, 100],
      minRatio: 15,
      status: "ingame",
      sortBy: "ducats",
      sortDirection: "desc",
    });
  });
});

describe("dealCandidates", () => {
  const parts = [BLADE, GRIP, BP];
  const books = {
    orthos_prime_blade: { loadedAt: 1, sell: [order("A", 3)] },
    paris_prime_grip: { loadedAt: 1, sell: [order("A", 4), order("B", 9)] },
  };

  it("re-checks parts near the ratio line and parts never loaded", () => {
    // 45/3 = 15 and 45/4 = 11.25 both clear 80% of 14; Lavos was never loaded.
    expect(dealCandidates({ books }, parts, 14)).toEqual([
      "orthos_prime_blade",
      "paris_prime_grip",
      "lavos_prime_blueprint",
    ]);
    expect(dealCandidates({ books }, parts, 16)).toEqual([
      "orthos_prime_blade",
      "lavos_prime_blueprint",
    ]);
    expect(dealCandidates({ books }, parts, null)).toHaveLength(3);
  });
});

describe("orderWhisper", () => {
  it("quotes a seller name with a space", () => {
    const t = (_key: string, params?: Record<string, unknown>) => `/w ${String(params?.user)}`;
    expect(orderWhisper(t as never, "sell", order("Big Seller", 3), "Item")).toBe(
      '/w "Big Seller"',
    );
    expect(orderWhisper(t as never, "sell", order("Solo", 3), "Item")).toBe("/w Solo");
  });
});

describe("recentDealSlugs", () => {
  const slugOfItem = new Map([
    ["i-blade", "orthos_prime_blade"],
    ["i-grip", "paris_prime_grip"],
    ["i-bp", "lavos_prime_blueprint"],
  ]);
  const ducatsOf = new Map([
    ["orthos_prime_blade", 45],
    ["paris_prime_grip", 45],
    ["lavos_prime_blueprint", 100],
  ]);
  const feedOrder = (id: string, itemId: string, platinum: number, type = "sell") => ({
    id,
    itemId,
    type,
    platinum,
    quantity: 1,
    visible: true,
    user: { ingameName: `U-${id}`, status: "ingame" },
  });

  it("asks for a fresh book only for new cheap sell orders on loaded parts", () => {
    const feed = [
      feedOrder("a", "i-blade", 3),
      feedOrder("b", "i-grip", 9),
      feedOrder("c", "i-bp", 2),
      feedOrder("d", "i-blade", 1, "buy"),
      feedOrder("e", "i-unknown", 1),
    ];
    const loaded = (slug: string) => slug !== "lavos_prime_blueprint";
    const first = recentDealSlugs(feed, slugOfItem, ducatsOf, loaded, new Set(), 12);
    expect(first.slugs).toEqual(["orthos_prime_blade"]);
    expect([...first.ids].sort()).toEqual(["a", "b", "c", "d", "e"]);

    // The feed repeats the same snapshot for minutes; seen orders never reload again.
    const again = recentDealSlugs(feed, slugOfItem, ducatsOf, loaded, first.ids, 12);
    expect(again.slugs).toEqual([]);
  });
});

describe("applySellerOrders", () => {
  it("replaces one seller's orders in loaded books and leaves others alone", () => {
    const books = {
      orthos_prime_blade: { loadedAt: 1, sell: [order("Alpha", 2), order("Bravo", 3)] },
      paris_prime_grip: { loadedAt: 1, sell: [order("alpha", 3)] },
      lavos_prime_blueprint: { loadedAt: 1, sell: [order("Bravo", 5)] },
    };
    const fresh = new Map([
      ["orthos_prime_blade", [order("Alpha", 1)]],
      ["lavos_prime_blueprint", [order("Alpha", 4)]],
      ["bo_prime_handle", [order("Alpha", 1)]],
    ]);
    const next = applySellerOrders(books, "Alpha", fresh);
    const rows = (slug: string) =>
      next[slug]?.sell.map((entry) => `${entry.userName}:${entry.platinum}`) ?? null;
    expect(rows("orthos_prime_blade")).toEqual(["Bravo:3", "Alpha:1"]);
    // Sold: gone, whatever the name's case.
    expect(rows("paris_prime_grip")).toEqual([]);
    // Newly listed on a loaded part: added.
    expect(rows("lavos_prime_blueprint")).toEqual(["Bravo:5", "Alpha:4"]);
    // A part never loaded stays unloaded.
    expect(rows("bo_prime_handle")).toBeNull();
  });
});
