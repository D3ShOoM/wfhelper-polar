import { expect, test } from "@playwright/test";

import {
  closeElectronTestHarness,
  evaluateInMain,
  launchElectronTestHarness,
  openView,
  type ElectronTestHarness,
} from "./electronTestHarness";

const PARTS = [
  ["orthos_prime_blade", "Orthos Prime Blade", 45],
  ["lavos_prime_blueprint", "Lavos Prime Blueprint", 100],
] as const;

// warframe.market's recent-orders feed is a cached snapshot that keeps sold and
// deleted orders for minutes. It may only trigger a fresh order book, never add
// its own copy of an order.
test("a sold order still in the recent feed never comes back", async () => {
  test.setTimeout(180_000);
  let harness: ElectronTestHarness | undefined;
  try {
    harness = await launchElectronTestHarness("wfh-ducat-recent-");
    const { app, page } = harness;
    await page.addInitScript((parts) => {
      const ingame = (name: string) => ({ ingameName: name, status: "ingame" });
      const books: Record<string, unknown[]> = {
        orthos_prime_blade: [{ type: "sell", platinum: 2, quantity: 1, user: ingame("Alpha") }],
        // Charlie sold his Lavos: the book no longer lists it...
        lavos_prime_blueprint: [],
      };
      // ...but the feed snapshot still does.
      const recent = [
        {
          id: "sold-order",
          itemId: "id-lavos_prime_blueprint",
          type: "sell",
          platinum: 2,
          quantity: 1,
          visible: true,
          user: ingame("Charlie"),
        },
      ];
      const calls: Record<string, number> = {};
      (window as Window & { bookCalls?: Record<string, number> }).bookCalls = calls;
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!url.startsWith("https://api.warframe.market/")) return originalFetch(input, init);
        const json = (data: unknown) =>
          new Response(JSON.stringify({ data }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        if (url.endsWith("/v2/items")) {
          return json(parts.map(([slug, , ducats]) => ({ id: `id-${slug}`, slug, ducats })));
        }
        if (url.endsWith("/v2/orders/recent")) return json(recent);
        const orders = /\/v2\/orders\/item\/([a-z0-9_]+)/.exec(url);
        if (orders) calls[orders[1]] = (calls[orders[1]] ?? 0) + 1;
        return json(orders ? (books[orders[1]] ?? []) : {});
      };
    }, PARTS);
    await evaluateInMain(
      app,
      ({ ipcMain }, parts) => {
        ipcMain.removeHandler("get-wfm-items");
        ipcMain.handle("get-wfm-items", () =>
          Object.fromEntries(
            parts.map(([slug, name]) => [
              name.toLowerCase(),
              { url_name: slug, item_name: name, gameRef: null, thumb: null },
            ]),
          ),
        );
      },
      PARTS,
    );
    await page.reload();
    await openView(page, "market");
    await page.locator('[data-tour-tab="ducats"]').click();
    const view = page.locator("[data-ducat-deals]");
    await expect(view.locator("[data-ducat-checked]")).toBeVisible();
    const lavosCalls = () =>
      page.evaluate(
        () =>
          (window as Window & { bookCalls?: Record<string, number> }).bookCalls?.[
            "lavos_prime_blueprint"
          ] ?? 0,
      );
    const before = await lavosCalls();

    // The first poll runs a minute after the tab opens: the new cheap order in the
    // feed makes the app fetch Lavos again, and the real book has nothing.
    await expect.poll(lavosCalls, { timeout: 75_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(1_000);
    await expect(view.locator('[data-ducat-seller="Charlie"]')).toHaveCount(0);
    await expect(view.locator('[data-ducat-seller="Alpha"]')).toHaveCount(1);
  } finally {
    if (harness) await closeElectronTestHarness(harness);
  }
});
