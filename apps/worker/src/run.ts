// One pass over all sites — ported from worker.js run(), adapted to the DB.
// Loads config/schedules/ignored/secrets from the store, drains commands, runs
// imminent auto-off, then checks each due site via the engine and persists the
// outcome. No GitHub push/merge/SHA machinery — the DB handles persistence.
//
// Two reliability behaviors layered on top of the port:
//  • Per-site budget (2c): each site check runs under an AbortSignal with a
//    wall-clock cap, so one slow/blocked host can't starve the loop (esp. the
//    ~10s imminent cadence).
//  • Systemic-failure detection (2d): if EVERY checked site fails in one pass
//    (a network outage or the egress IP being blocked), send ONE aggregate
//    `system_degraded` page instead of N near-identical site_error pings, and
//    suppress the per-site error sends for that pass.

import { buildAdapterDeps, diagnoseSite, getAdapter, siteDefinitionSchema, sourceUrl, type AdapterDeps, type SiteDefinition } from "@beacon/core";
import { expireIdentity } from "@beacon/fetch";
import { failureKind, sleep, jitter, shouldCheck, getEffectiveInterval, getEtDay, getEtHour, imminentDurationMin, DEFAULT_IMMINENT_DURATION_MIN, registryRefForAlert, type Alert, type Schedules } from "@beacon/shared";
import { extraLinks, mdLink, productPageUrl, type NotificationChannel } from "@beacon/notify";
import type { BeaconStore, SiteRow } from "@beacon/db";
import { applyCommands } from "./commands.js";
import { maybeAutoImminent } from "./auto-imminent.js";
import { isBlockLikeFailure, processSite, type SiteOutcome } from "./process-site.js";
import { controlUrl, defaultSelfHeal, loadSystemic, redeployDue, saveSystemic, REDEPLOY_AFTER_MS, type SelfHealDeps } from "./self-heal.js";

export { DEFAULT_IMMINENT_DURATION_MIN };
// Wall-clock ceiling for a single site's check (fetch + parse). The fetch layer
// has its own 30s per-request deadline; this bounds the whole multi-page/site
// op so the loop stays responsive. 60s (was 45s): a failover check legitimately
// spends up to 20s proving REST is stalled (restStallMs) BEFORE the 8-page
// Storefront fallback even starts — 45s left the fallback too little headroom
// and a slow-but-working fallback could die at the parent budget.
const PER_SITE_BUDGET_MS = 60_000;
// Need at least this many checked sites before "all failed" means "systemic"
// rather than "my two sites happen to both be down".
const SYSTEMIC_MIN_SITES = 2;
// Drop-window cooldown clamp (2026-07-22): the 5→15→60→180 min breaker ladder
// is right overnight, but it was mission-failure in a drop window — a few
// consecutive both-channel failures (below the site_error page threshold)
// silently blacked out the exact hours Beacon exists for (the Jul 22
// Glaze/ENDALZ miss: last good check 5:24 PM, listing ~6:30 PM, tile frozen in
// a long cooldown, zero pages). While the site's CURRENT effective interval is
// tight (≤ TIGHT_INTERVAL_MIN — i.e. the schedule says we're inside a
// data-tuned drop window), honor at most TIGHT_COOLDOWN_CAP_MS of any stored
// cooldown, measured from the last attempt. Read-side only: stored state is
// untouched, the full ladder still applies overnight, and an already-stored
// long cooldown un-sticks on the first pass after deploy. A 15-min re-probe of
// a 429ing host matches the ladder's step-2 politeness, so this stays civil.
const TIGHT_INTERVAL_MIN = 15;
const TIGHT_COOLDOWN_CAP_MS = 15 * 60_000;

// ── Quarantine (2026-08-14) ──────────────────────────────────────────────────
// A site that is BROKEN, not blocked — a 404 on a moved product page, a dead
// paid API — never recovers on its own, and the alerting was built on the
// assumption that failure is temporary. `cgf` reached 458 consecutive HTTP 404s
// and `sharedpour_browser` 362 consecutive HTTP 402s (Browserbase billing):
// each re-paged daily forever, and — worse — poisoned the aggregate signals,
// since one permanently-dead site plus one transient failure satisfies
// "every checked site failed this pass" and fires a false system_degraded.
// After this many failures AND this long without a success, disable the site
// with one clear page. Deliberately generous: a genuinely blocked host that
// keeps 429ing recovers long before it trips this.
const QUARANTINE_MIN_FAILURES = 25;
const QUARANTINE_MIN_AGE_MS = 72 * 3_600_000;
// "Failing the same way": the last N logged failures share one status (or one
// message when status-less), and none of them is a block (401/403/429/430/503
// or a stall) — three days of WAF blocking must never auto-disable the
// watchlist that exists for drop nights (2026-09 review).
const QUARANTINE_SAME_ERROR_N = 5;

// ── Blind-time invariant (2026-09) ───────────────────────────────────────────
// Every silent blackout so far was a COMPOSITION of guards that were each
// reasonable alone: cooldown ladder + sub-threshold errors (Jul 22), 304s
// trusted forever, frozen rosters. Rather than patch each guard, one rule no
// future guard can compose its way around: if an enabled site has gone longer
// than max(BLIND_MIN_MS, BLIND_INTERVAL_MULT × its interval) without a
// successful check — for ANY reason, including never being attempted — page
// once (then daily), naming which guard is holding it. Skipped while another
// health page for the site is already open (errorAlertSent inside 24 h), so
// it only speaks when nothing else has.
const BLIND_MIN_MS = 90 * 60_000;
const BLIND_INTERVAL_MULT = 3;
const BLIND_REALERT_MS = 24 * 3_600_000;

// ── Cross-site duplicate suppression (2026-08-14) ────────────────────────────
// Four checkers watch sharedpour.com (t8ke, t8ke_all, reveries, provenance)
// with overlapping rosters, so one drop paged four times (Aug 7, "The Eleventh
// Hour"). Each site keeps its own tile, its own filters and its own alert
// flags — nothing is consolidated away — but the same product on the same host
// only reaches Discord once inside this window. Per-site opt-out:
// `alerts.dedupeAcrossSites: false`.
const CROSS_SITE_DEDUPE_MS = 60 * 60_000;
const DEDUPE_KEYS_CAP = 400;
const DEDUPE_META_KEY = "recent_alert_keys";
// Above this many product alerts from ONE site in ONE pass, Discord gets a
// single digest embed instead of N. History keeps every row either way.
const SITE_DIGEST_THRESHOLD = 6;
const DIGEST_MAX_LINES = 25;
// Discord cuts an embed's text at 4096 characters. Links stop short of that so
// one is never cut in half; bottles past it are still listed by name.
const DIGEST_LINK_CHARS = 3_200;
const DIGEST_MAX_CHARS = 3_700;
const PRODUCT_ALERT_TYPES = new Set(["new_product", "restock", "sold_out"]);

/** The checker whose shop page alerts should link to whenever it carries the
 *  bottle. t8ke.com sells SharedPour listings through a Buy Button, so other
 *  checkers on that store usually see the bottle first (operator ask 2026-12-22). */
