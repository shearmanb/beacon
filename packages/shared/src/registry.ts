// The Reveries Registry (reveriesregistry.com) — an independent, fan-made
// archive of every Reveries release, one page per release
// (`bottle.html?id=<n>`). Beacon links each Reveries bottle to its registry
// page when the registry has it, and to a registry search for its name (or the
// homepage, when the title quotes no name) otherwise.
//
// Source: the site serves its whole catalog as one static script, `data.js`
// (`const BARRELS = [ {id, name, …, series, group, …}, … ]`, ~100 KB, robots
// allows all). It is fetched at most every 12 h per process (the dashboard for
// its pages, the worker for Discord alerts) and held in memory only: nothing
// touches the database or the backup.
// It is never executed — each record line is read with a regex for the four
// fields the links need.
//
// Since 2026-12 newer releases are NOT in data.js (187 there, 294 pages in
// sitemap.xml), so the sitemap's `/releases/<name-slug>` pages are the second
// source: a quoted name equal to exactly one slug links to that page. The
// sitemap is a bonus — if it can't be read, data.js matching still works.
//
// Matching refuses to guess, the same rule Drop Tracker's bottle matcher
// follows (a confident wrong link is worse than the homepage):
//   1. the bottle's name (quoted in the title, or what is left once the brand,
//      age, proof and barrel number are removed: `bottleKeyword`) equal to
//      exactly one record's name, or to exactly one sitemap release page — and
//      never to a GROUP name ("Cask in Point", "EndAlz" are store groups that
//      span several barrels);
//   2. else a barrel number in the title ("#27706") equal to exactly one
//      record's `series`.
//
// Self-healing: a failed fetch, or a parse that finds far fewer records than
// the last good one (the file changed shape), keeps the last good catalog and
// records why; with no good catalog at all every link is the homepage.
// `registryStatus()` exposes this to /api/ops/status.

export const REGISTRY_HOME = "https://reveriesregistry.com/";
const DATA_URL = "https://reveriesregistry.com/data.js";
const SITEMAP_URL = "https://reveriesregistry.com/sitemap.xml";
const TTL_MS = 12 * 3_600_000;
/** After a failure, wait this long before trying again (don't hammer a dead host). */
const RETRY_MS = 30 * 60_000;
const FETCH_TIMEOUT_MS = 8_000;
/** A parse yielding under this share of the last good count is treated as a shape change. */
const MIN_SHARE = 0.5;

export interface RegistryEntry {
  id: number;
  name: string;
  series: string;
  group: string;
}

export interface RegistryIndex {
  bySeries: Map<string, number[]>;
  byName: Map<string, number[]>;
  groups: Set<string>;
  /** Release-page slugs from the sitemap (`wake-of-the-ship`). */
  slugs: Set<string>;
  count: number;
}

