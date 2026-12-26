import fs from 'node:fs/promises';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';

const SNAPSHOT_PATH = path.resolve('data/market-snapshot.json');

// ---------------------------------------------------------------------------
// 融資維持率：官方全市場口徑（Option A）
//   上市融資維持率 = Σ(收盤價 × 融資今日餘額(張) × 1000) / (上市融資金額合計(仟元) × 1000) × 100%
//   上櫃融資維持率 = Σ(收盤價 × 資餘額(張) × 1000) / (上櫃融資金合計(仟元) × 1000) × 100%
//   - 收盤價為 '--'／無成交或融資餘額 <= 0 的個股略過（與 MacroMicro／Blave 公布口徑一致）
//   - 以 Asia/Taipei 今天往前最多 12 個日曆日（略過週六、週日），上市與上櫃各自找出最近 2 個有效交易日
//   - 任一交易所抓取失敗或不足 2 個有效交易日：保留快照既有數值，不清除
// ---------------------------------------------------------------------------
const MARGIN_LOOKBACK_DAYS = 12;
const MARGIN_REQUIRED_DAYS = 2;
const MARGIN_RATIO_MIN = 50;
const MARGIN_RATIO_MAX = 400;
const TWSE_TIMEOUT_MS = 20000;
const TPEX_BALANCE_TIMEOUT_MS = 20000;
const TPEX_QUOTES_TIMEOUT_MS = 35000;
const REQUEST_GAP_MS = 400;

