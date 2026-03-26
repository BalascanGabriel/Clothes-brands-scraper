import { ScrapeResult, ScrapedProduct } from "../types";

const EXCLUDE_TOKENS = [
  "crema",
  "spray",
  "solutie",
  "soluție",
  "impregn",
  "curatare",
  "curățare",
  "intretinere",
  "întreținere",
  "kit curatare",
  "kit curățare",
  "lotiune",
  "loțiune",
  "sampon",
  "șampon",
  "deodorant",
  "parfum",
  "odorizant",
  "burete",
  "perie",
  "shoe care",
  "cleaner",
  "protector",
  "polish",
  "voucher",
  "gift card",
  "impermeabilitate",
  "talpica",
  "tălpică",
] as const;

function normalizeText(value: string | null | undefined): string {
  return (value ?? "").toLowerCase();
}

function isExcludedByText(product: ScrapedProduct): boolean {
  return getVestimentaryExclusionReason(product) !== null;
}

export function getVestimentaryExclusionReason(product: ScrapedProduct): string | null {
  const text = [
    normalizeText(product.name),
    normalizeText(product.description),
    normalizeText(product.category),
    normalizeText(product.style),
    normalizeText(product.material),
    normalizeText(product.productUrl),
  ].join(" ");

  const matched = EXCLUDE_TOKENS.find((token) => text.includes(token));
  return matched ?? null;
}

export function isVestimentaryProduct(product: ScrapedProduct): boolean {
  if (isExcludedByText(product)) return false;
  return true;
}

export function filterVestimentaryProducts(items: ScrapedProduct[]): {
  items: ScrapedProduct[];
  removedCount: number;
} {
  const filtered = items.filter(isVestimentaryProduct);
  return {
    items: filtered,
    removedCount: Math.max(0, items.length - filtered.length),
  };
}

export function withVestimentaryFilter(result: ScrapeResult): ScrapeResult {
  const filtered = filterVestimentaryProducts(result.items);
  if (filtered.removedCount === 0) return result;

  return {
    ...result,
    items: filtered.items,
    stats: {
      ...result.stats,
      itemsReturned: filtered.items.length,
    },
    errors: [
      ...result.errors,
      {
        page: 0,
        url: result.stats.source,
        message: `Filtered out ${filtered.removedCount} non-vestimentary/care products`,
      },
    ],
  };
}
