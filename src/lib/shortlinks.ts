// Short links (/l/<slug>) live in a Google Sheet with two columns, `slug`
// and `url`. The sheet is readable by link and editable only by its owner.
// Nothing is built from it: /l/<slug> does not exist as a page, so GitHub
// Pages serves 404.html, which downloads the sheet in the browser and
// redirects. Edits to the sheet take effect on the next click.

export const SHORTLINKS_SHEET_ID = '11XMgRGuWkbup3OBpcbIlf4eSuBjsoaVNsQs7griFYrw';
export const SHORTLINKS_CSV_URL = `https://docs.google.com/spreadsheets/d/${SHORTLINKS_SHEET_ID}/export?format=csv`;

export type Shortlink = { slug: string; url: string };

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** RFC 4180 CSV: quoted fields, doubled quotes, commas/newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/**
 * Absolute http(s) URLs and site-relative paths ("/cv.pdf") are allowed.
 * Returns the normalised URL, or null if the value is not acceptable.
 */
export function normaliseTarget(raw: string): string | null {
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    const u = new URL(raw, 'https://example.invalid');
    return u.pathname + u.search + u.hash;
  }
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * Turns the sheet's CSV into short links. Blank rows are ignored; bad or
 * duplicate rows are skipped with a warning so one typo does not break the
 * other links. A missing header means the sheet changed shape, which is fatal.
 */
export function parseShortlinks(csv: string, warn: (msg: string) => void = console.warn): Shortlink[] {
  const [header, ...rows] = parseCsv(csv);
  const cols = (header ?? []).map((h) => h.trim().toLowerCase());
  const si = cols.indexOf('slug');
  const ui = cols.indexOf('url');
  if (si < 0 || ui < 0) throw new Error('shortlinks: sheet needs "slug" and "url" header columns');

  const seen = new Set<string>();
  const links: Shortlink[] = [];
  rows.forEach((r, i) => {
    const line = i + 2; // 1-based, after the header
    const slug = (r[si] ?? '').trim();
    const rawUrl = (r[ui] ?? '').trim();
    if (!slug && !rawUrl) return;
    if (!SLUG.test(slug)) return warn(`shortlinks: row ${line}: invalid slug "${slug}", skipped`);
    const url = normaliseTarget(rawUrl);
    if (!url) return warn(`shortlinks: row ${line}: invalid url "${rawUrl}", skipped`);
    if (seen.has(slug)) return warn(`shortlinks: row ${line}: duplicate slug "${slug}", skipped`);
    seen.add(slug);
    links.push({ slug, url });
  });
  return links;
}

/** Looks up one slug in the live sheet. Throws if the sheet cannot be read. */
export async function resolveShortlink(slug: string): Promise<string | null> {
  const res = await fetch(SHORTLINKS_CSV_URL, { cache: 'no-store' });
  if (!res.ok) throw new Error(`shortlinks: HTTP ${res.status}`);
  const links = parseShortlinks(await res.text());
  return links.find((l) => l.slug === slug)?.url ?? null;
}
