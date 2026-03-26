import "dotenv/config";
import express from "express";
import { ScrapeJobRequestSchema, ScrapeRequestSchema } from "./types";
import { scrapeFashionDays } from "./sources/fashiondays";
import { scrapeAboutYou } from "./sources/aboutyou";
import { scrapeZara } from "./sources/zara";
import { scrapeHm } from "./sources/hm";
import { scrapeBigotti } from "./sources/bigotti";
import { scrapeReserved } from "./sources/reserved";
import { scrapeOtter } from "./sources/otter";
import { scrapeSinsay } from "./sources/sinsay";
import { scrapeMohito } from "./sources/mohito";
import { scrapeHousebrand } from "./sources/housebrand";
import { scrapeCropp } from "./sources/cropp";
import { scrapeFootshop } from "./sources/footshop";
import { scrapeHervis } from "./sources/hervis";
import { scrapeSneakerIndustry } from "./sources/sneakerindustry";
import { scrapeFarfetch } from "./sources/farfetch";
import { exportScrapeToJson } from "./utils/export";
import { ingestProducts } from "./utils/ingest";
import { getScrapeJob, listScrapeJobs, submitScrapeJob } from "./jobs/queue";
import { withVestimentaryFilter } from "./utils/vestimentary";

const app = express();
const PORT = process.env.PORT ?? 4000;

app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "wearr-scraper", timestamp: new Date().toISOString() });
});

app.post("/jobs/scrape", (req, res) => {
  const parsed = ScrapeJobRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const job = submitScrapeJob(parsed.data);
  res.status(202).json({
    jobId: job.id,
    state: job.state,
    source: job.source,
    createdAt: job.createdAt,
    statusUrl: `/jobs/${job.id}`,
  });
});

app.post("/jobs/scrape/:source", (req, res) => {
  const parsed = ScrapeJobRequestSchema.safeParse({
    ...(req.body ?? {}),
    source: req.params.source,
  });
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const job = submitScrapeJob(parsed.data);
  res.status(202).json({
    jobId: job.id,
    state: job.state,
    source: job.source,
    createdAt: job.createdAt,
    statusUrl: `/jobs/${job.id}`,
  });
});

app.get("/jobs/:id", (req, res) => {
  const job = getScrapeJob(req.params.id);
  if (!job) {
    return res.status(404).json({ error: "Job not found" });
  }
  res.json(job);
});

app.get("/jobs", (req, res) => {
  const raw = Number(req.query.limit ?? 20);
  const limit = Number.isFinite(raw) ? Math.min(200, Math.max(1, Math.floor(raw))) : 20;
  res.json({
    jobs: listScrapeJobs(limit),
  });
});

function createRequestLogContext(route: string, input: {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs?: number;
  exportToFile: boolean;
  headless?: boolean;
}) {
  const startedAt = Date.now();
  const requestId = `${route}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  console.log(
    `[${requestId}] start ${route} startUrl=${input.startUrl} maxPages=${input.maxPages} maxItems=${input.maxItems}${input.maxDurationMs != null ? ` maxDurationMs=${input.maxDurationMs}` : ""} exportToFile=${input.exportToFile}${input.headless != null ? ` headless=${input.headless}` : ""}`,
  );

  return {
    requestId,
    done(meta: { items: number; errors: number; exportFilePath: string | null }) {
      const durationMs = Date.now() - startedAt;
      console.log(
        `[${requestId}] done ${route} items=${meta.items} errors=${meta.errors} durationMs=${durationMs}${meta.exportFilePath ? ` export=${meta.exportFilePath}` : ""}`,
      );
    },
    fail(error: unknown) {
      const durationMs = Date.now() - startedAt;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[${requestId}] error ${route} durationMs=${durationMs} message=${message}`);
    },
  };
}

