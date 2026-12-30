/**
 * 從園方的紙本簽到表 Word 檔（0502_泰山高中淨灘簽到表.docx 那一份），
 * 把格式整份抽出來存成 src/signin-template.js，讓系統下載的簽到表跟他們的檔案一模一樣。
 *
 * 做法是「拿原檔當底稿，只換字」：
 *   - styles、settings、字型表、佈景主題、頁首、logo 圖檔：原封不動
 *   - 第一段（浮在文字後面的 logo＋「活動名稱:○○」）、第二段（活動時間）：原封不動，只換活動名稱、時間
 *   - 表格：表格設定、欄寬、「姓名」那一列原封不動；第一列（有設列高）和其他列各留一份當樣板，
 *     只換序號跟姓名
 *   - 頁面設定（A4、邊界）：原封不動
 * 不帶的東西：原檔裡的活動名稱、日期（換成填空），作者等檔案資訊（docProps，裡面有帳號名稱）。
 *
 * 用法（園方換了簽到表格式時再跑一次）：
 *   node scripts/extract-signin-template.mjs 簽到表.docx
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { unzip } from '../src/xlsx.js';

const [, , file] = process.argv;
if (!file) {
  console.error('用法：node scripts/extract-signin-template.mjs 簽到表.docx');
  process.exit(1);
}

const files = unzip(readFileSync(file));
const get = (name) => {
  const f = files.get ? files.get(name) : files[name];
  if (!f) throw new Error(`檔案裡沒有 ${name}`);
  return f;
};
const text = (name) => get(name).toString('utf8');

// 段落編號（w14:paraId／textId）複製好幾份會重複，Word 會自己重編，拿掉比較乾淨
const clean = (xml) => xml.replace(/ w14:(paraId|textId)="[^"]*"/g, '');

const doc = text('word/document.xml');
const bodyAt = doc.indexOf('<w:body>') + '<w:body>'.length;
const head = doc.slice(0, bodyAt);
const body = doc.slice(bodyAt);
const paras = body.slice(0, body.indexOf('<w:tbl>')).match(/<w:p[ >][\s\S]*?<\/w:p>/g);
if (!paras || paras.length < 2) throw new Error('表格上面應該有兩段（活動名稱、活動時間）');

// 第一段：logo＋活動名稱。原檔的活動名稱是「活動名稱」「:」「○○」「   」四段字，換第三段
let titlePara = clean(paras[0]);
const titleRuns = [...titlePara.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)];
const nameRun = titleRuns.find((m) => !/^(活動名稱|:|：|\s*)$/.test(m[1]));
if (!nameRun) throw new Error('找不到第一段的活動名稱');
titlePara = titlePara.replace(nameRun[0], '<w:t>{{TITLE}}</w:t>');
// 每一頁一份 logo，圖片編號要不一樣
titlePara = titlePara
  .replace(/ wp14:(anchorId|editId)="[^"]*"/g, '')
  .replace(/(<wp:docPr id=")\d+/, '$1{{N}}')
  .replace(/(<pic:cNvPr id=")\d+/, '$1{{N}}');

// 第二段：活動時間。原檔被切成很多段字（格式都一樣），合成一段，用第一段字的格式
const timeSrc = clean(paras[1]);
const timePPr = timeSrc.match(/<w:pPr>[\s\S]*?<\/w:pPr>/)[0];
const timeRPr = timeSrc.slice(timeSrc.indexOf('</w:pPr>')).match(/<w:rPr>[\s\S]*?<\/w:rPr>/)[0];
const timeOpen = timeSrc.match(/^<w:p[^>]*>/)[0];
const timePara = `${timeOpen}${timePPr}<w:r>${timeRPr}<w:t xml:space="preserve">活動時間：{{WHEN}}</w:t></w:r></w:p>`;

// 表格
const tbl = body.slice(body.indexOf('<w:tbl>'), body.indexOf('</w:tbl>'));
const rows = tbl.match(/<w:tr[ >][\s\S]*?<\/w:tr>/g);
if (!rows || rows.length < 3) throw new Error('表格至少要有「姓名」那一列和兩列名單');
const tableStart = clean(tbl.slice(0, tbl.indexOf(rows[0])) + rows[0]);

/** 一列：四格依序是 左序號、左姓名、右序號、右姓名。序號換成填空；姓名那格原本是空的，補一段字進去 */
function rowTemplate(row) {
  const cells = clean(row).match(/<w:tc>[\s\S]*?<\/w:tc>/g);
  if (!cells || cells.length !== 4) throw new Error('名單那一列應該剛好四格');
  const keys = ['LN', 'LNAME', 'RN', 'RNAME'];
  const out = cells.map((tc, i) => {
    const key = keys[i];
    if (/<w:t[ >]/.test(tc)) return tc.replace(/(<w:t(?: [^>]*)?>)[^<]*(<\/w:t>)/, `$1{{${key}}}$2`);
    // 空的那格：照段落設定裡的字型大小，補一段字
    const rPr = (tc.match(/<w:pPr>[\s\S]*?(<w:rPr>[\s\S]*?<\/w:rPr>)[\s\S]*?<\/w:pPr>/) || [])[1] || '';
    const runRPr = rPr.replace(/<w:rFonts ([^>]*?)\/>/, (m, a) => (/w:hint=/.test(a) ? m : `<w:rFonts ${a} w:hint="eastAsia"/>`));
    return tc.replace(/<\/w:p>/, `<w:r>${runRPr}<w:t xml:space="preserve">{{${key}}}</w:t></w:r></w:p>`);
  });
  const open = row.match(/^<w:tr[^>]*>/)[0].replace(/ w14:(paraId|textId)="[^"]*"/g, '');
  const trPr = (clean(row).match(/^<w:tr[^>]*>(<w:trPr>[\s\S]*?<\/w:trPr>)?/) || [])[1] || '';
  return `${open}${trPr}${out.join('')}</w:tr>`;
}
const rowFirst = rowTemplate(rows[1]);
const rowRest = rowTemplate(rows[2]);
const tail = clean(body.slice(body.indexOf('</w:tbl>')));

