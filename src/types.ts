import { z } from "zod";

export const ScrapedProductSchema = z.object({
  source: z.string(),
  name: z.string().min(1),
  brand: z.string().nullable(),
  priceCurrent: z.number().nullable(),
  priceOriginal: z.number().nullable(),
  currency: z.string().nullable(),
  imageUrl: z.string().url().nullable(),
  productUrl: z.string().url(),
  description: z.string().nullable().optional(),
  articleNumber: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  material: z.string().nullable().optional(),
  fit: z.string().nullable().optional(),
  style: z.string().nullable().optional(),
  category: z.string().nullable().optional(),
  attributes: z.record(z.string(), z.string()).optional(),
  scrapedAt: z.string(),
});

export type ScrapedProduct = z.infer<typeof ScrapedProductSchema>;

export interface ScrapeError {
  page: number;
  url: string;
  message: string;
}

export interface ScrapeStats {
  source: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  pagesVisited: number;
  itemsFound: number;
  itemsReturned: number;
}

export interface DroppedProduct {
  productUrl: string;
  reason: string;
  details?: Record<string, string>;
}

export interface ScrapeResult {
  items: ScrapedProduct[];
  stats: ScrapeStats;
  errors: ScrapeError[];
  dropped?: DroppedProduct[];
}

export const ScrapeRequestSchema = z.object({
  startUrl: z.string().url(),
  maxPages: z.coerce.number().int().min(1).max(100).default(1),
  maxItems: z.coerce.number().int().min(1).max(5000).default(40),
  maxDurationMs: z.coerce.number().int().min(30000).max(10800000).default(300000),
  exportToFile: z.boolean().default(true),
  outputDir: z.string().default("outputs"),
  headless: z.boolean().default(true),
});

export type ScrapeRequest = z.infer<typeof ScrapeRequestSchema>;

export const ScrapeSourceSchema = z.enum([
  "fashiondays",
  "aboutyou",
  "zara",
  "hm",
  "bigotti",
  "otter",
  "sinsay",
  "mohito",
  "reserved",
  "housebrand",
  "cropp",
  "footshop",
  "hervis",
  "sneakerindustry",
  "farfetch",
]);
export type ScrapeSource = z.infer<typeof ScrapeSourceSchema>;

export const ScrapeJobRequestSchema = ScrapeRequestSchema.extend({
  source: ScrapeSourceSchema,
  exportToFile: z.boolean().default(true),
});

export type ScrapeJobRequest = z.infer<typeof ScrapeJobRequestSchema>;
