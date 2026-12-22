import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AddressInfo } from "node:net";
import { buildDiscordPayload, DiscordChannel } from "./discord.js";
import type { Alert } from "@beacon/shared";

describe("buildDiscordPayload", () => {
  it("formats a product alert with price/status/vendor and a button", () => {
    const alert: Alert = {
      type: "restock",
      product: { handle: "a", title: "Reveries B1", url: "https://x/a", minPrice: 129.99, available: true, vendor: "The Reveries", image: "https://img/a.jpg" },
    };
    const payload = JSON.parse(buildDiscordPayload("SharedPour", alert));
    const embed = payload.embeds[0];
    expect(embed.title).toBe("Back In Stock: Reveries B1");
    expect(embed.color).toBe(0x2ecc71);
    expect(embed.fields).toEqual(
      expect.arrayContaining([
        { name: "Price", value: "$129.99", inline: true },
        { name: "Status", value: "✅ Available", inline: true },
        { name: "Vendor", value: "The Reveries", inline: true },
      ]),
    );
    expect(embed.thumbnail.url).toBe("https://img/a.jpg");
    expect(payload.components[0].components[0].label).toBe("View Product");
  });

  it("adds an Add to Cart link button to every alert with a cart link, except a sell-out", () => {
    const product = { handle: "a", title: "A", url: "https://s.com/products/a", cartUrl: "https://s.com/cart/123:1" };
    const buttons = (available: boolean, type: Alert["type"] = "restock") =>
      JSON.parse(buildDiscordPayload("S", { type, product: { ...product, available } })).components[0].components;
    expect(buttons(true)).toEqual([
      { type: 2, style: 5, label: "View Product", url: "https://s.com/products/a" },
      { type: 2, style: 5, label: "🛒 Add to Cart", url: "https://s.com/cart/123:1" },
    ]);
    expect(buttons(false, "sold_out")).toHaveLength(1);
    // Listed but not buyable yet: a link that may not work beats no link.
    expect(buttons(false, "new_product")).toHaveLength(2);
  });

  it("puts the product, cart and registry links in the text, product first", () => {
    const product = { title: 'THE REVERIES "Glaze"', url: "https://s.com/products/g_(1)", cartUrl: "https://s.com/cart/1:1", available: true, details: "d".repeat(5000) };
    const payload = JSON.parse(
      buildDiscordPayload("S", { type: "new_product", product }, { url: "https://reveriesregistry.com/bottle.html?id=124", exact: true }),
    );
    expect(payload.embeds[0].description.split("\n")[1]).toBe(
      "[🔗 View Product](https://s.com/products/g_%281%29) · [🛒 Add to Cart](https://s.com/cart/1:1) · [📖 Registry](https://reveriesregistry.com/bottle.html?id=124)",
    );
    expect(payload.embeds[0].description.length).toBe(4096);
    expect(payload.components[0].components.map((c: { label: string }) => c.label)).toEqual(["View Product", "🛒 Add to Cart", "📖 Registry"]);
  });

  it("makes the preferred shop page the main link and keeps the store's own page beside it", () => {
    const t8ke = "https://t8ke.com/private-selections/purchase-t8ke-releases/";
    const own = "https://sharedpour.com/products/x";
    const labels = (product: { url: string; pageUrl?: string }) => {
      const p = JSON.parse(buildDiscordPayload("S", { type: "new_product", product: { title: "X", available: true, frontUrl: t8ke, ...product } }));
      expect(p.embeds[0].url).toBe(t8ke);
      expect(p.embeds[0].description).toContain(`[🔗 View on t8ke.com](${t8ke}) · [View on sharedpour.com](${own})`);
      return p.components[0].components.map((c: { label: string; url: string }) => [c.label, c.url]);
    };
    const want = [["View on t8ke.com", t8ke], ["View on sharedpour.com", own]];
    expect(labels({ url: own })).toEqual(want);
    expect(labels({ url: "https://sharedpour.com", pageUrl: own })).toEqual(want);
    expect(labels({ url: t8ke, pageUrl: own })).toEqual(want);
  });

  it("shows a digest's bottle list, with no made-up price or stock state", () => {
    const embed = JSON.parse(
      buildDiscordPayload("S", { type: "new_product", product: { title: "9 changes at S", url: "https://s.com", note: "• [NEW] [A](https://s.com/a)" } }),
    ).embeds[0];
    expect(embed.description).toContain("• [NEW] [A](https://s.com/a)");
    expect(embed.fields).toEqual([]);
  });

  it("formats a site-level alert (site_reset) with the wave-reset label", () => {
    const alert: Alert = { type: "site_reset", product: { title: "Reveries", url: "https://x", note: "password wall" } };
    const embed = JSON.parse(buildDiscordPayload("Reveries", alert)).embeds[0];
    expect(embed.title).toBe("🌊 Wave Reset — Reveries");
    expect(embed.description).toBe("password wall");
    expect(embed.color).toBe(0xf39c12);
  });

  it("puts product details under the site name and adds type/tags fields + a product-page button", () => {
    const payload = JSON.parse(
      buildDiscordPayload("Reveries", {
        type: "new_product",
        product: {
          title: "THE REVERIES 10YR #5160",
          url: "https://x",
          available: false,
          productType: "Whiskey",
          tags: ["Bourbon", "Single Barrel"],
          details: "Nose: caramel\nPalate: oak",
          pageUrl: "https://sharedpour.com/products/x",
        },
      }),
    );
    const embed = payload.embeds[0];
    // The title and main button go straight to the bottle's page; the shop page is secondary.
    expect(embed.url).toBe("https://sharedpour.com/products/x");
    expect(payload.components[0].components[0]).toMatchObject({ label: "View Product", url: "https://sharedpour.com/products/x" });
    expect(payload.components[0].components[1].label).toBe("View Shop");
    expect(embed.description).toBe("**Reveries**\n[🔗 View Product](https://sharedpour.com/products/x)\n\nNose: caramel\nPalate: oak");
    expect(embed.fields).toContainEqual({ name: "Type", value: "Whiskey", inline: true });
    expect(embed.fields).toContainEqual({ name: "Tags", value: "Bourbon, Single Barrel", inline: false });
  });

  it("clips an over-long title and description to Discord's limits (a 400 would lose the alert)", () => {
    const product = JSON.parse(
      buildDiscordPayload("S", { type: "new_product", product: { title: "T".repeat(400), url: "https://x", available: true } }),
    ).embeds[0];
    expect(product.title.length).toBe(256);
    const site = JSON.parse(
      buildDiscordPayload("S", { type: "site_changed", product: { title: "S", url: "https://x", note: "n".repeat(6000) } }),
    ).embeds[0];
    expect(site.description.length).toBe(4096);
  });

  it("handles a missing price gracefully", () => {
    const embed = JSON.parse(
      buildDiscordPayload("S", { type: "new_product", product: { title: "X", url: "https://x", available: false } }),
    ).embeds[0];
    expect(embed.fields).toContainEqual({ name: "Price", value: "Price unknown", inline: true });
  });
});

