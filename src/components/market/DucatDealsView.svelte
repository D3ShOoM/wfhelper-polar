<script lang="ts">
  import { onDestroy, onMount, untrack } from "svelte";

  import ItemImage from "../ItemImage.svelte";
  import SortControl from "../SortControl.svelte";
  import { itemLabel } from "../../lib/itemLabel.js";
  import { locale, tr as translate, type MessageKey } from "../../lib/i18n.js";
  import { send } from "../../lib/ipc.js";
  import { useInterval } from "../../lib/timers.js";
  import { PLATINUM_ICON_URL, STAT_ICON_URLS } from "../../lib/assetUrls.js";
  import { formatLoadAge } from "../../lib/wfm/ayatanListings.js";
  import {
    buildDucatSellers,
    clampLineQuantity,
    DUCAT_TIERS,
    ducatSortStart,
    ducatWhisper,
    linePlatinum,
    loadDucatViewPrefs,
    saveDucatViewPrefs,
    sortDucatSellers,
    sumLines,
    tradesNeeded,
    whisperLineText,
    type DucatLine,
    type DucatSeller,
    type DucatSortKey,
    type DucatViewPrefs,
  } from "../../lib/wfm/ducatDeals.js";
  import { sellerStatusLabelKey, type SellerStatusFilter } from "../../lib/wfm/orderRows.js";
  import { formatUnitPlatinum } from "../../../config/shared/wfmOrders.js";
  import { formatWfmAssetUrl } from "../../../config/shared/wfm.js";
  import { itemDb, wfmItems } from "../../stores/data.js";
  import { marketSession } from "../../stores/market.js";
  import {
    DEAL_CHECK_EVERY_MS,
    dealCandidates,
    ducatScan,
    ensureDucatParts,
    FULL_SCAN_EVERY_MS,
    pollRecentDucatOrders,
    refreshDucatSeller,
    scanDucatBooks,
    SELLER_FRESH_MS,
    stopDucatScan,
  } from "../../stores/ducatScan.js";

  const MAX_SELLERS = 40;
  /** New listings across the market are pulled this often while the tab is open. */
  const RECENT_POLL_MS = 60_000;
  const INPUT_CLASS =
    "w-[4.6rem] rounded-[var(--radius-md)] border border-border bg-bg-raised px-[0.4rem] py-[0.3rem] text-[0.78rem] text-text-primary focus:border-accent focus:shadow-[0_0_0_2px_color-mix(in_oklab,var(--accent)_30%,transparent)] focus:outline-none";
  const THUMBS_PER_CARD = 8;

  const STATUS_OPTIONS: ReadonlyArray<{ value: SellerStatusFilter; labelKey: MessageKey }> = [
    { value: "ingame", labelKey: "common.inGame" },
    { value: "onsite", labelKey: "browse.onSite" },
    { value: "all", labelKey: "common.all" },
  ];
  const SORT_LABELS: Record<DucatSortKey, MessageKey> = {
    ducats: "ducats.sort.ducats",
    ratio: "ducats.sort.ratio",
    platinum: "ducats.sort.platinum",
    items: "ducats.sort.items",
    seller: "ducats.sort.seller",
  };

  let prefs = $state<DucatViewPrefs>(loadDucatViewPrefs());
  let sellerLimit = $state(MAX_SELLERS);
  let expanded = $state<Record<string, boolean>>({});
  /** Unticked parts per seller. */
  let excluded = $state<Record<string, Record<string, boolean>>>({});
  /** Parts to buy per `seller:slug`, when not the whole order. */
  let quantities = $state<Record<string, number>>({});
  let copiedKey = $state<string | null>(null);
  let now = $state(Date.now());

  let feedbackKey = $state<MessageKey | null>(null);
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  let feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  let stopClock: (() => void) | null = null;

  const catalog = $derived.by(() => {
    const bySlug: Record<string, { thumb: string | null; gameRef: string | null }> = {};
    for (const entry of Object.values($wfmItems)) {
      if (!entry.url_name || bySlug[entry.url_name]) continue;
      bySlug[entry.url_name] = {
        thumb: formatWfmAssetUrl(entry.thumb || entry.icon),
        gameRef: entry.gameRef ?? null,
      };
    }
    return bySlug;
  });
  const parts = $derived($ducatScan.parts ?? []);
  const scope = $derived(parts.filter((part) => prefs.tiers.includes(part.ducats)));
  const scopeSlugs = $derived(scope.map((part) => part.slug));
  const sellers = $derived.by(() => {
    const books = scope.flatMap((part) => {
      const book = $ducatScan.books[part.slug];
      return book ? [{ part, sell: book.sell }] : [];
    });
    const built = buildDucatSellers(books, prefs, $marketSession.userName);
    return sortDucatSellers(built, prefs.sortBy, prefs.sortDirection);
  });
  const shown = $derived(sellers.slice(0, sellerLimit));
  const totals = $derived(
    sellers.reduce(
      (sum, seller) => ({
        ducats: sum.ducats + seller.totalDucats,
        platinum: sum.platinum + seller.totalPlatinum,
      }),
      { ducats: 0, platinum: 0 },
    ),
  );
  const sortOptions = $derived(
    (Object.keys(SORT_LABELS) as DucatSortKey[]).map(
      (key) => [key, $translate(SORT_LABELS[key])] as const,
    ),
  );

  $effect(() => {
    saveDucatViewPrefs($state.snapshot(prefs));
  });

  // The part list waits for the market catalogue, which can arrive after the tab opens.
  $effect(() => {
    void ensureDucatParts($wfmItems, $itemDb);
  });

  // A new ducat value only loads what is missing or due.
  let lastScope = "";
  $effect(() => {
    const key = scopeSlugs.join(",");
    if (!key || key === lastScope) return;
    lastScope = key;
    untrack(autoRefresh);
  });

  let stopPoll: (() => void) | null = null;

  onMount(() => {
    stopClock = useInterval(() => {
      now = Date.now();
    }, 1_000);
    stopPoll = useInterval(() => {
      void pollRecentDucatOrders(prefs.minRatio).then(autoRefresh);
    }, RECENT_POLL_MS);
  });

  onDestroy(() => {
    if (copiedTimer) clearTimeout(copiedTimer);
    if (feedbackTimer) clearTimeout(feedbackTimer);
    stopClock?.();
    stopPoll?.();
  });

  /** Parts with a deal first, so the list fills in early during a full scan. */
  function allPartsDealsFirst(): string[] {
    const deals = dealCandidates($ducatScan, scope, prefs.minRatio);
    const first = new Set(deals);
    return [...deals, ...scopeSlugs.filter((slug) => !first.has(slug))];
  }

  /** A full scan every half hour; in between only the parts that had a deal. */
  function autoRefresh(): void {
    const state = $ducatScan;
    if (state.scanning || scope.length === 0) return;
    const at = Date.now();
    if (state.lastFullScanAt == null || at - state.lastFullScanAt > FULL_SCAN_EVERY_MS) {
      void scanDucatBooks(allPartsDealsFirst(), "all");
      return;
    }
    const missing = scope.some((part) => !state.books[part.slug]);
    if (
      missing ||
      state.lastDealCheckAt == null ||
      at - state.lastDealCheckAt > DEAL_CHECK_EVERY_MS
    ) {
      void scanDucatBooks(dealCandidates(state, scope, prefs.minRatio), "deals");
    }
  }

  function refresh(): void {
    if ($ducatScan.scanning) {
      stopDucatScan();
      return;
    }
    void scanDucatBooks(dealCandidates($ducatScan, scope, prefs.minRatio), "deals");
  }

  function scanAll(): void {
    void scanDucatBooks(allPartsDealsFirst(), "all");
  }

  async function checkSeller(seller: DucatSeller): Promise<void> {
    const userSlug = seller.lines.find((line) => line.entry.userSlug)?.entry.userSlug ?? null;
    const ok = await refreshDucatSeller(
      seller.userName,
      userSlug,
      seller.lines.map((line) => line.slug),
    );
    if (!ok) onFeedback("ducats.sellerFailed");
    else if (!sellers.some((entry) => entry.userName === seller.userName)) {
      onFeedback("ducats.sellerGone");
    }
  }

  function ageText(at: number | null | undefined): string {
    return at != null ? formatLoadAge(at, now, $locale) : "-";
  }

  function toggleTier(tier: number): void {
    const on = prefs.tiers.includes(tier);
    // At least one value stays on, or nothing would ever be scanned.
    if (on && prefs.tiers.length === 1) return;
    prefs.tiers = on
      ? prefs.tiers.filter((entry) => entry !== tier)
      : [...prefs.tiers, tier].sort((a, b) => a - b);
    sellerLimit = MAX_SELLERS;
  }

  function setStatus(next: SellerStatusFilter): void {
    prefs.status = next;
    sellerLimit = MAX_SELLERS;
  }

  function setSort(value: string): void {
    const sortBy = value as DucatSortKey;
    prefs.sortBy = sortBy;
    prefs.sortDirection = ducatSortStart(sortBy);
  }

  function toggleSortDirection(): void {
    prefs.sortDirection = prefs.sortDirection === "asc" ? "desc" : "asc";
  }

  function numberInput(event: Event): number | null {
    const value = (event.currentTarget as HTMLInputElement).valueAsNumber;
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function toggleExpanded(seller: DucatSeller): void {
    const opening = !expanded[seller.userName];
    expanded = { ...expanded, [seller.userName]: opening };
    const checkedAt = $ducatScan.sellerCheckedAt[seller.userName];
    if (opening && (checkedAt == null || Date.now() - checkedAt > SELLER_FRESH_MS)) {
      void checkSeller(seller);
    }
  }

  function isPicked(seller: DucatSeller, line: DucatLine): boolean {
    return !excluded[seller.userName]?.[line.slug];
  }

  function togglePicked(seller: DucatSeller, line: DucatLine): void {
    const current = excluded[seller.userName] ?? {};
    excluded = {
      ...excluded,
      [seller.userName]: { ...current, [line.slug]: !current[line.slug] },
    };
  }

  function quantityOf(seller: DucatSeller, line: DucatLine): number {
    const wanted = quantities[`${seller.userName}:${line.slug}`];
    return clampLineQuantity(line.entry, wanted ?? line.entry.quantity);
  }

  function setQuantity(seller: DucatSeller, line: DucatLine, event: Event): void {
    const value = (event.currentTarget as HTMLInputElement).valueAsNumber;
    quantities = {
      ...quantities,
      [`${seller.userName}:${line.slug}`]: clampLineQuantity(line.entry, value),
    };
  }

  function picks(seller: DucatSeller): Array<{ line: DucatLine; quantity: number }> {
    return seller.lines
      .filter((line) => isPicked(seller, line))
      .map((line) => ({ line, quantity: quantityOf(seller, line) }));
  }

  function whispers(seller: DucatSeller): string[] {
    const picked = picks(seller);
    const total = sumLines(picked);
    return ducatWhisper(
      seller.userName,
      picked.map(({ line, quantity }) =>
        whisperLineText(line.name, quantity, linePlatinum(line.entry, quantity)),
      ),
      total.platinum,
    );
  }

  function onFeedback(key: MessageKey): void {
    feedbackKey = key;
    if (feedbackTimer) clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      feedbackKey = null;
      feedbackTimer = null;
    }, 2_500);
  }

  async function copyWhisper(text: string, key: string): Promise<void> {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copiedKey = key;
        if (copiedTimer) clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
          copiedKey = null;
          copiedTimer = null;
        }, 1_600);
        onFeedback("browse.whisperCopied");
        return;
      }
      onFeedback("common.clipboardUnavailableInThisEnvironment");
    } catch {
      onFeedback("common.failedToCopyWhisper");
    }
  }

  function openProfile(userName: string): void {
    send("open-external", `https://warframe.market/profile/${encodeURIComponent(userName)}`);
  }

  function partLabel(line: DucatLine): string {
    const ref = catalog[line.slug]?.gameRef;
    const dbEntry = ref ? $itemDb[ref] : undefined;
    return itemLabel(dbEntry ?? { name: line.name });
  }

  function thumbOf(slug: string): { src: string | null; fallback: string | null } {
    const ref = catalog[slug];
    return {
      src: ref?.thumb ?? null,
      fallback: ref?.gameRef ? ($itemDb[ref.gameRef]?.imageUrl ?? null) : null,
    };
  }

  function fmt(value: number): string {
    return value.toLocaleString($locale);
  }

  function ratioText(value: number): string {
    return value.toLocaleString($locale, { maximumFractionDigits: 1, minimumFractionDigits: 1 });
  }
