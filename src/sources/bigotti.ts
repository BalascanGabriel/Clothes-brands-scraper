import path from "node:path";
import { DroppedProduct, ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";
import {
  pickAttributeValue,
} from "../utils/product-details";
import { getVestimentaryExclusionReason, isVestimentaryProduct } from "../utils/vestimentary";
import fs from "node:fs/promises";

interface BigottiScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

interface RawBigottiItem {
  name: string | null;
  priceCurrentText: string | null;
  priceOriginalText: string | null;
  currency: string | null;
  imageUrl: string | null;
  productUrl: string;
}

const REQUEST_TIMEOUT_MS = 20000;
const MAX_FETCH_RETRIES = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function stripHtml(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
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

function pageUrl(baseUrl: string, page: number): string {
  if (page <= 1) return baseUrl;
  const parsed = new URL(baseUrl);
  let path = parsed.pathname.replace(/\/+$/, "");
  path = path.replace(/\/page\/\d+$/i, "");
  parsed.pathname = `${path}/page/${page}`;
  parsed.search = "";
  return parsed.toString();
}

function normalizeImageUrl(url: string | null): string | null {
  if (!url) return null;
  if (url.startsWith("//")) return `https:${url}`;
  return url;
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

function normalizeAttrKey(raw: string): string {
  return raw
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isGarbageAttribute(key: string, value: string): boolean {
  const keyNorm = normalizeAttrKey(key);
  const valueNorm = value.toLowerCase();
  if (!keyNorm || !valueNorm) return true;
  if (keyNorm.length < 2 || keyNorm.length > 50) return true;
  if (valueNorm.length < 1 || valueNorm.length > 280) return true;
  if (
    /^(vars|function|if|event|url|data|type|content ids|content id|currency|trackerid|conversionlabel|scrolltop|breakpoint|name|value|quantity)$/i.test(keyNorm)
  ) {
    return true;
  }
  if (
    /(google|gtm|facebook|pixel|tracker|datalayer|script|analytics|web-vitals|registertracker|itxstrackers|frontendproducts|addtocart|viewcontent|intelistyle|revolut|mustache|slick|select2|\{|\}|\(|\)|\[\]|=>|http|https|\.js|cookie)/i.test(valueNorm)
  ) {
    return true;
  }
  return false;
}

function extractBigottiSpecAttributes(html: string): Record<string, string> {
  const out: Record<string, string> = {};
  const setPair = (rawKey: string, rawValue: string) => {
    const key = decodeHtmlEntities(rawKey).replace(/<[^>]+>/g, " ").replace(/[:\-–—]+$/, "").replace(/\s+/g, " ").trim();
    const value = decodeHtmlEntities(rawValue).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!key || !value) return;
    if (isGarbageAttribute(key, value)) return;
    if (!(key in out)) out[key] = value;
  };

  for (const m of html.matchAll(/"attribute_name"\s*:\s*"([^"]{2,80})"\s*,\s*"attribute_value"\s*:\s*"([^"]{1,300})"/gi)) {
    setPair(m[1], m[2]);
  }

  for (const m of html.matchAll(/<span[^>]*>\s*([^:<>{}\n\r]{2,60})\s*:\s*<\/span>\s*<span[^>]*>\s*([^<]{1,220})\s*<\/span>/gi)) {
    setPair(m[1], m[2]);
  }

  for (const m of html.matchAll(/<td[^>]*>\s*([^:<>{}\n\r]{2,60})\s*<\/td>\s*<td[^>]*>\s*([^<]{1,220})\s*<\/td>/gi)) {
    setPair(m[1], m[2]);
  }

  return Object.fromEntries(Object.entries(out).slice(0, 25));
}

function inferBigottiCategoryFromUrl(productUrl: string): string | null {
  const path = new URL(productUrl).pathname.toLowerCase();
  if (/(incaltaminte|pantofi|mocasini|sneakers|ghete|boat-shoes)/.test(path)) return "SHOES";
  if (/(camasi|tricouri|pulovere|hanorac|sacouri|veste|geci|paltoane)/.test(path)) return "TOPS";
  if (/(pantaloni|blugi|short)/.test(path)) return "BOTTOMS";
  if (/(accesorii|cravate|papioane|curele|portofele|batiste|sosete|esarfe|manusi|caciuli|sapca)/.test(path)) return "ACCESSORIES";
  return null;
}

function firstNonLogoImage(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const decoded = decodeHtmlEntities(candidate).trim();
    const absolute = decoded.startsWith("http://") || decoded.startsWith("https://")
      ? decoded
      : decoded.startsWith("//")
        ? `https:${decoded}`
        : new URL(decoded, "https://www.bigotti.ro").toString();
    const normalized = normalizeImageUrl(absolute);
    if (!normalized) continue;
    if (/logo|logoBigotti|banner_1\/logo/i.test(normalized)) continue;
    if (!/^https?:\/\//i.test(normalized)) continue;
    return normalized;
  }
  return null;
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

async function fetchTextWithRetry(url: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_FETCH_RETRIES; attempt += 1) {
    try {
      return await fetchText(url);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const retriable = message.includes("aborted")
        || message.includes("fetch failed")
        || /Request failed \((408|429|5\d\d)\)/.test(message);
      if (!retriable || attempt === MAX_FETCH_RETRIES) break;
      await sleep(250 * attempt * attempt);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Unknown Bigotti fetch failure");
}

function extractListingItems(html: string, origin: string): RawBigottiItem[] {
  const anchors = Array.from(html.matchAll(/<a href="([^"]+)" class="[^"]*product-listing-img-link[^"]*">/gi));
  const out: RawBigottiItem[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < anchors.length; i += 1) {
    const href = anchors[i][1];
    const start = anchors[i].index ?? 0;
    const end = i + 1 < anchors.length ? (anchors[i + 1].index ?? html.length) : html.length;
    const chunk = html.slice(start, end);

    try {
      const productUrl = normalizeUrl(decodeHtmlEntities(href), origin);
      if (seen.has(productUrl)) continue;
      seen.add(productUrl);

      const nameMatch = chunk.match(/itemprop="name"[^>]*>([\s\S]*?)<\/a>/i)
        ?? chunk.match(/alt="([^"]+)"/i);
      const imgMatch = chunk.match(/<img[^>]+src="([^"]+)"[^>]*>/i)
        ?? chunk.match(/data-lazy="([^"]+)"/i);
      const priceMatches = Array.from(chunk.matchAll(/itemprop="price">\s*([^<]+)\s*</gi)).map((m) => m[1]);
      const currencyMatch = chunk.match(/itemprop="priceCurrency"[^>]*>\s*([^<]+)\s*</i)
        ?? chunk.match(/itemprop="priceCurrency"[^>]*content="([^"]+)"/i);

      const priceCurrentText = priceMatches.length > 0 ? priceMatches[priceMatches.length - 1] : null;
      const priceOriginalText = priceMatches.length > 1 ? priceMatches[0] : null;
      const name = nameMatch ? stripHtml(nameMatch[1]) : null;
      const imageUrl = imgMatch ? normalizeImageUrl(decodeHtmlEntities(imgMatch[1])) : null;
      const currency = currencyMatch ? stripHtml(currencyMatch[1]).replace("Lei", "RON").toUpperCase() : "RON";

      out.push({
        name,
        priceCurrentText,
        priceOriginalText,
        currency,
        imageUrl,
        productUrl,
      });
    } catch {
      // ignore malformed blocks
    }
  }

  return out;
}

function parseDetails(html: string, productUrl: string): {
  name: string | null;
  imageUrl: string | null;
  priceCurrent: number | null;
  priceOriginal: number | null;
  currency: string | null;
  description: string | null;
  articleNumber: string | null;
  color: string | null;
  material: string | null;
  fit: string | null;
  style: string | null;
  category: string | null;
  attributes: Record<string, string>;
} {
  const extractedAttributes = extractBigottiSpecAttributes(html);
  const normalizedAttributes: Record<string, string> = {};
  for (const [key, value] of Object.entries(extractedAttributes)) {
    const nk = normalizeAttrKey(key);
    if (nk && !(nk in normalizedAttributes)) normalizedAttributes[nk] = value;
  }
  const attr = (...keys: string[]) => pickAttributeValue(normalizedAttributes, keys);

  const title = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1]
    ?? html.match(/<title>([^<]+)<\/title>/i)?.[1]
    ?? null;
  const ogImage = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1] ?? null;
  const productImageMeta = html.match(/<meta[^>]+itemprop="image"[^>]+content="([^"]+)"/i)?.[1]
    ?? html.match(/<img[^>]+src="([^"]+)"[^>]+itemprop="image"[^>]*>/i)?.[1]
    ?? html.match(/<img[^>]+itemprop="image"[^>]+src="([^"]+)"/i)?.[1]
    ?? html.match(/<img[^>]+src="(https:\/\/static\.bigotti\.ro\/img\/products\/[^"]+)"/i)?.[1]
    ?? html.match(/data-bigimage="([^"]+)"/i)?.[1]
    ?? null;
  const cloudZoomImage = html.match(/<a[^>]+class="[^"]*cloud-zoom[^"]*"[^>]+href="([^"]+)"/i)?.[1]
    ?? html.match(/<img[^>]+id="[^"]*main-product-image[^"]*"[^>]+src="([^"]+)"/i)?.[1]
    ?? html.match(/"main_image"\s*:\s*"([^"]+)"/i)?.[1]
    ?? null;
  const ldImage = html.match(/"image"\s*:\s*"([^"]+)"/i)?.[1] ?? null;
  const imageUrl = firstNonLogoImage([productImageMeta, cloudZoomImage, ldImage, ogImage])
    ?? normalizeImageUrl(ogImage);
  const descriptionMeta = html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i)?.[1] ?? null;
  const descriptionBlock = html.match(/<div[^>]+class="[^"]*woocommerce-product-details__short-description[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? null;
  const priceMatches = Array.from(html.matchAll(/itemprop="price">\s*([^<]+)\s*</gi)).map((m) => m[1]);
  const currencyMatch = html.match(/itemprop="priceCurrency"[^>]*>\s*([^<]+)\s*</i)
    ?? html.match(/itemprop="priceCurrency"[^>]*content="([^"]+)"/i)
    ?? html.match(/"priceCurrency"\s*:\s*"([A-Z]{3})"/i);
  const priceCurrent = priceMatches.length > 0 ? parseMoney(priceMatches[priceMatches.length - 1]) : null;
  const priceOriginal = priceMatches.length > 1 ? parseMoney(priceMatches[0]) : null;
  const currency = currencyMatch ? stripHtml(currencyMatch[1]).replace("Lei", "RON").toUpperCase() : "RON";
  const article = attr("cod articol", "cod produs", "sku", "article code", "model", "cod")
    ?? html.match(/(Cod Produs|SKU)\s*[:#]?\s*<\/?[^>]*>\s*([A-Z0-9\-]+)/i)?.[2]
    ?? html.match(/"sku"\s*:\s*"([^"]+)"/i)?.[1]
    ?? null;
  const category = inferBigottiCategoryFromUrl(productUrl);

  const color = attr("culoare", "color", "colour");
  const season = attr("sezon", "season");
  const style = attr("stil", "style", "tip produs", "denumire produs", "nume produs");
  const pattern = attr("desen", "pattern");
  const cuffType = attr("tip manseta", "tip manșetă", "manseta");
  const dimension = attr("dimensiune", "dimension");
  const fit = attr("corp", "fit", "croiala", "croială");
  const material = attr(
    "compozitie",
    "compoziție",
    "material",
    "material exterior",
    "material interior",
    "tesatura",
    "țesătură",
  );

  const attributes: Record<string, string> = {};
  if (season) attributes.season = season;
  if (pattern) attributes.pattern = pattern;
  if (cuffType) attributes.cuffType = cuffType;
  if (dimension) attributes.dimension = dimension;
  for (const [key, value] of Object.entries(extractedAttributes)) {
    if (value && !(key in attributes)) attributes[key] = value;
  }

  return {
    name: title
      ? stripHtml(title)
        .replace(/\s+Bigotti\.ro\s+\w+$/i, "")
        .replace(/\s*\|\s*Bigotti.*$/i, "")
        .trim()
      : null,
    imageUrl,
    priceCurrent,
    priceOriginal,
    currency,
    description: descriptionMeta ? decodeHtmlEntities(descriptionMeta) : (descriptionBlock ? stripHtml(descriptionBlock) : null),
    articleNumber: article,
    color,
    material,
    fit,
    style,
    category: category ? decodeHtmlEntities(category) : null,
    attributes,
  };
}

