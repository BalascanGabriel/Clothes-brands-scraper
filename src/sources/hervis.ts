import puppeteer, { Browser, Page } from "puppeteer";
import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";
import {
  collectAttributeValues,
  decodeHtmlEntities,
  extractProductAttributes,
  pickAttributeValue,
} from "../utils/product-details";

interface HervisScrapeOptions {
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

function parseLdProduct(html: string): Record<string, unknown> | null {
  const blocks = Array.from(html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi));
  for (const block of blocks) {
    const raw = block[1]?.trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const nodes = Array.isArray(parsed) ? parsed : [parsed];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const record = node as Record<string, unknown>;
        const type = record["@type"];
        if (type === "Product") return record;
      }
    } catch {
      // ignore invalid JSON-LD blocks
    }
  }
  return null;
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
  await sleep(900);
  return page.content();
}

function pickUrlsForCategory(urls: string[], startUrl: string): string[] {
  const start = new URL(startUrl);
  const hints = start.pathname
    .toLowerCase()
    .split("/")
    .filter((x) => x.length > 2 && !["ro", "store", "shop"].includes(x));

  const normalized = urls.map(normalizeUrl);
  if (hints.length === 0) return normalized;

  const filtered = normalized.filter((u) => {
    const path = decodeURIComponent(new URL(u).pathname.toLowerCase());
    return hints.some((h) => path.includes(h));
  });

  return filtered.length > 0 ? filtered : normalized;
}

export async function scrapeHervis(options: HervisScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  let pagesVisited = 0;
  let browser: Browser | null = null;

  let urls: string[] = [];
  try {
    const sitemapXml = await fetchText("https://www.hervis.ro/store/sitemap/Product.xml");
    pagesVisited += 1;
    urls = pickUrlsForCategory(parseXmlLocs(sitemapXml), options.startUrl);
  } catch (error) {
    errors.push({
      page: 1,
      url: options.startUrl,
      message: error instanceof Error ? error.message : "Failed to resolve Hervis sitemap",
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
        const productLd = parseLdProduct(html);
        const extractedAttributes = extractProductAttributes(html);
        const offersRaw = productLd?.offers;
        const offer = (Array.isArray(offersRaw) ? offersRaw[0] : offersRaw) as Record<string, unknown> | undefined;

        const imageValue = productLd?.image;
        const imageUrl = Array.isArray(imageValue)
          ? firstString(imageValue[0])
          : firstString(imageValue)
            ?? html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1]
            ?? null;

        const name = decodeHtmlEntities(
          (firstString(productLd?.name)
          ?? html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]
          ?? html.match(/<title>([^<]+)<\/title>/i)?.[1]
          ?? "")
            .replace(/\s*\|\s*Hervis.*$/i, "")
            .trim(),
        );

        const description = decodeHtmlEntities(
          firstString(productLd?.description)
          ?? html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i)?.[1]
          ?? "",
        ) || null;

        const currency = firstString(offer?.priceCurrency)
          ?? html.match(/"currencyIso"\s*:\s*"([A-Z]{3})"/i)?.[1]
          ?? html.match(/"currency"\s*:\s*"([A-Z]{3})"/i)?.[1]
          ?? "RON";

        const priceSpecification = (offer?.priceSpecification ?? null) as Record<string, unknown> | null;
        const priceCurrent = parseMoney(
          firstString(offer?.price)
          ?? firstString((offer as Record<string, unknown> | undefined)?.lowPrice)
          ?? firstString((offer as Record<string, unknown> | undefined)?.highPrice)
          ?? firstString(priceSpecification?.price)
          ??
          html.match(/"priceValue"\s*:\s*"?([0-9\.,]+)"?/i)?.[1]
          ?? html.match(/"salesPrice"\s*:\s*"?([0-9\.,]+)"?/i)?.[1]
          ?? html.match(/(\d+[\.,]\d{2})\s*(RON|Lei|lei)/i)?.[1]
          ?? null,
        );

        const brandValue = productLd?.brand;
        let brand = "Hervis";
        if (brandValue && typeof brandValue === "object") {
          brand = firstString((brandValue as Record<string, unknown>).name) ?? "Hervis";
        } else {
          brand = firstString(brandValue) ?? "Hervis";
        }
        brand = html.match(/"brand"\s*:\s*"([^"]+)"/i)?.[1]
          ?? html.match(/"manufacturer"\s*:\s*"([^"]+)"/i)?.[1]
          ?? brand;

        const articleNumber = firstString(productLd?.sku)
          ?? pickAttributeValue(extractedAttributes, ["cod articol", "cod produs", "sku", "article code"])
          ?? (html.match(/COLOR-([0-9]+)/i)?.[1]
          ? `COLOR-${html.match(/COLOR-([0-9]+)/i)?.[1]}`
          : null);

        const color = firstString(productLd?.color)
          ?? pickAttributeValue(extractedAttributes, ["culoare", "color", "colour"]);
        const materialParts = collectAttributeValues(extractedAttributes, [
          "material exterior",
          "material interior",
          "material",
          "compozitie",
          "compoziție",
          "talpa",
        ]);
        const material = materialParts.length > 0 ? materialParts.join(" | ") : null;
        const fit = pickAttributeValue(extractedAttributes, ["corp", "fit", "croiala", "croiala"]);
        const style = pickAttributeValue(extractedAttributes, ["stil", "tip produs", "denumire produs", "nume produs"]);

        const candidate: ScrapedProduct = {
          source: "hervis",
          name,
          brand: decodeHtmlEntities(brand),
          priceCurrent,
          priceOriginal: null,
          currency,
          imageUrl,
          productUrl,
          description,
          articleNumber,
          color: color ?? null,
          material,
          fit,
          style,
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
            message: error instanceof Error ? error.message : "Failed to parse Hervis product",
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
      message: `Hervis browser launch failed: ${error instanceof Error ? error.message : String(error)}`,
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
    source: "hervis",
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
