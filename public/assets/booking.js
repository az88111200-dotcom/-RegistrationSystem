// 前台：場地借用。三個分頁 —— 借用表、我要預約、查詢/取消。
//
// 借用表在電腦上是月曆（點一天看當天詳情），手機上自動換成「未來兩週」
// 的清單，而且是「每天每個空間各一列」（沒人借的也列出來寫「尚無預約」）。
// 這是照園方原本那份表單的行為做的，社工跟少年都習慣那樣看。

import {
  api, $, el, formatDate, showNotice, hideNotice, apiHuman, honeypot,
} from './common.js';
import * as motion from './motion.js';

const MOBILE_WIDTH = 650;
const LIST_DAYS = 14;

let schema = null;
let calendar = null;
/** 'month'（月曆）或 'list'（兩週清單）。窄螢幕自動用清單。 */
let view = window.innerWidth <= MOBILE_WIDTH ? 'list' : 'month';
let monthCursor = '';
/** 兩週清單從哪一天開始（預設今天，可以往後翻、翻回來但不早於今天）。 */
let listStart = '';
let selectedDate = '';

const notice = $('#notice');
const calSlot = el('div');
const dayBox = el('div', { class: 'card', style: 'margin-top:16px' });

/*
 * 每個空間一個貼紙顏色（照借用表上的空間順序輪流），借用表、月曆、挑空間的按鈕都用同一個顏色，
 * 一眼對得起來。純裝飾，不代表任何狀態。
 */
const ROOM_COLORS = ['var(--orange)', 'var(--pink)', 'var(--sun)', 'var(--sky)', 'var(--lilac)', 'var(--leaf-300)'];
function roomColor(name) {
  const list = (calendar?.rooms || schema?.venues || []).map((r) => r.name);
  const i = list.indexOf(name);
  return i < 0 ? '#fff' : ROOM_COLORS[i % ROOM_COLORS.length];
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00`);
  d.setDate(d.getDate() + n);
  return ymd(d);
};
const monthOf = (date) => date.slice(0, 7);
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

// ---------------------------------------------------------------- 借用表

/** 這個月（或兩週）要跟後端要哪一段期間。 */
function range() {
  if (view === 'list') {
    const start = listStart || schema.today;
    return { from: start, to: addDays(start, LIST_DAYS - 1) };
  }
  const first = `${monthCursor}-01`;
  const last = new Date(Number(monthCursor.slice(0, 4)), Number(monthCursor.slice(5, 7)), 0);
  return { from: first, to: ymd(last) };
}

async function loadCalendar() {
  const { from, to } = range();
  calendar = await api(`/api/booking/calendar?from=${from}&to=${to}`);
  renderCalendar();
}

/** 週日、週一固定休館 —— 那幾天沒有任何資料，所以自己算。 */
function isClosedDay(date) {
  const day = new Date(`${date}T00:00:00`).getDay();
  return day === 0 || day === 1;
}

/** 某一天的資料（沒有就給一個空的）。 */
function dayData(date) {
  const found = (calendar.days || []).find((d) => d.date === date);
  return found || { date, closed: isClosedDay(date), items: [] };
}

/** 休館的寫法：全館就寫「全館休館」，其他空間寫「某某休館」；只休半天才加時間。 */
function closureLabel(item, { time = true } = {}) {
  const what = item.venueName === '全館' ? '全館休館' : `${item.shortName || item.venueName} 休館`;
  if (item.wholeDay || !time) return what;
  return `${item.startTime}-${item.endTime} ${what}`;
}

/** 一筆時段：時間 + 是誰（已經遮罩過）。 */
function slotLine(item) {
  return el('div', { class: 'bk-slot' }, [
    el('span', { class: 'bk-time', text: item.startTime ? `${item.startTime}-${item.endTime}` : '整天' }),
    el('span', { class: 'bk-who', text: item.who }),
  ]);
}

/**
 * 某一天的休館提醒＋各空間的預約。手機的「列表」和電腦月曆下面的「預約詳情」共用這一段，
 * 兩邊才不會一邊有寫、一邊沒寫（以前列表遇到全館休館就只寫休館，那天其他時段的預約全不見了）。
 *   showEmptyRooms：列表每個空間都列（沒有就寫「尚無預約」）；預約詳情只列有預約的空間。
 */
function dayContent(data, { showEmptyRooms }) {
  const nodes = [];
  const closures = data.items.filter((i) => i.kind === 'closure');
  const booked = data.items.filter((i) => i.kind !== 'closure');
  for (const c of closures) {
    nodes.push(el('div', { class: 'notice notice-error', style: 'margin:0 0 10px' }, [
      el('strong', { text: `🛑 ${closureLabel(c)}${c.wholeDay ? '（整天）' : ''}` }),
      el('div', { class: 'help', style: 'margin:4px 0 0',
        text: `原因：${c.reason || '中心休館'}`
          + (c.wholeDay ? '' : '　·　此時段以外的時間，中心仍正常開放借用！') }),
    ]));
  }
  if (!booked.length && !showEmptyRooms) {
    nodes.push(el('p', { style: 'margin:0;color:var(--ok);font-weight:700',
      text: '今日無預約，空間充裕歡迎借用！' }));
    return nodes;
  }
  for (const room of calendar.rooms) {
    // 整棟一起借（全館）的時段，每個空間都算被佔用。
    // 同一件事常常同時登記在「這個空間」和「全館」（活動勾了全部空間＋全館、或活動＋社工鎖全館），
    // 一樣的時間、一樣的名稱只列一次，不然每個空間都會出現兩行一模一樣的
    const seen = new Set();
    const items = booked.filter((i) => i.venueName === room.name || i.venueName === '全館')
      .filter((i) => {
        const key = `${i.startTime}|${i.endTime}|${i.who}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.startTime.localeCompare(b.startTime));
    if (!items.length && !showEmptyRooms) continue;
    nodes.push(el('div', { class: 'bk-room-row', style: `--f:${roomColor(room.name)}` }, [
      el('div', { class: 'bk-room-name', text: room.shortName || room.name }),
      el('div', { class: 'bk-room-slots' }, items.length
        ? items.map(slotLine)
        : [el('span', { class: 'help', style: 'margin:0', text: '尚無預約' })]),
    ]));
  }
  return nodes;
}

