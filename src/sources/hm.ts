import puppeteer, { Browser, Page } from "puppeteer";
import { ScrapeError, ScrapeResult, ScrapeStats, ScrapedProductSchema } from "../types";

interface HMScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
  headless: boolean;
}

interface HMListingProduct {
  productUrl: string;
  name: string | null;
  priceText: string | null;
  imageUrl: string | null;
}

interface HMProductDomDetails {
  name: string | null;
  brand: string | null;
  description: string | null;
  imageUrl: string | null;
  priceText: string | null;
  currency: string | null;
  color: string | null;
}

const REQUEST_TIMEOUT_MS = 12000;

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

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function withPageParam(url: string, page: number): string {
  const parsed = new URL(url);
  parsed.searchParams.set("page", String(page));
  return parsed.toString();
}

function parseMoney(raw: string): { value: number | null; currency: string | null } {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return { value: null, currency: null };

  const currencyMatch = cleaned.match(/(RON|EUR|USD|GBP|Lei|€|\$|£)/i);
  const currency = currencyMatch ? currencyMatch[0].toUpperCase().replace("LEI", "RON") : null;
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

function extractMetaContent(html: string, key: string): string | null {
  const propFirst = new RegExp(`<meta[^>]+property="${key}"[^>]+content="([^"]+)"`, "i");
  const contentFirst = new RegExp(`<meta[^>]+content="([^"]+)"[^>]+property="${key}"`, "i");
  const nameFirst = new RegExp(`<meta[^>]+name="${key}"[^>]+content="([^"]+)"`, "i");
  const match = html.match(propFirst) ?? html.match(contentFirst) ?? html.match(nameFirst);
  return match?.[1] ?? null;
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

async function setupPage(page: Page): Promise<void> {
  await page.setViewport({ width: 1400, height: 900 });
  await page.setUserAgent(
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  );
  await page.setExtraHTTPHeaders({
    "accept-language": "ro-RO,ro;q=0.9,en-US;q=0.8,en;q=0.7",
  });
  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });
}

async function fetchTextBrowser(page: Page, url: string): Promise<string> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 35000 });
  if (/\/produse\//i.test(url)) {
    try {
      await page.waitForFunction(
        () => document.querySelectorAll("a[href*='productpage.']").length > 0,
        { timeout: 10000 },
      );
    } catch {
      // continue with best effort
    }
    for (let i = 0; i < 4; i += 1) {
      await page.mouse.wheel({ deltaY: 1000 });
      await sleep(350);
    }
  }
  await sleep(900);
  return page.content();
}

function extractProductLinks(listingHtml: string, origin: string): string[] {
  const links = new Set<string>();
  const patterns = [
    /href="([^"]*productpage\.\d+\.html[^"]*)"/gi,
    /"url":"([^"]*productpage\.\d+\.html[^"]*)"/gi,
    /\\\/ro_ro\\\/productpage\.(\d+)\.html/gi,
    /https?:\/\/www2\.hm\.com\/ro_ro\/productpage\.\d+\.html/gi,
  ] as const;

  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(listingHtml)) !== null) {
      try {
        const rawCandidate = match[0].startsWith("http") ? match[0] : (match[1] ?? "");
        const raw = /^\d+$/.test(rawCandidate)
          ? `/ro_ro/productpage.${rawCandidate}.html`
          : rawCandidate;
        const unescaped = decodeHtmlEntities(raw).replace(/\\\//g, "/");
        const url = normalizeUrl(unescaped, origin);
        if (url.includes("/productpage.")) links.add(url);
      } catch {
        // ignore invalid URL
      }
    }
  }

  return Array.from(links);
}

async function extractProductLinksFromDom(page: Page, origin: string): Promise<string[]> {
  const hrefs = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll("a[href]"));
    return anchors
      .map((a) => (a as HTMLAnchorElement).getAttribute("href") ?? "")
      .filter((href) => /productpage\.\d+\.html/i.test(href));
  });

  const links = new Set<string>();
  for (const href of hrefs) {
    try {
      links.add(normalizeUrl(href, origin));
    } catch {
      // ignore invalid href
    }
  }
  return Array.from(links);
}

