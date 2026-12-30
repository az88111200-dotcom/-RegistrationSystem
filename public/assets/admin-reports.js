// 後台：月報統計。居住地區、年齡、身分別的人次，可以回看歷月與依活動分類篩選。

import { api, $, el, formatDate, showNotice, hideNotice } from './common.js';
import { requireLogin, adminHeader, confirmDelete } from './admin-common.js';

const notice = el('div', { class: 'notice', hidden: true });
const body = el('div');
// 手動人次的表單放這裡。重新統計時整個 body 會重畫，
// 但這個節點是同一個，所以填到一半的表單不會被洗掉。
const manualFormSlot = el('div');
const manualAddRow = el('div', { class: 'row', style: 'margin-bottom:12px' });
// 月報其他欄位（參訪、社區工作、會議訓練、FB／IG）畫在這裡
const extrasSlot = el('div');

/** 收掉手動人次的表單，把「新增」按鈕放回來。 */
function closeManualForm() {
  manualFormSlot.innerHTML = '';
  manualAddRow.hidden = false;
}

/** 目前的篩選條件，改了就重新查。 */
const filter = {
  month: '',
  basis: 'attendance',
  programCategory: '',
  serviceType: '',
  subCategory: '',
};

const queryString = () => new URLSearchParams(
  Object.entries(filter).filter(([, v]) => v !== ''),
).toString();

/** 2026-08 → 2026 年 8 月；2026-Q4 → 2026 年第四季（10–12 月）；2026 → 2026 年全年度 */
const QUARTER_NAMES = ['第一季（1–3 月）', '第二季（4–6 月）', '第三季（7–9 月）', '第四季（10–12 月）'];
function monthLabel(m) {
  let parts = /^(\d{4})-(\d{2})$/.exec(m || '');
  if (parts) return `${parts[1]} 年 ${Number(parts[2])} 月`;
  parts = /^(\d{4})-Q([1-4])$/.exec(m || '');
  if (parts) return `${parts[1]} 年${QUARTER_NAMES[Number(parts[2]) - 1]}`;
  parts = /^(\d{4})$/.exec(m || '');
  if (parts) return `${parts[1]} 年全年度`;
  return m;
}

/** 選的是不是單一個月（月報其他欄位、社會局月報、補登都要單一個月）。 */
const isSingleMonth = (m) => /^\d{4}-\d{2}$/.test(m || '');

/** 某個月是不是在選的期間裡（一個月／一季／全年度）。 */
function inPeriod(month, period) {
  if (!period) return true;
  if (isSingleMonth(period)) return month === period;
  const q = /^(\d{4})-Q([1-4])$/.exec(period);
  if (q) return month.slice(0, 4) === q[1] && Math.ceil(Number(month.slice(5, 7)) / 3) === Number(q[2]);
  return month.slice(0, 4) === period;
}

/**
 * 期間下拉的選項：全年度、各季、各月，中間用分隔線隔開。
 * 有資料的月份才列，季與年度從這些月份推出來。
 */
function periodOptions(months) {
  const years = [...new Set(months.map((m) => m.slice(0, 4)))].sort().reverse();
  const quarters = [...new Set(months.map((m) => `${m.slice(0, 4)}-Q${Math.ceil(Number(m.slice(5)) / 3)}`))].sort().reverse();
  const divider = (text) => ({ value: `__${text}`, label: `── ${text} ──`, disabled: true });
  return [
    divider('全年度'), ...years.map((y) => ({ value: y, label: monthLabel(y) })),
    divider('季'), ...quarters.map((q) => ({ value: q, label: monthLabel(q) })),
    divider('月'), ...months.map((m) => ({ value: m, label: monthLabel(m) })),
  ];
}

/*
 * 一張分佈表：項目 + 人次 + 佔比。
 *
 * 人次可能來自兩邊：線上報名簽到（系統自己算的）與手動補登（社工填的）。
 * 兩邊都有的時候才拆成兩欄 —— 沒有補登的月份多兩欄只是噪音。
 */
function distributionTable(title, rows, note = '') {
  const num = (v) => Number(v) || 0;
  const total = rows.reduce((sum, r) => sum + num(r.count), 0);
  const split = rows.some((r) => num(r.manual) > 0);

  const card = el('div', { class: 'card' }, [
    el('h3', { style: 'margin:0 0 12px;font-size:1.02rem', text: title }),
  ]);

  if (!rows.length) {
    card.append(el('p', { class: 'help', style: 'margin:0', text: '這個月沒有資料。' }));
    return card;
  }

  const head = [el('th', { text: '項目' })];
  if (split) {
    head.push(el('th', { class: 'num', text: '簽到' }), el('th', { class: 'num', text: '補登' }));
  }
  head.push(el('th', { class: 'num', text: '人次' }), el('th', { class: 'num', text: '佔比' }));

  const cells = (r) => {
    const out = [el('td', { text: r.key })];
    if (split) {
      out.push(
        el('td', { class: 'num', text: String(num(r.counted)) }),
        el('td', { class: 'num', text: String(num(r.manual)) }),
      );
    }
    out.push(
      el('td', { class: 'num', text: String(num(r.count)) }),
      el('td', { class: 'num', text: total ? `${Math.round((num(r.count) / total) * 100)}%` : '—' }),
    );
    return out;
  };

  const sumOf = (field) => rows.reduce((sum, r) => sum + num(r[field]), 0);
  const footer = [el('td', { text: '合計' })];
  if (split) {
    footer.push(
      el('td', { class: 'num', text: String(sumOf('counted')) }),
      el('td', { class: 'num', text: String(sumOf('manual')) }),
    );
  }
  footer.push(
    el('td', { class: 'num', text: String(total) }),
    el('td', { class: 'num', text: '100%' }),
  );

  card.append(el('div', { class: 'table-scroll' }, [
    // stat-table：固定欄寬，三張分佈表的人次欄才會上下對齊
    el('table', { class: split ? 'stat-table stat-table-split' : 'stat-table' }, [
      el('thead', {}, el('tr', {}, head)),
      el('tbody', {}, [
        ...rows.map((r) => el('tr', {}, cells(r))),
        el('tr', { style: 'font-weight:800;background:var(--leaf-50)' }, footer),
      ]),
    ]),
  ]));
  if (note) card.append(el('p', { class: 'help', style: 'margin:10px 0 0', text: note }));
  return card;
}

/*
 * 三張分佈表。
 *
 * 三張都沒資料時（那個月沒有人簽到）併成一行字就好 —— 三張卡各自
 * 寫一次「這個月沒有資料」會佔掉快一個螢幕，卻什麼也沒告訴人。
 */
function distributions(report) {
  const tables = [
    ['居住地區人次', report.byDistrict],
    ['年齡人次', report.byAge],
    ['身分別人次', report.byIdentity],
    // 從報名表的「特殊家庭狀況」推：勾隔代教養→隔代教養、勾單親→單親、有填但都沒勾→雙親
    ['家庭型態人次', report.byFamily || [],
      '看報名表的「特殊家庭狀況」：勾隔代教養的算隔代教養、勾單親的算單親（兩個都勾算隔代教養），'
      + '有填但兩個都沒勾的算雙親，沒填這一題的算未填。補登的人次沒有家庭資料，不算進這張表。'],
  ];
  if (tables.every(([, rows]) => !rows.length)) {
    return [el('p', { class: 'help', style: 'margin:18px 0' },
      '這個月沒有簽到紀錄，補登時也還沒填居住地區與年齡，'
      + '所以沒有居住地區／年齡／身分別／家庭型態的分佈。')];
  }
  return tables.map(([title, rows, note]) => distributionTable(title, rows, note));
}

function activityTable(activities) {
  if (!activities.length) {
    return el('div', { class: 'empty' }, [
      el('strong', { text: '這個月沒有活動' }),
      '換一個月份，或把篩選條件放寬看看。',
    ]);
  }
  return el('div', { class: 'table-scroll' }, [
    el('table', {}, [
      el('thead', {}, el('tr', {}, [
        el('th', { text: '活動日期' }),
        el('th', { text: '活動名稱' }),
        el('th', { text: '方案分類' }),
        el('th', { text: '服務類型' }),
        el('th', { text: '細分類' }),
        el('th', { class: 'num', text: '報名人次' }),
      ])),
      el('tbody', {}, activities.map((a) => el('tr', {}, [
        el('td', { text: formatDate(a.eventDate) }),
        el('td', { class: 'wrap-cell' }, el('a', {
          href: `/admin/activity/${a.id}`, style: 'font-weight:700', text: a.title,
        })),
        el('td', { text: a.programCategory || '—' }),
        el('td', { text: a.serviceType || '—' }),
        el('td', { text: a.subCategory || '—' }),
        el('td', { class: 'num', text: String(a.registrationCount) }),
      ]))),
    ]),
  ]);
}