function parseNum(val) {
  if (val === null || val === undefined) return NaN;
  const cleaned = String(val).replace(/,/g, '').replace(/<[^>]*>/g, '').trim();
  if (!cleaned || /^-+$/.test(cleaned) || cleaned === '---') return NaN;
  return Number(cleaned);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fetchJson(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; IndexCompassBot/1.0)',
        'Accept': 'application/json'
      }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (_) {
      throw new Error(`Non-JSON response for ${url}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

// 網路錯誤重試一次；仍失敗則拋出，由呼叫端保留既有數值
async function fetchJsonWithRetry(url, timeoutMs) {
  try {
    return await fetchJson(url, timeoutMs);
  } catch (err) {
    console.warn(`[WARN] Retry after fetch error: ${err.message}`);
    await sleep(1500);
    return await fetchJson(url, timeoutMs);
  }
}

function taipeiTodayUtcMs() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const get = type => Number(parts.find(p => p.type === type)?.value);
  return Date.UTC(get('year'), get('month') - 1, get('day'));
}

// 由今天（台北）往前 0..MARGIN_LOOKBACK_DAYS 天，略過週六日，新到舊
function candidateWeekdays() {
  const today = taipeiTodayUtcMs();
  const out = [];
  for (let back = 0; back <= MARGIN_LOOKBACK_DAYS; back++) {
    const d = new Date(today - back * 86400000);
    const wd = d.getUTCDay();
    if (wd === 0 || wd === 6) continue;
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function isSaneRatio(v) {
  return Number.isFinite(v) && v > MARGIN_RATIO_MIN && v < MARGIN_RATIO_MAX;
}

function round1(v) {
  return Number(v.toFixed(1));
}

// 上市：單日全市場融資維持率；非交易日回傳 null；網路錯誤拋出
async function computeTwseDay(isoDate) {
  const ymd = isoDate.replace(/-/g, '');
  const margin = await fetchJsonWithRetry(
    `https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${ymd}&selectType=ALL&response=json`,
    TWSE_TIMEOUT_MS
  );
  if (!margin || margin.stat !== 'OK' || String(margin.date) !== ymd || !Array.isArray(margin.tables)) return null;
  const summary = margin.tables[0]?.data;
  const detail = margin.tables.find(t => Array.isArray(t?.fields) && t.fields[0] === '代號' && Array.isArray(t.data));
  if (!Array.isArray(summary) || !detail || detail.data.length === 0) return null;
  const amtRow = summary.find(r => Array.isArray(r) && String(r[0]).includes('融資金額'));
  const totalAmtThousand = parseNum(amtRow?.[5]);
  if (!Number.isFinite(totalAmtThousand) || totalAmtThousand <= 0) return null;

  await sleep(REQUEST_GAP_MS);
  const quotes = await fetchJsonWithRetry(
    `https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`,
    TWSE_TIMEOUT_MS
  );
  if (!quotes || quotes.stat !== 'OK' || String(quotes.date) !== ymd || !Array.isArray(quotes.tables)) return null;
  const quoteTable = quotes.tables.find(t => Array.isArray(t?.fields) && t.fields[0] === '證券代號' && Array.isArray(t.data));
  if (!quoteTable || quoteTable.data.length === 0) return null;

  const closeByCode = new Map();
  for (const row of quoteTable.data) {
    closeByCode.set(String(row[0]).trim(), parseNum(row[8]));
  }

  let collateral = 0;
  let validCount = 0;
  for (const row of detail.data) {
    const code = String(row[0]).trim();
    const lots = parseNum(row[6]);
    const close = closeByCode.get(code);
    if (!Number.isFinite(lots) || lots <= 0) continue;
    if (!Number.isFinite(close) || close <= 0) continue;
    collateral += close * lots * 1000;
    validCount++;
  }
  if (validCount === 0) return null;
  const ratio = (collateral / (totalAmtThousand * 1000)) * 100;
  if (!isSaneRatio(ratio)) {
    console.warn(`[WARN] TWSE ${isoDate} ratio ${ratio} outside (${MARGIN_RATIO_MIN}, ${MARGIN_RATIO_MAX}); skipped.`);
    return null;
  }
  return { date: isoDate, ratio, validCount };
}

// 上櫃：單日全市場融資維持率；非交易日回傳 null；網路錯誤拋出
async function computeTpexDay(isoDate) {
  const slash = isoDate.replace(/-/g, '/');
  const ymd = isoDate.replace(/-/g, '');
  const balance = await fetchJsonWithRetry(
    `https://www.tpex.org.tw/www/zh-tw/margin/balance?date=${slash}&response=json`,
    TPEX_BALANCE_TIMEOUT_MS
  );
  const table = balance?.tables?.[0];
  if (!balance || String(balance.date) !== ymd || !table || !Array.isArray(table.data) || table.data.length === 0) return null;
  const amtRow = (Array.isArray(table.summary) ? table.summary : []).find(r => Array.isArray(r) && String(r[1]).includes('融資金'));
  const totalAmtThousand = parseNum(amtRow?.[6]);
  if (!Number.isFinite(totalAmtThousand) || totalAmtThousand <= 0) return null;

  await sleep(REQUEST_GAP_MS);
  const quotes = await fetchJsonWithRetry(
    `https://www.tpex.org.tw/www/zh-tw/afterTrading/dailyQuotes?date=${slash}&response=json`,
    TPEX_QUOTES_TIMEOUT_MS
  );
  if (!quotes || String(quotes.date) !== ymd || !Array.isArray(quotes.tables)) return null;
  const closeByCode = new Map();
  let quoteRows = 0;
  for (const t of quotes.tables) {
    if (!Array.isArray(t?.fields) || t.fields[0] !== '代號' || !Array.isArray(t.data)) continue;
    for (const row of t.data) {
      closeByCode.set(String(row[0]).trim(), parseNum(row[2]));
      quoteRows++;
    }
  }
  if (quoteRows === 0) return null;

  let collateral = 0;
  let validCount = 0;
  for (const row of table.data) {
    const code = String(row[0]).trim();
    const lots = parseNum(row[6]);
    const close = closeByCode.get(code);
    if (!Number.isFinite(lots) || lots <= 0) continue;
    if (!Number.isFinite(close) || close <= 0) continue;
    collateral += close * lots * 1000;
    validCount++;
  }
  if (validCount === 0) return null;
  const ratio = (collateral / (totalAmtThousand * 1000)) * 100;
  if (!isSaneRatio(ratio)) {
    console.warn(`[WARN] TPEx ${isoDate} ratio ${ratio} outside (${MARGIN_RATIO_MIN}, ${MARGIN_RATIO_MAX}); skipped.`);
    return null;
  }
  return { date: isoDate, ratio, validCount };
}

// 依序往回找最近 2 個有效交易日（循序請求，避免被交易所限流）
async function findLatestTwoDays(label, computeDay) {
  const found = [];
  for (const isoDate of candidateWeekdays()) {
    const day = await computeDay(isoDate);
    await sleep(REQUEST_GAP_MS);
    if (!day) {
      console.log(`[${label}] ${isoDate}: no trading data, skipped.`);
      continue;
    }
    console.log(`[${label}] ${isoDate}: ratio ${day.ratio.toFixed(4)}% (${day.validCount} stocks)`);
    found.push(day);
    if (found.length >= MARGIN_REQUIRED_DAYS) break;
  }
  if (found.length < MARGIN_REQUIRED_DAYS) {
    throw new Error(`${label}: only ${found.length} valid trading day(s) within ${MARGIN_LOOKBACK_DAYS} days`);
  }
  return { latest: found[0], prev: found[1] };
}

// ---------------------------------------------------------------------------
// 3. S&P 500 日線序列（伺服器端直接抓取，不經瀏覽器 CORS 代理）
//    - 主要：Yahoo Finance ^GSPC 日線（2y）
//    - 補充／備援：FRED SP500 CSV（通常比 Yahoo 慢一個交易日）
//    - 合併規則：以 FRED 為底，Yahoo 覆蓋同日並補上較新的交易日，依日期由舊到新排序
//    - RSP：Yahoo RSP 最新收盤，寫入 rspClose
//    輸出格式與 index.html 的 normalizeSnapshotSpxSeries 完全相容：
//    { date: 'YYYY-MM-DD', md: 'MM/DD', close, chg, volume }
// ---------------------------------------------------------------------------
const SPX_SERIES_MAX_POINTS = 400;
const SPX_FETCH_TIMEOUT_MS = 20000;

