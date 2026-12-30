// 後台：單一活動的報名名單。可搜尋、刪除某人的報名、下載 CSV。

import { api, $, el, formatDate, toRoc, showNotice, hideNotice, displayValue } from './common.js';
import { requireLogin, adminHeader, confirmDelete } from './admin-common.js';
import { renderSurvey } from './admin-survey.js';

const activityId = decodeURIComponent(
  location.pathname.replace(/^\/admin\/activity\//, '').replace(/\/$/, ''),
);
/** roster（報名名單，預設）／attendance（簽到與出席）／survey（前後測） */
const VIEWS = { roster: '報名名單', attendance: '簽到與出席', survey: '前後測' };
const requestedView = new URLSearchParams(location.search).get('view') || '';
const view = VIEWS[requestedView] ? requestedView : 'roster';

let activity = null;
let roster = [];
let query = '';

const notice = el('div', { class: 'notice', hidden: true });
const tableSlot = el('div');
const headSlot = el('div');

/** 名單表格要顯示哪些欄位（完整資料在展開的詳細資料裡）。 */
const COLUMNS = [
  { key: 'seq', label: '#', cls: 'num' },
  { key: 'name', label: '姓名' },
  { key: 'gender', label: '性別' },
  { key: 'ageAtEvent', label: '年齡' },
  { key: 'idNumber', label: '身分證字號' },
  { key: 'school', label: '就讀學校' },
  { key: 'grade', label: '年級' },
  { key: 'district', label: '居住區域' },
  { key: 'mobile', label: '少年手機' },
  // 錄取通知走 LINE，所以聯絡方式旁邊就要看得到（跟學生資料總集同一個位置）
  { key: 'lineId', label: 'LINE ID' },
  { key: 'guardianName', label: '監護人' },
  { key: 'guardianPhone', label: '監護人電話' },
  { key: 'identityType', label: '身分別' },
  { key: 'familyStatus', label: '特殊家庭狀況' },
  { key: 'registeredAt', label: '報名時間' },
];

/** 「09/12 週六上午班（10:00-15:00）」這樣一行一個，給標記與詳細資料用。 */
function clashSummary(row) {
  const list = row.scheduleClashes || [];
  if (!list.length) return '';
  return list.map((c) => `${formatDate(c.date).slice(5)} ${c.title}`
    + (c.sameTime ? `（${c.startTime}-${c.endTime}）` : '（同一天）')
    + (c.status === 'waitlist' ? '［候補］' : '')).join('\n');
}

function matches(row) {
  if (!query) return true;
  const q = query.toLowerCase();
  return [
    row.name, row.idNumber, row.school, row.district, row.mobile, row.homePhone,
    row.guardianName, row.guardianPhone, row.lineId, row.email, row.grade,
    displayValue(row.familyStatus), row.source, row.diet, displayValue(row.reasons),
  ].join(' ').toLowerCase().includes(q);
}

/** 點姓名展開這個人這次報名填的完整內容。 */
function openDetail(row) {
  const dialog = el('dialog');
  const rows = [
    ['報名時間', row.registeredAt],
    ['少年姓名', row.name],
    ['生理性別', row.gender],
    ['活動當天年齡', row.ageAtEvent],
    ['身分證字號', row.idNumber],
    ['身分別', row.identityType],
    ['特殊家庭狀況', displayValue(row.familyStatus)],
    ['出生年月日', `${row.birthDate}（民國 ${toRoc(row.birthDate)}）`],
    ['就讀學校 / 年級', `${row.school}　${row.grade}`],
    ['學籍/居住區域', row.district],
    ['居住地址', row.address],
    ['住家電話', row.homePhone],
    ['少年手機', row.mobile],
    ['LINE ID', row.lineId],
    ['Email', row.email],
    ['監護人姓名', row.guardianName],
    ['監護人身分證號', row.guardianIdNumber],
    ['監護人出生年月日', row.guardianBirthDate ? `${row.guardianBirthDate}（民國 ${toRoc(row.guardianBirthDate)}）` : ''],
    ['監護人國籍', row.guardianNationality],
    ['與學生關係', row.guardianRelation],
    ['監護人電話', row.guardianPhone],
    ['從哪裡得知此活動', row.source],
    ['飲食習慣', row.diet],
    ['同一天的其他活動', clashSummary(row)],
    ['報名原因', displayValue(row.reasons)],
    ['全程參與承諾', displayValue(row.commitment)],
  ];

  const noteInput = el('textarea', { style: 'min-height:70px', placeholder: '工作人員備註（例：素食、需要接送）' });
  noteInput.value = row.note || '';

  const save = el('button', { class: 'btn', text: '儲存備註' });
  const close = () => { dialog.close(); dialog.remove(); };

  save.addEventListener('click', async () => {
    save.disabled = true;
    try {
      await api(`/api/admin/registrations/${row.registrationId}`, {
        method: 'PATCH', body: { note: noteInput.value },
      });
      close();
      await load();
    } catch (err) {
      alert(err.message);
      save.disabled = false;
    }
  });

  dialog.append(
    el('div', { class: 'dlg-head', text: `${row.name} 的報名資料` }),
    el('div', { class: 'dlg-body' }, [
      el('dl', { class: 'kv' }, rows.flatMap(([k, v]) => [
        el('dt', { text: k }), el('dd', { text: v || '—' }),
      ])),
      el('div', { class: 'field', style: 'margin-top:16px' }, [
        el('label', { text: '備註' }), noteInput,
      ]),
    ]),
    el('div', { class: 'dlg-foot' }, [
      el('button', { class: 'btn btn-ghost', text: '關閉', onClick: close }),
      save,
    ]),
  );
  dialog.addEventListener('cancel', close);
  document.body.append(dialog);
  dialog.showModal();
}

/** 某一堂的簽到表網址（一天一張） */
const signinUrl = (sessionId) => `/api/admin/activities/${encodeURIComponent(activityId)}/signin.docx`
  + (sessionId ? `?session=${encodeURIComponent(sessionId)}` : '');

/** 下載簽到表：只有一堂就直接下載；好幾堂的話列出每一天，各自下載 */
async function openSignin() {
  hideNotice(notice);
  let sessions;
  try {
    ({ sessions } = await api(`/api/admin/activities/${encodeURIComponent(activityId)}/sessions`));
  } catch (err) {
    showNotice(notice, 'error', err.message);
    return;
  }
  if (sessions.length <= 1) {
    location.href = signinUrl(sessions[0]?.id || '');
    return;
  }
  const dialog = el('dialog');
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.append(
    el('div', { class: 'dlg-head', text: '下載簽到表' }),
    el('div', { class: 'dlg-body' }, [
      el('p', { class: 'help', style: 'margin:0 0 12px', text: '一天一張，每張只印那一堂正取的人。要哪一天就按哪一天。' }),
      el('div', { class: 'signin-days' }, sessions.map((s) => el('a', {
        class: 'btn btn-ghost', href: signinUrl(s.id), download: '',
        text: `⬇ ${formatDate(s.date)}${s.startTime ? `　${s.startTime}${s.endTime ? `-${s.endTime}` : ''}` : ''}${s.title ? `　${s.title}` : ''}`,
      }))),
    ]),
    el('div', { class: 'dlg-foot' }, [el('button', { class: 'btn btn-ghost', type: 'button', text: '關閉', onClick: close })]),
  );
  dialog.addEventListener('cancel', close);
  document.body.append(dialog);
  dialog.showModal();
}

async function removeRegistration(row) {
  hideNotice(notice);
  const ok = await confirmDelete({
    title: '刪除報名',
    message: `確定要把「${row.name}」從「${activity.title}」的名單中刪除嗎？\n這位少年在學生資料總集裡的基本資料會保留。`,
    confirmWord: row.name,
    danger: '刪除這筆報名',
  });
  if (!ok) return;
  try {
    const result = await api(`/api/admin/registrations/${row.registrationId}`, { method: 'DELETE' });
    showNotice(notice, 'ok', result.promoted
      ? `已刪除 ${row.name} 的報名，候補第一位「${result.promoted}」已自動遞補為正取，記得通知他。`
      : `已刪除 ${row.name} 的報名。`);
    await load();
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
}

/**
 * 勾／取消「不錄取」。
 *
 * 報名的人常常比名額多，工作人員要做的是把不錄取的挑掉，
 * 所以這裡是勾一下就存，不用再按儲存。被挑掉的人不佔名額也不能簽到，
 * 報名紀錄留著。
 */
async function setRejected(row, rejected, box) {
  hideNotice(notice);
  box.disabled = true;
  try {
    const result = await api(`/api/admin/registrations/${row.registrationId}`, {
      method: 'PATCH', body: { rejected },
    });
    if (rejected) {
      showNotice(notice, 'ok', `已把「${row.name}」標為不錄取，他不會佔名額，也不能簽到。`
        + (result.promoted ? `候補第一位「${result.promoted}」已自動遞補為正取，記得通知他。` : ''));
    } else {
      showNotice(notice, 'ok', result.status === 'waitlist'
        ? `已取消「${row.name}」的不錄取，但名額已經滿了，他排在候補。`
        : `已取消「${row.name}」的不錄取，他回到正取名單。`);
    }
    await load();
  } catch (err) {
    box.checked = !rejected;
    box.disabled = false;
    showNotice(notice, 'error', err.message);
  }
}

/**
 * 選天數報名：點名單上某一天的小標籤，那一天勾／取消不錄取。
 * 不錄取的那天不佔名額、不能簽到；他原本是那天正取的話，那天候補第一位自動遞補。
 */
async function toggleDay(row, day) {
  const rejecting = day.status !== 'rejected';
  const ok = window.confirm(rejecting
    ? `把「${row.name}」的 ${day.label} 設為不錄取？\n\n那一天他不佔名額、也不能簽到，其他天不受影響。`
    : `取消「${row.name}」${day.label} 的不錄取？\n\n那天還有位子就回到正取，滿了就排候補。`);
  if (!ok) return;
  hideNotice(notice);
  try {
    const result = await api(`/api/admin/registrations/${row.registrationId}/days/${day.sessionId}`, {
      method: 'PATCH', body: { rejected: rejecting },
    });
    if (rejecting) {
      showNotice(notice, 'ok', `已把「${row.name}」${day.label} 設為不錄取。`
        + (result.status === 'rejected' ? '他每一天都不錄取了，整筆變成不錄取。' : '')
        + (result.promoted ? `那一天候補第一位「${result.promoted}」已自動遞補為正取，記得通知他。` : ''));
    } else {
      showNotice(notice, 'ok', result.dayStatus === 'waitlist'
        ? `已取消「${row.name}」${day.label} 的不錄取，但那天名額已經滿了，他排在候補。`
        : `已取消「${row.name}」${day.label} 的不錄取，那天回到正取。`);
    }
    await load();
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
}

/** 工作人員手動把候補改成正取（例如已經確定有人不來）。 */
async function promote(row) {
  hideNotice(notice);
  try {
    await api(`/api/admin/registrations/${row.registrationId}/promote`, { method: 'POST' });
    showNotice(notice, 'ok', `已將「${row.name}」從候補改為正取，記得通知他。`);
    await load();
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
}

/** 名單上那個「不錄取」的勾選框。 */
function rejectBox(row) {
  const box = el('input', { type: 'checkbox', 'aria-label': `不錄取 ${row.name}` });
  box.checked = row.rejected === true;
  box.addEventListener('change', () => setRejected(row, box.checked, box));
  return el('label', { class: 'choice reject-box', title: '勾起來就不佔名額，也不能簽到' }, [
    box, el('span', { text: '不錄取' }),
  ]);
}

function renderTable() {
  const rows = roster.filter(matches);
  tableSlot.innerHTML = '';

  if (!roster.length) {
    tableSlot.append(el('div', { class: 'empty' }, [
      el('strong', { text: '還沒有人報名' }),
      '把活動網址分享出去吧。',
    ]));
    return;
  }
  if (!rows.length) {
    tableSlot.append(el('div', { class: 'empty' }, [
      el('strong', { text: '沒有符合的報名者' }), `找不到包含「${query}」的資料。`,
    ]));
    return;
  }

  // 選天數報名：日期標籤可以點，不說的話沒人知道
  if (activity.pickDays) {
    tableSlot.append(el('p', { class: 'help', style: 'margin:0 0 10px' },
      '📅 這是選天數報名的活動：點名字底下的日期，可以只讓那一天不錄取（再點一次取消）。'
      + '那天他原本是正取的話，那天候補第一位會自動遞補。整個人都不錄取，用右邊的勾。'));
  }

  // 飲食習慣：訂餐用。葷食只寫人數，其他的（素食、過敏…）把名字列出來
  const eating = roster.filter((r) => !r.rejected && r.diet);
  if (eating.length) {
    const groups = new Map();
    for (const r of eating) {
      if (!groups.has(r.diet)) groups.set(r.diet, []);
      groups.get(r.diet).push(r.name);
    }
    const parts = [...groups.entries()]
      .sort(([a], [b]) => (a === '葷食' ? -1 : b === '葷食' ? 1 : 0))
      .map(([diet, names]) => (diet === '葷食'
        ? `葷食 ${names.length} 人`
        : `${diet} ${names.length} 人（${names.join('、')}）`));
    tableSlot.append(el('div', { class: 'notice notice-info', style: 'margin:0 0 12px' }, [
      el('strong', { text: '🍱 飲食習慣（不含不錄取）' }),
      el('div', { style: 'margin-top:4px', text: parts.join('；') }),
    ]));
  }

  // 監護人資料（保險用）還沒補齊的正取：買保險前要先補
  const noGuardian = roster.filter((r) => !r.waitlisted && !r.rejected && r.guardianMissing?.length);
  if (noGuardian.length) {
    tableSlot.append(el('div', { class: 'notice notice-warn' }, [
      el('strong', { text: `有 ${noGuardian.length} 位正取的監護人資料（保險用）還沒填完` }),
      el('div', { style: 'margin-top:4px' }, noGuardian.map((r) => r.name).join('、')),
      el('div', { class: 'help', style: 'margin-top:6px' },
        '下載保險名冊前記得補齊：請少年到「查詢我的報名」頁面補填，'
        + '或是點名字打開詳細資料、到「學生資料總集」幫他補。'),
    ]));
  }

  // 有人同一天還報了別的活動就先講一聲，工作人員不必自己一列一列對
  const clashed = roster.filter((r) => r.scheduleClashes?.length);
  if (clashed.length) {
    tableSlot.append(el('div', { class: 'notice notice-warn' }, [
      el('strong', { text: `有 ${clashed.length} 位少年同一天還報了別的活動` }),
      el('div', { style: 'margin-top:4px' }, clashed.map((r) => r.name).join('、')),
      el('div', { class: 'help', style: 'margin-top:6px' },
        '時間重疊的才會列出來。可以跟他們確認要參加哪一個，'
        + '確定不來的話把名額讓給候補。'),
    ]));
  }

  tableSlot.append(el('div', { class: 'table-scroll' }, [
    el('table', { class: 'freeze-seq-name' }, [
      el('thead', {}, el('tr', {}, [
        ...COLUMNS.map((c) => el('th', { class: c.cls || '', text: c.label })),
        el('th', { text: '操作' }),
      ])),
      el('tbody', {}, rows.map((row) => el('tr', { class: row.rejected ? 'row-rejected' : '' }, [
        ...COLUMNS.map((c) => {
          if (c.key === 'name') {
            return el('td', {}, [
              el('a', {
                href: '#', style: 'font-weight:700',
                text: row.name,
                onClick: (e) => { e.preventDefault(); openDetail(row); },
              }),
              row.rejected
                ? el('span', { class: 'badge badge-closed', style: 'margin-left:6px', text: '不錄取' })
                : null,
              row.waitlisted
                ? el('span', { class: 'badge badge-wait', style: 'margin-left:6px',
                  text: `候補 ${row.seq}` })
                : null,
              // 選天數報名：報了哪幾天，候補的那天標橘色、不錄取的那天劃掉。
              // 點一下就能讓那一天不錄取（整筆勾了不錄取的人就只顯示、不能點）
              row.days?.length
                ? el('div', { class: 'roster-days' }, row.days.map((d) => {
                  const wholeRejected = row.rejected && row.days.some((x) => x.status !== 'rejected');
                  // 日期一段、狀態一段：不錄取時只劃掉日期，「不錄取」三個字不劃
                  const parts = [
                    el('span', { class: 'day-chip-date', text: d.label }),
                    { waitlist: ' 候補', rejected: ' 不錄取' }[d.status] || '',
                  ];
                  const cls = `day-chip${{ waitlist: ' day-chip-wait', rejected: ' day-chip-rejected' }[d.status] || ''}`;
                  return wholeRejected
                    ? el('span', { class: cls }, parts)
                    : el('button', {
                      type: 'button', class: `${cls} day-chip-btn`,
                      title: d.status === 'rejected' ? '點一下取消這一天的不錄取' : '點一下讓這一天不錄取',
                      onClick: () => toggleDay(row, d),
                    }, parts);
                }))
                : null,
              // 同一天還報了別的活動：標出來，工作人員才知道要跟誰確認來不來
              row.scheduleClashes?.length
                ? el('span', {
                  class: 'badge badge-full', style: 'margin-left:6px',
                  title: clashSummary(row),
                  text: '撞期',
                })
                : null,
            ]);
          }
          return el('td', { class: c.cls || '', text: displayValue(row[c.key]) || '—' });
        }),
        el('td', {}, el('div', { class: 'row', style: 'flex-wrap:nowrap' }, [
          // 勾一下就存：名額不夠時，挑掉幾個人比一個一個改狀態快
          rejectBox(row),
          el('button', { class: 'btn btn-ghost btn-sm', text: '詳細', onClick: () => openDetail(row) }),
          (row.waitlisted || row.days?.some((d) => d.status === 'waitlist')) && !row.rejected
            ? el('button', { class: 'btn btn-sm', text: '遞補', onClick: () => promote(row) })
            : null,
          el('button', { class: 'btn btn-danger btn-sm', text: '刪除', onClick: () => removeRegistration(row) }),
        ])),
      ]))),
    ]),
  ]));
}

function renderHead() {
  headSlot.innerHTML = '';
  const rejectedCount = roster.filter((r) => r.rejected).length;
  // 選天數報名：每一天各自寫「正取 / 名額，候補幾人」
  const perDay = activity.pickDays && activity.days?.length
    ? activity.days.map((d) => `${d.label} ${d.confirmed}${activity.capacity > 0 ? ` / ${activity.capacity}` : ''} 人`
      + (d.waitlist ? `（候補 ${d.waitlist}）` : '')).join('、')
    : '';
  const seats = perDay
    ? `每天各自算名額：${perDay}${rejectedCount > 0 ? `，不錄取 ${rejectedCount} 人` : ''}`
    : (activity.capacity > 0
      ? `${activity.registrationCount} / ${activity.capacity} 人`
      : `${activity.registrationCount} 人`)
    + (activity.waitlistCount > 0 ? `，候補 ${activity.waitlistCount} 人` : '')
    + (rejectedCount > 0 ? `，不錄取 ${rejectedCount} 人` : '');

  headSlot.append(
    el('p', { style: 'margin:0 0 10px' }, [
      el('a', { class: 'btn btn-ghost btn-sm', href: '/admin', text: '← 回活動管理' }),
    ]),
    el('div', { class: 'page-head' }, [
      // 標題帶上現在看的是哪一頁 —— 三個入口都在活動管理的「操作」那一欄，
      // 進來之後要一眼看得出自己在哪
      el('h1', {}, [
        el('span', { text: activity.title }),
        view === 'roster' ? null : el('span', { class: 'head-view', text: VIEWS[view] }),
      ]),
      el('p', {}, [
        `${formatDate(activity.eventDate)}${activity.eventTime ? `　${activity.eventTime}` : ''}`,
        activity.location ? `　｜　${activity.location}` : '',
        `　｜　報名 ${seats}`,
        activity.isPast ? '　｜　已結束（過往活動）' : '',
      ].join('')),
    ]),
  );
}

/**
 * 📥 匯入名單：跟學校合辦的活動，學校給的學生名單（Excel／CSV）直接匯進來，不用少年自己報名。
 * 先「檢查名單」看會怎麼處理（新建檔／以前來過／已在名單上／有問題的列），沒問題再按「確定匯入」。
 */
function openImportRoster() {
  const dialog = el('dialog');
  const close = () => { dialog.close(); dialog.remove(); };
  const fileInput = el('input', { type: 'file', accept: '.xlsx,.csv' });
  const result = el('div', { style: 'margin-top:14px' });
  const dlgNotice = el('div', { class: 'notice', hidden: true });
  const checkButton = el('button', { type: 'button', class: 'btn btn-ghost', text: '檢查名單' });
  const goButton = el('button', { type: 'button', class: 'btn', text: '確定匯入' });
  goButton.disabled = true;
  let file = null;
  let base64 = '';

  const readFile = (f) => new Promise((resolve, reject) => {
    const reader = new window.FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('檔案讀取失敗。'));
    reader.readAsDataURL(f);
  });

  const STATUS = { new: '新建檔', returning: '以前來過', already: '已在名單上（略過）' };
  const send = async (dryRun) => {
    hideNotice(dlgNotice);
    if (!file) { showNotice(dlgNotice, 'error', '請先選擇名單檔案。'); return null; }
    if (!base64) base64 = await readFile(file);
    return api(`/api/admin/activities/${encodeURIComponent(activityId)}/import-roster`, {
      method: 'POST', body: { file: base64, filename: file.name, dryRun },
    });
  };

  fileInput.addEventListener('change', () => {
    file = fileInput.files[0] || null;
    base64 = '';
    goButton.disabled = true;
    goButton.textContent = '確定匯入';
    result.innerHTML = '';
  });

  checkButton.addEventListener('click', async () => {
    checkButton.disabled = true;
    try {
      const data = await send(true);
      if (!data) return;
      const adding = data.newCount + data.returningCount;
      result.innerHTML = '';
      // append 會把 null 變成字串 "null"，所以濾掉
      result.append(...[
        el('div', { class: `notice ${adding ? 'notice-info' : 'notice-warn'}`, style: 'margin:0 0 12px' }, [
          el('strong', { text: adding ? `可以匯入 ${adding} 人` : '沒有可以匯入的人' }),
          el('div', {
            text: `新建檔 ${data.newCount} 人　·　以前來過 ${data.returningCount} 人`
              + `　·　已在名單上 ${data.alreadyCount} 人　·　有問題 ${data.problems.length} 列`,
          }),
        ]),
        data.problems.length ? el('div', { class: 'notice notice-error', style: 'margin:0 0 12px' }, [
          el('strong', { text: '這幾列不會匯入（改好檔案再重新選一次就好）：' }),
          el('ul', { style: 'margin:6px 0 0;padding-left:20px' },
            data.problems.map((p) => el('li', { text: `第 ${p.line} 列${p.name ? `（${p.name}）` : ''}：${p.reason}` }))),
        ]) : null,
        data.rows.length ? el('div', { class: 'table-scroll' }, el('table', {}, [
          el('thead', {}, el('tr', {}, ['列', '姓名', '會怎麼處理', '提醒'].map((t) => el('th', { text: t })))),
          el('tbody', {}, data.rows.map((r) => el('tr', {}, [
            el('td', { class: 'num', text: String(r.line) }),
            el('td', { text: r.name }),
            el('td', { text: STATUS[r.status] }),
            el('td', { class: 'wrap-cell', text: r.notes.join('；') }),
          ]))),
        ])) : null,
      ].filter(Boolean));
      goButton.disabled = !adding;
      goButton.textContent = adding ? `確定匯入 ${adding} 人` : '確定匯入';
    } catch (err) {
      showNotice(dlgNotice, 'error', err.message);
    } finally {
      checkButton.disabled = false;
    }
  });

  goButton.addEventListener('click', async () => {
    goButton.disabled = true;
    checkButton.disabled = true;
    try {
      const data = await send(false);
      if (!data) return;
      close();
      showNotice(notice, 'ok', `已匯入 ${data.imported} 人到「${data.activityTitle}」，都是正取，備註寫「學校名單匯入」。`);
      await load();
    } catch (err) {
      showNotice(dlgNotice, 'error', err.message);
      goButton.disabled = false;
      checkButton.disabled = false;
    }
  });

  dialog.append(
    el('div', { class: 'dlg-head', text: '📥 匯入學生名單' }),
    el('div', { class: 'dlg-body' }, [
      el('p', { class: 'help', style: 'margin:0 0 10px' },
        '跟學校合辦的活動，可以直接匯入學校給的名單，學生不用自己上網報名。'
        + 'Excel（.xlsx）或 CSV 都可以；姓名、身分證字號、出生年月日三欄一定要有，其他欄位有就一起匯。'
        + '以前來過的學生用身分證字號對上，不會重複建檔。匯進來的都是正取。'),
      el('p', { style: 'margin:0 0 12px' }, el('a', {
        href: '/api/admin/roster-template.xlsx', text: '⬇ 下載名單範本（Excel）',
      })),
      fileInput,
      dlgNotice,
      result,
    ]),
    el('div', { class: 'dlg-foot' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: '取消', onClick: close }),
      checkButton,
      goButton,
    ]),
  );
  dialog.addEventListener('cancel', close);
  document.body.append(dialog);
  dialog.showModal();
}

let downloadLink;
let insuranceLink;

/**
 * 重新讀名單並重畫。
 *
 * 這裡刻意不清掉上面的提示訊息 —— 刪除、遞補、不錄取都是「做完動作
 * 就重新載入」，load() 如果順手把訊息藏起來，那句「候補第一位已自動
 * 遞補，記得通知他」就會一閃而過，等於沒說。
 */
async function load() {
  const data = await api(`/api/admin/activities/${activityId}/registrations`);
  activity = data.activity;
  roster = data.roster;
  document.title = `${activity.title} ${VIEWS[view]}｜培力園後台`;
  // 讓下載的檔案直接用活動名稱命名，工作人員一次匯出多個活動才分得出來
  const safeTitle = activity.title.replace(/[\\/:*?"<>|]+/g, '_');
  if (downloadLink) {
    downloadLink.download = `${safeTitle}_報名名冊_${activity.eventDate}.csv`;
  }
  if (insuranceLink) {
    insuranceLink.download = `${safeTitle}_保險名冊_${activity.eventDate}.csv`;
  }
  renderHead();
  renderTable();
}

(async () => {
  await requireLogin();
  const root = $('#root');
  root.innerHTML = '';

  const search = el('input', {
    type: 'search', class: 'search', placeholder: '搜尋姓名、身分證、學校、電話、監護人…',
    'aria-label': '搜尋報名者',
  });
  search.addEventListener('input', () => { query = search.value.trim(); renderTable(); });

  downloadLink = el('a', {
    class: 'btn',
    href: `/api/admin/activities/${encodeURIComponent(activityId)}/export.csv`,
    text: '⬇ 下載報名資料（CSV）',
  });

  // 保險公司只需要投保必要的欄位，不用把整份報名表交出去
  insuranceLink = el('a', {
    class: 'btn btn-ghost',
    href: `/api/admin/activities/${encodeURIComponent(activityId)}/insurance.csv`,
    title: '姓名、身分證、生日（西元與民國）、電話、監護人資料。只含正取。',
    text: '⬇ 下載保險名冊（CSV）',
  });

  // 補助單位要看的紙本簽到表：照園方的 Word 格式，一天一張，只印正取的人
  const signinButton = el('button', {
    class: 'btn btn-ghost', type: 'button',
    title: '照園方給補助單位的簽到表格式（Word）。一天一張，只印正取的人。',
    text: '⬇ 下載簽到表（Word）', onClick: openSignin,
  });

  const toolbar = el('div', { class: 'toolbar' }, [
    search,
    downloadLink,
    insuranceLink,
    signinButton,
    el('button', { class: 'btn btn-ghost', text: '列印名單', onClick: () => window.print() }),
    el('button', { class: 'btn btn-ghost', text: '📥 匯入名單', onClick: openImportRoster }),
  ]);

  // 報名名單、簽到、前後測是三個不同的頁 —— 從活動管理的「操作」直接點進來，
  // 網址帶 ?view= 決定看哪一個。一頁只做一件事，不用再在頁內切分頁。
  const viewSlot = el('div');

  root.append(
    adminHeader('/admin'),
    el('main', { class: 'wrap-wide' }, [headSlot, notice, viewSlot]),
  );

  try {
    await load();
    if (view === 'attendance') await renderAttendance(viewSlot, activityId);
    else if (view === 'survey') await renderSurvey(viewSlot, activityId, notice);
    else viewSlot.append(toolbar, tableSlot);
  } catch (err) {
    showNotice(notice, 'error', err.message);
  }
})();

// ---------------------------------------------------------------- 簽到

/** 某一場的簽到名單，可以代簽與移除。 */
async function openSession(session) {
  const dialog = el('dialog');
  const body = el('div', { class: 'dlg-body' }, el('p', { class: 'loading', text: '載入中…' }));
  const close = () => { dialog.close(); dialog.remove(); load(); };

  const refresh = async () => {
    const data = await api(`/api/admin/sessions/${session.id}`);
    body.innerHTML = '';

    const name = el('input', { type: 'text', placeholder: '姓名' });
    // 同名的少年不只一位時才要多填生日，平常藏著
    const birth = el('input', { type: 'date', max: '2100-12-31', hidden: true });
    const add = el('button', { class: 'btn btn-sm', text: '代為簽到' });
    const err = el('p', { class: 'help' });

    add.addEventListener('click', async () => {
      add.disabled = true;
      try {
        const result = await api(`/api/admin/sessions/${session.id}/checkin`, {
          method: 'POST', body: { name: name.value, birthDate: birth.value || undefined },
        });
        if (result.needsBirthDate) {
          birth.hidden = false;
          birth.focus();
          err.textContent = result.message;
          err.style.color = 'var(--ink-faint)';
        } else {
          name.value = ''; birth.value = ''; birth.hidden = true;
          await refresh();
        }
      } catch (e) {
        err.textContent = e.message;
        err.style.color = 'var(--danger)';
      } finally {
        add.disabled = false;
      }
    });

    /*
     * 還沒簽到的報名者，一人一顆按鈕直接補登。
     * 現場忘了掃碼、或是拿紙本簽到表回來補的時候，
     * 不用一個一個打名字 —— 照著紙本點過去就好。
     */
    const pendingBox = data.pending.length
      ? el('div', { style: 'margin-top:16px;padding-top:14px;border-top:1px solid var(--line)' }, [
        el('div', { class: 'field-label' }, [
          el('span', { text: `還沒簽到的報名者（${data.pending.length} 人）` }),
          el('span', { class: 'help', text: '按一下就補登這一堂的出席' }),
        ]),
        el('div', { class: 'chip-list' }, data.pending.map((s) => el('button', {
          type: 'button', class: 'btn btn-ghost btn-sm',
          title: [s.school, s.district].filter(Boolean).join('　'),
          onClick: async (event) => {
            event.target.disabled = true;
            try {
              await api(`/api/admin/sessions/${session.id}/checkin`, {
                method: 'POST', body: { studentId: s.studentId },
              });
              await refresh();
            } catch (e) {
              err.textContent = e.message;
              err.style.color = 'var(--danger)';
              event.target.disabled = false;
            }
          },
        }, [
          el('span', { text: s.name }),
          s.waitlisted ? el('span', { class: 'badge badge-wait', text: '候補' }) : null,
        ]))),
      ])
      : null;

    body.append(
      el('p', { class: 'help', style: 'margin:0 0 12px' },
        `已簽到 ${data.attendees.length} 人`),
      data.attendees.length
        ? el('div', { class: 'table-scroll' }, [
          el('table', { class: 'freeze-name' }, [
            el('thead', {}, el('tr', {}, [
              el('th', { text: '姓名' }), el('th', { text: '簽到時間' }),
              el('th', { text: '方式' }), el('th', { text: '' }),
            ])),
            el('tbody', {}, data.attendees.map((a) => el('tr', {}, [
              el('td', {}, [
                el('span', { style: 'font-weight:700', text: a.name }),
                a.wasRegistered ? null : el('span', { class: 'badge badge-soon', style: 'margin-left:6px', text: '未報名' }),
              ]),
              el('td', { text: a.checkedInAt.slice(5, 16) }),
              el('td', { text: a.method === 'manual' ? '工作人員代簽' : '掃碼' }),
              el('td', {}, el('button', {
                class: 'btn btn-danger btn-sm', text: '移除',
                onClick: async () => {
                  await api(`/api/admin/attendances/${a.attendanceId}`, { method: 'DELETE' });
                  await refresh();
                },
              })),
            ]))),
          ]),
        ])
        : el('div', { class: 'empty', style: 'padding:24px' }, '還沒有人簽到'),
      pendingBox,
      el('div', { style: 'margin-top:16px;padding-top:14px;border-top:1px solid var(--line)' }, [
        el('div', { class: 'field-label' }, [
          el('span', { text: '沒報名也來了？直接補上去' }),
          el('span', { class: 'help', text: '填姓名就好，會標成「未報名」' }),
        ]),
        el('div', { class: 'row' }, [name, birth, add]),
        err,
      ]),
    );
  };

  dialog.append(
    el('div', { class: 'dlg-head', text: `${formatDate(session.date)} 簽到名單（可補簽到）` }),
    body,
    el('div', { class: 'dlg-foot' }, [
      el('button', { class: 'btn btn-ghost', text: '關閉', onClick: close }),
    ]),
  );
  dialog.addEventListener('cancel', close);
  document.body.append(dialog);
  dialog.showModal();
  await refresh();
}

/** 出席總覽：報名者 × 各場次的勾勾表。 */
function attendanceTable(data) {
  const { sessions, rows } = data;
  if (!rows.length) {
    return el('div', { class: 'empty' }, [
      el('strong', { text: '還沒有人報名或簽到' }),
    ]);
  }
  return el('div', { class: 'table-scroll' }, [
    el('table', { class: 'freeze-name' }, [
      el('thead', {}, el('tr', {}, [
        el('th', { text: '姓名' }),
        el('th', { text: '居住區域' }),
        ...sessions.map((s) => el('th', { class: 'num', text: s.date.slice(5).replace('-', '/') })),
        el('th', { class: 'num', text: '出席' }),
      ])),
      el('tbody', {}, rows.map((r) => el('tr', {}, [
        el('td', {}, [
          el('span', { style: 'font-weight:700', text: r.name }),
          r.registered ? null : el('span', { class: 'badge badge-soon', style: 'margin-left:6px', text: '未報名' }),
        ]),
        el('td', { text: r.district || '—' }),
        ...r.attended.map((yes) => el('td', {
          class: 'num',
          style: yes ? 'color:var(--ok);font-weight:800' : 'color:var(--ink-faint)',
          text: yes ? '✓' : '·',
        })),
        el('td', { class: 'num', style: 'font-weight:800', text: `${r.attendedCount}/${sessions.length}` }),
      ]))),
    ]),
  ]);
}

/** 場次清單，每一場都能看名單、代為簽到。 */
function sessionList(sessions, activityId) {
  return el('div', { class: 'table-scroll' }, [
    el('table', {}, [
      el('thead', {}, el('tr', {}, [
        el('th', { text: '日期' }), el('th', { text: '時間' }), el('th', { text: '堂次名稱' }),
        el('th', { class: 'num', text: '簽到人數' }), el('th', { text: '操作' }),
      ])),
      el('tbody', {}, sessions.map((s) => el('tr', {}, [
        el('td', { text: formatDate(s.date) }),
        el('td', { text: s.startTime ? `${s.startTime}${s.endTime ? `-${s.endTime}` : ''}` : '—' }),
        el('td', { text: s.title || '—' }),
        el('td', { class: 'num', text: String(s.attendanceCount ?? 0) }),
        el('td', {}, el('div', { class: 'row', style: 'flex-wrap:nowrap' }, [
          el('button', { class: 'btn btn-ghost btn-sm', text: '簽到名單', onClick: () => openSession(s) }),
          // 補助單位要的紙本簽到表，這一天一張
          el('a', {
            class: 'btn btn-ghost btn-sm', download: '', text: '⬇ 簽到表',
            href: `/api/admin/activities/${encodeURIComponent(activityId)}/signin.docx?session=${encodeURIComponent(s.id)}`,
          }),
        ])),
      ]))),
    ]),
  ]);
}

/** 把簽到相關的區塊掛到頁面上。 */
export async function renderAttendance(container, activityId) {
  container.innerHTML = '';
  container.append(el('p', { class: 'loading', text: '載入中…' }));
  const data = await api(`/api/admin/activities/${activityId}/attendance`);
  container.innerHTML = '';

  const total = data.rows.reduce((sum, r) => sum + r.attendedCount, 0);
  container.append(
    el('div', { class: 'stat-grid' }, [
      ['課程堂數', data.sessions.length],
      ['出席人次', total],
      ['報名人數', data.rows.filter((r) => r.registered).length],
    ].map(([l, n]) => el('div', { class: 'stat' }, [
      el('div', { class: 'n', text: String(n) }),
      el('div', { class: 'l', text: l }),
    ]))),
    // 簽到 QR 全園共用一張，統一放在後台的「簽到 QR」頁，這裡只給一個入口
    el('div', { class: 'notice notice-info', style: 'margin-bottom:14px' }, [
      el('span', { text: '簽到用的 QR Code 所有活動共用一張，' }),
      el('a', { href: '/admin/checkin', text: '在「簽到 QR」頁列印' }),
      el('span', { text: '。少年掃碼後會看到當天的課程自己選。' }),
    ]),
    el('h2', { class: 'section-title', text: '課程場次' }),
    sessionList(data.sessions, activityId),
    el('h2', { class: 'section-title', text: '出席總覽' }),
    attendanceTable(data),
    el('h2', { class: 'section-title', text: '出席人次分佈（居住地區／年齡／身分別／性別）' }),
    breakdownPanel(data.breakdown),
  );
}

/**
 * 這個活動的出席人次分佈。一次簽到算一人次、年齡用上課那天的年齡，
 * 跟月報統計同一個算法；課程跨月的話可以切月份，填月報時各月對得上。
 */
function breakdownPanel(breakdown) {
  if (!breakdown || !breakdown.months.length) {
    return el('p', { class: 'help', text: '還沒有人簽到，有簽到之後這裡會依居住地區、年齡、身分別、性別列出人次。' });
  }
  const slot = el('div', { class: 'att-dist' });
  const roc = (y) => Number(y) - 1911;
  const quarterLabel = (q) => `${roc(q.slice(0, 4))}年第${'一二三四'[Number(q.slice(-1)) - 1]}季`;
  const draw = (period) => {
    let data = breakdown.all;
    if (/^\d{4}-\d{2}$/.test(period)) data = breakdown.byMonth[period];
    else if (/-Q\d$/.test(period)) data = breakdown.byQuarter[period] || { district: [], age: [], identity: [], gender: [] };
    else if (/^\d{4}$/.test(period)) data = breakdown.byYear[period];
    slot.innerHTML = '';
    for (const [dim, title] of [['district', '居住地區'], ['age', '年齡'], ['identity', '身分別'], ['gender', '性別']]) {
      const rows = data[dim] || [];
      const total = rows.reduce((n, r) => n + r.count, 0);
      if (!rows.length) {
        slot.append(el('div', { class: 'card att-dist-card' }, [
          el('h3', { text: `${title}人次` }),
          el('p', { class: 'help', style: 'margin:0', text: '這一季沒有簽到。' }),
        ]));
        continue;
      }
      slot.append(el('div', { class: 'card att-dist-card' }, [
        el('h3', { text: `${title}人次` }),
        el('table', {}, [
          el('tbody', {}, rows.map((r) => el('tr', {}, [
            el('td', { text: dim === 'age' && /^\d+$/.test(r.key) ? `${r.key} 歲` : r.key }),
            el('td', { class: 'num', text: String(r.count) }),
          ]))),
          el('tfoot', {}, el('tr', {}, [el('td', { text: '合計' }), el('td', { class: 'num', text: String(total) })])),
        ]),
      ]));
    }
  };
  // 只分「全部」跟第一～四季，四季固定都列（沒有簽到的那一季就是空的）。
  // 活動跨年的話（很少見）各年的四季都列，前面加年份分得出來
  const years = breakdown.years?.length ? breakdown.years : [String(new Date().getFullYear())];
  const options = [
    ['', '全部'],
    ...years.flatMap((y) => [1, 2, 3, 4].map((q) => [`${y}-Q${q}`,
      years.length > 1 ? quarterLabel(`${y}-Q${q}`) : `第${'一二三四'[q - 1]}季`])),
  ];
  const tabs = el('div', { class: 'row', style: 'margin-bottom:12px' });
  if (tabs) {
    const buttons = options.map(([value, label]) => {
      const b = el('button', { type: 'button', class: `btn btn-sm${value ? ' btn-ghost' : ''}`, text: label });
      b.addEventListener('click', () => {
        for (const x of buttons) x.classList.add('btn-ghost');
        b.classList.remove('btn-ghost');
        draw(value);
      });
      return b;
    });
    tabs.append(...buttons);
  }
  draw('');
  return el('div', {}, [
    el('p', { class: 'help', style: 'margin:-6px 0 10px' },
      '一次簽到算一人次（同一個人來三堂算三人次），年齡是上課那天的年齡 —— 跟月報統計同一個算法。'),
    tabs,
    slot,
  ]);
}
