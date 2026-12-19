import { expect, test } from "@playwright/test";

import {
  closeElectronTestHarness,
  evaluateInMain,
  launchElectronTestHarness,
  openView,
  setLayoutViewport,
  type ElectronTestHarness,
} from "./electronTestHarness";

const PARTS = [
  ["orthos_prime_blade", "Orthos Prime Blade", 45],
  ["paris_prime_grip", "Paris Prime Grip", 45],
  ["lavos_prime_blueprint", "Lavos Prime Blueprint", 100],
  ["bo_prime_handle", "Bo Prime Handle", 15],
  ["frost_prime_set", "Frost Prime Set", 175],
] as const;

// Never click Copy whisper or a seller name here: they reach the real clipboard
// and the default browser.
test("Ducat deals group cheap prime parts by seller with a priced whisper", async () => {
  test.setTimeout(180_000);
  let harness: ElectronTestHarness | undefined;
  try {
    harness = await launchElectronTestHarness("wfh-ducat-deals-");
    const { app, page } = harness;
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript((parts) => {
      const ingame = (name: string) => ({ ingameName: name, status: "ingame" });
      const books: Record<string, unknown[]> = {
        orthos_prime_blade: [
          { type: "sell", platinum: 2, quantity: 3, user: ingame("Alpha") },
          { type: "sell", platinum: 3, quantity: 1, user: ingame("Bravo") },
          {
            type: "sell",
            platinum: 1,
            quantity: 1,
            user: { ingameName: "Away", status: "offline" },
          },
          { type: "buy", platinum: 2, quantity: 1, user: ingame("Buyer") },
        ],
        paris_prime_grip: [
          { type: "sell", platinum: 3, quantity: 1, user: ingame("Alpha") },
          { type: "sell", platinum: 2, quantity: 1, user: ingame("Bravo") },
          { type: "sell", platinum: 2, quantity: 1, user: ingame("Spaced Name") },
        ],
        lavos_prime_blueprint: [{ type: "sell", platinum: 5, quantity: 1, user: ingame("Bravo") }],
        bo_prime_handle: [{ type: "sell", platinum: 1, quantity: 1, user: ingame("Alpha") }],
      };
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
        if (url.endsWith("/v2/orders/recent")) return json([]);
        const counts = ((window as Window & { bookCalls?: Record<string, number> }).bookCalls ??=
          {});
        const orders = /\/v2\/orders\/item\/([a-z0-9_]+)/.exec(url);
        if (orders) counts[orders[1]] = (counts[orders[1]] ?? 0) + 1;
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
    await setLayoutViewport(page, 1440, 900);
    await openView(page, "market");
    await page.locator('[data-tour-tab="ducats"]').click();
    const view = page.locator("[data-ducat-deals]");
    const sellers = view.locator("[data-ducat-seller]");
    const names = () =>
      sellers.evaluateAll((els) => els.map((el) => el.getAttribute("data-ducat-seller")));

    // Defaults: 45/65/100 ducat parts, at least 15 ducats per plat, in-game sellers.
    await expect(view.locator("[data-ducat-checked]")).toBeVisible();
    await expect(sellers).toHaveCount(3);
    // Spaced Name: one grip at 2p = 45 ducats.
    // Bravo: blade 3p + grip 2p + Lavos 5p = 190 ducats for 10p;
    // Alpha: 3 blades at 2p + grip 3p = 180 ducats for 9p.
    expect(await names()).toEqual(["Bravo", "Alpha", "Spaced Name"]);
    await expect(
      view.locator('[data-ducat-seller="Alpha"] [data-ducat-total-plat]'),
    ).toHaveAttribute("data-ducat-total-plat", "9");

    // The sort is a dropdown with a direction toggle, like the other pages.
    const sort = view.locator("[data-ducat-sort] select");
    await sort.selectOption("ratio");
    await expect.poll(names).toEqual(["Spaced Name", "Alpha", "Bravo"]);
    await view.locator("[data-ducat-sort] .sort-control-direction").click();
    await expect.poll(names).toEqual(["Bravo", "Alpha", "Spaced Name"]);
    await sort.selectOption("ducats");

    await view.locator('[data-ducat-tier="15"]').click();
    await expect(
      view.locator('[data-ducat-seller="Alpha"] [data-ducat-total-plat]'),
    ).toHaveAttribute("data-ducat-total-plat", "10");
    await view.locator("[data-ducat-min-ratio]").fill("20");
    await expect(sellers).toHaveCount(3);
    await view.locator("[data-ducat-max-total]").fill("6");
    await expect.poll(names).toEqual(["Alpha", "Spaced Name"]);
    await view.locator("[data-ducat-max-total]").fill("");
    await view.locator("[data-ducat-min-ratio]").fill("15");

    const alpha = view.locator('[data-ducat-seller="Alpha"]');
    await alpha.locator("[data-ducat-expand]").click();
    const whisper = alpha.locator('[data-ducat-whisper="0"]');
    await expect(whisper).toHaveText(
      "/w Alpha Hi! WTB: [Orthos Prime Blade] x3 6p, [Paris Prime Grip] 3p, [Bo Prime Handle] 1p - total 10p",
    );
    await alpha.locator('[data-ducat-qty="orthos_prime_blade"]').fill("2");
    await alpha.locator('[data-ducat-qty="orthos_prime_blade"]').blur();
    await alpha.locator('[data-ducat-pick="bo_prime_handle"]').uncheck();
    await expect(whisper).toHaveText(
      "/w Alpha Hi! WTB: [Orthos Prime Blade] x2 4p, [Paris Prime Grip] 3p - total 7p",
    );
    await expect(alpha.locator("[data-ducat-selected]")).toHaveAttribute(
      "data-ducat-selected",
      "7",
    );
    // Opening the card re-checked Alpha's parts; the button does it again.
    await expect(alpha.locator("[data-ducat-seller-checked]")).not.toHaveText(/-$/);
    const calls = () =>
      page.evaluate(
        () =>
          (window as Window & { bookCalls?: Record<string, number> }).bookCalls?.[
            "orthos_prime_blade"
          ] ?? 0,
      );
    const before = await calls();
    await alpha.locator("[data-ducat-seller-refresh]").click();
    await expect.poll(calls).toBeGreaterThan(before);
    await page.screenshot({ path: "test-results/market-ducat-deals.png" });

    // A name with a space is quoted so the game finds the player.
    const spaced = view.locator('[data-ducat-seller="Spaced Name"]');
    await spaced.locator("[data-ducat-expand]").click();
    await expect(spaced.locator('[data-ducat-whisper="0"]')).toHaveText(
      '/w "Spaced Name" Hi! WTB: [Paris Prime Grip] 2p',
    );

    expect(errors).toEqual([]);
  } finally {
    if (harness) await closeElectronTestHarness(harness);
  }
});