/** Lowercase, accents and apostrophes dropped, everything else to single spaces. */
export function normName(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[’'`]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function field(line: string, key: string): string {
  const m = line.match(new RegExp(`\\b${key}:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
  return m ? m[1]!.replace(/\\(.)/g, "$1") : "";
}

/** Read the four fields out of the registry's data.js text. Never evaluates it. */
export function parseRegistry(js: string): RegistryEntry[] {
  const out: RegistryEntry[] = [];
  for (const line of js.split("\n")) {
    const id = line.match(/\{\s*id:\s*(\d+)\s*,/);
    if (!id) continue;
    const name = field(line, "name");
    if (!name) continue;
    out.push({ id: Number(id[1]), name, series: field(line, "series"), group: field(line, "group") });
  }
  return out;
}

/** The release-page slugs listed in the registry's sitemap. */
export function parseSitemap(xml: string): Set<string> {
  return new Set([...xml.matchAll(/<loc>https:\/\/reveriesregistry\.com\/releases\/([a-z0-9-]+)<\/loc>/g)].map((m) => m[1]!));
}

export function buildIndex(entries: RegistryEntry[], slugs: Set<string> = new Set()): RegistryIndex {
  const bySeries = new Map<string, number[]>();
  const byName = new Map<string, number[]>();
  const groups = new Set<string>();
  const push = (m: Map<string, number[]>, k: string, id: number) => m.set(k, [...(m.get(k) ?? []), id]);
  for (const e of entries) {
    const s = e.series.trim().toLowerCase();
    if (s && s !== "n/a") push(bySeries, s, e.id);
    const n = normName(e.name);
    if (n) push(byName, n, e.id);
    // A group can list several names ("Bourbon BarrALZ / EndAlz").
    for (const g of e.group.split("/")) if (normName(g)) groups.add(normName(g));
  }
  return { bySeries, byName, groups, slugs, count: entries.length };
}

/** Names a title puts in quotes: "Glaze", “Glaze”, or 'Corvid's Choice' (the
 *  auction house's style; a single quote only counts at a word's edge). */
function quotedNames(title: string): string[] {
  return [
    ...[...title.matchAll(/["“”]([^"“”]{2,60})["“”]/g)].map((m) => m[1]!.trim()),
    ...[...title.matchAll(/(?<=\s|^)['‘](\S.{0,58}?\S)['’](?=\s|$)/g)].map((m) => m[1]!),
  ];
}

/** Parts of a store title that describe the bottle rather than name it. */
const NOT_THE_NAME: RegExp[] = [
  /\*[^*]*\*/g, // *NO HOLDS OR COMBINES*
  /\([^)]*\)|\[[^\]]*\]/g,
  /#\s*[a-z]{0,4}\d+[a-z0-9-]*/gi, // barrel number
  /\b\d+(?:\.\d+)?\s*°?\s*(?:proof|pf|prf|abv|%)(?!\w)(?:\s*abv)?/gi,
  /\b\d+\s*-?\s*(?:years?|yrs?|months?|mo)\b/gi,
  /\bfinished in\b.*$/i,
  /\b(?:the\s+)?reveries\b/gi,
  /\bt8ke\b/gi,
  /\b(?:reserve cask|single (?:barrel|cask)|(?:barrel|cask) (?:strength|proof)|(?:private )?(?:barrel )?select(?:ion)?|rare release|limited edition|festival exclusive|release|bundle|exclusive)\b/gi,
  /\b(?:kentucky|indiana|tennessee|straight|bespoke|blends?|bourbon|rye|whiske?y)\b/gi,
];

/** A release whose number is part of its name in the registry: `Raven V`,
 *  `The Deep Tide 2`, `Dread Batch 1`, `Murder of Crows MOC17`. */
function numberedName(title: string): string | null {
  const raven = title.match(/\braven\b["”']?\s+(?:rare release\s+)?(?:batch\s+)?([ivx]+)\b/i);
  if (raven) return `Raven ${raven[1]!.toUpperCase()}`;
  const tide = title.match(/\bthe deep\b.*\btide\s*#?\s*(\d+)/i);
  if (tide) return `The Deep Tide ${tide[1]}`;
  const dread = title.match(/\bdread\b.*\bbatch\s*#?\s*(\d+)/i);
  if (dread) return `Dread Batch ${dread[1]}`;
  const crows = title.match(/\bmurder of crows\b\s*#\s*(\d{1,2})\b/i);
  return crows ? `Murder of Crows MOC${crows[1]!.padStart(2, "0")}` : null;
}

/** The bottle's name as search words, or "" when the title carries none. The
 *  registry's search needs EVERY word to match, so this is the name and no more. */
export function bottleKeyword(title: string): string {
  const quoted = quotedNames(title)[0];
  const numbered = numberedName(title);
  if (numbered && !(quoted && numbered.startsWith("Murder"))) return numbered;
  // "Cask In Point: Evi-dense" is group: name, and the name finds it.
  if (quoted) return quoted.split(/:\s+/).pop()!.trim();
  let t = title.replace(/&amp;/g, "&").replace(/[’‘]/g, "'").replace(/["“”]/g, "");
  for (const re of NOT_THE_NAME) t = t.replace(re, " | ");
  const part = t
    .split(/\s*(?:\||:|–|—|\s-\s)\s*/)
    .map((x) => x.replace(/^[\s,.&-]+|[\s,.&-]+$/g, ""))
    .find((x) => /[a-z]{2}/i.test(x) && !/^(?:the|an|and|with|by|x)$/i.test(x));
  return (part ?? "").split(/\s+/).slice(0, 5).join(" ");
}

/** Names worth an exact page. A numbered release only ever counts under its
 *  number, and a bundle (several bottles) only under a name it quotes. */
function candidateNames(title: string): string[] {
  const bundle = /\bbundle\b/i.test(title);
  const numbered = numberedName(title);
  if (numbered && !numbered.startsWith("Murder")) return bundle ? [] : [numbered];
  const names = quotedNames(title);
  if (bundle) return names;
  return [...(numbered ? [numbered] : []), ...names, bottleKeyword(title)];
}

/** The registry id whose name a title carries, or null when it can't be told without guessing. */
export function matchName(title: string, idx: RegistryIndex): number | null {
  for (const q of candidateNames(title)) {
    const n = normName(q);
    if (!n || idx.groups.has(n)) continue;
    const ids = idx.byName.get(n);
    if (ids?.length === 1) return ids[0]!;
  }
  return null;
}

/** The registry id whose `series` is a barrel number in the title ("#27706"). */
export function matchSeries(title: string, idx: RegistryIndex): number | null {
  for (const m of title.matchAll(/#\s*([A-Za-z]{0,4}\d{3,6}(?:-[A-Za-z])?)\b/g)) {
    const ids = idx.bySeries.get(m[1]!.toLowerCase());
    if (ids?.length === 1) return ids[0]!;
  }
  return null;
}

/** The release page whose slug is exactly the title's bottle name. Refused
 *  for a group name, or when numbered siblings exist (`behemoth`,
 *  `behemoth-801`): the name alone can't say which barrel. */
export function matchSlug(title: string, idx: RegistryIndex): string | null {
  for (const q of candidateNames(title)) {
    const n = normName(q);
    const slug = n.replace(/ /g, "-");
    if (!n || idx.groups.has(n) || !idx.slugs.has(slug)) continue;
    const numbered = new RegExp(`^${slug}-\\d`);
    if (![...idx.slugs].some((s) => numbered.test(s))) return slug;
  }
  return null;
}

export function registryUrl(id: number | null): string {
  return id == null ? REGISTRY_HOME : `${REGISTRY_HOME}bottle.html?id=${id}`;
}

// ── In-memory cache (one per process) ─────────────────────────────

interface CacheState {
  index: RegistryIndex | null;
  fetchedAt: number | null;
  lastTryAt: number | null;
  lastError: string | null;
  inflight: Promise<void> | null;
}
const cache: CacheState = { index: null, fetchedAt: null, lastTryAt: null, lastError: null, inflight: null };

async function refresh(fetchImpl: typeof fetch): Promise<void> {
  cache.lastTryAt = Date.now();
  try {
    const get = async (url: string): Promise<string> => {
      const res = await fetchImpl(url, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: "*/*", "User-Agent": "Beacon (personal bourbon tracker; links to reveriesregistry.com)" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    };
    const [js, xml] = await Promise.all([get(DATA_URL), get(SITEMAP_URL).catch(() => "")]);
    const entries = parseRegistry(js);
    const parsed = parseSitemap(xml);
    const slugs = parsed.size ? parsed : cache.index?.slugs;
    const floor = cache.index ? Math.ceil(cache.index.count * MIN_SHARE) : 1;
    if (entries.length < floor) {
      throw new Error(`parsed ${entries.length} releases (last good ${cache.index?.count ?? 0}) — data.js may have changed shape`);
    }
    cache.index = buildIndex(entries, slugs);
    cache.fetchedAt = Date.now();
    cache.lastError = null;
  } catch (err) {
    cache.lastError = err instanceof Error ? err.message : String(err);
  }
}

/** The current index (refreshing when due), or null when none has ever loaded. Never throws. */
export async function loadRegistry(fetchImpl: typeof fetch = fetch): Promise<RegistryIndex | null> {
  const now = Date.now();
  const stale = cache.fetchedAt == null || now - cache.fetchedAt > TTL_MS;
  const mayRetry = cache.lastTryAt == null || now - cache.lastTryAt > (cache.lastError ? RETRY_MS : 0);
  if (stale && mayRetry && !cache.inflight) {
    cache.inflight = refresh(fetchImpl).finally(() => {
      cache.inflight = null;
    });
  }
  // First load waits (bounded by the fetch timeout); later refreshes serve the
  // last good index while the new one arrives.
  if (!cache.index && cache.inflight) await cache.inflight;
  return cache.index;
}

/** For /api/ops/status: is the registry feed healthy? */
export function registryStatus(): { releases: number; fetchedAt: string | null; lastError: string | null } {
  return {
    releases: cache.index?.count ?? 0,
    fetchedAt: cache.fetchedAt ? new Date(cache.fetchedAt).toISOString() : null,
    lastError: cache.lastError,
  };
}

/** Tests only. */
export function _resetRegistryCache(): void {
  Object.assign(cache, { index: null, fetchedAt: null, lastTryAt: null, lastError: null, inflight: null });
}

/** Where to look a bottle up when no page matched: a search for its name, else
 *  its barrel number, else (a title with neither) the homepage. */
export function registrySearchUrl(title: string): string {
  const name = bottleKeyword(title) || title.match(/#\s*(\d{3,6})\b/)?.[1];
  return name ? `${REGISTRY_HOME}releases?q=${encodeURIComponent(name)}` : REGISTRY_HOME;
}

/** The link a Reveries bottle gets: its own page, or a search for it. */
export function registryRef(title: string, idx: RegistryIndex | null): { url: string; exact: boolean } {
  if (idx) {
    // The name outranks the barrel number: the registry files Orchard Spice's
    // #27729 under Degausser, so the number alone links to the wrong bottle.
    const byName = matchName(title, idx);
    if (byName != null) return { url: registryUrl(byName), exact: true };
    const slug = matchSlug(title, idx);
    if (slug) return { url: `${REGISTRY_HOME}releases/${slug}`, exact: true };
    const bySeries = matchSeries(title, idx);
    if (bySeries != null) return { url: registryUrl(bySeries), exact: true };
  }
  return { url: registrySearchUrl(title), exact: false };
}

/** How long an alert may wait for the first registry load. The product link is
 *  what matters at a drop; the registry link is a bonus. */
const ALERT_WAIT_MS = 2_000;

/** The registry link for an alert's product: null when it isn't a Reveries
 *  bottle. Never throws, never waits longer than ALERT_WAIT_MS. */
export async function registryRefForAlert(
  product: { title: string; vendor?: string | null },
  fetchImpl: typeof fetch = fetch,
  waitMs: number = ALERT_WAIT_MS,
): Promise<{ url: string; exact: boolean } | null> {
  if (!/reveries/i.test(`${product.title} ${product.vendor ?? ""}`)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  const idx = await Promise.race([loadRegistry(fetchImpl), timeout]).catch(() => null);
  clearTimeout(timer);
  return registryRef(product.title, idx);
}