/**
 * 本期活動明細（出席基準）：一堂課一列。
 *
 * 跟社會局月報的活動明細是同一份名單 —— 這個月排了的每一堂都列出來，
 * 人次是那一堂的簽到數；沒人簽到的是 0（多半是忘了點名，一眼就看得到）。
 * 補登的也列進來，標「補登」。
 */
function sessionTable(sessions) {
  if (!sessions.length) {
    return el('div', { class: 'empty' }, [
      el('strong', { text: '這個月沒有課程' }),
      '換一個月份，或把篩選條件放寬看看。',
    ]);
  }
  const total = sessions.reduce((n, s) => n + s.count, 0);
  const timeOf = (s) => (s.startTime ? `${s.startTime}${s.endTime ? `–${s.endTime}` : ''}` : '');
  return el('div', { class: 'table-scroll' }, [
    el('table', { class: 'session-detail' }, [
      el('thead', {}, el('tr', {}, [
        el('th', { text: '日期' }),
        el('th', { text: '時間' }),
        el('th', { text: '課程' }),
        el('th', { text: '方案分類' }),
        el('th', { text: '服務類型' }),
        el('th', { text: '細分類' }),
        el('th', { class: 'num', text: '簽到人次' }),
      ])),
      el('tbody', {}, sessions.map((s) => el('tr', { class: s.count ? '' : 'is-zero' }, [
        el('td', { text: s.date ? formatDate(s.date) : '（沒填日期）' }),
        el('td', { class: 'nowrap', text: timeOf(s) || '—' }),
        el('td', { class: 'wrap-cell' }, s.manual
          ? [el('span', { class: 'pill', text: '補登' }), ' ', el('strong', { text: s.title })]
          : [
            el('a', { href: `/admin/activity/${s.activityId}`, style: 'font-weight:700', text: s.title }),
            el('div', {
              class: 'help', style: 'margin:2px 0 0',
              text: [s.total > 1 ? `第 ${s.no}／${s.total} 堂` : '', s.sessionTitle].filter(Boolean).join('　·　'),
            }),
          ]),
        el('td', { text: s.programCategory || '—' }),
        el('td', { text: s.serviceType || '—' }),
        el('td', { text: s.subCategory || '—' }),
        el('td', { class: 'num', text: String(s.count) }),
      ]))),
      el('tfoot', {}, el('tr', {}, [
        el('td', { colspan: '6', text: `共 ${sessions.length} 堂` }),
        el('td', { class: 'num', text: String(total) }),
      ])),
    ]),
  ]);
}

/** 提醒還沒分類的活動，不然月報會少算。 */
function uncategorisedWarning(activities) {
  const missing = activities.filter((a) => !a.programCategory || !a.serviceType);
  if (!missing.length) return null;
  return el('div', { class: 'notice notice-warn' }, [
    el('strong', { text: `有 ${missing.length} 個活動還沒分類：` }),
    el('div', { style: 'margin-top:4px' }, missing.map((a) => a.title).join('、')),
    el('div', { class: 'help', style: 'margin-top:6px' },
      '到「活動管理」編輯活動補上分類，依分類篩選時才算得到這些活動。'),
  ]);
}

let downloadLink;
let bureauLink;

/**
 * 社會局月報的下載連結。
 *
 * 那份表是一個月一張，沒選月份就產不出來 —— 這時把按鈕變成不能按的樣子，
 * 並把原因寫在按鈕上，不要讓人按了才發現沒反應。
 */
function updateBureauLink(month) {
  if (!bureauLink) return;
  if (month && !isSingleMonth(month)) {
    // 季／全年度：社會局月報是一個月一張，請選那一季或那一年的最後一個月（檔案裡就有前面每個月）
    bureauLink.removeAttribute('href');
    bureauLink.textContent = '📗 社會局月報（要選單一月份）';
    bureauLink.classList.add('btn-disabled');
    return;
  }
  if (month) {
    bureauLink.href = `/api/admin/reports/bureau.xlsx?month=${encodeURIComponent(month)}`;
    // 檔名跟裡面的工作表一樣用民國年月（2026-09 → 11509），跟園方那個大檔的分頁名稱對得上
    const [y, m] = month.split('-');
    bureauLink.download = `培力園_社會局月報_${Number(y) - 1911}${m}.xlsx`;
    bureauLink.textContent = '📗 社會局月報（Excel）';
    bureauLink.classList.remove('btn-disabled');
  } else {
    bureauLink.removeAttribute('href');
    bureauLink.textContent = '📗 社會局月報（要先選月份）';
    bureauLink.classList.add('btn-disabled');
  }
}

async function load() {
  hideNotice(notice);
  body.innerHTML = '';
  body.append(el('p', { class: 'loading', text: '統計中…' }));

  const report = await api(`/api/admin/reports?${queryString()}`);
  if (downloadLink) downloadLink.href = `/api/admin/reports/export.csv?${queryString()}`;
  updateBureauLink(report.month);

  const label = report.month ? monthLabel(report.month) : '全部期間';
  const basisText = {
    attendance: '依出席月份 - 實際簽到人次',
    event: '依活動舉辦月份 - 實際報名人次',
  }[report.basis];
  const isAttendance = report.basis === 'attendance';

  body.innerHTML = '';
  body.append(
    el('div', { class: 'stat-grid' }, [
      [isAttendance ? '課程場次' : '活動場次', isAttendance ? 'sessions' : 'activities'],
      [isAttendance ? '實際簽到人次' : '實際報名人次', 'registrations'],
      // 「實際人數」（去重的人頭數）園方決定不在這頁顯示
    ].map(([label, key]) => el('div', { class: 'stat' }, [
      el('div', { class: 'n', text: String(report.totals[key]) }),
      el('div', { class: 'l', text: label }),
      // 有手動填的數字才拆開顯示，不然每張卡都多一行沒用的字
      report.manualTotals[key]
        ? el('div', { class: 'stat-split' },
          `系統統計 ${report.counted[key]}　＋　手動填入 ${report.manualTotals[key]}`)
        : null,
    ]))),
    el('p', { class: 'help', style: 'margin:-8px 0 16px' },
      `${label}　·　${basisText}　·　`
      + (isAttendance
        // 交給政府的服務量用這個。候補只要人有來、有簽到就算進去，
        // 工作人員不必為了報表特地把候補改成正取。
        ? '「實際簽到人次」是簽到筆數，同一個人來三堂課算三人次；'
          + '候補的少年只要當天有來簽到就算進去，不用先改成正取。'
        : '「實際報名人次」是報名筆數，同一個人報兩個活動算兩人次；候補不列入計算。')
      // 補登的人次也進得了三張分佈表，但居住地區與年齡要補登時自己填
      + (report.manualTotals.registrations
        ? '　補登的人次沒有個人資料，身分別可以直接換算；'
          + '居住地區與年齡要在補登時一起填，填了才會進下面的分佈表。'
        : '')),
  );

  const warning = uncategorisedWarning(report.activities);
  if (warning) body.append(warning);

  body.append(
    // 補登放在最上面：月底要做的事就是把沒進系統的課補進來，
    // 下面那些統計表是補完之後回頭核對用的
    // 月底要動手做的兩件事擺最上面，下面的統計表是補完之後回頭核對用的
    el('h2', { class: 'section-title', text: '補登活動人次' }),
    manualSection(report),
    el('h2', { class: 'section-title', text: '月報其他欄位' }),
    extrasSlot,
    el('h2', { class: 'section-title', text: '居住地區／年齡／身分別／家庭型態人次' }),
    ...distributions(report),
    el('h2', { class: 'section-title', text: '本期活動明細' }),
    // 出席基準一堂課一列；依活動舉辦月份看報名人次時，報名是整個活動算一次，維持一個活動一列
    report.basis === 'attendance' ? sessionTable(report.sessions || []) : activityTable(report.activities),
  );

  // 手填的那幾塊另外拿一次，慢一點沒關係，不要卡住上面的統計
  extrasSlot.innerHTML = '';
  extrasSlot.append(el('p', { class: 'help', text: '載入中…' }));
  extrasSection(report.month)
    .then((node) => { extrasSlot.innerHTML = ''; extrasSlot.append(node); })
    .catch((err) => {
      extrasSlot.innerHTML = '';
      extrasSlot.append(el('p', { class: 'help', text: `讀不到：${err.message}` }));
    });

  return report;
}

