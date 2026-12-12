/**
 * 前後測匯出成 Excel。
 *
 * 最前面是「回饋圖表」（照園方給的「培你圍爐送暖回饋圖表.xlsx」一模一樣的排法）：
 *   第 1 列 B–F：非常同意、同意、普通、不同意、非常不同意
 *   第 2 列起：每一題量表題一列，A 欄題目、B–F 各選項的比例（0%）
 *   右邊（H1）一張橫條圖（百分比堆疊），標題「活動名稱 回饋圖表」
 *   量表題下面空幾列，接著每一題開放題：橘底的題目，底下每人的回答一列（白／淡灰輪流）
 * 前後測都有題目的話，前測、後測各一張。
 *
 * 接著是每人的回答（照 Google 表單回覆試算表的樣子），前測、後測各一張：
 *   第 1 列：時間戳記、姓名、每一題的題目（凍結，捲動時一直看得到）
 *   之後每人一列：填寫時間、姓名、每一題的回答（量表題寫「非常同意」這種字，不寫 1–5）
 *   空一列之後接一張百分比表：上面是「非常不同意 … 非常同意」，
 *   每一題量表題一列，用 COUNTIF／COUNTA 公式算各選項的比例（0%）。
 *   用公式而不是填死的數字：社工在上面刪掉或改一筆回答，比例會自己跟著變。
 *
 * 最後一張「前後對照」：前後都填的人，每題的平均與進步人數（原本 CSV 下面那一段）。
 */

import { Sheet, Workbook, STYLE, columnName, excelDateTime } from './xlsx-write.js';
import { SCALE_LABELS } from './model.js';

const PHASES = [['pre', '前測'], ['post', '後測']];

/** 一格要寫的字：量表題換成「同意」這種字，複選題用頓號串起來 */
function answerText(question, value) {
  if (value === null || value === undefined || value === '') return '';
  if (question.type === 'scale') {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= SCALE_LABELS.length ? SCALE_LABELS[n - 1] : String(value);
  }
  if (Array.isArray(value)) return value.join('、');
  return String(value);
}

