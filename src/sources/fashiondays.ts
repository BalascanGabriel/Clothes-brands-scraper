import puppeteer, { Page } from "puppeteer";
import { gunzipSync } from "node:zlib";
import {
  ScrapeError,
  ScrapeResult,
  ScrapeStats,
  ScrapedProduct,
  ScrapedProductSchema,
} from "../types";

interface FashionDaysScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  headless: boolean;
}

interface RawProduct {
  name: string;
  brand: string | null;
  priceCurrentText: string | null;
  priceOriginalText: string | null;
  currency: string | null;
  imageUrl: string | null;
  productUrl: string;
}

interface BlockedState {
  looksBlocked: boolean;
  path: string;
  title: string;
}

interface SitemapProductSeed {
  productUrl: string;
  imageUrl: string | null;
  nameFromSitemap: string | null;
}

const REQUEST_TIMEOUT_MS = 12000;
const FALLBACK_MAX_INSPECTED_SEEDS = 600;
const FALLBACK_MAX_DURATION_MS = 90000;

function withPageParam(url: string, page: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set("page", String(page));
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
    // Handles formats like 1.234,56 or 1,234.56
    if (numberToken.lastIndexOf(",") > numberToken.lastIndexOf(".")) {
      normalizedNumber = numberToken.replace(/\./g, "").replace(",", ".");
    } else {
      normalizedNumber = numberToken.replace(/,/g, "");
    }
  } else if (hasComma) {
    const parts = numberToken.split(",");
    const decimal = parts[parts.length - 1];
    normalizedNumber = decimal.length <= 2
      ? `${parts.slice(0, -1).join("")}.${decimal}`
      : parts.join("");
  } else if (hasDot) {
    const parts = numberToken.split(".");
    const decimal = parts[parts.length - 1];
    normalizedNumber = decimal.length <= 2
      ? `${parts.slice(0, -1).join("")}.${decimal}`
      : parts.join("");
  }

  const value = Number.parseFloat(normalizedNumber);
  return { value: Number.isFinite(value) ? value : null, currency };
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

function isFashionDaysProductUrl(url: string): boolean {
  const parsed = new URL(url);
  if (!parsed.hostname.includes("fashiondays.ro")) return false;
  if (!parsed.pathname.startsWith("/p/")) return false;
  return /-p\d+(-\d+)?\/?$/.test(parsed.pathname);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractXmlTag(xml: string, tagName: string): string | null {
  const match = xml.match(new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i"));
  return match ? match[1].trim() : null;
}

function decodeEscapedSlashes(input: string): string {
  return input.replace(/\\\//g, "/");
}

function parseGtmProductDataFromHtml(html: string): {
  name: string | null;
  brand: string | null;
  priceCurrent: number | null;
  priceOriginal: number | null;
  currency: string | null;
  classification: string | null;
  productId: string | null;
  description: string | null;
} {
  const gtmMatch = html.match(/var\s+gtmProductData\s*=\s*(\{[\s\S]*?\});/);
  if (!gtmMatch) {
    return {
      name: null,
      brand: null,
      priceCurrent: null,
      priceOriginal: null,
      currency: null,
      classification: null,
      productId: null,
      description: null,
    };
  }

  try {
    const parsed = JSON.parse(decodeEscapedSlashes(gtmMatch[1])) as {
      product?: {
        name?: string;
        brandName?: string;
        price?: number;
        priceRRP?: number;
        classification?: string;
        productId?: number | string;
        productDescription?: string | number;
      };
    };
    const product = parsed.product ?? {};
    return {
      name: product.name ?? null,
      brand: product.brandName ?? null,
      priceCurrent: typeof product.price === "number" ? product.price : null,
      priceOriginal: typeof product.priceRRP === "number" ? product.priceRRP : null,
      currency: "RON",
      classification: product.classification ?? null,
      productId: product.productId != null ? String(product.productId) : null,
      description: product.productDescription != null ? String(product.productDescription) : null,
    };
  } catch {
    return {
      name: null,
      brand: null,
      priceCurrent: null,
      priceOriginal: null,
      currency: null,
      classification: null,
      productId: null,
      description: null,
    };
  }
}

function parseProductLdJsonFromHtml(html: string): {
  name: string | null;
  brand: string | null;
  priceCurrent: number | null;
  currency: string | null;
  description: string | null;
} {
  const scriptMatches = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi);

  for (const scriptMatch of scriptMatches) {
    const payload = scriptMatch[1]?.trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload) as {
        "@type"?: string;
        name?: string;
        brand?: { name?: string } | string;
        offers?: { price?: string | number; priceCurrency?: string };
      };
      if (parsed["@type"] !== "Product") continue;
      const rawPrice = parsed.offers?.price;
      const numericPrice = typeof rawPrice === "number"
        ? rawPrice
        : typeof rawPrice === "string"
          ? Number.parseFloat(rawPrice)
          : null;

      return {
        name: parsed.name ?? null,
        brand: typeof parsed.brand === "string" ? parsed.brand : parsed.brand?.name ?? null,
        priceCurrent: Number.isFinite(numericPrice ?? NaN) ? numericPrice : null,
        currency: parsed.offers?.priceCurrency ?? null,
        description: typeof (parsed as { description?: string }).description === "string"
          ? (parsed as { description?: string }).description ?? null
          : null,
      };
    } catch {
      // Keep looking at the next script.
    }
  }

  return {
    name: null,
    brand: null,
    priceCurrent: null,
    currency: null,
    description: null,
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
        "accept": "text/html,application/xml;q=0.9,*/*;q=0.8",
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

async function fetchSitemapXml(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      signal: controller.signal,
      headers: {
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
        "accept": "application/xml,text/xml;q=0.9,*/*;q=0.8",
      },
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`Sitemap request failed (${response.status}) for ${url}`);
  }

  const isGz = url.endsWith(".gz");
  if (!isGz) return response.text();

  const bytes = Buffer.from(await response.arrayBuffer());
  try {
    return gunzipSync(bytes).toString("utf8");
  } catch {
    return bytes.toString("utf8");
  }
}