async function getSitemapProductUrls(): Promise<string[]> {
  const indexXml = await fetchTextWithRetry("https://www.bigotti.ro/index.xml");
  const sitemapFiles = parseXmlLocs(indexXml);
  const productSitemap = sitemapFiles.find((u) => /pagini-produs\.xml$/i.test(u)) ?? null;
  if (!productSitemap) {
    throw new Error("Bigotti product sitemap not found in index.xml");
  }
  const productsXml = await fetchTextWithRetry(productSitemap);
  return parseXmlLocs(productsXml);
}

function pickUrlsForStartScope(urls: string[], startUrl: string): string[] {
  const startPath = new URL(startUrl).pathname.toLowerCase();
  if (startPath.includes("/toate-produsele")) return urls;
  const hints = startPath.split("/").filter((x) => x.length >= 4 && !["ro", "toate-produsele"].includes(x));
  if (hints.length === 0) return urls;
  const filtered = urls.filter((u) => hints.some((h) => new URL(u).pathname.toLowerCase().includes(h)));
  return filtered.length > 0 ? filtered : urls;
}

async function syncDedupQueue(deduped: Map<string, ScrapedProduct>, filePath: string) {
  try {
    const lines = await fs.readFile(filePath, "utf-8");
    const parsed = lines
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as ScrapedProduct);
    for (const item of parsed) {
      deduped.set(item.productUrl, item);
    }
  } catch (error) {
    throw error;
  }
}

