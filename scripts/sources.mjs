// Extra GMP sources, cross-checked against ipowatch. Each fetcher reads the public page
// (plain HTML + the JSON the site itself embeds for rendering) with an honest User-Agent.
// Every source is best-effort: a failure is recorded in data.errors, never fails the scrape.
//
// Normalised record: { source, name, slug, segment, status, gmp, price, open, close,
//                      listingDate, allotmentDate, updated (ISO string | null), precision: 'minute' | 'day' }
import { load } from 'cheerio';

const UA = 'Mozilla/5.0 (compatible; ipo-watch/1.0; +https://github.com/gourav8jain/ipo-watch)';

export const normName = (s) => String(s || '').toLowerCase().replace(/\(.*?\)/g, '')
  .replace(/\b(ltd|limited|pvt|private|india|technologies|industries|ipo|consumer|packaging)\b/g, '')
  .replace(/[^a-z0-9]+/g, '');

async function getText(url, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en-IN,en;q=0.9' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(timer); }
}

export function nextData(html) {
  const $ = load(html);
  const raw = $('script#__NEXT_DATA__').first().text();
  if (!raw) throw new Error('no __NEXT_DATA__ block (page layout changed?)');
  return JSON.parse(raw);
}

/** First array (breadth-first-ish) whose items are objects containing every key in `keys`. */
export function findRows(node, keys, depth = 0) {
  if (depth > 8 || node == null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    if (node.length && node.every((r) => r && typeof r === 'object' && keys.every((k) => k in r))) return node;
    for (const v of node.slice(0, 5)) { const r = findRows(v, keys, depth + 1); if (r) return r; }
    return null;
  }
  for (const v of Object.values(node)) { const r = findRows(v, keys, depth + 1); if (r) return r; }
  return null;
}

const isoDay = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null);
const numOrNull = (v) => { const n = typeof v === 'string' ? parseFloat(v.replace(/[₹,]/g, '')) : v; return Number.isFinite(n) ? n : null; };
const seg = (t) => (/^main/i.test(String(t || '')) ? 'Mainboard' : 'SME');

/**
 * Stockezee ships either keyed rows, or (current) a compact table:
 *   initialData = { keys: [col names], rows: [{ d: [values] }], dictionaries: { colIndex: [values] } }
 * where an integer in a dictionary-backed column is an index into that column's dictionary.
 */
export function stockezeeRows(data) {
  const keyed = findRows(data, ['slug', 'company_name', 'gmp_price', 'gmp_updated_at']);
  if (keyed) return keyed;
  const init = data?.props?.pageProps?.initialData;
  if (!init || !Array.isArray(init.keys) || !Array.isArray(init.rows)) return null;
  const dict = init.dictionaries || {};
  return init.rows.map((row) => {
    const out = {};
    init.keys.forEach((k, i) => {
      let v = row.d?.[i];
      if (Number.isInteger(v) && Array.isArray(dict[i]) && v >= 0 && v < dict[i].length) v = dict[i][v];
      out[k] = v;
    });
    return out;
  });
}

/** Stockezee: rows carry gmp_price + gmp_updated_at (UTC, to the minute). */
export function parseStockezee(html) {
  const rows = stockezeeRows(nextData(html));
  if (!rows || !rows.length) throw new Error('no GMP rows found');
  return rows.filter((r) => r.slug && r.company_name).map((r) => ({
    source: 'Stockezee',
    name: r.display_name || r.company_name,
    slug: r.slug,
    url: r.slug ? `https://www.stockezee.com/ipo/${r.slug}` : null,
    segment: seg(r.issue_type),
    status: r.status || null,
    gmp: numOrNull(r.gmp_price),
    price: numOrNull(r.issue_price),
    open: isoDay(r.open_date), close: isoDay(r.close_date),
    listingDate: isoDay(r.listing_date), allotmentDate: isoDay(r.allotment_date),
    updated: r.gmp_updated_at || null,
    precision: 'minute',
  }));
}

/** NiftyTrader: rows carry gmp_price + last_update (date only → ranks below minute-precise stamps that day). */
export function parseNiftyTrader(html) {
  const rows = findRows(nextData(html), ['slug_url', 'company_name', 'gmp_price', 'last_update']);
  if (!rows) throw new Error('no GMP rows found');
  return rows.map((r) => ({
    source: 'NiftyTrader',
    name: r.company_name,
    slug: r.slug_url,
    url: r.slug_url ? `https://www.niftytrader.in/ipo/${r.slug_url}` : null,
    segment: seg(r.type),
    status: r.ipo_category || null,
    gmp: numOrNull(r.gmp_price),
    price: null, // list data only has the estimated listing price
    open: isoDay(r.start_date), close: isoDay(r.end_date),
    listingDate: isoDay(r.listing_date), allotmentDate: isoDay(r.allotment_date),
    updated: isoDay(r.last_update) ? `${isoDay(r.last_update)}T00:00:00+05:30` : null,
    precision: 'day',
  }));
}

