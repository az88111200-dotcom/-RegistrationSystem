/**
 * 紙本簽到表（Word .docx），照園方給補助單位的那份「0502_泰山高中淨灘簽到表.docx」排：
 *
 *   最上面置中一張培力園 logo
 *   活動名稱:○○○        （標楷體 16）
 *   活動時間：114/5/2(五) 08:00-12:00
 *   表格四欄：序號｜姓名｜序號｜姓名，左半邊 1、2、3…往下，右半邊接著往下
 *
 * 名單只印報名正取的人，不多留空白格（園方要的是名單）。
 * 一個活動有好幾堂（或選天數報名的好幾天），一堂一頁，全部放在同一個檔案，一次印完。
 * 一頁最多 17 列（34 人）：每一頁都是先排滿左半邊、再排右半邊，人多的話下一頁接著編號，
 * 每一頁上面一樣有 logo、活動名稱、活動時間（補助單位一頁一頁看也知道是哪個活動）。
 *
 * docx 跟 xlsx 一樣是 zip 裡放幾個 XML，壓縮用 xlsx-write.js 那一套，不用裝套件。
 */

import { zip } from './xlsx-write.js';
import { SIGNIN_LOGO_JPEG } from './signin-logo.js';

const FONT = '標楷體';
// 欄寬照原檔（單位：1/20 點）。右邊的序號欄原本只有 496，兩位數會被擠成兩行，跟左邊一樣寬才放得下
const COLS = [551, 3952, 551, 4556];
const TABLE_INDENT = 846;
const ROW_HEIGHT = 447;
// 一頁幾列：原檔 18 列，但原檔的 logo 是浮在文字後面不佔位置；這裡 logo 自己佔一行，少排一列才不會擠到下一頁
const ROWS_PER_PAGE = 17;
const HEAD_HEIGHT = 324;
// logo 在原檔裡的大小（EMU）
const LOGO_CX = 2672715;
const LOGO_CY = 452120;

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

/** 2025-05-02 → 114/5/2(五)（民國年，跟原檔一樣不補零、括號是半形） */
export function rocDateLabel(date) {
  const [y, m, d] = String(date || '').slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return '';
  const weekday = WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${y - 1911}/${m}/${d}(${weekday})`;
}

const rPr = (size) => `<w:rPr><w:rFonts w:ascii="${FONT}" w:eastAsia="${FONT}" w:hAnsi="${FONT}" w:hint="eastAsia"/>`
  + `${size ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : ''}</w:rPr>`;

function para(text, { size = 0, center = true, pageBreakBefore = false, keepNext = false } = {}) {
  const pPr = `<w:pPr>${pageBreakBefore ? '<w:pageBreakBefore/>' : ''}${keepNext ? '<w:keepNext/>' : ''}`
    + `${center ? '<w:jc w:val="center"/>' : ''}${rPr(size)}</w:pPr>`;
  const run = text ? `<w:r>${rPr(size)}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>` : '';
  return `<w:p>${pPr}${run}</w:p>`;
}

function logoPara(n, pageBreakBefore) {
  return `<w:p><w:pPr>${pageBreakBefore ? '<w:pageBreakBefore/>' : ''}<w:keepNext/><w:jc w:val="center"/></w:pPr><w:r><w:drawing>`
    + `<wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${LOGO_CX}" cy="${LOGO_CY}"/>`
    + `<wp:docPr id="${n}" name="logo${n}" descr="少年培力園 含小飛機LOGO"/>`
    + '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
    + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>'
    + `<pic:nvPicPr><pic:cNvPr id="${n}" name="logo.jpeg"/><pic:cNvPicPr/></pic:nvPicPr>`
    + '<pic:blipFill><a:blip r:embed="rIdLogo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${LOGO_CX}" cy="${LOGO_CY}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>`
    + '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
}

function cell(width, text, { size = 0, center = true, tight = false } = {}) {
  // 序號那一格很窄：左右不留白，兩三位數才不會被擠成兩行
  const mar = tight ? '<w:tcMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tcMar>' : '';
  return `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${mar}<w:vAlign w:val="center"/></w:tcPr>${para(text, { size, center })}</w:tc>`;
}