// 其他零件原封不動；docProps 不帶（作者、最後修改者是園方的帳號名稱）
const KEEP = [
  'word/styles.xml', 'word/settings.xml', 'word/webSettings.xml', 'word/footnotes.xml', 'word/endnotes.xml',
  'word/header1.xml', 'word/fontTable.xml', 'word/theme/theme1.xml', 'word/_rels/document.xml.rels',
];
const parts = Object.fromEntries(KEEP.map((name) => [name, text(name)]));
parts['[Content_Types].xml'] = text('[Content_Types].xml').replace(/<Override PartName="\/docProps\/[^>]*\/>/g, '');
parts['_rels/.rels'] = text('_rels/.rels').replace(/<Relationship [^>]*docProps\/[^>]*\/>/g, '');

const rels = parts['word/_rels/document.xml.rels'];
const imageTarget = (rels.match(/Type="[^"]*\/image" Target="([^"]+)"/) || [])[1];
if (!imageTarget) throw new Error('找不到 logo 圖檔');
const image = get(`word/${imageTarget}`).toString('base64');

const lines = (s) => s.match(/.{1,120}/g).join("'\n  + '");
const out = `/**
 * 紙本簽到表的底稿：從園方的「0502_泰山高中淨灘簽到表.docx」整份抽出來的格式。
 * 由 scripts/extract-signin-template.mjs 產生，不要手動改；格式要換就換 Word 檔重跑那支程式。
 * 沒有任何名單資料（原檔的姓名欄本來就是空的），活動名稱、日期換成了 {{TITLE}}、{{WHEN}}。
 */

export const PARTS = ${JSON.stringify(parts, null, 2)};

export const IMAGE_PATH = ${JSON.stringify(`word/${imageTarget}`)};
export const IMAGE = Buffer.from(
  '${lines(image)}',
  'base64',
);

export const DOC = ${JSON.stringify({ head, titlePara, timePara, tableStart, rowFirst, rowRest, tail }, null, 2)};
`;
writeFileSync(new URL('../src/signin-template.js', import.meta.url), out);
console.log('寫好了 src/signin-template.js');