describe("DiscordChannel.send", () => {
  let server: Server;
  let base: string;
  let handler: (req: IncomingMessage, res: ServerResponse, body: string) => void;

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => handler(req, res, Buffer.concat(chunks).toString("utf8")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const alert: Alert = { type: "new_product", product: { handle: "a", title: "A", url: "https://x/a", available: true } };

  it("posts the payload and resolves on 204", async () => {
    let received: unknown;
    handler = (_req, res, body) => {
      received = JSON.parse(body);
      res.writeHead(204);
      res.end();
    };
    await new DiscordChannel(`${base}/webhook`).send("Site", alert);
    expect((received as { username: string }).username).toBe("Beacon");
  });

  it("asks Discord to show the buttons, and resends without them if that is refused", async () => {
    const seen: { url: string; hasButtons: boolean }[] = [];
    handler = (req, res, body) => {
      const hasButtons = "components" in (JSON.parse(body) as object);
      seen.push({ url: req.url!, hasButtons });
      res.writeHead(hasButtons ? 400 : 204);
      res.end();
    };
    await new DiscordChannel(`${base}/webhook?thread_id=5`).send("Site", alert);
    expect(seen).toEqual([
      { url: "/webhook?thread_id=5&with_components=true", hasButtons: true },
      { url: "/webhook?thread_id=5", hasButtons: false },
    ]);
  });

  it("retries on 429 honoring retry_after, then succeeds", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ retry_after: 0 }));
      } else {
        res.writeHead(204);
        res.end();
      }
    };
    await new DiscordChannel(`${base}/webhook`).send("Site", alert);
    expect(calls).toBe(2);
  });

  it("retries a 5xx blip instead of losing the alert", async () => {
    let calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(calls < 3 ? 502 : 204);
      res.end();
    };
    await new DiscordChannel(`${base}/webhook`, 0).send("Site", alert);
    expect(calls).toBe(3);
  });

  it("retries a dropped connection, and gives up after the transient budget", async () => {
    let calls = 0;
    handler = (req, res) => {
      calls += 1;
      if (calls === 1) req.socket.destroy();
      else {
        res.writeHead(204);
        res.end();
      }
    };
    await new DiscordChannel(`${base}/webhook`, 0).send("Site", alert);
    expect(calls).toBe(2);

    calls = 0;
    handler = (_req, res) => {
      calls += 1;
      res.writeHead(503);
      res.end("down");
    };
    await expect(new DiscordChannel(`${base}/webhook`, 0).send("Site", alert)).rejects.toThrow(/returned 503/);
    expect(calls).toBe(3);
  });

  it("throws on a non-2xx, non-429 response", async () => {
    handler = (_req, res) => {
      res.writeHead(400);
      res.end("bad request");
    };
    await expect(new DiscordChannel(`${base}/webhook`).send("Site", alert)).rejects.toThrow(/returned 400/);
  });
});
