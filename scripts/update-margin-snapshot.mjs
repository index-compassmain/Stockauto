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

async function main() {
  let snapshot = {};
  try {
    const existing = await fs.readFile(SNAPSHOT_PATH, 'utf8');
    snapshot = JSON.parse(existing);
  } catch (_) {}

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

  await fs.mkdir(path.dirname(SNAPSHOT_PATH), { recursive: true });
  await fs.writeFile(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  console.log('Updated market-snapshot.json:', {
    marginRatio: snapshot.marginRatio,
    prevMarginRatio: snapshot.prevMarginRatio,
    otcMarginRatio: snapshot.otcMarginRatio,
    prevOtcMarginRatio: snapshot.prevOtcMarginRatio,
    marginMeta: snapshot.marginMeta
  });
}

main();