/** names：這一頁的人；first：這一頁第一個人的序號 */
function table(names, first = 1) {
  const rows = Math.max(1, Math.ceil(names.length / 2));
  const border = (side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
  const head = `<w:tr><w:trPr><w:trHeight w:val="${HEAD_HEIGHT}"/><w:tblHeader/></w:trPr>`
    + `${cell(COLS[0], '')}${cell(COLS[1], '姓名')}${cell(COLS[2], '')}${cell(COLS[3], '姓名')}</w:tr>`;
  const body = Array.from({ length: rows }, (_, i) => {
    const left = i;
    const right = rows + i;
    const slot = (k) => (k < names.length ? [String(first + k), names[k]] : ['', '']);
    const [ln, lName] = slot(left);
    const [rn, rName] = slot(right);
    return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${ROW_HEIGHT}"/></w:trPr>`
      + `${cell(COLS[0], ln, { size: 28, tight: true })}${cell(COLS[1], lName, { size: 32 })}`
      + `${cell(COLS[2], rn, { size: 28, tight: true })}${cell(COLS[3], rName, { size: 32 })}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${COLS.reduce((a, b) => a + b, 0)}" w:type="dxa"/>`
    + `<w:tblInd w:w="${TABLE_INDENT}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders>`
    + '<w:tblLayout w:type="fixed"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>'
    + `<w:tblGrid>${COLS.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${head}${body}</w:tbl>`;
}

/**
 * pages：[{ title, date, startTime, endTime, names: ['王小明', …] }]，一個元素一頁。
 * 回傳 .docx 的 Buffer。
 */
export function signinDocx(pages) {
  const list = pages.length ? pages : [{ title: '', date: '', startTime: '', endTime: '', names: [] }];
  // 一堂人多的話切成好幾頁，每頁 ROWS_PER_PAGE × 2 人
  const sheets = list.flatMap((p) => {
    const names = p.names || [];
    const per = ROWS_PER_PAGE * 2;
    const chunks = [];
    for (let k = 0; k < Math.max(1, names.length); k += per) chunks.push({ ...p, names: names.slice(k, k + per), first: k + 1 });
    return chunks;
  });
  const content = sheets.map((p, i) => {
    const time = p.startTime ? `${p.startTime}${p.endTime ? `-${p.endTime}` : ''}` : '';
    const when = [rocDateLabel(p.date), time].filter(Boolean).join(' ');
    return logoPara(i + 1, i > 0)
      + para(`活動名稱:${p.title}`, { size: 32, keepNext: true })
      + para(`活動時間：${when}`, { size: 32, keepNext: true })
      + table(p.names, p.first);
  }).join('');

  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" \
xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" \
xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" \
xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" \
xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${content}${para('')}\
<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="851" w:footer="992" w:gutter="0"/>\
<w:cols w:space="425"/><w:docGrid w:type="lines" w:linePitch="360"/></w:sectPr></w:body></w:document>`;

  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${FONT}" w:eastAsia="${FONT}" w:hAnsi="${FONT}" w:cs="Times New Roman"/>\
<w:kern w:val="2"/><w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-TW" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>\
<w:pPrDefault><w:pPr><w:widowControl w:val="0"/></w:pPr></w:pPrDefault></w:docDefaults>\
<w:style w:type="paragraph" w:default="1" w:styleId="a"><w:name w:val="Normal"/><w:qFormat/></w:style>\
<w:style w:type="table" w:default="1" w:styleId="a1"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/>\
<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>\
</w:styles>`;

  return zip([
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\
<Default Extension="xml" ContentType="application/xml"/>\
<Default Extension="jpeg" ContentType="image/jpeg"/>\
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>\
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>\
</Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>\
</Relationships>`],
    ['word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>\
<Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.jpeg"/>\
</Relationships>`],
    ['word/document.xml', document],
    ['word/styles.xml', styles],
    ['word/media/logo.jpeg', SIGNIN_LOGO_JPEG],
  ]);
}
