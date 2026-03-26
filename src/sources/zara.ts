import puppeteer, { Browser, Page } from "puppeteer";
import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProduct, ScrapedProductSchema } from "../types";

interface ZaraScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
  headless: boolean;
}

interface RawZaraItem {
  name: string;
  priceText: string | null;
  imageUrl: string | null;
  productUrl: string;
}

interface EnrichedZaraItem {
  name: string | null;
  priceText: string | null;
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

const HTTP_TIMEOUT_MS = 12000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function normalizeImageUrl(url: string | null): string | null {
  if (!url) return null;
  if (url.startsWith("//")) return `https:${url}`;
  return url;
}

function parseMoney(raw: string): { value: number | null; currency: string | null } {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return { value: null, currency: null };

  const currencyMatch = cleaned.match(/(RON|EUR|USD|GBP|Lei|€|\$|£)/i);
  const currency = currencyMatch ? currencyMatch[0].toUpperCase() : null;
  const numberMatch = cleaned.match(/(\d+[\d\.,\s]*)/);
  if (!numberMatch) return { value: null, currency };

  const numberToken = numberMatch[1].replace(/\s/g, "");
  let normalizedNumber = numberToken;
  const hasComma = numberToken.includes(",");
  const hasDot = numberToken.includes(".");

  if (hasComma && hasDot) {
    normalizedNumber = numberToken.lastIndexOf(",") > numberToken.lastIndexOf(".")
      ? numberToken.replace(/\./g, "").replace(",", ".")
      : numberToken.replace(/,/g, "");
  } else if (hasComma) {
    const parts = numberToken.split(",");
    const decimal = parts[parts.length - 1];
    normalizedNumber = decimal.length <= 2 ? `${parts.slice(0, -1).join("")}.${decimal}` : parts.join("");
  } else if (hasDot) {
    const parts = numberToken.split(".");
    const decimal = parts[parts.length - 1];
    normalizedNumber = decimal.length <= 2 ? `${parts.slice(0, -1).join("")}.${decimal}` : parts.join("");
  }

  const value = Number.parseFloat(normalizedNumber);
  return { value: Number.isFinite(value) ? value : null, currency };
}

function isLikelyZaraProductUrl(url: string): boolean {
  const parsed = new URL(url);
  if (!parsed.hostname.includes("zara.com")) return false;
  return /-p\d+(\.html)?$/i.test(parsed.pathname);
}

async function setupPage(page: Page): Promise<void> {
  await page.setViewport({ width: 1400, height: 920 });
  await page.setUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  );
  await page.setExtraHTTPHeaders({
    "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
  });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    Object.defineProperty(navigator, "languages", { get: () => ["ro-RO", "ro", "en-US", "en"] });
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
  });
}

async function mimicHuman(page: Page): Promise<void> {
  const vp = page.viewport();
  const width = vp?.width ?? 1400;
  const height = vp?.height ?? 920;
  const x = Math.floor(width * (0.2 + Math.random() * 0.6));
  const y = Math.floor(height * (0.2 + Math.random() * 0.6));
  await page.mouse.move(x, y, { steps: 12 + Math.floor(Math.random() * 8) });
  await page.mouse.wheel({ deltaY: 250 + Math.floor(Math.random() * 300) });
  await sleep(250 + Math.floor(Math.random() * 300));
  await page.mouse.wheel({ deltaY: -(90 + Math.floor(Math.random() * 120)) });
}

async function isBlocked(page: Page): Promise<{ blocked: boolean; reason: string }> {
  return page.evaluate(() => {
    const title = document.title.toLowerCase();
    const html = document.documentElement.innerHTML.toLowerCase();
    const bodyText = (document.body?.innerText ?? "").toLowerCase();
    const blocked = title.includes("access denied")
      || bodyText.includes("access denied")
      || html.includes("bm-verify")
      || html.includes("/_sec/verify")
      || html.includes("interstitial");
    return { blocked, reason: blocked ? title || "interstitial/captcha" : "" };
  });
}