/** 手機版：一天一張卡，裡面每個空間一列。 */
function listDay(date) {
  const data = dayData(date);
  const head = el('div', { class: 'bk-day-head' }, [
    el('strong', { text: formatDate(date) }),
  ]);
  if (data.closed) {
    return el('div', { class: 'card bk-day' }, [
      head, el('p', { class: 'help', style: 'margin:6px 0 0', text: '週日、週一固定休館' }),
    ]);
  }
  return el('div', { class: 'card bk-day' }, [head, ...dayContent(data, { showEmptyRooms: true })]);
}

/** 電腦版：月曆格子裡寫「時段 + 空間」。 */
function monthGrid() {
  const first = new Date(`${monthCursor}-01T00:00:00`);
  const startPad = first.getDay();
  const days = new Date(Number(monthCursor.slice(0, 4)), Number(monthCursor.slice(5, 7)), 0).getDate();
  const cells = [];
  for (let i = 0; i < startPad; i += 1) cells.push(el('div', { class: 'bk-cell bk-cell-blank' }));
  for (let d = 1; d <= days; d += 1) {
    const date = `${monthCursor}-${pad(d)}`;
    const data = dayData(date);
    const classes = ['bk-cell'];
    if (data.closed) classes.push('bk-cell-off');
    if (date === selectedDate) classes.push('bk-cell-picked');
    if (date === schema.today) classes.push('bk-cell-today');
    const items = [...data.items].sort((a, b) => a.startTime.localeCompare(b.startTime));
    const cell = el('button', { class: classes.join(' '), type: 'button' }, [
      el('span', { class: 'bk-daynum', text: String(d) }),
      data.closed
        ? el('span', { class: 'help', style: 'margin:0', text: '休館' })
        // 時間一行、空間一行，每一格長得一樣，也不會把「3F文創空間」切成兩半
        : el('span', { class: 'bk-cell-items' }, items.slice(0, 4).map((i) => el('span', {
          class: `bk-cell-item${i.kind === 'closure' ? ' bk-cell-item-closed' : ''}`,
          style: i.kind === 'closure' ? null : `--f:${roomColor(i.venueName)}`,
        }, i.kind === 'closure'
          ? [
            i.wholeDay ? null : el('span', { class: 'bk-ci-time', text: `⛔ ${i.startTime}` }),
            el('span', { class: 'bk-ci-name', text: `${i.wholeDay ? '⛔ ' : ''}${closureLabel(i, { time: false })}` }),
          ]
          : [
            i.startTime ? el('span', { class: 'bk-ci-time', text: i.startTime }) : null,
            el('span', { class: 'bk-ci-name', text: i.shortName || i.venueName }),
          ]))),
      items.length > 4 ? el('span', { class: 'help', style: 'margin:0', text: `…還有 ${items.length - 4} 筆` }) : null,
    ]);
    cell.addEventListener('click', () => {
      selectedDate = date;
      renderCalendar();
      // 平滑捲到下面的「預約詳情」，內容一列一列浮出來
      motion.scrollToEl(dayBox, { offset: 20 });
      motion.rise(dayBox.children, .05);
    });
    cells.push(cell);
  }
  return el('div', { class: 'bk-grid' }, [
    ...WEEKDAYS.map((w) => el('div', { class: 'bk-grid-head', text: w })),
    ...cells,
  ]);
}

