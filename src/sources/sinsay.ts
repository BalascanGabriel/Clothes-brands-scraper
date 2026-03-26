import { ScrapeResult } from "../types";
import { scrapeLppStore } from "./lpp";

interface SinsayScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

export async function scrapeSinsay(options: SinsayScrapeOptions): Promise<ScrapeResult> {
  return scrapeLppStore(
    {
      source: "sinsay",
      brand: "Sinsay",
      host: "www.sinsay.com",
    },
    options,
  );
}