const PREFERRED_FRONT_ID = "t8ke_releases";
/** A roster not refreshed within this is frozen (standing rule 1): don't link by it. */
const PREFERRED_FRONT_MAX_AGE_MS = 24 * 3_600_000;
/** Most an alert waits for that shop's list. */
const PREFERRED_FRONT_READ_MS = 6_000;

// Site IDs we've already alerted about a config/adapter problem this process, so
// the warning fires once per start instead of every ~60s loop.
const warnedConfigSiteIds = new Set<string>();
// Whether we've paged about the current systemic-failure episode (reset when a
// pass is no longer all-failing). Process-level so a restart re-pages if still down.
let systemicAlerted = false;

export interface RunContext {
  store: BeaconStore;
  channel?: NotificationChannel | undefined;
  dryRun: boolean;
  log?: (msg: string) => void;
  /** Override the inter-fetch politeness sleep (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
  /** Override the control probe + Railway redeploy (tests stub both). */
  selfHeal?: SelfHealDeps;
}

// Re-validate each stored definition through Zod on load so schema defaults
// (e.g. a newly-added source field) populate without a data migration, and a
// definition that somehow went invalid is skipped + warned once rather than
// crashing the pass. `sites.list()` returns the raw stored JSON — only `upsert`
// runs Zod — so this is where defaults actually land for the running worker.
function normalizeRows(rows: SiteRow[], log: (msg: string) => void): SiteRow[] {
  const out: SiteRow[] = [];
  for (const row of rows) {
    const parsed = siteDefinitionSchema.safeParse(row.definition);
    if (parsed.success) {
      out.push({ ...row, definition: parsed.data, enabled: parsed.data.enabled, sourceKind: parsed.data.source.kind });
    } else if (!warnedConfigSiteIds.has(row.id)) {
      warnedConfigSiteIds.add(row.id);
      log(`[${row.name ?? row.id}] Invalid site definition — skipped: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
  }
  return out;
}

async function autoOffImminent(ctx: RunContext, rows: SiteRow[]): Promise<void> {
  const { store, channel, dryRun, log = () => {} } = ctx;
  for (const row of rows) {
    const def = row.definition;
    if (!def.imminent || !def.imminentSince) continue;
    const durationMin = imminentDurationMin(def);
    const auto = def.imminentAutoMinutes != null;
    if (Date.now() - Date.parse(def.imminentSince) < durationMin * 60_000) continue;

    const restored = def.scheduleBeforeImminent ?? def.schedule ?? undefined;
    log(`[${def.name}] Imminent auto-off after ${durationMin}m timeout`);
    const event: Alert = {
      type: "imminent_timeout",
      product: {
        title: def.name,
        url: sourceUrl(def),
        note: `${auto ? "Auto-imminent" : "Imminent mode"} auto-disabled after ${durationMin} min.`,
      },
    };
    if (!dryRun) {
      await store.sites.upsert({
        ...def,
        imminent: false,
        imminentSince: null,
        imminentAutoMinutes: null,
        scheduleBeforeImminent: null,
        schedule: restored ?? undefined,
      });
      await store.history.append(def.id, [event]);
      // An auto run ends quietly: nobody clicked it on, and a group reverting
      // would be one ping per member. History keeps the row.
      if (channel && !auto) {
        try {
          await channel.send(alertName(def), event);
        } catch (err) {
          log(`  Discord imminent_timeout error: ${(err as Error).message}`);
        }
      }
    }
  }
}

export interface RunResult {
  anyImminentActive: boolean;
  checked: number;
}

export interface CheckedSite {
  def: SiteDefinition;
  outcome: SiteOutcome;
}

export async function runOnce(ctx: RunContext): Promise<RunResult> {
  const { store, channel, dryRun, log = () => {} } = ctx;
  const wait = ctx.sleep ?? sleep;

  const schedules = await store.schedules.all();
  const ignored = await store.ignored.set();
  const baseDeps = buildAdapterDeps(await store.secrets.all());

  await applyCommands(store, await store.commands.drainPending());
  let rows = normalizeRows(await store.sites.list(), log);
  await autoOffImminent(ctx, rows);

  // Preventive fallback arming (2a): harvest Storefront tokens for shopify_rest
  // sites that lack one, while their pages are still reachable (≤1 try/site/day).
  try {
    const { maybeHarvestFallbacks } = await import("./harvest.js");
    await maybeHarvestFallbacks(ctx, rows);
  } catch (err) {
    log(`Fallback harvest error (continuing): ${(err as Error).message}`);
  }

  // Daily analytics mirror: push new alert-history rows to the repo
  // (analytics/alert_history.jsonl) so drop-timing analysis can be mined from
  // git without touching the volume. No-ops unless GH_TOKEN + GH_REPO are set.
  try {
    const { maybeMirrorHistory } = await import("./mirror.js");
    await maybeMirrorHistory({ store, dryRun, log });
  } catch (err) {
    log(`History mirror error (continuing): ${(err as Error).message}`);
  }

  // Daily OFF-BOX backup: site config, schedules, hand-curated meta blobs and
  // product baselines pushed to the repo, so a lost Railway volume is
  // recoverable (the on-volume snapshots live on the volume that just died).
  try {
    const { maybeBackupConfig } = await import("./backup-mirror.js");
    await maybeBackupConfig({ store, dryRun, log });
  } catch (err) {
    log(`Config backup error (continuing): ${(err as Error).message}`);
  }

  // Unicorn Auctions watcher: ISOLATED side-job with its own meta storage,
  // error surface (/unicorn), and daily cadence. Deliberately not a pipeline
  // site — its failures never page site_error, never count toward systemic
  // failure, and never touch breakers/host pins (and vice versa).
  try {
    const { maybeScanUnicorn } = await import("./unicorn.js");
    await maybeScanUnicorn(ctx);
  } catch (err) {
    log(`Unicorn scan error (continuing): ${(err as Error).message}`);
  }

  // vABC limited-availability list watcher: same isolation contract as Unicorn
  // (own meta blob, own /vabc page, daily cadence, no site-health coupling).
  try {
    const { maybeCheckVabc } = await import("./vabc.js");
    await maybeCheckVabc(ctx);
  } catch (err) {
    log(`vABC check error (continuing): ${(err as Error).message}`);
  }

  rows = normalizeRows(await store.sites.list(), log); // refresh after auto-off/harvest mutations

  const anyImminentActive = rows.some((r) => r.enabled && r.definition.imminent);
  let checked = 0;
  const results: CheckedSite[] = [];
  // Hosts whose channel got pinned to the Storefront API THIS pass (host →
  // name of the site that pinned), for host-level propagation below.
  const newlyPinnedHosts = new Map<string, string>();

  // One site throwing outside processSite (a state read/write hiccup, a bad
  // definition) used to abort the whole pass: every site after it went
  // unchecked, and — worse — sites already checked had their state saved but
  // their alerts never dispatched, which loses them for good (the diff never
  // re-fires). Contain it per site, finish the pass, dispatch, THEN rethrow so
  // the loop's datastore-failure streak still counts it.
  let passError: unknown;
  for (const row of rows) {
    const def = row.definition;
    if (!def.enabled) continue;
    // A result whose state is already saved but that is not in `results` yet.
    let pending: CheckedSite | null = null;
    try {
      const prevState = await store.state.load(def.id);

      // Inside a tight (drop-window) cadence, blocking failures page earlier and
      // long cooldowns are clamped — see TIGHT_INTERVAL_MIN above.
      const tightWindow = getEffectiveInterval(def, schedules) <= TIGHT_INTERVAL_MIN;

      const cooldownUntil = prevState?.cooldownUntil ? Date.parse(prevState.cooldownUntil as string) : 0;
      if (cooldownUntil > Date.now()) {
        // The circuit breaker would black out a site after a 403/429. In imminent
        // mode the operator is actively watching a drop, so a single transient
        // block must not silence the launch window — check anyway. Cadence is
        // still bounded by imminentIntervalMinutes (shouldCheck below), and the
        // breaker reasserts automatically once imminent ends.
        // An AUTO-imminent run is not operator-watched, so it never overrides the
        // breaker: a host that just blocked us keeps its cooldown (clamped as in
        // any tight window below) instead of being poked every 2 min.
        if (def.imminent && def.imminentAutoMinutes == null) {
          log(`[${def.name}] In cooldown but imminent — checking anyway`);
        } else {
          const lastAttempt = prevState?.lastChecked ? Date.parse(prevState.lastChecked as string) : 0;
          const honoredUntil = tightWindow
            ? Math.min(cooldownUntil, lastAttempt + TIGHT_COOLDOWN_CAP_MS)
            : cooldownUntil;
          if (honoredUntil > Date.now()) {
            log(`[${def.name}] Skipping — rate-limit cooldown`);
            continue;
          }
          log(`[${def.name}] Long cooldown clamped to ${TIGHT_INTERVAL_MIN}m — tight drop-window cadence, checking anyway`);
        }
      }
      if (!shouldCheck(def, prevState, schedules)) continue;

      let adapter;
      try {
        adapter = getAdapter(def.source.kind);
      } catch (err) {
        log(`[${def.name}] ${(err as Error).message}`);
        // Config-level problem (e.g. an unknown/unimplemented source kind in the
        // DB — Zod gates the normal write path, but a bad definition or a deferred
        // kind like `html` lands here). Don't go silent: alert the operator ONCE
        // per start instead of quietly skipping the site every loop.
        if (channel && !dryRun && !warnedConfigSiteIds.has(def.id)) {
          warnedConfigSiteIds.add(def.id);
          const event: Alert = {
            type: "site_error",
            product: {
              title: def.name,
              url: sourceUrl(def),
              note: `Config error — ${(err as Error).message}. Site skipped until fixed.`,
            },
          };
          try {
            await channel.send(alertName(def), event);
          } catch (e) {
            log(`  Discord config-warning error: ${(e as Error).message}`);
          }
        }
        continue;
      }

      await wait(jitter(3500, 1500)); // pre-site politeness jitter
      log(`[${def.name}] Checking...`);
      checked += 1;

      // Per-site wall-clock budget (2c): abort the fetch if it overruns so the
      // loop isn't held hostage by one slow/blocked host.
      const controller = new AbortController();
      const budget = setTimeout(() => controller.abort(), PER_SITE_BUDGET_MS);
      let outcome: SiteOutcome;
      try {
        outcome = await processSite({
          site: def,
          prevState,
          adapter,
          deps: { ...baseDeps, signal: controller.signal },
          ignored,
          tightWindow,
          retryWait: wait,
        });
      } finally {
        clearTimeout(budget);
      }

      // Self-healing nudge: a second consecutive block (cooldown escalated past
      // level 1) suggests the current browser identity may be flagged — re-roll it
      // so the next attempt presents a fresh profile. Stamped into state (before
      // the save below) so the tile/errorLog era of "we already tried a new
      // browser" is visible, not just a log line.
      if (!outcome.ok && ((outcome.newState.cooldownLevel as number | undefined) ?? 0) >= 2) {
        try {
          const host = new URL(sourceUrl(def)).hostname;
          expireIdentity(host);
          outcome.newState.identityRerolledAt = new Date().toISOString();
          log(`[${def.name}] Re-rolled browser identity for ${host} after repeated blocks.`);
        } catch {
          /* sourceUrl may be empty for some kinds */
        }
      }

      if (!dryRun) {
        await store.state.save(def.id, outcome.newState);
        pending = { def, outcome };
        if (outcome.events.length) await store.history.append(def.id, outcome.events);
        if (await maybeQuarantine(ctx, def, outcome)) {
          pending = null;
          continue; // disabled + paged; skip the rest
        }
      }
      pending = null;
      results.push({ def, outcome });

      // Collect newly-pinned hosts (flap-pin or fallback-streak preference) for
      // host-level propagation after the pass.
      if (outcome.newState.preferFallback === true && prevState?.preferFallback !== true) {
        const host = hostOf(def);
        if (host) newlyPinnedHosts.set(host, def.name);
      }

      await wait(jitter(1000, 500)); // inter-site gap
    } catch (err) {
      passError ??= err;
      log(`[${def.name}] Pass error (continuing with the other sites): ${(err as Error).message}`);
      if (pending) results.push(pending);
    }
  }

  if (!dryRun && newlyPinnedHosts.size > 0) {
    // State + history for this pass are already saved; a throw here would skip
    // dispatch and lose those alerts for good (diff never re-fires them).
    try {
      await propagateHostPins(ctx, rows, newlyPinnedHosts);
    } catch (err) {
      log(`Host pin propagation error (continuing): ${(err as Error).message}`);
    }
  }

  // Auto-imminent (feedback loop): a drop signal on one member of a configured
  // group speeds up the whole group for a bounded window. After state/history
  // are saved; a failure here must not cost the pass its alerts.
  if (!dryRun) {
    try {
      await maybeAutoImminent(ctx, results);
    } catch (err) {
      log(`Auto-imminent error (continuing): ${(err as Error).message}`);
    }
  }

  const shadows = shadowSiteIds(rows);
  await dispatch(ctx, results, shadows, baseDeps);

  if (!dryRun) {
    try {
      await checkBlindTime(ctx, rows, schedules, shadows);
    } catch (err) {
      log(`Blind-time check error (continuing): ${(err as Error).message}`);
    }
  }

  if (passError) throw passError;
  return { anyImminentActive, checked };
}

/** How long a site may go without a successful check before it counts as blind.
 *  Uses the larger of the interval now and at the last success, so a schedule
 *  switching from a slow overnight cadence to a tight morning one can't page
 *  on the transition. */
export function blindThresholdMs(def: SiteDefinition, schedules: Schedules, lastSuccessMs: number): number {
  const at = (d: Date) => getEffectiveInterval(def, schedules, { hour: getEtHour(d), day: getEtDay(d) });
  const interval = Math.max(at(new Date()), at(new Date(lastSuccessMs)));
  return Math.max(BLIND_MIN_MS, BLIND_INTERVAL_MULT * interval * 60_000);
}

async function checkBlindTime(ctx: RunContext, rows: SiteRow[], schedules: Schedules, shadows: Set<string>): Promise<void> {
  const { store, channel, log = () => {} } = ctx;
  const now = Date.now();
  for (const row of rows) {
    const def = row.definition;
    if (!def.enabled) continue;
    // A shadowed deprecated checker going blind is not a blind STORE — its live
    // sibling's own blind-time check covers the host. Dashboard still shows it.
    if (shadows.has(def.id)) continue;
    const state = await store.state.load(def.id);
    // Never succeeded: nothing to measure from — first-check failures page
    // through the normal error path.
    // A site re-enabled on the dashboard starts its clock at the re-enable, not
    // at a success from weeks ago (else its first failure pages "blind 30 d").
    const stamps = [state?.lastSuccessAt, state?.enabledAt]
      .map((v) => (typeof v === "string" ? Date.parse(v) : NaN))
      .filter(Number.isFinite);
    const lastSuccessMs = stamps.length > 0 ? Math.max(...stamps) : NaN;
    if (!state || !Number.isFinite(lastSuccessMs)) continue;
    const blindMs = now - lastSuccessMs;
    if (blindMs < blindThresholdMs(def, schedules, lastSuccessMs)) continue;
    const lastPage = state.errorAlertAt ? Date.parse(state.errorAlertAt as string) : NaN;
    const pageAge = Number.isFinite(lastPage) ? now - lastPage : Infinity;
    if (state.errorAlertSent === true) {
      if (pageAge < BLIND_REALERT_MS) continue;
      // A failing site already has an open page and re-pages daily on its next
      // failed check (with the 🩺 auto-diagnosis) — don't pre-empt that. Only
      // step in if even that daily re-page has gone missing for a second day.
      if (((state.consecutiveErrors as number | undefined) ?? 0) > 0 && pageAge < 2 * BLIND_REALERT_MS) continue;
    }

    const errors = (state.consecutiveErrors as number | undefined) ?? 0;
    const cooldownUntil = state.cooldownUntil ? Date.parse(state.cooldownUntil as string) : 0;
    const why =
      cooldownUntil > now
        ? `held by a rate-limit cooldown until ${new Date(cooldownUntil).toISOString().slice(11, 16)} UTC after ${errors} failure(s)`
        : errors > 0
          ? `${errors} consecutive failure(s) since, below the page threshold` +
            (state.lastError ? ` (last: ${String(state.lastError).slice(0, 160)})` : "")
          : "no failures recorded — it simply hasn't been checked (schedule, config or adapter problem?)";
    const hours = (blindMs / 3_600_000).toFixed(1);
    const nowIso = new Date(now).toISOString();
    const event: Alert = {
      type: "site_error",
      product: {
        title: def.name,
        url: sourceUrl(def),
        note:
          `🕳 Blind for ${hours} h — no successful check since ${String(state.lastSuccessAt).slice(0, 16)}Z. ` +
          `Why: ${why}.\nA drop in this gap would be missed. Hit 🩺 Diagnose on the tile, or turn on Imminent ` +
          `to force checks through the cooldown.`,
      },
    };
    // Mark a health page as open, so recovery sends site_recovered and the
    // daily cadence is shared with the ordinary site_error re-page.
    await store.state.save(def.id, { ...state, errorAlertSent: true, errorAlertAt: nowIso, blindAlertAt: nowIso });
    await store.history.append(def.id, [event]);
    log(`[${def.name}] BLIND for ${hours}h — ${why}`);
    if (channel) {
      try {
        await channel.send(alertName(def), event);
      } catch (err) {
        log(`  Discord blind-time error: ${(err as Error).message}`);
      }
    }
  }
}

// Auto-disable a site that has been failing the same way for days (2a). Returns
// true when the site was quarantined this pass, so the caller drops it from the
// pass results — a dead site must not count toward systemic-failure detection
// or the host rollup, which is half of what made it harmful.
async function maybeQuarantine(ctx: RunContext, def: SiteDefinition, outcome: SiteOutcome): Promise<boolean> {
  const { store, channel, log = () => {} } = ctx;
  if (outcome.ok) return false;
  const failures = (outcome.newState.consecutiveErrors as number | undefined) ?? 0;
  const since = outcome.newState.errorStreakSince as string | undefined;
  if (failures < QUARANTINE_MIN_FAILURES) return false;
  // No streak stamp yet (state written before this field existed) — start the
  // clock now rather than quarantining on failure count alone.
  if (!since) {
    await store.state.save(def.id, { ...outcome.newState, errorStreakSince: new Date().toISOString() });
    return false;
  }
  if (Date.now() - Date.parse(since) < QUARANTINE_MIN_AGE_MS) return false;
  const tail = ((outcome.newState.errorLog as Array<{ message?: string; statusCode?: number | null }> | undefined) ?? [])
    .slice(-QUARANTINE_SAME_ERROR_N);
  const sig = (e: { message?: string; statusCode?: number | null }) =>
    e.statusCode != null ? `status:${e.statusCode}` : `msg:${e.message ?? ""}`;
  if (
    tail.length < QUARANTINE_SAME_ERROR_N ||
    tail.some((e) => isBlockLikeFailure(e.statusCode, e.message ?? "")) ||
    new Set(tail.map(sig)).size > 1
  ) {
    return false;
  }

  const days = Math.round((Date.now() - Date.parse(since)) / 86_400_000);
  const lastError = (outcome.newState.lastError as string | undefined) ?? "unknown error";
  await store.sites.upsert({ ...def, enabled: false });
  const event: Alert = {
    type: "site_error",
    product: {
      title: def.name,
      url: sourceUrl(def),
      note:
        `⏸ Monitoring PAUSED for this site: ${failures} consecutive failures over ${days} day(s) with the same ` +
        `error — this is broken, not blocked, and a permanently-failing checker also corrupts the ` +
        `"all sites failing" and host-block signals for everything else.\nLast error: ${lastError}\n\n` +
        `Nothing else is affected. Fix the source (⚙ on the tile) or the URL, then re-enable the site on the dashboard.`,
    },
  };
  await store.history.append(def.id, [event]);
  log(`[${def.name}] QUARANTINED after ${failures} failures over ${days}d — site disabled.`);
  if (channel) {
    try {
      await channel.send(alertName(def), event);
    } catch (err) {
      log(`  Discord quarantine error: ${(err as Error).message}`);
    }
  }
  return true;
}

// Host-level pin propagation (feedback loop): rate limits and bot scores are
// per-HOST, so when one checker's flapping channel gets pinned to the
// Storefront API, its siblings on the same host are still poking the
// rate-limited REST endpoint — re-heating the block for everyone (and each
// sibling would need 3 flips of its own before pinning itself). Pre-pin every
// armed sibling: quiet history note only, no Discord page — the pinning site's
// own ping already told the story. The ~12 h REST re-probe un-pins them all
// automatically when the host cools down.
async function propagateHostPins(
  ctx: RunContext,
  rows: SiteRow[],
  pinnedHosts: Map<string, string>,
): Promise<void> {
  const { store, log = () => {} } = ctx;
  for (const row of rows) {
    const def = row.definition;
    if (!def.enabled || def.source.kind !== "shopify_rest" || !def.source.storefrontFallback) continue;
    const host = hostOf(def);
    if (!host || !pinnedHosts.has(host)) continue;
    const state = await store.state.load(def.id);
    // Skip never-checked sites (no state yet — their first check must baseline
    // quietly, and a synthetic state row would defeat startup quiet mode) and
    // anything already pinned (including the site that pinned this pass).
    if (!state || state.preferFallback === true) continue;
    const pinnedBy = pinnedHosts.get(host)!;
    await store.state.save(def.id, {
      ...state,
      preferFallback: true,
      lastRestProbeAt: new Date().toISOString(),
    });
    const event: Alert = {
      type: "self_healed",
      quiet: true,
      product: {
        title: def.name,
        url: sourceUrl(def),
        note:
          `⛑ Host-level pin: "${pinnedBy}" (same host: ${host}) was just pinned to the Storefront API after ` +
          `channel flapping — pre-pinning this site too so it stops poking the rate-limited REST endpoint. ` +
          `products.json is re-probed automatically in ~12 h.`,
      },
    };
    await store.history.append(def.id, [event]);
    log(`[${def.name}] Pre-pinned to the Storefront API (host-level, after "${pinnedBy}").`);
  }
}

function hostOf(def: SiteDefinition): string | null {
  try {
    return new URL(sourceUrl(def)).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Deprecated checkers are "shadows" (2026-10-23): they keep checking and keep
// recording history + tile state, but they do NOT page Discord as long as an
// enabled, non-deprecated checker covers the same host — otherwise deprecating
// a tile just relabels its pings "(deprecated)" and the operator reads two
// alerts for one bottle, which is exactly what happened with the SharedPour
// Watchlist. The coverage test is the never-go-silent fallback: deprecate the
// LAST live checker on a store and its alerts still page, labelled.
function shadowSiteIds(rows: SiteRow[]): Set<string> {
  const liveHosts = new Set<string>();
  for (const { definition: def } of rows) {
    if (!def.enabled || def.deprecated) continue;
    const host = hostOf(def);
    if (host) liveHosts.add(host);
  }
  const shadows = new Set<string>();
  for (const { definition: def } of rows) {
    if (!def.deprecated) continue;
    const host = hostOf(def);
    if (host && liveHosts.has(host)) shadows.add(def.id);
  }
  return shadows;
}

// Send alerts after the full pass, so systemic failure can be detected and
// collapsed into a single page. State/history are already persisted above —
// dispatch only touches Discord. site_error pages are enriched before sending:
// an auto-run 🩺 diagnosis verdict (3b) and a host-level rollup note when
// multiple checkers on the same host are failing together (3c).
async function dispatch(ctx: RunContext, results: CheckedSite[], shadows: Set<string>, deps?: AdapterDeps): Promise<void> {
  if (ctx.dryRun || !ctx.channel) return dispatchPass(ctx, results, shadows, deps, []);
  // Outbox first, so a delayed alert lands before anything newer.
  const { entries, changed } = await retryOutbox(ctx);
  const failed: OutboxEntry[] = [];
  try {
    await dispatchPass(ctx, results, shadows, deps, failed);
  } finally {
    if (changed || failed.length > 0) await saveOutbox(ctx.store, [...entries, ...failed]);
  }
}

// ── Alert outbox (2026-11-13) ────────────────────────────────────────────────
// State and history are saved BEFORE Discord is called, and the diff only fires
// on a transition — so an alert whose send failed (Discord 5xx / unreachable
// past the channel's own quick retries) was logged and lost for good. Failed
// sends are parked in a meta blob and retried at the top of every pass until
// they deliver or age out. A delayed alert says so in its site label.
const OUTBOX_META_KEY = "alert_outbox";
const OUTBOX_CAP = 50;
const OUTBOX_MAX_AGE_MS = 24 * 3_600_000;
interface OutboxEntry {
  at: string;
  site: string;
  alert: Alert;
}

async function retryOutbox(ctx: RunContext): Promise<{ entries: OutboxEntry[]; changed: boolean }> {
  const { store, channel, log = () => {} } = ctx;
  let stored: OutboxEntry[] = [];
  try {
    const parsed = JSON.parse((await store.meta.get(OUTBOX_META_KEY)) ?? "[]") as unknown;
    if (Array.isArray(parsed)) {
      stored = parsed.filter(
        (e): e is OutboxEntry => !!e && typeof e.at === "string" && typeof e.site === "string" && !!e.alert?.product,
      );
    }
  } catch {
    /* unreadable blob: nothing to retry */
  }
  if (stored.length === 0 || !channel) return { entries: [], changed: false };
  const now = Date.now();
  const live = stored.filter((e) => now - Date.parse(e.at) < OUTBOX_MAX_AGE_MS);
  let changed = live.length !== stored.length;
  const remaining: OutboxEntry[] = [];
  let down = false;
  for (const entry of live) {
    if (down) {
      remaining.push(entry); // Discord is still unreachable — don't burn the pass on the rest
      continue;
    }
    const mins = Math.max(1, Math.round((now - Date.parse(entry.at)) / 60_000));
    try {
      await channel.send(`${entry.site} (delayed ${mins} min — Discord was unreachable)`, entry.alert);
      changed = true;
      log(`  → outbox: delivered ${entry.alert.type} "${entry.alert.product.title}" ${mins} min late`);
    } catch (err) {
      down = true;
      remaining.push(entry);
      log(`  outbox retry failed (kept for the next pass): ${(err as Error).message}`);
    }
  }
  return { entries: remaining, changed };
}

async function saveOutbox(store: BeaconStore, entries: OutboxEntry[]): Promise<void> {
  try {
    await store.meta.set(OUTBOX_META_KEY, JSON.stringify(entries.slice(-OUTBOX_CAP)));
  } catch {
    /* best-effort: the alert is still in history and on the dashboard */
  }
}

async function maybeAutoRedeploy(
  ctx: RunContext,
  heal: SelfHealDeps,
  page: (event: Alert) => Promise<void>,
): Promise<void> {
  const { store, log = () => {} } = ctx;
  const state = await loadSystemic(store);
  if (!heal.redeploy || !state.open || !redeployDue(state)) return;
  // Only when a redeploy can help: our network works, the route to the stores doesn't.
  if (!(await heal.probe().catch(() => false))) {
    log("[systemic] Control host unreachable too — not redeploying into a dead network.");
    return;
  }
  const at = new Date().toISOString();
  // Latch FIRST: the restart this causes must find the redeploy already spent.
  await saveSystemic(store, { open: { ...state.open, redeployedAt: at }, lastRedeployAt: at });
  const mins = Math.round((Date.now() - Date.parse(state.open.since)) / 60_000);
  log(`[systemic] Unreachable for ${mins} min — asking Railway to redeploy.`);
  await page({
    type: "system_degraded",
    product: {
      title: "Auto-redeploy",
      url: "",
      note:
        `No store has been reachable for ${mins} min while the control host answers, so Beacon is asking Railway to ` +
        `redeploy it now (once per day at most). Expect a restart within a few minutes, then an all-clear if it worked.`,
    },
  });
  try {
    await heal.redeploy();
  } catch (err) {
    await page({
      type: "system_degraded",
      product: {
        title: "Auto-redeploy failed",
        url: "",
        note: `Railway refused the redeploy: ${(err as Error).message}. Redeploy by hand — Beacon will not try again for 24 h.`,
      },
    });
  }
}

/** Point every product alert whose bottle is on the preferred checker's roster
 *  at that shop's page. Rosters are saved before dispatch, so a bottle both
 *  checkers saw this pass already has it; when only the other checker ran, the
 *  preferred shop is read once, now, so both links land in one alert. Membership is read, never guessed
 *  from the title: 16 of 62 "T8KE" SharedPour listings were not on t8ke.com. */
async function withPreferredFront(
  store: RunContext["store"],
  results: CheckedSite[],
  deps: AdapterDeps | undefined,
  log: (msg: string) => void,
): Promise<CheckedSite[]> {
  const front = (await store.sites.get(PREFERRED_FRONT_ID))?.definition;
  if (!front || !front.enabled) return results;
  const state = await store.state.load(front.id);
  const shop = storeOf(front);
  const frontUrl = (front.source as { productUrl?: string }).productUrl;
  if (!shop || !frontUrl) return results;

  const okAt = Date.parse(String(state?.lastSuccessAt ?? ""));
  const roster = new Set(Date.now() - okAt < PREFERRED_FRONT_MAX_AGE_MS ? Object.keys((state?.products ?? {}) as object) : []);
  const unlisted = results.some(
    (r) =>
      storeOf(r.def) === shop &&
      r.outcome.events.some((ev) => (ev.type === "new_product" || ev.type === "restock") && ev.product.handle && !roster.has(ev.product.handle)),
  );
  const cooling = Date.parse(String(state?.cooldownUntil ?? "")) > Date.now();
  if (unlisted && !cooling && !results.some((r) => r.def.id === front.id)) {
    // Read-only: nothing is saved, so the checker's own next check still diffs
    // (and records) the bottle; dedupe then drops that repeat.
    try {
      const signal = AbortSignal.timeout(PREFERRED_FRONT_READ_MS);
      const live = await getAdapter(front.source.kind).fetch(front, (state ?? {}) as never, { ...deps, signal } as AdapterDeps);
      if (live.kind === "products") for (const p of live.products) roster.add(p.handle);
    } catch (err) {
      log(`  Preferred-shop read failed (alert goes out without its link): ${(err as Error).message}`);
    }
  }
  return results.map((r) => {
    if (storeOf(r.def) !== shop) return r;
    const events = r.outcome.events.map((ev) =>
      PRODUCT_ALERT_TYPES.has(ev.type) && ev.product.handle && roster.has(ev.product.handle)
        ? { ...ev, product: { ...ev.product, frontUrl } }
        : ev,
    );
    return { ...r, outcome: { ...r.outcome, events } };
  });
}

async function dispatchPass(
  ctx: RunContext,
  checked: CheckedSite[],
  shadows: Set<string>,
  deps: AdapterDeps | undefined,
  failed: OutboxEntry[],
): Promise<void> {
  const { store, channel, dryRun, log = () => {} } = ctx;
  // A nicer link must never cost an alert.
  const results = dryRun
    ? checked
    : await withPreferredFront(store, checked, deps, log).catch((err: Error) => {
        log(`Preferred-shop link error (continuing): ${err.message}`);
        return checked;
      });
  if (dryRun) {
    // In dry-run, still surface what WOULD have been sent (parity with the old
    // inline logging), but persist/send nothing.
    for (const { def, outcome } of results) {
      for (const ev of outcome.events) log(`  → ${ev.type}: ${ev.product.title}`);
    }
    return;
  }

  const errored = results.filter((r) => !r.outcome.ok);
  // "Everything failed" only means "the network / our IP" when the failures
  // span more than one store. Two checkers on one blocked store is a host
  // block: it gets the ordinary site_error pages (with the host-level note and
  // the 🩺 verdict), not a misleading "all sites failing".
  const failedStores = new Set(errored.map((r) => storeOf(r.def) ?? r.def.id));
  const systemic =
    results.length >= SYSTEMIC_MIN_SITES && errored.length === results.length && failedStores.size >= SYSTEMIC_MIN_SITES;

  // Self-heal plumbing (self-heal.ts). A page that Discord refuses goes to the
  // outbox like any other alert — an outage is exactly when Discord may be
  // unreachable too.
  const heal = ctx.selfHeal ?? defaultSelfHeal();
  const page = async (event: Alert): Promise<void> => {
    await store.history.append(null, [event]);
    if (!channel) return;
    try {
      await channel.send("Beacon worker", event);
    } catch (err) {
      failed.push({ at: new Date().toISOString(), site: "Beacon worker", alert: event });
      log(`  Discord ${event.type} error (queued for retry): ${(err as Error).message}`);
    }
  };
  const kinds = errored.map((r) => {
    const last = (r.outcome.newState.errorLog as Array<{ message?: string; statusCode?: number | null }> | undefined)?.at(-1);
    return failureKind(last?.statusCode, last?.message ?? "");
  });
  const allFailed = results.length > 0 && errored.length === results.length;
  const allConnect = allFailed && kinds.every((k) => k === "connect");

  // Sustained outage → one self-redeploy. Runs on ANY all-failed pass while an
  // episode is open (most passes check a single site), never on the first.
  if (allConnect) {
    try {
      await maybeAutoRedeploy(ctx, heal, page);
    } catch (err) {
      log(`Auto-redeploy error (continuing): ${(err as Error).message}`);
    }
  }

  if (systemic) {
    log(`[systemic] All ${results.length} checked sites failed this pass.`);
    if (!systemicAlerted) {
      systemicAlerted = true;
      let state = await loadSystemic(store);
      if (!state.open) {
        state = { ...state, open: { since: new Date().toISOString() } };
        await saveSystemic(store, state);
      }
      const sample = errored
        .slice(0, 4)
        .map((r) => `• ${r.def.name}: ${(r.outcome.newState.lastError as string | undefined) || "failed"}`)
        .join("\n");
      // Word the page by cause. For connect failures the control probe says
      // whether it is our whole network or just the route to these stores.
      const n = results.length;
      let cause: string;
      if (allConnect) {
        const reachable = await heal.probe().catch(() => false);
        cause = reachable
          ? `None of the ${n} checked sites could be reached — every connection failed before the store answered (each ` +
            `was retried once). A control host (${new URL(controlUrl()).hostname}) DID answer, so Railway's network is up ` +
            `and it is the route to these stores that is down. This is not a block.`
          : `None of the ${n} checked sites could be reached, and neither could a control host ` +
            `(${new URL(controlUrl()).hostname}) — Railway's outbound network is down. This is not a block.`;
      } else if (kinds.every((k) => k === "block" || k === "stall")) {
        cause = `All ${n} checked sites refused or stalled the request this pass — the egress IP looks blocked.`;
      } else {
        cause =
          `Every one of the ${n} checked sites failed this pass, in different ways — likely a network ` +
          `outage or the egress IP being blocked, not a per-site problem.`;
      }
      const mins = Math.round(REDEPLOY_AFTER_MS / 60_000);
      const next = !allConnect
        ? `What to check: hit 🩺 Diagnose on any tile; if it stays blocked, a Railway redeploy can rotate the egress IP.`
        : state.open?.redeployedAt
          ? `Beacon already redeployed itself (${state.open.redeployedAt}) and the stores are still unreachable — ` +
            `this one needs you: check Railway's status page and deploy logs.`
          : heal.redeploy
            ? `Nothing to do yet: if this lasts ${mins} min Beacon redeploys itself once (max 1/day) to get a fresh route.`
            : `If this lasts, redeploy on Railway. (Auto-redeploy after ${mins} min is not armed — set RAILWAY_API_TOKEN.)`;
      await page({
        type: "system_degraded",
        product: {
          title: "All sites failing",
          url: "",
          note: `${cause}\n${sample}\n\n${next} You'll get an all-clear when checks succeed again.`,
        },
      });
    }
    // Suppress the individual site_error pings this pass — the aggregate covers it.
    return;
  }

  // Reset only on evidence of recovery: most passes check 0-1 sites, and a
  // pass that proves nothing must not re-arm the page for the same episode.
  if (results.some((r) => r.outcome.ok)) {
    systemicAlerted = false;
    // All-clear: close the episode with how long it lasted.
    try {
      const state = await loadSystemic(store);
      if (state.open) {
        const mins = Math.max(1, Math.round((Date.now() - Date.parse(state.open.since)) / 60_000));
        const lasted = mins >= 90 ? `${(mins / 60).toFixed(1)} h` : `${mins} min`;
        await saveSystemic(store, { ...state, open: null });
        await page({
          type: "site_recovered",
          product: {
            title: "All clear — sites reachable again",
            url: "",
            note:
              `Checks are succeeding again. The systemic failure lasted about ${lasted}` +
              `${state.open.redeployedAt ? ", and Beacon redeployed itself during it" : ""}.`,
          },
        });
      }
    } catch (err) {
      log(`All-clear error (continuing): ${(err as Error).message}`);
    }
  }

  // Host-level view (3c): which hosts have 2+ failing checkers this pass.
  const failingByHost = new Map<string, string[]>();
  for (const { def } of errored) {
    const host = hostOf(def);
    if (!host) continue;
    failingByHost.set(host, [...(failingByHost.get(host) ?? []), def.name]);
  }

  // Cross-site duplicate memory (2b) + per-pass send bookkeeping (3c).
  const dedupeKeys = await loadDedupeKeys(store).catch(() => ({}) as Record<string, string>);
  let dedupeDirty = false;

  for (const { def, outcome } of results) {
    // Digest gate (3c): one site producing a pile of product alerts in a single
    // pass (a whole collection going live, a re-baseline) becomes ONE embed.
    const shadow = shadows.has(def.id);
    const productEvents = outcome.events.filter((ev) => PRODUCT_ALERT_TYPES.has(ev.type) && ev.quiet !== true);
    let digested = new Set<Alert>();
    if (channel && !shadow && productEvents.length > SITE_DIGEST_THRESHOLD) {
      log(`  → ${productEvents.length} product alerts from ${def.name} — sending one digest`);
      const digest = await buildSiteDigest(def, productEvents);
      try {
        await channel.send(alertName(def), digest);
        for (const ev of productEvents) {
          if (recordDedupe(dedupeKeys, def, ev)) dedupeDirty = true;
        }
      } catch (err) {
        // Not stamped: a sibling checker's copy may still deliver it. Parked in
        // the outbox — a failed digest used to take the whole drop with it.
        log(`  Discord digest error (queued for retry): ${(err as Error).message}`);
        failed.push({ at: new Date().toISOString(), site: alertName(def), alert: digest });
      }
      digested = new Set(productEvents);
    }

    for (const ev of outcome.events) {
      if (digested.has(ev)) continue; // already covered by this site's digest
      // self_healed is self-healing telemetry, not a problem to act on: record it
      // to history + the dashboard (⛑ chips / fetchVia state) but never page
      // Discord. Operator's call (2026-07-19) — only genuine problems should ping.
      // A real outage still pages as site_error when BOTH channels fail, and
      // product drops still alert normally (they flow via whichever channel works).
      // baseline is likewise history-only; an explicitly-quiet event is damped too.
      // A deprecated checker shadowed by a live sibling (see shadowSiteIds) is
      // history-only wholesale — and `continue`s BEFORE the dedupe stamp below,
      // so its sighting never swallows the live checker's page.
      const historyOnly = ev.type === "baseline" || ev.type === "self_healed" || ev.quiet === true || shadow;
      log(`  → ${ev.type}: ${ev.product.title}${historyOnly ? (shadow ? " (deprecated shadow — history only)" : " (history only)") : ""}`);
      if (historyOnly || !channel) continue;

      // Same product, same host, more than one checker watching it: page once
      // (2b). Every tile still records it in history and still shows it — only
      // the Discord duplicate is dropped. Checked here, after the history-only
      // gate, so a suppressed event never consumes the key.
      if (def.alerts.dedupeAcrossSites !== false) {
        const key = alertKey(def, ev);
        const seen = key ? parseDedupeEntry(dedupeKeys[key]) : null;
        // Only a DIFFERENT checker's sighting counts as a duplicate: the same
        // checker can only repeat a transition after the opposite one (a
        // sell-out it may not even alert on), so its repeat is a real event.
        // Nor is the first alert that can link to the preferred shop, when the
        // one already sent went out before the bottle was listed there.
        const addsFront = !!ev.product.frontUrl && ev.type !== "sold_out" && !seen?.front;
        if (seen && seen.siteId !== def.id && !addsFront && Date.now() - seen.at < CROSS_SITE_DEDUPE_MS) {
          log(`     (duplicate of an alert already sent for this store — not re-paged)`);
          continue;
        }
      }

      let note = ev.product.note ?? "";
      if (ev.type === "site_error") {
        // Auto-diagnosis (3b): run the same step-by-step probe the 🩺 button
        // runs and ship the verdict INSIDE the page — the alert arrives already
        // explaining itself. Short per-step timeout; failures never block the send.
        try {
          const report = await diagnoseSite(def, deps, {
            stepTimeoutMs: 8_000,
            // Let it retest the exact request this failure died on (blind-spot
            // guard: a page-1 probe can pass while the scan fails pages deep).
            lastError: outcome.newState.lastError as string | undefined,
          });
          note += `\n\n🩺 Auto-diagnosis: ${report.verdict}`;
        } catch (err) {
          log(`  auto-diagnose failed: ${(err as Error).message}`);
        }
        const host = hostOf(def);
        const siblings = host ? failingByHost.get(host) ?? [] : [];
        if (siblings.length >= 2) {
          note += `\n\n⚠ Host-level: ${siblings.length} checkers on ${host} are failing together (${siblings.join(", ")}) — one host block, one fix clears them all.`;
        }
      }

      const outgoing = note === ev.product.note ? ev : { ...ev, product: { ...ev.product, note } };
      try {
        await channel.send(alertName(def), outgoing);
        // Stamped only after a successful send: if Discord failed here, a
        // sibling checker's copy of the same alert must still get through.
        if (recordDedupe(dedupeKeys, def, ev)) dedupeDirty = true;
      } catch (err) {
        log(`  Discord error (queued for retry): ${(err as Error).message}`);
        failed.push({ at: new Date().toISOString(), site: alertName(def), alert: outgoing });
      }
    }
  }

  if (dedupeDirty) await saveDedupeKeys(store, dedupeKeys);
}

