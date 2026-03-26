export function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function stripTags(value: string): string {
  return value.replace(/<[^>]+>/g, " ");
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function cleanText(value: string): string {
  return normalizeWhitespace(decodeHtmlEntities(stripTags(value)));
}

function normalizeKey(raw: string): string {
  return cleanText(raw)
    .toLowerCase()
    .replace(/[\:\-–—]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function shouldKeepPair(key: string, value: string): boolean {
  if (!key || !value) return false;
  if (key.length < 2 || value.length < 2) return false;
  if (key.length > 80 || value.length > 600) return false;
  return true;
}

function setPair(out: Record<string, string>, rawKey: string, rawValue: string): void {
  const key = normalizeKey(rawKey);
  const value = cleanText(rawValue);
  if (!shouldKeepPair(key, value)) return;
  if (!(key in out)) out[key] = value;
}

export function extractProductAttributes(html: string): Record<string, string> {
  const out: Record<string, string> = {};

  for (const m of html.matchAll(/<tr[^>]*>\s*<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi)) {
    setPair(out, m[1], m[2]);
  }

  for (const m of html.matchAll(/<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/gi)) {
    setPair(out, m[1], m[2]);
  }

  for (const m of html.matchAll(/<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi)) {
    setPair(out, m[1], m[2]);
  }

  for (const m of html.matchAll(/"name"\s*:\s*"([^"]{2,90})"\s*,\s*"value"\s*:\s*(?:"([^"]{1,700})"|\[\s*"([^"]{1,700})")/gi)) {
    setPair(out, m[1], m[2] ?? m[3] ?? "");
  }

  for (const m of html.matchAll(/(?:^|[>\n\r])\s*([A-ZĂÂÎȘȚa-zăâîșț][^:<\n\r]{1,70})\s*:\s*([^<\n\r]{2,300})/g)) {
    setPair(out, m[1], m[2]);
  }

  const entries = Object.entries(out).slice(0, 50);
  return Object.fromEntries(entries);
}

export function pickAttributeValue(attributes: Record<string, string>, keys: string[]): string | null {
  for (const rawKey of keys) {
    const key = normalizeKey(rawKey);
    const exact = attributes[key];
    if (exact) return exact;
  }

  for (const [k, v] of Object.entries(attributes)) {
    for (const rawKey of keys) {
      const key = normalizeKey(rawKey);
      if (k.includes(key)) return v;
    }
  }

  return null;
}

export function collectAttributeValues(attributes: Record<string, string>, keys: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(attributes)) {
    for (const rawKey of keys) {
      const key = normalizeKey(rawKey);
      if (k === key || k.includes(key)) {
        if (!seen.has(v)) {
          seen.add(v);
          out.push(v);
        }
        break;
      }
    }
  }
  return out;
}