/** 電腦版下面那塊「某一天的預約詳情」。 */
function renderDayBox() {
  dayBox.innerHTML = '';
  if (view === 'list') { dayBox.hidden = true; return; }
  dayBox.hidden = false;
  if (!selectedDate) {
    dayBox.append(el('p', { class: 'help', style: 'margin:0', text: '點上面的日期看當天的預約詳情 👆' }));
    return;
  }
  const data = dayData(selectedDate);
  dayBox.append(el('h3', { style: 'margin:0 0 10px',
    text: `📅 ${formatDate(selectedDate)} 預約詳情` }));
  if (data.closed) {
    dayBox.append(el('p', { class: 'help', style: 'margin:0', text: '週日、週一固定休館。' }));
    return;
  }
  dayBox.append(...dayContent(data, { showEmptyRooms: false }));
}

function renderCalendar() {
  calSlot.innerHTML = '';
  const toggle = (value, label) => {
    const btn = el('button', {
      class: `btn btn-sm${view === value ? '' : ' btn-ghost'}`, type: 'button', text: label,
    });
    btn.addEventListener('click', async () => {
      view = value;
      if (view === 'month' && !monthCursor) monthCursor = monthOf(schema.today);
      await loadCalendar();
    });
    return btn;
  };

  const bar = el('div', { class: 'row', style: 'justify-content:space-between;margin-bottom:12px' }, [
    view === 'month'
      ? el('div', { class: 'row' }, [
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '←', onClick: () => shiftMonth(-1) }),
        el('strong', { text: `${monthCursor.slice(0, 4)} 年 ${Number(monthCursor.slice(5, 7))} 月` }),
        el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: '→', onClick: () => shiftMonth(1) }),
      ])
      : listNav(),
    el('div', { class: 'row' }, [toggle('month', '月曆'), toggle('list', '兩週清單')]),
  ]);

  calSlot.append(bar, el('p', { class: 'help', style: 'margin:-4px 0 12px' },
    '🌟 此表顯示的是已被預約的時段及場地；沒列出來的時間都還借得到。'));
  if (view === 'list') {
    const start = listStart || schema.today;
    const days = [];
    for (let i = 0; i < LIST_DAYS; i += 1) days.push(addDays(start, i));
    calSlot.append(el('div', {}, days.map(listDay)));
    // 手機上清單很長，滑到底直接翻下一頁，不用滑回最上面
    calSlot.append(el('div', { class: 'row', style: 'justify-content:center;margin-top:12px' }, [
      start > schema.today
        ? el('button', { class: 'btn btn-ghost', type: 'button', text: '← 前兩週', onClick: () => shiftList(-1) })
        : null,
      el('button', { class: 'btn', type: 'button', text: '看下兩週 →', onClick: () => shiftList(1) }),
    ]));
  } else {
    calSlot.append(monthGrid());
  }
  renderDayBox();
}

