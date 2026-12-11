import { describe, it, expect } from "vitest";
import { runSiteCheck, type SiteState } from "./pipeline.js";
import { emptyRealertMs } from "./empty_guard.js";
import { siteDefinitionSchema, type SiteDefinition } from "./schema.js";
import type { FetchResult, SourceAdapter } from "./sources/types.js";
import type { NormalizedProduct } from "@beacon/shared";

function site(over: Record<string, unknown> = {}): SiteDefinition {
  return siteDefinitionSchema.parse({
    id: "t",
    name: "Test Site",
    source: { kind: "shopify_rest", baseUrl: "https://x.com" },
    alerts: { onNew: true, onRestock: true, onSoldOut: true, onSiteReset: true },
    ...over,
  });
}

function prod(handle: string, available: boolean): NormalizedProduct {
  return { handle, title: handle, url: `https://x.com/products/${handle}`, tags: [], available, minPrice: 10 };
}

/** A canned adapter that returns a fixed FetchResult — no network. */
function stub(result: FetchResult): SourceAdapter {
  return { kind: "shopify_rest", fetch: async () => result };
}

describe("runSiteCheck", () => {
  it("emits new_product alerts for products not in previous state", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) } },
      stub({ kind: "products", products: [prod("a", true), prod("b", true)], pageCount: 1 }),
    );
    expect(result.alerts).toEqual([{ type: "new_product", product: prod("b", true) }]);
    expect(Object.keys(result.state.products ?? {}).sort()).toEqual(["a", "b"]);
    expect(result.state.productCount).toBe(2);
  });

  it("alerts carry details + tags; persisted state keeps details, drops tags", async () => {
    const withNotes = { ...prod("b", false), tags: ["Bourbon"], details: "Nose: caramel" };
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) } },
      stub({ kind: "products", products: [prod("a", true), withNotes], pageCount: 1 }),
    );
    expect(result.alerts[0]!.product.details).toBe("Nose: caramel");
    expect(result.alerts[0]!.product.tags).toEqual(["Bourbon"]);
    expect(result.state.products!["b"]).toEqual({ ...prod("b", false), details: "Nose: caramel" });
  });

  it("applies site filters before diffing", async () => {
    const result = await runSiteCheck(
      site({ filters: { titleContains: ["keep"] } }),
      undefined,
      stub({ kind: "products", products: [prod("keep-me", true), prod("drop-me", true)], pageCount: 1 }),
    );
    // "keep-me" title contains "keep"; "drop-me" filtered out.
    expect(Object.keys(result.state.products ?? {})).toEqual(["keep-me"]);
  });

  it("ticks lastChecked and emits nothing on not_modified", async () => {
    const prev: SiteState = {
      lastChecked: "2026-06-22T00:00:00Z",
      products: { a: prod("a", true) },
      httpValidators: { etag: '"v1"', lastModified: null },
    };
    const result = await runSiteCheck(site(), prev, stub({ kind: "not_modified", validators: prev.httpValidators }));
    expect(result.alerts).toEqual([]);
    expect(result.state.products).toEqual(prev.products);
    expect(result.state.lastChecked).not.toBe(prev.lastChecked);
  });

  it("empty-guard preserves products and stays silent below threshold", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) } },
      stub({ kind: "products", products: [], pageCount: 1 }),
    );
    expect(result.alerts).toEqual([]); // streak 1 < threshold 3
    expect(result.state.products).toEqual({ a: prod("a", true) });
    expect(result.state.emptyStreak).toBe(1);
  });

  it("empty-guard fires site_reset once the streak reaches the threshold", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) }, emptyStreak: 2 },
      stub({ kind: "products", products: [], pageCount: 1 }),
    );
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]!.type).toBe("site_reset");
    expect(result.state.products).toEqual({ a: prod("a", true) }); // preserved
    expect(result.state.emptyAlertSent).toBe(true);
  });

  it("empty-guard reminders back off (24h, 48h, … weekly) instead of paging daily", async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    const empty = () => stub({ kind: "products", products: [], pageCount: 1 });
    const base = { lastChecked: hoursAgo(0.1), products: { a: prod("a", true) }, emptyStreak: 50, emptyAlertSent: true };
    // Two alerts already sent: next reminder is due at 48h, not 24h.
    const early = await runSiteCheck(site(), { ...base, emptyAlertAt: hoursAgo(30), emptyAlertCount: 2 }, empty());
    expect(early.alerts).toEqual([]);
    const due = await runSiteCheck(site(), { ...base, emptyAlertAt: hoursAgo(49), emptyAlertCount: 2 }, empty());
    expect(due.alerts).toHaveLength(1);
    expect(due.state.emptyAlertCount).toBe(3);
    expect(emptyRealertMs(1)).toBe(24 * 3_600_000);
    expect(emptyRealertMs(20)).toBe(7 * 24 * 3_600_000); // capped weekly
  });

  it("an empty roster keeps the adapter's channel bookkeeping (a pin survives)", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) }, preferFallback: true, countBaseline: 40 },
      stub({
        kind: "products",
        products: [],
        pageCount: 1,
        via: "storefront_fallback",
        viaReason: "pinned",
        stateExtras: { preferFallback: true, fallbackStreak: 4 },
      } as FetchResult),
    );
    expect(result.state.preferFallback).toBe(true);
    expect(result.state.fallbackStreak).toBe(4);
    expect(result.state.fetchVia).toBe("storefront_fallback");
    expect(result.state.countBaseline).toBe(40);
  });

  it("an empty spell carries the baseline's stamp without refreshing it", async () => {
    const at = "2026-06-21T00:00:00.000Z";
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", products: { a: prod("a", true) }, countBaseline: 40, countBaselineAt: at },
      stub({ kind: "products", products: [], pageCount: 1 }),
    );
    expect(result.state.countBaselineAt).toBe(at);
  });

  it("drift guard still alerts a never-seen product and keeps the ones that went missing", async () => {
    const old: Record<string, NormalizedProduct> = {};
    for (let i = 0; i < 10; i++) old[`old${i}`] = prod(`old${i}`, false);
    const prev: SiteState = {
      lastChecked: "2026-06-22T00:00:00Z",
      products: old,
      countBaseline: 10,
      countBaselineAt: new Date().toISOString(),
      driftStreak: 1,
    };
    const result = await runSiteCheck(
      site(),
      prev,
      stub({ kind: "products", products: [prod("brand-new", true), prod("old3", true)], pageCount: 1 }),
    );
    // Yield 2 vs baseline 10 is "drift" — and still the new bottle + the restock page.
    expect(result.alerts.map((a) => `${a.type}:${a.product.handle ?? ""}`)).toEqual([
      "new_product:brand-new",
      "restock:old3",
      "site_changed:",
    ]);
    expect(Object.keys(result.state.products!)).toHaveLength(11); // 10 kept + 1 new
    expect(result.state.products!["brand-new"]!.available).toBe(true);
    expect(result.state.products!["old3"]!.available).toBe(true);
    expect(result.state.countBaseline).toBe(10);
    // Stored now, so the next check does not alert it a second time.
    const again = await runSiteCheck(
      site(),
      result.state,
      stub({ kind: "products", products: [prod("brand-new", true), prod("old3", true)], pageCount: 1 }),
    );
    expect(again.alerts).toEqual([]);
  });

  it("a new wave after a long empty spell is a normal diff, not drift", async () => {
    const old: Record<string, NormalizedProduct> = {};
    for (let i = 0; i < 8; i++) old[`old${i}`] = prod(`old${i}`, false);
    const result = await runSiteCheck(
      site(),
      {
        lastChecked: "2026-06-22T00:00:00Z",
        products: old,
        countBaseline: 8,
        countBaselineAt: new Date(Date.now() - 30 * 24 * 3_600_000).toISOString(),
        emptyStreak: 3650,
        emptyAlertSent: true,
      },
      stub({ kind: "products", products: [prod("raven-vi-bundle", true)], pageCount: 1 }),
    );
    expect(result.alerts.map((a) => a.type)).toEqual(["new_product"]);
    expect(Object.keys(result.state.products!)).toEqual(["raven-vi-bundle"]);
    expect(result.state.countBaseline).toBe(1);
  });

  it("fires site_reset on an open -> blocked signal transition", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", pageReset: false },
      stub({ kind: "signal", signal: { kind: "blocked", reason: "password wall" } }),
    );
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]!.type).toBe("site_reset");
    expect(result.state.pageReset).toBe(true);
  });

  it("clears a signal silently on recovery", async () => {
    const result = await runSiteCheck(
      site(),
      { lastChecked: "2026-06-22T00:00:00Z", pageReset: true, resetAlertSent: true },
      stub({ kind: "signal", signal: { kind: "open" } }),
    );
    expect(result.alerts).toEqual([]);
    expect(result.state.pageReset).toBe(false);
    expect(result.state.resetAlertSent).toBe(false);
  });
});