async function extractListingProductsFromDom(page: Page, origin: string): Promise<HMListingProduct[]> {
  const raw = await page.evaluate(() => {
    const anchors = Array.from(document.querySelectorAll("a[href*='productpage.']"));
    const out: Array<{ href: string; name: string | null; priceText: string | null; imageUrl: string | null }> = [];
    const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

    for (const a of anchors) {
      const href = (a as HTMLAnchorElement).getAttribute("href") ?? "";
      if (!/productpage\.\d+\.html/i.test(href)) continue;

      const card = a.closest("article, li, div") ?? a;
      const img = card.querySelector("img");
      const imgSrc = img?.getAttribute("src")
        ?? img?.getAttribute("data-src")
        ?? img?.getAttribute("data-altimage")
        ?? null;

      const name = clean(
        card.querySelector("h1, h2, h3, [class*='name'], [data-testid*='name'], [data-testid*='headline']")?.textContent
        ?? img?.getAttribute("alt")
        ?? (a as HTMLAnchorElement).getAttribute("title")
        ?? null,
      ) || null;

      const priceText = clean(
        card.querySelector("[class*='price'], [data-testid*='price']")?.textContent
        ?? null,
      ) || null;

      out.push({ href, name, priceText, imageUrl: imgSrc });
    }
    return out;
  });

  const dedup = new Map<string, HMListingProduct>();
  for (const item of raw) {
    try {
      const productUrl = normalizeUrl(item.href, origin);
      if (!dedup.has(productUrl)) {
        dedup.set(productUrl, {
          productUrl,
          name: item.name,
          priceText: item.priceText,
          imageUrl: item.imageUrl ? normalizeUrl(item.imageUrl, origin) : null,
        });
      }
    } catch {
      // ignore invalid URL
    }
  }
  return Array.from(dedup.values());
}

async function extractProductDetailsFromDom(page: Page, url: string, origin: string): Promise<HMProductDomDetails> {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 35000 });
  await sleep(700);

  const raw = await page.evaluate(() => {
    const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    const fromMeta = (property: string) =>
      document.querySelector(`meta[property="${property}"]`)?.getAttribute("content")
      ?? document.querySelector(`meta[name="${property}"]`)?.getAttribute("content")
      ?? null;

    const name = clean(
      document.querySelector("h1")?.textContent
      ?? document.querySelector("[data-testid*='name']")?.textContent
      ?? fromMeta("og:title")
      ?? "",
    ) || null;

    const priceText = clean(
      document.querySelector("[data-testid*='price']")?.textContent
      ?? document.querySelector("[class*='price']")?.textContent
      ?? "",
    ) || null;

    const imageUrl = fromMeta("og:image")
      ?? document.querySelector("img[src*='hm.com']")?.getAttribute("src")
      ?? document.querySelector("img[srcset*='hm.com']")?.getAttribute("src")
      ?? null;

    const description = clean(
      document.querySelector("[data-testid*='description']")?.textContent
      ?? fromMeta("og:description")
      ?? "",
    ) || null;

    const color = clean(
      document.querySelector("[data-testid*='color']")?.textContent
      ?? document.querySelector("[class*='color']")?.textContent
      ?? "",
    ) || null;

    const currency = fromMeta("product:price:currency")
      ?? (priceText?.match(/(RON|LEI|EUR|USD|GBP|€|\$|£)/i)?.[0] ?? null);

    const brand = "H&M";

    return { name, brand, description, imageUrl, priceText, currency, color };
  });

  return {
    name: raw.name,
    brand: raw.brand,
    description: raw.description,
    imageUrl: raw.imageUrl ? normalizeUrl(raw.imageUrl, origin) : null,
    priceText: raw.priceText,
    currency: raw.currency ? raw.currency.toUpperCase().replace("LEI", "RON") : null,
    color: raw.color,
  };
}

