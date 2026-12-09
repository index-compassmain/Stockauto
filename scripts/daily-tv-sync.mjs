import { chromium } from 'playwright';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const PROFILE_DIR = resolve(ROOT_DIR, 'tv-chrome-profile');
const SNAPSHOT_PATH = resolve(ROOT_DIR, 'data', 'market-snapshot.json');
const TV_CHART_URL = process.env.TV_CHART_URL || 'https://www.tradingview.com/chart/aba9yEW9/?symbol=INDEX%3AMMTW';

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (_) {
    return {};
  }
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmpPath, filePath);
}

function parseNumberFromText(text) {
  if (!text) return null;
  const m = String(text).replace(/,/g, '').replace(/%/g, '').trim().match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const num = Number(m[0]);
  return Number.isFinite(num) ? num : null;
}

async function main() {
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    args: ['--disable-blink-features=AutomationControlled']
  });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(TV_CHART_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(6000);

    const dwTab = page.getByRole('tab', { name: /Data window/i }).or(page.getByText(/^Data window$/i)).first();
    if (await dwTab.count()) {
      await dwTab.click({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(800);
    }

    const extracted = await page.evaluate(() => {
      const lines = (document.body.innerText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      function findValueAfter(keys) {
        for (let i = 0; i < lines.length; i++) {
          const upper = lines[i].toUpperCase();
          if (keys.some((k) => upper === k || upper.startsWith(k + ' ') || upper.startsWith(k + '·'))) {
            for (let j = i + 1; j <= Math.min(i + 6, lines.length - 1); j++) {
              const m = lines[j].replace(/,/g, '').match(/-?\d+(?:\.\d+)?%?/);
              if (m) return m[0];
            }
          }
        }
        return null;
      }
      return {
        mm20Raw: findValueAfter(['MMTW']),
        s5fi50Raw: findValueAfter(['S5FI']),
        spxRaw: findValueAfter(['SPX']),
        rspRaw: findValueAfter(['RSP'])
      };
    });

    const mm20 = parseNumberFromText(extracted.mm20Raw);
    const s5fi50 = parseNumberFromText(extracted.s5fi50Raw);
    const spxClose = parseNumberFromText(extracted.spxRaw);
    const rspClose = parseNumberFromText(extracted.rspRaw);

    if (mm20 === null || s5fi50 === null) {
      throw new Error(`未抓到完整 MMTW / S5FI（mm20=${extracted.mm20Raw}, s5fi50=${extracted.s5fi50Raw}）`);
    }

    const existing = await readJsonSafe(SNAPSHOT_PATH);
    const now = new Date();
    const merged = {
      ...existing,
      tradeDate: now.toISOString().slice(0, 10),
      labelDate: `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`,
      sourceLabel: 'TradingView Data window',
      prevMm20: typeof existing.mm20 === 'number' ? existing.mm20 : existing.prevMm20 ?? null,
      mm20,
      prevS5fi50: typeof existing.s5fi50 === 'number' ? existing.s5fi50 : existing.prevS5fi50 ?? null,
      s5fi50,
      spxClose: spxClose ?? existing.spxClose ?? null,
      rspClose: rspClose ?? existing.rspClose ?? null,
      tvUpdatedAt: now.toISOString()
    };

    await writeJsonAtomic(SNAPSHOT_PATH, merged);
    console.log(`成功更新 TradingView 快照：MMTW=${mm20}%, S5FI=${s5fi50}%, SPX=${spxClose ?? '-'}, RSP=${rspClose ?? '-'}`);
  } finally {
    await context.close();
  }
}

main().catch((err) => {
  console.error('daily-tv-sync 失敗：', err.message);
  process.exit(1);
});