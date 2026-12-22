// Discord webhook channel — ported from notifiers/discord.js. Rich embeds,
// color/label per alert type, site-level vs product-level formatting, and 429
// retry_after handling. Reuses @beacon/fetch's httpPost (shared deadline +
// socket timeout) instead of a hand-rolled https client.

import { httpPost } from "@beacon/fetch";
import { formatLag, registryRefForAlert, sleep, type Alert, type AlertProduct, type AlertType } from "@beacon/shared";
import type { NotificationChannel } from "./types.js";

// site_changed (purple) fires when a tracked product stays not-buyable but its
// CTA/button text changes (see @beacon/shared diff.ts); color + label below.
const COLORS: Record<string, number> = {
  new_product: 0x3498db, // blue
  restock: 0x2ecc71, // green
  sold_out: 0xe74c3c, // red
  site_reset: 0xf39c12, // orange (password / coming-soon wall)
  site_changed: 0x9b59b6, // purple (reserved)
  site_error: 0xe67e22, // dark orange
  site_recovered: 0x16a085, // teal
  imminent_timeout: 0xf1c40f, // yellow
  system_degraded: 0xc0392b, // crimson (all sites failing at once — likely IP block / network)
  self_healed: 0x00bcd4, // cyan (fallback channel engaged/disengaged — informational)
};

const LABELS: Record<string, string> = {
  new_product: "New Product",
  restock: "Back In Stock",
  sold_out: "Sold Out",
  site_reset: "🌊 Wave Reset",
  site_changed: "🔔 Store Changed",
  site_error: "🚨 Site Down",
  site_recovered: "✅ Site Recovered",
  imminent_timeout: "⏱ Imminent Timed Out",
  system_degraded: "🛑 Systemic Failure",
  self_healed: "⛑ Self-Healed",
};

const SITE_LEVEL = new Set<AlertType>([
  "site_reset",
  "site_changed",
  "site_error",
  "site_recovered",
  "imminent_timeout",
  "system_degraded",
  "self_healed",
]);

const SITE_DEFAULTS: Record<string, string> = {
  site_reset: "Coming Soon page detected — shop has reset between waves.",
  site_changed: "Something changed on the store page.",
  site_error: "Repeated check failures — investigate.",
  site_recovered: "Checks are succeeding again.",
  imminent_timeout: "Imminent mode auto-disabled after timeout.",
  system_degraded: "Every site failed this pass — likely a network outage or the egress IP being blocked.",
  self_healed: "A primary channel was blocked; checks continue via a fallback channel.",
};

interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}
interface Embed {
  title: string;
  color: number;
  description: string;
  fields: EmbedField[];
  url?: string;
  timestamp: string;
  thumbnail?: { url: string };
}

// Discord rejects a field value over 1024 chars (the whole embed, not just the field).
function capField(v: string): string {
  return clip(v, 1024);
}

// Discord's hard embed limits. Going over is a 400 and the alert is simply
// gone — and the alerts most likely to go over (a digest of a big drop, a very
// long product title) are the ones that matter most. Clip, never lose.
const TITLE_MAX = 256;
const DESCRIPTION_MAX = 4096;
function clip(v: string, max: number): string {
  return v.length <= max ? v : `${v.slice(0, max - 1)}…`;
}

export interface RegistryLinkRef {
  url: string;
  exact: boolean;
}

/** `[label](url)`, or null when the URL isn't a usable http(s) one. */
export function mdLink(label: string, url: string | null | undefined): string | null {
  try {
    const u = new URL(url ?? "");
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    // A raw ")" in the URL or "]" in the label would end the link early.
    const href = u.href.replace(/\(/g, "%28").replace(/\)/g, "%29");
    return `[${label.replace(/\[/g, "(").replace(/\]/g, ")")}](${href})`;
  } catch {
    return null;
  }
}

/** The main link: the preferred shop page, else the bottle's own page, else the shop URL. */
export function productPageUrl(product: AlertProduct): string {
  return product.frontUrl || product.pageUrl || product.url;
}

/** "View on t8ke.com" — names the site, for an alert that links to two. */
function viewOn(url: string): string {
  try {
    return `View on ${new URL(url).hostname.replace(/^www\./, "")}`;
  } catch {
    return "View Product";
  }
}