function parseSitemapIndex(indexXml: string): string[] {
  const urls: string[] = [];
  const re = /<loc>(https:\/\/www\.fashiondays\.ro\/sitemap\/[^<]+)<\/loc>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(indexXml)) !== null) {
    const loc = match[1];
    if (loc.includes("_menu") || loc.includes("_bc")) continue;
    urls.push(loc);
  }
  return urls;
}

function inferAudienceToken(startUrl: string): "femei" | "barbati" | null {
  const lower = startUrl.toLowerCase();
  if (lower.includes("/femei") || lower.includes("-femei")) return "femei";
  if (lower.includes("/barbati") || lower.includes("-barbati")) return "barbati";
  return null;
}

function inferCategoryToken(startUrl: string): "APPAREL" | "FOOTWEAR" | "ACCESSORIES" | null {
  const lower = startUrl.toLowerCase();
  if (lower.includes("imbracaminte") || lower.includes("apparel")) return "APPAREL";
  if (lower.includes("incaltaminte") || lower.includes("shoes")) return "FOOTWEAR";
  if (lower.includes("accesorii") || lower.includes("accessories")) return "ACCESSORIES";
  return null;
}

function parseProductSeedsFromSitemap(xml: string): SitemapProductSeed[] {
  const seeds: SitemapProductSeed[] = [];
  const re = /<url>([\s\S]*?)<\/url>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    const node = match[1];
    const productUrl = extractXmlTag(node, "loc");
    if (!productUrl || !isFashionDaysProductUrl(productUrl)) continue;
    const imageUrl = extractXmlTag(node, "image:loc");
    const name = extractXmlTag(node, "image:title");
    seeds.push({
      productUrl: normalizeUrl(productUrl, "https://www.fashiondays.ro"),
      imageUrl: normalizeImageUrl(imageUrl),
      nameFromSitemap: name,
    });
  }
  return seeds;
}