/** 兩週清單上面的「← 9/29–10/12 →」。 */
function listNav() {
  const start = listStart || schema.today;
  const end = addDays(start, LIST_DAYS - 1);
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  return el('div', { class: 'row' }, [
    el('button', {
      class: 'btn btn-ghost btn-sm', type: 'button', text: '←', 'aria-label': '前兩週',
      disabled: start <= schema.today, onClick: () => shiftList(-1),
    }),
    el('strong', { text: `${md(start)}–${md(end)}` }),
    el('button', {
      class: 'btn btn-ghost btn-sm', type: 'button', text: '→', 'aria-label': '下兩週',
      onClick: () => shiftList(1),
    }),
  ]);
}

async function shiftList(delta) {
  const start = addDays(listStart || schema.today, delta * LIST_DAYS);
  listStart = start < schema.today ? schema.today : start;
  await loadCalendar();
  motion.scrollToEl(calSlot, { offset: 20 });
}

function shiftMonth(delta) {
  const d = new Date(`${monthCursor}-01T00:00:00`);
  d.setMonth(d.getMonth() + delta);
  monthCursor = ymd(d).slice(0, 7);
  selectedDate = '';
  loadCalendar();
}

// ---------------------------------------------------------------- 我要預約

/** 這個空間可以借的設備（沒有就不顯示那一區）。 */
function equipmentBox(venueName) {
  const list = schema.equipment[venueName] || [];
  const box = el('div', { class: 'eq-grid' });
  if (!list.length) { box.hidden = true; return box; }
  box.append(el('div', { class: 'eq-title', text: `🔌 ${venueName}可借用的設備（括號是現有數量）` }));
  for (const [name, max] of list) {
    const input = el('input', { type: 'number', min: '0', max: String(max), value: '0' });
    input.dataset.name = name;
    box.append(el('label', { class: 'eq-item' }, [
      el('span', { text: `${name}(${max})` }), input,
    ]));
  }
  return box;
}

/**
 * 場地的借用提醒（後台「場地」那邊寫的，例如「貓窩搬到三樓了，請不要走錯」）。
 * 選場地時、預約成功時、查詢預約時、頁面最上面都會顯示，用醒目的橘框。
 */
const venueNoticeOf = (idOrName) => schema.venues
  .find((v) => v.id === idOrName || v.name === idOrName)?.publicNotice || '';

function venueNoticeBox(venueName, text) {
  return el('div', { class: 'venue-notice', role: 'alert' }, [
    el('strong', { text: `📢 ${venueName}：` }),
    el('span', { text }),
  ]);
}

