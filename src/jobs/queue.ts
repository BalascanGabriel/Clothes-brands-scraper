import crypto from "node:crypto";
import { scrapeAboutYou } from "../sources/aboutyou";
import { scrapeBigotti } from "../sources/bigotti";
import { scrapeCropp } from "../sources/cropp";
import { scrapeFashionDays } from "../sources/fashiondays";
import { scrapeFootshop } from "../sources/footshop";
import { scrapeHm } from "../sources/hm";
import { scrapeHervis } from "../sources/hervis";
import { scrapeHousebrand } from "../sources/housebrand";
import { scrapeMohito } from "../sources/mohito";
import { scrapeOtter } from "../sources/otter";
import { scrapeSneakerIndustry } from "../sources/sneakerindustry";
import { scrapeFarfetch } from "../sources/farfetch";
import { scrapeReserved } from "../sources/reserved";
import { scrapeSinsay } from "../sources/sinsay";
import { scrapeZara } from "../sources/zara";
import { ScrapeJobRequest, ScrapeResult, ScrapeSource } from "../types";
import { exportScrapeToJson } from "../utils/export";
import { ingestProducts, IngestSummary } from "../utils/ingest";
import { withVestimentaryFilter } from "../utils/vestimentary";

type JobState = "queued" | "running" | "completed" | "failed";

interface JobProgress {
  phase: "queued" | "scraping" | "ingesting" | "done" | "failed";
}

interface JobOutput {
  result: ScrapeResult;
  ingest: IngestSummary;
  export: { enabled: boolean; filePath: string | null };
  quality?: {
    total: number;
    withPrice: number;
    withRealImage: number;
    recommendationReady: number;
  };
}

export interface ScrapeJobRecord {
  id: string;
  source: ScrapeSource;
  input: ScrapeJobRequest;
  state: JobState;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  progress: JobProgress;
  output: JobOutput | null;
  error: string | null;
}

const jobs = new Map<string, ScrapeJobRecord>();
const pending: string[] = [];
const concurrency = Math.max(1, Number(process.env.SCRAPER_JOB_CONCURRENCY ?? 1));
let running = 0;

async function runScrape(source: ScrapeSource, input: ScrapeJobRequest): Promise<ScrapeResult> {
  if (source === "fashiondays") {
    return scrapeFashionDays({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      headless: input.headless,
    });
  }
  if (source === "aboutyou") {
    return scrapeAboutYou({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
    });
  }
  if (source === "zara") {
    return scrapeZara({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
      headless: input.headless,
    });
  }
  if (source === "bigotti") {
    return scrapeBigotti({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "otter") {
    return scrapeOtter({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "sinsay") {
    return scrapeSinsay({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "mohito") {
    return scrapeMohito({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "reserved") {
    return scrapeReserved({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "housebrand") {
    return scrapeHousebrand({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "cropp") {
    return scrapeCropp({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "footshop") {
    return scrapeFootshop({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "hervis") {
    return scrapeHervis({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "sneakerindustry") {
    return scrapeSneakerIndustry({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  if (source === "farfetch") {
    return scrapeFarfetch({
      startUrl: input.startUrl,
      maxPages: input.maxPages,
      maxItems: input.maxItems,
      maxDurationMs: input.maxDurationMs,
    });
  }
  return scrapeHm({
    startUrl: input.startUrl,
    maxPages: input.maxPages,
    maxItems: input.maxItems,
    maxDurationMs: input.maxDurationMs,
    headless: input.headless,
  });
}

function zaraQuality(result: ScrapeResult): JobOutput["quality"] {
  return {
    total: result.items.length,
    withPrice: result.items.filter((i) => i.priceCurrent != null).length,
    withRealImage: result.items.filter((i) => i.imageUrl && !i.imageUrl.includes("transparent-background")).length,
    recommendationReady: result.items.filter((i) => i.priceCurrent != null && i.imageUrl && !i.imageUrl.includes("transparent-background")).length,
  };
}

async function processOne(id: string): Promise<void> {
  const job = jobs.get(id);
  if (!job) return;

  job.state = "running";
  job.startedAt = new Date().toISOString();
  job.progress.phase = "scraping";
  console.log(`[job:${job.id}] started source=${job.source} maxPages=${job.input.maxPages} maxItems=${job.input.maxItems}`);

  try {
    const rawResult = await runScrape(job.source, job.input);
    const result = withVestimentaryFilter(rawResult);
    job.progress.phase = "ingesting";
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (job.input.exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir: job.input.outputDir,
        source: job.source,
        stats: result.stats,
        items: result.items,
        errors: result.errors,
        dropped: result.dropped,
      });
      exportFilePath = exported.filePath;
    }

    job.output = {
      result,
      ingest,
      export: {
        enabled: job.input.exportToFile,
        filePath: exportFilePath,
      },
      quality: job.source === "zara" ? zaraQuality(result) : undefined,
    };
    job.state = "completed";
    job.progress.phase = "done";
    job.finishedAt = new Date().toISOString();
    console.log(
      `[job:${job.id}] completed items=${result.items.length} errors=${result.errors.length} ingest=${ingest.status}${exportFilePath ? ` export=${exportFilePath}` : ""}`,
    );
  } catch (error) {
    job.state = "failed";
    job.progress.phase = "failed";
    job.finishedAt = new Date().toISOString();
    job.error = error instanceof Error ? error.message : String(error);
    console.error(`[job:${job.id}] failed error=${job.error}`);
  }
}

async function drainQueue(): Promise<void> {
  while (running < concurrency && pending.length > 0) {
    const id = pending.shift();
    if (!id) break;
    running += 1;
    void processOne(id).finally(() => {
      running -= 1;
      void drainQueue();
    });
  }
}

export function submitScrapeJob(input: ScrapeJobRequest): ScrapeJobRecord {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const record: ScrapeJobRecord = {
    id,
    source: input.source,
    input,
    state: "queued",
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    progress: { phase: "queued" },
    output: null,
    error: null,
  };
  jobs.set(id, record);
  pending.push(id);
  console.log(`[job:${id}] queued source=${input.source}`);
  void drainQueue();
  return record;
}

export function getScrapeJob(id: string): ScrapeJobRecord | null {
  return jobs.get(id) ?? null;
}

export function listScrapeJobs(limit = 50): ScrapeJobRecord[] {
  return Array.from(jobs.values())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, Math.max(1, limit));
}