// http_status sources carry the content-change knobs (alertOnOpen / watchContentChange),
// so signal transitions are tested against a real http_status site definition.
function statusSite(over: Record<string, unknown> = {}): SiteDefinition {
  return siteDefinitionSchema.parse({
    id: "s",
    name: "Status Site",
    source: { kind: "http_status", url: "https://x.com/shop", blockedWhen: { bodyMatchesAny: ["coming soon"] }, ...over },
    alerts: { onSiteReset: true },
  });
}

describe("runSiteCheck — http_status content-change net", () => {
  it("baseline: first check records a hash and stays silent", async () => {
    const result = await runSiteCheck(
      statusSite(),
      { lastChecked: "t", pageReset: false }, // no prior contentHash
      stub({ kind: "signal", signal: { kind: "open" }, contentHash: "h1", contentLen: 100 }),
    );
    expect(result.alerts).toEqual([]);
    expect(result.state.contentHash).toBe("h1");
  });

  it("fires site_changed (wall lifted) on blocked -> open", async () => {
    const result = await runSiteCheck(
      statusSite(),
      { lastChecked: "t", pageReset: true, resetAlertSent: true, contentHash: "wall", contentLen: 40 },
      stub({ kind: "signal", signal: { kind: "open" }, contentHash: "store", contentLen: 9000 }),
    );
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]!.type).toBe("site_changed");
    expect(result.alerts[0]!.product.note).toMatch(/wall lifted/i);
    expect(result.state.pageReset).toBe(false);
  });

  it("fires site_changed on a content change while open", async () => {
    const result = await runSiteCheck(
      statusSite(),
      { lastChecked: "t", pageReset: false, contentHash: "a", contentLen: 100 },
      stub({ kind: "signal", signal: { kind: "open" }, contentHash: "b", contentLen: 9000 }),
    );
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]!.type).toBe("site_changed");
    expect(result.alerts[0]!.product.note).toMatch(/content changed/i);
  });

  it("stays silent when the fingerprint is unchanged", async () => {
    const result = await runSiteCheck(
      statusSite(),
      { lastChecked: "t", pageReset: false, contentHash: "a", contentLen: 100 },
      stub({ kind: "signal", signal: { kind: "open" }, contentHash: "a", contentLen: 100 }),
    );
    expect(result.alerts).toEqual([]);
  });

  it("contentChangeMinFrac mutes a sub-threshold length wobble", async () => {
    const result = await runSiteCheck(
      statusSite({ contentChangeMinFrac: 0.2 }),
      { lastChecked: "t", pageReset: false, contentHash: "a", contentLen: 100 },
      stub({ kind: "signal", signal: { kind: "open" }, contentHash: "b", contentLen: 105 }), // +5% < 20%
    );
    expect(result.alerts).toEqual([]);
  });

  it("still fires site_reset once on open -> blocked", async () => {
    const result = await runSiteCheck(
      statusSite(),
      { lastChecked: "t", pageReset: false, contentHash: "a", contentLen: 100 },
      stub({ kind: "signal", signal: { kind: "blocked", reason: "coming soon" }, contentHash: "wall", contentLen: 40 }),
    );
    expect(result.alerts).toHaveLength(1);
    expect(result.alerts[0]!.type).toBe("site_reset");
    expect(result.state.pageReset).toBe(true);
  });
});