function bookingForm() {
  const form = el('form', { novalidate: true });
  form.append(honeypot()); // 人機驗證的陷阱欄位（人看不到）
  const venueSelect = el('select', { name: 'venueId', required: true });
  venueSelect.append(el('option', { value: '', text: '請選擇…' }));
  for (const v of schema.venues) venueSelect.append(el('option', { value: v.id, text: v.name }));

  const typeSelect = el('select', { name: 'activityType', required: true });
  typeSelect.append(el('option', { value: '', text: '請選擇…' }));
  for (const t of schema.activityTypes) typeSelect.append(el('option', { value: t, text: t }));

  // 開放日前只能選開放日以後；最遠只能借到 45 天內（伺服器也會擋）
  const firstDate = schema.window.firstDate || schema.today;
  const lastDate = schema.window.lastDate || null;
  const maxDays = schema.window.maxDaysAhead || 45;
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
  const dateInput = el('input', { type: 'date', name: 'date', required: true, min: firstDate, max: lastDate });
  const startInput = el('input', { type: 'time', name: 'startTime', required: true, step: '300' });
  const endInput = el('input', { type: 'time', name: 'endTime', required: true, step: '300' });
  const dayHint = el('p', { class: 'help day-hint', style: 'margin:-10px 0 16px' });

  let eqBox = equipmentBox('');
  const eqSlot = el('div');
  eqSlot.append(eqBox);
  // 選到有提醒的場地（例如搬家了）就在下面跳出來
  const venueTip = el('div');
  venueSelect.addEventListener('change', () => {
    const name = venueSelect.options[venueSelect.selectedIndex].textContent;
    const fresh = equipmentBox(name);
    eqBox.replaceWith(fresh);
    eqBox = fresh;
    const tip = venueNoticeOf(venueSelect.value);
    venueTip.replaceChildren(...(tip ? [venueNoticeBox(name, tip)] : []));
  });

  /*
   * 選了日期就把時間欄位的範圍框好：那天開不開館、最早最晚幾點、
   * 單次上限 3 小時。伺服器還是會再擋一次，但先框起來比較好填。
   */
  const toMin = (t) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(t || '');
    return m ? Number(m[1]) * 60 + Number(m[2]) : -1;
  };
  const toTime = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;

  const applyDayLimits = () => {
    const date = dateInput.value;
    if (!date) {
      dayHint.style.color = '';
      dayHint.textContent = lastDate ? `最遠可以預約到 ${md(lastDate)}（今天起 ${maxDays} 天內）。` : '';
      return;
    }
    if (lastDate && date > lastDate) {
      dayHint.textContent = `⚠️ 場地最遠只能預約 ${maxDays} 天內（到 ${md(lastDate)}），`
        + `${md(lastDate)} 以後的場地請過幾天再來預約。`;
      dayHint.style.color = 'var(--danger)';
      return;
    }
    if (date < firstDate) {
      dayHint.textContent = `⚠️ 這邊可以預約 ${Number(firstDate.slice(5, 7))}/${Number(firstDate.slice(8))} 起的場地；`
        + '在那之前的場地，請維持在原網站借用。';
      dayHint.style.color = 'var(--danger)';
      return;
    }
    const day = new Date(`${date}T00:00:00`).getDay();
    if (day === 0 || day === 1) {
      dayHint.textContent = '⚠️ 週日、週一固定休館，請換一天。';
      dayHint.style.color = 'var(--danger)';
      startInput.value = '';
      endInput.value = '';
      return;
    }
    dayHint.style.color = '';
    const latest = day === 6 ? '18:00' : '20:00';
    const close = day === 6 ? '18:30' : '20:30';
    dayHint.textContent = `這一天 10:30 開始借用，最晚借到 ${latest}`
      + `（閉館 ${close}，要留 30 分鐘做閉館作業）。單次上限 3 小時。`;
    startInput.min = '10:30';
    startInput.max = latest;
    if (startInput.value) {
      if (toMin(startInput.value) < toMin('10:30')) startInput.value = '10:30';
      if (toMin(startInput.value) > toMin(latest)) startInput.value = latest;
      const maxEnd = Math.min(toMin(startInput.value) + 180, toMin(latest) + 30);
      endInput.min = toTime(toMin(startInput.value) + 30);
      endInput.max = toTime(maxEnd);
      if (!endInput.value) endInput.value = toTime(Math.min(toMin(startInput.value) + 60, maxEnd));
      else if (toMin(endInput.value) > maxEnd) endInput.value = toTime(maxEnd);
      else if (toMin(endInput.value) <= toMin(startInput.value)) endInput.value = endInput.min;
    }
  };
  dateInput.addEventListener('change', applyDayLimits);
  startInput.addEventListener('change', applyDayLimits);
  applyDayLimits();   // 還沒選日期時，先告訴他最遠能借到哪一天

  const field = (label, input, help) => el('div', { class: 'field' }, [
    el('label', {}, [el('span', { text: label }), help ? el('span', { class: 'help', text: help }) : null]),
    input,
  ]);

  /*
   * 挑空間：一個空間一顆大按鈕（手機好點），顏色跟借用表上一樣。
   * 原本的下拉選單還在，只是藏起來；按鈕改它的值，送出、檢查、設備清單都照舊。
   */
  const picker = el('div', { class: 'room-picker', role: 'group', 'aria-label': '借用空間' });
  const syncPicker = () => picker.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.id === venueSelect.value)));
  for (const v of schema.venues) {
    picker.append(el('button', {
      type: 'button', class: 'room-pick', 'data-id': v.id, 'aria-pressed': 'false', style: `--f:${roomColor(v.name)}`, text: v.name,
      onClick: () => {
        venueSelect.value = v.id;
        venueSelect.dispatchEvent(new Event('change', { bubbles: true }));
      },
    }));
  }
  venueSelect.hidden = true;
  venueSelect.addEventListener('change', syncPicker);

  form.append(
    field('🏠 借用空間', el('div', {}, [picker, venueSelect])),
    venueTip,
    eqSlot,
    el('div', { class: 'grid-2' }, [
      field('🎯 活動類型', typeSelect),
    ]),
    // 日期、開始、結束排成同一列（手機上日期一列、兩個時間並排）
    el('div', { class: 'grid-when' }, [
      field('📅 借用日期', dateInput),
      field('⏰ 開始時間', startInput),
      field('⏳ 結束時間', endInput, '單次上限 3 小時'),
    ]),
    dayHint,
    el('div', { class: 'grid-2', style: 'margin-top:16px' }, [
      field('🙋 單位／社團名稱', el('input', { type: 'text', name: 'org', placeholder: '沒有就填「無」' })),
      field('👤 借用人姓名', el('input', { type: 'text', name: 'borrower', required: true })),
      field('📱 聯絡電話', el('input', {
        type: 'tel', name: 'phone', required: true, maxlength: '10',
        placeholder: '09xxxxxxxx', pattern: '09\\d{8}',
      }), '之後用這支電話查詢或取消'),
      field('👥 總借用人數', el('input', { type: 'number', name: 'headcount', min: '1', required: true }),
        '一樓練團室最少 3 人'),
    ]),
    field('📝 備註（選填）', el('input', { type: 'text', name: 'note', placeholder: '例：需要提早 10 分鐘進場佈置' })),
  );

  const button = el('button', { class: 'btn btn-sun btn-block', type: 'submit', text: '送出預約 ✨' });
  form.append(el('div', { style: 'margin-top:20px' }, button));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    hideNotice(notice);
    const data = Object.fromEntries(new FormData(form));
    const equipment = [...eqSlot.querySelectorAll('input[type="number"]')]
      .filter((i) => Number(i.value) > 0)
      .map((i) => `${i.dataset.name}×${i.value}`)
      .join('、');
    // 同一次打開頁面同意過就不再跳（送出失敗改完再送，不用每次重勾）
    if (!rulesAgreed && !(await askRulesAgreement())) return;
    button.disabled = true;
    try {
      const result = await apiHuman('/api/booking', {
        body: { ...data, equipment, purpose: data.activityType, agreeRules: true }, form,
      });
      form.reset();
      venueTip.replaceChildren();
      const b = result.booking;
      const tip = venueNoticeOf(b.venueName);
      showNotice(notice, 'ok',
        `✅ 預約成功！${b.venueName} ${formatDate(b.date)} ${b.startTime}-${b.endTime}。`
        + '請務必回到「場地借用表」確認是否已預約成功；要改或取消就到「查詢／取消」。');
      if (tip) notice.append(venueNoticeBox(b.venueName, tip));
      await loadCalendar();
    } catch (err) {
      showNotice(notice, 'error', err.message);
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

// ---------------------------------------------------------------- 查詢／取消

function lookupPanel() {
  const input = el('input', {
    type: 'tel', maxlength: '10', placeholder: '請輸入預約時填的電話', style: 'max-width:280px',
  });
  const results = el('div', { style: 'margin-top:16px' });

  const search = async () => {
    results.innerHTML = '';
    hideNotice(notice);
    try {
      const { bookings } = await apiHuman('/api/booking/mine', { body: { phone: input.value } });
      if (!bookings.length) {
        results.append(el('div', { class: 'empty' }, [
          el('strong', { text: '查不到未來的預約' }), '只會列出今天以後、還有效的預約。',
        ]));
        return;
      }
      for (const b of bookings) {
        const cancel = el('button', { class: 'btn btn-danger btn-sm', text: '取消預約' });
        cancel.addEventListener('click', async () => {
          if (!window.confirm(`確定要取消 ${formatDate(b.date)} ${b.startTime}-${b.endTime} 的 ${b.venueName} 嗎？`)) return;
          cancel.disabled = true;
          try {
            await apiHuman(`/api/booking/${b.id}/cancel`, { body: { phone: input.value } });
            showNotice(notice, 'ok', '✅ 預約已取消，那個時段釋出給其他人了。');
            await search();
            await loadCalendar();
          } catch (err) {
            showNotice(notice, 'error', err.message);
            cancel.disabled = false;
          }
        });
        results.append(el('div', { class: 'card', style: 'margin-bottom:10px' }, [
          el('div', { class: 'row', style: 'justify-content:space-between' }, [
            el('div', {}, [
              el('strong', { text: b.venueName }),
              el('div', { class: 'help', style: 'margin:4px 0 0',
                text: `${formatDate(b.date)} ${b.startTime}-${b.endTime}　·　${b.headcount} 人` }),
              b.equipment ? el('div', { class: 'help', style: 'margin:2px 0 0', text: `設備：${b.equipment}` }) : null,
              venueNoticeOf(b.venueName)
                ? el('div', { class: 'venue-notice venue-notice-sm', text: `📢 ${venueNoticeOf(b.venueName)}` })
                : null,
            ]),
            cancel,
          ]),
        ]));
      }
    } catch (err) {
      showNotice(notice, 'error', err.message);
    }
  };

  const button = el('button', { class: 'btn', text: '查詢' });
  button.addEventListener('click', search);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });

  return el('div', {}, [
    el('p', { class: 'help', style: 'margin:0 0 10px', text: '用預約時填的電話查詢，可以在這裡取消。' }),
    el('div', { class: 'row' }, [input, button]),
    results,
  ]);
}