function isPlaceholderImage(url: string | null): boolean {
  if (!url) return true;
  return url.includes("transparent-background");
}

function extractMetaContent(html: string, key: string): string | null {
  const propFirst = new RegExp(`<meta[^>]+property=["']${key}["'][^>]+content=["']([^"']+)["']`, "i");
  const contentFirst = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${key}["']`, "i");
  const match = html.match(propFirst) ?? html.match(contentFirst);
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

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseAnalyticsFromHtml(html: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const section = html.match(/"section"\s*:\s*"([^"]+)"/i)?.[1];
  const family = html.match(/"family"\s*:\s*"([^"]+)"/i)?.[1];
  const subfamily = html.match(/"subfamily"\s*:\s*"([^"]+)"/i)?.[1];
  const productRef = html.match(/"productRef"\s*:\s*"([^"]+)"/i)?.[1];
  const lowOnStock = html.match(/"lowOnStockProduct"\s*:\s*(true|false)/i)?.[1];
  if (section) attrs.section = section;
  if (family) attrs.family = family;
  if (subfamily) attrs.subfamily = subfamily;
  if (productRef) attrs.productRef = productRef;
  if (lowOnStock) attrs.lowOnStock = lowOnStock;
  return attrs;
}

function enrichFromHtml(html: string): EnrichedZaraItem | null {
  const ogTitleRaw = extractMetaContent(html, "og:title");
  const ogImageRaw = extractMetaContent(html, "og:image");
  const ogDescription = extractMetaContent(html, "og:description");
  const plain = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

  const priceHit = plain.match(/\d+[\.,]\d{2}\s*(LEI|RON|EUR|USD|GBP|€|\$|£)/i)?.[0] ?? null;
  const articleMatch = plain.match(/\b(\d{4}\/\d{3}\/\d{3})\b/);
  const colorMatch = plain.match(/\b([A-ZĂÂÎȘȚ\- ]{3,})\s+\|\s+\d{4}\/\d{3}\/\d{3}\b/);
  const materialMatch = plain.match(/EXTERIOR\s+([^\n]+?)(?:\s+DUBLURĂ|\s+SUBSOLUL PAGINII|$)/i);
  const attrs = parseAnalyticsFromHtml(html);

  const style = attrs.family ?? null;
  const category = attrs.section ?? null;

  const hasAny = ogTitleRaw || ogImageRaw || priceHit || articleMatch;
  if (!hasAny) return null;

  return {
    name: ogTitleRaw ? decodeHtmlEntities(ogTitleRaw) : null,
    priceText: priceHit,
    imageUrl: ogImageRaw ? decodeHtmlEntities(ogImageRaw) : null,
    description: ogDescription ? decodeHtmlEntities(ogDescription) : null,
    articleNumber: articleMatch ? articleMatch[1] : null,
    color: colorMatch ? colorMatch[1].trim() : null,
    material: materialMatch ? materialMatch[1].replace(/\s+/g, " ").trim() : null,
    fit: null,
    style,
    category,
    attributes: attrs,
  };
}

async function enrichZaraProductHttp(productUrl: string): Promise<EnrichedZaraItem | null> {
  try {
    const html = await fetchText(productUrl);
    return enrichFromHtml(html);
  } catch {
    return null;
  }
}

