import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT_PATH = resolve(__dirname, '..', 'data', 'market-snapshot.json');

const CORE_15_BASKETS = [
  { id: 'c01', name: '晶圓代工／先進製程', cat: '核心細分', tickers: ['2330.TW', '2303.TW', '5347.TWO', '3711.TW'] },
  { id: 'c02', name: 'IC 設計',           cat: '核心細分', tickers: ['2454.TW', '3034.TW', '2379.TW', '3443.TW'] },
  { id: 'c03', name: 'AI 伺服器／散熱',   cat: '核心細分', tickers: ['2382.TW', '3231.TW', '3017.TW', '3324.TWO'] },
  { id: 'c04', name: 'CCL 銅箔基板',      cat: '核心細分', tickers: ['2383.TW', '6213.TW', '6274.TWO', '8358.TWO'] },
  { id: 'c05', name: 'PCB',              cat: '核心細分', tickers: ['3037.TW', '2368.TW', '4958.TW', '2313.TW'] },
  { id: 'c06', name: '記憶體',            cat: '核心細分', tickers: ['2408.TW', '2344.TW', '8299.TWO', '3260.TWO'] },
  { id: 'c07', name: '被動元件',          cat: '核心細分', tickers: ['2327.TW', '2492.TW', '6173.TWO', '3042.TW'] },
  { id: 'c08', name: '光通訊 CPO',        cat: '核心細分', tickers: ['3081.TWO', '3363.TWO', '4979.TWO', '6442.TW'] },
  { id: 'c09', name: '矽晶圓',            cat: '核心細分', tickers: ['6488.TWO', '5483.TWO', '3532.TW', '6182.TWO'] },
  { id: 'c10', name: '半導體設備與耗材',   cat: '核心細分', tickers: ['3131.TWO', '3583.TW', '6196.TW', '3413.TW'] },
  { id: 'c11', name: '重電／儲能',        cat: '核心細分', tickers: ['1519.TW', '1513.TW', '1503.TW', '1504.TW'] },
  { id: 'c12', name: '塑化／裂解利差',     cat: '核心細分', tickers: ['1301.TW', '1303.TW', '1326.TW', '6505.TW'] },
  { id: 'c13', name: '紡織／成衣',        cat: '核心細分', tickers: ['1476.TW', '1477.TW', '1402.TW', '9910.TW'] },
  { id: 'c14', name: '航空／貨櫃',        cat: '核心細分', tickers: ['2603.TW', '2609.TW', '2618.TW', '2610.TW'] },
  { id: 'c15', name: '金融金控／高殖利率', cat: '核心細分', tickers: ['2881.TW', '2882.TW', '2891.TW', '2886.TW'] }
];

