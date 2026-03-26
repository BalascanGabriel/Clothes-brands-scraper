import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";
import {
  collectAttributeValues,
  decodeHtmlEntities,
  extractProductAttributes,
  pickAttributeValue,
} from "../utils/product-details";

interface FarfetchScrapeOptions {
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

function firstString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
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
        const obj = node as Record<string, unknown>;
        if (obj["@type"] === "Product") return obj;
      }
    } catch {
      // ignore invalid
    }
  }
  return null;
}

function parseProduct(html: string, productUrl: string): ScrapedProduct | null {
  if (/access denied|attention required|cloudflare/i.test(html)) return null;

  const product = parseLdProduct(html);
  const extractedAttributes = extractProductAttributes(html);
  const offersRaw = product?.offers;
  const offer = (Array.isArray(offersRaw) ? offersRaw[0] : offersRaw) as Record<string, unknown> | undefined;
  const brandRaw = product?.brand;
  let brand: string | null = null;
  if (brandRaw && typeof brandRaw === "object") {
    brand = firstString((brandRaw as Record<string, unknown>).name);
  } else {
    brand = firstString(brandRaw);
  }

  const imageRaw = product?.image;
  const imageUrl = Array.isArray(imageRaw)
    ? firstString(imageRaw[0])
    : firstString(imageRaw)
      ?? html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1]
      ?? null;

  const category = /\/women\//i.test(productUrl)
    ? "WOMEN"
    : /\/men\//i.test(productUrl)
      ? "MEN"
      : "SHOES";

  const candidate: ScrapedProduct = {
    source: "farfetch",
    name: decodeHtmlEntities(
      (firstString(product?.name)
      ?? html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]
      ?? html.match(/<title>([^<]+)<\/title>/i)?.[1]
      ?? "")
        .replace(/\s*\|\s*FARFETCH.*$/i, "")
        .trim(),
    ),
    brand: brand ?? "Farfetch",
    priceCurrent: parseMoney(
      firstString(offer?.price)
      ?? html.match(/"price"\s*:\s*"?([0-9\.,]+)"?/i)?.[1]
      ?? null,
    ),
    priceOriginal: null,
    currency: firstString(offer?.priceCurrency)
      ?? html.match(/"priceCurrency"\s*:\s*"([A-Z]{3})"/i)?.[1]
      ?? "RON",
    imageUrl: imageUrl ? decodeHtmlEntities(imageUrl) : null,
    productUrl,
    description: decodeHtmlEntities(
      firstString(product?.description)
      ?? html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i)?.[1]
      ?? "",
    ) || null,
    articleNumber: firstString(product?.sku)
      ?? pickAttributeValue(extractedAttributes, ["style id", "product id", "sku", "cod articol"])
      ?? html.match(/"sku"\s*:\s*"([^"]+)"/i)?.[1]
      ?? null,
    color: firstString(product?.color)
      ?? pickAttributeValue(extractedAttributes, ["color", "colour", "culoare"]),
    material: (() => {
      const parts = collectAttributeValues(extractedAttributes, ["material", "composition", "compozitie", "fabric", "lining", "sole"]);
      return parts.length > 0 ? parts.join(" | ") : null;
    })(),
    fit: pickAttributeValue(extractedAttributes, ["fit", "sizing", "croiala"]),
    style: "SHOES",
    category,
    attributes: {
      enrichmentStatus: "full",
      ...extractedAttributes,
    },
    scrapedAt: new Date().toISOString(),
  };

  const parsed = ScrapedProductSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function matchesStartUrlCategory(productUrl: string, startUrl: string): boolean {
  const startPath = decodeURIComponent(new URL(startUrl).pathname.toLowerCase());
  if (/shoe|sneaker|incalt|minte|pantofi/.test(startPath)) {
    return /shoe|sneaker|trainers|boots|sandals|shopping\/women\/|shopping\/men\//i.test(productUrl);
  }
  return true;
}

export async function scrapeFarfetch(options: FarfetchScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  let pagesVisited = 0;

  let sitemapCandidates: string[] = [];
  try {
    const robots = await fetchText("https://www.farfetch.com/robots.txt");
    pagesVisited += 1;
    sitemapCandidates = Array.from(robots.matchAll(/Sitemap:\s*(https?:\/\/[^\s]+)/gi)).map((m) => m[1]);
  } catch (error) {
    errors.push({
      page: 1,
      url: "https://www.farfetch.com/robots.txt",
      message: error instanceof Error ? error.message : "Failed to read Farfetch robots",
    });
  }

  if (sitemapCandidates.length === 0) {
    sitemapCandidates = ["https://www.farfetch.com/sitemap_products.xml"];
  }

  const productUrls = new Set<string>();

  for (const sitemapUrl of sitemapCandidates.slice(0, Math.max(1, options.maxPages))) {
    if (Date.now() >= deadlineMs) break;
    try {
      const xml = await fetchText(sitemapUrl);
      pagesVisited += 1;
      const locs = parseXmlLocs(xml);
      const nestedSitemaps = locs.filter((u) => /product|shopping|sitemap.*\.xml/i.test(u));

      if (nestedSitemaps.length > 0) {
        for (const nestedUrl of nestedSitemaps.slice(0, options.maxPages)) {
          const nestedXml = await fetchText(nestedUrl);
          pagesVisited += 1;
          for (const loc of parseXmlLocs(nestedXml)) {
            const normalized = normalizeUrl(loc);
            if (/\/shopping\//i.test(normalized) && matchesStartUrlCategory(normalized, options.startUrl)) {
              productUrls.add(normalized);
            }
          }
        }
      } else {
        for (const loc of locs) {
          const normalized = normalizeUrl(loc);
          if (/\/shopping\//i.test(normalized) && matchesStartUrlCategory(normalized, options.startUrl)) {
            productUrls.add(normalized);
          }
        }
      }
    } catch (error) {
      errors.push({
        page: 1,
        url: sitemapUrl,
        message: error instanceof Error ? error.message : "Failed to read Farfetch sitemap",
      });
    }
  }

  const queue = Array.from(productUrls).slice(0, Math.min(productUrls.size, options.maxItems * Math.max(2, options.maxPages)));
  let cursor = 0;
  const concurrency = 4;

  const worker = async () => {
    while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
      const idx = cursor;
      cursor += 1;
      const productUrl = queue[idx];

      try {
        const html = await fetchText(productUrl);
        const parsed = parseProduct(html, productUrl);
        if (parsed && !deduped.has(parsed.productUrl)) {
          deduped.set(parsed.productUrl, parsed);
        } else if (!parsed && errors.length < 120) {
          errors.push({
            page: 0,
            url: productUrl,
            message: "Farfetch page blocked or missing required fields",
          });
        }
      } catch (error) {
        if (errors.length < 120) {
          errors.push({
            page: 0,
            url: productUrl,
            message: error instanceof Error ? error.message : "Failed to parse Farfetch product",
          });
        }
      }

      await sleep(120);
    }
  };

  await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));

  if (Date.now() >= deadlineMs) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
    });
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "farfetch",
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