// ---------------------------------------------------------------- 借用規範

/**
 * 規範內容：申請辦法＋使用規範。標了 important 的那條放大、紅字粗體。
 * useFirst：送出前的視窗把使用規範排前面，手機一打開就先看到紅字那條。
 */
function rulesContent({ useFirst = false } = {}) {
  const section = (title, items) => el('div', {}, [
    el('h3', { style: 'margin:18px 0 8px', text: title }),
    el('ul', { class: 'guide-list' }, items.map(([name, text, flag]) => el('li', {
      class: flag === 'important' ? 'rule-important' : '',
    }, [
      el('strong', { text: `${name}：` }), el('span', { text }),
    ]))),
  ]);
  const apply = section('📌 申請辦法與須知', schema.rules.apply);
  const use = section('⚠️ 空間使用規範', schema.rules.use);
  return useFirst ? [use, apply] : [apply, use];
}

function rulesPanel() {
  const box = el('details', { class: 'editor', id: 'rules' });
  box.append(
    el('summary', { text: '📖 場地借用規範與申請辦法' }),
    el('div', { class: 'editor-body' }, rulesContent()),
  );
  return box;
}

/**
 * 送出前跳出規範，勾「我同意」才送得出去。
 * 回傳 true＝同意了、繼續送出；false＝取消，表單留著不動。
 */