const TWSE_29_SECTORS = [
  { id: 't01', name: '半導體類',       cat: '上市類股', tickers: ['2330.TW', '2454.TW', '3711.TW'] },
  { id: 't02', name: '電腦及週邊',     cat: '上市類股', tickers: ['2382.TW', '3231.TW', '2357.TW'] },
  { id: 't03', name: '光電類',         cat: '上市類股', tickers: ['3008.TW', '3481.TW', '2409.TW'] },
  { id: 't04', name: '通信網路',       cat: '上市類股', tickers: ['2412.TW', '3045.TW', '2345.TW'] },
  { id: 't05', name: '電子零組件',     cat: '上市類股', tickers: ['2308.TW', '2327.TW', '3037.TW'] },
  { id: 't06', name: '電子通路',       cat: '上市類股', tickers: ['3702.TW', '3036.TW', '2347.TW'] },
  { id: 't07', name: '資訊服務',       cat: '上市類股', tickers: ['6214.TW', '2453.TW', '5203.TW'] },
  { id: 't08', name: '其他電子',       cat: '上市類股', tickers: ['2317.TW', '2354.TW', '2474.TW'] },
  { id: 't09', name: '金融保險',       cat: '上市類股', tickers: ['2881.TW', '2882.TW', '2891.TW'] },
  { id: 't10', name: '航運類',         cat: '上市類股', tickers: ['2603.TW', '2609.TW', '2618.TW'] },
  { id: 't11', name: '水泥類',         cat: '上市類股', tickers: ['1101.TW', '1102.TW'] },
  { id: 't12', name: '食品類',         cat: '上市類股', tickers: ['1216.TW', '1227.TW', '1210.TW'] },
  { id: 't13', name: '塑膠類',         cat: '上市類股', tickers: ['1301.TW', '1303.TW', '1326.TW'] },
  { id: 't14', name: '紡織纖維',       cat: '上市類股', tickers: ['1402.TW', '1476.TW', '1477.TW'] },
  { id: 't15', name: '電機機械',       cat: '上市類股', tickers: ['1519.TW', '1513.TW', '2049.TW'] },
  { id: 't16', name: '電器電纜',       cat: '上市類股', tickers: ['1605.TW', '1609.TW', '1608.TW'] },
  { id: 't17', name: '化學工業',       cat: '上市類股', tickers: ['1717.TW', '1722.TW', '4763.TW'] },
  { id: 't18', name: '生技醫療',       cat: '上市類股', tickers: ['6446.TW', '6472.TW', '1795.TW'] },
  { id: 't19', name: '玻璃陶瓷',       cat: '上市類股', tickers: ['1802.TW', '1810.TW'] },
  { id: 't20', name: '造紙類',         cat: '上市類股', tickers: ['1907.TW', '1904.TW', '1909.TW'] },
  { id: 't21', name: '鋼鐵類',         cat: '上市類股', tickers: ['2002.TW', '2014.TW', '2027.TW'] },
  { id: 't22', name: '橡膠類',         cat: '上市類股', tickers: ['2105.TW', '2101.TW', '2103.TW'] },
  { id: 't23', name: '汽車類',         cat: '上市類股', tickers: ['2207.TW', '2201.TW', '1319.TW'] },
  { id: 't24', name: '建材營造',       cat: '上市類股', tickers: ['2542.TW', '5522.TW', '2520.TW'] },
  { id: 't25', name: '觀光餐旅',       cat: '上市類股', tickers: ['2707.TW', '2727.TW', '2731.TW'] },
  { id: 't26', name: '貿易百貨',       cat: '上市類股', tickers: ['2912.TW', '5904.TW', '2903.TW'] },
  { id: 't27', name: '油電燃氣',       cat: '上市類股', tickers: ['6505.TW', '9908.TW', '9918.TW'] },
  { id: 't28', name: '綠能環保',       cat: '上市類股', tickers: ['6806.TW', '9958.TW', '8422.TW'] },
  { id: 't29', name: '數位雲端／居家', cat: '上市類股', tickers: ['8454.TW', '9934.TW', '9939.TW'] }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quoteCache = new Map();

async function fetchTickerSeries(ticker) {
  if (quoteCache.has(ticker)) return quoteCache.get(ticker);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=1y&interval=1d`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const json = await res.json();
    const result = json?.chart?.result?.[0];
    const ts = result?.timestamp || [];
    const closes = result?.indicators?.quote?.[0]?.close || [];
    const vols = result?.indicators?.quote?.[0]?.volume || [];

    const rows = [];
    for (let i = 0; i < ts.length; i++) {
      const c = closes[i];
      const v = vols[i] ?? 0;
      if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
        rows.push({ date: new Date(ts[i] * 1000).toISOString().slice(0, 10), close: c, volume: Number.isFinite(v) ? v : 0 });
      }
    }
    if (rows.length >= 60) {
      quoteCache.set(ticker, rows);
      return rows;
    }
  } catch (_) {}
  return null;
}

function classifyZone(bias10m) {
  if (bias10m <= -10) return 'ice';
  if (bias10m <= -3) return 'cold';
  if (bias10m < 4.5) return 'warm';
  if (bias10m < 10) return 'hot';
  return 'boil';
}

async function computeSectorMetrics(sector) {
  const seriesList = [];
  for (const t of sector.tickers) {
    const s = await fetchTickerSeries(t);
    if (s) seriesList.push(s);
    await sleep(120);
  }
  if (seriesList.length === 0) return null;

  const dateMaps = seriesList.map((s) => new Map(s.map((r) => [r.date, r])));
  const commonDates = seriesList[0].map((r) => r.date).filter((d) => dateMaps.every((m) => m.has(d)));
  if (commonDates.length < 40) return null;

  const basePrices = dateMaps.map((m) => m.get(commonDates[0]).close);
  const indexSeries = commonDates.map((d) => {
    let normSum = 0;
    let volSum = 0;
    dateMaps.forEach((m, idx) => {
      const row = m.get(d);
      normSum += (row.close / basePrices[idx]) * 100;
      volSum += row.volume;
    });
    return { date: d, indexVal: normSum / dateMaps.length, totalVol: volSum };
  });

  const latest = indexSeries[indexSeries.length - 1];
  const maWindow = indexSeries.slice(-200);
  const ma10m = maWindow.reduce((acc, r) => acc + r.indexVal, 0) / maWindow.length;
  const bias10m = Number((((latest.indexVal - ma10m) / ma10m) * 100).toFixed(1));

  const prev20Vols = indexSeries.slice(-21, -1).map((r) => r.totalVol).filter((v) => v > 0);
  const avgVol20 = prev20Vols.length > 0 ? prev20Vols.reduce((a, b) => a + b, 0) / prev20Vols.length : 0;
  const volMultiple = avgVol20 > 0 ? Number((latest.totalVol / avgVol20).toFixed(2)) : 1.0;

  const prev20High = Math.max(...indexSeries.slice(-21, -1).map((r) => r.indexVal));
  const isBreakout = latest.indexVal >= prev20High && volMultiple >= 1.2;

  return {
    id: sector.id,
    name: sector.name,
    cat: sector.cat,
    zone: classifyZone(bias10m),
    bias10m,
    vol: volMultiple,
    isBreakout,
    recent22Breakouts: indexSeries.slice(-22).map((row, idx, arr) => {
      if (idx === 0) return false;
      const start = Math.max(0, idx - 20);
      const localHigh = Math.max(...arr.slice(start, idx).map((x) => x.indexVal));
      return row.indexVal >= localHigh;
    })
  };
}

async function main() {
  const results = [];
  for (const sec of [...CORE_15_BASKETS, ...TWSE_29_SECTORS]) {
    process.stdout.write(`計算中：${sec.id} ${sec.name} ... `);
    const computed = await computeSectorMetrics(sec);
    if (computed) {
      results.push(computed);
      console.log(`${computed.zone} (${computed.bias10m >= 0 ? '+' : ''}${computed.bias10m}%)`);
    } else {
      console.log('略過');
    }
  }
  if (results.length < 30) throw new Error(`有效族群僅 ${results.length} 族，中止覆蓋。`);

  let noWatchDays22d = 0;
  for (let d = 0; d < 22; d++) {
    if (!results.some((r) => r.recent22Breakouts?.[d] === true)) noWatchDays22d++;
  }
  const cleanSectors = results.map(({ recent22Breakouts, ...rest }) => rest);

  let existing = {};
  try { existing = JSON.parse(await readFile(SNAPSHOT_PATH, 'utf8')); } catch (_) {}

  await mkdir(dirname(SNAPSHOT_PATH), { recursive: true });
  const tmpPath = `${SNAPSHOT_PATH}.tmp`;
  await writeFile(tmpPath, JSON.stringify({ ...existing, sectorsUpdatedAt: new Date().toISOString(), noWatchDays22d, sectors: cleanSectors }, null, 2), 'utf8');
  await rename(tmpPath, SNAPSHOT_PATH);
  console.log(`\n完成！已更新 ${cleanSectors.length} 族與無觀察天數 (${noWatchDays22d} 天)`);
}

main().catch((err) => { console.error('執行失敗：', err.message); process.exit(1); });