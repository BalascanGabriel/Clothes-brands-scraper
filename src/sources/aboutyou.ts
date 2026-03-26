import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";

interface AboutYouScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
}

const REQUEST_TIMEOUT_MS = 12000;
const FALLBACK_MAX_DURATION_MS = 90000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUrl(url: string): string {
  const parsed = new URL(url);
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function extractMetaContent(html: string, property: string): string | null {
  const rePropertyFirst = new RegExp(`<meta[^>]+property="${property}"[^>]+content="([^"]+)"`, "i");
  const reContentFirst = new RegExp(`<meta[^>]+content="([^"]+)"[^>]+property="${property}"`, "i");
  const match = html.match(rePropertyFirst) ?? html.match(reContentFirst);
  return match?.[1] ?? null;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function parseQuotedArray(raw: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    out.push(
      match[1]
        .replace(/\\"/g, "\"")
        .replace(/\\u003c/g, "<")
        .replace(/\\u003e/g, ">")
        .replace(/\\\//g, "/")
        .trim(),
    );
  }
  return out.filter(Boolean);
}

function inferColorFromName(name: string): string | null {
  const match = name.match(/\s+pe\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function brandFromUrl(productUrl: string): string | null {
  const parts = new URL(productUrl).pathname.split("/").filter(Boolean);
  if (parts.length < 3) return null;
  const slug = parts[1];
  if (!slug) return null;
  return slug
    .split("-")
    .map((s) => (s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s))
    .join(" ");
}

function parsePriceFromTadaridaInitialState(html: string): { price: number | null; currency: string | null } {
  const blockMatch = html.match(/<script type="application\/json" data-tadarida-initial-state="true">([\s\S]*?)<\/script>/i);
  if (!blockMatch) return { price: null, currency: null };
  const block = blockMatch[1];

  const minPriceMatch = block.match(/"minPrice":\{"withTax":(\d+)[\s\S]*?"currencyCode":"([A-Z]{3})"/);
  if (minPriceMatch) {
    return {
      price: Number(minPriceMatch[1]) / 100,
      currency: minPriceMatch[2],
    };
  }

  const priceMatch = block.match(/"price":\{"withTax":(\d+)[\s\S]*?"currencyCode":"([A-Z]{3})"/);
  if (priceMatch) {
    return {
      price: Number(priceMatch[1]) / 100,
      currency: priceMatch[2],
    };
  }

  return { price: null, currency: null };
}

function parseDetailsFromTadaridaInitialState(html: string): {
  description: string | null;
  articleNumber: string | null;
  material: string | null;
  fit: string | null;
  style: string | null;
  category: string | null;
  attributes: Record<string, string>;
} {
  const blockMatch = html.match(/<script type="application\/json" data-tadarida-initial-state="true">([\s\S]*?)<\/script>/i);
  if (!blockMatch) {
    return {
      description: null,
      articleNumber: null,
      material: null,
      fit: null,
      style: null,
      category: null,
      attributes: {},
    };
  }

  const block = blockMatch[1];
  const productDescription = block.match(/"@type":"Product"[\s\S]*?"description":"([^"]+)"/)?.[1] ?? null;
  const articleNumber = block.match(/"articleNumber":"([^"]+)"/)?.[1] ?? null;
  const material = block.match(/"materialLane":\{"bulletPoints":\["([^"]+)"/)?.[1] ?? null;
  const highlighted = block.match(/"highlightedAttributes":"([^"]+)"/)?.[1] ?? null;
  const modelDescription = block.match(/"modelDescription":"([^"]+)"/)?.[1] ?? null;
  const category = block.match(/"breadcrumbs":\[(.*?)\]/)?.[1] ?? null;
  const fitLaneRaw = block.match(/"label":"Mărime și croi"[\s\S]*?"bulletPoints":\[(.*?)\]/)?.[1] ?? "";
  const designLaneRaw = block.match(/"label":"Design și funcționalitate"[\s\S]*?"bulletPoints":\[(.*?)\]/)?.[1] ?? "";

  const fitLane = parseQuotedArray(fitLaneRaw);
  const designLane = parseQuotedArray(designLaneRaw);

  const attrs: Record<string, string> = {};
  if (highlighted) attrs.highlightedAttributes = highlighted;
  if (modelDescription) attrs.modelDescription = modelDescription;
  if (fitLane.length > 0) attrs.fitDetails = fitLane.join("; ");
  if (designLane.length > 0) attrs.designDetails = designLane.join("; ");

  let categoryLabel: string | null = null;
  if (category) {
    const labels = Array.from(category.matchAll(/"label":"([^"]+)"/g)).map((m) => m[1]).filter(Boolean);
    if (labels.length > 0) categoryLabel = labels[labels.length - 1];
  }

  return {
    description: productDescription,
    articleNumber,
    material,
    fit: fitLane.length > 0 ? fitLane[0] : null,
    style: designLane.length > 0 ? designLane[0] : null,
    category: categoryLabel,
    attributes: attrs,
  };
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
      },
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`Request failed (${response.status}) for ${url}`);
  }

  return response.text();
}

