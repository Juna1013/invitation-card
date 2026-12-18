/**
 * 名簿 CSV と設定ファイルから、一人1枚の招待カード PNG を一括生成する。
 * 実行: npm run generate -- private/roster.csv --config private/card.local.yaml -o out/
 *
 * 全行を先に検証し、エラーが1件でもあれば生成しない。
 * 本番の名簿と実際の校名を入れた設定は private/（Git 管理外）に置く。引数を省略するとそこを読む。
 */
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import type { Person } from '../src/card/Card';
import { loadConfig } from '../src/domain/config';
import { formatNo } from '../src/domain/format';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', short: 'c', default: 'private/card.local.yaml' },
    out: { type: 'string', short: 'o', default: 'out' },
  },
});
const rosterPath = resolve(positionals[0] ?? 'private/roster.csv');
const outDir = resolve(values.out!);
const { event, labels, classColors } = await loadConfig(resolve(values.config!));

// ---------------------------------------------------------------- 名簿
/** 受け付ける列名（設計書 §4） */
const COLUMNS = {
  name: ['氏名', '名前', 'name'],
  className: ['当時のクラス', 'クラス', '区分', 'class'],
  no: ['番号', 'ナンバー', 'no'],
};
/** 前後の空白を除き、連続する全角/半角スペースを半角1つにまとめる（苗字と名前の間は半角スペース） */
const normalize = (s: string) => s.trim().replace(/[ 　]+/g, ' ');

const text = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(rosterPath)).replace(/^\uFEFF/, '');
const [header, ...lines] = text.split(/\r?\n/).filter((l) => l.trim() !== '');
const cols = header.split(',').map((c) => c.trim().toLowerCase());
const col = (names: string[]) => cols.findIndex((c) => names.includes(c));
const [iName, iClass, iNo] = [col(COLUMNS.name), col(COLUMNS.className), col(COLUMNS.no)];
if (iName < 0 || iClass < 0) {
  console.error(`名簿に必要な列（氏名・当時のクラス）がありません。見つかった列: ${header}`);
  process.exit(1);
}

const errors: string[] = [];
const seenNo = new Map<number, number>();
const people: Person[] = lines.map((line, i) => {
  const row = i + 2; // CSV 上の行番号（ヘッダが1行目）
  const cells = line.split(',');
  const name = normalize(cells[iName] ?? '');
  const className = normalize(cells[iClass] ?? '');
  // 番号の列が無ければ行順に 1 から
  const no = iNo >= 0 ? Number(cells[iNo]) : i + 1;
  if (!name) errors.push(`${row}行目: 氏名が空です`);
  if (!className) errors.push(`${row}行目: クラスが空です`);
  else if (!classColors[className]) errors.push(`${row}行目: 区分「${className}」の配色が設定ファイル（class_colors）にありません`);
  if (!Number.isInteger(no) || no < 1) errors.push(`${row}行目: 番号が不正です（${cells[iNo]}）`);
  else if (seenNo.has(no)) errors.push(`${row}行目: 番号 ${formatNo(no)} が ${seenNo.get(no)}行目と重複しています`);
  else seenNo.set(no, row);
  return { name, className, no };
});

if (errors.length > 0) {
  console.error(`名簿にエラーが ${errors.length} 件あります。生成しません。\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}

// ---------------------------------------------------------------- 描画
await mkdir(outDir, { recursive: true });
const server = await createServer({ root, logLevel: 'error', server: { port: 5199 } });
await server.listen();
const url = `${server.resolvedUrls!.local[0]}render.html`;

const browser = await chromium.launch();
try {
  // 500x740 CSS px × 2.4 = 1200x1776 px
  const context = await browser.newContext({ viewport: { width: 500, height: 740 }, deviceScaleFactor: 2.4 });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  await page.goto(url);
  await page.waitForFunction(() => typeof window.renderCard === 'function');

  for (const person of people) {
    const color = classColors[person.className];
    await page.evaluate((args) => window.renderCard(args), { event, labels, person, color });
    const file = resolve(outDir, `${formatNo(person.no)}_${person.className}_${person.name.replace(/[ 　]/g, '')}.png`);
    await page.locator('.sheet').screenshot({ path: file, omitBackground: true, type: 'png' });
  }
  console.log(`${people.length} 枚を ${outDir} に出力しました`);
  // 画像にはリンクを埋め込めないため、地図の URL はメール本文などに貼る
  if (event.mapUrl) console.log(`会場の地図: ${event.mapUrl}`);
} finally {
  await browser.close();
  await server.close();
}