/** The bottle's own store page, when the main link went to the preferred shop page instead. */
function storePageOf(product: AlertProduct): string | null {
  const own = product.pageUrl || product.url;
  return product.frontUrl && own && own !== product.frontUrl ? own : null;
}

/** Cart permalink (puts the bottle in the operator's own cart; never buys).
 *  Shown whenever there is one, even if the store says "not available yet" —
 *  the operator would rather have a link that may not work than none. Only a
 *  sold-out alert drops it. */
function cartLinkOf(alert: Alert): string | null {
  return alert.type !== "sold_out" && alert.product.cartUrl ? alert.product.cartUrl : null;
}

const registryLabel = (r: RegistryLinkRef): string => (r.exact ? "📖 Registry" : "📖 Search Registry");

/** The second store page, cart and registry links as message text, for embeds and digest lines. */
export function extraLinks(alert: Alert, registry?: RegistryLinkRef | null): string[] {
  const storePage = storePageOf(alert.product);
  return [
    storePage ? mdLink(viewOn(storePage), storePage) : null,
    mdLink("🛒 Add to Cart", cartLinkOf(alert)),
    registry ? mdLink(registryLabel(registry), registry.url) : null,
  ].filter((l): l is string => l != null);
}

/** Pure: build the Discord webhook JSON payload for an alert. */
export function buildDiscordPayload(siteName: string, alert: Alert, registry?: RegistryLinkRef | null): string {
  const { type, product } = alert;
  const color = COLORS[type] ?? 0x95a5a6;
  const label = LABELS[type] ?? type;
  const siteLevel = SITE_LEVEL.has(type);

  const hasUrl = typeof product.url === "string" && product.url.length > 0;
  // Product alerts link straight to the bottle's own page when the source has
  // one (`url` can be a shared shop page, e.g. the SharedPour Channel's
  // homepage); `url` itself stays as stored — behindWall() gates by its host.
  const pageUrl = !siteLevel && product.pageUrl && product.pageUrl !== product.url ? product.pageUrl : null;
  const frontUrl = siteLevel ? null : product.frontUrl || null;
  const storePage = siteLevel ? null : storePageOf(product);
  const primaryUrl = frontUrl ?? pageUrl ?? product.url;
  const primaryLabel = siteLevel ? "View Site" : frontUrl ? viewOn(frontUrl) : "View Product";
  const cartUrl = siteLevel ? null : cartLinkOf(alert);

  let embed: Embed;
  if (siteLevel) {
    embed = {
      title: `${label} — ${siteName}`,
      color,
      description: product.note ?? SITE_DEFAULTS[type] ?? "",
      fields: type === "site_reset" ? [{ name: "Expected", value: "New bottles in 2–14 days", inline: true }] : [],
      ...(hasUrl ? { url: product.url } : {}),
      timestamp: new Date().toISOString(),
    };
  } else {
    // The links are in the text as well as on the buttons: Discord can ignore a
    // webhook's buttons, and the product link must never depend on them.
    const links = [mdLink(`🔗 ${primaryLabel}`, primaryUrl), ...extraLinks(alert, registry)].filter(Boolean).join(" · ");
    // A digest (many bottles in one alert) carries its list in `note` and has
    // no price or stock state of its own.
    const body = product.details ?? product.note;
    const isDigest = product.available === undefined && product.note != null;
    const priceStr = product.minPrice != null ? `$${product.minPrice.toFixed(2)}` : "Price unknown";
    embed = {
      title: `${label}: ${product.title}`,
      color,
      // Cleaned product description / tasting notes, when the source has them.
      // Links come first so clipping a long description can't cut them off.
      description: [`**${siteName}**${links ? `\n${links}` : ""}`, body].filter(Boolean).join("\n\n"),
      fields: isDigest
        ? []
        : [
            { name: "Price", value: priceStr, inline: true },
            { name: "Status", value: product.available ? "✅ Available" : "❌ Sold Out", inline: true },
          ],
      url: primaryUrl,
      timestamp: new Date().toISOString(),
    };
    // Detection lag: how long after the store's own clock Beacon noticed.
    const lag = type === "new_product" || type === "restock" ? formatLag(product.lagSec) : null;
    if (lag) {
      embed.fields.push({
        name: "Caught",
        value: product.lagBasis === "listed" ? `${lag} after it went live` : `≤ ${lag} after the store changed it`,
        inline: true,
      });
    }
    if (product.vendor) embed.fields.push({ name: "Vendor", value: product.vendor, inline: true });
    if (product.productType) embed.fields.push({ name: "Type", value: product.productType, inline: true });
    if (product.tags?.length) embed.fields.push({ name: "Tags", value: capField(product.tags.join(", ")), inline: false });
    if (product.image) embed.thumbnail = { url: product.image };
  }

  embed.title = clip(embed.title, TITLE_MAX);
  embed.description = clip(embed.description, DESCRIPTION_MAX);

  return JSON.stringify({
    username: "Beacon",
    embeds: [embed],
    // A Discord link button requires a valid URL; system-level alerts (DB down,
    // systemic failure) carry none, so omit the button entirely in that case.
    ...(hasUrl
      ? {
          components: [
            {
              type: 1,
              components: [
                { type: 2, style: 5, label: primaryLabel, url: primaryUrl },
                ...(storePage ? [{ type: 2, style: 5, label: viewOn(storePage), url: storePage }] : []),
                ...(cartUrl ? [{ type: 2, style: 5, label: "🛒 Add to Cart", url: cartUrl }] : []),
                ...(registry && !siteLevel ? [{ type: 2, style: 5, label: registryLabel(registry), url: registry.url }] : []),
                // The shared shop page, when the main link went to the product's own page.
                ...(pageUrl && !frontUrl ? [{ type: 2, style: 5, label: "View Shop", url: product.url }] : []),
              ],
            },
          ],
        }
      : {}),
  });
}

