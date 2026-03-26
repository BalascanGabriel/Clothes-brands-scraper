import { ScrapeResult } from "../types";
import { scrapeLppStore } from "./lpp";

interface HousebrandScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

export async function scrapeHousebrand(options: HousebrandScrapeOptions): Promise<ScrapeResult> {
  return scrapeLppStore(
    {
      source: "housebrand",
      brand: "House",
      host: "www.housebrand.com",
    },
    options,
  );
}
