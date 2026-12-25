// Config fixes applied at boot — extracted from serve.ts (2026-08-14).
//
// WHY THIS FILE EXISTS
// Beacon's config lives in the datastore, not in the repo, so a config change
// that must reach prod (a source scoped to a collection, a fallback armed, a
// site retired) ships as a small idempotent block that runs on boot. That was
// the right instinct, but seven deploys later it was ~230 lines inside the
// launcher, and two of the blocks had a real bug: they were guarded by "does
// this site exist?", which means DELETING the site on the dashboard silently
// RESURRECTED it on the next deploy.
//
// The shape now:
//   • CORRECTIONS run every boot and are idempotent by inspection ("if the
//     source is still missing X, add X"). They are safe to re-run and they
//     matter: if the volume is ever lost and the DB is re-seeded from the
//     legacy JSON at the repo root, these are what re-apply the fixes the JSON
//     seed doesn't carry. They no-op in microseconds otherwise.
//   • ONE_SHOTS run at most once ever, latched on a `meta` flag. Anything that
//     CREATES, DELETES, or DISABLES a site belongs here, so an operator's later
//     decision on the dashboard is never overridden by a redeploy.
//
// Every fix is individually try/caught: a broken fix must never stop the worker
// from starting.

import type { BeaconStore } from "@beacon/db";

export interface ConfigFix {
  id: string;
  description: string;
  /** Meta key an earlier hand-rolled version of this fix latched on. Checked as
   *  well as the standard `fix:<id>` key so moving a fix into this file never
   *  re-runs it in prod. */
  legacyFlag?: string;
  run: (store: BeaconStore, log: (msg: string) => void) => Promise<void>;
}

const SHAREDPOUR_FALLBACK = {
  domain: "shared-pour.myshopify.com",
  accessTokenRef: "reveries_official_storefront_token",
};

// ── Corrections: idempotent, run every boot ──────────────────────────────────
export const CORRECTIONS: ConfigFix[] = [
  {
    id: "sharedpour_storefront_fallback",
    description: "Arm the Storefront-API fallback on sharedpour.com REST checkers",
    // 2026-07: sharedpour.com's bot protection 403s datacenter IPs, killing the
    // REST checkers while the store loads fine in a browser. The adapter fails
    // over to the token-authenticated GraphQL channel on the canonical
    // myshopify domain when REST is blocked.
    async run(store, log) {
      const secrets = await store.secrets.all();
      if (!secrets[SHAREDPOUR_FALLBACK.accessTokenRef]) {
        log(`Skipping SharedPour fallback — secret "${SHAREDPOUR_FALLBACK.accessTokenRef}" not found.`);
        return;
      }
      for (const row of await store.sites.list()) {
        const src = row.definition.source as Record<string, unknown>;
        if (src["kind"] !== "shopify_rest" || src["storefrontFallback"]) continue;
        if (new URL(String(src["baseUrl"] ?? "")).hostname.replace(/^www\./, "") !== "sharedpour.com") continue;
        await store.sites.upsert({ ...row.definition, source: { ...src, storefrontFallback: SHAREDPOUR_FALLBACK } });
        log(`Amended ${row.id}: added Storefront-API fallback for blocked REST.`);
      }
    },
  },
  {
    id: "reveries_site_status_content_noise",
    description: "Turn off content-change watching on thereveries.co/shop",
    // The Squarespace page rotates a same-length token the fingerprint can't
    // strip, so watchContentChange fired on pure noise (≈61319→61319 chars).
    // The signals that matter (wall up / wall lifted) don't use the hash.
    async run(store, log) {
      const row = await store.sites.get("reveries_site_status");
      const src = row?.definition.source as Record<string, unknown> | undefined;
      if (!row || src?.["kind"] !== "http_status" || src["watchContentChange"] === false) return;
      await store.sites.upsert({ ...row.definition, source: { ...src, watchContentChange: false } });
      log("Amended reveries_site_status: watchContentChange off (same-length token noise).");
    },
  },
  {
    id: "reveries_official_embed_discovery",
    description: "Follow thereveries.co's live Buy Button embed (R2 self-healing)",
    // The shop embeds a single PRODUCT now, not a collection, so the old
    // collection query returned 0 forever. discoverEmbedFrom re-reads the live
    // ShopifyBuyInit block each check and follows whatever is embedded.
    async run(store, log) {
      const row = await store.sites.get("reveries_official");
      const src = row?.definition.source as Record<string, unknown> | undefined;
      if (!row || src?.["kind"] !== "shopify_graphql" || src["discoverEmbedFrom"]) return;
      await store.sites.upsert({
        ...row.definition,
        source: { ...src, productId: "9001382805659", discoverEmbedFrom: "https://www.thereveries.co/shop" },
      });
      await store.state.clear("reveries_official");
      log("Amended reveries_official: product-embed watch + self-healing id discovery (re-baselined).");
    },
  },
  {
    id: "bourbon_concierge_collection_scope",
    description: "Scope thebourbonconcierge.com to /collections/reveries",
    // It scanned the WHOLE catalog (8+ pages of 250) just to keyword-filter for
    // "Reveries", and the host tar-pits deep scan pages while a small probe
    // passes. The dedicated collection makes a check ONE request.
    async run(store, log) {
      const row = await store.sites.get("bourbon_concierge");
      const src = row?.definition.source as Record<string, unknown> | undefined;
      if (!row || src?.["kind"] !== "shopify_rest" || src["collectionPath"]) return;
      await store.sites.upsert({ ...row.definition, source: { ...src, collectionPath: "/collections/reveries" } });
      await store.state.clear("bourbon_concierge");
      log("Amended bourbon_concierge: scoped to /collections/reveries — re-baselined.");
    },
  },
];