let rulesAgreed = false;
function askRulesAgreement({ okText = '同意並送出預約' } = {}) {
  return new Promise((resolve) => {
    const check = el('input', { type: 'checkbox' });
    const ok = el('button', { class: 'btn btn-sun', type: 'button', text: okText, disabled: true });
    const cancel = el('button', { class: 'btn btn-ghost', type: 'button', text: '先不要' });
    check.addEventListener('change', () => { ok.disabled = !check.checked; });

    const dialog = el('dialog', { class: 'rules-dialog', 'aria-labelledby': 'rules-dialog-title' }, [
      el('div', { class: 'dlg-head', id: 'rules-dialog-title', text: '📖 預約前，請先看完場地借用規範' }),
      el('div', { class: 'dlg-body' }, rulesContent({ useFirst: true })),
      el('label', { class: 'rules-agree' }, [check, el('span', { text: schema.rulesAgreement })]),
      el('div', { class: 'dlg-foot' }, [cancel, ok]),
    ]);
    let agreed = false;
    ok.addEventListener('click', () => { agreed = true; dialog.close(); });
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (agreed) rulesAgreed = true;
      resolve(agreed);
    });
    document.body.append(dialog);
    dialog.showModal();
    dialog.querySelector('.dlg-body').scrollTop = 0;
  });
}