async function enrichZaraProduct(page: Page, productUrl: string): Promise<EnrichedZaraItem | null> {
  try {
    const nav = await navigateReady(page, productUrl);
    if (!nav.ok) return null;

    await sleep(600 + Math.floor(Math.random() * 700));
    const enriched = await page.evaluate(() => {
      const ogTitle = document.querySelector("meta[property='og:title']")?.getAttribute("content") ?? null;
      const ogImage = document.querySelector("meta[property='og:image']")?.getAttribute("content") ?? null;

      const text = document.body?.innerText ?? "";
      const priceHit = text.match(/\d+[\.,]\d{2}\s*(LEI|RON|EUR|USD|GBP|€|\$|£)/i)?.[0] ?? null;
      const descriptionMatch = text.match(/ADĂUGARE\s+([\s\S]*?)\s+COMPLETAȚI-VĂ LOOKUL/i);
      const articleMatch = text.match(/\b(\d{4}\/\d{3}\/\d{3})\b/);
      const colorMatch = text.match(/\b([A-ZĂÂÎȘȚ\- ]{3,})\s+\|\s+\d{4}\/\d{3}\/\d{3}\b/);
      const materialMatch = text.match(/EXTERIOR\s+([^\n]+?)(?:\s+DUBLURĂ|\s+Subsolul paginii|$)/i);
      const analytics = (window as any).zara?.analyticsData ?? null;

      const attrs: Record<string, string> = {};
      if (analytics?.section) attrs.section = String(analytics.section);
      if (analytics?.family) attrs.family = String(analytics.family);
      if (analytics?.subfamily) attrs.subfamily = String(analytics.subfamily);
      if (analytics?.productRef) attrs.productRef = String(analytics.productRef);
      if (typeof analytics?.lowOnStockProduct === "boolean") {
        attrs.lowOnStock = String(analytics.lowOnStockProduct);
      }

      return {
        name: ogTitle,
        priceText: priceHit,
        imageUrl: ogImage,
        description: descriptionMatch ? descriptionMatch[1].replace(/\s+/g, " ").trim() : null,
        articleNumber: articleMatch ? articleMatch[1] : null,
        color: colorMatch ? colorMatch[1].trim() : null,
        material: materialMatch ? materialMatch[1].replace(/\s+/g, " ").trim() : null,
        fit: null,
        style: analytics?.family ? String(analytics.family) : null,
        category: analytics?.section ? String(analytics.section) : null,
        attributes: attrs,
      };
    });
    return enriched;
  } catch {
    return null;
  }
}

async function navigateReady(page: Page, url: string): Promise<{ ok: boolean; reason?: string }> {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
    await sleep(700 + attempt * 350);
    await mimicHuman(page);
    await sleep(400 + Math.floor(Math.random() * 450));

    const state = await isBlocked(page);
    if (!state.blocked) return { ok: true };
  }

  const final = await isBlocked(page);
  return { ok: false, reason: final.reason || "blocked" };
}

