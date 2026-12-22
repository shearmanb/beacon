import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { openStore, type BeaconStore } from "@beacon/db";
import type { Alert } from "@beacon/shared";
import type { NotificationChannel } from "@beacon/notify";
import { runOnce, type RunContext } from "./run.js";

let server: Server;
let base: string;
let products: Array<Record<string, unknown>> = [];

// Default responder: a healthy products.json. Tests that need path-specific
// behavior (e.g. blocked REST + a working Storefront endpoint) swap `respond`.
const defaultRespond = (_req: IncomingMessage, res: ServerResponse): void => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ products }));
};
let respond: (req: IncomingMessage, res: ServerResponse) => void = defaultRespond;

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => respond(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function shopifyProduct(handle: string, available: boolean) {
  return { handle, title: handle, variants: [{ id: 4001, price: "50.00", available }], images: [] };
}

let store: BeaconStore;
const sent: Array<{ site: string; alert: Alert }> = [];
const channel: NotificationChannel = { name: "test", send: async (site, alert) => void sent.push({ site, alert }) };

function ctx(over: Partial<RunContext> = {}): RunContext {
  return { store, channel, dryRun: false, sleep: async () => {}, selfHeal: { probe: async () => true, redeploy: null }, ...over };
}

beforeEach(async () => {
  store = await openStore({ url: ":memory:" });
  sent.length = 0;
  respond = defaultRespond;
  products = [shopifyProduct("a", true), shopifyProduct("b", true)];
  await store.sites.upsert({
    id: "s1",
    name: "Local Shop",
    intervalMinutes: 20,
    source: { kind: "shopify_rest", baseUrl: base },
  });
});
afterEach(() => store.close());

describe("runOnce", () => {
  it("baselines on the first check (quiet mode) — products recorded, no Discord pings", async () => {
    const res = await runOnce(ctx());
    expect(res.checked).toBe(1);
    const state = await store.state.load("s1");
    expect(Object.keys(state?.products ?? {}).sort()).toEqual(["a", "b"]);
    // baseline recorded in history but not sent to Discord
    expect(sent).toHaveLength(0);
    expect((await store.history.recent()).some((h) => h.type === "baseline")).toBe(true);
  });

  it("skips a site that was just checked, until a run_now command clears it", async () => {
    await runOnce(ctx()); // baseline
    const second = await runOnce(ctx());
    expect(second.checked).toBe(0); // shouldCheck gate

    products = [shopifyProduct("a", true), shopifyProduct("b", true), shopifyProduct("c", true)];
    await store.commands.enqueue("run_now", "s1");
    const third = await runOnce(ctx());
    expect(third.checked).toBe(1);
    expect(sent.map((s) => s.alert.type)).toEqual(["new_product"]); // "c" is new
    expect(sent[0]?.alert.product.handle).toBe("c");
  });

  it("dry-run computes but persists nothing and sends nothing", async () => {
    const res = await runOnce(ctx({ dryRun: true }));
    expect(res.checked).toBe(1);
    expect(await store.state.load("s1")).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it("auto-offs an expired imminent site and fires imminent_timeout", async () => {
    await store.sites.upsert({
      id: "s1",
      name: "Local Shop",
      intervalMinutes: 20,
      imminent: true,
      imminentIntervalMinutes: 2,
      imminentDurationMinutes: 20,
      imminentSince: new Date(Date.now() - 30 * 60_000).toISOString(),
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await runOnce(ctx());
    expect((await store.sites.get("s1"))?.definition.imminent).toBe(false);
    expect(sent.some((s) => s.alert.type === "imminent_timeout")).toBe(true);
  });

  it("imminent bypasses a circuit-breaker cooldown that would skip a non-imminent site", async () => {
    // A live 30-min cooldown sits on the site.
    await store.state.save("s1", {
      lastChecked: new Date(Date.now() - 60 * 60_000).toISOString(),
      products: {},
      cooldownUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
      cooldownLevel: 2,
    });

    // Non-imminent: the cooldown is honored, so the site is skipped.
    expect((await runOnce(ctx())).checked).toBe(0);

    // Flip to imminent (definition only — the cooldown state is untouched).
    await store.sites.upsert({
      id: "s1",
      name: "Local Shop",
      imminent: true,
      imminentIntervalMinutes: 1,
      imminentDurationMinutes: 20,
      imminentSince: new Date().toISOString(),
      source: { kind: "shopify_rest", baseUrl: base },
    });

    // Imminent: the cooldown is bypassed, so the launch window keeps checking.
    expect((await runOnce(ctx())).checked).toBe(1);
  });

  it("clamps a long cooldown to 15m when the schedule is a tight drop-window cadence", async () => {
    // A 5-min cadence (drop window) with a 170-min cooldown stored and the last
    // attempt 20 min ago: the 15-min clamp has elapsed, so the site checks.
    await store.sites.upsert({
      id: "s1",
      name: "Local Shop",
      intervalMinutes: 5,
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await store.state.save("s1", {
      lastChecked: new Date(Date.now() - 20 * 60_000).toISOString(),
      products: {},
      cooldownUntil: new Date(Date.now() + 170 * 60_000).toISOString(),
      cooldownLevel: 4,
    });
    expect((await runOnce(ctx())).checked).toBe(1);

    // Control: the same cooldown under a relaxed 60-min cadence honors the
    // full ladder and stays skipped.
    await store.sites.upsert({
      id: "s1",
      name: "Local Shop",
      intervalMinutes: 60,
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await store.state.save("s1", {
      lastChecked: new Date(Date.now() - 20 * 60_000).toISOString(),
      products: {},
      cooldownUntil: new Date(Date.now() + 170 * 60_000).toISOString(),
      cooldownLevel: 4,
    });
    expect((await runOnce(ctx())).checked).toBe(0);
  });

  it("set_imminent command toggles imminent on with a timestamp", async () => {
    await store.commands.enqueue("set_imminent", "s1", { imminent: true });
    const res = await runOnce(ctx());
    const def = (await store.sites.get("s1"))?.definition;
    expect(def?.imminent).toBe(true);
    expect(typeof def?.imminentSince).toBe("string");
    expect(res.anyImminentActive).toBe(true);
  });

  it("host-level pin propagation: a flap-pin on one site pre-pins armed siblings on the same host", async () => {
    const norm = (h: string) => ({ handle: h, title: h, url: `${base}/products/${h}`, tags: [], available: true, minPrice: 50 });
    const fb = { domain: "x.myshopify.com", accessTokenRef: "sp_token", endpoint: `${base}/api/graphql` };
    await store.secrets.set("sp_token", "tok");
    // Replaces the default "s1" from beforeEach. s3 shares the host but has NO
    // fallback armed — propagation must leave it alone.
    await store.sites.upsert({ id: "s1", name: "Flapper", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base, storefrontFallback: fb } });
    await store.sites.upsert({ id: "s2", name: "Sibling", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base, storefrontFallback: fb } });
    await store.sites.upsert({ id: "s3", name: "Unarmed", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base } });

    const now = Date.now();
    // Flapper: due for a check, already 2 via-flips in the window → this check's
    // failover is flip #3 → flap-pin.
    await store.state.save("s1", {
      lastChecked: new Date(now - 60 * 60_000).toISOString(),
      products: { a: norm("a") },
      viaFlips: [new Date(now - 2 * 3_600_000).toISOString(), new Date(now - 1 * 3_600_000).toISOString()],
    });
    // Sibling: NOT due this pass (fresh lastChecked) — propagation must still reach it.
    await store.state.save("s2", {
      lastChecked: new Date().toISOString(),
      products: { a: norm("a") },
    });
    // Unarmed sibling: same host, no fallback — must not be touched.
    await store.state.save("s3", {
      lastChecked: new Date().toISOString(),
      products: { a: norm("a") },
    });

    // REST is blocked (403) everywhere; the Storefront endpoint answers.
    respond = (req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/api/graphql")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { products: { pageInfo: { hasNextPage: false }, nodes: [
          { handle: "a", title: "a", availableForSale: true },
        ] } } }));
        return;
      }
      res.writeHead(403);
      res.end("blocked");
    };

    const res = await runOnce(ctx());
    expect(res.checked).toBeGreaterThanOrEqual(1);

    // Flapper pinned itself, with the one explanatory note recorded to history.
    // self_healed is history-only now (operator's call: page only real problems),
    // so the flap-pin explanation is stored but never sent to Discord.
    const s1 = await store.state.load("s1");
    expect(s1?.preferFallback).toBe(true);
    expect(sent.filter((s) => s.alert.type === "self_healed")).toHaveLength(0);
    const s1History = (await store.history.recent()).filter((h) => h.siteId === "s1");
    expect(
      s1History.some(
        (h) => h.type === "self_healed" && ((h.payload as { note?: string })?.note ?? "").includes("flapping"),
      ),
    ).toBe(true);

    // Sibling got pre-pinned without being checked, quietly.
    const s2 = await store.state.load("s2");
    expect(s2?.preferFallback).toBe(true);
    expect(typeof s2?.lastRestProbeAt).toBe("string");
    expect(sent.filter((s) => s.site === "Sibling")).toHaveLength(0);
    const s2History = (await store.history.recent()).filter((h) => h.siteId === "s2");
    expect(s2History.some((h) => h.type === "self_healed")).toBe(true);

    // The un-armed same-host site is left alone.
    const s3 = await store.state.load("s3");
    expect(s3?.preferFallback).toBeFalsy();
  });

  it("quiet events reach history but are never sent to Discord", async () => {
    // Prev state: on the fallback channel, with a self_healed ping sent 10 min
    // ago. REST (the local server) answers -> recovery transition -> the event
    // is damped (quiet) -> history yes, Discord no.
    await store.state.save("s1", {
      lastChecked: new Date(Date.now() - 60 * 60_000).toISOString(),
      products: { a: { handle: "a", title: "a", url: `${base}/products/a`, tags: [], available: true, minPrice: 50 },
                  b: { handle: "b", title: "b", url: `${base}/products/b`, tags: [], available: true, minPrice: 50 } },
      fetchVia: "storefront_fallback",
      lastSelfHealedPingAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.type === "self_healed")).toHaveLength(0);
    expect((await store.history.recent()).some((h) => h.type === "self_healed")).toBe(true);
  });

  it("collapses an all-sites-failing pass into one system_degraded page (2d)", async () => {
    // Disable the working site; add two sites pointing at a dead port so both fail.
    await store.sites.setEnabled("s1", false);
    // Connection refused → fast failure. Two DIFFERENT stores: that is what
    // makes it "the network", not one blocked host.
    await store.sites.upsert({ id: "d1", name: "Dead One", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://127.0.0.1:9" } });
    await store.sites.upsert({ id: "d2", name: "Dead Two", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://localhost:9" } });

    const res = await runOnce(ctx());
    expect(res.checked).toBe(2);
    const types = sent.map((s) => s.alert.type);
    expect(types).toContain("system_degraded");
    // The per-site errors are suppressed in favor of the single aggregate page.
    expect(types).not.toContain("site_error");
    expect(types.filter((t) => t === "system_degraded")).toHaveLength(1);
    // And it's recorded in history under a null siteId.
    expect((await store.history.recent()).some((h) => h.type === "system_degraded")).toBe(true);
  });

  it("systemic episode: names the cause, redeploys itself once after 30 min, then sends an all-clear", async () => {
    await runOnce(ctx()); // a healthy pass first: re-arms the systemic page
    await store.sites.setEnabled("s1", false);
    await store.sites.upsert({ id: "d1", name: "Dead One", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://127.0.0.1:9" } });
    await store.sites.upsert({ id: "d2", name: "Dead Two", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://localhost:9" } });
    let redeploys = 0;
    const selfHeal = { probe: async () => true, redeploy: async () => void redeploys++ };

    await runOnce(ctx({ selfHeal }));
    const first = sent.find((s) => s.alert.type === "system_degraded")!.alert.product.note!;
    expect(first).toContain("could be reached");
    expect(first).toContain("ECONNREFUSED"); // every line names its error
    expect(first).not.toMatch(/: *$/m);
    expect(first).toContain("redeploys itself once");
    expect(redeploys).toBe(0); // not on the first pass

    // 31 minutes on and still unreachable → exactly one redeploy, latched.
    const blob = JSON.parse((await store.meta.get("systemic_episode"))!);
    blob.open.since = new Date(Date.now() - 31 * 60_000).toISOString();
    await store.meta.set("systemic_episode", JSON.stringify(blob));
    sent.length = 0;
    for (let pass = 0; pass < 2; pass++) {
      for (const id of ["d1", "d2"]) await store.commands.enqueue("run_now", id);
      await runOnce(ctx({ selfHeal }));
    }
    expect(redeploys).toBe(1);
    expect(sent.filter((s) => s.alert.product.title === "Auto-redeploy")).toHaveLength(1);

    // Recovery: one all-clear with the duration, and the episode is closed.
    sent.length = 0;
    await store.sites.setEnabled("s1", true);
    await store.commands.enqueue("run_now", "s1");
    await runOnce(ctx({ selfHeal }));
    const clear = sent.filter((s) => s.alert.type === "site_recovered" && s.site === "Beacon worker");
    expect(clear).toHaveLength(1);
    expect(clear[0]!.alert.product.note).toMatch(/lasted about 3\d min, and Beacon redeployed itself/);
    expect(JSON.parse((await store.meta.get("systemic_episode"))!).open).toBeNull();
  });

  it("no redeploy when the control host is unreachable too, or when it is not armed", async () => {
    await runOnce(ctx()); // a healthy pass first: re-arms the systemic page
    await store.sites.setEnabled("s1", false);
    await store.sites.upsert({ id: "d1", name: "Dead One", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://127.0.0.1:9" } });
    await store.sites.upsert({ id: "d2", name: "Dead Two", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: "http://localhost:9" } });
    await store.meta.set("systemic_episode", JSON.stringify({ open: { since: new Date(Date.now() - 3_600_000).toISOString() }, lastRedeployAt: null }));
    let redeploys = 0;
    await runOnce(ctx({ selfHeal: { probe: async () => false, redeploy: async () => void redeploys++ } }));
    expect(redeploys).toBe(0);
    const note = sent.find((s) => s.alert.type === "system_degraded")!.alert.product.note!;
    expect(note).toContain("outbound network is down");
  });

  it("does not call two failing checkers on ONE store a systemic failure", async () => {
    await store.sites.setEnabled("s1", false);
    const dead = "http://127.0.0.1:9";
    for (const id of ["d1", "d2"]) {
      await store.sites.upsert({ id, name: id, intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: dead } });
      await store.state.save(id, { lastChecked: null, lastSuccessAt: new Date().toISOString(), products: {}, consecutiveErrors: 4 });
    }
    await runOnce(ctx());
    const types = sent.map((s) => s.alert.type);
    expect(types).not.toContain("system_degraded");
    // Each checker pages for itself, carrying the host-level note.
    expect(types.filter((t) => t === "site_error")).toHaveLength(2);
    expect(sent[0]!.alert.product.note).toContain("Host-level");
  });

  // ── Alert delivery (2026-11-13) ───────────────────────────────────────────
  const newDrop = async (n = 1) => {
    await runOnce(ctx()); // baseline
    products = [...products, ...Array.from({ length: n }, (_, i) => shopifyProduct(`drop${i}`, true))];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
  };
  const flaky = (failures: number): NotificationChannel => {
    let left = failures;
    return {
      name: "flaky",
      send: async (site, alert) => {
        if (left-- > 0) throw new Error("Discord webhook returned 502");
        sent.push({ site, alert });
      },
    };
  };

  it("parks an alert whose Discord send failed and delivers it on the next pass", async () => {
    await newDrop();
    const channel = flaky(1);
    await runOnce(ctx({ channel }));
    expect(sent).toHaveLength(0);

    await runOnce(ctx({ channel })); // nothing due — the outbox alone delivers
    expect(sent).toHaveLength(1);
    expect(sent[0]!.alert.type).toBe("new_product");
    expect(sent[0]!.alert.product.title).toBe("drop0");
    expect(sent[0]!.site).toContain("delayed");

    await runOnce(ctx({ channel })); // delivered once, not again
    expect(sent).toHaveLength(1);
  });

  it("keeps a failed digest for retry instead of losing the whole drop", async () => {
    await newDrop(9);
    const channel = flaky(1);
    await runOnce(ctx({ channel }));
    expect(sent).toHaveLength(0);
    await runOnce(ctx({ channel }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.alert.product.title).toContain("9 changes");
  });

  it("one site's storage error neither starves the sites after it nor loses alerts already saved", async () => {
    await newDrop();
    await store.sites.upsert({ id: "s0", name: "Broken Row", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base } });
    await store.sites.upsert({ id: "s2", name: "After", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base } });
    const realSave = store.state.save.bind(store.state);
    store.state.save = async (id, state) => {
      if (id === "s0") throw new Error("SQLITE_BUSY");
      return realSave(id, state);
    };
    await expect(runOnce(ctx())).rejects.toThrow("SQLITE_BUSY"); // still counted by the loop
    // s1's drop was dispatched, and s2 (after the broken row) was still checked.
    expect(sent.map((s) => s.alert.product.title)).toContain("drop0");
    expect(await store.state.load("s2")).toBeTruthy();
  });

  // ── Blind-time invariant (2026-09) ────────────────────────────────────────
  it("pages once when guards compose into a blackout (cooldown + sub-threshold errors)", async () => {
    const ago = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    // Jul 22 shape: last good check 3 h ago, 3 failures (< the 5 page threshold),
    // now held by a long cooldown so the loop skips it — nothing else would page.
    await store.state.save("s1", {
      lastChecked: ago(20),
      lastSuccessAt: ago(180),
      products: {},
      consecutiveErrors: 3,
      lastError: "HTTP 503",
      cooldownUntil: new Date(Date.now() + 120 * 60_000).toISOString(),
    });
    const res = await runOnce(ctx());
    expect(res.checked).toBe(0); // skipped by cooldown
    const pages = sent.filter((s) => s.alert.type === "site_error");
    expect(pages).toHaveLength(1);
    expect(pages[0]!.alert.product.note).toContain("Blind for 3.0 h");
    expect(pages[0]!.alert.product.note).toContain("cooldown");

    // Same pass state next loop: still blind, but no second page inside 24 h.
    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.type === "site_error")).toHaveLength(1);

    // Recovery closes it like any other health page.
    await store.state.save("s1", { ...(await store.state.load("s1"))!, cooldownUntil: null, lastChecked: null });
    await runOnce(ctx());
    expect(sent.map((s) => s.alert.type)).toContain("site_recovered");
  });

  it("a re-enabled site's blind clock starts at the re-enable, not a weeks-old success", async () => {
    await store.state.save("s1", {
      lastChecked: new Date(Date.now() - 5 * 60_000).toISOString(),
      lastSuccessAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      enabledAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      products: {},
      consecutiveErrors: 1,
    });
    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.product.note?.includes("Blind"))).toHaveLength(0);
  });

  it("stays silent for a healthy site and within the interval-scaled threshold", async () => {
    await runOnce(ctx()); // baseline — lastSuccessAt = now
    await runOnce(ctx());
    // 50 min without success on a 20m site is under max(90m, 3×20m).
    await store.state.save("s1", {
      ...(await store.state.load("s1"))!,
      lastSuccessAt: new Date(Date.now() - 50 * 60_000).toISOString(),
    });
    await runOnce(ctx());
    expect(sent).toHaveLength(0);
  });

  // ── Cross-site duplicate suppression (2b) ─────────────────────────────────
  it("pages once when two checkers on the same host see the same product", async () => {
    // Two sites, same host, overlapping rosters — the sharedpour.com shape.
    await store.sites.upsert({
      id: "s2",
      name: "Local Shop (second view)",
      intervalMinutes: 20,
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await runOnce(ctx()); // baseline both
    products = [...products, shopifyProduct("newbottle", true)];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
    await store.state.save("s2", { ...(await store.state.load("s2"))!, lastChecked: null });

    await runOnce(ctx());
    const pages = sent.filter((s) => s.alert.type === "new_product");
    expect(pages).toHaveLength(1); // one drop, one ping — not one per checker
    // But BOTH sites still recorded it: nothing is hidden from the dashboard.
    const rows = (await store.history.recent(50)).filter((h) => h.type === "new_product");
    expect(rows.map((r) => r.siteId).sort()).toEqual(["s1", "s2"]);
  });

  it("a deprecated checker shadowed by a live sibling records history but never pages Discord", async () => {
    // The SharedPour shape on 2026-10-23: the retired "Watchlist" tile was
    // deprecated but still pinging Discord alongside the checker that replaced it.
    await store.sites.upsert({
      id: "s2",
      name: "Local Shop (old watchlist)",
      deprecated: true,
      intervalMinutes: 20,
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await runOnce(ctx()); // baseline both
    products = [...products, shopifyProduct("newbottle", true)];
    // Only the deprecated checker is due — a shadow must not page even when it
    // is the one that sees the drop first.
    await store.state.save("s2", { ...(await store.state.load("s2"))!, lastChecked: null });
    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.type === "new_product")).toHaveLength(0);
    const rows = (await store.history.recent(50)).filter((h) => h.type === "new_product");
    expect(rows.map((r) => r.siteId)).toEqual(["s2"]); // dashboard/history still has it

    // …and its sighting did not consume the dedupe key: the live sibling pages.
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
    await runOnce(ctx());
    const pages = sent.filter((s) => s.alert.type === "new_product");
    expect(pages).toHaveLength(1);
    expect(pages[0]?.site).toBe("Local Shop");
  });

  it("a deprecated checker that is the LAST live one on its store still pages, labelled", async () => {
    await store.sites.upsert({ ...(await store.sites.get("s1"))!.definition, deprecated: true });
    await runOnce(ctx()); // baseline
    products = [...products, shopifyProduct("newbottle", true)];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
    await runOnce(ctx());
    const pages = sent.filter((s) => s.alert.type === "new_product");
    expect(pages).toHaveLength(1);
    expect(pages[0]?.site).toBe("Local Shop (deprecated)");
  });

  it("pages once when two front doors onto one Shopify store see the same product", async () => {
    // thereveries.co + sharedpour.com shape: different public hosts, one
    // backing *.myshopify.com store named in each source's config.
    const fallback = { domain: "shared-pour.myshopify.com", accessTokenRef: "t" };
    const s1 = (await store.sites.get("s1"))!.definition;
    await store.sites.upsert({ ...s1, source: { ...s1.source, storefrontFallback: fallback } });
    await store.sites.upsert({
      id: "s2",
      name: "Same store, other door",
      intervalMinutes: 20,
      source: { kind: "shopify_rest", baseUrl: base.replace("127.0.0.1", "localhost"), storefrontFallback: fallback },
    });
    await runOnce(ctx());
    products = [...products, shopifyProduct("newbottle", true)];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
    await store.state.save("s2", { ...(await store.state.load("s2"))!, lastChecked: null });

    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.type === "new_product")).toHaveLength(1);
  });

  describe("t8ke.com as the preferred shop page", () => {
    const T8KE = "https://t8ke.com/private-selections/purchase-t8ke-releases/";
    let onT8ke: ReturnType<typeof shopifyProduct>[];
    const recheck = async (...ids: string[]) => {
      for (const id of ids) await store.state.save(id, { ...(await store.state.load(id))!, lastChecked: null });
      await runOnce(ctx());
    };
    const pages = () => sent.filter((s) => s.alert.type === "new_product");

    beforeEach(async () => {
      onT8ke = [shopifyProduct("a", true)];
      const domain = "shared-pour.myshopify.com";
      respond = (req, res) => {
        if (req.method !== "POST") return defaultRespond(req, res);
        const nodes = onT8ke.map((p) => ({ title: p.title, handle: p.handle, availableForSale: true, onlineStoreUrl: `https://sharedpour.com/products/${p.handle}` }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { node: { products: { nodes } }, collection: { products: { nodes } } } }));
      };
      const s1 = (await store.sites.get("s1"))!.definition;
      await store.sites.upsert({ ...s1, source: { ...s1.source, storefrontFallback: { domain, accessTokenRef: "t" } } });
      await store.secrets.set("t", "tok");
      await store.sites.upsert({
        id: "t8ke_releases",
        name: "T8KE Releases",
        intervalMinutes: 20,
        source: { kind: "shopify_graphql", domain, accessTokenRef: "t", collectionId: "1", productUrl: T8KE, endpoint: `${base}/api/graphql` },
      });
      await runOnce(ctx()); // baseline both
    });

    it("links to t8ke.com, in one alert, when both sites list the bottle", async () => {
      products = [...products, shopifyProduct("newbottle", true)];
      onT8ke = [...onT8ke, shopifyProduct("newbottle", true)];
      await recheck("s1", "t8ke_releases");
      expect(pages()).toHaveLength(1);
      expect(pages()[0]!.alert.product.frontUrl).toBe(T8KE);
    });

    it("reads t8ke.com on the spot when only SharedPour was due, and still sends one alert", async () => {
      products = [...products, shopifyProduct("newbottle", true)];
      onT8ke = [...onT8ke, shopifyProduct("newbottle", true)];
      await recheck("s1");
      expect(pages().map((p) => p.alert.product.frontUrl)).toEqual([T8KE]);
      await recheck("t8ke_releases"); // its own sighting is now a duplicate
      expect(pages()).toHaveLength(1);
    });

    it("still alerts from SharedPour when t8ke.com can't be read", async () => {
      products = [...products, shopifyProduct("newbottle", true)];
      const prev = respond;
      respond = (req, res) => {
        if (req.method !== "POST") return prev(req, res);
        res.writeHead(500);
        res.end();
      };
      await recheck("s1");
      expect(pages().map((p) => p.alert.product.frontUrl)).toEqual([undefined]);
    });

    it("alerts at once from SharedPour, then once more when t8ke.com lists it", async () => {
      products = [...products, shopifyProduct("newbottle", true)];
      await recheck("s1");
      expect(pages().map((p) => p.alert.product.frontUrl)).toEqual([undefined]);
      onT8ke = [...onT8ke, shopifyProduct("newbottle", true)];
      await recheck("t8ke_releases");
      expect(pages().map((p) => p.alert.product.frontUrl)).toEqual([undefined, T8KE]);
    });

    it("leaves a SharedPour-only bottle on its own link, whatever its title says", async () => {
      products = [...products, shopifyProduct("reveries-t8ke-reserve", true)];
      await recheck("s1", "t8ke_releases");
      expect(pages()).toHaveLength(1);
      expect(pages()[0]!.alert.product.frontUrl).toBeUndefined();
    });
  });

  it("still pages a second restock after a sell-out inside the dedupe window", async () => {
    // Drop-time cart holds: restock → sold out → back again 10 min later is the
    // real buy window and must page every time, not look like a duplicate.
    const recheck = async () => {
      await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
      await runOnce(ctx());
    };
    products = [shopifyProduct("a", false), shopifyProduct("b", true)];
    await runOnce(ctx()); // baseline: a sold out
    products = [shopifyProduct("a", true), shopifyProduct("b", true)];
    await recheck();
    products = [shopifyProduct("a", false), shopifyProduct("b", true)];
    await recheck();
    products = [shopifyProduct("a", true), shopifyProduct("b", true)];
    await recheck();
    // onSoldOut defaults off: the sell-out is silent, yet the second restock still pages.
    expect(sent.map((s) => s.alert.type)).toEqual(["restock", "restock"]);
  });

  it("a failed Discord send doesn't suppress a sibling checker's copy", async () => {
    await store.sites.upsert({ id: "s2", name: "Second view", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: base } });
    await runOnce(ctx()); // baseline both
    products = [...products, shopifyProduct("newbottle", true)];
    for (const id of ["s1", "s2"]) await store.state.save(id, { ...(await store.state.load(id))!, lastChecked: null });
    let calls = 0;
    const flaky: NotificationChannel = {
      name: "flaky",
      send: async (site, alert) => {
        if (calls++ === 0) throw new Error("discord 502");
        sent.push({ site, alert });
      },
    };
    await runOnce(ctx({ channel: flaky }));
    expect(sent.filter((s) => s.alert.type === "new_product")).toHaveLength(1);
  });

  it("respects alerts.dedupeAcrossSites: false on a site that must always page", async () => {
    await store.sites.upsert({
      id: "s2",
      name: "Independent View",
      intervalMinutes: 20,
      alerts: { dedupeAcrossSites: false },
      source: { kind: "shopify_rest", baseUrl: base },
    });
    await runOnce(ctx());
    products = [...products, shopifyProduct("newbottle", true)];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });
    await store.state.save("s2", { ...(await store.state.load("s2"))!, lastChecked: null });

    await runOnce(ctx());
    expect(sent.filter((s) => s.alert.type === "new_product")).toHaveLength(2);
  });

  // ── Per-site digest (3c) ──────────────────────────────────────────────────
  it("collapses a flood of product alerts from one site into a single digest", async () => {
    await runOnce(ctx()); // baseline with 2 products
    products = [...products, ...Array.from({ length: 9 }, (_, i) => shopifyProduct(`drop${i}`, true))];
    await store.state.save("s1", { ...(await store.state.load("s1"))!, lastChecked: null });

    await runOnce(ctx());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.alert.product.title).toContain("9 changes");
    expect(sent[0]!.alert.product.note).toContain("drop0");
    // Each bottle links to its own page, with its cart link beside it.
    expect(sent[0]!.alert.product.note).toMatch(/\[[^\]]*drop0[^\]]*\]\(http[^)]*\/products\/drop0\)/);
    expect(sent[0]!.alert.product.note).toMatch(/Add to Cart\]\(http[^)]*\/cart\/\d+:1\)/);
    // Every individual alert is still in history.
    expect((await store.history.recent(50)).filter((h) => h.type === "new_product")).toHaveLength(9);
  });

  // ── Quarantine (2a) ───────────────────────────────────────────────────────
  const failingSite = async (status: number) => {
    respond = (req, res) => {
      if (req.url?.startsWith("/gone")) {
        res.writeHead(status);
        res.end("nope");
        return;
      }
      defaultRespond(req, res);
    };
    await store.sites.upsert({ id: "dead", name: "Gone Forever", intervalMinutes: 20, source: { kind: "shopify_rest", baseUrl: `${base}/gone` } });
    await store.state.save("dead", {
      lastChecked: null,
      consecutiveErrors: 40,
      errorStreakSince: new Date(Date.now() - 5 * 86_400_000).toISOString(),
      errorAlertSent: true,
      errorAlertAt: new Date().toISOString(),
      errorLog: Array.from({ length: 4 }, () => ({ ts: "t", message: `HTTP ${status}`, statusCode: status })),
    });
  };

  it("auto-disables a site that has failed the same way for days, and pages once", async () => {
    await failingSite(404);
    await runOnce(ctx());
    expect((await store.sites.get("dead"))?.enabled).toBe(false);
    const page = sent.find((s) => s.alert.product.note?.includes("Monitoring PAUSED"));
    expect(page).toBeDefined();
    // A quarantined site is dropped from the pass, so it can't make a healthy
    // pass look systemic or add a phantom checker to the host rollup.
    expect(sent.map((s) => s.alert.type)).not.toContain("system_degraded");
  });

  it("never quarantines a site that is BLOCKED (days of 403s), only broken", async () => {
    await failingSite(403);
    await runOnce(ctx());
    expect((await store.sites.get("dead"))?.enabled).toBe(true);
  });

  it("does not quarantine a site whose failure streak is young", async () => {
    await store.sites.upsert({
      id: "flaky",
      name: "Just Started Failing",
      intervalMinutes: 20,
      source: { kind: "shopify_rest", baseUrl: "http://127.0.0.1:9" },
    });
    await store.state.save("flaky", {
      lastChecked: null,
      consecutiveErrors: 40,
      errorStreakSince: new Date(Date.now() - 3 * 3_600_000).toISOString(), // 3h
    });
    await runOnce(ctx());
    expect((await store.sites.get("flaky"))?.enabled).toBe(true);
  });
});