function parseProductDetails(html: string): {
  name: string | null;
  brand: string | null;
  description: string | null;
  imageUrl: string | null;
  priceCurrent: number | null;
  priceOriginal: number | null;
  currency: string | null;
  color: string | null;
} {
  const ogTitleRaw = extractMetaContent(html, "og:title");
  const ogImage = extractMetaContent(html, "og:image");
  const descriptionMeta = extractMetaContent(html, "og:description");
  const priceMeta = extractMetaContent(html, "product:price:amount") ?? extractMetaContent(html, "twitter:data1");
  const currencyMeta = extractMetaContent(html, "product:price:currency");

  let name = ogTitleRaw?.trim() ?? null;
  if (name) name = name.replace(/\s*\|\s*H&M.*$/i, "").trim();

  const priceParsed = parseMoney(priceMeta ?? "");

  // Try JSON-LD product block for richer details.
  let brand: string | null = null;
  let description: string | null = descriptionMeta ? decodeHtmlEntities(descriptionMeta.trim()) : null;
  let color: string | null = null;
  let imageUrl: string | null = ogImage ?? null;
  let priceCurrent = priceParsed.value;
  let currency = priceParsed.currency ?? currencyMeta ?? null;

  const productNodes: Array<Record<string, unknown>> = [];
  const collectProductNodes = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) collectProductNodes(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    const type = obj["@type"];
    if (
      typeof type === "string" && /product/i.test(type)
      || Array.isArray(type) && type.some((t) => typeof t === "string" && /product/i.test(t))
    ) {
      productNodes.push(obj);
    }
    if (obj["@graph"]) collectProductNodes(obj["@graph"]);
    for (const value of Object.values(obj)) {
      if (value && typeof value === "object") collectProductNodes(value);
    }
  };

  const scripts = html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/gi);
  for (const script of scripts) {
    const payload = script[1]?.trim();
    if (!payload) continue;
    try {
      const parsed = JSON.parse(payload) as unknown;
      collectProductNodes(parsed);
    } catch {
      // continue to next script
    }
  }

  for (const node of productNodes) {
    const nodeName = typeof node.name === "string" ? node.name : null;
    const nodeDesc = typeof node.description === "string" ? node.description : null;
    const nodeColor = typeof node.color === "string" ? node.color : null;
    const nodeImage = typeof node.image === "string"
      ? node.image
      : Array.isArray(node.image) && typeof node.image[0] === "string"
        ? String(node.image[0])
        : null;
    const nodeBrand = typeof node.brand === "string"
      ? node.brand
      : (node.brand && typeof node.brand === "object" && typeof (node.brand as { name?: unknown }).name === "string"
          ? String((node.brand as { name?: unknown }).name)
          : null);
    const offers = node.offers;
    const offerObj = Array.isArray(offers) ? offers[0] : offers;
    const offerPriceRaw = offerObj && typeof offerObj === "object" ? (offerObj as { price?: unknown }).price : null;
    const offerCurrency = offerObj && typeof offerObj === "object" ? (offerObj as { priceCurrency?: unknown }).priceCurrency : null;
    const offerPrice = typeof offerPriceRaw === "number"
      ? offerPriceRaw
      : typeof offerPriceRaw === "string"
        ? Number.parseFloat(offerPriceRaw)
        : null;

    if (!name && nodeName) name = nodeName.trim();
    if (!description && nodeDesc) description = nodeDesc.trim();
    if (!color && nodeColor) color = nodeColor.trim();
    if (!imageUrl && nodeImage) imageUrl = nodeImage.trim();
    if (!brand && nodeBrand) brand = nodeBrand;
    if (priceCurrent == null && Number.isFinite(offerPrice ?? NaN)) priceCurrent = offerPrice ?? null;
    if (!currency && typeof offerCurrency === "string") currency = offerCurrency;
  }

  // Fallback price extraction from embedded state.
  if (priceCurrent == null) {
    const statePriceMatch = html.match(/"price"\s*:\s*"(\d+[.,]\d{1,2})"/i)
      ?? html.match(/"value"\s*:\s*(\d+[.,]?\d*)\s*,\s*"currency"\s*:\s*"([A-Z]{3})"/i)
      ?? html.match(/"whitePrice"\s*:\s*\{\s*"value"\s*:\s*(\d+[.,]?\d*)/i);
    if (statePriceMatch) {
      const parsed = parseMoney(statePriceMatch[0]);
      if (parsed.value != null) priceCurrent = parsed.value;
      if (!currency && parsed.currency) currency = parsed.currency;
    }
  }

  if (!brand) {
    const brandMatch = html.match(/"brandName"\s*:\s*"([^"]+)"/i);
    if (brandMatch) brand = decodeHtmlEntities(brandMatch[1]);
  }

  if (!currency) {
    const currencyMatch = html.match(/"currency"\s*:\s*"([A-Z]{3})"/i);
    if (currencyMatch) currency = currencyMatch[1];
  }

  return {
    name,
    brand,
    description: description ? decodeHtmlEntities(description) : null,
    imageUrl: imageUrl ? decodeHtmlEntities(imageUrl) : null,
    priceCurrent,
    priceOriginal: null,
    currency: currency?.replace("LEI", "RON") ?? null,
    color,
  };
}