export async function scrapeZara(options: ZaraScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const startedAtMs = Date.now();
  const deadlineMs = startedAtMs + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  console.log(`[zara] scrape start startUrl=${options.startUrl} maxPages=${options.maxPages} maxItems=${options.maxItems} maxDurationMs=${options.maxDurationMs} headless=${options.headless}`);

  let browser: Browser | null = null;

  let pagesVisited = 0;
  const listingCandidates = new Map<string, RawZaraItem>();
  try {
    browser = await puppeteer.launch({
      headless: options.headless,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    let page = await browser.newPage();
    await setupPage(page);

    for (let pageNumber = 1; pageNumber <= options.maxPages; pageNumber += 1) {
      if (deduped.size >= options.maxItems) break;
      if (Date.now() >= deadlineMs) {
        errors.push({
          page: pageNumber,
          url: options.startUrl,
          message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
        });
        break;
      }

      const target = pageNumber === 1
        ? options.startUrl
        : `${options.startUrl}${options.startUrl.includes("?") ? "&" : "?"}page=${pageNumber}`;
      console.log(`[zara] listing page ${pageNumber}/${options.maxPages} -> ${target}`);

      try {
        const nav = await navigateReady(page, target);
        if (!nav.ok) {
          errors.push({
            page: pageNumber,
            url: page.url() || target,
            message: `Blocked by Zara anti-bot (${nav.reason ?? "unknown"})`,
          });
          continue;
        }

        pagesVisited += 1;
        await page.waitForSelector("a[href]", { timeout: 20000 });

        const rawItems = (await page.evaluate(`
        (() => {
          const anchors = Array.from(document.querySelectorAll("a[href]"));
          const candidates = anchors.filter((a) => {
            const href = a.getAttribute("href") || "";
            return /-p\\d+(\\.html)?$/i.test(href);
          });

          const seen = new Set();
          const out = [];
          const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();

          for (const a of candidates) {
            const href = a.getAttribute("href") || "";
            if (!href || seen.has(href)) continue;
            seen.add(href);

            const card = a.closest("li, article, div") || a;
            const name = clean(
              card.querySelector("[data-qa-qualifier='product-name']")?.textContent
              || card.querySelector("[class*='name']")?.textContent
              || a.getAttribute("title")
              || a.querySelector("img")?.getAttribute("alt")
              || a.textContent
            );
            if (!name) continue;

            const priceText = clean(
              card.querySelector("[data-qa-qualifier='price-amount-current']")?.textContent
              || card.querySelector("[class*='price']")?.textContent
              || ""
            ) || null;

            const imageUrl =
              card.querySelector("img")?.getAttribute("src")
              || card.querySelector("img")?.getAttribute("data-src")
              || null;

            out.push({ name, priceText, imageUrl, productUrl: href });
          }
          return out;
        })()
        `)) as RawZaraItem[];
        console.log(`[zara] listing page ${pageNumber} extracted candidates=${rawItems.length}`);

        for (const raw of rawItems) {
          if (listingCandidates.size >= options.maxItems * 2) break;
          const productUrl = normalizeUrl(raw.productUrl, page.url());
          if (!isLikelyZaraProductUrl(productUrl)) continue;
          listingCandidates.set(productUrl, {
            ...raw,
            productUrl,
          });
        }

        await sleep(220 + Math.floor(Math.random() * 260));
      } catch (error) {
        const message = error instanceof Error ? error.message : "Unknown listing page failure";
        errors.push({
          page: pageNumber,
          url: target,
          message,
        });

        // Zara interstitials can detach the frame during long runs.
        // Recreate page and continue with next pagination step.
        try {
          if (!page.isClosed()) await page.close();
        } catch {
          // ignore close errors
        }
        page = await browser!.newPage();
        await setupPage(page);
      }
    }
    console.log(`[zara] listing phase done uniqueCandidates=${listingCandidates.size}`);

    if (listingCandidates.size > 0) {
      const queue = Array.from(listingCandidates.values());
      const concurrency = 8;
      let cursor = 0;
      let processed = 0;

      const worker = async () => {
        let detailsPage = await browser!.newPage();
        await setupPage(detailsPage);
        let consecutiveFailures = 0;
        try {
          while (cursor < queue.length && deduped.size < options.maxItems && Date.now() < deadlineMs) {
            const raw = queue[cursor];
            cursor += 1;
            processed += 1;
            if (processed % 5 === 0 || processed === queue.length) {
              console.log(`[zara] enrichment progress processed=${processed}/${queue.length} kept=${deduped.size}`);
            }

            try {
              const remainingMs = Math.max(0, deadlineMs - Date.now());
              if (remainingMs <= 0) break;

              // Fast path: plain HTTP parse (much faster than browser navigation).
              let enriched = await Promise.race<EnrichedZaraItem | null>([
                enrichZaraProductHttp(raw.productUrl),
                new Promise<null>((resolve) =>
                  setTimeout(resolve, Math.min(6000, remainingMs)),
                ),
              ]);

              // Browser fallback only if HTTP enrichment is empty.
              if (!enriched) {
                enriched = await Promise.race<EnrichedZaraItem | null>([
                  enrichZaraProduct(detailsPage, raw.productUrl),
                  new Promise<null>((resolve) =>
                    setTimeout(resolve, Math.min(7000, remainingMs)),
                  ),
                ]);
              }
              if (!enriched) {
                // Keep valid listing product even when deep enrichment fails.
                const fallbackName = (raw.name ?? "").trim();
                const fallbackImage = normalizeImageUrl(raw.imageUrl);
                const fallbackMoney = parseMoney(raw.priceText ?? "");
                if (fallbackName && !isPlaceholderImage(fallbackImage) && fallbackMoney.value != null) {
                  const partialCandidate: ScrapedProduct = {
                    source: "zara",
                    name: fallbackName,
                    brand: "Zara",
                    priceCurrent: fallbackMoney.value,
                    priceOriginal: null,
                    currency: fallbackMoney.currency ?? "RON",
                    imageUrl: fallbackImage,
                    productUrl: raw.productUrl,
                    description: null,
                    articleNumber: null,
                    color: null,
                    material: null,
                    fit: null,
                    style: null,
                    category: null,
                    attributes: {
                      enrichmentStatus: "partial",
                    },
                    scrapedAt: new Date().toISOString(),
                  };
                  const parsedPartial = ScrapedProductSchema.safeParse(partialCandidate);
                  if (parsedPartial.success && !deduped.has(parsedPartial.data.productUrl)) {
                    deduped.set(parsedPartial.data.productUrl, parsedPartial.data);
                  }
                  consecutiveFailures = 0;
                  continue;
                }

                errors.push({
                  page: 0,
                  url: raw.productUrl,
                  message: "Failed to enrich Zara product page",
                });
                consecutiveFailures += 1;
                if (consecutiveFailures >= 20) {
                  errors.push({
                    page: 0,
                    url: options.startUrl,
                    message: "Too many consecutive enrichment failures, stopping early",
                  });
                  break;
                }
                continue;
              }
              consecutiveFailures = 0;

              const finalName = (enriched.name ?? raw.name ?? "").trim();
              const finalImage = normalizeImageUrl(enriched.imageUrl ?? raw.imageUrl);
              const money = parseMoney(enriched.priceText ?? raw.priceText ?? "");

              // Recommendation-ready quality gate: keep only items with real image + real price.
              if (!finalName) continue;
              if (isPlaceholderImage(finalImage)) continue;
              if (money.value == null) continue;

              const candidate: ScrapedProduct = {
                source: "zara",
                name: finalName,
                brand: "Zara",
                priceCurrent: money.value,
                priceOriginal: null,
                currency: money.currency ?? "RON",
                imageUrl: finalImage,
                productUrl: raw.productUrl,
                description: enriched.description,
                articleNumber: enriched.articleNumber,
                color: enriched.color,
                material: enriched.material,
                fit: enriched.fit,
                style: enriched.style,
                category: enriched.category,
                attributes: {
                  ...enriched.attributes,
                  enrichmentStatus: "full",
                },
                scrapedAt: new Date().toISOString(),
              };
              const parsed = ScrapedProductSchema.safeParse(candidate);
              if (parsed.success && !deduped.has(parsed.data.productUrl)) {
                deduped.set(parsed.data.productUrl, parsed.data);
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : "Unknown enrichment error";
              errors.push({
                page: 0,
                url: raw.productUrl,
                message,
              });
              consecutiveFailures += 1;
              if (consecutiveFailures >= 20) {
                errors.push({
                  page: 0,
                  url: options.startUrl,
                  message: "Too many consecutive enrichment errors, stopping early",
                });
                break;
              }

              // If page got detached/closed, recreate it and continue.
              try {
                if (!detailsPage.isClosed()) await detailsPage.close();
              } catch {
                // ignore close errors
              }
              detailsPage = await browser!.newPage();
              await setupPage(detailsPage);
            }
          }
        } finally {
          try {
            if (!detailsPage.isClosed()) await detailsPage.close();
          } catch {
            // ignore close errors
          }
        }
      };

      const settled = await Promise.allSettled(Array.from({ length: concurrency }, () => worker()));
      for (const result of settled) {
        if (result.status === "rejected") {
          const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
          errors.push({
            page: 0,
            url: options.startUrl,
            message: `Zara enrichment worker failed: ${message}`,
          });
        }
      }
      console.log(`[zara] enrichment done kept=${deduped.size} totalCandidates=${queue.length}`);
    }
    if (Date.now() >= deadlineMs) {
      errors.push({
        page: 0,
        url: options.startUrl,
        message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown fatal Zara scrape error";
    errors.push({
      page: 0,
      url: options.startUrl,
      message: `Fatal Zara scrape error: ${message}`,
    });
    console.error(`[zara] fatal error: ${message}`);
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      // ignore browser close errors
    }
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "zara",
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