const MAX_RETRIES = 4;
// A webhook 5xx or a dropped connection is usually over in a second or two;
// without a retry that blip cost the alert outright (the diff never re-fires).
// A request that hit its 30 s deadline is NOT retried here — three of those
// per alert would hold the whole pass; run.ts' outbox retries it next pass.
const TRANSIENT_RETRIES = 2;
const NO_INLINE_RETRY_RE = /deadline exceeded/i;

/** Discord drops a plain webhook's buttons unless the URL asks for them. */
function withComponents(webhookUrl: string): string {
  const u = new URL(webhookUrl);
  u.searchParams.set("with_components", "true");
  return u.href;
}

export class DiscordChannel implements NotificationChannel {
  readonly name = "discord";
  constructor(
    private readonly webhookUrl: string,
    /** Base wait before a transient retry (×1, ×3). Tests pass 0. */
    private readonly retryDelayMs = 1_000,
  ) {}

  async send(siteName: string, alert: Alert): Promise<void> {
    const registry = SITE_LEVEL.has(alert.type) ? null : await registryRefForAlert(alert.product);
    const payload = buildDiscordPayload(siteName, alert, registry);
    const { components, ...plain } = JSON.parse(payload) as { components?: unknown };
    if (!components) return this.post(this.webhookUrl, payload, 0);
    try {
      await this.post(withComponents(this.webhookUrl), payload, 0);
    } catch (err) {
      // Discord refused the message: the buttons are the optional part, so
      // send it once more without them (the links are in the text too).
      if (!/returned 400/.test((err as Error).message)) throw err;
      await this.post(this.webhookUrl, JSON.stringify(plain), 0);
    }
  }

  private async post(url: string, payload: string, attempt: number): Promise<void> {
    const transientLeft = attempt < TRANSIENT_RETRIES;
    const backoff = this.retryDelayMs * (attempt === 0 ? 1 : 3);
    let res;
    try {
      res = await httpPost(url, payload, { throwOnHttpError: false });
    } catch (err) {
      if (!transientLeft || NO_INLINE_RETRY_RE.test((err as Error).message)) throw err;
      await sleep(backoff);
      return this.post(url, payload, attempt + 1);
    }

    if (res.status >= 500 && transientLeft) {
      await sleep(backoff);
      return this.post(url, payload, attempt + 1);
    }

    if (res.status === 429 && attempt < MAX_RETRIES) {
      let retryAfter = 1;
      try {
        retryAfter = (JSON.parse(res.body) as { retry_after?: number })?.retry_after ?? 1;
      } catch {
        /* use default */
      }
      await sleep(retryAfter * 1000 + 200);
      return this.post(url, payload, attempt + 1);
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Discord webhook returned ${res.status}: ${res.body}`);
    }
  }
}
