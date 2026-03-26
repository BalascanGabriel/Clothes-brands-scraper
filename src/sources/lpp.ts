import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";

interface LppScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

interface LppScrapeConfig {
  source: string;
  brand: string;
  host: string;
}

interface ListingItem {
  productUrl: string;
  name: string | null;
  imageUrl: string | null;
  articleNumber: string | null;
  priceCurrent: number | null;
  priceOriginal: number | null;
  currency: string | null;
}

const REQUEST_TIMEOUT_MS = 12000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function normalizeUrl(href: string, origin: string): string {
  const absolute = href.startsWith("http://") || href.startsWith("https://")
    ? href
    : href.startsWith("//")
      ? `https:${href}`
      : new URL(href, origin).toString();
  const parsed = new URL(absolute);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function withPageParam(url: string, page: number): string {
  if (page <= 1) return url;
  const parsed = new URL(url);
  parsed.searchParams.set("p", String(page));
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

function extractListingItems(html: string, origin: string, strictProductRegex: RegExp): ListingItem[] {
  const out: ListingItem[] = [];
  const seen = new Set<string>();

  const anchors = Array.from(html.matchAll(/<a[^>]+class="[^"]*product-photo[^"]*"[^>]*>/gi));
  for (const match of anchors) {
    const tag = match[0];
    const href = tag.match(/href="([^"]+)"/i)?.[1] ?? null;
    if (!href) continue;

    let productUrl: string;
    try {
      productUrl = normalizeUrl(decodeHtmlEntities(href), origin);
    } catch {
      continue;
    }
    if (seen.has(productUrl)) continue;
    seen.add(productUrl);

    const name = decodeHtmlEntities(tag.match(/data-name="([^"]+)"/i)?.[1] ?? "").trim() || null;
    const articleNumber = tag.match(/data-sku="([^"]+)"/i)?.[1] ?? null;
    const priceCurrent = parseMoney(tag.match(/data-price="([^"]+)"/i)?.[1] ?? null);
    const priceOriginal = parseMoney(tag.match(/data-baseprice="([^"]+)"/i)?.[1] ?? null);

    const start = match.index ?? 0;
    const chunk = html.slice(start, Math.min(html.length, start + 2200));
    const imageUrl = chunk.match(/<img[^>]+src="([^"]+)"/i)?.[1]
      ?? chunk.match(/data-src="([^"]+)"/i)?.[1]
      ?? null;

    out.push({
      productUrl,
      name,
      imageUrl: imageUrl ? decodeHtmlEntities(imageUrl) : null,
      articleNumber,
      priceCurrent,
      priceOriginal,
      currency: "RON",
    });
  }

  if (out.length > 0) return out;

  const strictProductUrls = Array.from(html.matchAll(strictProductRegex)).map((m) => m[0]);
  for (const rawUrl of strictProductUrls) {
    const productUrl = normalizeUrl(decodeHtmlEntities(rawUrl), origin);
    if (seen.has(productUrl)) continue;
    seen.add(productUrl);
    out.push({
      productUrl,
      name: null,
      imageUrl: null,
      articleNumber: null,
      priceCurrent: null,
      priceOriginal: null,
      currency: "RON",
    });
  }

  return out;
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

interface LppDetails {
  name: string | null;
  brand: string | null;
  priceCurrent: number | null;
  currency: string | null;
  imageUrl: string | null;
  description: string | null;
  articleNumber: string | null;
  color: string | null;
  material: string | null;
  category: string | null;
}