export async function scrapeBigotti(options: BigottiScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const dropped: DroppedProduct[] = [];
  const droppedByReason = new Map<string, number>();
  const deduped = new Map<string, ScrapedProduct>();
  let pagesVisited = 0;

  const origin = new URL(options.startUrl).origin;
  const listingMap = new Map<string, RawBigottiItem>();

  console.log("Syncing dedup queue for bigotti...");

  await syncDedupQueue(deduped, 'bigotti-progress.jsonl');

  console.log("Syncing dedup queue for bigotti... done. Found " + deduped.size + " items.");

  try {
    console.log("Getting sitemap for bigotti...");
    const urls = await getSitemapProductUrls();
    console.log("Getting sitemap for bigotti... done. Found " + urls.length + " urls.");

    pagesVisited += 1;
    const scoped = pickUrlsForStartScope(urls, options.startUrl);
    console.log("Scoping urls for bigotti... done. Found " + scoped.length + " urls.");

    for (const productUrl of scoped) {
      if (!listingMap.has(productUrl)) {
        listingMap.set(productUrl, {
          name: null,
          priceCurrentText: null,
          priceOriginalText: null,
          currency: null,
          imageUrl: null,
          productUrl,
        });
      }
      if (listingMap.size >= options.maxItems * 3) break;
    }
  } catch (error) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: error instanceof Error ? error.message : "Failed to load Bigotti sitemap; falling back to pagination",
    });
  }

  for (let page = 1; page <= options.maxPages && listingMap.size === 0; page += 1) {
    if (Date.now() >= deadlineMs) break;
    if (listingMap.size >= options.maxItems * 2) break;

    const target = pageUrl(options.startUrl, page);
    try {
      const html = await fetchTextWithRetry(target);
      pagesVisited += 1;
      const items = extractListingItems(html, origin);
      for (const item of items) {
        if (!listingMap.has(item.productUrl)) {
          listingMap.set(item.productUrl, item);
        }
      }
      if (items.length === 0) break;
      await sleep(160);
    } catch (error) {
      errors.push({
        page,
        url: target,
        message: error instanceof Error ? error.message : "Failed to load Bigotti listing",
      });
    }
  }

  const queue = Array.from(listingMap.values());
  const concurrency = 4;
  let cursor = 0;
  let droppedMissingName = 0;
  let droppedMissingImage = 0;
  let droppedMissingPrice = 0;
  let skippedAlreadyProcessed = 0;
  let processedCandidates = 0;
  let keptThisRun = 0;

  const worker = async () => {
    while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
      const idx = cursor;
      cursor += 1;
      const raw = queue[idx];

      const productUrl = raw.productUrl;
      if (deduped.has(productUrl)) {
        skippedAlreadyProcessed += 1;
        console.log("- Skipping already processed product:", productUrl);
        // TODO: check if saved product is valid
        continue;
      }
      processedCandidates += 1;

      const baseName = raw.name?.trim() ?? "";
      const baseImage = normalizeImageUrl(raw.imageUrl);
      const basePrice = parseMoney(raw.priceCurrentText);
      const baseOriginal = parseMoney(raw.priceOriginalText);

      let details = {
        name: null as string | null,
        imageUrl: null as string | null,
        priceCurrent: null as number | null,
        priceOriginal: null as number | null,
        currency: null as string | null,
        description: null as string | null,
        articleNumber: null as string | null,
        color: null as string | null,
        material: null as string | null,
        fit: null as string | null,
        style: null as string | null,
        category: null as string | null,
        attributes: {} as Record<string, string>,
      };
      try {
        const html = await fetchTextWithRetry(raw.productUrl);
        details = parseDetails(html, raw.productUrl);
      } catch (error) {
        if (errors.length < 120) {
          errors.push({
            page: 0,
            url: raw.productUrl,
            message: error instanceof Error ? error.message : "Failed to enrich Bigotti product",
          });
        }
        dropped.push({
          productUrl: raw.productUrl,
          reason: "enrichment_fetch_failed",
          details: {
            stage: "fetch_product_page",
            message: error instanceof Error ? error.message : "Failed to enrich Bigotti product",
          },
        });
        droppedByReason.set("enrichment_fetch_failed", (droppedByReason.get("enrichment_fetch_failed") ?? 0) + 1);
      }

      const finalName = baseName || details.name || "";
      const finalImage = baseImage ?? details.imageUrl;
      const finalPrice = basePrice ?? details.priceCurrent;
      const finalOriginal = baseOriginal ?? details.priceOriginal;
      if (!finalName || !finalImage || finalPrice == null) {
        if (!finalName) droppedMissingName += 1;
        if (!finalImage) droppedMissingImage += 1;
        if (finalPrice == null) droppedMissingPrice += 1;
        dropped.push({
          productUrl: raw.productUrl,
          reason: "missing_required_fields",
          details: {
            missingName: String(!finalName),
            missingImage: String(!finalImage),
            missingPrice: String(finalPrice == null),
            baseName: baseName || "",
            baseImage: baseImage || "",
            basePrice: basePrice == null ? "null" : String(basePrice),
            enrichedName: details.name || "",
            enrichedImage: details.imageUrl || "",
            enrichedPrice: details.priceCurrent == null ? "null" : String(details.priceCurrent),
            enrichedCurrency: details.currency || "",
            articleNumber: details.articleNumber || "",
            category: details.category || "",
            extractedAttributeKeys: String(Object.keys(details.attributes ?? {}).length),
          },
        });
        droppedByReason.set("missing_required_fields", (droppedByReason.get("missing_required_fields") ?? 0) + 1);
        await sleep(70 + Math.floor(Math.random() * 120));
        continue;
      }

      const candidate: ScrapedProduct = {
        source: "bigotti",
        name: finalName,
        brand: "Bigotti",
        priceCurrent: finalPrice,
        priceOriginal: finalOriginal,
        currency: raw.currency ?? details.currency ?? "RON",
        imageUrl: finalImage,
        productUrl: raw.productUrl,
        description: details.description,
        articleNumber: details.articleNumber,
        color: details.color,
        material: details.material,
        fit: details.fit,
        style: details.style,
        category: details.category,
        attributes: {
          ...details.attributes,
          enrichmentStatus: details.description || details.articleNumber || details.material ? "full" : "partial",
        },
        scrapedAt: new Date().toISOString(),
      };
      const parsed = ScrapedProductSchema.safeParse(candidate);
      if (!parsed.success) {
        console.error("Failed to parse Bigotti product:", parsed.error);
        dropped.push({
          productUrl: raw.productUrl,
          reason: "schema_validation_failed",
          details: {
            issues: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`).join(" | "),
          },
        });
        droppedByReason.set("schema_validation_failed", (droppedByReason.get("schema_validation_failed") ?? 0) + 1);
        continue;
      }

      if (!isVestimentaryProduct(parsed.data)) {
        const exclusionToken = getVestimentaryExclusionReason(parsed.data);
        dropped.push({
          productUrl: raw.productUrl,
          reason: "filtered_non_vestimentary",
          details: {
            name: parsed.data.name,
            category: parsed.data.category ?? "",
            exclusionToken: exclusionToken ?? "",
          },
        });
        droppedByReason.set("filtered_non_vestimentary", (droppedByReason.get("filtered_non_vestimentary") ?? 0) + 1);
        continue;
      }

      const hasProduct = deduped.has(parsed.data.productUrl);
      if (hasProduct) {
        console.log(`- [${deduped.size} / ${queue.length}] Skipping product for bigotti: ${candidate.name} | ${candidate.productUrl}`);
      } else {
        deduped.set(parsed.data.productUrl, parsed.data);
        keptThisRun += 1;

        console.log(`- [${deduped.size} / ${queue.length}] Added product for bigotti: ${candidate.name} | ${candidate.productUrl}`);

        await fs.appendFile("bigotti-progress.jsonl", JSON.stringify(candidate) + "\n");
      }
      await sleep(70 + Math.floor(Math.random() * 150));
    }
  };

  await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));

  if (deduped.size === 0 && queue.length > 0) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `No valid Bigotti products after enrichment. droppedMissingName=${droppedMissingName} droppedMissingImage=${droppedMissingImage} droppedMissingPrice=${droppedMissingPrice} queue=${queue.length}`,
    });
  }

  if (dropped.length > 0) {
    const summary = Array.from(droppedByReason.entries())
      .map(([reason, count]) => `${reason}=${count}`)
      .sort()
      .join(", ");
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Dropped products summary: ${summary || `count=${dropped.length}`}`,
    });
  }

  const assignedCandidates = cursor;
  const notAssignedCandidates = Math.max(0, queue.length - assignedCandidates);
  const droppedTotal = dropped.length;
  const droppedNonVestimentary = droppedByReason.get("filtered_non_vestimentary") ?? 0;
  const runCoverage = [
    `Run coverage`,
    `queue=${queue.length}`,
    `assigned=${assignedCandidates}`,
    `notAssigned=${notAssignedCandidates}`,
    `alreadyProcessed=${skippedAlreadyProcessed}`,
    `processed=${processedCandidates}`,
    `kept=${keptThisRun}`,
    `dropped=${droppedTotal}`,
    `droppedNonVestimentary=${droppedNonVestimentary}`,
  ].join(" | ");
  errors.push({
    page: 0,
    url: options.startUrl,
    message: runCoverage,
  });

  if (Date.now() >= deadlineMs) {
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
    });
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "bigotti",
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
    dropped,
  };
}
