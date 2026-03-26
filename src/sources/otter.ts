import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";
import {
  collectAttributeValues,
  decodeHtmlEntities,
  extractProductAttributes,
  pickAttributeValue,
} from "../utils/product-details";

interface OtterScrapeOptions {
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

function parseXmlLocs(xml: string): string[] {
  return Array.from(xml.matchAll(/<loc>([^<]+)<\/loc>/gi)).map((m) => m[1].trim());
}

interface OtterDetails {
  name: string | null;
  brand: string | null;
  priceCurrent: number | null;
  currency: string | null;
  imageUrl: string | null;
  description: string | null;
  articleNumber: string | null;
  color: string | null;
  material: string | null;
  fit: string | null;
  style: string | null;
  category: string | null;
  attributes: Record<string, string>;
}

function parseLdJsonBlocks(html: string): unknown[] {
  const blocks = Array.from(html.matchAll(/<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi));
  const out: unknown[] = [];
  for (const m of blocks) {
    const raw = m[1]?.trim();
    if (!raw) continue;
    try {
      out.push(JSON.parse(raw));
    } catch {
      // ignore invalid json
    }
  }
  return out;
}

function firstString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseDetails(html: string): OtterDetails {
  const attributes = extractProductAttributes(html);
  const titleRaw = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1] ?? null;
  const imageRaw = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1] ?? null;

  const ld = parseLdJsonBlocks(html);
  const productLd = ld.find((node) => {
    if (!node || typeof node !== "object") return false;
    const type = (node as { "@type"?: unknown })["@type"];
    return type === "Product" || type === "ProductGroup";
  }) as Record<string, unknown> | undefined;

  const offers = (productLd?.offers ?? null) as unknown;
  let priceCurrent: number | null = null;
  let currency: string | null = null;

  if (offers && typeof offers === "object") {
    const offerObj = offers as Record<string, unknown>;
    priceCurrent = parseMoney(firstString(offerObj.lowPrice) ?? firstString(offerObj.price));
    currency = firstString(offerObj.priceCurrency);
  }

  if (priceCurrent == null) {
    priceCurrent = parseMoney(html.match(/"final_price"\s*:\s*(\d+(?:\.\d+)?)/i)?.[1] ?? null);
  }
  if (!currency) {
    currency = firstString(html.match(/"currency"\s*:\s*"([A-Z]{3})"/i)?.[1]) ?? "RON";
  }

  const breadcrumb = ld.find((node) => {
    if (!node || typeof node !== "object") return false;
    return (node as { "@type"?: unknown })["@type"] === "BreadcrumbList";
  }) as Record<string, unknown> | undefined;

  let category: string | null = null;
  const breadcrumbItems = Array.isArray(breadcrumb?.itemListElement)
    ? breadcrumb?.itemListElement as Array<Record<string, unknown>>
    : [];
  if (breadcrumbItems.length > 1) {
    const names = breadcrumbItems
      .map((x) => {
        const item = x.item as Record<string, unknown> | undefined;
        return firstString(x.name) ?? firstString(item?.name);
      })
      .filter((x): x is string => !!x);
    if (names.length > 1) {
      category = names[names.length - 2] ?? null;
    }
  }

  const name = decodeHtmlEntities((titleRaw ?? firstString(productLd?.name) ?? "").replace(/\s*\|\s*Otter Romania\s*$/i, "").trim()) || null;
  const description = decodeHtmlEntities(firstString(productLd?.description) ?? "") || null;
  const articleNumber = firstString(productLd?.sku)
    ?? pickAttributeValue(attributes, ["cod articol", "cod produs", "sku", "article code"])
    ?? firstString(html.match(/"sku"\s*:\s*"([^"]+)"/i)?.[1])
    ?? null;
  const color = decodeHtmlEntities(firstString(productLd?.color) ?? pickAttributeValue(attributes, ["culoare", "color"]) ?? "") || null;
  const materialParts = collectAttributeValues(attributes, ["material", "compozitie", "compoziție", "material exterior", "material interior"]);
  const material = materialParts.length > 0 ? materialParts.join(" | ") : null;
  const fit = pickAttributeValue(attributes, ["fit", "croiala", "corp", "tip calapod"]);
  const style = pickAttributeValue(attributes, ["stil", "style", "tip produs", "nume produs"]);

  let brand: string | null = null;
  const brandValue = productLd?.brand;
  if (brandValue && typeof brandValue === "object") {
    brand = firstString((brandValue as Record<string, unknown>).name);
  } else {
    brand = firstString(brandValue);
  }

  return {
    name,
    brand,
    priceCurrent,
    currency,
    imageUrl: imageRaw ? decodeHtmlEntities(imageRaw) : null,
    description,
    articleNumber,
    color,
    material,
    fit,
    style,
    category,
    attributes,
  };
}