function articleNumberFromUrl(url: string): string | null {
  const match = url.match(/productpage\.(\d+)\.html/i);
  return match?.[1] ?? null;
}

export async function scrapeHm(options: HMScrapeOptions): Promise<ScrapeResult> {
  const startedAt = new Date().toISOString();
  const deadlineMs = Date.now() + options.maxDurationMs;
  const errors: ScrapeError[] = [];
  const deduped = new Map<string, ReturnType<typeof ScrapedProductSchema.parse>>();
  let pagesVisited = 0;

  const startOrigin = new URL(options.startUrl).origin;
  const queue: string[] = [];
  const seenUrls = new Set<string>();
  const listingData = new Map<string, HMListingProduct>();
  let browser: Browser | null = null;
  let browserPage: Page | null = null;

  const getHtml = async (url: string): Promise<string> => {
    try {
      return await fetchText(url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("(403)")) {
        throw error;
      }

      if (!browser) {
        browser = await puppeteer.launch({
          headless: options.headless,
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        });
      }
      if (!browserPage || browserPage.isClosed()) {
        browserPage = await browser.newPage();
        await setupPage(browserPage);
      }
      return fetchTextBrowser(browserPage, url);
    }
  };

  try {
    for (let page = 1; page <= options.maxPages; page += 1) {
      if (Date.now() >= deadlineMs) break;
      if (deduped.size >= options.maxItems) break;

      const target = page === 1 ? options.startUrl : withPageParam(options.startUrl, page);
      try {
        const html = await getHtml(target);
        pagesVisited += 1;
        let links = extractProductLinks(html, startOrigin);
        const pageForDom: Page | null = browserPage;
        if (links.length === 0 && pageForDom) {
          try {
            const domLinks = await extractProductLinksFromDom(pageForDom, startOrigin);
            if (domLinks.length > 0) {
              links = domLinks;
            }
          } catch {
            // keep regex links if DOM extraction fails
          }
        }
        if (page === 1) {
          console.log(`[hm] listing sample links extracted=${links.length}`);
        }
        if (pageForDom) {
          try {
            const cards = await extractListingProductsFromDom(pageForDom, startOrigin);
            for (const card of cards) {
              listingData.set(card.productUrl, card);
              if (!seenUrls.has(card.productUrl)) {
                seenUrls.add(card.productUrl);
                queue.push(card.productUrl);
              }
            }
            if (page === 1) {
              console.log(`[hm] listing sample cards extracted=${cards.length}`);
            }
          } catch {
            // ignore DOM listing extraction failures
          }
        }
        for (const link of links) {
          if (!seenUrls.has(link)) {
            seenUrls.add(link);
            queue.push(link);
          }
        }
        await sleep(200);
      } catch (error) {
        errors.push({
          page,
          url: target,
          message: error instanceof Error ? error.message : "Failed to load HM listing page",
        });
      }
    }

    if (queue.length === 0 && pagesVisited > 0) {
      errors.push({
        page: 0,
        url: options.startUrl,
        message: "No HM product links extracted from listing pages (likely markup/anti-bot change)",
      });
    }

    console.log(`[hm] total listing candidates=${queue.length}`);
    for (let i = 0; i < queue.length; i += 1) {
      if (Date.now() >= deadlineMs) {
        errors.push({
          page: 0,
          url: options.startUrl,
          message: `Stopped by maxDurationMs=${options.maxDurationMs}`,
        });
        break;
      }
      if (deduped.size >= options.maxItems) break;

      const productUrl = queue[i];
      try {
        const html = await getHtml(productUrl);
        const details = parseProductDetails(html);
        const listing = listingData.get(productUrl);
        const listingPrice = parseMoney(listing?.priceText ?? "");
        let finalName = details.name ?? listing?.name ?? null;
        let finalImage = details.imageUrl ?? listing?.imageUrl ?? null;
        let finalPrice = details.priceCurrent ?? listingPrice.value;
        let finalCurrency = details.currency ?? listingPrice.currency ?? "RON";
        let finalDescription = details.description;
        let finalBrand = details.brand ?? "H&M";
        let finalColor = details.color;

        if (!finalName || !finalImage || finalPrice == null) {
          if (!browser) {
            browser = await puppeteer.launch({
              headless: options.headless,
              args: ["--no-sandbox", "--disable-setuid-sandbox"],
            });
          }
          if (!browserPage || browserPage.isClosed()) {
            browserPage = await browser.newPage();
            await setupPage(browserPage);
          }
          try {
            const dom = await extractProductDetailsFromDom(browserPage, productUrl, startOrigin);
            const domPrice = parseMoney(dom.priceText ?? "");
            finalName = finalName ?? dom.name;
            finalImage = finalImage ?? dom.imageUrl;
            finalPrice = finalPrice ?? domPrice.value;
            finalCurrency = finalCurrency ?? dom.currency ?? domPrice.currency ?? "RON";
            finalDescription = finalDescription ?? dom.description;
            finalBrand = finalBrand ?? dom.brand ?? "H&M";
            finalColor = finalColor ?? dom.color;
          } catch {
            // continue with available fields from listing/html
          }
        }

        if (!finalName || !finalImage || finalPrice == null) {
          if (errors.length < 25) {
            errors.push({
              page: 0,
              url: productUrl,
              message: "HM product page parsed but missing required fields (name/image/price)",
            });
          }
          continue;
        }

        // Drop marketing/editorial pages that match productpage URLs but are not real PDPs.
        if (/\/content\/dam\/global_campaigns\//i.test(finalImage)) {
          if (errors.length < 25) {
            errors.push({
              page: 0,
              url: productUrl,
              message: "HM candidate rejected as non-product campaign page",
            });
          }
          continue;
        }

        const candidate = {
          source: "hm",
          name: finalName,
          brand: finalBrand,
          priceCurrent: finalPrice,
          priceOriginal: details.priceOriginal,
          currency: finalCurrency,
          imageUrl: finalImage,
          productUrl,
          description: finalDescription,
          articleNumber: articleNumberFromUrl(productUrl),
          color: finalColor,
          material: null,
          fit: null,
          style: null,
          category: null,
          attributes: {},
          scrapedAt: new Date().toISOString(),
        };
        const parsed = ScrapedProductSchema.safeParse(candidate);
        if (parsed.success) deduped.set(parsed.data.productUrl, parsed.data);
        await sleep(140);
      } catch (error) {
        errors.push({
          page: 0,
          url: productUrl,
          message: error instanceof Error ? error.message : "Failed to load HM product page",
        });
      }
    }
  } finally {
    try {
      if (browser) await browser.close();
    } catch {
      // ignore
    }
  }

  const finishedAt = new Date().toISOString();
  const stats: ScrapeStats = {
    source: "hm",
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