// ── One-shots: latched on a meta flag, never re-run ──────────────────────────
export const ONE_SHOTS: ConfigFix[] = [
  {
    id: "deprecate_sharedpour_legacy_20261017",
    description: "Move the pre-consolidation SharedPour checkers to the Deprecated tab",
    // Retired in the Aug 26 4→1 consolidation, re-enabled by the operator on
    // purpose; tagged so their alerts/tiles aren't confused with "SharedPour
    // Watchlist". Only sets the flag — never creates or enables a site.
    async run(store, log) {
      for (const id of ["sharedpour_t8ke", "sharedpour_reveries"]) {
        const row = await store.sites.get(id);
        if (!row || row.definition.deprecated) continue;
        await store.sites.upsert({ ...row.definition, deprecated: true });
        log(`Marked ${id} deprecated.`);
      }
    },
  },
  {
    id: "amendment_cadence_20260716",
    description: "Data-tuned schedules (drop_windows / bar_evening) + site assignment",
    legacyFlag: "amendment_cadence_20260716", // the key serve.ts used before this refactor
    // Mined from the full alert history (May 17 → Jul 15, 49 deduped posting
    // events): 47% of postings land 11:00–13:00 ET, a Reveries evening window
    // runs 17:00–20:00, nothing has EVER posted 22:00–08:00, and Fountain Inn
    // (a bar) posts exclusively 15:24–19:39. One-shot so later manual schedule
    // edits on the dashboard are never overridden by a redeploy.
    async run(store, log) {
      await store.schedules.upsert("drop_windows", {
        label: "📊 Drop Windows (data-tuned)",
        rules: [
          { fromHour: 9, toHour: 13, interval: 5 },
          { fromHour: 17, toHour: 20, interval: 5 },
          { fromHour: 8, toHour: 9, interval: 15 },
          { fromHour: 13, toHour: 17, interval: 15 },
          { fromHour: 20, toHour: 22, interval: 15 },
          { fromHour: 22, toHour: 8, interval: 120 },
          { defaultInterval: 120 },
        ],
      });
      await store.schedules.upsert("bar_evening", {
        label: "🍸 Bar Evening (data-tuned)",
        rules: [
          { fromHour: 15, toHour: 20, interval: 5 },
          { fromHour: 12, toHour: 15, interval: 15 },
          { fromHour: 20, toHour: 22, interval: 15 },
          { fromHour: 22, toHour: 12, interval: 120 },
          { defaultInterval: 120 },
        ],
      });
      const assign: Record<string, string> = {
        sharedpour_t8ke: "drop_windows",
        sharedpour_t8ke_all: "drop_windows",
        sharedpour_reveries: "drop_windows",
        sharedpour_provenance: "drop_windows",
        bourbon_concierge: "drop_windows",
        fountain_inn_dc: "bar_evening",
      };
      for (const [id, schedule] of Object.entries(assign)) {
        const row = await store.sites.get(id);
        if (!row) continue; // site absent in this datastore — skip quietly
        await store.sites.upsert({ ...row.definition, schedule });
        log(`Amended ${id}: schedule → ${schedule}.`);
      }
    },
  },
  {
    id: "consolidate_sharedpour_20260826",
    description: "Merge the four sharedpour.com checkers into one root watchlist",
    // Operator-approved (2026-08-26), goal: fewer blocks. Three of the four
    // checkers fetched the IDENTICAL root products.json every cycle (they
    // differ only by title keyword, and titleContains is already OR-matched),
    // and the collection-scoped t8ke checker also title-filters, making it a
    // strict subset of the root scan — so four checkers meant ~4× the request
    // pressure on the one host whose WAF tightens exactly at drop time (the
    // Jul 22 miss). One survivor now watches all three keywords. The retirees
    // are DISABLED, never deleted: rollback is a dashboard click. The
    // survivor's baseline is pre-merged with the retirees' rosters BEFORE the
    // filter widens, so the widened filter can't fire a "new product" flood —
    // and unlike a state-clear, a genuinely new bottle landing mid-migration
    // still alerts instead of being swallowed by baseline suppression.
    async run(store, log) {
      type State = NonNullable<Awaited<ReturnType<BeaconStore["state"]["load"]>>>;
      const survivor = await store.sites.get("sharedpour_t8ke_all");
      if (!survivor) {
        log("SharedPour consolidation skipped: sharedpour_t8ke_all not found (never recreated).");
        return;
      }
      const retirees = ["sharedpour_t8ke", "sharedpour_reveries", "sharedpour_provenance"];
      const state: State = (await store.state.load("sharedpour_t8ke_all")) ?? { lastChecked: null };
      let products = { ...(state.products ?? {}) };
      let recentlySeen = { ...((state["recentlySeen"] as Record<string, string> | undefined) ?? {}) };
      for (const id of retirees) {
        const s = await store.state.load(id);
        // Survivor's own entries win collisions (spread last).
        products = { ...(s?.products ?? {}), ...products };
        recentlySeen = { ...((s?.["recentlySeen"] as Record<string, string> | undefined) ?? {}), ...recentlySeen };
      }
      await store.state.save("sharedpour_t8ke_all", { ...state, products, recentlySeen });
      await store.sites.upsert({
        ...survivor.definition,
        name: "SharedPour Watchlist",
        filters: { ...survivor.definition.filters, titleContains: ["T8ke", "Reveries", "Provenance"] },
      });
      log(
        `Consolidated sharedpour: watchlist filters T8ke|Reveries|Provenance, baseline carries ${Object.keys(products).length} product(s).`,
      );
      for (const id of retirees) {
        const row = await store.sites.get(id);
        if (!row || !row.definition.enabled) continue;
        await store.sites.upsert({ ...row.definition, enabled: false });
        log(`Retired ${id} — merged into sharedpour_t8ke_all (disabled, not deleted).`);
      }
    },
  },
  {
    id: "rename_russells_reserve_20260922",
    description: "Shorten the Russell's Reserve tile name",
    // Operator ask: drop "Limited" from the tile. The dashboard has no rename
    // control, so it rides a one-shot. Only the display name changes: the id,
    // source, alert settings and enabled flag stay as they are (the site stays
    // off until it's re-enabled on the dashboard). One-shot, so a later rename
    // on the dashboard is never undone.
    async run(store, log) {
      const row = await store.sites.get("russells_reserve_limited");
      if (!row || row.definition.name === "Russell's Reserve") return;
      await store.sites.upsert({ ...row.definition, name: "Russell's Reserve" });
      log("Renamed russells_reserve_limited tile to \"Russell's Reserve\".");
    },
  },
  {
    id: "cadence_fast_hours_20261030",
    description: "fast_hours schedule (5m peak / 8m shoulders / 60m overnight) + one checker per host",
    // Operator decisions 2026-10-30 after re-mining alert_history (May 17 →
    // Oct 19, 127 clustered drop events, auctions excluded): drops land
    // 06:19–21:02 ET, heaviest 08–15 and 17–20, none ever 22–06. The official
    // Reveries shop sat at 60m outside 10–16 and 4 of its last 8 drops landed
    // in that zone — the biggest hole. Block risk is per-IP across Shopify
    // stores, so TOTAL volume matters: the two pre-consolidation SharedPour
    // checkers had been re-enabled while the merged Watchlist sat disabled
    // (2× host load). One-shot, so later /schedules or tile edits are never
    // overridden by a redeploy; nothing is created or deleted. Keep it AFTER
    // the older cadence one-shot: on a fresh datastore that one would otherwise
    // run after it and re-assign drop_windows.
    async run(store, log) {
      type State = NonNullable<Awaited<ReturnType<BeaconStore["state"]["load"]>>>;
      await store.schedules.upsert("fast_hours", {
        label: "⚡ Fast Hours (5m peak · 8m shoulders)",
        rules: [
          { fromHour: 8, toHour: 15, interval: 5 },
          { fromHour: 17, toHour: 20, interval: 5 },
          { fromHour: 6, toHour: 8, interval: 8 },
          { fromHour: 15, toHour: 17, interval: 8 },
          { fromHour: 20, toHour: 22, interval: 8 },
          { fromHour: 22, toHour: 6, interval: 60 },
          { defaultInterval: 60 },
        ],
      });
      for (const id of ["sharedpour_t8ke_all", "bourbon_concierge", "fountain_inn_dc", "reveries_official", "reveries_site_status"]) {
        const row = await store.sites.get(id);
        if (!row) continue; // absent in this datastore — skip quietly, never create
        await store.sites.upsert({ ...row.definition, schedule: "fast_hours" });
        log(`Amended ${id}: schedule → fast_hours.`);
      }
      // One checker per host: bring the SharedPour Watchlist back as the only
      // live sharedpour.com checker. Its baseline is pre-merged with the
      // retirees' rosters — the retirees' entries WIN collisions because they
      // were checked more recently (fresh `available` flags → no spurious
      // sold_out/restock rows on the first check), and a bottle landing
      // mid-migration still alerts (unlike a state clear).
      const survivor = await store.sites.get("sharedpour_t8ke_all");
      if (!survivor) {
        log("SharedPour re-merge skipped: sharedpour_t8ke_all not found.");
        return;
      }
      const retirees = ["sharedpour_t8ke", "sharedpour_reveries"];
      const state: State = (await store.state.load("sharedpour_t8ke_all")) ?? { lastChecked: null };
      let products = { ...(state.products ?? {}) };
      let recentlySeen = { ...((state["recentlySeen"] as Record<string, string> | undefined) ?? {}) };
      for (const id of retirees) {
        const s = await store.state.load(id);
        products = { ...products, ...(s?.products ?? {}) };
        recentlySeen = { ...recentlySeen, ...((s?.["recentlySeen"] as Record<string, string> | undefined) ?? {}) };
      }
      await store.state.save("sharedpour_t8ke_all", {
        ...state,
        products,
        recentlySeen,
        // Same fresh start setMonitoring(…, true) gives a re-enabled site.
        consecutiveErrors: 0,
        errorStreakSince: null,
        errorAlertSent: false,
        cooldownLevel: 0,
        cooldownUntil: null,
        enabledAt: new Date().toISOString(),
      });
      await store.sites.upsert({ ...survivor.definition, enabled: true, deprecated: false, schedule: "fast_hours" });
      log(`Re-enabled sharedpour_t8ke_all (SharedPour Watchlist): baseline carries ${Object.keys(products).length} product(s).`);
      for (const id of retirees) {
        const row = await store.sites.get(id);
        if (!row || !row.definition.enabled) continue;
        await store.sites.upsert({ ...row.definition, enabled: false });
        log(`Retired ${id} again — merged into sharedpour_t8ke_all (disabled, not deleted; deprecated flag kept).`);
      }
    },
  },
  {
    id: "storefront_fast_20261113",
    description: "storefront_fast schedule (2m peak / 4m shoulders) on the SharedPour Channel checker",
    // Operator ask 2026-11-13: check more often without getting tar-pitted.
    // Blocks come from request count against a store's WAF-fronted storefront,
    // so the extra checks go ONLY to the checker that never touches one:
    // sharedpour_channel is a single token-authenticated Storefront-API call to
    // shared-pour.myshopify.com (the channel that stayed up through the July
    // sharedpour.com blocks). Deliberately NOT the official-shop checker: it
    // re-reads thereveries.co/shop for its Buy Button embed on every check, so
    // a faster cadence there would add page loads on a host the wall probe
    // already polls — and the channel list is a superset of that embed anyway.
    // REST checkers stay on fast_hours. Runs after fast_hours (order matters).
    async run(store, log) {
      await store.schedules.upsert("storefront_fast", {
        label: "🚀 Storefront Fast (2m peak · 4m shoulders)",
        rules: [
          { fromHour: 8, toHour: 15, interval: 2 },
          { fromHour: 17, toHour: 20, interval: 2 },
          { fromHour: 6, toHour: 8, interval: 4 },
          { fromHour: 15, toHour: 17, interval: 4 },
          { fromHour: 20, toHour: 22, interval: 4 },
          { fromHour: 22, toHour: 6, interval: 60 },
          { defaultInterval: 60 },
        ],
      });
      const row = await store.sites.get("sharedpour_channel");
      if (!row) return; // absent in this datastore — never create
      await store.sites.upsert({ ...row.definition, schedule: "storefront_fast" });
      log("Amended sharedpour_channel: schedule → storefront_fast.");
    },
  },
  {
    id: "auto_imminent_reveries_20261113",
    description: "auto-imminent group: official Reveries shop + SharedPour + Bourbon Concierge",
    // Operator's pick 2026-11-13: these three sell the same releases, so a new
    // bottle / restock on one (or the Reveries wall lifting) puts the others on
    // imminent cadence for 20 min, at most 4 times a day. The wall probe is a
    // trigger only — polling it faster tells us nothing once a drop is on.
    // Seeded once: the blob is the config from here on (apps/worker/src/
    // auto-imminent.ts), so a later edit or `"enabled": false` is never undone.
    async run(store, log) {
      if (await store.meta.get("auto_imminent")) return; // already configured — keep it
      const shops = ["reveries_official", "sharedpour_channel", "sharedpour_t8ke_all", "bourbon_concierge"];
      await store.meta.set(
        "auto_imminent",
        JSON.stringify({
          enabled: true,
          groups: [
            {
              id: "reveries",
              label: "Reveries · SharedPour · Bourbon Concierge",
              triggers: ["reveries_site_status", ...shops],
              targets: shops,
              on: ["new_product", "restock", "site_changed"],
              minutes: 20,
              maxPerDay: 4,
            },
          ],
        }),
      );
      log("Seeded auto_imminent: group \"reveries\" (4 shops, 20 min, ≤4/day).");
    },
  },
  {
    id: "t8ke_releases_20261113",
    description: "T8KE Releases checker (t8ke.com purchase page) + clean-days speed-up floors",
    // Operator ask 2026-11-13: watch https://t8ke.com/private-selections/purchase-t8ke-releases/.
    // Read from the page that day: it is a Shopify Buy Button embed of
    // COLLECTION 291731079323 on shared-pour.myshopify.com — the same store as
    // SharedPour and the official Reveries shop (whose embed is a different
    // collection), so it is one more Storefront-API call, no new host to scrape.
    // The page itself is re-read hourly only to follow an embed swap. Creating
    // a site is one-shot work (rule 4): deleting it on the dashboard sticks.
    async run(store, log) {
      const tokenRef = SHAREDPOUR_FALLBACK.accessTokenRef;
      if (!(await store.secrets.all())[tokenRef]) throw new Error(`secret "${tokenRef}" not found yet`);
      if (!(await store.sites.get("t8ke_releases"))) {
        await store.sites.upsert({
          id: "t8ke_releases",
          name: "T8KE Releases",
          schedule: "fast_hours",
          source: {
            kind: "shopify_graphql",
            domain: SHAREDPOUR_FALLBACK.domain,
            accessTokenRef: tokenRef,
            collectionId: "291731079323",
            discoverEmbedFrom: "https://t8ke.com/private-selections/purchase-t8ke-releases/",
            discoverEveryMinutes: 60,
            productUrl: "https://t8ke.com/private-selections/purchase-t8ke-releases/",
          },
        });
        log("Created t8ke_releases (first check baselines quietly).");
      }
      // Join the Reveries auto-imminent group, if that group is still there.
      const raw = await store.meta.get("auto_imminent");
      if (raw) {
        const cfg = JSON.parse(raw) as { groups?: Array<{ id?: string; triggers?: string[]; targets?: string[] }> };
        const group = cfg.groups?.find((g) => g.id === "reveries");
        if (group) {
          for (const key of ["triggers", "targets"] as const) {
            if (Array.isArray(group[key]) && !group[key].includes("t8ke_releases")) group[key].push("t8ke_releases");
          }
          await store.meta.set("auto_imminent", JSON.stringify(cfg));
        }
      }
      // Two-way cadence loop: the two REST checkers of the group may run up to
      // 4m (from 5m) after clean days without a block. Deliberately a cautious
      // floor — lower it per site once a few weeks at 4m have stayed clean.
      for (const id of ["sharedpour_t8ke_all", "bourbon_concierge"]) {
        const row = await store.sites.get(id);
        if (!row || row.definition.adaptiveFloorMinutes != null) continue;
        await store.sites.upsert({ ...row.definition, adaptiveFloorMinutes: 4 });
        log(`Amended ${id}: adaptiveFloorMinutes → 4.`);
      }
    },
  },
  {
    id: "remove_dead_checkers_20261113",
    description: "delete six long-disabled checkers (config + frozen state; history kept)",
    // Operator's call 2026-11-13 ("make all of them"). Each has been off for
    // months and its stored roster is exactly the frozen state standing rule 1
    // warns about: cgf (dead 404 page, quarantined Aug), wild_turkey_limited,
    // sharedpour_browser (the Browserbase twin — its adapter package is removed
    // in the same change, so its definition no longer validates), and the three
    // SharedPour checkers merged into the Watchlist (baselines carried over on
    // 2026-08-26 / 10-30). Skips anything the operator has switched back on.
    // Recovery, if ever wanted: definitions are in the backup bundle's git
    // history before this date.
    async run(store, log) {
      for (const id of ["cgf", "wild_turkey_limited", "sharedpour_browser", "sharedpour_provenance", "sharedpour_t8ke", "sharedpour_reveries"]) {
        const row = await store.sites.get(id);
        if (!row) continue;
        if (row.enabled) {
          log(`Kept ${id}: it is enabled.`);
          continue;
        }
        await store.sites.remove(id);
        log(`Deleted retired checker ${id}.`);
      }
    },
  },
  {
    id: "sold_out_alerts_20261225",
    description: "sold-out alerts on for SharedPour Channel and T8KE Releases",
    // Operator ask 2026-12-25. "Blot Out The Light" (2026-12-24) was seen in
    // stock only by these two, both with onSoldOut off, so its sell-out was
    // never recorded or sent. Cross-site dedupe keeps it to one ping per bottle.
    async run(store, log) {
      for (const id of ["sharedpour_channel", "t8ke_releases"]) {
        const row = await store.sites.get(id);
        if (!row || row.definition.alerts.onSoldOut) continue;
        await store.sites.upsert({ ...row.definition, alerts: { ...row.definition.alerts, onSoldOut: true } });
        log(`Amended ${id}: sold-out alerts on.`);
      }
    },
  },
];

/** Apply corrections (every boot) then pending one-shots (once ever). */
export async function applyConfigFixes(store: BeaconStore, log: (msg: string) => void): Promise<void> {
  for (const fix of CORRECTIONS) {
    try {
      await fix.run(store, log);
    } catch (err) {
      log(`Config fix "${fix.id}" failed (continuing): ${(err as Error).message}`);
    }
  }
  for (const fix of ONE_SHOTS) {
    const flag = `fix:${fix.id}`;
    try {
      if (await store.meta.get(flag)) continue;
      if (fix.legacyFlag && (await store.meta.get(fix.legacyFlag))) {
        await store.meta.set(flag, "migrated-from-legacy-flag");
        continue;
      }
      await fix.run(store, log);
      await store.meta.set(flag, new Date().toISOString());
      log(`One-shot applied: ${fix.id} — ${fix.description}.`);
    } catch (err) {
      log(`One-shot "${fix.id}" failed (will retry next boot): ${(err as Error).message}`);
    }
  }
}