app.post("/scrape/fashiondays", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir, headless } = parsed.data;
  const log = createRequestLogContext("/scrape/fashiondays", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
    headless,
  });

  try {
    const result = withVestimentaryFilter(await scrapeFashionDays({
      startUrl,
      maxPages,
      maxItems,
      headless,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "fashiondays",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/aboutyou", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/aboutyou", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeAboutYou({
      startUrl,
      maxPages,
      maxItems,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "aboutyou",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/zara", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir, headless } = parsed.data;
  const log = createRequestLogContext("/scrape/zara", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
    headless,
  });

  try {
    const result = withVestimentaryFilter(await scrapeZara({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
      headless,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "zara",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    const quality = {
      total: result.items.length,
      withPrice: result.items.filter((i) => i.priceCurrent != null).length,
      withRealImage: result.items.filter((i) => i.imageUrl && !i.imageUrl.includes("transparent-background")).length,
      recommendationReady: result.items.filter((i) => i.priceCurrent != null && i.imageUrl && !i.imageUrl.includes("transparent-background")).length,
    };

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      quality,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/hm", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir, headless } = parsed.data;
  const log = createRequestLogContext("/scrape/hm", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
    headless,
  });

  try {
    const result = withVestimentaryFilter(await scrapeHm({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
      headless,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "hm",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/bigotti", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/bigotti", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const scrapeResults = await scrapeBigotti({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    });
    const result = withVestimentaryFilter(scrapeResults);
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "bigotti",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
        dropped: result.dropped,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/otter", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/otter", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeOtter({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "otter",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/sinsay", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/sinsay", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeSinsay({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "sinsay",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/mohito", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/mohito", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeMohito({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "mohito",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/reserved", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/reserved", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeReserved({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "reserved",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/housebrand", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/housebrand", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeHousebrand({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "housebrand",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/cropp", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/cropp", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeCropp({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "cropp",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/footshop", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/footshop", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeFootshop({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "footshop",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/hervis", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/hervis", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeHervis({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "hervis",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/sneakerindustry", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/sneakerindustry", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeSneakerIndustry({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "sneakerindustry",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

app.post("/scrape/farfetch", async (req, res) => {
  const parsed = ScrapeRequestSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid request payload",
      issues: parsed.error.issues,
    });
  }

  const { startUrl, maxPages, maxItems, maxDurationMs, exportToFile, outputDir } = parsed.data;
  const log = createRequestLogContext("/scrape/farfetch", {
    startUrl,
    maxPages,
    maxItems,
    maxDurationMs,
    exportToFile,
  });

  try {
    const result = withVestimentaryFilter(await scrapeFarfetch({
      startUrl,
      maxPages,
      maxItems,
      maxDurationMs,
    }));
    const ingest = await ingestProducts(result.items);

    let exportFilePath: string | null = null;
    if (exportToFile) {
      const exported = await exportScrapeToJson({
        outputDir,
        source: "farfetch",
        stats: result.stats,
        items: result.items,
        errors: result.errors,
      });
      exportFilePath = exported.filePath;
    }

    log.done({
      items: result.items.length,
      errors: result.errors.length,
      exportFilePath,
    });
    console.log(`[${log.requestId}] ingest status=${ingest.status} accepted=${ingest.acceptedProducts}/${ingest.sentProducts} inserted=${ingest.inserted} updated=${ingest.updated} batches=${ingest.batches}${ingest.reason ? ` reason=${ingest.reason}` : ""}`);

    res.json({
      ...result,
      ingest,
      export: {
        enabled: exportToFile,
        filePath: exportFilePath,
      },
    });
  } catch (error) {
    log.fail(error);
    res.status(500).json({
      error: "Scrape failed",
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
});

const server = app.listen(PORT, () => {
  console.log(`wearr scraper running on http://localhost:${PORT}`);
});

// Large scrape jobs can run for many minutes; keep the connection open.
server.requestTimeout = 1000 * 60 * 30;
server.headersTimeout = 1000 * 60 * 31;