export const SOURCES = [
  { name: 'Stockezee', url: 'https://www.stockezee.com/ipo-gmp', parse: parseStockezee },
  // NiftyTrader (parseNiftyTrader) is not listed: its page is now rebranded and serves the same data as
  // Stockezee (same quotes and timestamps), so it is no longer an independent cross-check.
];

/** Fetch every extra source; returns { records, errors }. */
export async function fetchExtraSources(timeoutMs = 20000) {
  const results = await Promise.allSettled(SOURCES.map(async (s) => s.parse(await getText(s.url, timeoutMs))));
  const records = [], errors = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') records.push(...r.value.filter((x) => x.name));
    else errors.push(`${SOURCES[i].name}: ${r.reason?.message || r.reason}`);
  });
  return { records, errors };
}

const ts = (s) => { const t = Date.parse(s || ''); return Number.isFinite(t) ? t : -Infinity; };

/**
 * Attach every source's quote to each IPO (matched by normalised name; same close date when both
 * sides know it), then headline the FRESHEST one. ipowatch wins ties.
 * IPOs only the extra sources know about (and that have a close date) are added.
 */
export function mergeSources(ipos, records, minClose = '0000-00-00') {
  const keyOf = (i) => normName(i.name);
  const find = (rec) => ipos.find((i) => {
    const a = keyOf(i), b = normName(rec.name);
    if (!a || !b || !(a === b || a.startsWith(b) || b.startsWith(a))) return false;
    return !(i.close && rec.close && i.close !== rec.close);
  });

  for (const rec of records) {
    let ipo = find(rec);
    if (!ipo) {
      if (!rec.close || rec.close < minClose || rec.gmp == null) continue; // only still-relevant IPOs
      ipo = {
        id: String(rec.slug || rec.name).toLowerCase().replace(/-ipo$/, '').replace(/[^a-z0-9]+/g, '-'),
        name: rec.name.replace(/\s+IPO$/i, ''), url: rec.url, segment: rec.segment, status: rec.status,
        gmp: null, trend: 'flat', price: rec.price, estListing: null, estGainPct: null, dateText: null,
        open: rec.open, close: rec.close, listingDate: rec.listingDate, allotmentDate: rec.allotmentDate,
        details: { priceBand: null, issueSize: null, issueType: null, listingAt: null },
        history: [], subscription: null, gmpSources: [], extraOnly: true,
      };
      ipos.push(ipo);
    }
    (ipo.gmpSources ||= []).push({ source: rec.source, gmp: rec.gmp, updated: rec.updated, precision: rec.precision, url: rec.url });
    if (ipo.price == null && rec.price != null) ipo.price = rec.price;
    ipo.open ||= rec.open; ipo.close ||= rec.close;
    ipo.listingDate ||= rec.listingDate; ipo.allotmentDate ||= rec.allotmentDate;
  }

  for (const ipo of ipos) {
    // One quote per source (its freshest); a timestamp in the future is a source glitch, so drop the stamp.
    const nowMs = Date.now();
    const best = new Map();
    for (const s of (ipo.gmpSources ||= [])) {
      if (s.gmp == null) continue;
      const q = ts(s.updated) > nowMs + 36e5 ? { ...s, updated: null } : s;
      const cur = best.get(q.source);
      if (!cur || ts(q.updated) > ts(cur.updated)) best.set(q.source, q);
    }
    const srcs = [...best.values()];
    srcs.sort((a, b) => ts(b.updated) - ts(a.updated) || (a.source === 'ipowatch' ? -1 : b.source === 'ipowatch' ? 1 : 0));
    ipo.gmpSources = srcs;
    const top = srcs[0];
    if (!top) continue;
    ipo.gmp = top.gmp;
    ipo.gmpSource = top.source;
    ipo.gmpUpdated = top.updated || null;
    if (ipo.price) {
      ipo.estListing = ipo.price + top.gmp;
      ipo.estGainPct = Math.round((top.gmp / ipo.price) * 10000) / 100;
    }
  }
  return ipos;
}
