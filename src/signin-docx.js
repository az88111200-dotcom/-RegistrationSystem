/**
 * 紙本簽到表（Word .docx）。
 *
 * 格式一律照園方的「0502_泰山高中淨灘簽到表.docx」：src/signin-template.js 就是從那份檔案整份抽出來的底稿
 * （logo 浮在文字後面、標楷體、欄寬、列高、頁面邊界都是原檔的），這裡只把字填進去：
 *   活動名稱:○○○
 *   活動時間：114/5/2(五) 08:00-12:00（民國年，跟原檔一樣不補零、括號半形）
 *   表格：左半邊序號 1、2、3…往下，右半邊接著往下
 *
 * 名單只印報名正取的人，不多留空白格。一次產生一堂（一天）一張。
 * 原檔一頁 18 列；人多於 36 人時下一頁接著編號，每一頁上面一樣有 logo、活動名稱、活動時間。
 *
 * 格式不要在這裡改。園方換了格式，就拿新的 Word 檔跑 scripts/extract-signin-template.mjs。
 * 唯二跟原檔不一樣、是園方後來交代的（見下面 ADJUST）：
 *   - 右半邊的姓名置中（原檔靠左，左半邊本來就置中）
 *   - 每張表格下面一行紅字「備註：此為線上簽到後的表」
 */

import { zip } from './xlsx-write.js';
import { PARTS, IMAGE_PATH, IMAGE, DOC } from './signin-template.js';

const ROWS_PER_PAGE = 18; // 原檔就是 18 列

// ---------------------------------------------------------------- 園方交代的調整

/** 右半邊的姓名置中：第四格的段落加上置中 */
function centerRightName(row) {
  const cells = row.match(/<w:tc>[\s\S]*?<\/w:tc>/g);
  if (!cells || cells.length !== 4 || /<w:jc /.test(cells[3])) return row;
  return row.replace(cells[3], cells[3].replace('<w:pPr>', '<w:pPr><w:jc w:val="center"/>'));
}
const ROW_FIRST = centerRightName(DOC.rowFirst);
const ROW_REST = centerRightName(DOC.rowRest);

/** 表格下面的紅字備註，左邊跟表格對齊（原檔表格往右縮了 846） */
const NOTE = '<w:p><w:pPr><w:spacing w:before="120"/><w:ind w:left="846"/>'
  + '<w:rPr><w:rFonts w:ascii="標楷體" w:eastAsia="標楷體" w:hAnsi="標楷體"/><w:color w:val="FF0000"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:pPr>'
  + '<w:r><w:rPr><w:rFonts w:ascii="標楷體" w:eastAsia="標楷體" w:hAnsi="標楷體" w:hint="eastAsia"/><w:color w:val="FF0000"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>'
  + '<w:t>備註：此為線上簽到後的表</w:t></w:r></w:p>';

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function stripControl(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    if (code > 31 || code === 9) out += ch;
  }
  return out;
}
const esc = (text) => stripControl(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fill = (template, values) => template.replace(/\{\{(\w+)\}\}/g, (_, key) => esc(values[key] ?? ''));

/** 2025-05-02 → 114/5/2(五) */
export function rocDateLabel(date) {
  const [y, m, d] = String(date || '').slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return '';
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${y - 1911}/${m}/${d}(${weekday})`;
}

/** 一頁的表格（不含結尾 </w:tbl>）。names：這一頁的人；first：這一頁第一個人的序號 */
function tableRows(names, first) {
  const rows = Math.max(1, Math.ceil(names.length / 2));
  let xml = DOC.tableStart;
  for (let i = 0; i < rows; i += 1) {
    const slot = (k) => (k < names.length ? [String(first + k), names[k]] : ['', '']);
    const [LN, LNAME] = slot(i);
    const [RN, RNAME] = slot(rows + i);
    // 原檔只有第一列設了列高，其他列照字的高度
    xml += fill(i === 0 ? ROW_FIRST : ROW_REST, { LN, LNAME, RN, RNAME });
  }
  return xml;
}

/**
 * pages：[{ title, date, startTime, endTime, names: ['王小明', …] }]。
 * 通常只給一堂（一天）；人多的話自動切成好幾頁。回傳 .docx 的 Buffer。
 */
export function signinDocx(pages) {
  const list = pages.length ? pages : [{ title: '', date: '', startTime: '', endTime: '', names: [] }];
  const per = ROWS_PER_PAGE * 2;
  const sheets = list.flatMap((p) => {
    const names = p.names || [];
    const chunks = [];
    for (let k = 0; k < Math.max(1, names.length); k += per) chunks.push({ ...p, names: names.slice(k, k + per), first: k + 1 });
    return chunks;
  });

  let body = '';
  sheets.forEach((p, i) => {
    const time = p.startTime ? `${p.startTime}${p.endTime ? `-${p.endTime}` : ''}` : '';
    const when = [rocDateLabel(p.date), time].filter(Boolean).join(' ');
    let title = fill(DOC.titlePara, { TITLE: p.title, N: String(i + 1) });
    // 第二頁起從新的一頁開始（只加「段落前分頁」，其他照原檔）
    if (i > 0) title = title.replace('<w:pPr>', '<w:pPr><w:pageBreakBefore/>');
    body += title + fill(DOC.timePara, { WHEN: when }) + tableRows(p.names, p.first);
    // 表格結尾＋紅字備註；最後一頁接原檔的結尾（空白段落、頁面設定）
    body += i === sheets.length - 1 ? DOC.tail.replace('</w:tbl>', `</w:tbl>${NOTE}`) : `</w:tbl>${NOTE}`;
  });

  return zip([
    ['[Content_Types].xml', PARTS['[Content_Types].xml']],
    ['_rels/.rels', PARTS['_rels/.rels']],
    ['word/document.xml', DOC.head + body],
    ...Object.entries(PARTS).filter(([name]) => name.startsWith('word/')),
    [IMAGE_PATH, IMAGE],
  ]);
}
