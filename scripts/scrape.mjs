#!/usr/bin/env node
// Scrapes ipowatch.in: the live GMP list (mainboard + SME) and, for each IPO,
// its detail page (exact dates, issue facts, day-wise GMP history).
// Writes public/data/ipos.json. Exits non-zero only if nothing could be parsed,
// so the last committed snapshot keeps the site alive if the source changes.
import { load } from 'cheerio';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fetchExtraSources, mergeSources } from './sources.mjs';
import { fileURLToPath } from 'node:url';
import {
  HOLIDAYS, addDays, nextWorkingDay, parseDayMonth, parseFullDate, parseRange, todayIST,
} from './lib/dates.mjs';

const config = JSON.parse(readFileSync(new URL('../config.json', import.meta.url), 'utf8'));
const OUT = fileURLToPath(new URL('../public/data/ipos.json', import.meta.url));
const UA = 'Mozilla/5.0 (compatible; ipo-watch/1.0; +https://github.com) AppleWebKit/537.36 Chrome/126 Safari/537.36';

const clean = (s) => (s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

export function parseMoney(s) {
  const t = clean(s).replace(/,/g, '');
  const m = t.match(/(-)?\s*₹?\s*(-)?\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const v = Number(m[3]);
  return m[1] || m[2] ? -v : v;
}

export function parsePct(s) {
  const m = clean(s).match(/(-?\d+(?:\.\d+)?)\s*%/);
  return m ? Number(m[1]) : null;
}

export function parseTrend(s) {
  const t = s || '';
  if (t.includes('🟢')) return 'up';
  if (t.includes('🔴')) return 'down';
  if (t.includes('🟡')) return 'flat';
  return null;
}

function absUrl(href) {
  if (!href) return null;
  try { return new URL(href, config.source.baseUrl).href; } catch { return null; }
}

function slugOf(url, name) {
  const fromUrl = url ? new URL(url).pathname.replace(/\/+$/, '').split('/').pop() : '';
  return (fromUrl || name).toLowerCase().replace(/-ipo-gmp.*$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

async function fetchHtml(url, attempt = 1) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.requestTimeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en-IN,en;q=0.9' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      return fetchHtml(url, attempt + 1);
    }
    throw new Error(`${url}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/** List page: every tablepress table with a "Company" header. */
export function parseList(html, today) {
  const $ = load(html);
  const ipos = [];
  let lastHeading = '';
  $('h1, h2, h3, h4, table').each((_, el) => {
    if (el.tagName !== 'table') { lastHeading = clean($(el).text()); return; }
    const headers = $(el).find('thead th, tr:first-child th').map((_, th) => clean($(th).text()).toLowerCase()).get();
    if (!headers.length || !headers[0].startsWith('company')) return;
    const col = (name) => headers.findIndex((h) => h.startsWith(name));
    const iGmp = col('gmp'), iTrend = col('trend'), iPrice = col('price'), iGain = col('est'), iDate = col('date');
    const segment = /sme/i.test(lastHeading) ? 'SME' : 'Mainboard';

    $(el).find('tbody tr').each((_, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 4) return;
      const first = tds.eq(0);
      const a = first.find('a').first();
      const name = clean(a.text() || first.contents().first().text());
      if (!name) return;
      const status = clean(first.find('span').last().text()) || null;
      const url = absUrl(a.attr('href'));
      const gainCell = iGain >= 0 ? clean(tds.eq(iGain).text()) : '';
      const dateText = iDate >= 0 ? clean(tds.eq(iDate).text()) : '';
      const range = parseRange(dateText, today);
      ipos.push({
        id: slugOf(url, name),
        name,
        url,
        segment,
        status,
        gmp: iGmp >= 0 ? parseMoney(tds.eq(iGmp).text()) : null,
        trend: iTrend >= 0 ? parseTrend(tds.eq(iTrend).text()) : null,
        price: iPrice >= 0 ? parseMoney(tds.eq(iPrice).text()) : null,
        estListing: parseMoney(gainCell),
        estGainPct: parsePct(gainCell),
        dateText,
        open: range?.open ?? null,
        close: range?.close ?? null,
      });
    });
  });
  // De-duplicate (same IPO can appear in more than one table)
  const seen = new Set();
  return ipos.filter((i) => (seen.has(i.id) ? false : seen.add(i.id)));
}

/** Detail page: key/value facts + day-wise GMP history table. */
export function parseDetail(html, today) {
  const $ = load(html);
  const facts = {};
  let history = [];

  $('table').each((_, table) => {
    const rows = $(table).find('tr');
    const firstCells = rows.first().find('td, th').map((_, c) => clean($(c).text()).toLowerCase()).get();

    if (!history.length && firstCells.some((c) => c === 'date') && firstCells.some((c) => c.includes('gmp'))) {
      const idx = (pred) => firstCells.findIndex(pred);
      const iDate = idx((c) => c === 'date');
      const iGmp = idx((c) => c.includes('gmp') && !c.includes('trend'));
      const iTrend = idx((c) => c.includes('trend'));
      const iGain = idx((c) => c.includes('gain'));
      const iUpd = idx((c) => c.includes('updated'));
      rows.slice(1).each((_, tr) => {
        const tds = $(tr).find('td');
        const date = parseDayMonth(clean(tds.eq(iDate).text()), today);
        if (!date) return;
        history.push({
          date,
          gmp: iGmp >= 0 ? parseMoney(tds.eq(iGmp).text()) : null,
          trend: iTrend >= 0 ? parseTrend(tds.eq(iTrend).text()) : null,
          gainPct: iGain >= 0 ? parsePct(tds.eq(iGain).text()) : null,
          updated: iUpd >= 0 ? clean(tds.eq(iUpd).text()) || null : null,
        });
      });
      return;
    }

    rows.each((_, tr) => {
      const tds = $(tr).find('td, th');
      if (tds.length !== 2) return;
      const k = clean(tds.eq(0).text());
      const v = clean(tds.eq(1).text());
      if (k && v && k.length < 60 && v.length < 160 && !(k in facts)) facts[k] = v;
    });
  });

  const pick = (re) => {
    const key = Object.keys(facts).find((k) => re.test(k));
    return key ? facts[key] : null;
  };

  // Keep one row per date (latest first), within the history window.
  const cutoff = addDays(today, -(config.historyDays - 1));
  const byDate = new Map();
  for (const h of history) if (h.date >= cutoff && h.date <= addDays(today, 1) && !byDate.has(h.date)) byDate.set(h.date, h);
  history = [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1));

  return {
    open: parseFullDate(pick(/^ipo open date$/i) || pick(/open date/i)),
    close: parseFullDate(pick(/^ipo close date$/i) || pick(/close date/i)),
    listingDate: parseFullDate(pick(/listing date/i)),
    allotmentDate: parseFullDate(pick(/allotment date|basis of allotment/i)),
    details: {
      priceBand: pick(/price band/i),
      issueSize: pick(/^issue size/i) || pick(/^fresh issue/i),
      issueType: pick(/issue type/i),
      listingAt: pick(/^ipo listing$|listing at/i),
    },
    history,
  };
}


const normName = (s) => clean(s).toLowerCase().replace(/\(.*?\)/g, '').replace(/\b(ltd|limited|pvt|private|india|technologies|industries|ipo)\b/g, '').replace(/[^a-z0-9]+/g, '');

/** Subscription page: one table, rows of IPO | Type | Closing Date | QIB | NII | Retail | Total | Updated. */
export function parseSubscription(html) {
  const $ = load(html);
  const rows = [];
  $('table').each((_, table) => {
    const headers = $(table).find('tr').first().find('th, td').map((_, c) => clean($(c).text()).toLowerCase()).get();
    if (!headers.some((h) => h.startsWith('ipo name')) || !headers.some((h) => h.startsWith('total'))) return;
    const col = (name) => headers.findIndex((h) => h.startsWith(name));
    const [iName, iDate, iQib, iNii, iRet, iTot, iUpd] = ['ipo name', 'closing', 'qib', 'nii', 'retail', 'total', 'last'].map(col);
    const num = (td) => { const v = parseFloat(clean(td.text()).replace(/,/g, '')); return Number.isFinite(v) ? v : null; };
    $(table).find('tr').slice(1).each((_, tr) => {
      const tds = $(tr).find('td');
      if (tds.length < 6) return;
      rows.push({
        key: normName(tds.eq(iName).text()),
        close: parseFullDate(clean(tds.eq(iDate).text())),
        qib: num(tds.eq(iQib)), nii: num(tds.eq(iNii)), retail: num(tds.eq(iRet)), total: num(tds.eq(iTot)),
        updated: iUpd >= 0 ? clean(tds.eq(iUpd).text()) || null : null,
      });
    });
  });
  return rows;
}

export function matchSubscription(ipo, rows) {
  const k = normName(ipo.name);
  const hit = rows.find((r) => r.close === ipo.close && (r.key === k || r.key.startsWith(k) || k.startsWith(r.key)) && r.key.length > 2);
  if (!hit) return null;
  const { qib, nii, retail, total, updated } = hit;
  return { qib, nii, retail, total, updated };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (i < items.length) { const n = i++; out[n] = await fn(items[n], n); }
  }));
  return out;
}

async function scrapeHtml() {
  const today = todayIST();
  const listHtml = await fetchHtml(config.source.listUrl);
  const ipos = parseList(listHtml, today);
  if (!ipos.length) throw new Error('No IPOs parsed from list page — source layout may have changed');

  const errors = [];
  await mapLimit(ipos, config.detailConcurrency, async (ipo) => {
    if (!ipo.url) return;
    try {
      const d = parseDetail(await fetchHtml(ipo.url), today);
      if (d.open) ipo.open = d.open;
      if (d.close) ipo.close = d.close;
      ipo.listingDate = d.listingDate;
      ipo.allotmentDate = d.allotmentDate;
      ipo.details = d.details;
      ipo.history = d.history;
    } catch (err) {
      errors.push(err.message);
      ipo.history = [];
    }
  });

  // Subscription status (times subscribed) — best effort; never fails the scrape.
  try {
    const subRows = parseSubscription(await fetchHtml(config.source.subscriptionUrl));
    for (const ipo of ipos) ipo.subscription = matchSubscription(ipo, subRows);
  } catch (err) {
    errors.push('subscription: ' + err.message);
  }

  ipos.sort((a, b) => (a.close || '9999').localeCompare(b.close || '9999') || a.name.localeCompare(b.name));

  return {
    generatedAt: new Date().toISOString(),
    today,
    nextWorkingDay: nextWorkingDay(today),
    holidays: [...HOLIDAYS].sort(),
    historyDays: config.historyDays,
    source: config.source.listUrl,
    errors,
    ipos,
  };
}


// ---------------------------------------------------------------------------
// JSON API (ipowatch.in is now a Next.js app; tables are rendered client-side
// from https://ipowatch.in/server/api/...). This is the primary source.
// ---------------------------------------------------------------------------
const API = (config.source.apiBase || 'https://ipowatch.in/server').replace(/\/$/, '');

async function fetchJson(path, attempt = 1) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), config.requestTimeoutMs);
  try {
    const res = await fetch(`${API}${path}`, {
      signal: ctrl.signal,
      headers: { 'User-Agent': UA, Accept: 'application/json', 'Accept-Language': 'en-IN,en;q=0.9' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 1500 * attempt));
      return fetchJson(path, attempt + 1);
    }
    throw new Error(`${API}${path}: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

const isoDay = (s) => (typeof s === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null);
const num = (v) => { const n = typeof v === 'string' ? parseFloat(v.replace(/,/g, '')) : v; return Number.isFinite(n) ? n : null; };
const trendOfPair = (cur, prev) => (prev == null || cur == null || cur === prev ? 'flat' : cur > prev ? 'up' : 'down');

/** ipowatch stamps are naive IST (e.g. 2026-12-07T17:08:00). */
const ipowatchStamp = (d) => (typeof d === 'string' && /T\d{2}:\d{2}/.test(d) ? new Date(d.slice(0, 19) + '+05:30').toISOString() : null);

/** GMP history rows (latest first, one per date) from the detail record. */
export function apiHistory(rows, today, historyDays = config.historyDays) {
  const cutoff = addDays(today, -(historyDays - 1));
  const byDate = new Map();
  for (const r of [...(rows || [])].sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
    const date = isoDay(r.date);
    if (!date || date < cutoff || date > addDays(today, 1) || byDate.has(date)) continue;
    byDate.set(date, { date, gmp: num(r.gmp), gainPct: null, updated: String(r.date).slice(11, 16) || null, _price: num(r.ipoPrice) });
  }
  const list = [...byDate.values()];
  list.forEach((h, i) => {
    const prev = list[i + 1];
    h.trend = trendOfPair(h.gmp, prev?.gmp);
    h.gainPct = h.gmp != null && h._price ? Math.round((h.gmp / h._price) * 10000) / 100 : null;
    delete h._price;
  });
  return list;
}

export function apiSubscription(subs) {
  if (!Array.isArray(subs) || !subs.length) return null;
  // The API returns one block per subscription day; use the latest day only.
  const latest = subs.map((s) => s.subscriptionDate).filter(Boolean).sort().pop();
  if (latest) subs = subs.filter((s) => s.subscriptionDate === latest);
  const get = (re) => num(subs.find((s) => re.test(String(s.categoryName || '').toLowerCase()))?.subscriptionValue);
  const total = get(/^total/);
  if (total == null) return null;
  return {
    qib: get(/^qib/), nii: get(/^nii/), retail: get(/^retail/), total,
    updated: subs.map((s) => s.subscriptionDate).filter(Boolean).sort().pop() || null,
  };
}

export function apiToIpo(list, detail, today) {
  const d = detail || {};
  const slug = list.slug || d.slug;
  const history = apiHistory(d.gmpHistory, today);
  const gmp = history.find((h) => h.gmp != null)?.gmp ?? num(list.gmp) ?? num(d.gmp);
  const price = num(list.issuePrice) ?? num(d.issuePrice);
  const estGainPct = gmp != null && price ? Math.round((gmp / price) * 10000) / 100 : num(list.premiumPct);
  const type = String(list.type || d.type || '');
  return {
    id: String(slug || list.id).replace(/-ipo-details$/, ''),
    name: list.name || d.name,
    url: slug ? `${config.source.baseUrl}/${slug}` : null,
    segment: /^main/i.test(type) ? 'Mainboard' : 'SME',
    status: list.issueStatus || d.issueStatus || null,
    gmp,
    trend: history.length ? history[0].trend : 'flat',
    price,
    estListing: gmp != null && price ? price + gmp : num(list.estPrice),
    estGainPct,
    dateText: list.dates || null,
    open: isoDay(d.openDate) || parseFullDate(list.openDate),
    close: isoDay(d.closeDate) || parseFullDate(list.closeDate),
    listingDate: isoDay(d.listingDate) || isoDay(list.listingDate),
    allotmentDate: isoDay(d.allotmentDate) || isoDay(list.allotmentDate),
    details: {
      priceBand: d.priceBand || list.priceBand || null,
      issueSize: d.issueSize ? `₹${d.issueSize} Crores` : null,
      issueType: d.issueType || null,
      listingAt: Array.isArray(d.exchanges) ? d.exchanges.join(', ') : null,
    },
    history,
    subscription: apiSubscription(d.subscriptions),
    gmpSources: gmp == null ? [] : [{
      source: 'ipowatch', gmp,
      updated: d.gmpHistory?.length ? ipowatchStamp([...d.gmpHistory].sort((a, b) => String(b.date).localeCompare(String(a.date)))[0].date) : null,
      precision: 'minute', url: slug ? `${config.source.baseUrl}/${slug}` : null,
    }],
  };
}

async function scrapeApi() {
  const today = todayIST();
  const res = await fetchJson('/api/ipo/GetIpoListing');
  const rows = res?.data ?? res?.result;
  if (!Array.isArray(rows) || !rows.length) throw new Error('GetIpoListing returned no IPOs');

  const errors = [];
  const staleBefore = addDays(today, -3);
  const ipos = await mapLimit(rows, config.detailConcurrency, async (row) => {
    let detail = null;
    const closed = parseFullDate(row.closeDate);
    if (closed && closed < staleBefore) return apiToIpo(row, null, today); // long closed: skip the detail call
    try {
      const r = await fetchJson(`/api/ipo/${row.id}`);
      detail = Array.isArray(r?.data) ? r.data[0] : r?.data;
    } catch (err) { errors.push(err.message); }
    return apiToIpo(row, detail, today);
  });

  // Cross-check with other GMP sites and headline the freshest quote.
  const extra = await fetchExtraSources(config.requestTimeoutMs);
  errors.push(...extra.errors);
  mergeSources(ipos, extra.records, addDays(today, -3));

  ipos.sort((a, b) => (a.close || '9999').localeCompare(b.close || '9999') || a.name.localeCompare(b.name));
  return {
    generatedAt: new Date().toISOString(),
    today,
    nextWorkingDay: nextWorkingDay(today),
    holidays: [...HOLIDAYS].sort(),
    historyDays: config.historyDays,
    source: `${API}/api/ipo/GetIpoListing`,
    errors,
    ipos,
  };
}

/** API first; fall back to the legacy HTML tables if the API ever changes/disappears. */
export async function scrape() {
  try {
    return await scrapeApi();
  } catch (apiErr) {
    console.warn('API scrape failed (' + apiErr.message + '), trying legacy HTML…');
    const data = await scrapeHtml();
    data.errors.unshift('api: ' + apiErr.message);
    return data;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  try {
    const data = await scrape();
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, JSON.stringify(data, null, 2) + '\n');
    const closingToday = data.ipos.filter((i) => i.close === data.today).length;
    const closingNext = data.ipos.filter((i) => i.close === data.nextWorkingDay).length;
    console.log(`✓ ${data.ipos.length} IPOs · closing today ${closingToday} · next working day (${data.nextWorkingDay}) ${closingNext} · detail errors ${data.errors.length}`);
    for (const e of data.errors) console.warn('  ! ' + e);
  } catch (err) {
    console.error('✗ Scrape failed:', err.message);
    process.exit(1);
  }
}
