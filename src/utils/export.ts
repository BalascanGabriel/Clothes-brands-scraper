import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DroppedProduct, ScrapeError, ScrapedProduct, ScrapeStats } from "../types";

interface ExportResult {
  filePath: string;
  fileName: string;
}

interface ExportOptions {
  outputDir: string;
  source: string;
  stats: ScrapeStats;
  items: ScrapedProduct[];
  errors: ScrapeError[];
  dropped?: DroppedProduct[];
}

interface FieldCoverageEntry {
  present: number;
  missing: number;
  coveragePct: number;
}

interface QualityReport {
  totalItems: number;
  recommendationReadyCount: number;
  detailRichCount: number;
  detailRichPct: number;
  fieldCoverage: Record<string, FieldCoverageEntry>;
  topMissingFields: Array<{ field: string; missing: number; missingPct: number }>;
  errorSummary: Array<{ type: string; count: number }>;
}

function hasText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function hasPositiveNumber(value: number | null | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasHttpsUrl(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith("https://");
}

function toPct(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.round((part / whole) * 10000) / 100;
}

function normalizeErrorType(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("403") || lower.includes("forbidden")) return "http_403";
  if (lower.includes("400")) return "http_400";
  if (lower.includes("404")) return "http_404";
  if (lower.includes("429") || lower.includes("rate limit")) return "http_429";
  if (lower.includes("blocked") || lower.includes("cloudflare") || lower.includes("access denied")) return "blocked";
  if (lower.includes("timeout") || lower.includes("timed out")) return "timeout";
  if (lower.includes("missing required fields")) return "missing_required_fields";
  if (lower.includes("failed to parse")) return "parse_failure";
  if (lower.includes("stopped by maxdurationms")) return "max_duration";
  if (lower.includes("request failed")) return "request_failed";
  return "other";
}

function buildQualityReport(items: ScrapedProduct[], errors: ScrapeError[]): QualityReport {
  const total = items.length;

  const counters = {
    name: 0,
    brand: 0,
    priceCurrent: 0,
    currency: 0,
    imageUrl: 0,
    description: 0,
    articleNumber: 0,
    color: 0,
    material: 0,
    fit: 0,
    style: 0,
    category: 0,
    attributes: 0,
  };

  let recommendationReadyCount = 0;
  let detailRichCount = 0;

  // TODO: use zod for validation
  for (const item of items) {
    if (hasText(item.name)) counters.name += 1;
    if (hasText(item.brand)) counters.brand += 1;
    if (hasPositiveNumber(item.priceCurrent)) counters.priceCurrent += 1;
    if (hasText(item.currency)) counters.currency += 1;
    if (hasHttpsUrl(item.imageUrl)) counters.imageUrl += 1;
    if (hasText(item.description)) counters.description += 1;
    if (hasText(item.articleNumber)) counters.articleNumber += 1;
    if (hasText(item.color)) counters.color += 1;
    if (hasText(item.material)) counters.material += 1;
    if (hasText(item.fit)) counters.fit += 1;
    if (hasText(item.style)) counters.style += 1;
    if (hasText(item.category)) counters.category += 1;
    if (item.attributes && Object.keys(item.attributes).length > 0) counters.attributes += 1;

    const isRecommendationReady = hasText(item.name)
      && hasText(item.brand)
      && hasPositiveNumber(item.priceCurrent)
      && hasHttpsUrl(item.imageUrl)
      && hasText(item.description)
      && hasText(item.color)
      && hasText(item.material);
    if (isRecommendationReady) recommendationReadyCount += 1;

    const detailSignals = [
      hasText(item.description),
      hasText(item.articleNumber),
      hasText(item.color),
      hasText(item.material),
      item.attributes && Object.keys(item.attributes).length >= 5,
    ].filter(Boolean).length;
    if (detailSignals >= 3) detailRichCount += 1;
  }

  const fieldCoverage: Record<string, FieldCoverageEntry> = {};
  for (const [field, present] of Object.entries(counters)) {
    const missing = Math.max(0, total - present);
    fieldCoverage[field] = {
      present,
      missing,
      coveragePct: toPct(present, total),
    };
  }

  const topMissingFields = Object.entries(fieldCoverage)
    .map(([field, data]) => ({
      field,
      missing: data.missing,
      missingPct: toPct(data.missing, total),
    }))
    .sort((a, b) => b.missing - a.missing)
    .slice(0, 8);

  const errorBuckets = new Map<string, number>();
  for (const err of errors) {
    const type = normalizeErrorType(err.message);
    errorBuckets.set(type, (errorBuckets.get(type) ?? 0) + 1);
  }
  const errorSummary = Array.from(errorBuckets.entries())
    .map(([type, count]) => ({ type, count }))
    .sort((a, b) => b.count - a.count);

  return {
    totalItems: total,
    recommendationReadyCount,
    detailRichCount,
    detailRichPct: toPct(detailRichCount, total),
    fieldCoverage,
    topMissingFields,
    errorSummary,
  };
}

function buildDroppedSummary(dropped: DroppedProduct[]): Array<{ reason: string; count: number }> {
  const byReason = new Map<string, number>();
  for (const entry of dropped) {
    const key = entry.reason || "unknown";
    byReason.set(key, (byReason.get(key) ?? 0) + 1);
  }
  return Array.from(byReason.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);
}

export async function exportScrapeToJson(options: ExportOptions): Promise<ExportResult> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `${options.source}-${timestamp}.json`;
  const absoluteOutputDir = path.resolve(process.cwd(), options.outputDir);
  const filePath = path.join(absoluteOutputDir, fileName);

  await mkdir(absoluteOutputDir, { recursive: true });

  const dropped = options.dropped ?? [];
  const payload = {
    meta: {
      source: options.source,
      exportedAt: new Date().toISOString(),
      outputDir: absoluteOutputDir,
      stats: options.stats,
      itemCount: options.items.length,
      errorCount: options.errors.length,
      droppedCount: dropped.length,
      droppedSummary: buildDroppedSummary(dropped),
      qualityReport: buildQualityReport(options.items, options.errors),
    },
    errors: options.errors,
    dropped,
    items: options.items,
  };

  await writeFile(filePath, JSON.stringify(payload, null, 2), "utf8");

  return { filePath, fileName };
}