async function fetchTextDirect(url, accept = '*/*', timeoutMs = SPX_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept': accept
      }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function isoDateInExchangeTz(epochSec, offsetSec) {
  const d = new Date((epochSec + offsetSec) * 1000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

function parseYahooDailyChart(json) {
  const result = json?.chart?.result?.[0];
  if (!result) return [];
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp : [];
  const quote = result?.indicators?.quote?.[0] || {};
  const closes = Array.isArray(quote.close) ? quote.close : [];
  const vols = Array.isArray(quote.volume) ? quote.volume : [];
  const offsetSec = Number(result?.meta?.gmtoffset) || 0;
  const byDate = new Map();
  for (let i = 0; i < timestamps.length; i++) {
    const c = closes[i];
    if (typeof c !== 'number' || !Number.isFinite(c) || c <= 0 || !timestamps[i]) continue;
    const date = isoDateInExchangeTz(timestamps[i], offsetSec);
    const vol = Number(vols[i]);
    byDate.set(date, { date, close: Number(c.toFixed(2)), volume: Number.isFinite(vol) && vol > 0 ? vol : 0 });
  }
  // 收盤後 meta 的最新價若屬於更新的交易日，補上該日
  const meta = result?.meta || {};
  const mktTime = Number(meta.regularMarketTime);
  const mktPrice = Number(meta.regularMarketPrice);
  if (byDate.size && Number.isFinite(mktTime) && Number.isFinite(mktPrice) && mktPrice > 0) {
    const iso = isoDateInExchangeTz(mktTime, offsetSec);
    const lastDate = Array.from(byDate.keys()).sort().pop();
    if (iso >= lastDate) {
      const prev = byDate.get(iso);
      byDate.set(iso, { date: iso, close: Number(mktPrice.toFixed(2)), volume: prev?.volume || 0 });
    }
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchYahooDailySeries(symbol, range = '2y') {
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  let lastErr = null;
  for (const host of hosts) {
    const url = 'https://' + host + '/v8/finance/chart/' + encodeURIComponent(symbol) + '?interval=1d&range=' + range;
    try {
      const txt = await fetchTextDirect(url, 'application/json');
      const series = parseYahooDailyChart(JSON.parse(txt));
      if (series.length) return series;
      lastErr = new Error('empty series from ' + host);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Yahoo ' + symbol + ' unavailable');
}

function parseFredSpxCsv(csv) {
  if (!csv || !csv.includes('observation_date')) return [];
  const out = [];
  for (const line of csv.trim().split(/\r?\n/).slice(1)) {
    const [dtStr, valStr] = line.split(',');
    const date = String(dtStr || '').trim();
    const val = String(valStr || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !val || val === '.') continue;
    const close = Number(val);
    if (!Number.isFinite(close) || close <= 0) continue;
    out.push({ date, close: Number(close.toFixed(2)), volume: 0 });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

async function fetchFredSpxSeries() {
  const txt = await fetchTextDirect('https://fred.stlouisfed.org/graph/fredgraph.csv?id=SP500', 'text/csv,*/*');
  const series = parseFredSpxCsv(txt);
  if (!series.length) throw new Error('FRED SP500 CSV empty or unexpected format');
  return series;
}

function mergeSpxSources(fredSeries, yahooSeries) {
  const map = new Map();
  for (const item of fredSeries || []) map.set(item.date, item);
  for (const item of yahooSeries || []) map.set(item.date, item); // Yahoo 覆蓋同日
  const sorted = Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  return sorted.map((item, idx) => {
    const prev = idx > 0 ? sorted[idx - 1].close : item.close;
    return {
      date: item.date,
      md: item.date.slice(5).replace('-', '/'),
      close: Number(item.close.toFixed(2)),
      chg: Number((item.close - prev).toFixed(2)),
      volume: Number(item.volume) || 0
    };
  });
}

function existingSpxLastDate(snapshot) {
  const raw = Array.isArray(snapshot.spxSeries) ? snapshot.spxSeries : [];
  let last = '';
  for (const item of raw) {
    const d = Array.isArray(item) ? item[0] : (item?.date || item?.tradeDate);
    const s = String(d || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) && s > last) last = s;
  }
  return last;
}

async function updateSpxSnapshot(snapshot) {
  const [yahooRes, fredRes, rspRes] = await Promise.allSettled([
    fetchYahooDailySeries('^GSPC', '2y'),
    fetchFredSpxSeries(),
    fetchYahooDailySeries('RSP', '1mo')
  ]);
  const yahooSeries = yahooRes.status === 'fulfilled' ? yahooRes.value : [];
  const fredSeries = fredRes.status === 'fulfilled' ? fredRes.value : [];
  if (yahooRes.status === 'rejected') console.warn('[WARN] Yahoo ^GSPC fetch failed:', yahooRes.reason?.message);
  if (fredRes.status === 'rejected') console.warn('[WARN] FRED SP500 fetch failed:', fredRes.reason?.message);
  if (rspRes.status === 'rejected') console.warn('[WARN] Yahoo RSP fetch failed:', rspRes.reason?.message);

  const merged = mergeSpxSources(fredSeries, yahooSeries);
  if (merged.length >= 20) {
    const trimmed = merged.slice(-SPX_SERIES_MAX_POINTS);
    const lastItem = trimmed[trimmed.length - 1];
    const prevLast = existingSpxLastDate(snapshot);
    if (prevLast && lastItem.date < prevLast) {
      console.warn('[WARN] Fetched S&P series ends on ' + lastItem.date + ', older than existing ' + prevLast + '; keeping existing spxSeries/spxClose.');
    } else {
      const yahooLast = yahooSeries.length ? yahooSeries[yahooSeries.length - 1].date : '';
      const fredLast = fredSeries.length ? fredSeries[fredSeries.length - 1].date : '';
      let source = 'FRED SP500';
      if (yahooLast && fredLast) source = 'Yahoo ^GSPC + FRED SP500';
      else if (yahooLast) source = 'Yahoo ^GSPC';
      snapshot.spxSeries = trimmed;
      snapshot.spxClose = Number(lastItem.close.toFixed(2));
      snapshot.spxMeta = {
        updatedAt: new Date().toISOString(),
        latestDate: lastItem.date,
        source,
        count: trimmed.length
      };
    }
  } else {
    console.warn('[WARN] S&P 500 series unavailable or too short; keeping existing spxSeries/spxClose.');
  }

  if (rspRes.status === 'fulfilled' && rspRes.value.length) {
    const rspLast = rspRes.value[rspRes.value.length - 1];
    snapshot.rspClose = Number(rspLast.close.toFixed(2));
  } else {
    console.warn('[WARN] RSP close unavailable; keeping existing rspClose.');
  }
}

// ---------------------------------------------------------------------------
// 4. VIX 恐慌指數：Yahoo ^VIX 最新有效收盤（略過假日等 null 值），寫入 vixClose
//    抓取失敗或數值不合理時保留既有 vixClose，不影響融資維持率與標普 500
// ---------------------------------------------------------------------------
const VIX_MIN = 5;
const VIX_MAX = 150;

async function updateVixSnapshot(snapshot) {
  try {
    const series = await fetchYahooDailySeries('^VIX', '1mo');
    const last = series.length ? Number(series[series.length - 1].close) : NaN;
    if (Number.isFinite(last) && last > VIX_MIN && last < VIX_MAX) {
      snapshot.vixClose = Number(last.toFixed(2));
      // 前一有效交易日收盤：供前端顯示與前日比較（▲/▼）
      const prev = series.length >= 2 ? Number(series[series.length - 2].close) : NaN;
      if (Number.isFinite(prev) && prev > VIX_MIN && prev < VIX_MAX) {
        snapshot.prevVixClose = Number(prev.toFixed(2));
      } else {
        console.warn('[WARN] Yahoo ^VIX previous close unavailable or outside (' + VIX_MIN + ', ' + VIX_MAX + '); keeping existing prevVixClose.');
      }
      return;
    }
    console.warn('[WARN] Yahoo ^VIX close unavailable or outside (' + VIX_MIN + ', ' + VIX_MAX + '); keeping existing vixClose/prevVixClose.');
  } catch (err) {
    console.warn('[WARN] Yahoo ^VIX fetch failed; keeping existing vixClose/prevVixClose:', err.message);
  }
}


// ---------------------------------------------------------------------------
// 5. S&P 500 成分股廣度（快線 mm20＝站上 20 日均線比例、慢線 s5fi50＝站上 50 日均線比例）
//    - 成分股清單：datasets/s-and-p-500-companies CSV → Wikipedia constituents 表格（備援）
//    - 個股日線：Yahoo Finance v8 chart（query1 → query2），併發池抓取，失敗重試一次
//    - 以 spxSeries 最新 2 個交易日為基準日對齊，個股必須在基準日當天有有效收盤才列入
//    - 覆蓋率（20D 與 50D、最新日與前一日）皆需 >= 400 檔且數值在 0～100，否則保留既有廣度欄位
// ---------------------------------------------------------------------------
const BREADTH_SOURCE_LABEL = 'S&P 500 成分股實算';
const BREADTH_MIN_COVERAGE = 400;
const BREADTH_MIN_TICKERS = 450;
const BREADTH_MAX_TICKERS = 520;
const BREADTH_CONCURRENCY = 18;
const BREADTH_TIMEOUT_MS = 10000;
const BREADTH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const BREADTH_FIELDS = ['tradeDate', 'labelDate', 'sourceLabel', 'mm20', 'prevMm20', 's5fi50', 'prevS5fi50', 'tvUpdatedAt'];

async function fetchBreadthText(url, timeoutMs = BREADTH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': BREADTH_UA, 'Accept': 'text/csv,application/json,text/html,*/*' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeYahooSymbol(sym) {
  return String(sym || '').trim().toUpperCase().replace(/\./g, '-');
}

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseConstituentsCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (!lines.length || !/^symbol\b/i.test(lines[0].trim())) return [];
  return lines.slice(1).map(l => parseCsvLine(l)[0]).filter(Boolean);
}

function parseWikipediaConstituents(html) {
  const h = String(html || '');
  const start = h.indexOf('id="constituents"');
  if (start < 0) return [];
  const end = h.indexOf('</table>', start);
  const table = h.slice(start, end < 0 ? undefined : end);
  const rows = table.match(/<tr[\s\S]*?<\/tr>/g) || [];
  const out = [];
  for (const row of rows.slice(1)) {
    const cell = row.match(/<td[^>]*>([\s\S]*?)<\/td>/);
    if (!cell) continue;
    const sym = cell[1].replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').trim();
    if (sym) out.push(sym);
  }
  return out;
}

function cleanTickerList(list) {
  const set = new Set();
  for (const raw of list || []) {
    const s = normalizeYahooSymbol(raw);
    if (/^[A-Z][A-Z0-9-]{0,9}$/.test(s)) set.add(s);
  }
  return Array.from(set);
}

async function fetchSp500Constituents() {
  const sources = [
    ['datasets/s-and-p-500-companies CSV', 'https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv', parseConstituentsCsv],
    ['Wikipedia constituents', 'https://en.wikipedia.org/wiki/List_of_S%26P_500_companies', parseWikipediaConstituents]
  ];
  const errors = [];
  for (const [name, url, parser] of sources) {
    try {
      const tickers = cleanTickerList(parser(await fetchBreadthText(url, 15000)));
      if (tickers.length >= BREADTH_MIN_TICKERS && tickers.length <= BREADTH_MAX_TICKERS) {
        return { tickers, source: name };
      }
      errors.push(name + ': unexpected ticker count ' + tickers.length);
    } catch (err) {
      errors.push(name + ': ' + err.message);
    }
  }
  throw new Error('S&P 500 constituent list unavailable (' + errors.join('; ') + ')');
}

function parseYahooClosesByDate(json) {
  const result = json?.chart?.result?.[0];
  if (!result || !Array.isArray(result.timestamp)) return null;
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes)) return null;
  const offsetSec = Number(result?.meta?.gmtoffset) || 0;
  const map = new Map();
  for (let i = 0; i < result.timestamp.length; i++) {
    const c = closes[i];
    if (typeof c !== 'number' || !Number.isFinite(c) || c <= 0 || !result.timestamp[i]) continue;
    map.set(isoDateInExchangeTz(result.timestamp[i], offsetSec), c);
  }
  return map;
}

async function fetchConstituentCloses(symbol) {
  const hosts = ['query1', 'query2', 'query1'];
  let lastErr = null;
  for (let attempt = 0; attempt < hosts.length; attempt++) {
    if (attempt > 0) await sleep(attempt === 1 ? 300 : 1200);
    const url = 'https://' + hosts[attempt] + '.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=6mo&interval=1d';
    try {
      const map = parseYahooClosesByDate(JSON.parse(await fetchBreadthText(url)));
      if (map && map.size) return map;
      lastErr = new Error('empty series');
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('unavailable');
}

async function fetchAllConstituentCloses(tickers) {
  const closes = new Map();
  const failed = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(BREADTH_CONCURRENCY, tickers.length) }, async () => {
    while (next < tickers.length) {
      const sym = tickers[next++];
      try {
        closes.set(sym, await fetchConstituentCloses(sym));
      } catch (err) {
        failed.push(sym);
      }
    }
  });
  await Promise.all(workers);
  return { closes, failed };
}

// 個股在 targetDate 當天須有有效收盤；SMA 取截至 targetDate（含）的最後 N 筆有效收盤
function computeBreadthForDate(closesBySymbol, targetDate) {
  let above20 = 0, total20 = 0, above50 = 0, total50 = 0;
  for (const map of closesBySymbol.values()) {
    if (!map.has(targetDate)) continue;
    const series = Array.from(map.entries())
      .filter(([d]) => d <= targetDate)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([, c]) => c);
    const last = series[series.length - 1];
    if (series.length >= 20) {
      const sma20 = series.slice(-20).reduce((s, v) => s + v, 0) / 20;
      total20++;
      if (last > sma20) above20++;
    }
    if (series.length >= 50) {
      const sma50 = series.slice(-50).reduce((s, v) => s + v, 0) / 50;
      total50++;
      if (last > sma50) above50++;
    }
  }
  const pct = (a, t) => (t > 0 ? Number(((a / t) * 100).toFixed(2)) : null);
  return { date: targetDate, mm20: pct(above20, total20), s5fi50: pct(above50, total50), above20, total20, above50, total50 };
}

function spxSeriesDates(snapshot) {
  const raw = Array.isArray(snapshot.spxSeries) ? snapshot.spxSeries : [];
  const set = new Set();
  for (const item of raw) {
    const d = String((Array.isArray(item) ? item[0] : (item?.date || item?.tradeDate)) || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) set.add(d);
  }
  return Array.from(set).sort();
}

function isBreadthPct(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
}


// ---------------------------------------------------------------------------
// 5a. TradingView 公開圖表資料（免登入）：INDEX:MMTW（快線）與 INDEX:S5FI（慢線）日線收盤
//    - TradingView 的 INDEX:MMTW / INDEX:S5FI 上游為 Barchart；Barchart 網頁與 proxies 對伺服器請求回 WAF challenge / 403
//    - 公開 symbol 頁 HTML 只內嵌最新一根 daily_bar（無前一日），歷史日線由 TradingView 公開 chart websocket 提供
//    - 以 node:tls 手寫最小 WebSocket 客戶端，Node 20 可用、零外部套件、不需登入（unauthorized_user_token）
// ---------------------------------------------------------------------------
const TV_WS_HOST = 'data.tradingview.com';
const TV_WS_TIMEOUT_MS = 20000;
const TV_SOURCE_LABEL = 'TradingView MMTW / S5FI';

function fetchTradingViewDailyBars(symbol, bars = 15, timeoutMs = TV_WS_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const sock = tls.connect({ host: TV_WS_HOST, port: 443, servername: TV_WS_HOST });
    let handshakeDone = false;
    let buf = Buffer.alloc(0);
    let fragments = [];
    let msgBuf = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('TradingView websocket timeout for ' + symbol)), timeoutMs);

    const encodeFrame = (text) => {
      const payload = Buffer.from(text);
      const mask = crypto.randomBytes(4);
      let header;
      if (payload.length < 126) {
        header = Buffer.alloc(2);
        header[1] = 0x80 | payload.length;
      } else if (payload.length < 65536) {
        header = Buffer.alloc(4);
        header[1] = 0x80 | 126;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      header[0] = 0x81;
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      return Buffer.concat([header, mask, masked]);
    };
    const send = (m, p) => {
      const s = JSON.stringify({ m, p });
      sock.write(encodeFrame('~m~' + s.length + '~m~' + s));
    };

    const handleText = (text) => {
      msgBuf += text;
      const re = /~m~(\d+)~m~/g;
      const starts = [];
      let m;
      while ((m = re.exec(msgBuf))) starts.push({ idx: m.index, len: Number(m[1]), head: m[0].length });
      const chunks = [];
      let consumed = 0;
      for (const s of starts) {
        const start = s.idx + s.head;
        if (msgBuf.length < start + s.len) break;
        chunks.push(msgBuf.slice(start, start + s.len));
        consumed = start + s.len;
      }
      msgBuf = msgBuf.slice(consumed);
      for (const p of chunks) {
        if (p.startsWith('~h~')) { sock.write(encodeFrame(p)); continue; }
        let j;
        try { j = JSON.parse(p); } catch (_) { continue; }
        if (['symbol_error', 'series_error', 'critical_error', 'protocol_error'].includes(j.m)) {
          finish(new Error('TradingView error for ' + symbol + ': ' + p.slice(0, 200)));
          return;
        }
        if (j.m === 'timescale_update' || j.m === 'du') {
          const series = j.p && j.p[1] && j.p[1].sds_1 && j.p[1].sds_1.s;
          if (Array.isArray(series) && series.length) {
            const out = series.map(b => ({
              date: new Date(Number(b.v[0]) * 1000).toISOString().slice(0, 10),
              close: Number(b.v[4])
            }));
            finish(null, out);
            return;
          }
        }
      }
    };

    sock.on('secureConnect', () => {
      sock.write(
        'GET /socket.io/websocket?from=chart%2F&type=chart HTTP/1.1\r\n' +
        'Host: ' + TV_WS_HOST + '\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Origin: https://www.tradingview.com\r\n' +
        'User-Agent: ' + BREADTH_UA + '\r\n\r\n'
      );
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshakeDone) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.slice(0, idx).toString();
        if (!/^HTTP\/1\.1 101/.test(head)) {
          finish(new Error('TradingView websocket handshake failed: ' + head.split('\r\n')[0]));
          return;
        }
        handshakeDone = true;
        buf = buf.slice(idx + 4);
        const cs = 'cs_' + crypto.randomBytes(6).toString('hex');
        send('set_auth_token', ['unauthorized_user_token']);
        send('chart_create_session', [cs, '']);
        send('resolve_symbol', [cs, 'sym_1', '=' + JSON.stringify({ symbol, adjustment: 'splits' })]);
        send('create_series', [cs, 'sds_1', 's1', 'sym_1', '1D', bars, '']);
      }
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        const maskLen = masked ? 4 : 0;
        if (buf.length < off + maskLen + len) return;
        let payload = buf.slice(off + maskLen, off + maskLen + len);
        if (masked) {
          const mk = buf.slice(off, off + 4);
          payload = Buffer.from(payload.map((v, i) => v ^ mk[i % 4]));
        }
        buf = buf.slice(off + maskLen + len);
        if (opcode === 0x8) { finish(new Error('TradingView websocket closed before series for ' + symbol)); return; }
        if (opcode === 0x9) {
          // pong
          const pong = encodeFrame(payload.toString('utf8'));
          pong[0] = 0x8a;
          sock.write(pong);
          continue;
        }
        if (opcode === 0x1 || opcode === 0x0 || opcode === 0x2) {
          fragments.push(payload);
          if (fin) {
            handleText(Buffer.concat(fragments).toString('utf8'));
            fragments = [];
          }
        }
      }
    });
    sock.on('error', (e) => finish(e));
    sock.on('close', () => finish(new Error('TradingView socket closed before series for ' + symbol)));
  });
}

function pickTvClose(bars, date, symbol) {
  const bar = bars.find(b => b.date === date);
  if (!bar) throw new Error(symbol + ' has no daily bar for ' + date);
  const v = Number(Number(bar.close).toFixed(2));
  if (!isBreadthPct(v)) throw new Error(symbol + ' close outside 0..100 on ' + date + ': ' + bar.close);
  return v;
}

async function fetchTradingViewBreadth(latestDate, prevDate) {
  const [mmtw, s5fi] = await Promise.all([
    fetchTradingViewDailyBars('INDEX:MMTW', 15),
    fetchTradingViewDailyBars('INDEX:S5FI', 15)
  ]);
  return {
    mm20: pickTvClose(mmtw, latestDate, 'INDEX:MMTW'),
    prevMm20: pickTvClose(mmtw, prevDate, 'INDEX:MMTW'),
    s5fi50: pickTvClose(s5fi, latestDate, 'INDEX:S5FI'),
    prevS5fi50: pickTvClose(s5fi, prevDate, 'INDEX:S5FI')
  };
}

async function updateBreadthSnapshot(snapshot, spxReadyPromise) {
  const t0 = Date.now();
  const before = {};
  for (const k of BREADTH_FIELDS) before[k] = snapshot[k];
  const keepExisting = (reason) => {
    for (const k of BREADTH_FIELDS) {
      if (before[k] === undefined) delete snapshot[k];
      else snapshot[k] = before[k];
    }
    console.warn('[WARN] S&P 500 breadth not updated; keeping existing ' + BREADTH_FIELDS.join('/') + ' (tradeDate ' + (before.tradeDate ?? 'n/a') + '): ' + reason);
  };
  try {
    // 成分股清單與個股日線可與其他抓取並行；基準日需等 spxSeries 更新完成
    await spxReadyPromise;
    const dates = spxSeriesDates(snapshot);
    if (dates.length < 2) throw new Error('spxSeries has fewer than 2 trading dates');
    const latestDate = dates[dates.length - 1];
    const prevDate = dates[dates.length - 2];

    // 主要來源：TradingView INDEX:MMTW / INDEX:S5FI（與朋友的 TradingView Data window 同口徑）
    try {
      const tv = await fetchTradingViewBreadth(latestDate, prevDate);
      snapshot.tradeDate = latestDate;
      snapshot.labelDate = latestDate.slice(5).replace('-', '/');
      snapshot.sourceLabel = TV_SOURCE_LABEL;
      snapshot.mm20 = tv.mm20;
      snapshot.prevMm20 = tv.prevMm20;
      snapshot.s5fi50 = tv.s5fi50;
      snapshot.prevS5fi50 = tv.prevS5fi50;
      snapshot.tvUpdatedAt = new Date().toISOString();
      snapshot.breadthMeta = {
        tradeDate: latestDate,
        prevTradeDate: prevDate,
        method: 'TradingView public chart daily close: INDEX:MMTW (percent above 20-day MA) / INDEX:S5FI (S&P 500 percent above 50-day MA)',
        source: 'TradingView (Barchart upstream), no login',
        elapsedMs: Date.now() - t0
      };
      console.log('[Breadth] ' + latestDate + ': MMTW ' + tv.mm20 + '%, S5FI ' + tv.s5fi50 + '%; prev ' + prevDate + ': MMTW ' + tv.prevMm20 + '%, S5FI ' + tv.prevS5fi50 + '%; source ' + TV_SOURCE_LABEL + '; ' + (Date.now() - t0) + ' ms');
      return;
    } catch (tvErr) {
      console.warn('[WARN] TradingView MMTW/S5FI unavailable: ' + tvErr.message);
      // 快線不可用 S&P 500 成分股 20 日比例（S5TW 口徑）代替 MMTW，因此 TradingView 失敗時保留既有廣度欄位。
      keepExisting('TradingView MMTW/S5FI failed: ' + tvErr.message);
      return;
    }

  } catch (err) {
    keepExisting(err.message);
  }
}

async function main() {
  let snapshot = {};
  try {
    const existing = await fs.readFile(SNAPSHOT_PATH, 'utf8');
    snapshot = JSON.parse(existing);
  } catch (_) {}

  // 標普與融資各自獨立：任一方失敗都不影響另一方寫入
  const spxUpdatePromise = updateSpxSnapshot(snapshot).catch(err => {
    console.warn('[WARN] S&P 500 snapshot update failed; keeping existing values:', err.message);
  });

  const vixUpdatePromise = updateVixSnapshot(snapshot).catch(err => {
    console.warn('[WARN] VIX snapshot update failed; keeping existing vixClose:', err.message);
  });

  // 廣度：成分股抓取與融資／標普並行，基準日等標普序列更新後再對齊
  const breadthUpdatePromise = updateBreadthSnapshot(snapshot, spxUpdatePromise);

  const [twseRes, tpexRes] = await Promise.all([
    findLatestTwoDays('TWSE', computeTwseDay).catch(err => {
      console.warn('[WARN] TWSE whole-market margin failed; keeping existing marginRatio/prevMarginRatio:', err.message);
      return null;
    }),
    findLatestTwoDays('TPEx', computeTpexDay).catch(err => {
      console.warn('[WARN] TPEx whole-market margin failed; keeping existing otcMarginRatio/prevOtcMarginRatio:', err.message);
      return null;
    })
  ]);

  const prevMeta = snapshot.marginMeta && typeof snapshot.marginMeta === 'object' ? snapshot.marginMeta : {};

  if (twseRes) {
    snapshot.marginRatio = round1(twseRes.latest.ratio);
    snapshot.prevMarginRatio = round1(twseRes.prev.ratio);
  }
  if (tpexRes) {
    snapshot.otcMarginRatio = round1(tpexRes.latest.ratio);
    snapshot.prevOtcMarginRatio = round1(tpexRes.prev.ratio);
  }

  snapshot.marginMeta = {
    updatedAt: new Date().toISOString(),
    method: 'official-whole-market',
    twseTradeDate: twseRes ? twseRes.latest.date : (prevMeta.twseTradeDate ?? null),
    twsePrevTradeDate: twseRes ? twseRes.prev.date : (prevMeta.twsePrevTradeDate ?? null),
    twseValidCount: twseRes ? twseRes.latest.validCount : (prevMeta.twseValidCount ?? 0),
    tpexTradeDate: tpexRes ? tpexRes.latest.date : (prevMeta.tpexTradeDate ?? null),
    tpexPrevTradeDate: tpexRes ? tpexRes.prev.date : (prevMeta.tpexPrevTradeDate ?? null),
    tpexValidCount: tpexRes ? tpexRes.latest.validCount : (prevMeta.tpexValidCount ?? 0)
  };

  await spxUpdatePromise;
  await vixUpdatePromise;
  await breadthUpdatePromise;

  await fs.mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
  await fs.writeFile(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  console.log('Updated market-snapshot.json:', {
    marginRatio: snapshot.marginRatio,
    prevMarginRatio: snapshot.prevMarginRatio,
    otcMarginRatio: snapshot.otcMarginRatio,
    prevOtcMarginRatio: snapshot.prevOtcMarginRatio,
    marginMeta: snapshot.marginMeta,
    spxClose: snapshot.spxClose,
    rspClose: snapshot.rspClose,
    spxSeriesCount: Array.isArray(snapshot.spxSeries) ? snapshot.spxSeries.length : 0,
    spxMeta: snapshot.spxMeta,
    vixClose: snapshot.vixClose,
    prevVixClose: snapshot.prevVixClose,
    tradeDate: snapshot.tradeDate,
    labelDate: snapshot.labelDate,
    sourceLabel: snapshot.sourceLabel,
    mm20: snapshot.mm20,
    prevMm20: snapshot.prevMm20,
    s5fi50: snapshot.s5fi50,
    prevS5fi50: snapshot.prevS5fi50,
    breadthMeta: snapshot.breadthMeta
  });
}

main();
