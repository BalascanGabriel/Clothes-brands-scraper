import { ScrapeResult } from "../types";
import { scrapeLppStore } from "./lpp";

interface CroppScrapeOptions {
  startUrl: string;
  maxPages: number;
  maxItems: number;
  maxDurationMs: number;
}

export async function scrapeCropp(options: CroppScrapeOptions): Promise<ScrapeResult> {
  return scrapeLppStore(
    {
      source: "cropp",
      brand: "Cropp",
      host: "www.cropp.com",
    },
    options,
  );
}
