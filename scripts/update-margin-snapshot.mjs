import fs from 'node:fs/promises';
import path from 'node:path';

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
    prevVixClose: snapshot.prevVixClose
  });
}

main();