// ── Cross-site dedupe helpers (2b) ───────────────────────────────────────────
// Identity is store + product handle + alert type: the same bottle on the same
// store, however many checkers happen to see it. Site-level events (site_error,
// self_healed, …) are never deduped — those are per-checker facts.
function alertKey(def: SiteDefinition, ev: Alert): string | null {
  if (!PRODUCT_ALERT_TYPES.has(ev.type) || !ev.product.handle) return null;
  const store = storeOf(def);
  return store ? `${store}|${ev.product.handle}|${ev.type}` : null;
}

/** The backing store a checker reads. Shopify sources that name their
 *  `*.myshopify.com` domain (Storefront source or fallback) key on it, so two
 *  front doors onto one store — thereveries.co's Buy Button and sharedpour.com,
 *  both shared-pour.myshopify.com — page a drop once, not twice 7 min apart
 *  (2026-09 review: 25 of 178 product pages were this duplicate). Everything
 *  else keys on the public host. */
export function storeOf(def: SiteDefinition): string | null {
  const src = def.source as { kind: string; domain?: string; storefrontFallback?: { domain?: string } };
  const shop =
    src.kind === "shopify_graphql" ? src.domain : src.kind === "shopify_rest" ? src.storefrontFallback?.domain : undefined;
  return shop ? shop.toLowerCase() : hostOf(def);
}

