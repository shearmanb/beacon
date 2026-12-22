import { beforeEach, describe, expect, it } from "vitest";
import {
  REGISTRY_HOME,
  _resetRegistryCache,
  buildIndex,
  loadRegistry,
  matchName,
  matchSeries,
  parseRegistry,
  parseSitemap,
  registryRef,
  registryRefForAlert,
  registryStatus,
  registryUrl,
} from "./registry.js";

// Lines in the registry's own data.js shape (trimmed fields).
const DATA = `const BARRELS = [
  {id: 1, name: "Sea of Kings", dateDisplay: "February 2025", series: "2415", group: "", nose: "Honey, \\"vanilla\\" cream"},
  {id: 123, name: "EndAlz", series: "N/A", group: "Bourbon BarrALZ / EndAlz", distiller: "MGP"},
  {id: 124, name: "Glaze", series: "N/A", group: "Bourbon BarrALZ / EndAlz"},
  {id: 158, name: "Island in the Sun", series: "27706", group: "Stuff and Whiskey"},
  {id: 163, name: "Cask in Point", series: "", group: "Cask in Point"},
  {id: 172, name: "Wanton Weasel", series: "", group: ""},
  {id: 66, name: "A Show of Hands", series: "", group: ""},
  {id: 67, name: "A Show of Hands", series: "", group: ""},
  {id: 21, name: "Raven III", series: "", group: ""},
];
if (typeof window !== 'undefined') window.BARRELS = BARRELS;
`;

const idx = buildIndex(parseRegistry(DATA));

describe("parseRegistry", () => {
  it("reads id / name / series / group per record line without evaluating the file", () => {
    const e = parseRegistry(DATA);
    expect(e).toHaveLength(9);
    expect(e[0]).toEqual({ id: 1, name: "Sea of Kings", series: "2415", group: "" });
    expect(e[1]!.group).toBe("Bourbon BarrALZ / EndAlz");
  });
});

describe("matchName / matchSeries", () => {
  it("a barrel number equal to one record's series matches", () => {
    expect(matchSeries('THE REVERIES: 8 Year Single Barrel #27706 Selection', idx)).toBe(158);
  });

  it("an exact quoted name matches, straight or curly quotes, any case", () => {
    expect(matchName('THE REVERIES "Wanton Weasel" 10 Year Single Barrel Rye', idx)).toBe(172);
    expect(matchName("THE REVERIES 10 Year “GLAZE” ENDALZ Single Barrel", idx)).toBe(124);
  });

  it("never links a GROUP name — it spans several barrels", () => {
    expect(matchName('THE REVERIES 8 Year "Cask In Point: Evi-dense"', idx)).toBeNull();
    expect(matchName('THE REVERIES 8 Year "Cask in Point"', idx)).toBeNull();
    // "EndAlz" is both a release and a group name: still refused (the title
    // "Glaze" ENDALZ above resolves through its own quoted name instead).
    expect(matchName('THE REVERIES 8 Year "EndAlz" Selection', idx)).toBeNull();
  });

  it("refuses a name two releases share, a partial name, and an unquoted mention", () => {
    expect(matchName('THE REVERIES "A Show of Hands"', idx)).toBeNull();
    expect(matchName('THE REVERIES "RAVEN" Batch III', idx)).toBeNull();
    expect(matchName("THE REVERIES Wanton Weasel 10 Year", idx)).toBeNull();
  });

  it("a bottle the registry doesn't have yet is null (links to the homepage)", () => {
    expect(matchName('The Reveries: 8 Year "Wake of the Ship" #27440', idx)).toBeNull();
    expect(registryUrl(null)).toBe(REGISTRY_HOME);
    expect(registryUrl(172)).toBe("https://reveriesregistry.com/bottle.html?id=172");
  });
});

describe("loadRegistry (cache + self-healing)", () => {
  beforeEach(() => _resetRegistryCache());
  const ok = (body: string) => (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;

  it("loads once and serves the index", async () => {
    const got = await loadRegistry(ok(DATA));
    expect(got?.count).toBe(9);
    expect(registryStatus()).toMatchObject({ releases: 9, lastError: null });
  });

  it("a failed first fetch yields null (homepage links) and says why", async () => {
    const fail = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    expect(await loadRegistry(fail)).toBeNull();
    expect(registryStatus().lastError).toBe("HTTP 503");
  });
});

describe("registry links on alerts", () => {
  beforeEach(() => _resetRegistryCache());
  const ok = (async () => new Response(DATA, { status: 200 })) as unknown as typeof fetch;

  it("an unmatched bottle links to a search for its quoted name, else the homepage", () => {
    expect(registryRef('THE REVERIES 8 Year "Wake & Ship"', idx)).toEqual({
      url: "https://reveriesregistry.com/releases?q=Wake%20%26%20Ship",
      exact: false,
    });
    expect(registryRef("THE REVERIES 9 Year Single Barrel", idx)).toEqual({ url: REGISTRY_HOME, exact: false });
  });

  it("a newer release that is only in the sitemap links to its release page", () => {
    const loc = (s: string) => `<url><loc>https://reveriesregistry.com/releases/${s}</loc></url>`;
    const xml = ["fadens-finest", "behemoth", "behemoth-801", "cask-in-point"].map(loc).join("") + "<loc>https://reveriesregistry.com/releases</loc>";
    const withSlugs = buildIndex(parseRegistry(DATA), parseSitemap(xml));
    expect(withSlugs.slugs.size).toBe(4);
    expect(registryRef('THE REVERIES 17 Year "Faden\'s Finest" Exclusive', withSlugs)).toEqual({
      url: "https://reveriesregistry.com/releases/fadens-finest",
      exact: true,
    });
    // The name outranks a barrel number the registry files under another bottle.
    expect(registryRef('THE REVERIES #27706 "Faden\'s Finest"', withSlugs).url).toContain("/releases/fadens-finest");
    // The auction house quotes names with single quotes.
    expect(registryRef("The Reveries 17 Year Bourbon 'Faden's Finest' Private Selection", withSlugs).url).toContain("/releases/fadens-finest");
    // Several numbered barrels share the name, or it is a group: refuse.
    expect(registryRef('THE REVERIES "Behemoth"', withSlugs).exact).toBe(false);
    expect(registryRef('THE REVERIES "Cask in Point"', withSlugs).exact).toBe(false);
  });

  it("resolves Reveries bottles by title or vendor, and ignores everything else", async () => {
    expect(await registryRefForAlert({ title: 'THE REVERIES "Wanton Weasel"' }, ok)).toMatchObject({ exact: true });
    expect(await registryRefForAlert({ title: '"Wanton Weasel"', vendor: "The Reveries" }, ok)).toMatchObject({ exact: true });
    expect(await registryRefForAlert({ title: "Eagle Rare 10", vendor: "Buffalo Trace" }, ok)).toBeNull();
  });

  it("a hung registry never holds an alert — it falls back to the search link", async () => {
    const hung = (() => new Promise(() => {})) as unknown as typeof fetch;
    expect(await registryRefForAlert({ title: 'THE REVERIES "Glaze"' }, hung, 20)).toMatchObject({ exact: false });
  });
});