async function resolveProductSitemap(startUrl: string): Promise<string> {
  const host = new URL(startUrl).origin;
  const robotsUrl = `${host}/robots.txt`;
  const robots = await fetchText(robotsUrl);
  const fromRobots = robots.match(/Sitemap:\s*(https?:\/\/[^\s]+)/i)?.[1] ?? null;
  if (!fromRobots) {
    throw new Error("Could not find sitemap URL in robots.txt for Otter");
  }

  const indexXml = await fetchText(fromRobots);
  const locs = parseXmlLocs(indexXml);
  const productSitemap = locs.find((u) => /produse\.xml$/i.test(u));
  if (!productSitemap) {
    throw new Error("Could not find product sitemap in Otter sitemap index");
  }
  return productSitemap;
}

export async function scrapeOtter(options: OtterScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  let pagesVisited = 0;

  let productUrls: string[] = [];
  try {
    const productSitemapUrl = await resolveProductSitemap(options.startUrl);
    const xml = await fetchText(productSitemapUrl);
    pagesVisited += 1;
    productUrls = parseXmlLocs(xml).map(normalizeUrl);
  } catch (error) {
    errors.push({
      page: 1,
      url: options.startUrl,
      message: error instanceof Error ? error.message : "Failed to resolve Otter product sitemap",
    });
  }

  const selected = productUrls.slice(0, Math.min(productUrls.length, options.maxItems * Math.max(1, options.maxPages)));
  const queue = selected;
  const concurrency = 6;
  let cursor = 0;

  const worker = async () => {
    while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
      const index = cursor;
      cursor += 1;
      const productUrl = queue[index];

      try {
        const html = await fetchText(productUrl);
        const details = parseDetails(html);

        const candidate: ScrapedProduct = {
          source: "otter",
          name: details.name ?? "",
          brand: details.brand ?? "Otter",
          priceCurrent: details.priceCurrent,
          priceOriginal: null,
          currency: details.currency ?? "RON",
          imageUrl: details.imageUrl,
          productUrl,
          description: details.description,
          articleNumber: details.articleNumber,
          color: details.color,
          material: details.material,
          fit: details.fit,
          style: details.style,
          category: details.category,
          attributes: {
            enrichmentStatus: details.description || details.articleNumber || details.color ? "full" : "partial",
            ...details.attributes,
          },
          scrapedAt: new Date().toISOString(),
        };

        const parsed = ScrapedProductSchema.safeParse(candidate);
        if (parsed.success && !deduped.has(parsed.data.productUrl)) {
          deduped.set(parsed.data.productUrl, parsed.data);
        } else if (!parsed.success && errors.length < 150) {
          errors.push({
            page: 0,
            url: productUrl,
            message: "Otter product page parsed but missing required fields (name/image/price)",
          });
        }
      } catch (error) {
        if (errors.length < 150) {
          errors.push({
            page: 0,
            url: productUrl,
            message: error instanceof Error ? error.message : "Failed to parse Otter product",
          });
        }
      }

      await sleep(90);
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
    source: "otter",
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