/** Remember a delivered product alert. Any other transition recorded for the
 *  same store+handle is cleared, so the key only suppresses a true duplicate
 *  sighting of THIS transition: restock → sold out → restock again inside the
 *  window (cart holds expiring at a drop — the real buy window) pages twice. */
function recordDedupe(keys: Record<string, string>, def: SiteDefinition, ev: Alert): boolean {
  const key = alertKey(def, ev);
  if (!key) return false;
  const prefix = key.slice(0, key.lastIndexOf("|") + 1);
  for (const k of Object.keys(keys)) if (k.startsWith(prefix) && k !== key) delete keys[k];
  keys[key] = `${new Date().toISOString()}|${def.id}${ev.product.frontUrl ? "|front" : ""}`;
  return true;
}

/** Entry format `<iso>|<siteId>[|front]` (front = it linked to the preferred
 *  shop); legacy entries are a bare ISO string. */
function parseDedupeEntry(v: string | undefined): { at: number; siteId: string | null; front: boolean } | null {
  if (!v) return null;
  const [iso, siteId, front] = v.split("|");
  const at = Date.parse(iso!);
  return Number.isFinite(at) ? { at, siteId: siteId ?? null, front: front === "front" } : null;
}

async function loadDedupeKeys(store: BeaconStore): Promise<Record<string, string>> {
  const raw = await store.meta.get(DEDUPE_META_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const cutoff = Date.now() - CROSS_SITE_DEDUPE_MS;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, string>)) {
      const entry = typeof v === "string" ? parseDedupeEntry(v) : null;
      if (entry && entry.at >= cutoff) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function saveDedupeKeys(store: BeaconStore, keys: Record<string, string>): Promise<void> {
  const entries = Object.entries(keys);
  const bounded =
    entries.length > DEDUPE_KEYS_CAP
      ? Object.fromEntries(
          entries
            .sort((a, b) => (parseDedupeEntry(b[1])?.at ?? 0) - (parseDedupeEntry(a[1])?.at ?? 0))
            .slice(0, DEDUPE_KEYS_CAP),
        )
      : keys;
  try {
    await store.meta.set(DEDUPE_META_KEY, JSON.stringify(bounded));
  } catch {
    /* best-effort: a failed write only costs a duplicate ping */
  }
}

/** One embed standing in for a batch of this site's product alerts (3c). */
async function buildSiteDigest(def: SiteDefinition, events: Alert[]): Promise<Alert> {
  const label = (t: string): string => (t === "new_product" ? "NEW" : t === "restock" ? "BACK" : "GONE");
  const rows = await Promise.all(
    events.slice(0, DIGEST_MAX_LINES).map(async (e) => {
      const tail = e.product.minPrice != null ? ` — $${e.product.minPrice}` : "";
      const plain = `• [${label(e.type)}] ${e.product.title}${tail}`;
      const link = mdLink(e.product.title, productPageUrl(e.product));
      const linked = link ? `• [${label(e.type)}] ${link}${tail}` : plain;
      const extras = extraLinks(e, await registryRefForAlert(e.product));
      return { plain, linked, full: [linked, ...extras].join(" · ") };
    }),
  );
  // Every bottle's product link comes before anyone's cart / registry links.
  const allFit = rows.reduce((n, r) => n + r.full.length + 1, 0) <= DIGEST_LINK_CHARS;
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const rich = allFit ? r.full : r.linked;
    const line = used + rich.length <= DIGEST_LINK_CHARS ? rich : r.plain;
    if (used + line.length > DIGEST_MAX_CHARS) break;
    lines.push(line);
    used += line.length + 1;
  }
  const extra = events.length - lines.length;
  const kinds = [...new Set(events.map((e) => e.type))];
  return {
    type: kinds.length === 1 && kinds[0] === "new_product" ? "new_product" : "site_changed",
    product: {
      title: `${events.length} changes at ${def.name}`,
      url: sourceUrl(def),
      note:
        `${lines.join("\n")}${extra > 0 ? `\n…and ${extra} more` : ""}\n\n` +
        `Batched into one alert (more than ${SITE_DIGEST_THRESHOLD} at once) — full detail on the dashboard.`,
    },
  };
}

/** Discord's site label — a deprecated checker says so, so its alerts are
 *  never mistaken for the checker that replaced it. (Only reached when the
 *  deprecated checker is the last live one on its host — see shadowSiteIds.) */
function alertName(def: SiteDefinition): string {
  return def.deprecated ? `${def.name} (deprecated)` : def.name;
}
