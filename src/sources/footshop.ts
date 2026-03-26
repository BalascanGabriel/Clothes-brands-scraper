import puppeteer, { Browser, Page } from "puppeteer";
import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";
import {
  collectAttributeValues,
  decodeHtmlEntities,
  extractProductAttributes,
  pickAttributeValue,
} from "../utils/product-details";

interface FootshopScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

const REQUEST_TIMEOUT_MS = 12000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUrl(url: string): string {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function parseMoney(raw: string | null): number | null {
  if (!raw) return null;
  const token = raw.replace(/\s+/g, " ").trim().match(/(\d+[\d\.,]*)/)?.[1] ?? "";
  if (!token) return null;
  const normalized = token.includes(",") && token.includes(".")
    ? (token.lastIndexOf(",") > token.lastIndexOf(".")
        ? token.replace(/\./g, "").replace(",", ".")
        : token.replace(/,/g, ""))
    : token.includes(",")
      ? token.replace(",", ".")
      : token;
  const value = Number.parseFloat(normalized);
  return Number.isFinite(value) ? value : null;
}

function firstString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseXmlLocs(xml: string): string[] {
  return Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/gi)).map((m) => m[1].trim());
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
      },
    });
    if (!res.ok) throw new Error(`Request failed (${res.status}) for ${url}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

async function setupPage(page: Page): Promise<void> {
  await page.setViewport({ width: 1400, height: 900 });
  await page.setUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  );
  await page.setExtraHTTPHeaders({
    "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
  });
}

async function fetchTextBrowser(page: Page, url: string): Promise<string> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 35000 });
  await sleep(800);
  return page.content();
}

function parseLdProduct(html: string): Record<string, unknown> | null {
  const blocks = Array.from(html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi));
  for (const b of blocks) {
    const raw = b[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of arr) {
        if (!node || typeof node !== "object") continue;
        const obj = node as Record<string, unknown>;
        const type = obj["@type"];
        if (type === "Product") return obj;
      }
    } catch {
      // ignore invalid
    }
  }
  return null;
}

function pickUrlsForCategory(urls: string[], startUrl: string): string[] {
  const start = new URL(startUrl);
  const hints = start.pathname
    .toLowerCase()
    .split("/")
    .filter((x) => x.length > 2 && !["ro", "ro_ro"].includes(x));

  const normalized = urls.map(normalizeUrl);
  if (hints.length === 0) return normalized;

  const filtered = normalized.filter((u) => {
    const path = new URL(u).pathname.toLowerCase();
    return hints.some((h) => path.includes(h));
  });

  return filtered.length > 0 ? filtered : normalized;
}

export async function scrapeFootshop(options: FootshopScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  let pagesVisited = 0;
  let browser: Browser | null = null;

  let urls: string[] = [];
  try {
    const indexXml = await fetchText("https://sitemaps.footshop.ro/sitemaps/sitemap_13_index.xml");
    const sitemapUrl = parseXmlLocs(indexXml).find((u) => /sitemap_products_/i.test(u));
    if (!sitemapUrl) throw new Error("Footshop products sitemap not found");
    const productsXml = await fetchText(sitemapUrl);
    pagesVisited += 1;
    urls = pickUrlsForCategory(parseXmlLocs(productsXml), options.startUrl);
  } catch (error) {
    errors.push({
      page: 1,
      url: options.startUrl,
      message: error instanceof Error ? error.message : "Failed to resolve Footshop sitemap",
    });
  }

  const queue = urls.slice(0, Math.min(urls.length, options.maxItems * Math.max(2, options.maxPages)));
  const concurrency = 8;
  let cursor = 0;

  const worker = async () => {
    if (!browser) return;
    const page = await browser.newPage();
    await setupPage(page);
    while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
      const idx = cursor;
      cursor += 1;
      const productUrl = queue[idx];

      try {
        let html: string;
        try {
          html = await fetchText(productUrl);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (!/(400|403)/.test(message)) throw error;
          html = await fetchTextBrowser(page, productUrl);
        }
        const product = parseLdProduct(html);
        const extractedAttributes = extractProductAttributes(html);

        let brand: string | null = null;
        const brandValue = product?.brand;
        if (brandValue && typeof brandValue === "object") {
          brand = firstString((brandValue as Record<string, unknown>).name);
        } else {
          brand = firstString(brandValue);
        }

        const offers = (product?.offers ?? null) as Record<string, unknown> | null;
        const imageRaw = firstString(product?.image)
          ?? html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1]
          ?? null;

        const candidate: ScrapedProduct = {
          source: "footshop",
          name: decodeHtmlEntities(firstString(product?.name)
            ?? html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]
            ?? "").replace(/\s*\|\s*Footshop.*$/i, "").trim(),
          brand,
          priceCurrent: parseMoney(firstString(offers?.price)
            ?? html.match(/"price"\s*:\s*"([0-9\.,]+)"/i)?.[1]
            ?? null),
          priceOriginal: null,
          currency: firstString(offers?.priceCurrency)
            ?? html.match(/"priceCurrency"\s*:\s*"([A-Z]{3})"/i)?.[1]
            ?? "RON",
          imageUrl: imageRaw ? decodeHtmlEntities(imageRaw) : null,
          productUrl,
          description: decodeHtmlEntities(firstString(product?.description)
            ?? html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i)?.[1]
            ?? "") || null,
          articleNumber: firstString(product?.sku)
            ?? pickAttributeValue(extractedAttributes, ["sku", "cod articol", "cod produs", "article code"])
            ?? html.match(/<span>:\s*<\/span><span>([^<]+)<\/span>/i)?.[1]
            ?? null,
          color: firstString(product?.color)
            ?? pickAttributeValue(extractedAttributes, ["culoare", "color", "colour"]),
          material: (() => {
            const parts = collectAttributeValues(extractedAttributes, ["material", "compozitie", "compoziție", "upper", "lining", "sole"]);
            return parts.length > 0 ? parts.join(" | ") : null;
          })(),
          fit: pickAttributeValue(extractedAttributes, ["fit", "croiala", "last"]),
          style: pickAttributeValue(extractedAttributes, ["style", "stil", "tip produs", "model"]),
          category: null,
          attributes: {
            enrichmentStatus: "full",
            ...extractedAttributes,
          },
          scrapedAt: new Date().toISOString(),
        };

        const parsed = ScrapedProductSchema.safeParse(candidate);
        if (parsed.success && !deduped.has(parsed.data.productUrl)) {
          deduped.set(parsed.data.productUrl, parsed.data);
        }
      } catch (error) {
        if (errors.length < 120) {
          errors.push({
            page: 0,
            url: productUrl,
            message: error instanceof Error ? error.message : "Failed to parse Footshop product",
          });
        }
      }

      await sleep(50);
    }
    await page.close();
  };

  try {
    browser = await puppeteer.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  } catch (error) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Footshop browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));

  if (browser) {
    try {
      await browser.close();
    } catch {
      // ignore
    }
  }

  if (Date.now() >= deadlineMs) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
    });
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "footshop",
    startedAt,
    finishedAt,
    durationMs: new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
    pagesVisited,
    itemsFound: deduped.size,
    itemsReturned: deduped.size,
  };

  return {
    items: Array.from(deduped.values()),
    stats,
    errors,
  };
}