// ---------------------------------------------------------------- 組起來

function tabs() {
  const panels = {
    calendar: el('div', {}, [calSlot, dayBox]),
    book: el('div', {}, [rulesPanel(), el('div', { class: 'card', style: 'margin-top:16px' }, bookingForm())]),
    mine: el('div', { class: 'card' }, lookupPanel()),
  };
  const bar = el('div', { class: 'tabs' });
  const show = (key) => {
    for (const [name, panel] of Object.entries(panels)) panel.hidden = name !== key;
    for (const btn of bar.children) {
      btn.setAttribute('aria-selected', btn.dataset.key === key ? 'true' : 'false');
    }
  };
  for (const [key, label] of [
    ['calendar', '📅 場地借用表'], ['book', '✍️ 我要預約'], ['mine', '🔍 查詢／取消'],
  ]) {
    const btn = el('button', { class: 'tab', type: 'button', text: label });
    btn.dataset.key = key;
    btn.addEventListener('click', async () => {
      // 一點「我要預約」就先跳規範，按了同意才看得到表單；不同意就留在原本的分頁
      if (key === 'book' && !rulesAgreed) {
        if (!(await askRulesAgreement({ okText: '我同意，開始預約' }))) return;
      }
      show(key);
    });
    bar.append(btn);
  }
  const wrap = el('div', {}, [bar, ...Object.values(panels)]);
  show('calendar');
  return wrap;
}

(async () => {
  const root = $('#root');
  try {
    schema = await api('/api/booking/schema');
  } catch (err) {
    root.innerHTML = '';
    showNotice(notice, 'error', err.message);
    return;
  }
  // 開放前，月曆直接從開放的那個月開始看（要預約的就是那幾天）
  monthCursor = monthOf(schema.window.firstDate || schema.today);
  $('#opening').textContent = `培力園的空間開放借用，線上就可以查時段、登記、取消。　${schema.opening}`;

  root.innerHTML = '';
  // 開放日前（只收開放日以後的時段）或暫停線上借用時，進來第一眼就要看到
  if (schema.notice) {
    root.append(el('div', { class: 'wip' }, [
      el('strong', { text: schema.notice.title }),
      el('span', { text: schema.notice.body }),
    ]));
  }
  // 社工在後台寫的公告（年節休館、冷氣維修之類），放最上面
  if (schema.announcement) {
    root.append(el('div', { class: 'notice notice-heads-up bk-announcement', role: 'note' }, [
      el('div', { class: 'alert-main', text: '📢 公告' }),
      el('div', { class: 'alert-sub', style: 'white-space:pre-wrap', text: schema.announcement.text }),
    ]));
  }
  // 場地有異動（例如搬家）：一進來就看得到，不用等到選場地
  const tips = schema.venues.filter((v) => v.publicNotice);
  if (tips.length) {
    root.append(el('div', { class: 'venue-notices' }, tips.map((v) => venueNoticeBox(v.name, v.publicNotice))));
  }
  root.append(tabs());
  await loadCalendar();

  // 轉螢幕方向／改視窗寬度時，在月曆與清單之間自動切換
  let wasMobile = window.innerWidth <= MOBILE_WIDTH;
  window.addEventListener('resize', () => {
    const isMobile = window.innerWidth <= MOBILE_WIDTH;
    if (isMobile === wasMobile) return;
    wasMobile = isMobile;
    view = isMobile ? 'list' : 'month';
    loadCalendar();
  });
})();