// ---------------------------------------------------------------- 手動人次

/** 2026-11 有幾天。Date 的第 0 天就是上個月的最後一天。 */
function lastDayOf(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 2026-08-05 → 8/5（三）。沒有日期就顯示月份。 */
function dayLabel(m) {
  if (!m.date) return monthLabel(m.month);
  const d = new Date(`${m.date}T00:00:00Z`);
  const week = '日一二三四五六'[d.getUTCDay()];
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${week}）`;
}

/** 這筆補登的一列。 */
function manualRow(m, report) {
  const split = m.generalMale + m.generalFemale + m.nativeMale + m.nativeFemale;
  return el('tr', {}, [
    el('td', { text: dayLabel(m) }),
    el('td', { class: 'wrap-cell' }, [
      el('strong', { text: m.title }),
      m.note ? el('div', { class: 'help', style: 'margin-top:2px', text: m.note }) : null,
    ]),
    el('td', { text: m.serviceType || '—' }),
    el('td', { text: m.subCategory || '—' }),
    el('td', { class: 'num', text: String(m.generalMale) }),
    el('td', { class: 'num', text: String(m.generalFemale) }),
    el('td', { class: 'num', text: String(m.nativeMale) }),
    el('td', { class: 'num', text: String(m.nativeFemale) }),
    // 舊資料只有總人次、沒分男女，標出來讓社工知道那幾筆進不了社會局月報的分格
    el('td', { class: 'num' }, split
      ? el('strong', { text: String(m.headcount) })
      : el('span', { class: 'help', title: '當初只填了總人次，沒有分男女與身分別', text: `${m.headcount}（未分）` })),
    el('td', {}, el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, [
      el('button', {
        class: 'btn btn-ghost btn-sm', text: '編輯',
        onClick: () => openManualForm(report, m),
      }),
      el('button', {
        class: 'btn btn-ghost btn-sm', text: '刪除',
        onClick: () => removeManual(m),
      }),
    ])),
  ]);
}

/** 手動人次區塊：說明、清單、新增按鈕。表單開在清單上面。 */
function manualSection(report) {
  const list = report.manualCounts;
  const totals = report.manualTotals;

  const section = el('div', {}, [
    el('p', { class: 'help', style: 'margin:-6px 0 12px' },
      '沒辦法一場一場開進系統的課程（例如烘焙課一個月好幾次、每次來的人都不一樣），'
      + '在這裡一次補完整個月。會加進上面的總數，也會進社會局月報的活動明細。'
      + '補登時順手填居住地區與年齡，下面的分佈表就算得進去。'),
    manualFormSlot,
    manualAddRow,
  ]);

  manualAddRow.innerHTML = '';
  manualAddRow.append(el('button', {
    class: 'btn', text: '＋ 補登一個課程的人次',
    onClick: () => openBatchForm(report),
  }));
  // 表單開著的時候就把按鈕收起來，免得畫面上同時有兩個入口
  manualAddRow.hidden = manualFormSlot.childElementCount > 0;

  if (!list.length) {
    section.append(el('div', { class: 'empty' }, [
      el('strong', { text: '這個月還沒有補登的人次' }),
      '沒進系統的課程，按上面的按鈕一次把整個月補完。',
    ]));
    return section;
  }

  const sum = (key) => list.reduce((n, m) => n + m[key], 0);
  section.append(el('div', { class: 'table-scroll' }, [
    el('table', {}, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { rowspan: '2', text: '日期' }),
          el('th', { rowspan: '2', text: '活動名稱' }),
          el('th', { rowspan: '2', text: '服務類型' }),
          el('th', { rowspan: '2', text: '項目' }),
          el('th', { colspan: '2', class: 'num', text: '一般生' }),
          el('th', { colspan: '2', class: 'num', text: '原住民' }),
          el('th', { rowspan: '2', class: 'num', text: '合計' }),
          el('th', { rowspan: '2', text: '操作' }),
        ]),
        el('tr', {}, [
          el('th', { class: 'num', text: '男' }),
          el('th', { class: 'num', text: '女' }),
          el('th', { class: 'num', text: '男' }),
          el('th', { class: 'num', text: '女' }),
        ]),
      ]),
      el('tbody', {}, [
        ...list.map((m) => manualRow(m, report)),
        el('tr', { style: 'font-weight:800;background:var(--leaf-50)' }, [
          el('td', { text: '小計' }),
          el('td', { text: `${list.length} 場` }),
          el('td', {}), el('td', {}),
          el('td', { class: 'num', text: String(sum('generalMale')) }),
          el('td', { class: 'num', text: String(sum('generalFemale')) }),
          el('td', { class: 'num', text: String(sum('nativeMale')) }),
          el('td', { class: 'num', text: String(sum('nativeFemale')) }),
          el('td', { class: 'num', text: String(totals.registrations) }),
          el('td', {}),
        ]),
      ]),
    ]),
  ]));
  return section;
}

/**
 * 補登表單裡的「居住地區人次」「年齡人次」。
 *
 * 形狀跟月報其他欄位那幾塊一樣（收起來只佔一列、點開來是一張小表），
 * 但存法不同 —— 這兩份跟著這一次補登一起送出，不是自己一個 API。
 *
 * getTotal() 回傳要對帳的總人次。
 * initial 是原本存的（編輯時帶回來），where 是對帳時怎麼稱呼那個總數
 * （新增時是「上面」，編輯單一場時是「這個課程」—— 分佈是整個課程一份）。
 */
function profileBlock(kind, spec, getTotal, { initial = [], where = '上面' } = {}) {
  const balance = el('p', { class: 'extra-balance' });
  const summary = el('span', { class: 'extra-sum' });

  /*
   * 選項全部直接攤開（新北 29 區、11歲以下～19歲以上），每一格只填數字。
   * 原本是一列一列「先選地區、再填人次」，填五個區就要點五次下拉 ——
   * 社工拿著簽到單照順序往下填、Tab 一路跳下去比較快，沒人的格子空著就好。
   */
  const cells = spec.labelOptions.map((label) => ({
    label,
    input: el('input', {
      type: 'number', min: '0', step: '1', placeholder: '0', inputmode: 'numeric',
      'aria-label': `${label}的人次`,
      value: String(initial.find((r) => r.label === label)?.n || ''),
    }),
  }));

  /** 目前填了什麼（沒填或填 0 的不算）。 */
  const read = () => cells
    .map(({ label, input }) => ({ label, n: Math.max(0, Math.round(Number(input.value) || 0)) }))
    .filter((r) => r.n > 0);

  function refresh() {
    const filled = read();
    const got = filled.reduce((n, r) => n + r.n, 0);
    const want = getTotal();
    summary.textContent = filled.length
      ? `${filled.length} ${kind === 'age' ? '個年齡' : '區'}　${got} 人次`
      : '尚未填寫';
    summary.classList.toggle('extra-sum-none', !filled.length);
    if (!filled.length) {
      // 還沒開始填就不要先罵人 —— 這兩份本來就可以留白
      balance.textContent = want
        ? `可以留白。要填的話，加起來要等於${where}的 ${want} 人次。`
        : `可以留白。要填的話，加起來要等於${where}填的總人次。`;
      balance.classList.add('is-ok');
      return;
    }
    const diff = want - got;
    balance.textContent = diff === 0
      ? `✓ 加起來 ${got} 人次，跟${where}對得上。`
      : `${where}是 ${want} 人次，這裡目前是 ${got}，`
        + `${diff > 0 ? `還少 ${diff}` : `多了 ${-diff}`} 人次。`;
    balance.classList.toggle('is-ok', diff === 0);
  }

  const grid = el('div', { class: 'tally-grid' }, cells.map(({ label, input }) =>
    el('label', { class: 'tally-cell' }, [el('span', { text: label }), input])));
  // 有填數字的格子標出來，一眼看得到填了哪幾區
  const mark = () => {
    for (const { input } of cells) {
      input.parentElement.classList.toggle('is-filled', Number(input.value) > 0);
    }
  };
  grid.addEventListener('input', () => { mark(); refresh(); });
  mark();
  refresh();

  const node = el('details', { class: 'extra-row' }, [
    el('summary', {}, [el('span', { class: 'extra-name', text: spec.title }), summary]),
    el('div', { class: 'extra-body' }, [
      // 說明是給「新增」寫的（總人次在上面）；編輯單一場時要對的是整個課程
      el('p', { class: 'help', style: 'margin:0 0 8px',
        text: where === '上面' ? spec.help : spec.help.replace('上面填的總人次', `${where}的總人次`) }),
      balance,
      grid,
    ]),
  ]);
  return { kind, node, read, refresh };
}

/**
 * 一次補一整個課程的表單。
 *
 * 上面填一次共用的（活動名稱、服務類型、項目），下面一場一列填日期與人數。
 * 這是為了烘焙課那種「一個月上好幾次、每次來的人都不一樣」的課設計的 ——
 * 共用的東西不要重複打，變動的東西一列一列排好，用 Tab 一路填到底。
 */
function openBatchForm(report) {
  const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);
  /*
   * 要補到哪個月，讓社工自己選、而且看得到。
   * 這裡限制日期只能落在這個月內 —— 補登最容易出、也最難發現的錯
   * 就是月份填錯（尤其月初在補上個月的資料時）。
   */
  const monthInput = el('input', {
    type: 'month', name: 'month', required: true, value: isSingleMonth(filter.month) ? filter.month : now,
  });
  const monthOf = () => monthInput.value || now;

  const formNotice = el('div', { class: 'notice', hidden: true });
  const rowsBody = el('tbody');
  const totalCell = el('strong', { text: '0' });
  const countCell = el('span', { class: 'help', text: '' });

  /*
   * 居住地區與年齡：跟著這個課程一起填。
   *
   * 補登的課沒有個別報名資料，系統算不出這些人住哪、幾歲，可是月報的
   * 分佈表要。填的時機就是現在 —— 社工手上正拿著簽到單，事後另外找
   * 一塊填，人早就不記得那個月誰來過了。
   *
   * 兩份都可以留白（趕時間先把人次補進去），但只要填了就要加起來等於
   * 上面的總人次，差多少當場寫出來。
   */
  // total 要先宣告：profileBlock 一建好就會算一次「還差幾個」
  let total = 0;
  const profiles = (report.profileKinds
    ? Object.entries(report.profileKinds).map(([kind, spec]) => profileBlock(kind, spec, () => total))
    : []);

  /** 重算下面那條「總共幾場、幾人次」。 */
  function retotal() {
    let people = 0;
    let filled = 0;
    for (const tr of rowsBody.children) {
      const date = tr.querySelector('input[type="date"]').value;
      const n = [...tr.querySelectorAll('input[type="number"]')]
        .reduce((sum, i) => sum + (Number(i.value) || 0), 0);
      tr.querySelector('.row-sum').textContent = n ? String(n) : '';
      if (date || n) { people += n; filled += 1; }
    }
    total = people;
    totalCell.textContent = String(people);
    countCell.textContent = filled ? `${filled} 場` : '還沒填';
    // 上面的人次一改，下面「還差幾個」的提示要跟著動
    for (const p of profiles) p.refresh();
  }

  /** 一列 = 一場。 */
  function addRow(date = '') {
    const num = () => el('input', {
      type: 'number', min: '0', step: '1', placeholder: '0',
      style: 'width:100%;min-width:52px;text-align:right',
    });
    const cells = [num(), num(), num(), num()];
    const dateInput = el('input', {
      type: 'date', value: date,
      // 限制在選定的月份裡，填錯月份是最容易發生也最難發現的錯。
      // 月底那天要真的算出來 —— 寫死 31 號在只有 30 天的月份是無效日期
      min: `${monthOf()}-01`, max: `${monthOf()}-${String(lastDayOf(monthOf())).padStart(2, '0')}`,
      style: 'width:100%;min-width:140px',
    });
    const sum = el('td', { class: 'num row-sum' });
    const tr = el('tr', {}, [
      el('td', {}, dateInput),
      ...cells.map((c) => el('td', {}, c)),
      sum,
      el('td', {}, el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', text: '✕',
        title: '刪掉這一列',
        onClick: () => { tr.remove(); if (!rowsBody.children.length) addRow(); retotal(); },
      })),
    ]);
    // 填到最後一列就自動再長一列，不用一直去按「再加一場」
    tr.addEventListener('input', () => {
      retotal();
      if (tr === rowsBody.lastElementChild) addRow();
    });
    rowsBody.append(tr);
    return tr;
  }

  const pick = (name, options, current, blank) => {
    const node = el('select', { name });
    node.append(el('option', { value: '', text: blank }));
    for (const opt of options) {
      const o = el('option', { value: opt, text: opt });
      if (opt === current) o.selected = true;
      node.append(o);
    }
    return node;
  };
  const field = (label, input, help) => el('div', { class: 'field' }, [
    el('label', {}, [label, help ? el('span', { class: 'help', text: help }) : null]),
    input,
  ]);

  const form = el('form', { class: 'card' }, [
    el('h3', { style: 'margin:0 0 4px;font-size:1.02rem', text: '補登一個課程的人次' }),
    el('p', { class: 'help', style: 'margin:0 0 12px' },
      '上面填一次就好，下面一場一列。日期只能填在選定的月份裡。'),
    formNotice,
    el('div', { class: 'grid-2' }, [
      field('補到哪個月', monthInput),
      field('活動名稱', el('input', {
        type: 'text', name: 'title', required: true, placeholder: '例：烘焙課',
      }), '整個課程共用一個名稱'),
      field('項目', el('input', {
        type: 'text', name: 'subCategory', list: 'manual-sub-list',
        value: filter.subCategory || '', placeholder: '例：社團、就業培力',
      }), '社會局月報「項目」那一欄'),
      field('服務類型', pick('serviceType', report.serviceTypes, filter.serviceType || '', '（不分類）')),
      field('方案分類', pick('programCategory', report.programCategories, filter.programCategory || '', '（不分類）')),
      el('datalist', { id: 'manual-sub-list' },
        report.subCategories.map((s) => el('option', { value: s }))),
      el('div', { class: 'span-2' }, field('備註', el('input', {
        type: 'text', name: 'note', placeholder: '例：合辦單位、人次怎麼算來的（可不填）',
      }))),
    ]),
    el('div', { class: 'table-scroll', style: 'margin-top:8px' }, [
      el('table', { class: 'batch-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', { rowspan: '2', text: '日期' }),
            el('th', { colspan: '2', class: 'num', text: '一般生' }),
            el('th', { colspan: '2', class: 'num', text: '原住民' }),
            el('th', { rowspan: '2', class: 'num', text: '小計' }),
            el('th', { rowspan: '2' }),
          ]),
          el('tr', {}, [
            el('th', { class: 'num', text: '男' }),
            el('th', { class: 'num', text: '女' }),
            el('th', { class: 'num', text: '男' }),
            el('th', { class: 'num', text: '女' }),
          ]),
        ]),
        rowsBody,
      ]),
    ]),
    el('div', { class: 'row', style: 'margin-top:10px;align-items:center;gap:12px' }, [
      el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', text: '＋ 再加一場',
        onClick: () => addRow(),
      }),
      el('span', { class: 'help' }, ['合計 ', totalCell, ' 人次　', countCell]),
    ]),
    // 人次填完才分得出來誰住哪、幾歲，所以擺在場次表下面
    profiles.length
      ? el('div', { class: 'extras-card', style: 'margin-top:10px;padding:0 14px' },
        profiles.map((p) => p.node))
      : null,
    el('div', { class: 'row row-end', style: 'margin-top:12px' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: closeManualForm }),
      el('button', { type: 'submit', class: 'btn', text: '全部補登' }),
    ]),
  ]);

  // 改月份時，已經在畫面上的那幾列也要跟著換範圍，
  // 不然限制只有新長出來的列才有
  monthInput.addEventListener('change', () => {
    const m = monthOf();
    const min = `${m}-01`;
    const max = `${m}-${String(lastDayOf(m)).padStart(2, '0')}`;
    for (const tr of rowsBody.children) {
      const input = tr.querySelector('input[type="date"]');
      input.min = min;
      input.max = max;
      // 換月份之後已經填的日期就不對了，清掉比留著錯的好
      if (input.value && input.value.slice(0, 7) !== m) input.value = '';
    }
    retotal();
  });

  addRow();
  addRow();
  addRow();
  retotal();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNotice(formNotice);
    const shared = Object.fromEntries(new FormData(form).entries());

    const rows = [];
    for (const tr of rowsBody.children) {
      const date = tr.querySelector('input[type="date"]').value;
      const [gm, gf, nm, nf] = [...tr.querySelectorAll('input[type="number"]')]
        .map((i) => Number(i.value) || 0);
      // 整列都空白的略過 —— 最後一列本來就是自動長出來的空列
      if (!date && !(gm + gf + nm + nf)) continue;
      if (!date) {
        showNotice(formNotice, 'error', '有一列填了人數但沒填日期。');
        return;
      }
      rows.push({ date, generalMale: gm, generalFemale: gf, nativeMale: nm, nativeFemale: nf });
    }
    if (!rows.length) {
      showNotice(formNotice, 'error', '至少要填一場（日期加人數）。');
      return;
    }

    // 居住地區與年齡跟著這次補登一起送。留白沒關係，填了就得對得起來 ——
    // 這裡先擋一次，後端也會擋，但在畫面上講比較快
    const people = rows.reduce((n, r) =>
      n + r.generalMale + r.generalFemale + r.nativeMale + r.nativeFemale, 0);
    for (const p of profiles) {
      const filled = p.read();
      if (!filled.length) continue;
      const got = filled.reduce((n, r) => n + r.n, 0);
      if (got !== people) {
        showNotice(formNotice, 'error',
          `${report.profileKinds[p.kind].title}：加起來是 ${got} 人次，跟上面的 ${people} 人次對不起來。`);
        return;
      }
      shared[p.kind] = filled;
    }

    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    button.textContent = '補登中…';
    try {
      const result = await api('/api/admin/manual-counts', { method: 'POST', body: { shared, rows } });
      closeManualForm();
      // 補登的月份不在現在看的期間裡，就跳到那個月；在期間裡（例如看全年度）就留著
      if (filter.month && !inPeriod(result.month, filter.month)) filter.month = result.month;
      await buildAll();
      showNotice(notice, 'ok',
        `已補登 ${result.created} 場、${result.headcount} 人次。`);
    } catch (err) {
      showNotice(formNotice, 'error', err.message);
      button.disabled = false;
      button.textContent = '全部補登';
    }
  });

  manualFormSlot.innerHTML = '';
  manualFormSlot.append(form);
  manualAddRow.hidden = true;
  form.scrollIntoView({ block: 'center', behavior: 'smooth' });
  form.querySelector('input[name="title"]').focus();
}

/** 編輯某一場補登的人次。 */
async function openManualForm(report, existing) {
  const now = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);

  /*
   * 居住地區與年齡是「整個課程一份」（補登時整批一起填的），不是每一場各一份。
   * 所以要先問後端：這個課程還有哪幾場、其他場加起來幾人次、原本填了什麼 ——
   * 改完這一場之後，分佈要對到的是「整個課程」的新總數。
   */
  let batch = null;
  if (existing && report.profileKinds) {
    try {
      ({ batch } = await api(`/api/admin/manual-counts/${encodeURIComponent(existing.id)}`));
    } catch (err) {
      showNotice(notice, 'error', err.message);
      return;
    }
  }
  const value = existing || {
    month: isSingleMonth(filter.month) ? filter.month : now,
    date: '', title: '', headcount: '', people: '', sessions: 1,
    generalMale: 0, generalFemale: 0, nativeMale: 0, nativeFemale: 0,
    programCategory: filter.programCategory || '',
    serviceType: filter.serviceType || '',
    subCategory: filter.subCategory || '',
    note: '',
  };

  const field = (label, input, help) => el('div', { class: 'field' }, [
    el('label', {}, [label, help ? el('span', { class: 'help', text: help }) : null]),
    input,
  ]);
  const pick = (name, options, current, blank) => {
    const node = el('select', { name });
    node.append(el('option', { value: '', text: blank }));
    for (const opt of options) {
      const o = el('option', { value: opt, text: opt });
      if (opt === current) o.selected = true;
      node.append(o);
    }
    return node;
  };

  const formNotice = el('div', { class: 'notice', hidden: true });

  // 這一場現在是幾人次：四格加起來；四格都還沒分的舊資料沿用原本的總數
  let form;
  const thisRow = () => {
    const sum = ['generalMale', 'generalFemale', 'nativeMale', 'nativeFemale']
      .reduce((n, name) => n + (Number(form?.elements[name]?.value) || 0), 0);
    return sum || Number(value.headcount) || 0;
  };
  const courseTotal = () => (batch ? batch.othersHeadcount : 0) + thisRow();
  const profiles = batch
    ? Object.entries(report.profileKinds).map(([kind, spec]) => profileBlock(kind, spec, courseTotal, {
      initial: batch.profiles.filter((p) => p.kind === kind),
      where: batch.sessions > 1 ? '這個課程' : '這一場',
    }))
    : [];

  form = el('form', { class: 'card' }, [
    el('h3', { style: 'margin:0 0 12px;font-size:1.02rem',
      text: existing ? '編輯這一場' : '新增一場' }),
    formNotice,
    el('div', { class: 'grid-2' }, [
      field('日期', el('input', {
        type: 'date', name: 'date', value: value.date,
        // 舊資料只有月份沒有日期，補上日期才進得了社會局月報的活動明細
        placeholder: value.date ? '' : '舊資料沒有日期，補一個',
      }), value.date ? '' : '早期補登的只有月份，填上日期才會出現在社會局月報'),
      field('活動名稱', el('input', {
        type: 'text', name: 'title', value: value.title, required: true,
        placeholder: '例：烘焙課',
      })),
      field('服務類型', pick('serviceType', report.serviceTypes, value.serviceType, '（不分類）')),
      field('項目', el('input', {
        type: 'text', name: 'subCategory', value: value.subCategory, list: 'manual-sub-list',
      })),
      field('一般生 男', el('input', {
        type: 'number', name: 'generalMale', min: '0', step: '1', value: String(value.generalMale || 0),
      })),
      field('一般生 女', el('input', {
        type: 'number', name: 'generalFemale', min: '0', step: '1', value: String(value.generalFemale || 0),
      })),
      field('原住民 男', el('input', {
        type: 'number', name: 'nativeMale', min: '0', step: '1', value: String(value.nativeMale || 0),
      })),
      field('原住民 女', el('input', {
        type: 'number', name: 'nativeFemale', min: '0', step: '1', value: String(value.nativeFemale || 0),
      })),
      field('方案分類', pick('programCategory', report.programCategories, value.programCategory, '（不分類）')),
      el('datalist', { id: 'manual-sub-list' },
        report.subCategories.map((s) => el('option', { value: s }))),
      el('div', { class: 'span-2' }, field('備註', el('input', {
        type: 'text', name: 'note', value: value.note,
        placeholder: '例：合辦單位、人次怎麼算來的',
      }))),
    ]),
    profiles.length
      ? el('div', { style: 'margin-top:6px' }, [
        el('p', { class: 'help', style: 'margin:0 0 4px',
          text: batch.sessions > 1
            ? `居住地區與年齡是整個課程（${batch.sessions} 場）一起的一份，不是只有這一場。`
              + '改了這一場的人數，下面要跟著調整成整個課程的新總數。'
            : '這一場的居住地區與年齡。' }),
        el('div', { class: 'extras-card', style: 'padding:0 14px' }, profiles.map((p) => p.node)),
      ])
      : null,
    el('div', { class: 'row row-end', style: 'margin-top:12px' }, [
      el('button', {
        type: 'button', class: 'btn btn-ghost', text: '取消',
        onClick: closeManualForm,
      }),
      el('button', { type: 'submit', class: 'btn', text: existing ? '儲存' : '新增' }),
    ]),
  ]);

  // 改了這一場的人數，下面「還差幾個」要跟著重算
  form.addEventListener('input', (e) => {
    if (e.target.type === 'number' && !e.target.closest('.tally-grid')) {
      for (const p of profiles) p.refresh();
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideNotice(formNotice);
    const data = Object.fromEntries(new FormData(form).entries());
    // 分佈跟著一起送；填了就得對上整個課程的新總數（後端也會再擋一次）
    let profileBody;
    if (profiles.length) {
      profileBody = {};
      const want = courseTotal();
      for (const p of profiles) {
        const filled = p.read();
        const got = filled.reduce((n, r) => n + r.n, 0);
        if (filled.length && got !== want) {
          showNotice(formNotice, 'error', `${report.profileKinds[p.kind].title}：加起來是 ${got} 人次，`
            + `${batch.sessions > 1 ? '整個課程' : '這一場'}是 ${want} 人次，對不起來。`);
          return;
        }
        profileBody[p.kind] = filled;
      }
    }
    try {
      await api(existing ? `/api/admin/manual-counts/${existing.id}` : '/api/admin/manual-counts', {
        method: existing ? 'PATCH' : 'POST',
        body: {
          ...data,
          // 日期還沒補的舊資料，月份要沿用原本的
          month: data.date ? data.date.slice(0, 7) : value.month,
          generalMale: Number(data.generalMale) || 0,
          generalFemale: Number(data.generalFemale) || 0,
          nativeMale: Number(data.nativeMale) || 0,
          nativeFemale: Number(data.nativeFemale) || 0,
          // 四格加起來就是服務人次；四格都還沒分的舊資料沿用原本的數字，
          // 不然只是改個備註就會被當成「沒填人數」擋下來
          headcount: value.headcount || 0,
          people: value.people || 0,
          profiles: profileBody,
        },
      });
      closeManualForm();
      // 填在別的月份也看得到 —— 直接跳過去那個月
      const month = data.date ? data.date.slice(0, 7) : value.month;
      if (filter.month && !inPeriod(month, filter.month)) filter.month = month;
      await buildAll();
    } catch (err) {
      showNotice(formNotice, 'error', err.message);
    }
  });

  manualFormSlot.innerHTML = '';
  manualFormSlot.append(form);
  manualAddRow.hidden = true;
  form.scrollIntoView({ block: 'center', behavior: 'smooth' });
  form.querySelector('input[name="title"]').focus();
}

async function removeManual(m) {
  const ok = await confirmDelete({
    title: '刪除這筆手動人次',
    message: `「${m.title}」（${monthLabel(m.month)}，${m.headcount} 人次）刪掉後就不算進月報了。`,
    danger: '刪除',
  });
  if (!ok) return;
  try {
    await api(`/api/admin/manual-counts/${m.id}`, { method: 'DELETE' });
    await buildAll();
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
}

/** 篩選列。改任何一項就重新統計。 */
function buildToolbar(report) {
  const reload = () => load().catch((err) => showNotice(notice, 'error', err.message));

  const select = (key, placeholder, options, current, label) => {
    // 這幾個下拉沒有可見的標題，讀螢幕軟體要靠 aria-label 才知道是在選什麼
    const node = el('select', { style: 'min-width:160px', 'aria-label': label || placeholder });
    // 只有「全部月份」這種真的可以留白的欄位才需要空白選項。
    // 統計基準一定要選一個，多一個空白列只會讓人以為那是選項。
    if (placeholder) node.append(el('option', { value: '', text: placeholder }));
    for (const opt of options) {
      const o = el('option', { value: opt.value ?? opt, text: opt.label ?? opt, disabled: opt.disabled || null });
      if ((opt.value ?? opt) === current) o.selected = true;
      node.append(o);
    }
    node.addEventListener('change', () => {
      filter[key] = node.value;
      // 換統計基準時，可選的月份清單也會不一樣，整頁重建最單純
      if (key === 'basis') buildAll();
      else reload();
    });
    return node;
  };

  downloadLink = el('a', {
    class: 'btn', href: `/api/admin/reports/export.csv?${queryString()}`,
    download: `培力園_月報統計_${report.month || '全部'}.csv`,
    text: '⬇ 下載統計（CSV）',
  });

  /*
   * 社會局月報要選定月份才產得出來（下載到的是那一年 1 月到選的月份，一個月一張），
   * 所以沒選月份時按鈕是暗的，並且直接寫明原因。
   */
  // 跟 CSV 一樣是實心綠色 —— 這顆才是每個月真正要交出去的那份，不該看起來比較次要
  bureauLink = el('a', {
    class: 'btn', text: '📗 社會局月報（Excel）',
    title: '格式完全照園方的月報檔；從 1 月到選的月份，一個月一張工作表。系統有的資料會自動填好，其餘留白讓你填',
  });
  updateBureauLink(report.month);

  return el('div', { class: 'toolbar' }, [
    select('month', '全部期間', periodOptions(report.months), filter.month, '期間（月／季／全年度）'),
    select('basis', '', [
      { value: 'attendance', label: '依出席月份 - 實際簽到人次（政府月報用）' },
      { value: 'event', label: '依活動舉辦月份 - 實際報名人次' },
    ], filter.basis, '統計基準'),
    select('programCategory', '全部方案分類', report.programCategories, filter.programCategory),
    select('serviceType', '全部服務類型', report.serviceTypes, filter.serviceType),
    report.subCategories.length
      ? select('subCategory', '全部細分類', report.subCategories, filter.subCategory)
      : null,
    el('button', { class: 'btn btn-ghost', text: '列印', onClick: () => window.print() }),
    downloadLink,
    bureauLink,
  ].filter(Boolean));
}

let toolbarSlot;

async function buildAll() {
  try {
    const report = await load();
    toolbarSlot.innerHTML = '';
    toolbarSlot.append(buildToolbar(report));
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
}

(async () => {
  await requireLogin();
  const root = $('#root');
  root.innerHTML = '';
  toolbarSlot = el('div');

  // 從活動管理的「按月統計」點過來時，網址會指定要看哪一個月
  const wanted = new URLSearchParams(location.search).get('month') || '';
  if (/^\d{4}-\d{2}$/.test(wanted)) {
    filter.month = wanted;
  } else {
    /*
     * 預設看這個月（台灣時間）。
     * 原本預設上個月（想說月報是月初交前一個月的），但社工實際上是
     * 整個月邊做邊補登、邊核對，一打開就跳到上個月反而每次都要自己切回來。
     * 月初這個月還沒資料時，下面會自動退回最近有資料的那個月。
     */
    filter.month = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);
  }

  root.append(
    adminHeader('/admin/reports'),
    el('main', { class: 'wrap-wide' }, [
      el('div', { class: 'page-head' }, [
        el('h1', { text: '月報統計' }),
        el('p', { text: '給政府的月報數字。可以看一個月、一季或全年度，也可以只看某一類方案的數字。' }),
      ]),
      notice,
      toolbarSlot,
      body,
    ]),
  );

  await buildAll();
  // 預設的這個月如果還沒資料（月初常見），就退回最近有資料的月份。
  // 網址指定的月份就照著看，就算是空的也不要自作主張跳月
  const report = wanted ? null : await api(`/api/admin/reports?${queryString()}`).catch(() => null);
  if (report && report.totals.activities === 0 && report.months.length
      && !report.months.includes(filter.month)) {
    filter.month = report.months[0];
    await buildAll();
  }
})();

// ---------------------------------------------------------------- 月報其他欄位

/**
 * 月報上那幾塊只能手填的欄位：參訪單位、外部資源連結、會議與教育訓練、
 * FB／IG 數據。
 *
 * 每一塊就是一張可以直接打字的表，自動儲存、每次把整塊換掉 —— 這些是月底
 * 一次填完的東西，不是一筆一筆長出來的，整塊存最單純：刪掉一列之後
 * 就生效，不用再去點每一列的刪除。
 *
 * 欄位定義由後端給（src/report-extras.js），前後端共用同一份。
 */
function extraBlock(month, kind, spec, rows, suggested = [], { nested = false, onSummary = () => {} } = {}) {
  const blockNotice = el('div', { class: 'notice', hidden: true });
  // 存檔成功之後要重算收合列右邊那句話，函式在下面才定義得出來
  let onSaved = () => {};
  const tbody = el('tbody');
  const totalCells = spec.numbers.map(() => el('td', { class: 'num' }));
  // 諮詢服務那種固定項目的表，最右邊多一欄「人次」
  const grandCell = el('td', { class: 'num', style: 'font-weight:800' });
  const numberInput = (value) => el('input', {
    type: 'number', min: '0', step: '1', placeholder: '0',
    value: value ? String(value) : '',
    style: 'width:100%;min-width:52px;text-align:right',
  });

  function retotal() {
    if (spec.fixedRows) {
      // 分男女的列：四格加起來就是人次；不分的列：只有人次那一格
      const cols = spec.numbers.map(() => 0);
      let grand = 0;
      for (const tr of tbody.children) {
        const values = [...tr.querySelectorAll('input[type="number"]')].map((x) => Number(x.value) || 0);
        const rowSum = values.reduce((a, b) => a + b, 0);
        if (tr.dataset.split === '1') {
          values.forEach((v, j) => { cols[j] += v; });
          tr.querySelector('.row-sum').textContent = rowSum ? String(rowSum) : '';
        }
        grand += rowSum;
      }
      cols.forEach((v, j) => { totalCells[j].textContent = v ? String(v) : ''; });
      grandCell.textContent = grand ? String(grand) : '';
      return;
    }
    if (spec.totalLabel) {
      for (const tr of tbody.children) {
        const sum = [...tr.querySelectorAll('input[type="number"]')].reduce((a, x) => a + (Number(x.value) || 0), 0);
        tr.querySelector('.row-sum').textContent = sum ? String(sum) : '';
      }
    }
    spec.numbers.forEach((_, j) => {
      let sum = 0;
      for (const tr of tbody.children) {
        sum += Number(tr.querySelectorAll('input[type="number"]')[j].value) || 0;
      }
      totalCells[j].textContent = sum ? String(sum) : '';
    });
  }

  /** 固定項目的一列（諮詢服務）：項目名稱不能改、不能刪，不分男女的只填人次 */
  function addFixedRow(label, entry) {
    const split = spec.splitRows.includes(label);
    const numberCells = split
      ? spec.numbers.map((_, j) => el('td', { class: 'num-cell' }, numberInput(entry?.numbers[j])))
      : spec.numbers.map(() => el('td', { class: 'cell-blocked', title: '這一項不分男女' }));
    const tr = el('tr', { 'data-split': split ? '1' : '0' }, [
      el('td', { style: 'font-weight:700' }, [
        label,
        el('input', { type: 'hidden', class: 'row-label', value: label }),
      ]),
      ...numberCells,
      split
        ? el('td', { class: 'num row-sum', style: 'font-weight:700' })
        : el('td', { class: 'num-cell' }, numberInput(entry?.numbers[0])),
    ]);
    tr.addEventListener('input', retotal);
    tbody.append(tr);
  }

  function addRow(entry) {
    const cells = [];
    if (spec.hasDate) {
      cells.push(el('td', {}, el('input', {
        type: 'date', value: entry?.date || '',
        min: `${month}-01`, max: `${month}-${String(lastDayOf(month)).padStart(2, '0')}`,
        style: 'width:100%;min-width:140px',
      })));
    }
    if (spec.labelName) {
      // 有固定選項的（例如新北市 29 區）用下拉，自己打會打出對不起來的寫法
      if (spec.labelOptions) {
        const pick = el('select', { class: 'row-label', style: 'width:100%;min-width:140px' });
        pick.append(el('option', { value: '', text: `選${spec.labelName}…` }));
        for (const opt of spec.labelOptions) {
          const o = el('option', { value: opt, text: opt });
          if (entry?.label === opt) o.selected = true;
          pick.append(o);
        }
        cells.push(el('td', {}, pick));
      } else {
        cells.push(el('td', {}, el('input', {
          type: 'text', class: 'row-label', value: entry?.label || '',
          placeholder: spec.labelPlaceholder || '', style: 'width:100%;min-width:140px',
        })));
      }
    }
    for (const [j] of spec.numbers.entries()) {
      // num-cell 把數字欄釘成固定窄寬，剩下的寬度留給名稱那一欄 ——
      // 只有「地區＋人次」兩欄的表，不釘的話人次那格會被撐成半個螢幕
      cells.push(el('td', { class: 'num-cell' }, el('input', {
        type: 'number', min: '0', step: '1', placeholder: '0',
        value: entry && entry.numbers[j] ? String(entry.numbers[j]) : '',
        style: 'width:100%;min-width:52px;text-align:right',
      })));
    }
    const tr = el('tr', {}, [
      ...cells,
      spec.totalLabel ? el('td', { class: 'num row-sum', style: 'font-weight:800' }) : null,
      spec.single ? null : el('td', {}, el('button', {
        type: 'button', class: 'btn btn-ghost btn-sm', text: '✕', title: '刪掉這一列',
        onClick: () => { tr.remove(); if (!tbody.children.length) addRow(); retotal(); },
      })),
    ].filter(Boolean));
    const onEdit = () => {
      retotal();
      // 最後一列填了東西就自動再長一列（只有一筆的 FB／IG 不用）
      if (!spec.single && tr === tbody.lastElementChild) addRow();
    };
    tr.addEventListener('input', onEdit);
    // 下拉選單只發 change，不發 input
    tr.addEventListener('change', onEdit);
    tbody.append(tr);
    return tr;
  }

  /*
   * 這個月還沒填、但有現成名單（會議那塊的同工）：先一人一列帶進來，
   * 只要填次數。名單是後端給的 —— 沿用上一次填過的月份，沒有才用預設。
   * 還沒填任何次數之前都不算數，收合列照樣寫「尚未填寫」。
   */
  let unsaved = !rows.length && suggested.length > 0;
  if (spec.fixedRows) {
    for (const label of spec.fixedRows) addFixedRow(label, rows.find((r) => r.label === label));
  } else {
    for (const entry of rows) addRow(entry);
    if (unsaved) for (const label of suggested) addRow({ label, numbers: [] });
    if (spec.single) { if (!rows.length) addRow(); }
    else for (let i = 0; i < (rows.length || unsaved ? 1 : 3); i += 1) addRow();
  }
  retotal();

  const headCells = [
    spec.hasDate ? el('th', { text: '日期' }) : null,
    spec.labelName ? el('th', { text: spec.labelName }) : null,
    ...spec.numbers.map((n) => el('th', { class: 'num', text: n.replace('\n', ' ') })),
    spec.fixedRows ? el('th', { class: 'num', text: '人次' }) : null,
    spec.totalLabel ? el('th', { class: 'num', text: spec.totalLabel }) : null,
    spec.single || spec.fixedRows ? null : el('th', {}),
  ].filter(Boolean);

  /*
   * 自動儲存：打完字停一下（0.8 秒）、或游標離開這一塊就存，不用按按鈕。
   *
   * 只存「填完整」的列 —— 參訪要有日期＋單位、會議要有同工名字。
   * 填到一半的那一列先留在畫面上、標出還缺什麼，等填完再一起存；
   * 不然伺服器會整批退回，連前面填好的也存不進去。
   */
  const status = el('span', { class: 'autosave-status' });
  const setStatus = (text, kind = '') => {
    status.textContent = text;
    status.className = `autosave-status${kind ? ` is-${kind}` : ''}`;
  };
  const collect = () => {
    const rows = [];
    const missing = [];
    [...tbody.children].forEach((tr, i) => {
      const dateInput = spec.hasDate ? tr.querySelector('input[type="date"]') : null;
      const labelInput = spec.labelName ? tr.querySelector('.row-label') : null;
      const date = dateInput ? dateInput.value : '';
      const label = labelInput ? labelInput.value.trim() : '';
      const numbers = [...tr.querySelectorAll('input[type="number"]')].map((x) => Number(x.value) || 0);
      dateInput?.classList.remove('needs-fill');
      labelInput?.classList.remove('needs-fill');
      if (!label && !date && !numbers.some(Boolean)) return; // 空白列
      if (spec.fixedRows && !numbers.some(Boolean)) return;  // 固定項目：沒填數字就是沒有
      const lacks = [];
      if (dateInput && !date) { lacks.push('日期'); dateInput.classList.add('needs-fill'); }
      if (labelInput && !label) { lacks.push(spec.labelName); labelInput.classList.add('needs-fill'); }
      if (lacks.length) { missing.push(`第 ${i + 1} 列還沒填${lacks.join('、')}`); return; }
      rows.push({ date, label, numbers });
    });
    return { rows, missing };
  };

  let lastSaved = JSON.stringify(collect().rows);
  let timer = null;
  let saving = null;
  let again = false;
  const saveNow = async () => {
    clearTimeout(timer);
    if (saving) { again = true; return saving; }
    const { rows: payload, missing } = collect();
    const body = JSON.stringify(payload);
    if (body === lastSaved) {
      if (missing.length) setStatus(`${missing.join('；')}，填完會自動儲存`, 'warn');
      return undefined;
    }
    hideNotice(blockNotice);
    setStatus('儲存中…');
    saving = api('/api/admin/report-extras', { method: 'PUT', body: { month, kind, rows: payload } })
      .then(() => {
        lastSaved = body;
        const t = new Date();
        const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
        setStatus(missing.length ? `已自動儲存（${hm}）；${missing.join('；')}，填完會再存` : `✓ 已自動儲存（${hm}）`,
          missing.length ? 'warn' : 'ok');
        onSaved();
      })
      .catch((err) => setStatus(`沒存到：${err.message}（改一下會再試）`, 'error'))
      .finally(() => {
        saving = null;
        if (again) { again = false; saveNow(); }
      });
    return saving;
  };
  const scheduleSave = () => { clearTimeout(timer); timer = setTimeout(saveNow, 800); };
  tbody.addEventListener('input', scheduleSave);
  tbody.addEventListener('change', scheduleSave);
  // 刪掉一列（按 ✕）也算改動
  tbody.addEventListener('click', (e) => { if (e.target.closest('button')) scheduleSave(); });
  // 關掉分頁、切到別的程式之前，還沒存的先送出去（keepalive：頁面關了也會送完）
  const flush = () => {
    const { rows: payload } = collect();
    const body = JSON.stringify(payload);
    if (body === lastSaved || saving) return;
    clearTimeout(timer);
    fetch('/api/admin/report-extras', {
      method: 'PUT', keepalive: true, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ month, kind, rows: payload }),
    }).then((r) => { if (r.ok) lastSaved = body; }).catch(() => {});
  };
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  /*
   * 收合起來只佔一列，右邊直接寫出目前填了什麼（例如「2 筆　15 人次」）。
   * 五塊全部攤開的話這一區會佔掉整頁一半，月底真正要動的通常只有一兩塊。
   */
  const summary = el('span', { class: 'extra-sum' });
  const refreshSummary = () => {
    const filled = [...tbody.children].map((tr) => ({
      label: spec.labelName ? tr.querySelector('.row-label').value.trim() : '',
      date: spec.hasDate ? tr.querySelector('input[type="date"]').value : '',
      numbers: [...tr.querySelectorAll('input[type="number"]')].map((i) => Number(i.value) || 0),
    })).filter((r) => (spec.fixedRows ? r.numbers.some(Boolean) : (r.label || r.date || r.numbers.some(Boolean))));
    const untouched = unsaved && !filled.some((r) => r.numbers.some(Boolean));
    summary.textContent = untouched
      ? `尚未填寫（已帶入 ${suggested.length} 位${spec.labelName}）`
      : summaryText(kind, spec, filled);
    // 不能叫 empty：全站的 .empty 是「沒有資料」那種虛線方塊，會被套上去
    summary.classList.toggle('extra-sum-none', untouched || filled.length === 0);
    onSummary();
  };
  tbody.addEventListener('input', refreshSummary);
  tbody.addEventListener('change', refreshSummary);
  refreshSummary();
  onSaved = () => { unsaved = false; refreshSummary(); };

  const body = el('div', { class: 'extra-body' }, [
      el('p', { class: 'help', style: 'margin:0 0 8px', text: spec.help }),
      blockNotice,
      el('div', { class: 'table-scroll' }, [
        el('table', { class: 'batch-table' }, [
          el('thead', {}, el('tr', {}, headCells)),
          tbody,
          // 只有一筆的 FB／IG 不用小計
          spec.single ? null : el('tfoot', {}, el('tr', {}, [
            el('td', { text: spec.fixedRows ? '總計' : '合計', style: 'font-weight:800' }),
            spec.labelName && spec.hasDate ? el('td', {}) : null,
            ...totalCells,
            spec.fixedRows ? grandCell : el('td', {}),
          ].filter(Boolean))),
        ].filter(Boolean)),
      ]),
      el('div', { class: 'row row-end', style: 'margin-top:10px' }, [status]),
  ]);
  // 合併在同一列裡的（例如 FB 和 IG）：不再各自收合，排成小標題＋表
  const block = nested
    ? el('section', { class: 'extra-sub' }, [
      el('h4', { class: 'extra-sub-title' }, [el('span', { text: spec.title }), summary]),
      body,
    ])
    : el('details', { class: 'extra-row' }, [
      el('summary', {}, [el('span', { class: 'extra-name', text: spec.title }), summary]),
      body,
    ]);
  block.summaryNode = summary;
  // 游標離開這一塊（點到別的地方、換月份）就馬上存，不等那 0.8 秒
  block.addEventListener('focusout', (e) => { if (!block.contains(e.relatedTarget)) saveNow(); });
  return block;
}

/** 收合那一列右邊那句話：一眼看出這塊填了沒、填了多少。 */
function summaryText(kind, spec, rows) {
  if (!rows.length) return '尚未填寫';
  const sum = (j) => rows.reduce((n, r) => n + (r.numbers[j] || 0), 0);
  const n = (v) => v.toLocaleString('en-US');
  if (spec.totalLabel) {
    // 交誼區：報加起來的人次
    const total = spec.numbers.reduce((acc, _, j) => acc + sum(j), 0);
    return total ? `共 ${n(total)} ${spec.totalLabel}` : '尚未填寫';
  }
  if (spec.single) {
    // FB／IG 只有一列，直接報前兩個數字
    return spec.numbers.slice(0, 2)
      .map((label, j) => `${label.replace(/\(.*/, '')} ${n(sum(j))}`).join('　');
  }
  if (spec.fixedRows) {
    const total = rows.reduce((acc, r) => acc + r.numbers.reduce((a, b) => a + b, 0), 0);
    return `共 ${n(total)} 人次`;
  }
  if (kind === 'meeting') {
    const total = spec.numbers.reduce((acc, _, j) => acc + sum(j), 0);
    return `${rows.length} 位同工　共 ${n(total)} 次`;
  }
  return `${rows.length} 筆　${n(sum(0))} 人次`;
}

/** 整個「月報其他欄位」區塊。沒選月份就填不了（這些都是按月存的）。 */
async function extrasSection(month) {
  if (!month) {
    return el('p', { class: 'help', text: '上面選一個月份才能填這些欄位。' });
  }
  if (!isSingleMonth(month)) {
    return el('p', { class: 'help', text: '這些欄位是一個月一個月填的，看季／全年度時不顯示。要填請上面選單一月份。' });
  }
  const data = await api(`/api/admin/report-extras?month=${encodeURIComponent(month)}`);
  // 收在同一張卡裡，合併成兩列，各自可以展開 —— 一塊一列的話這一區太長
  const wrap = el('div', { class: 'card extras-card' });
  const grouped = new Set(EXTRA_GROUPS.flatMap((g) => g.kinds));
  // 沒分組的自己一列，排在最前面（諮詢服務：月報上的第一塊）
  for (const [kind, spec] of Object.entries(data.kinds)) {
    if (grouped.has(kind)) continue;
    wrap.append(extraBlock(month, kind, spec, data.entries[kind] || [], data.suggested?.[kind] || []));
  }
  for (const group of EXTRA_GROUPS) {
    const kinds = group.kinds.filter((k) => data.kinds[k]);
    if (!kinds.length) continue;
    const sum = el('span', { class: 'extra-sum' });
    const parts = [];
    // 收合那一列右邊：每一塊填了沒，例如「參訪 1 筆 3 人次｜社區工作 未填｜會議訓練 未填」
    const refresh = () => {
      if (parts.length < kinds.length) return;
      const texts = parts.map(({ k, block }) => {
        const none = block.summaryNode.classList.contains('extra-sum-none');
        return { none, text: `${group.short[k]} ${none ? '未填' : block.summaryNode.textContent}` };
      });
      sum.textContent = texts.map((t) => t.text).join('｜');
      sum.classList.toggle('extra-sum-none', texts.every((t) => t.none));
    };
    for (const k of kinds) {
      const block = extraBlock(month, k, data.kinds[k], data.entries[k] || [], data.suggested?.[k] || [], {
        nested: true, onSummary: refresh,
      });
      parts.push({ k, block });
    }
    refresh();
    wrap.append(el('details', { class: 'extra-row' }, [
      el('summary', {}, [el('span', { class: 'extra-name', text: group.title }), sum]),
      el('div', { class: 'extra-group' }, parts.map((p) => p.block)),
    ]));
  }
  return wrap;
}

/** 月報其他欄位合併成這兩列（short 是收合列右邊的簡稱）。 */
const EXTRA_GROUPS = [
  {
    title: '諮詢服務、1F交誼區',
    kinds: ['consult', 'lounge'],
    short: { consult: '諮詢', lounge: '交誼區' },
  },
  {
    title: '參訪、社區工作、會議訓練',
    kinds: ['visit', 'community', 'meeting'],
    short: { visit: '參訪', community: '社區工作', meeting: '會議訓練' },
  },
  {
    title: '少年培力園 FB／IG',
    kinds: ['fb', 'ig'],
    short: { fb: 'FB', ig: 'IG' },
  },
];