function parseDetails(html: string, defaultBrand: string): LppDetails {
  const ld = parseLdJsonBlocks(html);
  const product = ld.find((node) => {
    if (!node || typeof node !== "object") return false;
    return (node as { "@type"?: unknown })["@type"] === "Product";
  }) as Record<string, unknown> | undefined;

  const breadcrumb = ld.find((node) => {
    if (!node || typeof node !== "object") return false;
    return (node as { "@type"?: unknown })["@type"] === "BreadcrumbList";
  }) as Record<string, unknown> | undefined;

  const offer = (product?.offers ?? null) as Record<string, unknown> | null;
  const titleRaw = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1] ?? null;
  const imageRaw = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1] ?? null;

  let category: string | null = null;
  const breadcrumbItems = Array.isArray(breadcrumb?.itemListElement)
    ? breadcrumb.itemListElement as Array<Record<string, unknown>>
    : [];
  if (breadcrumbItems.length > 0) {
    const names = breadcrumbItems
      .map((x) => firstString(x.name))
      .filter((x): x is string => !!x);
    category = names[names.length - 1] ?? null;
  }

  const material = html.match(/"name"\s*:\s*"Compozi[^"]*"\s*,\s*"value"\s*:\s*\["([^"]+)"/i)?.[1] ?? null;
  const color = html.match(/"name"\s*:\s*"Culoare"\s*,\s*"value"\s*:\s*\["([^"]+)"/i)?.[1] ?? null;

  let brand: string | null = null;
  const brandValue = product?.brand;
  if (brandValue && typeof brandValue === "object") {
    brand = firstString((brandValue as Record<string, unknown>).name);
  } else {
    brand = firstString(brandValue);
  }

  return {
    name: decodeHtmlEntities(firstString(product?.name) ?? titleRaw ?? "") || null,
    brand: brand ?? defaultBrand,
    priceCurrent: parseMoney(firstString(offer?.price)),
    currency: firstString(offer?.priceCurrency) ?? "RON",
    imageUrl: decodeHtmlEntities(firstString(product?.image) ?? imageRaw ?? "") || null,
    description: decodeHtmlEntities(firstString(product?.description) ?? "") || null,
    articleNumber: firstString(product?.sku),
    color: color ? decodeHtmlEntities(color) : null,
    material: material ? decodeHtmlEntities(material) : null,
    category: category ? decodeHtmlEntities(category) : null,
  };
}

export async function scrapeLppStore(config: LppScrapeConfig, options: LppScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const listingMap = new Map<string, ListingItem>();
  const deduped = new Map<string, ScrapedProduct>();
  const origin = new URL(options.startUrl).origin;
  let pagesVisited = 0;

  const escapedHost = config.host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const strictProductRegex = new RegExp(`https://${escapedHost}/ro/ro/[a-z0-9-]+-[0-9]{3}[a-z]{2}-[0-9a-z]{2,}`, "gi");

  for (let page = 1; page <= options.maxPages; page += 1) {
    if (Date.now() >= deadlineMs) break;
    if (listingMap.size >= options.maxItems * 2) break;

    const pageUrl = withPageParam(options.startUrl, page);
    try {
      const html = await fetchText(pageUrl);
      pagesVisited += 1;
      const items = extractListingItems(html, origin, strictProductRegex);
      for (const item of items) {
        if (!listingMap.has(item.productUrl)) listingMap.set(item.productUrl, item);
      }
      if (items.length === 0) break;
      await sleep(170);
    } catch (error) {
      errors.push({
        page,
        url: pageUrl,
        message: error instanceof Error ? error.message : `Failed to load ${config.source} listing page`,
      });
    }
  }

  const queue = Array.from(listingMap.values());
  const concurrency = 6;
  let cursor = 0;

  const worker = async () => {
    while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
      const idx = cursor;
      cursor += 1;
      const raw = queue[idx];

      try {
        const html = await fetchText(raw.productUrl);
        const details = parseDetails(html, config.brand);

        const candidate: ScrapedProduct = {
          source: config.source,
          name: details.name ?? raw.name ?? "",
          brand: details.brand ?? config.brand,
          priceCurrent: details.priceCurrent ?? raw.priceCurrent,
          priceOriginal: raw.priceOriginal,
          currency: details.currency ?? raw.currency ?? "RON",
          imageUrl: details.imageUrl ?? raw.imageUrl,
          productUrl: raw.productUrl,
          description: details.description,
          articleNumber: details.articleNumber ?? raw.articleNumber,
          color: details.color,
          material: details.material,
          fit: null,
          style: null,
          category: details.category,
          attributes: {
            enrichmentStatus: details.description || details.articleNumber || details.material ? "full" : "partial",
          },
          scrapedAt: new Date().toISOString(),
        };

        const parsed = ScrapedProductSchema.safeParse(candidate);
        if (parsed.success && !deduped.has(parsed.data.productUrl)) {
          deduped.set(parsed.data.productUrl, parsed.data);
        } else if (!parsed.success && errors.length < 150) {
          errors.push({
            page: 0,
            url: raw.productUrl,
            message: `${config.source} product page parsed but missing required fields (name/image/price)`,
          });
        }
      } catch (error) {
        if (errors.length < 150) {
          errors.push({
            page: 0,
            url: raw.productUrl,
            message: error instanceof Error ? error.message : `Failed to enrich ${config.source} product`,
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
    source: config.source,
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
