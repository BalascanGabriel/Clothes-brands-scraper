import { ScrapeResult } from "../types";
import { scrapeLppStore } from "./lpp";

interface ReservedScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

export async function scrapeReserved(options: ReservedScrapeOptions): Promise<ScrapeResult> {
  return scrapeLppStore(
    {
      source: "reserved",
      brand: "Reserved",
      host: "www.reserved.com",
    },
    options,
  );
}
