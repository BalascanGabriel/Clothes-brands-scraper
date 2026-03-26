import { ScrapeResult } from "../types";
import { scrapeLppStore } from "./lpp";

interface MohitoScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

export async function scrapeMohito(options: MohitoScrapeOptions): Promise<ScrapeResult> {
  return scrapeLppStore(
    {
      source: "mohito",
      brand: "Mohito",
      host: "www.mohito.com",
    },
    options,
  );
}