/** 這一階段的每一份回答（選天數報名的後測：一天一份，每一份算一筆），照填寫時間排 */
function entriesOf(results, phase) {
  const perDay = phase === 'post' && results.perDayPost;
  return (perDay
    ? results.people.flatMap((p) => (p.posts || []).map((x) => ({ at: x.at, name: p.name, day: x.label, answers: x.answers })))
    : results.people.filter((p) => p[phase]).map((p) => ({ at: p[`${phase}At`], name: p.name, day: '', answers: p[phase] })))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

const questionsOf = (results, phase) => results.questions.filter((q) => q.phase === 'both' || q.phase === phase);

// ---------------------------------------------------------------- 回饋圖表

// 圖表上由左到右（原檔的順序，跟系統內部 1–5 分相反）與每一段的顏色
const FEEDBACK_LABELS = [...SCALE_LABELS].reverse();
const FEEDBACK_COLORS = ['4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5'];
const EMU_PER_INCH = 914400;

/*
 * 換行的格子 Excel 開檔時不會自己把列撐高，所以先估一下要幾行：
 * A 欄寬 75.875，大約一行 525 像素；中文字一個約 13 像素（10 號字）、英數約 7 像素。
 */
function rowHeightFor(text, { px = 13.3, line = 13.5 } = {}) {
  let width = 0;
  for (const ch of String(text)) width += ch.codePointAt(0) > 0x2E7F ? px : px * 0.53;
  const lines = Math.max(1, Math.ceil(width / 525));
  return lines === 1 ? 15.75 : Math.round((lines * line + 2) * 4) / 4;
}

function feedbackSheet(results, phase, name, chartTitle) {
  const questions = questionsOf(results, phase);
  const entries = entriesOf(results, phase);
  const sheet = new Sheet(name, {
    gridLines: true, zoom: 120, defaultRowHeight: 15, defaultColWidth: 11.25, fitToWidth: false,
  });
  const widths = { A: 75.875, B: 8.625 };
  for (let c = 3; c <= 26; c += 1) widths[columnName(c)] = 6.75;
  sheet.widths(widths);
  if (!entries.length) {
    sheet.text('A1', `還沒有人填${phase === 'pre' ? '前測' : '後測'}。`, STYLE.fbText);
    return sheet;
  }

  // 量表題的比例表＋圖表
  const scale = questions.filter((q) => q.type === 'scale');
  let next = 1;
  if (scale.length) {
    FEEDBACK_LABELS.forEach((l, i) => {
      sheet.text(`${columnName(i + 2)}1`, l, l === '同意' || l === '普通' ? STYLE.fbTextRight : STYLE.fbText);
    });
    sheet.height(1, 15.75);
    const shares = scale.map((q) => {
      const answers = entries.map((e) => answerText(q, e.answers[q.id])).filter(Boolean);
      return FEEDBACK_LABELS.map((l) => (answers.length ? answers.filter((a) => a === l).length / answers.length : 0));
    });
    scale.forEach((q, k) => {
      const row = k + 2;
      sheet.text(`A${row}`, q.text, STYLE.fbText).height(row, 15.75);
      shares[k].forEach((v, i) => sheet.num(`${columnName(i + 2)}${row}`, v, STYLE.fbPercent));
    });
    const last = scale.length + 1;
    const quoted = `'${name.replace(/'/g, "''")}'`;
    sheet.chart({
      title: chartTitle,
      at: { col: 7, row: 0, colOff: 88900, rowOff: 68262 },
      // 原檔的大小（6 × 3.67 吋，十題）；題目多的話每多一題長高一點，橫條才不會擠成一團
      width: 6 * EMU_PER_INCH,
      height: 3352800 + Math.max(0, scale.length - 10) * Math.round(0.25 * EMU_PER_INCH),
      categories: { ref: `${quoted}!$A$2:$A$${last}`, values: scale.map((q) => q.text) },
      series: FEEDBACK_LABELS.map((l, i) => {
        const col = columnName(i + 2);
        return { name: l, color: FEEDBACK_COLORS[i], ref: `${quoted}!$${col}$2:$${col}$${last}`, values: shares.map((r) => r[i]) };
      }),
    });
    // 原檔十題的比例表到第 11 列、開放題從第 20 列開始：中間空 8 列
    next = last + 9;
  }

  // 開放題（還有單選、複選）：題目一列，底下每份回答一列
  for (const q of questions.filter((x) => x.type !== 'scale')) {
    sheet.text(`A${next}`, q.text, STYLE.fbOpenHead).height(next, rowHeightFor(q.text, { px: 16, line: 16.5 }));
    next += 1;
    const answers = entries.map((e) => answerText(q, e.answers[q.id]).trim()).filter(Boolean);
    if (!answers.length) answers.push('');
    answers.forEach((a, i) => {
      let style;
      if (i === answers.length - 1) style = STYLE.fbAnswerLast;
      else if (i === 0) style = STYLE.fbAnswerFirst;
      else style = i % 2 ? STYLE.fbAnswerWhite : STYLE.fbAnswerGray;
      sheet.text(`A${next}`, a, style).height(next, rowHeightFor(a));
      next += 1;
    });
  }
  return sheet;
}

// ---------------------------------------------------------------- 每人的回答

function phaseSheet(results, phase, label) {
  const questions = questionsOf(results, phase);
  // 選天數報名的後測：一天一份，每一份一列，多一欄「參加日期」
  const perDay = phase === 'post' && results.perDayPost;
  const entries = entriesOf(results, phase);
  const first = perDay ? 4 : 3; // 第一題在第幾欄

  const sheet = new Sheet(label, { freezeRows: 1, gridLines: true });
  // A 欄同時放填寫時間和下面百分比表的題目，跟範本一樣開寬一點題目才看得完整
  const hasScale = questions.some((q) => q.type === 'scale');
  const widths = { A: hasScale ? 47.5 : 20, B: 12 };
  sheet.text('A1', '時間戳記', STYLE.sheetHead).text('B1', '姓名', STYLE.sheetHead);
  if (perDay) { sheet.text('C1', '參加日期', STYLE.sheetHead); widths.C = 14; }
  questions.forEach((q, i) => {
    const col = columnName(i + first);
    sheet.text(`${col}1`, q.text, STYLE.sheetHead);
    widths[col] = q.type === 'text' ? 30 : 22;
  });
  sheet.widths(widths);

  entries.forEach((e, r) => {
    const row = r + 2;
    const at = excelDateTime(e.at);
    if (at === null) sheet.text(`A${row}`, e.at || '', STYLE.plain);
    else sheet.num(`A${row}`, at, STYLE.dateTime);
    sheet.text(`B${row}`, e.name, STYLE.plain);
    if (perDay) sheet.text(`C${row}`, e.day, STYLE.plain);
    questions.forEach((q, i) => {
      const text = answerText(q, e.answers[q.id]);
      if (text) sheet.text(`${columnName(i + first)}${row}`, text, STYLE.plain);
    });
  });
  const people = entries; // 下面的百分比表照每一份算

  // 百分比表：只有量表題、而且有人填過才排
  const scale = questions.map((q, i) => ({ q, col: columnName(i + first) })).filter(({ q }) => q.type === 'scale');
  if (!people.length || !scale.length) return sheet;
  const last = people.length + 1;
  const head = last + 2;
  SCALE_LABELS.forEach((l, i) => sheet.text(`${columnName(i + 2)}${head}`, l, STYLE.small));
  scale.forEach(({ q, col }, k) => {
    const row = head + 1 + k;
    const range = `$${col}$2:$${col}$${last}`;
    const answers = people.map((p) => answerText(q, p.answers[q.id])).filter(Boolean);
    sheet.text(`A${row}`, q.text, STYLE.small);
    SCALE_LABELS.forEach((l, i) => {
      const at = columnName(i + 2);
      if (!answers.length) {
        sheet.num(`${at}${row}`, 0, STYLE.percent);
        return;
      }
      const share = answers.filter((a) => a === l).length / answers.length;
      sheet.formula(`${at}${row}`, `COUNTIF(${range},${at}$${head})/COUNTA(${range})`, STYLE.percent, share);
    });
  });
  return sheet;
}

function compareSheet(results) {
  const sheet = new Sheet('前後對照');
  sheet.widths({ A: 46, B: 12, C: 11, D: 11, E: 11, F: 10, G: 10, H: 10 });
  sheet.text('A1', '前後對照（量表題，前後測都問的才算得出來；只算前後都有填的人）', STYLE.plainTitle);
  const heads = ['題目', '前後都填的人數', '前測平均', '後測平均', '平均進步', '進步人數', '持平人數', '退步人數'];
  heads.forEach((h, i) => sheet.text(`${columnName(i + 1)}2`, h, STYLE.head));
  sheet.height(2, 33);
  results.stats.forEach((s, k) => {
    const row = k + 3;
    sheet.text(`A${row}`, s.text, STYLE.text);
    [s.n, s.pre, s.post, s.diff, s.improved, s.same, s.dropped]
      .forEach((v, i) => sheet.num(`${columnName(i + 2)}${row}`, v, STYLE.num));
  });
  return sheet;
}

/** surveyResults() 的結果 → .xlsx（Buffer）。title：活動名稱（圖表標題用） */
export function surveyWorkbook(results, { title = '' } = {}) {
  const book = new Workbook({ activeSheet: 0 });
  const phases = PHASES.filter(([phase]) => questionsOf(results, phase).length);
  const both = phases.length > 1;
  for (const [phase, label] of phases) {
    const name = both ? `${label}回饋圖表` : '回饋圖表';
    book.add(feedbackSheet(results, phase, name, `${title} ${both ? label : ''}回饋圖表`.trim()));
  }
  for (const [phase, label] of phases) book.add(phaseSheet(results, phase, `${label}回覆`));
  if (results.stats.length) book.add(compareSheet(results));
  if (!book.sheets.length) {
    book.add(new Sheet('前後測').text('A1', '這個活動還沒有設定前後測題目。', STYLE.plain));
  }
  return book.build();
}