async function scrapeFashionDaysViaSitemap(
  options: FashionDaysScrapeOptions,
  errors: ScrapeError[],
): Promise<ScrapedProduct[]> {
  const deduped = new Map<string, ScrapedProduct>();
  const indexUrl = "https://www.fashiondays.ro/sitemap/sitemap_ro.xml";
  const audienceToken = inferAudienceToken(options.startUrl);
  const categoryToken = inferCategoryToken(options.startUrl);
  const fallbackDeadline = Date.now() + FALLBACK_MAX_DURATION_MS;
  let inspectedSeeds = 0;

  let sitemapFiles: string[] = [];
  try {
    const indexXml = await fetchSitemapXml(indexUrl);
    sitemapFiles = parseSitemapIndex(indexXml).slice(0, Math.max(1, options.maxPages));
  } catch (error) {
    errors.push({
      page: 0,
      url: indexUrl,
      message: `Sitemap index fetch failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    });
    return [];
  }

  for (let i = 0; i < sitemapFiles.length; i += 1) {
    if (deduped.size >= options.maxItems) break;
    if (Date.now() > fallbackDeadline) {
      errors.push({
        page: i + 1,
        url: sitemapFiles[i],
        message: `Fallback timed out after ${FALLBACK_MAX_DURATION_MS}ms with ${deduped.size} collected product(s)`,
      });
      break;
    }
    const sitemapUrl = sitemapFiles[i];
    try {
      const sitemapXml = await fetchSitemapXml(sitemapUrl);
      const seeds = parseProductSeedsFromSitemap(sitemapXml);

      for (const seed of seeds) {
        if (deduped.size >= options.maxItems) break;
        if (inspectedSeeds >= FALLBACK_MAX_INSPECTED_SEEDS) {
          errors.push({
            page: i + 1,
            url: sitemapUrl,
            message: `Fallback inspection limit reached (${FALLBACK_MAX_INSPECTED_SEEDS} seeds), returning partial results`,
          });
          break;
        }
        if (Date.now() > fallbackDeadline) {
          errors.push({
            page: i + 1,
            url: sitemapUrl,
            message: `Fallback timed out after ${FALLBACK_MAX_DURATION_MS}ms with ${deduped.size} collected product(s)`,
          });
          break;
        }
        if (deduped.has(seed.productUrl)) continue;
        if (audienceToken && !seed.productUrl.toLowerCase().includes(`-${audienceToken}-`)) continue;

        inspectedSeeds += 1;

        let details: ReturnType<typeof parseGtmProductDataFromHtml> = {
          name: seed.nameFromSitemap,
          brand: null,
          priceCurrent: null,
          priceOriginal: null,
          currency: null,
          classification: null,
          productId: null,
          description: null,
        };

        try {
          const html = await fetchText(seed.productUrl);
          details = parseGtmProductDataFromHtml(html);
          if (details.description && /^\d+$/.test(details.description.trim())) {
            details.description = null;
          }
          if (!details.name || !details.brand || details.priceCurrent == null) {
            const ld = parseProductLdJsonFromHtml(html);
            details = {
              name: details.name ?? ld.name,
              brand: details.brand ?? ld.brand,
              priceCurrent: details.priceCurrent ?? ld.priceCurrent,
              priceOriginal: details.priceOriginal,
              currency: details.currency ?? ld.currency,
              classification: details.classification,
              productId: details.productId,
              description: details.description ?? ld.description,
            };
          }
        } catch (error) {
          errors.push({
            page: i + 1,
            url: seed.productUrl,
            message: `Product details fetch failed: ${error instanceof Error ? error.message : "Unknown error"}`,
          });
        }

        const candidate = {
          source: "fashiondays",
          name: (details.name ?? seed.nameFromSitemap ?? "").trim(),
          brand: details.brand ?? null,
          priceCurrent: details.priceCurrent,
          priceOriginal: details.priceOriginal,
          currency: details.currency,
          imageUrl: seed.imageUrl,
          productUrl: seed.productUrl,
          description: details.description,
          articleNumber: details.productId,
          color: null,
          material: null,
          fit: null,
          style: null,
          category: details.classification,
          attributes: details.classification ? { classification: details.classification } : {},
          scrapedAt: new Date().toISOString(),
        };

        if (categoryToken && details.classification && details.classification !== categoryToken) {
          continue;
        }

        const parsed = ScrapedProductSchema.safeParse(candidate);
        if (parsed.success) {
          deduped.set(parsed.data.productUrl, parsed.data);
        }
      }
    } catch (error) {
      errors.push({
        page: i + 1,
        url: sitemapUrl,
        message: `Sitemap file fetch failed: ${error instanceof Error ? error.message : "Unknown error"}`,
      });
    }
  }

  return Array.from(deduped.values());
}

async function setupPageFingerprint(page: Page): Promise<void> {
  await page.setViewport({ width: 1400, height: 920 });
  await page.setUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  );
  await page.setExtraHTTPHeaders({
    "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
    "upgrade-insecure-requests": "1",
  });

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
    Object.defineProperty(navigator, "languages", { get: () => ["ro-RO", "ro", "en-US", "en"] });
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
    Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
  });
}

async function detectBlockedState(page: Page): Promise<BlockedState> {
  return page.evaluate(() => {
    const title = document.title.toLowerCase();
    const text = (document.body?.innerText ?? "").toLowerCase();
    const path = window.location.pathname.toLowerCase();
    const looksBlocked =
      path === "/oops/" ||
      title.includes("oh nu") ||
      text.includes("captcha") ||
      text.includes("unusual traffic") ||
      text.includes("robot") ||
      text.includes("cloudflare");
    return { looksBlocked, path, title };
  });
}

async function acceptConsentIfVisible(page: Page): Promise<boolean> {
  const accepted = await page.evaluate(() => {
    const texts = [
      "accept",
      "accept all",
      "acceptă",
      "accepta",
      "de acord",
      "sunt de acord",
      "permite",
      "allow all",
    ];
    const candidates = Array.from(document.querySelectorAll("button, [role='button']"));
    for (const node of candidates) {
      const label = (node.textContent ?? "").trim().toLowerCase();
      if (label && texts.some((t) => label.includes(t))) {
        (node as HTMLElement).click();
        return true;
      }
    }
    return false;
  });

  if (accepted) {
    await sleep(800);
  }
  return accepted;
}

async function mimicHumanBrowsing(page: Page): Promise<void> {
  const viewport = page.viewport();
  const width = viewport?.width ?? 1400;
  const height = viewport?.height ?? 920;

  const x1 = Math.floor(width * (0.2 + Math.random() * 0.6));
  const y1 = Math.floor(height * (0.2 + Math.random() * 0.6));
  const x2 = Math.floor(width * (0.2 + Math.random() * 0.6));
  const y2 = Math.floor(height * (0.2 + Math.random() * 0.6));

  await page.mouse.move(x1, y1, { steps: 12 + Math.floor(Math.random() * 8) });
  await sleep(120 + Math.floor(Math.random() * 220));
  await page.mouse.move(x2, y2, { steps: 14 + Math.floor(Math.random() * 9) });
  await page.mouse.wheel({ deltaY: 200 + Math.floor(Math.random() * 260) });
  await sleep(180 + Math.floor(Math.random() * 260));
  await page.mouse.wheel({ deltaY: -(60 + Math.floor(Math.random() * 120)) });
}

async function navigateWithRetries(
  page: Page,
  targetUrl: string,
  maxAttempts: number,
): Promise<{ blocked: BlockedState | null }> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    await sleep(1000);
    await mimicHumanBrowsing(page);
    await acceptConsentIfVisible(page);
    await sleep(1000);

    const blockedState = await detectBlockedState(page);
    if (!blockedState.looksBlocked) {
      return { blocked: null };
    }

    if (attempt < maxAttempts) {
      // Warm the session and retry.
      await page.goto("https://www.fashiondays.ro/", {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      await acceptConsentIfVisible(page);
      await sleep(1200 * attempt);
    } else {
      return { blocked: blockedState };
    }
  }

  return { blocked: null };
}

export async function scrapeFashionDays(
  options: FashionDaysScrapeOptions,
): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ScrapedProduct>();
  const browser = await puppeteer.launch({
    headless: options.headless,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  let pagesVisited = 0;

  try {
    const page = await browser.newPage();
    await setupPageFingerprint(page);

    for (let pageNumber = 1; pageNumber <= options.maxPages; pageNumber += 1) {
      if (deduped.size >= options.maxItems) break;

      const targetUrl = pageNumber === 1 ? options.startUrl : withPageParam(options.startUrl, pageNumber);

      try {
        const { blocked } = await navigateWithRetries(page, targetUrl, 3);

        if (blocked) {
          errors.push({
            page: pageNumber,
            url: page.url(),
            message: `Blocked/redirected by target site (path: ${blocked.path}, title: ${blocked.title})`,
          });
          continue;
        }

        await page.waitForSelector("a[href*='/p/']", { timeout: 20000 });
        pagesVisited += 1;

        const rawProducts = (await page.evaluate(`
          (() => {
            const productAnchors = Array.from(document.querySelectorAll("a[href*='/p/']"));

            const cleanText = (value) => (value ?? "").replace(/\\s+/g, " ").trim();

            const firstText = (el, selectors) => {
              for (const sel of selectors) {
                const node = el.querySelector(sel);
                const text = cleanText(node?.textContent);
                if (text) return text;
              }
              return "";
            };

            const firstAttr = (el, selectors, attr) => {
              for (const sel of selectors) {
                const node = el.querySelector(sel);
                const value = node?.getAttribute(attr);
                if (value) return value;
              }
              return "";
            };

            const products = [];
            const seenHrefs = new Set();

            productAnchors.forEach((anchor) => {
              const href = anchor.getAttribute("href") ?? "";
              if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;
              if (seenHrefs.has(href)) return;
              seenHrefs.add(href);

              const card =
                anchor.closest("[data-testid*='product']") ||
                anchor.closest("[class*='product']") ||
                anchor.closest("article") ||
                anchor.closest("li") ||
                anchor;

              const name = firstText(card, [
                "[data-testid*='name']",
                "[class*='name']",
                "[class*='title']",
                "h1",
                "h2",
                "h3",
                "img[alt]",
                "a[title]",
                "a",
              ]);
              if (!name) return;

              const brand =
                firstText(card, ["[data-testid*='brand']", "[class*='brand']"]) || null;

              const currentPriceText = firstText(card, [
                "[data-testid*='price-current']",
                "[data-testid*='price']",
                "[class*='priceCurrent']",
                "[class*='price']",
              ]);

              const oldPriceText = firstText(card, [
                "[data-testid*='price-old']",
                "[class*='old-price']",
                "[class*='priceOld']",
                "s",
                "del",
              ]);

              let finalCurrentPriceText = currentPriceText || null;
              let finalOldPriceText = oldPriceText || null;

              if (!finalCurrentPriceText) {
                const blockText = cleanText(card.textContent);
                const matches = blockText.match(/\\d+[\\.,]\\d{2}\\s*(?:lei|ron|eur|usd|gbp|€|\\$|£)/gi) || [];
                if (matches.length > 0) finalCurrentPriceText = matches[0];
                if (matches.length > 1) finalOldPriceText = matches[1];
              }

              const imageUrl = firstAttr(card, ["img[src]"], "src")
                || firstAttr(card, ["img[data-src]"], "data-src")
                || firstAttr(anchor, ["img[src]"], "src")
                || firstAttr(anchor, ["img[data-src]"], "data-src")
                || null;

              products.push({
                name,
                brand,
                priceCurrentText: finalCurrentPriceText,
                priceOriginalText: finalOldPriceText,
                currency: null,
                imageUrl,
                productUrl: href,
              });
            });

            return products;
          })()
        `)) as RawProduct[];

        for (const raw of rawProducts) {
          if (deduped.size >= options.maxItems) break;
          const productUrl = normalizeUrl(raw.productUrl, page.url());
          if (!isFashionDaysProductUrl(productUrl)) continue;

          const current = parseMoney(raw.priceCurrentText ?? "");
          const original = parseMoney(raw.priceOriginalText ?? "");
          const currency = current.currency ?? original.currency;

          const candidate = {
            source: "fashiondays",
            name: raw.name.trim(),
            brand: raw.brand,
            priceCurrent: current.value,
            priceOriginal: original.value,
            currency,
            imageUrl: normalizeImageUrl(raw.imageUrl),
            productUrl,
            scrapedAt: new Date().toISOString(),
          };

          const parsed = ScrapedProductSchema.safeParse(candidate);
          if (parsed.success) {
            deduped.set(parsed.data.productUrl, parsed.data);
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 700));
      } catch (error) {
        errors.push({
          page: pageNumber,
          url: targetUrl,
          message: error instanceof Error ? error.message : "Unknown page error",
        });
      }
    }
  } finally {
    await browser.close();
  }

  const blockedErrors = errors.filter((e) => e.message.includes("Blocked/redirected by target site"));
  if (deduped.size === 0 && blockedErrors.length > 0) {
    const fallbackItems = await scrapeFashionDaysViaSitemap(options, errors);
    for (const item of fallbackItems) {
      if (deduped.size >= options.maxItems) break;
      deduped.set(item.productUrl, item);
    }
    if (fallbackItems.length > 0) {
      errors.push({
        page: 0,
        url: "https://www.fashiondays.ro/sitemap/sitemap_ro.xml",
        message: `Used sitemap fallback (${Math.max(1, options.maxPages)} sitemap file(s)) and recovered ${fallbackItems.length} products after browser blocking`,
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "fashiondays",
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