async function getProductSitemapFiles(maxPages: number): Promise<string[]> {
  const indexUrl = "https://www.aboutyou.ro/sitemap/ro/sitemap-index.xml";
  const xml = await fetchText(indexUrl);
  const files = Array.from(xml.matchAll(/<loc>(https:\/\/www\.aboutyou\.ro\/sitemap\/ro\/sitemap-product-\d+\.txt)<\/loc>/g))
    .map((m) => m[1]);
  return files.slice(0, Math.max(1, maxPages));
}

export async function scrapeAboutYou(options: AboutYouScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  const deadline = Date.now() + FALLBACK_MAX_DURATION_MS;

  let pagesVisited = 0;

  let sitemapFiles: string[] = [];
  try {
    sitemapFiles = await getProductSitemapFiles(options.maxPages);
  } catch (error) {
    errors.push({
      page: 0,
      url: "https://www.aboutyou.ro/sitemap/ro/sitemap-index.xml",
      message: error instanceof Error ? error.message : "Failed to load ABOUT YOU sitemap index",
    });
  }

  for (let i = 0; i < sitemapFiles.length; i += 1) {
    if (deduped.size >= options.maxItems) break;
    if (Date.now() > deadline) {
      errors.push({
        page: i + 1,
        url: sitemapFiles[i],
        message: `ABOUT YOU scrape timed out after ${FALLBACK_MAX_DURATION_MS}ms`,
      });
      break;
    }

    const sitemapUrl = sitemapFiles[i];
    try {
      const txt = await fetchText(sitemapUrl);
      pagesVisited += 1;
      const urls = txt
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("https://www.aboutyou.ro/p/"));

      for (const rawUrl of urls) {
        if (deduped.size >= options.maxItems) break;
        if (Date.now() > deadline) break;

        const productUrl = normalizeUrl(rawUrl);
        if (deduped.has(productUrl)) continue;

        try {
          const html = await fetchText(productUrl);
          const nameRaw = extractMetaContent(html, "og:title")?.replace(/\s+\|\s+ABOUT YOU$/i, "").trim() ?? "";
          const imageUrlRaw = extractMetaContent(html, "og:image");
          const { price, currency } = parsePriceFromTadaridaInitialState(html);
          const details = parseDetailsFromTadaridaInitialState(html);

          const name = decodeHtmlEntities(nameRaw);
          const color = inferColorFromName(name);

          const candidate = {
            source: "aboutyou",
            name,
            brand: brandFromUrl(productUrl),
            priceCurrent: price,
            priceOriginal: null,
            currency,
            imageUrl: imageUrlRaw ? decodeHtmlEntities(imageUrlRaw) : null,
            productUrl,
            description: details.description,
            articleNumber: details.articleNumber,
            color,
            material: details.material,
            fit: details.fit,
            style: details.style,
            category: details.category,
            attributes: details.attributes,
            scrapedAt: new Date().toISOString(),
          };

          const parsed = ScrapedProductSchema.safeParse(candidate);
          if (parsed.success) {
            deduped.set(parsed.data.productUrl, parsed.data);
          }
        } catch (error) {
          errors.push({
            page: i + 1,
            url: productUrl,
            message: error instanceof Error ? error.message : "Failed to load ABOUT YOU product",
          });
        }

        await sleep(100 + Math.floor(Math.random() * 220));
      }
    } catch (error) {
      errors.push({
        page: i + 1,
        url: sitemapUrl,
        message: error instanceof Error ? error.message : "Failed to load ABOUT YOU sitemap file",
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "aboutyou",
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
