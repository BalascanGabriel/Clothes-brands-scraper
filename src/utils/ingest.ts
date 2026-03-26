import crypto from "node:crypto";
import { ScrapedProduct } from "../types";

interface IngestProductInput {
  externalId: string;
  store: string;
  name: string;
  brand: string;
  description?: string;
  category: string;
  gender: "womens" | "mens" | "unisex";
  priceAmount: number;
  priceCurrency?: string;
  availableSizes: string[];
  colors: string[];
  tags: string[];
  traits?: Record<string, string>;
  imageUrls: string[];
  productUrl: string;
  inStock?: boolean;
}

interface IngestBatchResponse {
  inserted: number;
  updated: number;
  total: number;
}

export interface IngestSummary {
  status: "ok" | "skipped" | "failed";
  reason?: string;
  sentProducts: number;
  acceptedProducts: number;
  batches: number;
  inserted: number;
  updated: number;
  total: number;
}

const MAX_BATCH_SIZE = 100;
const MAX_RETRIES = 3;

function toStoreName(source: string): string {
  if (source === "fashiondays") return "fashiondays";
  if (source === "aboutyou") return "aboutyou";
  if (source === "zara") return "zara";
  if (source === "hm") return "hm";
  if (source === "bigotti") return "bigotti";
  if (source === "otter") return "otter";
  if (source === "sinsay") return "sinsay";
  if (source === "mohito") return "mohito";
  if (source === "reserved") return "reserved";
  if (source === "housebrand") return "housebrand";
  if (source === "cropp") return "cropp";
  if (source === "footshop") return "footshop";
  if (source === "hervis") return "hervis";
  if (source === "sneakerindustry") return "sneakerindustry";
  if (source === "farfetch") return "farfetch";
  return source;
}

function normalizeCategory(product: ScrapedProduct): string {
  const raw = (product.category ?? product.style ?? "").toLowerCase();
  const name = product.name.toLowerCase();
  const text = `${raw} ${name}`;

  if (/(rochie|dress)/.test(text)) return "DRESS";
  if (/(pantof|shoe|sandale|sneaker|tenisi|boots|ghete|papuci)/.test(text)) return "SHOES";
  if (/(tricou|top|shirt|bluz|sweat|hanorac|pulover|jachet)/.test(text)) return "TOPS";
  if (/(jean|blugi|pantaloni|pants|trousers|cargo|leggings)/.test(text)) return "BOTTOMS";
  if (/(geaca|coat|jacket|palto|trench)/.test(text)) return "OUTERWEAR";
  if (/(ceas|ochelari|sosete|bag|geanta|accesor|belt|jewel|cercei|colier)/.test(text)) return "ACCESSORIES";
  return "TOPS";
}

function inferGender(product: ScrapedProduct): "womens" | "mens" | "unisex" {
  const text = `${product.productUrl} ${product.name} ${product.description ?? ""}`.toLowerCase();
  if (/(unisex)/.test(text)) return "unisex";
  if (/(barbati|men|mens|bărbați|bărbaţi)/.test(text)) return "mens";
  return "womens";
}

function inferColor(product: ScrapedProduct): string[] {
  if (product.color) return [product.color.toLowerCase()];
  const match = product.name.match(/\s+-\s+([^|]+)$/);
  if (!match) return [];
  return [match[1].trim().toLowerCase()];
}

function inferTags(product: ScrapedProduct): string[] {
  const tags = new Set<string>();
  const style = product.style?.trim();
  const material = product.material?.trim();
  const category = product.category?.trim();
  if (style) tags.add(style.toLowerCase());
  if (material) tags.add(material.toLowerCase());
  if (category) tags.add(category.toLowerCase());
  return Array.from(tags).slice(0, 20);
}

function toExternalId(product: ScrapedProduct): string {
  if (product.articleNumber) return `${toStoreName(product.source)}:${product.articleNumber}`;
  const idMatch = product.productUrl.match(/-p(\d+)(?:[.-]|$)/i);
  if (idMatch) return `${toStoreName(product.source)}:${idMatch[1]}`;
  const hash = crypto.createHash("sha1").update(product.productUrl).digest("hex").slice(0, 20);
  return `${toStoreName(product.source)}:${hash}`;
}