</script>

<div class="grid gap-3" data-ducat-deals>
  <div
    class="flex flex-wrap items-end justify-between gap-3 rounded-xl border border-border bg-bg-surface p-4"
    data-ducat-filters
  >
    <div class="flex flex-wrap items-end gap-x-4 gap-y-2">
      <label class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("ducats.minRatio")}</span
        >
        <input
          class={INPUT_CLASS}
          type="number"
          min="0"
          step="0.5"
          placeholder={$translate("filters.any")}
          value={prefs.minRatio ?? ""}
          data-ducat-min-ratio
          oninput={(event) => {
            prefs.minRatio = numberInput(event);
            sellerLimit = MAX_SELLERS;
          }}
        />
      </label>
      <label class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("ducats.maxUnitPrice")}</span
        >
        <span class="flex items-center gap-1.5">
          <input
            class={INPUT_CLASS}
            type="number"
            min="0"
            placeholder={$translate("filters.any")}
            value={prefs.maxUnitPrice ?? ""}
            data-ducat-max-price
            oninput={(event) => {
              prefs.maxUnitPrice = numberInput(event);
              sellerLimit = MAX_SELLERS;
            }}
          />
          <span class="text-xs text-text-muted">p</span>
        </span>
      </label>
      <div class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("ducats.ducatValue")}</span
        >
        <div class="filter-tabs">
          {#each DUCAT_TIERS as tier (tier)}
            <button
              type="button"
              class="filter-tab"
              class:active={prefs.tiers.includes(tier)}
              aria-pressed={prefs.tiers.includes(tier)}
              data-ducat-tier={tier}
              onclick={() => toggleTier(tier)}>{tier}</button
            >
          {/each}
        </div>
      </div>
      <div class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("browse.status")}</span
        >
        <div class="filter-tabs">
          {#each STATUS_OPTIONS as option (option.value)}
            <button
              type="button"
              class="filter-tab"
              class:active={prefs.status === option.value}
              aria-pressed={prefs.status === option.value}
              data-ducat-status={option.value}
              onclick={() => setStatus(option.value)}>{$translate(option.labelKey)}</button
            >
          {/each}
        </div>
      </div>
      <label class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("ducats.minItems")}</span
        >
        <input
          class={INPUT_CLASS}
          type="number"
          min="1"
          placeholder={$translate("filters.any")}
          value={prefs.minItems ?? ""}
          data-ducat-min-items
          oninput={(event) => {
            prefs.minItems = numberInput(event);
            sellerLimit = MAX_SELLERS;
          }}
        />
      </label>
      <label class="grid gap-1">
        <span class="text-xs uppercase tracking-[0.05em] text-text-muted"
          >{$translate("ducats.maxTotal")}</span
        >
        <span class="flex items-center gap-1.5">
          <input
            class={INPUT_CLASS}
            type="number"
            min="0"
            placeholder={$translate("filters.any")}
            value={prefs.maxTotal ?? ""}
            data-ducat-max-total
            oninput={(event) => {
              prefs.maxTotal = numberInput(event);
              sellerLimit = MAX_SELLERS;
            }}
          />
          <span class="text-xs text-text-muted">p</span>
        </span>
      </label>
    </div>
    <div class="ml-auto" data-ducat-sort>
      <SortControl
        value={prefs.sortBy}
        options={sortOptions}
        direction={prefs.sortDirection}
        onSelect={setSort}
        onToggleDirection={toggleSortDirection}
      />
    </div>
    <div
      class="flex w-full flex-wrap items-center justify-end gap-2 text-xs text-text-muted"
      data-ducat-scan
    >
      {#if $ducatScan.partsFailed}
        <span class="text-danger">{$translate("ducats.partsFailed")}</span>
      {:else if $ducatScan.scanning}
        <span data-ducat-progress={$ducatScan.scanning}
          >{$translate(
            $ducatScan.scanning === "all" ? "ducats.scanningAll" : "ducats.scanningDeals",
            { done: fmt($ducatScan.done), total: fmt($ducatScan.total) },
          )}</span
        >
      {:else if $ducatScan.lastDealCheckAt != null}
        <span data-ducat-checked
          >{$translate("ducats.checkedStatus", {
            deals: ageText($ducatScan.lastDealCheckAt),
            all: ageText($ducatScan.lastFullScanAt),
          })}</span
        >
      {/if}
      {#if $ducatScan.failed > 0 && !$ducatScan.scanning}
        <span class="text-warning" data-ducat-failed={$ducatScan.failed}
          >{$translate("ducats.someFailed", { count: $ducatScan.failed })}</span
        >
      {/if}
      {#if !$ducatScan.scanning}
        <button class="link-btn" data-ducat-scan-all onclick={scanAll}
          >{$translate("ducats.scanAll")}</button
        >
      {/if}
      <button class="btn-secondary btn-sm" data-ducat-refresh onclick={refresh}
        >{$ducatScan.scanning ? $translate("ducats.stop") : $translate("common.refresh")}</button
      >
    </div>
  </div>

  {#if feedbackKey}
    <div
      class="rounded-lg border border-accent-dim bg-accent-glow px-3 py-2 text-center text-xs font-semibold text-accent-bright"
      data-ducat-feedback
    >
      {$translate(feedbackKey)}
    </div>
  {/if}

  {#if sellers.length > 0}
    <div class="flex items-center gap-1.5 text-sm text-text-secondary" data-ducat-summary>
      {$translate("ducats.summary", {
        sellers: fmt(sellers.length),
        ducats: fmt(totals.ducats),
        platinum: fmt(totals.platinum),
      })}
    </div>
  {/if}

  {#if parts.length === 0 && !$ducatScan.partsFailed}
    <div
      class="rounded-xl border border-dashed border-border bg-bg-soft px-4 py-6 text-center text-sm text-text-secondary"
    >
      {$translate("common.loadingListings")}
    </div>
  {:else if sellers.length === 0}
    <div
      class="rounded-xl border border-dashed border-border bg-bg-soft px-4 py-6 text-center text-sm text-text-secondary"
      data-ducat-empty
    >
      {$ducatScan.scanning ? $translate("common.loadingListings") : $translate("ducats.empty")}
    </div>
  {:else}
    {#each shown as seller (seller.userName)}
      {@const open = expanded[seller.userName] === true}
      <div
        class="overflow-hidden rounded-xl border bg-bg-surface {open
          ? 'border-border-strong'
          : 'border-border'}"
        data-ducat-seller={seller.userName}
      >
        <div class="flex flex-wrap items-center gap-4 px-4 py-3">
          <div class="flex min-w-[220px] items-center gap-2">
            <span
              class="relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-bg-raised text-[10px] font-bold text-text-muted"
              >{seller.userName.slice(0, 1).toUpperCase()}</span
            >
            <button
              type="button"
              class="link-btn font-semibold"
              title={$translate("browse.openProfile")}
              onclick={() => openProfile(seller.userName)}>{seller.userName}</button
            >
            <span
              class="text-xs font-semibold uppercase tracking-[0.04em] {seller.status === 'ingame'
                ? 'text-success'
                : seller.status === 'online'
                  ? 'text-info'
                  : 'text-text-muted'}">{$translate(sellerStatusLabelKey(seller.status))}</span
            >
          </div>
          <div class="flex gap-1">
            {#each seller.lines.slice(0, THUMBS_PER_CARD) as line (line.slug)}
              {@const art = thumbOf(line.slug)}
              <span
                class="flex h-[30px] w-[30px] items-center justify-center overflow-hidden rounded-md border border-border bg-bg-raised"
                title={partLabel(line)}
              >
                <ItemImage
                  src={art.src}
                  fallbackSrc={art.fallback}
                  alt={partLabel(line)}
                  cls="!h-[26px] !w-[26px]"
                />
              </span>
            {/each}
          </div>
          <div class="ml-auto flex flex-wrap items-center gap-5 font-display text-lg font-bold">
            <span class="text-sm font-normal text-text-secondary"
              >{$translate("ducats.itemsParts", {
                items: seller.lines.length,
                parts: seller.parts,
              })}</span
            >
            <span
              class="inline-flex items-center gap-1 text-text-primary"
              data-ducat-total-ducats={seller.totalDucats}
              ><img src={STAT_ICON_URLS.ducatsDelta} alt="" class="h-5 w-5" />{fmt(
                seller.totalDucats,
              )}</span
            >
            <span
              class="inline-flex items-center gap-1 text-accent"
              data-ducat-total-plat={seller.totalPlatinum}
              >{fmt(seller.totalPlatinum)}<img
                src={PLATINUM_ICON_URL}
                alt=""
                class="h-[18px] w-[18px]"
              /></span
            >
            <span
              class="rounded-full border px-2 py-px font-display text-sm font-bold {seller.ratio >=
              18
                ? 'border-success text-success'
                : 'border-accent text-accent'}"
              data-ducat-ratio={seller.ratio.toFixed(1)}
              >{$translate("ducats.ratioBadge", { ratio: ratioText(seller.ratio) })}</span
            >
            <button
              type="button"
              class="btn-secondary btn-sm min-w-[104px]"
              aria-expanded={open}
              data-ducat-expand
              onclick={() => toggleExpanded(seller)}
              >{open ? $translate("ducats.collapse") : $translate("common.details")}</button
            >
          </div>
        </div>

        {#if open}
          {@const picked = picks(seller)}
          {@const sum = sumLines(picked)}
          {@const messages = whispers(seller)}
          <div class="overflow-x-auto border-t border-border">
            <table class="w-full border-collapse text-sm">
              <thead>
                <tr
                  class="bg-bg-raised text-left text-xs uppercase tracking-[0.05em] text-text-muted [&>th]:px-3 [&>th]:py-2 [&>th]:font-semibold"
                >
                  <th class="w-9"></th>
                  <th>{$translate("common.item")}</th>
                  <th class="text-right">{$translate("common.ducats")}</th>
                  <th class="text-right">{$translate("browse.col.qty")}</th>
                  <th class="text-right">{$translate("browse.col.unitPrice")}</th>
                  <th class="text-right">{$translate("ducats.sort.ratio")}</th>
                  <th class="text-right">{$translate("ducats.lineTotal")}</th>
                </tr>
              </thead>
              <tbody>
                {#each seller.lines as line (line.slug)}
                  {@const on = isPicked(seller, line)}
                  {@const quantity = quantityOf(seller, line)}
                  {@const art = thumbOf(line.slug)}
                  <tr
                    class="border-t border-border/60 bg-bg-surface transition-colors duration-100 hover:bg-surface-hover [&>td]:px-3 [&>td]:py-2 {on
                      ? ''
                      : 'opacity-40'}"
                    data-ducat-line={line.slug}
                  >
                    <td>
                      <input
                        type="checkbox"
                        class="h-4 w-4 accent-[var(--accent)]"
                        checked={on}
                        aria-label={partLabel(line)}
                        data-ducat-pick={line.slug}
                        onchange={() => togglePicked(seller, line)}
                      />
                    </td>
                    <td>
                      <span class="flex items-center gap-2">
                        <span
                          class="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded border border-border bg-surface-card"
                        >
                          <ItemImage
                            src={art.src}
                            fallbackSrc={art.fallback}
                            alt={partLabel(line)}
                            cls="max-h-full max-w-full"
                          />
                        </span>
                        <span class="font-semibold">{partLabel(line)}</span>
                      </span>
                    </td>
                    <td class="text-right">
                      <span class="inline-flex items-center gap-1"
                        ><img
                          src={STAT_ICON_URLS.ducatsDelta}
                          alt=""
                          class="h-4 w-4"
                        />{line.ducats}</span
                      >
                    </td>
                    <td class="text-right">
                      {#if line.entry.quantity > Math.max(1, line.entry.perTrade)}
                        <input
                          class="{INPUT_CLASS} text-right"
                          type="number"
                          min={Math.max(1, line.entry.perTrade)}
                          max={line.entry.quantity}
                          step={Math.max(1, line.entry.perTrade)}
                          value={quantity}
                          disabled={!on}
                          aria-label={$translate("browse.col.qty")}
                          data-ducat-qty={line.slug}
                          onchange={(event) => setQuantity(seller, line, event)}
                        />
                        <span class="text-xs text-text-muted">/ {line.entry.quantity}</span>
                      {:else}
                        <span class="text-text-secondary">x{quantity}</span>
                      {/if}
                    </td>
                    <td class="text-right font-display text-base font-bold text-accent"
                      >{formatUnitPlatinum(
                        line.entry.unitPlatinum,
                      )}p{#if line.entry.perTrade > 1}<span
                          class="block text-[0.68rem] font-normal text-text-muted"
                          >{$translate("orderbook.perTrade", {
                            count: line.entry.perTrade,
                            platinum: line.entry.platinum,
                          })}</span
                        >{/if}</td
                    >
                    <td class="text-right" data-ducat-line-ratio={line.ratio.toFixed(1)}
                      >{ratioText(line.ratio)}</td
                    >
                    <td class="text-right font-display text-base font-bold"
                      >{on ? `${linePlatinum(line.entry, quantity)}p` : "-"}</td
                    >
                  </tr>
                {/each}
              </tbody>
            </table>
            <div
              class="flex flex-wrap items-center gap-4 border-t border-border bg-bg-raised px-4 py-3"
            >
              <div class="grid gap-1 text-sm" data-ducat-selected={sum.platinum}>
                <div class="font-display text-base font-bold">
                  {$translate("ducats.selected", {
                    items: sum.items,
                    parts: sum.parts,
                    ducats: fmt(sum.ducats),
                    platinum: fmt(sum.platinum),
                    ratio: sum.platinum > 0 ? ratioText(sum.ducats / sum.platinum) : "-",
                  })}
                </div>
                {#if sum.items > 0}
                  <div class="text-xs text-text-muted">
                    {$translate("ducats.trades", { trades: tradesNeeded(sum.items) })}
                  </div>
                {/if}
                <div class="flex items-center gap-2 text-xs text-text-muted">
                  <button
                    class="btn-secondary btn-sm"
                    disabled={$ducatScan.sellerChecking[seller.userName] === true}
                    data-ducat-seller-refresh
                    onclick={() => void checkSeller(seller)}
                    >{$translate("ducats.refreshSeller")}</button
                  >
                  <span data-ducat-seller-checked
                    >{$ducatScan.sellerChecking[seller.userName]
                      ? $translate("ducats.sellerChecking")
                      : $translate("ducats.sellerChecked", {
                          age: ageText($ducatScan.sellerCheckedAt[seller.userName] ?? null),
                        })}</span
                  >
                </div>
              </div>
              <div class="ml-auto grid min-w-[min(520px,100%)] flex-1 gap-2">
                {#each messages as message, index (index)}
                  {@const key = `${seller.userName}:${index}`}
                  <div class="flex items-center gap-2">
                    <div
                      class="flex-1 select-text rounded-lg border border-border bg-bg-surface px-3 py-2 font-mono text-xs text-text-primary"
                      data-ducat-whisper={index}
                    >
                      {message}
                    </div>
                    <button
                      class="{copiedKey === key
                        ? 'btn-success'
                        : 'btn-secondary'} btn-sm min-w-[120px]"
                      data-ducat-copy={index}
                      onclick={() => void copyWhisper(message, key)}
                      >{copiedKey === key
                        ? $translate("common.copied")
                        : messages.length > 1
                          ? $translate("ducats.copyPart", {
                              part: index + 1,
                              total: messages.length,
                            })
                          : $translate("browse.copyWhisper")}</button
                    >
                  </div>
                {/each}
              </div>
            </div>
          </div>
        {/if}
      </div>
    {/each}
    {#if sellers.length > shown.length}
      <div class="text-center text-xs text-text-muted">
        <button class="link-btn" onclick={() => (sellerLimit += MAX_SELLERS)}
          >{$translate("browse.showMore", {
            n: Math.min(MAX_SELLERS, sellers.length - shown.length),
          })}</button
        >
      </div>
    {/if}
  {/if}
</div>
