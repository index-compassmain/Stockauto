import fs from 'node:fs/promises';
import path from 'node:path';

const SNAPSHOT_PATH = path.resolve('data/market-snapshot.json');

// 0050 成分股代號清單（可隨每季成分股調整同步更新）
const CODE_0050 = new Set([
  '2330', '2454', '2317', '2308', '3711', '2383', '1303', '2891', '2881', '2303',
  '2882', '3037', '3017', '2345', '2887', '2885', '2382', '2412', '2884', '2327',
  '2886', '2357', '2890', '3443', '3231', '2883', '6669', '2360', '2408', '3653',
  '2301', '6446', '2892', '2880', '3008', '1216', '2059', '2344', '2395', '4958',
  '2603', '5880', '2368', '3665', '2449', '4904', '3045', '7769', '8046', '6505'
]);

function parseNum(val) {
  if (val === null || val === undefined) return NaN;
  const cleaned = String(val).replace(/,/g, '').trim();
  if (!cleaned || cleaned === '--' || cleaned === '-') return NaN;
  return Number(cleaned);
}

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
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// 1. 計算上市 0050 成分股加總平均融資維持率
async function computeTwse0050MarginRatio() {
  const [quotesRaw, marginRaw] = await Promise.all([
    fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL'),
    fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/MI_MARGN')
  ]);

  const closeByCode = new Map();
  for (const row of Array.isArray(quotesRaw) ? quotesRaw : []) {
    const code = String(row.Code || row['證券代號'] || '').trim();
    const close = parseNum(row.ClosingPrice ?? row['收盤價']);
    if (CODE_0050.has(code) && Number.isFinite(close) && close > 0) {
      closeByCode.set(code, close);
    }
  }

  const ratios = [];
  for (const row of Array.isArray(marginRaw) ? marginRaw : []) {
    const code = String(row['股票代號'] || row.Code || '').trim();
    if (!CODE_0050.has(code)) continue;

    const close = closeByCode.get(code);
    // TWSE MI_MARGN OpenAPI 欄位：融資今日餘額（張）、融資限額等；若無直接金額欄位則比對資券報表
    const marginLots = parseNum(row['融資今日餘額'] ?? row.MarginPurchaseTodayBalance);
    const marginAmtThousand = parseNum(row['融資今日餘額金額'] ?? row['融資金額'] ?? row.MarginPurchaseTodayAmount);

    if (!Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(marginLots) || marginLots <= 0) continue;
    if (!Number.isFinite(marginAmtThousand) || marginAmtThousand <= 0) continue;

    // 擔保品市值（元） / 融資金額（元） * 100%
    const collateralValue = close * marginLots * 1000;
    const marginAmtNtd = marginAmtThousand * 1000;
    const ratioPct = (collateralValue / marginAmtNtd) * 100;

    if (Number.isFinite(ratioPct) && ratioPct > 50 && ratioPct < 500) {
      ratios.push(ratioPct);
    }
  }

  if (ratios.length === 0) return null;
  const avg = ratios.reduce((acc, v) => acc + v, 0) / ratios.length;
  return {
    ratio: Number(avg.toFixed(1)),
    validCount: ratios.length
  };
}

// 2. 計算上櫃前 100 大市值加總平均融資維持率
async function computeTpexTop100MarginRatio() {
  const [quotesRaw, marginRaw] = await Promise.all([
    fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes'),
    fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_margin_balance')
  ]);

  const candidates = [];
  for (const row of Array.isArray(quotesRaw) ? quotesRaw : []) {
    const code = String(row.SecuritiesCompanyCode || row['代號'] || '').trim();
    if (!/^\d{4}$/.test(code)) continue;
    const close = parseNum(row.Close ?? row['收盤']);
    const issuedShares = parseNum(row.IssuedShares ?? row['發行股數'] ?? row.ListedShares);
    if (!Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(issuedShares) || issuedShares <= 0) continue;

    candidates.push({
      code,
      close,
      marketCap: close * issuedShares
    });
  }

  // 依市值由大到小排序取前 100 大
  candidates.sort((a, b) => b.marketCap - a.marketCap);
  const top100Map = new Map(candidates.slice(0, 100).map(item => [item.code, item]));

  const ratios = [];
  for (const row of Array.isArray(marginRaw) ? marginRaw : []) {
    const code = String(row.SecuritiesCompanyCode || row['代號'] || '').trim();
    const info = top100Map.get(code);
    if (!info) continue;

    const marginLots = parseNum(row.MarginPurchaseBalance ?? row['資餘額']);
    const marginAmtThousand = parseNum(row.MarginPurchaseAmount ?? row['資餘額金額'] ?? row['融資金額']);

    if (!Number.isFinite(marginLots) || marginLots <= 0) continue;
    if (!Number.isFinite(marginAmtThousand) || marginAmtThousand <= 0) continue;

    const collateralValue = info.close * marginLots * 1000;
    const marginAmtNtd = marginAmtThousand * 1000;
    const ratioPct = (collateralValue / marginAmtNtd) * 100;

    if (Number.isFinite(ratioPct) && ratioPct > 50 && ratioPct < 500) {
      ratios.push(ratioPct);
    }
  }

  if (ratios.length === 0) return null;
  const avg = ratios.reduce((acc, v) => acc + v, 0) / ratios.length;
  return {
    ratio: Number(avg.toFixed(1)),
    validCount: ratios.length
  };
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

  const [twseRes, tpexRes] = await Promise.all([
    computeTwse0050MarginRatio().catch(err => {
      console.warn('[WARN] TWSE 0050 margin fetch failed:', err.message);
      return null;
    }),
    computeTpexTop100MarginRatio().catch(err => {
      console.warn('[WARN] TPEx Top 100 margin fetch failed:', err.message);
      return null;
    })
  ]);

  const todayStr = new Date().toISOString().slice(0, 10);
  const lastUpdatedDate = snapshot.marginMeta?.updatedAt ? String(snapshot.marginMeta.updatedAt).slice(0, 10) : '';

  if (twseRes) {
    if (typeof snapshot.marginRatio === 'number' && Number.isFinite(snapshot.marginRatio) && lastUpdatedDate && lastUpdatedDate !== todayStr) {
      snapshot.prevMarginRatio = snapshot.marginRatio;
    }
    snapshot.marginRatio = twseRes.ratio;
  }
  if (tpexRes) {
    if (typeof snapshot.otcMarginRatio === 'number' && Number.isFinite(snapshot.otcMarginRatio) && lastUpdatedDate && lastUpdatedDate !== todayStr) {
      snapshot.prevOtcMarginRatio = snapshot.otcMarginRatio;
    }
    snapshot.otcMarginRatio = tpexRes.ratio;
  }
  snapshot.marginMeta = {
    updatedAt: new Date().toISOString(),
    twse0050ValidCount: twseRes?.validCount ?? snapshot.marginMeta?.twse0050ValidCount ?? 0,
    tpexTop100ValidCount: tpexRes?.validCount ?? snapshot.marginMeta?.tpexTop100ValidCount ?? 0
  };

  await spxUpdatePromise;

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
    spxMeta: snapshot.spxMeta
  });
}

main();