function toIngestProduct(product: ScrapedProduct): IngestProductInput | null {
  if (!product.priceCurrent || !Number.isFinite(product.priceCurrent)) return null;
  if (!product.imageUrl || !product.imageUrl.startsWith("https://")) return null;

  const priceAmount = Math.round(product.priceCurrent * 100);
  if (!Number.isFinite(priceAmount) || priceAmount <= 0) return null;

  const traits: Record<string, string> = {};
  if (product.material) traits.material = product.material;
  if (product.fit) traits.fit = product.fit;
  if (product.style) traits.style = product.style;
  if (product.color) traits.color = product.color;
  if (product.articleNumber) traits.articleNumber = product.articleNumber;
  if (product.attributes) {
    for (const [key, value] of Object.entries(product.attributes)) {
      if (value) traits[key] = value;
    }
  }

  return {
    externalId: toExternalId(product),
    store: toStoreName(product.source),
    name: product.name,
    brand: product.brand ?? toStoreName(product.source),
    description: product.description ?? undefined,
    category: normalizeCategory(product),
    gender: inferGender(product),
    priceAmount,
    priceCurrency: (product.currency ?? "EUR").replace("LEI", "RON"),
    availableSizes: [],
    colors: inferColor(product),
    tags: inferTags(product),
    traits: Object.keys(traits).length > 0 ? traits : undefined,
    imageUrls: [product.imageUrl],
    productUrl: product.productUrl,
    inStock: true,
  };
}

async function postIngestBatch(baseUrl: string, apiKey: string, products: IngestProductInput[]): Promise<IngestBatchResponse> {
  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/products/ingest`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey,
    },
    body: JSON.stringify({ products }),
  });

  const rawText = await res.text();
  let data: unknown = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = rawText;
  }

  if (!res.ok) {
    const errMsg = typeof data === "object" && data && "error" in data
      ? String((data as { error: unknown }).error)
      : `${res.status} ${res.statusText}`;
    throw new Error(`Ingest API error: ${errMsg}`);
  }

  const parsed = data as Partial<IngestBatchResponse>;
  return {
    inserted: Number(parsed.inserted ?? 0),
    updated: Number(parsed.updated ?? 0),
    total: Number(parsed.total ?? products.length),
  };
}

async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const waitMs = 400 * attempt * attempt;
      console.warn(`[ingest] retry ${attempt}/${MAX_RETRIES} for ${label}: ${error instanceof Error ? error.message : String(error)}`);
      if (attempt < MAX_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Unknown ingest failure for ${label}`);
}

export async function ingestProducts(products: ScrapedProduct[]): Promise<IngestSummary> {
  const ingestEnabled = process.env.INGEST_ENABLED === "true";
  if (!ingestEnabled) {
    return {
      status: "skipped",
      reason: "Ingestion disabled (set INGEST_ENABLED=true to enable)",
      sentProducts: products.length,
      acceptedProducts: 0,
      batches: 0,
      inserted: 0,
      updated: 0,
      total: 0,
    };
  }

  const baseUrl = process.env.INGEST_API_BASE_URL?.trim();
  const apiKey = process.env.INGEST_API_KEY?.trim();

  if (!baseUrl || !apiKey) {
    return {
      status: "skipped",
      reason: "INGEST_API_BASE_URL or INGEST_API_KEY missing",
      sentProducts: products.length,
      acceptedProducts: 0,
      batches: 0,
      inserted: 0,
      updated: 0,
      total: 0,
    };
  }

  const accepted = products.map(toIngestProduct).filter((p): p is IngestProductInput => p !== null);
  if (accepted.length === 0) {
    return {
      status: "skipped",
      reason: "No products passed ingest quality filters",
      sentProducts: products.length,
      acceptedProducts: 0,
      batches: 0,
      inserted: 0,
      updated: 0,
      total: 0,
    };
  }

  let inserted = 0;
  let updated = 0;
  let total = 0;
  let batches = 0;

  try {
    for (let i = 0; i < accepted.length; i += MAX_BATCH_SIZE) {
      const batch = accepted.slice(i, i + MAX_BATCH_SIZE);
      const batchIndex = Math.floor(i / MAX_BATCH_SIZE) + 1;
      console.log(`[ingest] batch ${batchIndex} sending ${batch.length} products`);
      const result = await withRetry(
        () => postIngestBatch(baseUrl, apiKey, batch),
        `batch-${batchIndex}`,
      );
      batches += 1;
      inserted += result.inserted;
      updated += result.updated;
      total += result.total;
      console.log(`[ingest] batch ${batchIndex} done inserted=${result.inserted} updated=${result.updated} total=${result.total}`);
    }

    return {
      status: "ok",
      sentProducts: products.length,
      acceptedProducts: accepted.length,
      batches,
      inserted,
      updated,
      total,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`[ingest] failed: ${reason}`);
    return {
      status: "failed",
      reason,
      sentProducts: products.length,
      acceptedProducts: accepted.length,
      batches,
      inserted,
      updated,
      total,
    };
  }
}
