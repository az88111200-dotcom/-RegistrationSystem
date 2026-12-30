import { withLock, withLocks } from './db.js';
import * as repo from './repo.js';
import * as calendar from './calendar.js';
import * as rules from './booking-rules.js';
import * as line from './line.js';
import { excelDate, excelTime, excelDateTime, readRawSheets } from './xlsx.js';
import {
  buildBureauWorkbook, venueRows, offFormUsage, sheetName, monthOfSheet,
} from './bureau-report.js';
import {
  EXTRA_KINDS, EXTRA_KEYS, PROFILE_KINDS, PROFILE_KEYS, numberCount,
} from './report-extras.js';
import {
  STUDENT_FIELDS, REGISTRATION_FIELDS, NTPC_DISTRICTS,
  PROGRAM_CATEGORIES, SERVICE_TYPES,
} from './fields.js';
import {
  newId, nowInTaipei, todayInTaipei, toRocDate, normalizeBirthDate, ageOn, ageBucket,
  normalizeIdNumber, isValidIdNumber, normalizePhone, restoreLeadingZero,
  toHalfWidth, slugify, toArray, periodMonths,
} from './util.js';
// 排課日期的算法跟後台的挑選器共用同一份，兩邊才不會算出不同結果
import {
  datesByPattern, normalizeDates, weekdayOf, MAX_SESSIONS,
} from '../public/assets/schedule.js';
import {
  findHeader, dateCell, genderCell, districtCell, identityCell,
} from './roster-import.js';

// ---------------------------------------------------------------- 錯誤

export function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, expected: true });
}
export function notFound(message) {
  return Object.assign(new Error(message), { status: 404, expected: true });
}
export function conflict(message) {
  return Object.assign(new Error(message), { status: 409, expected: true });
}

// ---------------------------------------------------------------- 活動

/**
 * 活動是否已結束。
 *
 * 用「最後一場」的日期判斷，不是第一場 —— 連續性課程 7 月開課、8 月才結束，
 * 課還在上的時候不能被當成過往活動。單日活動的起訖日期相同，行為不變。
 * 活動當天仍算進行中，隔天起才自動歸到「過往活動」。
 */
export function isPast(activity) {
  const last = activity.endDate || activity.eventDate;
  if (!last) return false;
  return last < todayInTaipei();
}

/** 報名是否仍開放：沒被手動關閉、未過期、且未過報名截止日。 */
export function isOpenForRegistration(activity) {
  if (activity.closed) return false;
  if (isPast(activity)) return false;
  if (activity.registrationDeadline && activity.registrationDeadline < todayInTaipei()) return false;
  return true;
}

/** 幫活動加上前台/後台都會用到的計算欄位。 */
/** 2026-11-05 → 11/05（四） */
function dayLabel(date) {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(date || '');
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}（${'日一二三四五六'[d.getUTCDay()]}）`;
}

/**
 * 選天數報名的活動：每一天的名額狀況。
 * 名額每天都套用活動的名額；過去的那幾天不能再報。
 */
function dayInfo(activity) {
  const capacity = Number(activity.capacity) || 0;
  const waitlistCapacity = Number(activity.waitlistCapacity) || 0;
  const today = todayInTaipei();
  return (activity.dayStats || []).map((d) => {
    const full = capacity > 0 && d.confirmed >= capacity;
    const waitFull = waitlistCapacity > 0 && d.waitlist >= waitlistCapacity;
    return {
      sessionId: d.sessionId,
      date: d.date,
      label: dayLabel(d.date),
      startTime: d.startTime || '',
      endTime: d.endTime || '',
      confirmed: d.confirmed,
      waitlist: d.waitlist,
      past: d.date < today,
      full,
      remaining: capacity > 0 ? Math.max(0, capacity - d.confirmed) : null,
      // 這一天額滿了還收不收候補
      acceptingWaitlist: full && activity.waitlistOpen !== false && !waitFull,
    };
  });
}

export function decorateActivity(activity) {
  if (activity.pickDays && (activity.dayStats || []).length > 1) return decoratePickDays(activity);
  const registrationCount = activity.registrationCount ?? 0;
  const waitlistCount = activity.waitlistCount ?? 0;
  const capacity = Number(activity.capacity) || 0;
  const isFull = capacity > 0 && registrationCount >= capacity;
  const waitlistOpen = activity.waitlistOpen !== false;
  const waitlistCapacity = Number(activity.waitlistCapacity) || 0;
  // 額滿之後還收不收候補：要有開放，而且候補名額還沒滿
  const waitlistFull = waitlistCapacity > 0 && waitlistCount >= waitlistCapacity;
  return {
    ...activity,
    registrationCount,
    waitlistCount,
    waitlistOpen,
    waitlistCapacity,
    isPast: isPast(activity),
    isOpen: isOpenForRegistration(activity),
    isFull,
    // 額滿了，但還可以排候補 —— 前台要講清楚「現在報名是排候補」
    acceptingWaitlist: isFull && waitlistOpen && !waitlistFull,
    remainingSlots: capacity > 0 ? Math.max(0, capacity - registrationCount) : null,
    waitlistRemaining: waitlistCapacity > 0 ? Math.max(0, waitlistCapacity - waitlistCount) : null,
  };
}

/**
 * 選天數報名的活動。「額滿」是還沒過的每一天都滿了；
 * 剩幾個名額寫的是「最多還剩幾個」（哪一天剩多少，報名表上逐天寫）。
 */
function decoratePickDays(activity) {
  const days = dayInfo(activity);
  const upcoming = days.filter((d) => !d.past);
  const capacity = Number(activity.capacity) || 0;
  const isFull = capacity > 0 && upcoming.length > 0 && upcoming.every((d) => d.full);
  return {
    ...activity,
    registrationCount: activity.registrationCount ?? 0,
    waitlistCount: activity.waitlistCount ?? 0,
    waitlistOpen: activity.waitlistOpen !== false,
    waitlistCapacity: Number(activity.waitlistCapacity) || 0,
    isPast: isPast(activity),
    isOpen: isOpenForRegistration(activity),
    isFull,
    acceptingWaitlist: isFull && upcoming.some((d) => d.acceptingWaitlist),
    remainingSlots: capacity > 0 ? Math.max(0, ...upcoming.map((d) => d.remaining)) : null,
    waitlistRemaining: null,
    days,
  };
}

/**
 * 依日期排序：即將舉行的由近到遠，過往活動由新到舊。
 *
 * includeUnlisted 預設 false —— 封閉式團體（不對外招生）不會出現在
 * 前台的任何清單裡，只有後台跟拿到連結的人看得到。
 */
export async function listActivities(scope = 'all', { includeUnlisted = false } = {}) {
  const counts = await repo.sessionCounts();
  const all = (await repo.allActivities())
    .filter((a) => includeUnlisted || !a.unlisted)
    .map((a) => decorateActivity({ ...a, sessionCount: counts.get(a.id) || 1 }));
  const upcoming = all.filter((a) => !a.isPast)
    .sort((a, b) => String(a.eventDate).localeCompare(String(b.eventDate)));
  const past = all.filter((a) => a.isPast)
    .sort((a, b) => String(b.eventDate).localeCompare(String(a.eventDate)));
  if (scope === 'upcoming') return upcoming;
  if (scope === 'past') return past;
  return [...upcoming, ...past];
}

export async function findActivity(idOrSlug) {
  const activity = await repo.findActivityRow(idOrSlug);
  return activity ? decorateActivity(activity) : null;
}

/** 產生不會撞名的網址代稱，每個活動都有自己的子頁面 /activity/<slug>。 */
async function uniqueSlug(title, eventDate, excludeId = null) {
  const base = slugify(title, eventDate);
  let candidate = base;
  let n = 2;
  while (await repo.slugExists(candidate, excludeId)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
}

const ACTIVITY_TEXT_FIELDS = [
  'title', 'summary', 'description', 'eventTime', 'location',
  'gatheringPlace', 'contact', 'eventDate', 'registrationDeadline',
  // 給工作人員做月報統計的分類，不會顯示在前台
  'programCategory', 'serviceType', 'subCategory',
];

/**
 * 負責工作人員：只留下認得的代號，大寫、去掉重複，順序固定。
 * 'w j' → 'WJ'、'all' → 'ALL'、亂填的字母直接丟掉。
 */
function cleanStaff(value) {
  const text = String(value ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  if (!text) return '';
  if (text.includes('ALL')) return 'ALL';
  const codes = calendar.STAFF_CODES.filter((c) => text.includes(c));
  return codes.join('');
}

/** 活動用到的空間：只留下真的存在的代號、去掉重複。 */
function cleanVenueIds(input) {
  if (input === undefined) return null;
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  return [...new Set(list.map((v) => String(v || '').trim()).filter(Boolean))];
}

/**
 * 把活動的每一堂課同步到 Google 行事曆。
 *
 * 刻意不讓它擋住主要流程 —— 行事曆掛掉、金鑰過期、Google 當機的時候，
 * 工作人員還是要存得了活動。失敗就寫進 log，人再手動補一次。
 */
/**
 * 這個活動今天以後的每一堂，跟別人的借用、閉館、其他活動有沒有撞到同一個空間。
 *
 * 不擋存檔（園裡自己的活動優先，社工可能本來就打算請對方換時段），
 * 但存完當場列出來 —— 社團常常臨時加一堂，加的那天場地早就被借走的話，
 * 不講就會兩邊的人同時到場。
 */
async function venueClashWarnings(activityId) {
  const today = todayInTaipei();
  const sessions = (await repo.sessionsOf(activityId)).filter((s) => s.date >= today && s.venueNames?.length);
  const out = [];
  const byDay = new Map();
  const dayData = async (date) => {
    if (!byDay.has(date)) {
      byDay.set(date, Promise.all([repo.bookingsOnDay(date), repo.activityVenueUsageOn(date)]));
    }
    return byDay.get(date);
  };
  // 沒填時間的那一堂當整天
  const span = (x) => [x.startTime || '00:00', x.endTime || '23:59'];
  for (const s of sessions) {
    const [bookings, usage] = await dayData(s.date);
    const [st, en] = span(s);
    const hits = new Set();
    for (const venue of s.venueNames) {
      for (const b of bookings) {
        if (!rules.venueClashes(venue, b.venueName) || !rules.overlaps(st, en, ...span(b))) continue;
        const who = b.status === 'closed'
          ? `閉館公告（${b.purpose || '中心休館'}）`
          : `${b.kind === 'staff' ? '社工鎖場地' : '借用'}：${[b.org && b.org !== '無' ? b.org : '', b.borrower].filter(Boolean).join(' ')}`;
        hits.add(`${b.venueName} ${b.startTime}-${b.endTime} ${who}`);
      }
      for (const u of usage) {
        if (u.activityId === activityId) continue;
        if (!rules.venueClashes(venue, u.venueName) || !rules.overlaps(st, en, ...span(u))) continue;
        hits.add(`${u.venueName} ${u.startTime || '整天'}${u.endTime ? `-${u.endTime}` : ''} 活動「${u.title}」`);
      }
    }
    if (hits.size) out.push(`${dayLabel(s.date)} ${s.startTime || '整天'}${s.endTime ? `-${s.endTime}` : ''}：${[...hits].join('、')}`);
  }
  return out;
}

async function syncCalendar(activityId) {
  if (!calendar.isConfigured()) return '';
  try {
    const activity = await repo.findActivityRow(activityId);
    if (!activity) return '';
    const sessions = await repo.sessionsOf(activityId);
    const { ids, failed } = await calendar.syncActivity(activity, sessions);
    for (const [sessionId, eventId] of ids) {
      await repo.setSessionEventId(sessionId, eventId);
    }
    if (failed && failed.length) {
      console.error('[行事曆] 有幾堂沒同步成功：', failed.join('；'));
      return failed[0];
    }
  } catch (err) {
    console.error('[行事曆] 同步失敗：', err.message);
    return err.message;
  }
  return '';
}

/** 後台的「行事曆連線」：設定齊不齊、登入得了嗎、寫得進去嗎。 */
export async function calendarCheck() {
  return calendar.checkAccess();
}

export function calendarConfig() {
  return calendar.configSummary();
}

function cleanActivityInput(input) {
  const out = {};
  for (const key of ACTIVITY_TEXT_FIELDS) {
    if (input[key] !== undefined) out[key] = String(input[key] ?? '').trim();
  }
  if (input.capacity !== undefined) {
    const n = Number(input.capacity);
    out.capacity = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  if (input.waitlistCapacity !== undefined) {
    const n = Number(input.waitlistCapacity);
    out.waitlistCapacity = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  if (input.waitlistOpen !== undefined) out.waitlistOpen = Boolean(input.waitlistOpen);
  if (input.closed !== undefined) out.closed = Boolean(input.closed);
  if (input.unlisted !== undefined) out.unlisted = Boolean(input.unlisted);
  // 社團＝經常性活動，後台列表獨立成一個分頁
  if (input.isClub !== undefined) out.isClub = Boolean(input.isClub);
  // 報名時讓少年選要參加哪幾天（每一天各自算名額）
  if (input.pickDays !== undefined) out.pickDays = Boolean(input.pickDays);
  // 負責工作人員代號（W/H/V/J/R/L 或 ALL），行事曆的顏色照這個分
  if (input.staff !== undefined) out.staff = cleanStaff(input.staff);
  // 前後測各自獨立開關：上課前開前測，最後一堂再開後測
  if (input.preSurveyOpen !== undefined) out.preSurveyOpen = Boolean(input.preSurveyOpen);
  if (input.postSurveyOpen !== undefined) out.postSurveyOpen = Boolean(input.postSurveyOpen);
  // 沒報名過任何活動的人也可以填前後測（只記姓名，不建學生資料）
  if (input.surveyGuests !== undefined) out.surveyGuests = Boolean(input.surveyGuests);
  for (const key of ['minAge', 'maxAge']) {
    if (input[key] === undefined) continue;
    const n = Number(input[key]);
    out[key] = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
  return out;
}

/** 大分類與小分類只能填預設的選項（留白代表還沒分類）。 */
function validateCategories(data) {
  if (data.programCategory && !PROGRAM_CATEGORIES.includes(data.programCategory)) {
    throw badRequest('「方案分類」只能選清單裡的選項。');
  }
  if (data.serviceType && !SERVICE_TYPES.includes(data.serviceType)) {
    throw badRequest('「服務類型」只能選清單裡的選項。');
  }
}

/** 招收年齡：兩個都填的話，下限不能大於上限。 */
function validateAgeRange(data) {
  const min = Number(data.minAge) || 0;
  const max = Number(data.maxAge) || 0;
  if (min && max && min > max) throw badRequest('招收年齡的下限不能大於上限。');
}

/**
 * 這個人的年齡符不符合活動的招收年齡。
 *
 * 不符也照樣收 —— 只是錄取時原定年齡優先，所以這裡只負責回報，不擋人。
 * 年齡以第一堂課那天為準，跟名冊上的「參加者年齡」同一個基準。
 */
export function checkAge(activity, birthDate) {
  const min = Number(activity.minAge) || 0;
  const max = Number(activity.maxAge) || 0;
  const age = ageOn(birthDate, activity.eventDate);
  if ((!min && !max) || age === '') return { age, ok: true };
  return { age, ok: !((min && age < min) || (max && age > max)) };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function createActivity(input) {
  const data = cleanActivityInput(input);
  if (!data.title) throw badRequest('請填寫活動名稱。');
  if (!data.eventDate) throw badRequest('請填寫活動日期。');
  if (!DATE_RE.test(data.eventDate)) throw badRequest('活動日期格式不正確。');
  if (data.registrationDeadline && !DATE_RE.test(data.registrationDeadline)) {
    throw badRequest('報名截止日格式不正確。');
  }
  validateCategories(data);
  validateAgeRange(data);

  // 場次先算好再建活動。日期有問題時整個請求就退回去，
  // 不會在資料庫裡留下一個沒有任何場次的空活動。
  const wanted = resolveSessionList(input, data.eventDate, data.eventTime);

  const activity = {
    id: newId(),
    slug: await uniqueSlug(input.slug || data.title, data.eventDate),
    title: data.title,
    summary: data.summary || '',
    description: data.description || '',
    eventDate: data.eventDate,
    eventTime: data.eventTime || '',
    location: data.location || '',
    gatheringPlace: data.gatheringPlace || '',
    capacity: data.capacity ?? 0,
    waitlistOpen: data.waitlistOpen ?? true,
    waitlistCapacity: data.waitlistCapacity ?? 0,
    registrationDeadline: data.registrationDeadline || '',
    contact: data.contact || '',
    closed: data.closed ?? false,
    programCategory: data.programCategory || '',
    serviceType: data.serviceType || '',
    subCategory: data.subCategory || '',
    unlisted: data.unlisted ?? false,
    isClub: data.isClub ?? false,
    pickDays: data.pickDays ?? false,
    staff: data.staff ?? '',
    preSurveyOpen: data.preSurveyOpen ?? false,
    postSurveyOpen: data.postSurveyOpen ?? false,
    surveyGuests: data.surveyGuests ?? false,
    minAge: data.minAge ?? 0,
    maxAge: data.maxAge ?? 0,
    createdAt: nowInTaipei(),
  };
  const created = await repo.insertActivity(activity);

  const newSessions = wanted.map((s) => ({ ...s, id: newId(), activityId: activity.id }));
  await repo.insertSessions(newSessions);
  for (const s of newSessions) {
    if (s.venueIds !== undefined) await repo.setSessionVenues(s.id, s.venueIds);
  }
  await repo.syncActivityDates(activity.id);
  const venueIds = cleanVenueIds(input.venueIds);
  if (venueIds) await repo.setActivityVenues(activity.id, venueIds);
  const calendarWarning = await syncCalendar(activity.id);
  const venueWarnings = await venueClashWarnings(activity.id);

  const out = decorateActivity(await repo.findActivityRow(created.id));
  // 行事曆沒同步成功不擋存檔，但要讓工作人員當場知道，不然會以為進去了
  if (calendarWarning) out.calendarWarning = calendarWarning;
  if (venueWarnings.length) out.venueWarnings = venueWarnings;
  return out;
}

/**
 * 「活動時間」是一格自由輸入，大家寫法各不相同：
 * 08:00-19:00、1000-1100（園裡行程指令的寫法）、9:30～11:00、14:00 至 16:00、
 * 有時候只寫一個開始時間。這裡盡量都讀得懂 ——
 * 讀不懂的話那一堂就變成整天事件，行事曆上會看不出幾點開始。
 */
function parseClock(text, afternoon = false) {
  let value = String(text || '').trim().replace(/[：.]/g, ':');
  // 「下午2:00」「晚上7點」這種寫法，前面那兩個字決定要不要加 12 小時
  const pm = afternoon || /^(下午|中午|晚上|傍晚|pm)/i.test(value);
  value = value.replace(/^(上午|早上|下午|中午|晚上|傍晚|am|pm)\s*/i, '').replace(/點$/, ':00');
  const withColon = /^(\d{1,2}):(\d{2})$/.exec(value);
  // 1000、930 這種四碼／三碼的寫法
  const digits = withColon ? null : /^(\d{1,2})(\d{2})$/.exec(value);
  const bare = withColon || digits ? null : /^(\d{1,2})$/.exec(value);
  const m = withColon || digits || (bare ? [value, bare[1], '00'] : null);
  if (!m) return '';
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  if (pm && hour < 12) hour += 12;
  if (hour > 23 || minute > 59) return '';
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function splitTimeRange(text) {
  const raw = String(text || '').trim();
  if (!raw) return ['', ''];
  const parts = raw.split(/\s*(?:[-~—－–]|～|至|到)\s*/);
  if (parts.length >= 2) {
    const start = parseClock(parts[0]);
    // 「下午2:00-4:00」的結束時間沒再寫一次下午，跟著開始時間算
    const pmCarried = /^(下午|中午|晚上|傍晚|pm)/i.test(parts[0].trim());
    const end = parseClock(parts[1], pmCarried);
    // 結束時間寫得亂七八糟時，至少把開始時間留下來
    if (start && end && end > start) return [start, end];
    if (start) return [start, ''];
    return ['', ''];
  }
  const only = parseClock(raw);
  return only ? [only, ''] : ['', ''];
}

export async function updateActivity(id, input) {
  const existing = await repo.findActivityRow(id);
  if (!existing) throw notFound('找不到這個活動。');

  const data = cleanActivityInput(input);
  if (data.title === '') throw badRequest('活動名稱不能空白。');
  if (data.eventDate !== undefined && !DATE_RE.test(data.eventDate)) {
    throw badRequest('活動日期格式不正確。');
  }
  if (data.registrationDeadline && !DATE_RE.test(data.registrationDeadline)) {
    throw badRequest('報名截止日格式不正確。');
  }
  validateCategories(data);
  validateAgeRange({ ...existing, ...data });

  const merged = { ...existing, ...data };
  // 網址代稱建立後就固定不動，避免已經分享出去的報名連結失效。
  // 真的要改，才用 input.slug 明確指定。
  if (input.slug && input.slug !== existing.slug) {
    merged.slug = await uniqueSlug(input.slug, merged.eventDate, existing.id);
  }
  await repo.updateActivityRow(existing.id, merged);
  // 活動日期改了：報名的人「活動當天年齡」要重算（改場次的話 syncActivityDates 也會算）
  if (merged.eventDate !== existing.eventDate) await repo.refreshAgesAtEvent({ activityId: existing.id });

  // 編輯時也可以調整上課日期與各堂時間。改完要重新讀一次，
  // event_date / end_date 會跟著場次一起被更新。
  if (input.sessions !== undefined || input.sessionDates !== undefined
      || input.seriesEnd !== undefined) {
    await syncSessions(existing.id, resolveSessionList(input, merged.eventDate, merged.eventTime));
  }
  const venueIds = cleanVenueIds(input.venueIds);
  if (venueIds) await repo.setActivityVenues(existing.id, venueIds);
  // 改成「選天數報名」時，已經報名的人當作每一天都報了
  if (merged.pickDays && !existing.pickDays) await repo.backfillRegistrationDays(existing.id);
  // 標題、時間、負責人都可能改到，所以每次編輯都重新同步一次行事曆
  const calendarWarning = await syncCalendar(existing.id);
  const venueWarnings = await venueClashWarnings(existing.id);
  const out = decorateActivity(await repo.findActivityRow(existing.id));
  if (calendarWarning) out.calendarWarning = calendarWarning;
  if (venueWarnings.length) out.venueWarnings = venueWarnings;
  return out;
}

/** 刪除活動，連同該活動的報名紀錄一起移除（學生基本資料保留）。 */
export async function deleteActivity(id) {
  const activity = await repo.findActivityRow(id);
  if (!activity) throw notFound('找不到這個活動。');
  // 資料庫刪掉之前先把行事曆上的事件收乾淨，不然事件會變成孤兒
  if (calendar.isConfigured()) {
    try {
      await calendar.removeEvents(await repo.sessionsOf(activity.id));
    } catch (err) {
      console.error('[行事曆] 刪除事件失敗：', err.message);
    }
  }
  const result = await repo.deleteActivityRow(activity.id);
  if (!result) throw notFound('找不到這個活動。');
  return result;
}

// ---------------------------------------------------------------- 學生

const STUDENT_KEYS = STUDENT_FIELDS.map((f) => f.key);
const TRANSFORMS = Object.fromEntries(STUDENT_FIELDS.map((f) => [f.key, f.transform]));

/** 逐欄正規化學生資料，讓比對與匯出的格式一致。 */
export function normalizeStudentInput(input = {}) {
  const out = {};
  for (const key of STUDENT_KEYS) {
    let value = input[key];
    if (Array.isArray(value)) {
      out[key] = toArray(value).map((v) => String(v).trim());
      continue;
    }
    value = String(value ?? '').trim();
    if (TRANSFORMS[key] === 'idNumber') value = normalizeIdNumber(value);
    else if (TRANSFORMS[key] === 'phone') value = normalizePhone(value);
    // 這些都是單行欄位，把換行與連續空白收成一個空白，
    // 匯出的 CSV 跟名單表格才不會被貼上來的地址撐開。
    else value = toHalfWidth(value).replace(/\s+/g, ' ').trim();
    out[key] = value;
  }
  out.birthDate = normalizeBirthDate(out.birthDate);
  out.guardianBirthDate = normalizeBirthDate(out.guardianBirthDate);
  out.familyStatus = toArray(input.familyStatus);
  return out;
}

/** 檢查必填與格式，回傳錯誤訊息陣列（空陣列代表通過）。 */
export function validateStudent(data) {
  const errors = [];
  for (const field of STUDENT_FIELDS) {
    const value = data[field.key];
    const empty = Array.isArray(value) ? value.length === 0 : !String(value ?? '').trim();
    if (field.required && empty) errors.push(`「${field.label}」為必填。`);
  }
  if (data.idNumber && !isValidIdNumber(data.idNumber)) {
    errors.push('「身份證字號」格式不正確（例：A123456789）。');
  }
  if (data.guardianIdNumber && !isValidIdNumber(data.guardianIdNumber)) {
    errors.push('「監護人身分證號」格式不正確（例：A123456789）。');
  }
  if (data.birthDate && !DATE_RE.test(data.birthDate)) {
    errors.push('「出生年月日」格式不正確。');
  }
  if (data.guardianBirthDate && !DATE_RE.test(data.guardianBirthDate)) {
    errors.push('「監護人出生年月日」格式不正確。');
  }
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    errors.push('「Email」格式不正確。');
  }
  if (data.district && !NTPC_DISTRICTS.includes(data.district)) {
    errors.push('「學籍/居住區域」只能選新北市的行政區。');
  }
  return errors;
}

/** 幫學生資料補上計算欄位。 */
export function decorateStudent(student) {
  return {
    ...student,
    birthDateRoc: toRocDate(student.birthDate),
    guardianBirthDateRoc: toRocDate(student.guardianBirthDate),
    age: ageOn(student.birthDate),
    registrationCount: student.registrationCount ?? 0,
    lastRegisteredAt: student.lastRegisteredAt ?? '',
  };
}

export async function findStudentById(id) {
  const student = await repo.findStudentById(id);
  return student ? decorateStudent(student) : null;
}

/**
 * 老朋友快速報名的查詢：姓名 + 身分證字號 + 出生年月日 三項全對才回傳資料。
 * 只對一兩項不會透露任何資訊。
 */
export async function lookupStudent({ name, idNumber, birthDate }) {
  const id = normalizeIdNumber(idNumber);
  const birth = normalizeBirthDate(birthDate);
  const cleanName = toHalfWidth(String(name || '')).replace(/\s+/g, ' ').trim();
  if (!id || !birth || !cleanName) return null;
  const student = await repo.lookupStudentRow(cleanName, id, birth);
  return student ? decorateStudent(student) : null;
}

/** 保險一定要的監護人欄位（國籍有預設值，不算） */
const GUARDIAN_REQUIRED = ['guardianName', 'guardianIdNumber', 'guardianBirthDate', 'guardianRelation', 'guardianPhone'];

/** 監護人資料還缺哪幾格（回傳欄位名稱；空陣列＝都填了）。 */
export function guardianMissing(student) {
  return STUDENT_FIELDS
    .filter((f) => GUARDIAN_REQUIRED.includes(f.key) && !String(student?.[f.key] ?? '').trim())
    .map((f) => `監護人${f.label}`);
}

/**
 * 少年事後補填監護人資料（「查詢我的報名」那頁）。
 * 要姓名＋身分證＋生日三項全對才收（跟老朋友帶出資料一樣），只改監護人那幾格，
 * 其他基本資料不動 —— 舊資料有些欄位本來就缺，不能因為那些擋住補監護人。
 */
export async function fillGuardian({ name, idNumber, birthDate, guardian = {} }) {
  const student = await lookupStudent({ name, idNumber, birthDate });
  if (!student) throw badRequest('姓名、身分證字號、出生年月日對不起來，請再確認一次。');
  const keys = STUDENT_FIELDS.filter((f) => f.group === 'guardian').map((f) => f.key);
  const merged = normalizeStudentInput({
    ...student,
    // 留白的格子沿用原本的（之前填過一部分的，只要補缺的那幾格）
    ...Object.fromEntries(keys.map((k) => [k, String(guardian[k] ?? '').trim() || student[k]])),
  });
  const errors = [];
  for (const k of GUARDIAN_REQUIRED) {
    if (!String(merged[k] ?? '').trim()) {
      errors.push(`「監護人${STUDENT_FIELDS.find((f) => f.key === k).label}」還沒填。`);
    }
  }
  if (merged.guardianIdNumber && !isValidIdNumber(merged.guardianIdNumber)) {
    errors.push('「監護人身分證號」格式不正確（例：A123456789）。');
  }
  if (merged.guardianBirthDate && !DATE_RE.test(merged.guardianBirthDate)) {
    errors.push('「監護人出生年月日」格式不正確。');
  }
  if (errors.length) throw badRequest(errors.join('\n'));
  await repo.updateStudentRow(student.id, merged, nowInTaipei());
  return { ok: true, name: student.name };
}

export async function updateStudent(id, input) {
  const student = await repo.findStudentById(id);
  if (!student) throw notFound('找不到這位學生。');

  const merged = normalizeStudentInput({ ...student, ...input });
  const errors = validateStudent(merged);
  if (errors.length) throw badRequest(errors.join('\n'));

  const clash = await repo.findStudentByIdNumber(merged.idNumber);
  if (clash && clash.id !== student.id) {
    throw badRequest('這個身分證字號已經被其他學生使用了。');
  }
  const updated = await repo.updateStudentRow(student.id, merged, nowInTaipei());
  // 生日改了：他報過的每個活動，「活動當天年齡」都要重算
  if (updated.birthDate !== student.birthDate) await repo.refreshAgesAtEvent({ studentId: student.id });
  return decorateStudent(updated);
}

/**
 * 後台「📥 匯入名單」：跟學校合辦的活動，學校直接給學生名單，不用少年自己上網報名。
 *
 * - 姓名、身分證字號、出生年月日三項必填（認人、保險都靠這三項），其他欄位有就匯、沒有就空著。
 * - 身分證字號相同的就是同一個人：以前來過的少年直接對上，名單上空白的格子不會蓋掉他原本的資料。
 * - 已經在這個活動名單上的人略過，同一份檔案匯兩次也不會重複。
 * - 匯進來的一律是正取（學校給的名單就是要來的人），備註寫「學校名單匯入」。
 * - dryRun：只檢查、列出會怎麼處理，什麼都不寫。後台先給工作人員看過，按確定才真的匯。
 * - 整批在同一個交易裡：中途出錯就整批不算，不會只匯一半。
 */
export async function importRoster(activityId, rows, { dryRun = false } = {}) {
  const activity = await repo.findActivityRow(activityId);
  if (!activity) throw notFound('找不到這個活動。');

  const header = findHeader(rows);
  if (!header) {
    throw badRequest('找不到表頭：檔案最上面要有一列欄位名稱，至少要有「姓名」「身分證字號」「出生年月日」。');
  }
  const { index } = header;
  const missingColumns = [['idNumber', '身分證字號'], ['birthDate', '出生年月日']]
    .filter(([key]) => index[key] === undefined && !(key === 'birthDate' && index.__birthRoc !== undefined))
    .map(([, label]) => label);
  if (missingColumns.length) {
    throw badRequest(`名單少了這幾欄：${missingColumns.join('、')}。姓名、身分證字號、出生年月日三欄一定要有。`);
  }

  const problems = [];
  const entries = [];
  const seen = new Set();
  rows.slice(header.at + 1).forEach((row, n) => {
    const line = header.at + n + 2; // Excel 上看到的列號
    const pick = (key) => (index[key] === undefined ? '' : String(row[index[key]] ?? '').trim());
    if (!row.some((c) => String(c ?? '').trim())) return; // 整列空白

    const rawDistrict = pick('district');
    const data = normalizeStudentInput({
      name: pick('name'),
      idNumber: pick('idNumber'),
      birthDate: dateCell(pick('birthDate') || pick('__birthRoc')),
      gender: genderCell(pick('gender')),
      identityType: identityCell(pick('identityType')),
      familyStatus: toArray(pick('familyStatus')),
      school: pick('school'),
      grade: pick('grade'),
      district: districtCell(rawDistrict),
      address: pick('address'),
      homePhone: pick('homePhone'),
      mobile: pick('mobile'),
      lineId: pick('lineId'),
      email: pick('email'),
      guardianName: pick('guardianName'),
      guardianIdNumber: pick('guardianIdNumber'),
      guardianBirthDate: dateCell(pick('guardianBirthDate') || pick('__guardianBirthRoc')),
      guardianNationality: pick('guardianNationality'),
      guardianRelation: pick('guardianRelation'),
      guardianPhone: pick('guardianPhone'),
    });

    const errors = [];
    if (!data.name) errors.push('沒有姓名');
    if (!data.idNumber) errors.push('沒有身分證字號');
    else if (!isValidIdNumber(data.idNumber)) errors.push('身分證字號格式不對');
    if (!data.birthDate || !DATE_RE.test(data.birthDate)) errors.push('出生年月日看不懂（請寫成 2011/3/5 或 100/3/5）');
    if (errors.length) {
      problems.push({ line, name: data.name, reason: errors.join('、') });
      return;
    }
    if (seen.has(data.idNumber)) {
      problems.push({ line, name: data.name, reason: '這個身分證字號在檔案裡出現兩次，只匯第一次的' });
      return;
    }
    seen.add(data.idNumber);

    // 選填欄位寫錯不擋，空著就好，但要讓工作人員知道
    const notes = [];
    if (rawDistrict && !data.district) notes.push(`居住區域「${rawDistrict}」不是新北市的區，先空著`);
    if (data.guardianIdNumber && !isValidIdNumber(data.guardianIdNumber)) {
      notes.push('監護人身分證號格式不對，先空著');
      data.guardianIdNumber = '';
    }
    if (data.guardianBirthDate && !DATE_RE.test(data.guardianBirthDate)) data.guardianBirthDate = '';
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) data.email = '';
    entries.push({ line, data, notes });
  });

  // 每個人會怎麼處理：新建檔／以前來過／已經在名單上
  for (const e of entries) {
    const existing = await repo.findStudentByIdNumber(e.data.idNumber);
    e.existing = existing;
    e.status = !existing ? 'new'
      : (await repo.hasRegistered(activity.id, existing.id)) ? 'already' : 'returning';
    // 身分證一樣、姓名不一樣：多半是打錯字或改名，照匯但提醒
    if (existing && existing.name.replace(/\s/g, '') !== e.data.name.replace(/\s/g, '')) {
      e.notes.push(`系統裡這個身分證字號的人叫「${existing.name}」，會改成名單上的「${e.data.name}」`);
    }
  }

  const summary = {
    activityTitle: activity.title,
    newCount: entries.filter((e) => e.status === 'new').length,
    returningCount: entries.filter((e) => e.status === 'returning').length,
    alreadyCount: entries.filter((e) => e.status === 'already').length,
    problems,
    rows: entries.map((e) => ({ line: e.line, name: e.data.name, status: e.status, notes: e.notes })),
  };
  if (dryRun) return { dryRun: true, ...summary };

  const toAdd = entries.filter((e) => e.status !== 'already');
  if (!toAdd.length) return { dryRun: false, imported: 0, ...summary };

  const sessions = activity.pickDays ? await repo.sessionsOf(activity.id) : [];
  await withLock(`activity:${activity.id}`, async (client) => {
    for (const e of toAdd) {
      const existing = await repo.findStudentByIdNumber(e.data.idNumber, client);
      // 以前來過：名單上空白的格子不要蓋掉他原本填的資料
      const filled = Object.fromEntries(Object.entries(e.data)
        .filter(([, v]) => (Array.isArray(v) ? v.length : String(v ?? '').trim())));
      const merged = existing ? normalizeStudentInput({ ...existing, ...filled }) : e.data;
      const student = await repo.upsertStudentRow(existing?.id ?? newId(), merged, nowInTaipei(), client);
      if (existing && existing.birthDate !== student.birthDate) {
        await repo.refreshAgesAtEvent({ studentId: student.id }, client);
      }
      if (await repo.hasRegistered(activity.id, student.id, client)) continue;
      const registrationId = newId();
      await repo.insertRegistration({
        id: registrationId,
        activityId: activity.id,
        studentId: student.id,
        answers: {},
        ageAtEvent: ageBucket(ageOn(student.birthDate, activity.eventDate)),
        note: '學校名單匯入',
        registeredAt: nowInTaipei(),
        status: 'confirmed',
      }, client);
      // 選天數報名的活動：學校名單上的人每一天都算有報
      if (sessions.length) {
        await repo.insertRegistrationDays(registrationId,
          sessions.map((ss) => ({ sessionId: ss.id, status: 'confirmed' })), client);
      }
    }
  });
  return { dryRun: false, imported: toAdd.length, ...summary };
}

/** 刪除學生，連同他所有的報名紀錄。 */
export async function deleteStudent(id) {
  const result = await repo.deleteStudentRow(id);
  if (!result) throw notFound('找不到這位學生。');
  return result;
}

/** 學生總表搜尋：姓名、身分證、學校、區域、電話、LINE ID、Email、監護人都吃得到。 */
export async function searchStudents(query = '') {
  const q = toHalfWidth(String(query)).trim();
  const students = await repo.searchStudentRows(q);
  return students.map(decorateStudent);
}

// ---------------------------------------------------------------- 報名

/** 長文字題最多存這麼多字，避免有人貼一整篇進來。 */
const MAX_TEXTAREA_LENGTH = 1000;

function normalizeAnswers(input = {}) {
  const answers = {};
  for (const field of REGISTRATION_FIELDS) {
    const raw = input[field.key];
    if (field.type === 'checkbox') {
      answers[field.key] = toArray(raw);
    } else if (field.type === 'textarea') {
      // 這種題目請少年「多說一點」，分段寫的換行要留著，
      // 只把連續空行收斂並限制長度。
      answers[field.key] = toHalfWidth(String(raw ?? ''))
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, MAX_TEXTAREA_LENGTH);
    } else {
      answers[field.key] = toHalfWidth(String(raw ?? '')).replace(/\s+/g, ' ').trim();
    }
  }
  return answers;
}

function validateAnswers(answers) {
  const errors = [];
  for (const field of REGISTRATION_FIELDS) {
    const value = answers[field.key];
    if (field.type === 'checkbox') {
      const min = field.minChoices || (field.required ? 1 : 0);
      if (value.length < min) {
        errors.push(min > 1
          ? `「${field.label}」請至少選 ${min} 項。`
          : `「${field.label}」為必填。`);
      }
    } else if (field.required && !value) {
      errors.push(`「${field.label}」為必填。`);
    }
  }
  return errors;
}

/**
 * 送出報名。
 *
 * - 第一次報名：帶完整 profile，建立學生主檔後報名。
 * - 老朋友報名：帶 studentId（由 lookupStudent 取得），profile 可省略；
 *   若有帶 profile 就順便更新主檔（例如換學校、升年級、換手機）。
 *
 * 整段包在活動層級的鎖裡，兩個人同時按送出也不會超收名額。
 */
export async function register({ activity, profile, studentId, answers: rawAnswers, sessionIds }) {
  if (!isOpenForRegistration(activity)) {
    throw badRequest('這個活動目前沒有開放報名。');
  }

  const answers = normalizeAnswers(rawAnswers);
  const answerErrors = validateAnswers(answers);
  if (answerErrors.length) throw badRequest(answerErrors.join('\n'));

  const result = await withLock(`activity:${activity.id}`, async (client) => {
    let student = studentId ? await repo.findStudentById(studentId, client) : null;

    if (profile && Object.keys(profile).length) {
      const data = normalizeStudentInput(student ? { ...student, ...profile } : profile);
      const errors = validateStudent(data);
      if (errors.length) throw badRequest(errors.join('\n'));

      const clash = await repo.findStudentByIdNumber(data.idNumber, client);
      if (student && clash && clash.id !== student.id) {
        throw badRequest('這個身分證字號已經被其他學生使用了。');
      }
      const before = clash || student;
      student = await repo.upsertStudentRow(
        clash ? clash.id : (student?.id ?? newId()), data, nowInTaipei(), client,
      );
      // 報名時順便改了生日：以前報過的活動，年齡跟著重算
      if (before && before.birthDate !== student.birthDate) {
        await repo.refreshAgesAtEvent({ studentId: student.id }, client);
      }
    }
    if (!student) throw badRequest('查不到報名者資料，請改用完整報名表。');

    if (await repo.hasRegistered(activity.id, student.id, client)) {
      throw conflict('你已經報名過這個活動了，不用重複報名。');
    }

    // 選天數報名：每一天各自看名額，滿了的那一天排候補
    const pick = activity.pickDays ? await pickDaysFor(activity, sessionIds, client) : null;
    if (pick) {
      const registration = {
        id: newId(),
        activityId: activity.id,
        studentId: student.id,
        answers,
        ageAtEvent: ageBucket(ageOn(student.birthDate, activity.eventDate)),
        note: '',
        registeredAt: nowInTaipei(),
        // 只要有一天是正取就算正取；全部候補才算候補
        status: pick.some((d) => d.status === 'confirmed') ? 'confirmed' : 'waitlist',
      };
      await repo.insertRegistration(registration, client);
      await repo.insertRegistrationDays(registration.id, pick, client);
      return {
        registration,
        student: decorateStudent(student),
        waitlisted: registration.status === 'waitlist',
        waitlistPosition: pick.find((d) => d.status === 'waitlist')?.position || 0,
        days: pick.map(({ sessionId, label, status, position }) => ({ sessionId, label, status, position })),
        ageMismatch: !checkAge(activity, student.birthDate).ok,
      };
    }

    // 名額滿了就排候補；候補也滿了（或這個活動不收候補）才擋下來。
    // 整段都在 advisory lock 裡，同時有很多人送出也不會超收。
    const capacity = Number(activity.capacity) || 0;
    const counts = await repo.countRegistrations(activity.id, client);
    const full = capacity > 0 && counts.confirmed >= capacity;

    let status = 'confirmed';
    let waitlistPosition = 0;
    if (full) {
      if (!activity.waitlistOpen) throw conflict('這個活動已經額滿了。');
      const waitCap = Number(activity.waitlistCapacity) || 0;
      if (waitCap > 0 && counts.waitlist >= waitCap) {
        throw conflict('這個活動已經額滿，候補名單也滿了。');
      }
      status = 'waitlist';
      waitlistPosition = counts.waitlist + 1;
    }

    const registration = {
      id: newId(),
      activityId: activity.id,
      studentId: student.id,
      answers,
      // 保留報名當下的年齡，之後學生長大了，歷史名冊上的年齡仍是正確的。
      ageAtEvent: ageBucket(ageOn(student.birthDate, activity.eventDate)),
      note: '',
      registeredAt: nowInTaipei(),
      status,
    };
    await repo.insertRegistration(registration, client);
    return {
      registration,
      student: decorateStudent(student),
      waitlisted: status === 'waitlist',
      waitlistPosition,
      // 年齡不符還是收，前台要把「原定年齡優先」講清楚
      ageMismatch: !checkAge(activity, student.birthDate).ok,
    };
  });

  // 撞期的提醒在鎖外面算 —— 佔用名額的那段要越短越好，
  // 而且提醒只是講給人看的，晚一點算也不影響誰報得到
  return {
    ...result,
    scheduleClashes: await clashesForStudent(result.student.id, activity),
  };
}

/**
 * 選天數報名：檢查勾的那幾天，決定每一天是正取還是候補。
 * 只要有一天收不了（額滿又不收候補、候補也滿了），整筆退回並講清楚是哪幾天 ——
 * 不要默默只報到其中幾天，少年會以為全部都報到了。
 * 活動只剩一天能報的話不用勾，直接報那一天。
 */
async function pickDaysFor(activity, sessionIds, client) {
  const days = dayInfo({ ...activity, dayStats: await dayStatsNow(activity, client) });
  const open = days.filter((d) => !d.past);
  if (!open.length) throw badRequest('這個活動的日期都已經過了。');
  const wanted = new Set((Array.isArray(sessionIds) ? sessionIds : []).map(String));
  const chosen = open.length === 1 ? open : open.filter((d) => wanted.has(d.sessionId));
  if (!chosen.length) throw badRequest('請勾選要參加哪幾天。');

  const capacity = Number(activity.capacity) || 0;
  const blocked = [];
  const result = chosen.map((d) => {
    if (!capacity || d.confirmed < capacity) return { ...d, status: 'confirmed', position: 0 };
    if (!d.acceptingWaitlist) { blocked.push(d.label); return null; }
    return { ...d, status: 'waitlist', position: d.waitlist + 1 };
  });
  if (blocked.length) {
    throw conflict(`這幾天已經額滿${activity.waitlistOpen === false ? '' : '（候補也滿了）'}：${blocked.join('、')}。`
      + '請把這幾天取消勾選再送出。');
  }
  return result;
}

/** 選天數報名：日期後面要標的狀態（正取不標）。 */
const DAY_SUFFIX = { waitlist: '（候補）', rejected: '（未錄取）' };

/** 在鎖裡重新數一次每一天的人數（activity 物件上的可能是舊的）。 */
async function dayStatsNow(activity, client) {
  const [sessions, counts] = await Promise.all([repo.sessionsOf(activity.id), repo.dayCounts(activity.id, client)]);
  return sessions.map((s) => ({
    sessionId: s.id, date: s.date, startTime: s.startTime, endTime: s.endTime,
    confirmed: counts.get(s.id)?.confirmed || 0, waitlist: counts.get(s.id)?.waitlist || 0,
  }));
}

/**
 * 這一筆的整體狀態跟著各天走：有一天正取就是正取，沒有正取但有候補就是候補，
 * 每一天都被勾不錄取就是不錄取。整筆已經是不錄取的不動。
 */
async function syncOverallStatus(registrationId, client) {
  const days = await repo.registrationDays(registrationId, client);
  if (!days.length) return;
  const reg = await repo.findRegistration(registrationId, client);
  if (!reg || reg.status === 'rejected') return;
  const status = days.some((d) => d.status === 'confirmed') ? 'confirmed'
    : days.some((d) => d.status === 'waitlist') ? 'waitlist' : 'rejected';
  if (status !== reg.status) await repo.setRegistrationStatus(registrationId, status, client);
}

/**
 * 選天數報名：某個人的「某一天」勾／取消不錄取。
 *
 * 勾不錄取：那一天不佔名額、不能簽到；他原本是那天的正取，那天候補第一位自動遞補。
 * 每一天都勾了，整筆就變成不錄取。
 * 取消不錄取：那天還有位子就回正取，滿了就排那天的候補。
 * 整筆勾了不錄取的人（右邊那個勾）不能一天一天調，要先取消整筆的。
 */
export async function setRegistrationDayRejected(id, sessionId, rejected) {
  const existing = await repo.findRegistration(id);
  if (!existing) throw notFound('找不到這筆報名紀錄。');

  return withLock(`activity:${existing.activityId}`, async (client) => {
    const activity = await repo.findActivityRow(existing.activityId, client);
    if (!activity?.pickDays) throw badRequest('這個活動不是選天數報名，請用右邊的「不錄取」。');
    const days = await repo.registrationDays(id, client);
    const day = days.find((d) => d.sessionId === sessionId);
    if (!day) throw notFound('這個人沒有報這一天。');
    const reg = await repo.findRegistration(id, client);
    if (reg.status === 'rejected' && days.some((d) => d.status !== 'rejected')) {
      throw badRequest('這個人整筆勾了「不錄取」，要先把右邊的不錄取取消，才能一天一天調整。');
    }

    let promoted = [];
    if (rejected) {
      if (day.status !== 'rejected') {
        await repo.setRegistrationDayStatus(id, sessionId, 'rejected', client);
        if (day.status === 'confirmed') promoted = await promoteDays(activity, [sessionId], client);
        await syncOverallStatus(id, client);
      }
    } else if (day.status === 'rejected') {
      const capacity = Number(activity.capacity) || 0;
      const c = (await repo.dayCounts(activity.id, client)).get(sessionId)?.confirmed || 0;
      await repo.setRegistrationDayStatus(id, sessionId, capacity > 0 && c >= capacity ? 'waitlist' : 'confirmed', client);
      // 原本每一天都不錄取（整筆變成不錄取）：先放回來，再照各天重算
      if (reg.status === 'rejected') await repo.setRegistrationStatus(id, 'waitlist', client);
      await syncOverallStatus(id, client);
    }
    const after = (await repo.registrationDays(id, client)).find((d) => d.sessionId === sessionId);
    return {
      dayStatus: after?.status || day.status,
      status: (await repo.findRegistration(id, client)).status,
      promoted: [...new Set(promoted)].join('、') || null,
    };
  });
}

/** 這幾天空出位子了：各自讓那一天的候補第一位遞補，回傳遞補上來的人。 */
async function promoteDays(activity, sessionIds, client) {
  const capacity = Number(activity.capacity) || 0;
  const promoted = [];
  if (!capacity) return promoted;
  for (const sessionId of sessionIds) {
    for (;;) {
      const counts = (await repo.dayCounts(activity.id, client)).get(sessionId) || { confirmed: 0 };
      if (counts.confirmed >= capacity) break;
      const next = await repo.firstWaitlistedForDay(sessionId, client);
      if (!next) break;
      await repo.setRegistrationDayStatus(next.id, sessionId, 'confirmed', client);
      await syncOverallStatus(next.id, client);
      promoted.push(next.name);
    }
  }
  return promoted;
}

/** 取消/刪除某一筆報名（學生主檔會保留）。 */
/**
 * 刪除一筆報名。
 *
 * 刪掉的如果是正取，就把候補名單第一位遞補上來 —— 不然 30 個名額
 * 會變成只有 29 個人來，候補在那邊等也等不到。
 * 整段包在同一個 activity 鎖裡，避免同時有兩個人取消時遞補到同一位。
 */
export async function deleteRegistration(id) {
  const existing = await repo.findRegistration(id);
  if (!existing) throw notFound('找不到這筆報名紀錄。');

  return withLock(`activity:${existing.activityId}`, async (client) => {
    const activity0 = await repo.findActivityRow(existing.activityId, client);
    if (activity0?.pickDays) {
      // 選天數報名：他正取的那幾天各自空出一個位子
      const freed = existing.status === 'rejected' ? []
        : (await repo.registrationDays(id, client)).filter((d) => d.status === 'confirmed').map((d) => d.sessionId);
      const result = await repo.deleteRegistrationRow(id);
      if (!result) throw notFound('找不到這筆報名紀錄。');
      const names = await promoteDays(activity0, freed, client);
      return { ...result, promoted: [...new Set(names)].join('、') || null };
    }
    const result = await repo.deleteRegistrationRow(id);
    if (!result) throw notFound('找不到這筆報名紀錄。');

    let promoted = null;
    // 候補與不錄取本來就沒佔名額，刪掉不會空出位子
    if (result.status === 'confirmed') {
      const activity = await repo.findActivityRow(result.activityId, client);
      const capacity = Number(activity?.capacity) || 0;
      const counts = await repo.countRegistrations(result.activityId, client);
      if (capacity > 0 && counts.confirmed < capacity) {
        const next = await repo.firstWaitlisted(result.activityId, client);
        if (next) {
          await repo.setRegistrationStatus(next.id, 'confirmed', client);
          promoted = next.name;
        }
      }
    }
    return { ...result, promoted };
  });
}

/**
 * 勾／取消「不錄取」。
 *
 * 報名人數常常多過名額，工作人員要的是「把不錄取的人挑掉」，
 * 所以這裡是勾一個人改一筆，不是整批重排。
 *
 * 勾起來之後那個人就不佔名額，也不能簽到，但報名紀錄留著 ——
 * 之後要查誰報過名、為什麼沒上，還找得到。
 * 名額因此空出來的話，候補第一位會自動遞補，跟刪掉報名時的規則一樣。
 *
 * 取消不錄取時，名額還有空位就回到正取，已經滿了就排到候補後面，
 * 不會把別人擠掉。
 */
export async function setRegistrationRejected(id, rejected) {
  const existing = await repo.findRegistration(id);
  if (!existing) throw notFound('找不到這筆報名紀錄。');

  return withLock(`activity:${existing.activityId}`, async (client) => {
    const activity = await repo.findActivityRow(existing.activityId, client);
    const capacity = Number(activity?.capacity) || 0;

    if (activity?.pickDays) {
      const days = await repo.registrationDays(id, client);
      if (rejected) {
        if (existing.status === 'rejected') return { status: 'rejected', promoted: null };
        await repo.setRegistrationStatus(id, 'rejected', client);
        const names = await promoteDays(activity, days.filter((d) => d.status === 'confirmed').map((d) => d.sessionId), client);
        return { status: 'rejected', promoted: [...new Set(names)].join('、') || null };
      }
      if (existing.status !== 'rejected') return { status: existing.status, promoted: null };
      // 取消不錄取：每一天各自看還有沒有位子，滿了就排那一天的候補
      // （個別勾了不錄取的那幾天維持不錄取）
      const counts = await repo.dayCounts(activity.id, client);
      for (const d of days.filter((x) => x.status !== 'rejected')) {
        const c = counts.get(d.sessionId)?.confirmed || 0;
        await repo.setRegistrationDayStatus(id, d.sessionId, capacity > 0 && c >= capacity ? 'waitlist' : 'confirmed', client);
      }
      await repo.setRegistrationStatus(id, 'waitlist', client);
      await syncOverallStatus(id, client);
      return { status: (await repo.findRegistration(id, client)).status, promoted: null };
    }

    if (rejected) {
      if (existing.status === 'rejected') return { status: 'rejected', promoted: null };
      await repo.setRegistrationStatus(id, 'rejected', client);
      let promoted = null;
      // 原本佔著名額的人被挑掉，空出來的位子讓候補遞補
      if (existing.status === 'confirmed') {
        const counts = await repo.countRegistrations(existing.activityId, client);
        if (capacity > 0 && counts.confirmed < capacity) {
          const next = await repo.firstWaitlisted(existing.activityId, client);
          if (next) {
            await repo.setRegistrationStatus(next.id, 'confirmed', client);
            promoted = next.name;
          }
        }
      }
      return { status: 'rejected', promoted };
    }

    if (existing.status !== 'rejected') return { status: existing.status, promoted: null };
    const counts = await repo.countRegistrations(existing.activityId, client);
    const full = capacity > 0 && counts.confirmed >= capacity;
    const status = full ? 'waitlist' : 'confirmed';
    await repo.setRegistrationStatus(id, status, client);
    return { status, promoted: null };
  });
}

/** 工作人員手動把某位候補改成正取（例如確定有人不來）。 */
export async function promoteRegistration(id) {
  const existing = await repo.findRegistration(id);
  if (!existing) throw notFound('找不到這筆報名紀錄。');
  const activity = await repo.findActivityRow(existing.activityId);
  if (activity?.pickDays) {
    // 選天數報名：他候補的那幾天全部改正取
    const days = await repo.registrationDays(id);
    const waiting = days.filter((d) => d.status === 'waitlist');
    if (!waiting.length) throw badRequest('這筆每一天都已經是正取了。');
    for (const d of waiting) await repo.setRegistrationDayStatus(id, d.sessionId, 'confirmed');
    await repo.setRegistrationStatus(id, 'confirmed');
    return { promoted: true };
  }
  if (existing.status !== 'waitlist') throw badRequest('這筆已經是正取了。');
  await repo.setRegistrationStatus(id, 'confirmed');
  return { promoted: true };
}

export async function setRegistrationNote(id, note) {
  const ok = await repo.setRegistrationNoteRow(id, String(note ?? '').trim());
  if (!ok) throw notFound('找不到這筆報名紀錄。');
  return { ok: true };
}

/** 把報名紀錄攤平成名冊/匯出用的一列資料。 */
/**
 * 報名名冊。正取排前面、候補排後面，各自從 1 開始編號 ——
 * 候補的人要能看懂自己是「候補第 2 位」，跟正取混在一起編號沒有意義。
 */
export async function buildRoster(activity) {
  const rows = await repo.rosterRows(activity.id);
  // 選天數報名：每個人報了哪幾天、各天是正取還是候補
  const dayMap = activity.pickDays ? await repo.activityRegistrationDays(activity.id) : new Map();
  // 撞到別的活動的少年要標出來，工作人員才知道要跟誰確認
  const clashes = await scheduleClashes(rows.map((r) => r.student_id), activity);
  let confirmedSeq = 0;
  let waitSeq = 0;
  let rejectedSeq = 0;
  return rows.map((row) => {
    const student = decorateStudent({
      id: row.student_id,
      ...row.profile,
      idNumber: row.id_number,
      name: row.name,
      birthDate: row.birth_date,
      createdAt: row.student_created_at,
    });
    const waitlisted = row.status === 'waitlist';
    const rejected = row.status === 'rejected';
    // 正取、候補、不錄取各自從 1 開始編號，混在一起編沒有意義
    let seq;
    if (rejected) { rejectedSeq += 1; seq = rejectedSeq; } else if (waitlisted) {
      waitSeq += 1; seq = waitSeq;
    } else { confirmedSeq += 1; seq = confirmedSeq; }
    return {
      seq,
      registrationId: row.id,
      studentId: row.student_id,
      status: row.status || 'confirmed',
      waitlisted,
      rejected,
      registeredAt: row.registered_at,
      activityTitle: activity.title,
      ageAtEvent: row.age_at_event,
      // 監護人資料（保險用）還缺哪幾格；報名時可以先不填，買保險前要補齊
      guardianMissing: guardianMissing(student),
      // 年齡符不符合是即時算的，不存下來 —— 之後改招收年齡，名單會跟著更新
      ageMismatch: !checkAge(activity, row.birth_date).ok,
      scheduleClashes: clashes.get(row.student_id) || [],
      days: (dayMap.get(row.id) || []).map((d) => ({ ...d, label: dayLabel(d.date) })),
      daysText: (dayMap.get(row.id) || []).map((d) => `${dayLabel(d.date)}${DAY_SUFFIX[d.status] || ''}`).join('、'),
      note: row.note || '',
      ...student,
      ...row.answers,
    };
  });
}

/**
 * 紙本簽到表要印的內容：每一堂（每一天）一張，是那一堂正取的人（照報名先後）。
 * 選天數報名的活動，每一天只列那天正取的人；候補、不錄取都不印。
 * 活動還沒建場次的話，就用活動日期、時間印一頁。
 */
export async function signinPages(activity) {
  const [roster, sessions] = await Promise.all([buildRoster(activity), repo.sessionsOf(activity.id)]);
  const confirmed = roster.filter((r) => r.status === 'confirmed');
  const namesFor = (sessionId) => (activity.pickDays
    ? roster.filter((r) => !r.rejected && r.days.some((d) => d.sessionId === sessionId && d.status === 'confirmed'))
    : confirmed).map((r) => r.name);
  if (!sessions.length) {
    const [startTime = '', endTime = ''] = String(activity.eventTime || '').split(/\s*[-~～－]\s*/);
    return [{ sessionId: '', title: activity.title, date: activity.eventDate, startTime, endTime, names: namesFor('') }];
  }
  return sessions.map((s) => ({
    sessionId: s.id, title: activity.title, date: s.date, startTime: s.startTime, endTime: s.endTime, names: namesFor(s.id),
  }));
}

/** 某位學生報名過哪些活動，後台點名字時會展開。 */
export async function studentHistory(studentId) {
  const rows = await repo.studentHistoryRows(studentId);
  return rows.map((row) => ({
    activityId: row.activity_id,
    activitySlug: row.slug,
    activityTitle: row.title,
    eventDate: row.event_date,
    isPast: isPast({ eventDate: row.event_date, endDate: row.end_date }),
    status: row.status || 'confirmed',
    registrationId: row.registration_id,
    registeredAt: row.registered_at,
  }));
}

/**
 * 少年自己查「我報名過哪些活動」。
 *
 * 這是公開的查詢，所以刻意只認姓名 + 身分證兩項，回傳的內容也只有
 * 活動本身與正取／候補狀態 —— 不回傳學校、地址、電話這些個人資料。
 * 兩項都對才給資料；對不上時一律回同一句話，不透露身分證存不存在。
 */
export async function myRegistrations({ name, idNumber }) {
  const cleanName = toHalfWidth(String(name || '')).replace(/\s+/g, '').trim();
  const id = normalizeIdNumber(idNumber);
  if (!cleanName || !id) throw badRequest('請輸入姓名與身分證字號。');

  const student = await repo.findStudentByIdNumber(id);
  const nameMatches = student
    && String(student.name).replace(/\s+/g, '') === cleanName;
  if (!nameMatches) return { found: false };

  const rows = await repo.studentHistoryRows(student.id);
  return {
    found: true,
    name: student.name,
    // 監護人資料（保險用）還沒填完的話，頁面上請他補（只回欄位名稱，不回資料本身）
    guardianMissing: guardianMissing(student),
    registrations: await Promise.all(rows.map(async (row) => ({
      // 選天數報名的活動：報了哪幾天（候補的那天標出來）。一般活動是空字串
      daysText: (await repo.registrationDays(row.registration_id))
        .map((d) => `${dayLabel(d.date)}${DAY_SUFFIX[d.status] || ''}`).join('、'),
      activityTitle: row.title,
      activitySlug: row.slug,
      eventDate: row.event_date,
      endDate: row.end_date || row.event_date,
      eventTime: row.event_time || '',
      location: row.location || '',
      registeredAt: row.registered_at,
      waitlisted: row.status === 'waitlist',
      // 沒錄取要讓少年自己查得到，不然他會以為有報到就直接來了
      rejected: row.status === 'rejected',
      waitlistPosition: Number(row.waitlist_position) || 0,
      isPast: isPast({ eventDate: row.event_date, endDate: row.end_date }),
    }))),
  };
}

export async function stats() {
  const [row, activities] = await Promise.all([repo.statsRow(), repo.allActivities()]);
  return {
    activityCount: Number(row.activities),
    upcomingCount: activities.filter((a) => !isPast(a)).length,
    pastCount: activities.filter((a) => isPast(a)).length,
    studentCount: Number(row.students),
    registrationCount: Number(row.registrations),
  };
}

export const hasRegistered = repo.hasRegistered;

// ---------------------------------------------------------------- 月報統計

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** 年齡的排序：11歲以下 → 12 → 13 … → 19歲以上，方便貼進政府的表格。 */
function ageOrder(key) {
  if (key === '11歲以下') return -1;
  if (key === '19歲以上') return 99;
  const n = Number(key);
  return Number.isFinite(n) ? n : 1000;
}

/**
 * 產出某個月份的統計：居住地區、年齡、身分別各自的人次。
 *
 * basis 決定「這個月」怎麼算：
 *   event（預設）—— 依活動舉辦的月份，也就是「本月辦了哪些活動、服務多少人次」
 *   registration —— 依報名送出的月份
 *
 * 可以再用活動分類（大分類／小分類／細分類）篩選。
 */
export async function monthlyReport(input = {}) {
  const month = String(input.month || '').trim();
  // 可以看一個月（2026-08）、一季（2026-Q3）或全年度（2026）
  if (month && !periodMonths(month)) throw badRequest('期間格式不正確（例：2026-08、2026-Q3、2026）。');

  // 預設看實際出席：政府月報要的是服務量，不是報名數。
  // 「依報名月份」拿掉了 —— 報名當下的月份跟服務發生的月份常常不同，
  // 對月報沒有意義，留著只會讓人選錯。
  const basis = input.basis === 'event' ? 'event' : 'attendance';
  const filter = {
    month,
    basis,
    programCategory: String(input.programCategory || '').trim(),
    serviceType: String(input.serviceType || '').trim(),
    subCategory: String(input.subCategory || '').trim(),
  };

  const [stats, months, subCategories, manual, manualMonths, profiles, sessionRows] = await Promise.all([
    repo.reportStats(filter),
    repo.reportMonths(basis),
    repo.usedSubCategories(),
    repo.manualCounts(filter),
    repo.manualCountMonths(),
    month ? repo.manualCountProfiles(month) : Promise.resolve([]),
    basis === 'attendance' ? repo.reportSessions(filter) : Promise.resolve([]),
  ]);

  /*
   * 補登的人次也要進三張分佈表。
   *
   * 補登的課沒有個別報名資料，系統算不出他們住哪、幾歲，所以居住地區與
   * 年齡是社工補登的時候順手填的（一個課程填一份，那時手上才有簽到單）。
   * 身分別不用填 —— 補登時已經分過一般生與原住民，直接換算。
   *
   * 兩邊合併時各自留下 counted／manual，畫面上才講得出哪些有簽到紀錄
   * 可查、哪些是人工補的。
   */
  const mergeInto = (rows, additions) => {
    const map = new Map(rows.map((r) => [r.key, {
      key: r.key, count: Number(r.count) || 0, counted: Number(r.count) || 0, manual: 0,
    }]));
    for (const [key, n] of additions) {
      if (!n) continue;
      const cur = map.get(key) || { key, count: 0, counted: 0, manual: 0 };
      cur.count += n;
      cur.manual += n;
      map.set(key, cur);
    }
    return [...map.values()];
  };
  const entriesOf = (kind) => profiles
    .filter((e) => e.kind === kind)
    .map((e) => [e.label, e.n]);

  const manualIdentity = manual.reduce((acc, m) => {
    acc.general += m.generalMale + m.generalFemale;
    acc.native += m.nativeMale + m.nativeFemale;
    return acc;
  }, { general: 0, native: 0 });

  stats.byDistrict = mergeInto(stats.byDistrict, entriesOf('district'));
  stats.byAge = mergeInto(stats.byAge, entriesOf('age'));
  stats.byIdentity = mergeInto(stats.byIdentity, [
    ['一般', manualIdentity.general],
    ['原住民', manualIdentity.native],
  ]);

  // 地區依新北市的既定順序排，年齡由小到大，這樣每個月的報表長得一樣
  const districtOrder = new Map(NTPC_DISTRICTS.map((d, i) => [d, i]));
  stats.byDistrict.sort((a, b) => (districtOrder.get(a.key) ?? 999) - (districtOrder.get(b.key) ?? 999));
  stats.byAge.sort((a, b) => ageOrder(a.key) - ageOrder(b.key));
  // 家庭型態：補登的人次沒有家庭資料，只算系統裡有的；順序固定，每個月的表長得一樣
  const familyOrder = ['雙親', '單親', '隔代教養', '（未填）'];
  stats.byFamily = mergeInto(stats.byFamily || [], [])
    .sort((a, b) => familyOrder.indexOf(a.key) - familyOrder.indexOf(b.key));

  // 系統算出來的與工作人員手動填的分開放，最後再加總 ——
  // 交出去的數字才講得清楚哪些有簽到紀錄可查、哪些是人工補的
  const counted = {
    registrations: Number(stats.totals.registrations) || 0,
    people: Number(stats.totals.people) || 0,
    activities: Number(stats.totals.activities) || 0,
    sessions: Number(stats.totals.sessions) || 0,
  };
  const manualTotals = manual.reduce((acc, m) => ({
    registrations: acc.registrations + m.headcount,
    people: acc.people + m.people,
    activities: acc.activities + 1,
    sessions: acc.sessions + m.sessions,
  }), { registrations: 0, people: 0, activities: 0, sessions: 0 });

  return {
    month,
    basis,
    filter,
    // 手動人次自己也會用到月份，兩邊的月份合起來才選得到
    months: [...new Set([...months, ...manualMonths])].sort().reverse(),
    subCategories,
    programCategories: PROGRAM_CATEGORIES,
    serviceTypes: SERVICE_TYPES,
    // 補登表單裡那兩塊（居住地區、年齡）的欄位定義，前後端共用同一份
    profileKinds: PROFILE_KINDS,
    totals: {
      // 出席基準時這個數字是「出席人次」，報名基準時是「報名人次」
      registrations: counted.registrations + manualTotals.registrations,
      people: counted.people + manualTotals.people,
      activities: counted.activities + manualTotals.activities,
      sessions: counted.sessions + manualTotals.sessions,
    },
    counted,
    manualTotals,
    manualCounts: manual,
    byDistrict: stats.byDistrict,
    byAge: stats.byAge,
    byIdentity: stats.byIdentity,
    byFamily: stats.byFamily,
    /*
     * 本期活動明細（出席基準）：一堂課一列，補登的也列進來 ——
     * 跟社會局月報的活動明細是同一份名單。補登的沒有日期就排最後。
     */
    sessions: basis !== 'attendance' ? [] : [
      ...sessionRows.map((r) => ({
        id: r.session_id,
        activityId: r.id,
        title: r.title,
        sessionTitle: r.session_title || '',
        date: r.session_date,
        startTime: r.start_time || '',
        endTime: r.end_time || '',
        no: Number(r.no) || 0,
        total: Number(r.total) || 0,
        programCategory: r.program_category || '',
        serviceType: r.service_type || '',
        subCategory: r.sub_category || '',
        count: Number(r.n) || 0,
        manual: false,
      })),
      ...manual.map((m) => ({
        id: m.id,
        title: m.title,
        date: m.date || '',
        programCategory: m.programCategory || '',
        serviceType: m.serviceType || '',
        subCategory: m.subCategory || '',
        count: m.headcount,
        manual: true,
      })),
    ].sort((a, b) => {
      if (!a.date !== !b.date) return a.date ? -1 : 1;
      return `${a.date} ${a.startTime || ''}`.localeCompare(`${b.date} ${b.startTime || ''}`);
    }),
    activities: stats.activities.map((a) => ({
      id: a.id,
      title: a.title,
      eventDate: a.event_date,
      endDate: a.end_date || a.event_date,
      programCategory: a.program_category || '',
      serviceType: a.service_type || '',
      subCategory: a.sub_category || '',
      registrationCount: Number(a.n) || 0,
    })),
  };
}

/**
 * 活動管理的「按月統計」。
 *
 * 以每一堂課的日期分月，而不是用活動日期 —— 跨月的連續性團體
 * （或整年開的團體）每個月都要看得到自己那幾堂，人次才算得對。
 *
 * 一個活動在幾個月有課，就會出現在那幾個月，每次只帶那個月的堂數與簽到。
 * 手動填入的人次也一併帶上，這樣這頁的數字跟月報對得起來。
 */
export async function activityMonths() {
  const [rows, peopleByMonth, list, manual] = await Promise.all([
    repo.sessionAttendanceRows(),
    repo.attendancePeopleByMonth(),
    listActivities('all', { includeUnlisted: true }),
    repo.manualCounts(),
  ]);

  const byId = new Map(list.map((a) => [a.id, a]));
  const months = new Map();
  const monthOf = (key) => {
    if (!months.has(key)) {
      months.set(key, {
        month: key,
        sessions: 0,
        attendance: 0,
        people: peopleByMonth.get(key) || 0,
        manualHeadcount: 0,
        manualPeople: 0,
        manualSessions: 0,
        manualCount: 0,
        manualEntries: [],
        byActivity: new Map(),
      });
    }
    return months.get(key);
  };

  for (const row of rows) {
    const activity = byId.get(row.activity_id);
    if (!activity) continue;
    const month = monthOf(row.month);
    month.sessions += 1;
    month.attendance += row.attendance;

    if (!month.byActivity.has(activity.id)) {
      month.byActivity.set(activity.id, {
        id: activity.id,
        title: activity.title,
        slug: activity.slug,
        eventDate: activity.eventDate,
        endDate: activity.endDate || activity.eventDate,
        sessionCount: activity.sessionCount,
        capacity: activity.capacity,
        registrationCount: activity.registrationCount,
        waitlistCount: activity.waitlistCount,
        programCategory: activity.programCategory || '',
        serviceType: activity.serviceType || '',
        subCategory: activity.subCategory || '',
        unlisted: activity.unlisted === true,
        isPast: activity.isPast,
        monthSessions: 0,
        monthAttendance: 0,
        monthDates: [],
      });
    }
    const item = month.byActivity.get(activity.id);
    item.monthSessions += 1;
    item.monthAttendance += row.attendance;
    item.monthDates.push(row.session_date);
  }

  for (const m of manual) {
    const month = monthOf(m.month);
    month.manualHeadcount += m.headcount;
    month.manualPeople += m.people;
    month.manualSessions += m.sessions;
    month.manualCount += 1;
    month.manualEntries.push({ id: m.id, title: m.title, headcount: m.headcount, people: m.people });
  }

  return [...months.values()]
    .map(({ byActivity, ...m }) => ({
      ...m,
      activityCount: byActivity.size,
      activities: [...byActivity.values()]
        .sort((a, b) => String(a.monthDates[0]).localeCompare(String(b.monthDates[0]))),
    }))
    .sort((a, b) => b.month.localeCompare(a.month));
}

// ---------------------------------------------------------------- 場次

const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

/**
 * 產生連續性課程的場次。
 * 例：水電課 7/1 到 8/31 的每週三 → 產出 9 個場次。
 *
 * pattern：daily（每一天）／weekly（每週）／biweekly（隔週）。
 * 舊的呼叫方式只給 weekdays（空陣列代表每一天），這裡照樣支援。
 */
export function generateSessionDates(startDate, endDate, weekdays = [], pattern = '') {
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate)) {
    throw badRequest('請填寫正確的起訖日期。');
  }
  if (endDate < startDate) throw badRequest('結束日期不能早於開始日期。');

  const list = Array.isArray(weekdays) ? weekdays : [];
  const mode = pattern || (list.length ? 'weekly' : 'daily');
  const dates = datesByPattern(startDate, endDate, mode, list);

  if (dates.length > MAX_SESSIONS) {
    throw badRequest(`場次太多了（超過 ${MAX_SESSIONS} 場），請確認日期是否填錯。`);
  }
  if (!dates.length) throw badRequest('這段期間內沒有符合的日期，請確認星期選對了。');
  return dates;
}

/** 檢查並整理一個場次的時間，沒填就沿用活動時間。 */
function cleanSessionTime(item, [defaultStart, defaultEnd]) {
  const startTime = String(item.startTime ?? '').trim();
  const endTime = String(item.endTime ?? '').trim();
  if (startTime && !TIME_RE.test(startTime)) throw badRequest(`開始時間格式不正確：${startTime}`);
  if (endTime && !TIME_RE.test(endTime)) throw badRequest(`結束時間格式不正確：${endTime}`);
  if (startTime && endTime && endTime <= startTime) {
    throw badRequest(`結束時間要晚於開始時間：${startTime}-${endTime}`);
  }
  // 這一堂完全沒填時間才套用活動時間；只填了開始時間就照他填的來
  if (!startTime && !endTime) return { startTime: defaultStart, endTime: defaultEnd };
  return { startTime, endTime };
}

/**
 * 決定這個活動要排哪些場次（日期，以及那一堂自己的時間）。
 *
 * 後台的日期挑選器會直接送一整串 sessions 過來（可以任意增減日期，
 * 也可以單獨改某一堂的時間），這是現在的主要做法。
 * sessionDates 是只有日期的簡寫；seriesEnd + weekdays 是舊版的規律排課。
 * 兩個都沒有就是單日活動。時間留白的場次一律沿用活動時間。
 */
function resolveSessionList(input, eventDate, eventTime) {
  const fallback = splitTimeRange(eventTime);
  // 呼叫的人只給了日期，那就別去動既有場次自己的時間 —— keepTime 是這個意思，
  // 新加的那幾堂沒有舊時間可留，才套用活動時間。
  const withDefaults = (dates) => dates.map((date) => ({
    date, startTime: fallback[0], endTime: fallback[1], title: '', keepTime: true,
  }));

  if (Array.isArray(input.sessions)) {
    const seen = new Set();
    const list = [];
    for (const item of input.sessions) {
      const date = String(item.date || '').trim();
      if (!DATE_RE.test(date)) throw badRequest(`上課日期格式不正確：${date || '(空白)'}`);
      const key = `${date} ${item.startTime || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({
        date, ...cleanSessionTime(item, fallback), title: String(item.title || '').trim(),
        // 這一堂自己的空間：沒給＝不動；null＝照活動的使用空間；陣列＝這一堂自己的（可以是空的）
        ...(item.venueIds === undefined ? {} : { venueIds: item.venueIds === null ? null : cleanVenueIds(item.venueIds) }),
      });
    }
    if (!list.length) throw badRequest('請至少選一個上課日期。');
    if (list.length > MAX_SESSIONS) {
      throw badRequest(`場次太多了（超過 ${MAX_SESSIONS} 場），請確認日期是否填錯。`);
    }
    return list.sort((a, b) => (a.date + a.startTime).localeCompare(b.date + b.startTime));
  }

  if (input.sessionDates !== undefined) {
    const dates = normalizeDates(input.sessionDates);
    if (!dates.length) throw badRequest('請至少選一個上課日期。');
    if (dates.length > MAX_SESSIONS) {
      throw badRequest(`場次太多了（超過 ${MAX_SESSIONS} 場），請確認日期是否填錯。`);
    }
    return withDefaults(dates);
  }
  if (input.seriesEnd) {
    const weekdays = Array.isArray(input.weekdays)
      ? input.weekdays
      : String(input.weekdays || '').split(',').filter(Boolean);
    return withDefaults(generateSessionDates(
      eventDate, String(input.seriesEnd).trim(), weekdays, input.seriesPattern || '',
    ));
  }
  return withDefaults([eventDate]);
}

export async function listSessions(activityId) {
  return repo.sessionsOf(activityId);
}

// ------------------------------------------------------------ 時段衝突

/** '09:00' → 540。沒填就回 null（＝整天）。 */
function minutesOf(time) {
  const value = String(time || '').trim();
  if (!TIME_RE.test(value)) return null;
  const [h, min] = value.split(':');
  return Number(h) * 60 + Number(min);
}

/**
 * 兩堂課撞不撞得到一起。
 *
 * 只有兩邊都填了完整時間才比得出「時間重疊」；
 * 有一邊沒填時間就當整天，同一天就算撞到 —— 寧可多提醒一次，
 * 也不要因為活動沒填時間就漏掉。
 */
function sessionsClash(a, b) {
  const aStart = minutesOf(a.startTime);
  const aEnd = minutesOf(a.endTime);
  const bStart = minutesOf(b.startTime);
  const bEnd = minutesOf(b.endTime);
  if (aStart === null || aEnd === null || bStart === null || bEnd === null) {
    return { clash: true, sameTime: false };
  }
  return { clash: aStart < bEnd && bStart < aEnd, sameTime: true };
}

/**
 * 這些少年在這個活動的上課日期，有沒有撞到自己報名的別的活動。
 *
 * 只看今天以後的場次 —— 已經過去的日期再提醒也來不及，只會變成雜訊。
 * 回傳 Map：學生代號 → 撞到的場次清單。
 */
export async function scheduleClashes(studentIds, activity) {
  const ids = [...new Set(studentIds.filter(Boolean))];
  if (!ids.length) return new Map();

  const today = todayInTaipei();
  const mine = (await repo.sessionsOf(activity.id)).filter((s) => s.date >= today);
  if (!mine.length) return new Map();

  const others = await repo.otherSessionRows(ids, activity.id, today);
  const byDate = new Map();
  for (const s of mine) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }

  const result = new Map();
  for (const row of others) {
    const sameDay = byDate.get(row.session_date);
    if (!sameDay) continue;
    for (const s of sameDay) {
      const { clash, sameTime } = sessionsClash(s, {
        startTime: row.start_time, endTime: row.end_time,
      });
      if (!clash) continue;
      if (!result.has(row.student_id)) result.set(row.student_id, []);
      const list = result.get(row.student_id);
      // 同一個活動的同一天只提醒一次
      if (list.some((c) => c.activityId === row.activity_id && c.date === row.session_date)) break;
      list.push({
        activityId: row.activity_id,
        title: row.title,
        slug: row.slug,
        status: row.status || 'confirmed',
        date: row.session_date,
        startTime: row.start_time || '',
        endTime: row.end_time || '',
        // 這一堂的時間（本活動），寫提醒時兩邊都要講
        mineStartTime: s.startTime || '',
        mineEndTime: s.endTime || '',
        sameTime,
      });
      break;
    }
  }
  return result;
}

/** 單一個少年的版本，報名前後的提醒用。 */
export async function clashesForStudent(studentId, activity) {
  if (!studentId || !activity) return [];
  const map = await scheduleClashes([studentId], activity);
  return map.get(studentId) || [];
}

/**
 * 把活動的場次調整成指定的清單（日期 + 那一堂的時間）。
 *
 * 日期沒變的場次原地更新，不重建 —— 場次代號一換，掛在上面的簽到紀錄
 * 就會跟著被刪掉，月報的出席人次會平白少一截。所以改時間也不會動到簽到。
 *
 * 要移除的那一天如果已經有人簽到，就擋下來請工作人員自己處理，
 * 不要默默把出席紀錄丟掉；這些數字是要交給政府的。
 */
export async function syncSessions(activityId, list) {
  if (!list.length) throw badRequest('活動至少要有一個上課日期。');

  const existing = await repo.sessionsOf(activityId);

  // 同一天可能不只一堂（早上一堂、下午一堂），所以照日期分組再一一對應
  const byDate = new Map();
  for (const s of existing) {
    if (!byDate.has(s.date)) byDate.set(s.date, []);
    byDate.get(s.date).push(s);
  }

  const row = (s) => ({
    date: s.date, startTime: s.startTime, endTime: s.endTime, title: s.title || '',
  });
  const updates = [];
  const adding = [];
  // 每一堂的空間（有給才動）。跟時間分開處理：只換空間不換時間也要存得到
  const venueSets = [];
  const used = new Set();
  for (const want of list) {
    const pool = byDate.get(want.date) || [];
    const match = pool.find((s) => !used.has(s.id));
    if (match) {
      used.add(match.id);
      if (want.venueIds !== undefined) venueSets.push([match.id, want.venueIds]);
      if (want.keepTime) continue;
      const changed = match.startTime !== want.startTime || match.endTime !== want.endTime
        || match.title !== (want.title || '');
      if (changed) updates.push({ id: match.id, ...row(want) });
    } else {
      const id = newId();
      adding.push({ id, activityId, ...row(want) });
      if (want.venueIds !== undefined) venueSets.push([id, want.venueIds]);
    }
  }

  const removing = existing.filter((s) => !used.has(s.id));
  const signed = removing.filter((s) => (s.attendanceCount || 0) > 0);
  if (signed.length) {
    const dates = signed.map((s) => `${s.date}（${s.attendanceCount} 人）`).join('、');
    throw conflict(
      `這些日期已經有人簽到，不能直接移除：${dates}。`
      + '請先到「簽到與出席」把那幾筆簽到紀錄移除，再回來調整日期。',
    );
  }

  // 先刪再改再加，免得改時間的過程中跟待刪的場次撞到同日同時段。
  // 這幾堂在行事曆上的事件也要一起收掉，不然日曆上會留著已經取消的課
  if (removing.length && calendar.isConfigured()) {
    try {
      await calendar.removeEvents(removing);
    } catch (err) {
      console.error('[行事曆] 移除場次的事件失敗：', err.message);
    }
  }
  for (const s of removing) await repo.deleteSession(s.id);
  for (const s of updates) await repo.updateSession(s.id, s);
  if (adding.length) await repo.insertSessions(adding);
  for (const [id, venueIds] of venueSets) await repo.setSessionVenues(id, venueIds);
  await repo.syncActivityDates(activityId);
  return repo.sessionsOf(activityId);
}

/**
 * 重新設定某個活動的所有場次。
 * 傳進來的清單就是最終結果，沒列到的場次會被刪掉。
 */
export async function replaceSessions(activityId, list) {
  const activity = await repo.findActivityRow(activityId);
  if (!activity) throw notFound('找不到這個活動。');
  await syncSessions(activityId, resolveSessionList(
    { sessions: list }, activity.eventDate, activity.eventTime,
  ));
  // 新加的那幾堂也要上行事曆（跟編輯活動一樣）
  await syncCalendar(activityId);
  return repo.sessionsOf(activityId);
}

/** 在既有場次之外再加幾場（不會動到原本的）。 */
export async function addSessions(activityId, list) {
  const existing = await repo.sessionsOf(activityId);
  return replaceSessions(activityId, [
    ...existing.map((s) => ({
      date: s.date, startTime: s.startTime, endTime: s.endTime, title: s.title,
    })),
    ...list,
  ]);
}

export async function removeSession(sessionId) {
  const session = await repo.findSession(sessionId);
  if (!session) throw notFound('找不到這個場次。');
  const remaining = await repo.sessionsOf(session.activityId);
  if (remaining.length <= 1) throw badRequest('活動至少要保留一個場次。');
  if (calendar.isConfigured()) {
    try {
      await calendar.removeEvents([session]);
    } catch (err) {
      console.error('[行事曆] 移除場次的事件失敗：', err.message);
    }
  }
  await repo.deleteSession(sessionId);
  await repo.syncActivityDates(session.activityId);
  return { deleted: session.date };
}

/** 幫活動補上場次摘要，前台與後台都會用到。 */
export function summariseSessions(sessions) {
  if (!sessions.length) return { count: 0, label: '' };
  const dates = sessions.map((s) => s.date).sort();
  const first = dates[0];
  const last = dates[dates.length - 1];
  if (sessions.length === 1) return { count: 1, first, last, label: '' };

  // 全部都在同一個星期幾的話，講「每週三」比列出九個日期好懂
  const weekdayNames = ['日', '一', '二', '三', '四', '五', '六'];
  const weekdays = [...new Set(dates.map(weekdayOf))];
  const weekly = weekdays.length === 1 ? `每週${weekdayNames[weekdays[0]]}` : '';
  return {
    count: sessions.length,
    first,
    last,
    label: `共 ${sessions.length} 堂${weekly ? `，${weekly}` : ''}`,
  };
}

// ---------------------------------------------------------------- 行事曆

/** 那個月的第一天與最後一天。 */
function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [`${month}-01`, `${month}-${String(last).padStart(2, '0')}`];
}

/**
 * 一個月的行事曆。
 *
 * 以「場次」為單位而不是「活動」—— 連續性課程的每一堂都要各自出現在
 * 自己那天的格子裡，不然行事曆上只看得到開課那一天。
 * 封閉式團體（不對外公開）不會出現。
 */
export async function calendarMonth(month) {
  const target = MONTH_RE.test(String(month || '')) ? month : todayInTaipei().slice(0, 7);
  const [from, to] = monthRange(target);
  const rows = await repo.sessionsBetween(from, to);
  const today = todayInTaipei();

  const days = new Map();
  for (const s of rows) {
    if (s.unlisted) continue;
    const activity = {
      closed: s.closed,
      registrationDeadline: s.registrationDeadline,
      eventDate: s.eventDate,
      endDate: s.endDate,
    };
    const isFull = s.capacity > 0 && s.registrationCount >= s.capacity;
    if (!days.has(s.date)) days.set(s.date, []);
    days.get(s.date).push({
      slug: s.slug,
      title: s.activityTitle,
      sessionTitle: s.title || '',
      startTime: s.startTime || '',
      endTime: s.endTime || '',
      isPast: s.date < today,
      // 額滿與否照舊要講，但不寫人數 —— 前台一律不透露已報名幾人
      isFull,
      isOpen: isOpenForRegistration(activity) && !isFull,
    });
  }

  return {
    month: target,
    today,
    days: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, items]) => ({ date, items })),
  };
}

// ---------------------------------------------------------------- 簽到

/** 今天有課的場次，簽到頁用這個列出可以選的課程。 */
export async function sessionsForCheckin(date) {
  const day = DATE_RE.test(String(date || '')) ? date : todayInTaipei();
  const sessions = await repo.sessionsOnDate(day);
  return { date: day, sessions };
}

/**
 * 某一堂課現在簽到的情況，簽到頁自己就看得到。
 *
 * 分兩種：
 *   一般人（掃 QR 進來的少年）只拿得到數字 —— 幾個人報名、幾個人簽到了。
 *   工作人員（這台手機登入過後台）才拿得到名字，才知道還缺誰。
 *
 * 名單不對所有人公開是刻意的：簽到的網址是印在現場的固定 QR，
 * 誰都掃得到，把整份報名名單攤開等於把少年的名字公開出去，
 * 跟報名表上的個資聲明說好的用途也不一樣。
 */
export async function checkinStatus(sessionId, { withNames = false } = {}) {
  const session = await repo.findSession(sessionId);
  if (!session) throw notFound('找不到這個場次，請確認選的課程正確。');

  const [activity, rows, allRows] = await Promise.all([
    repo.findActivityRow(session.activityId),
    repo.attendanceRows(sessionId),
    repo.rosterRows(session.activityId),
  ]);
  // 不錄取的人不列進「應到」，不然現場會一直以為還少幾個人沒來
  let roster = allRows.filter((r) => r.status !== 'rejected');
  // 選天數報名：只算這一天正取的人（沒報這天、這天候補或這天不錄取的都不是「應到」）
  if (activity?.pickDays) {
    const dayMap = await repo.activityRegistrationDays(activity.id);
    roster = roster.filter((r) => (dayMap.get(r.id) || [])
      .some((d) => d.sessionId === sessionId && d.status === 'confirmed'));
  }

  const signedIn = new Set(rows.map((r) => r.student_id));
  const registered = new Set(roster.map((r) => r.student_id));
  const pending = roster.filter((r) => !signedIn.has(r.student_id));
  // 沒報名卻來簽到的（現場臨時加入）：有來就算服務量，但要讓工作人員看得到
  const walkIns = rows.filter((r) => !registered.has(r.student_id));

  const status = {
    sessionId: session.id,
    activityTitle: activity ? activity.title : '',
    date: session.date,
    startTime: session.startTime || '',
    endTime: session.endTime || '',
    registeredCount: roster.length,
    signedInCount: rows.length,
    pendingCount: pending.length,
    walkInCount: walkIns.length,
    staff: Boolean(withNames),
  };
  if (!withNames) return status;

  return {
    ...status,
    signedIn: rows.map((r) => ({
      name: r.name,
      checkedInAt: r.checked_in_at,
      registered: registered.has(r.student_id),
    })),
    pending: pending.map((r) => ({
      name: r.name,
      waitlisted: r.status === 'waitlist',
    })),
  };
}

/**
 * 找出「這個名字是哪一位少年」。
 *
 * 簽到現場只問姓名，所以同名的處理要想清楚：
 *   1. 沒人叫這個名字 → 直接告訴他查不到。
 *   2. 只有一位 → 就是他，不用再問。
 *   3. 好幾位同名 → 先看誰報名了這個活動，多半就分出來了。
 *   4. 還是分不出來 → 才多問一次出生年月日（後台代簽也可以用身分證字號）。
 *
 * 第 4 種情況很少見，不必為了它讓所有人都多填一個欄位。
 */
async function resolveStudentForCheckin({ activityId, name, birthDate, idNumber }) {
  let candidates = await repo.findStudentsByName(name);
  if (!candidates.length) {
    throw badRequest(
      `查不到「${name}」的資料。請確認姓名有沒有打錯，`
      + '或是你還沒報名過培力園的活動（第一次來請先完成報名，或找現場社工幫忙）。',
    );
  }
  if (candidates.length === 1) return { student: candidates[0] };

  const registered = [];
  for (const s of candidates) {
    if (await repo.hasRegistered(activityId, s.id)) registered.push(s);
  }
  if (registered.length === 1) return { student: registered[0] };
  if (registered.length > 1) candidates = registered;

  const wantedId = normalizeIdNumber(idNumber);
  if (wantedId) candidates = candidates.filter((s) => s.idNumber === wantedId);

  const birth = normalizeBirthDate(birthDate);
  if (birth) candidates = candidates.filter((s) => s.birthDate === birth);

  if (candidates.length === 1) return { student: candidates[0] };
  if (!birth && !wantedId) {
    return {
      needsBirthDate: true,
      message: `有 ${candidates.length} 位少年都叫「${name}」，`
        + '請再填一次出生年月日，確認是哪一位。',
    };
  }
  throw badRequest('姓名與出生年月日對不起來，請再確認一次，或找現場社工協助。');
}

/**
 * 簽到。
 *
 * 現場只問兩件事：參加哪一堂課、你叫什麼名字。少年一手拿手機一手排隊，
 * 欄位愈少愈好，所以不再要求身分證字號。
 *
 * 沒報名的人也能簽到 —— 現場常有臨時來的少年，這些人要算進出席人次，
 * 但會標記成「未報名」讓工作人員知道。
 */
export async function checkIn({ sessionId, studentId, name, birthDate, idNumber, method = 'qr' }) {
  const session = await repo.findSession(sessionId);
  if (!session) throw notFound('找不到這個場次，請確認選的課程正確。');

  let student;
  if (studentId) {
    // 後台在名單上直接點某個人補簽到 —— 已經知道是誰了，不用再查名字
    student = await repo.findStudentById(studentId);
    if (!student) throw notFound('找不到這位少年的資料。');
  } else {
    const cleanName = toHalfWidth(String(name || '')).replace(/\s+/g, ' ').trim();
    if (!cleanName) throw badRequest('請輸入你的姓名。');

    const resolved = await resolveStudentForCheckin({
      activityId: session.activityId, name: cleanName, birthDate, idNumber,
    });
    // 同名太多、需要再問生日時先原路返回，前台會多顯示一個欄位
    if (resolved.needsBirthDate) return resolved;
    student = resolved.student;
  }

  if (await repo.hasAttended(session.id, student.id)) {
    throw conflict(`${student.name} 這一堂已經簽到過了。`);
  }

  const registrationStatus = await repo.registrationStatusOf(session.activityId, student.id);
  // 沒被錄取的人不能自己簽到 —— 名額控管的意義就在這裡。
  // 真的要讓他參加，工作人員在名單上取消「不錄取」就好。
  if (registrationStatus === 'rejected') {
    throw badRequest(
      `${student.name} 這次沒有錄取這個活動，沒辦法簽到，請找現場社工確認。`,
    );
  }
  const wasRegistered = registrationStatus !== null;
  const activity = await repo.findActivityRow(session.activityId);
  // 選天數報名：這一天被勾了不錄取，一樣不能自己簽到
  if (activity?.pickDays && wasRegistered) {
    const regId = await repo.registrationIdOf(session.activityId, student.id);
    const day = regId ? (await repo.registrationDays(regId)).find((d) => d.sessionId === session.id) : null;
    if (day?.status === 'rejected') {
      throw badRequest(`${student.name} 這一天沒有錄取，沒辦法簽到，請找現場社工確認。`);
    }
  }

  await repo.insertAttendance({
    id: newId(),
    sessionId: session.id,
    studentId: student.id,
    checkedInAt: nowInTaipei(),
    method,
    wasRegistered,
  });

  return {
    studentName: student.name,
    activityTitle: activity ? activity.title : '',
    // 簽完之後前台要用這個再查一次這堂課的簽到情況
    sessionId: session.id,
    sessionDate: session.date,
    sessionTitle: session.title,
    wasRegistered,
  };
}

export async function removeAttendance(id) {
  const result = await repo.deleteAttendance(id);
  if (!result) throw notFound('找不到這筆簽到紀錄。');
  return result;
}

/** 某一場的簽到名單。 */
/**
 * 某一場的簽到名單，外加「報名了但還沒簽到」的人。
 *
 * 有了 pending，補簽到就不用一個一個打名字：現場忘了掃碼、
 * 或是拿著紙本簽到表回來補登時，直接在名單上按一下就好。
 */
export async function sessionAttendance(sessionId) {
  const session = await repo.findSession(sessionId);
  if (!session) throw notFound('找不到這個場次。');
  const activity = await repo.findActivityRow(session.activityId);
  const rows = await repo.attendanceRows(sessionId);

  const signedIn = new Set(rows.map((r) => r.student_id));
  const roster = activity ? await buildRoster(decorateActivity(activity)) : [];
  const pending = roster
    .filter((r) => !signedIn.has(r.studentId))
    .map((r) => ({
      studentId: r.studentId,
      name: r.name,
      district: r.district || '',
      school: r.school || '',
      waitlisted: Boolean(r.waitlisted),
    }));

  return {
    session,
    activity: activity ? decorateActivity(activity) : null,
    pending,
    attendees: rows.map((r) => ({
      attendanceId: r.id,
      studentId: r.student_id,
      name: r.name,
      idNumber: r.id_number,
      district: r.profile?.district || '',
      school: r.profile?.school || '',
      mobile: r.profile?.mobile || '',
      checkedInAt: r.checked_in_at,
      method: r.method,
      wasRegistered: r.was_registered,
    })),
  };
}

/**
 * 出席總覽：報名者 × 各場次的出席狀況，加上臨時來的人。
 * 工作人員一眼看出誰缺席、誰全勤。
 */
export async function attendanceOverview(activityId) {
  const activity = await repo.findActivityRow(activityId);
  if (!activity) throw notFound('找不到這個活動。');

  const [sessions, roster, marks, walkIns, raw] = await Promise.all([
    repo.sessionsOf(activityId),
    buildRoster(decorateActivity(activity)),
    repo.attendanceMatrix(activityId),
    repo.walkInStudents(activityId),
    repo.activityAttendanceBreakdown(activityId),
  ]);

  const attended = new Map();
  for (const m of marks) {
    if (!attended.has(m.student_id)) attended.set(m.student_id, new Set());
    attended.get(m.student_id).add(m.session_id);
  }

  const toRow = (studentId, name, extra) => {
    const mine = attended.get(studentId) || new Set();
    return {
      studentId,
      name,
      ...extra,
      attended: sessions.map((s) => mine.has(s.id)),
      attendedCount: sessions.filter((s) => mine.has(s.id)).length,
    };
  };

  return {
    activity: decorateActivity(activity),
    sessions,
    breakdown: attendanceBreakdown(raw),
    rows: [
      ...roster.map((r) => toRow(r.studentId, r.name, {
        idNumber: r.idNumber, district: r.district, school: r.school, registered: true,
      })),
      ...walkIns.map((w) => toRow(w.id, w.name, {
        idNumber: w.id_number,
        district: w.profile?.district || '',
        school: w.profile?.school || '',
        registered: false,
      })),
    ],
  };
}

/**
 * 把活動的出席分佈整理成「全部」與「每個月」兩種，各自照固定順序排
 * （地區照新北市的順序、年齡由小到大、身分別一般→原住民→新住民），
 * 每個活動、每個月份的表長得一樣，好對照。
 */
function attendanceBreakdown(raw) {
  const months = [...new Set(Object.values(raw).flat().map((r) => r.month))].sort();
  const districtOrder = new Map(NTPC_DISTRICTS.map((d, i) => [d, i]));
  const identityOrder = ['一般', '原住民', '新住民'];
  const genderOrder = ['男', '女'];
  const orderOf = {
    district: (k) => districtOrder.get(k) ?? 999,
    age: (k) => ageOrder(k),
    identity: (k) => (identityOrder.includes(k) ? identityOrder.indexOf(k) : 99),
    gender: (k) => (genderOrder.includes(k) ? genderOrder.indexOf(k) : 99),
  };
  // period：'' 全部；2026-10 一個月；2026-Q4 一季；2026 全年度
  const pick = (dim, period) => {
    const inPeriod = period ? new Set(periodMonths(period)) : null;
    const map = new Map();
    for (const r of raw[dim] || []) {
      if (inPeriod && !inPeriod.has(r.month)) continue;
      const cur = map.get(r.key) || { key: r.key, count: 0 };
      cur.count += r.count;
      map.set(r.key, cur);
    }
    return [...map.values()].sort((a, b) => orderOf[dim](a.key) - orderOf[dim](b.key) || a.key.localeCompare(b.key));
  };
  const build = (period) => Object.fromEntries(Object.keys(orderOf).map((dim) => [dim, pick(dim, period)]));
  const quarters = [...new Set(months.map((m) => `${m.slice(0, 4)}-Q${Math.ceil(Number(m.slice(5)) / 3)}`))];
  const years = [...new Set(months.map((m) => m.slice(0, 4)))];
  return {
    months,
    quarters,
    years,
    all: build(''),
    byMonth: Object.fromEntries(months.map((m) => [m, build(m)])),
    byQuarter: Object.fromEntries(quarters.map((q) => [q, build(q)])),
    byYear: Object.fromEntries(years.map((y) => [y, build(y)])),
  };
}

// ---------------------------------------------------------------- 前後測

/**
 * 題型。
 *
 * scale 是前後測的主力 —— 1 到 5 分，前後相減就知道進步幾分。
 * 其餘三種是輔助：單選看分佈、複選看勾了哪些、開放式問答留質性的話。
 */
export const QUESTION_TYPES = ['scale', 'single', 'multi', 'text'];
export const QUESTION_TYPE_LABELS = {
  scale: '1-5 分量表',
  single: '單選',
  multi: '複選',
  // 原本叫「簡答」，社工找不到「開放式問答」在哪 —— 照他們的說法改
  text: '開放式問答',
};
/** 量表的固定選項。全園統一，前後測與跨活動才比得起來。 */
export const SCALE_LABELS = ['非常不同意', '不同意', '普通', '同意', '非常同意'];

const PHASES = ['pre', 'post'];

function cleanQuestionInput(input) {
  const text = String(input.text ?? '').trim();
  const type = String(input.type ?? 'scale').trim();
  if (!QUESTION_TYPES.includes(type)) throw badRequest('題型不正確。');
  const options = toArray(input.options).map((o) => String(o).trim()).filter(Boolean);
  if ((type === 'single' || type === 'multi') && options.length < 2) {
    throw badRequest('單選與複選至少要有兩個選項。');
  }
  return {
    text,
    type,
    // 量表與開放式問答不需要選項，存空的免得改題型之後留下用不到的舊選項
    options: type === 'single' || type === 'multi' ? options : [],
    category: String(input.category ?? '').trim(),
    archived: Boolean(input.archived),
    sortOrder: Number.isFinite(Number(input.sortOrder)) ? Math.floor(Number(input.sortOrder)) : 0,
  };
}

export async function listQuestions() {
  return repo.allQuestions();
}

export async function createQuestion(input) {
  const data = cleanQuestionInput(input);
  if (!data.text) throw badRequest('請填寫題目。');
  return repo.insertQuestion({ ...data, id: newId(), createdAt: nowInTaipei() });
}

export async function updateQuestion(id, input) {
  const existing = await repo.findQuestion(id);
  if (!existing) throw notFound('找不到這一題。');
  const data = cleanQuestionInput({ ...existing, ...input });
  if (!data.text) throw badRequest('題目不能空白。');
  return repo.updateQuestionRow(id, data);
}

/**
 * 刪題目。
 *
 * 已經被活動用過的題目不刪 —— 舊活動的作答是照題目代號存的，
 * 題目一刪，那些數字就再也對不回是在問什麼。改成請工作人員「停用」，
 * 停用之後挑題時看不到，但歷史資料還讀得出來。
 */
export async function deleteQuestion(id) {
  const existing = await repo.findQuestion(id);
  if (!existing) throw notFound('找不到這一題。');
  const used = await repo.questionUsage(id);
  if (used > 0) {
    throw conflict(
      `這一題已經有 ${used} 個活動用過，不能刪除（刪了那些活動的作答就對不回題目）。`
      + '請改成「停用」，之後挑題時就不會出現了。',
    );
  }
  await repo.deleteQuestionRow(id);
  return { deleted: existing.text };
}

export async function listActivityQuestions(activityId) {
  return repo.questionsOfActivity(activityId);
}

/**
 * 設定這個活動要用哪幾題。
 *
 * 傳進來的清單就是最終結果，順序照陣列本身。
 * phase 決定這一題出現在前測、後測、還是兩邊都問 ——
 * 要比較前後差異的題目一定要選 both，只出現一邊的題目沒得比。
 */
export async function setActivityQuestions(activityId, list) {
  const activity = await repo.findActivityRow(activityId);
  if (!activity) throw notFound('找不到這個活動。');

  const picks = [];
  const seen = new Set();
  for (const [i, item] of toArray(list).entries()) {
    const questionId = String(item.questionId ?? item.id ?? '').trim();
    if (!questionId || seen.has(questionId)) continue;
    const question = await repo.findQuestion(questionId);
    if (!question) throw badRequest('挑到了不存在的題目，請重新整理後再試一次。');
    const phase = ['pre', 'post', 'both'].includes(item.phase) ? item.phase : 'both';
    seen.add(questionId);
    picks.push({ id: newId(), questionId, phase, sortOrder: i });
  }
  return repo.replaceActivityQuestions(activity.id, picks);
}

/** 這一份（前測或後測）要問哪幾題。 */
function questionsForPhase(questions, phase) {
  return questions.filter((q) => q.phase === 'both' || q.phase === phase);
}

/**
 * 前台要填的那份問卷。
 * 沒挑題、或那一份沒開放時，前台要看得到明確的原因，不要只是一片空白。
 */
/**
 * 選天數報名、而且不只一天的活動，後測是「一天一份」：那天有來的人填那天的。
 * 回傳那幾天（沒有就回 null，代表後測照舊一人一份）。
 */
async function perDayPostSessions(activity, phase) {
  if (phase !== 'post' || !activity.pickDays) return null;
  const sessions = await repo.sessionsOf(activity.id);
  return sessions.length > 1 ? sessions : null;
}

/** 預設選哪一天：今天有課就今天，不然最近過去的那一天，都沒有就第一天。 */
function defaultSessionId(sessions, today = todayInTaipei()) {
  const todays = sessions.find((ss) => ss.date === today);
  if (todays) return todays.id;
  const past = sessions.filter((ss) => ss.date < today);
  return (past[past.length - 1] || sessions[0]).id;
}

export async function surveyForm(slugOrId, phase) {
  if (!PHASES.includes(phase)) throw notFound('找不到這份問卷。');
  const activity = await repo.findActivityRow(slugOrId);
  if (!activity) throw notFound('找不到這個活動。');

  const all = await repo.questionsOfActivity(activity.id);
  const questions = questionsForPhase(all, phase);
  const open = phase === 'pre' ? activity.preSurveyOpen : activity.postSurveyOpen;
  const days = await perDayPostSessions(activity, phase);
  return {
    activity: { title: activity.title, slug: activity.slug, eventDate: activity.eventDate },
    phase,
    // 選天數報名的後測：要先選「你參加的是哪一天」
    days: days ? days.map((ss) => ({ sessionId: ss.id, label: dayLabel(ss.date), date: ss.date })) : null,
    defaultDay: days ? defaultSessionId(days) : '',
    // 沒報名過的人也可以填（姓名欄的說明要跟著改）
    guests: activity.surveyGuests === true,
    open: open === true && questions.length > 0,
    hasQuestions: questions.length > 0,
    scaleLabels: SCALE_LABELS,
    questions: questions.map((q) => ({
      id: q.id, text: q.text, type: q.type, options: q.options, category: q.category,
    })),
  };
}

/*
 * 單選、複選的「其他」：選項是「其他」開頭的（其他、其他（請填寫）、其它⋯），
 * 少年可以自己寫，送上來是「其他：自己寫的字」。前台的規則一樣（survey.js）。
 */
const isOtherOption = (opt) => /^其[他它]/.test(String(opt).trim());
const otherBase = (opt) => String(opt).trim().replace(/\s*[（(][^）)]*[）)]\s*$/, '').replace(/[:：]\s*$/, '') || '其他';

/** 這個答案是不是這一題的選項（含「其他：自己寫的字」） */
function validChoice(q, value) {
  if (q.options.includes(value)) return true;
  return q.options.some((opt) => {
    if (!isOtherOption(opt)) return false;
    const head = `${otherBase(opt)}：`;
    return value.startsWith(head) && value.length > head.length && value.length <= head.length + 100;
  });
}

/** 把送上來的答案照題型整理乾淨，順便擋掉不是這份問卷的題目。 */
function cleanAnswers(questions, raw) {
  const out = {};
  const missing = [];
  for (const q of questions) {
    const value = raw?.[q.id];
    if (q.type === 'multi') {
      const picked = toArray(value).map((v) => String(v).replace(/\s+/g, ' ').trim())
        .filter((v) => validChoice(q, v));
      if (!picked.length) missing.push(q.text);
      else out[q.id] = picked;
      continue;
    }
    if (q.type === 'scale') {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 1 || n > 5) missing.push(q.text);
      else out[q.id] = Math.round(n);
      continue;
    }
    const text = q.type === 'single' ? String(value ?? '').replace(/\s+/g, ' ').trim() : String(value ?? '').trim();
    if (!text) missing.push(q.text);
    else if (q.type === 'single' && !validChoice(q, text)) missing.push(q.text);
    else out[q.id] = text;
  }
  return { answers: out, missing };
}

/**
 * 送出一份前測或後測。
 *
 * 認人的方式跟簽到一樣：只問姓名，同名的人太多才追問生日。
 * 現場一群少年排隊填，欄位愈少愈好。
 */
export async function submitSurvey({ slugOrId, phase, name, birthDate, idNumber, answers, sessionId = '' }) {
  if (!PHASES.includes(phase)) throw notFound('找不到這份問卷。');
  const activity = await repo.findActivityRow(slugOrId);
  if (!activity) throw notFound('找不到這個活動。');

  const open = phase === 'pre' ? activity.preSurveyOpen : activity.postSurveyOpen;
  if (!open) throw badRequest(`這個活動的${phase === 'pre' ? '前' : '後'}測目前沒有開放填寫。`);

  const all = await repo.questionsOfActivity(activity.id);
  const questions = questionsForPhase(all, phase);
  if (!questions.length) throw badRequest('這份問卷還沒有題目。');

  const cleanName = toHalfWidth(String(name || '')).replace(/\s+/g, ' ').trim();
  if (!cleanName) throw badRequest('請輸入你的姓名。');
  let resolved;
  try {
    resolved = await resolveStudentForCheckin({
      activityId: activity.id, name: cleanName, birthDate, idNumber,
    });
  } catch (err) {
    // 系統查不到這個名字：活動有開放「沒報名過的人也可以填」就照姓名收下
    if (!activity.surveyGuests || (await repo.findStudentsByName(cleanName)).length) throw err;
    resolved = { guest: true, student: { id: null, name: cleanName } };
  }
  if (resolved.needsBirthDate) return resolved;

  const { answers: clean, missing } = cleanAnswers(questions, answers);
  if (missing.length) {
    throw badRequest(`還有題目沒有作答：${missing.slice(0, 3).join('、')}${missing.length > 3 ? '…' : ''}`);
  }

  // 選天數報名的後測：一天一份，要說是哪一天的
  const days = await perDayPostSessions(activity, phase);
  let day = null;
  if (days) {
    day = days.find((ss) => ss.id === String(sessionId || ''));
    if (!day) throw badRequest('請選你參加的是哪一天。');
  }

  const existing = resolved.guest
    ? await repo.findGuestResponse(activity.id, cleanName, phase, day?.id || '')
    : await repo.findResponse(activity.id, resolved.student.id, phase, day?.id || '');
  await repo.upsertResponse({
    id: existing?.id || newId(),
    activityId: activity.id,
    studentId: resolved.student.id,
    guestName: resolved.guest ? cleanName : '',
    phase,
    sessionId: day?.id || '',
    answers: clean,
    submittedAt: nowInTaipei(),
  });
  return {
    ok: true,
    studentName: resolved.student.name,
    activityTitle: activity.title,
    phase,
    dayLabel: day ? dayLabel(day.date) : '',
    // 重填會覆蓋，前台要講清楚，不然少年會以為自己交了兩份
    replaced: Boolean(existing),
  };
}

/**
 * 後台的前後測結果。
 *
 * 兩件事要一起看：
 *   1. 每個人自己的前 → 後（誰進步了、誰退步了）
 *   2. 每一題全班的平均前 → 後（這門課整體有沒有效）
 * 平均只算量表題，而且只算「前後測都有填」的人 ——
 * 只填了一邊的人算進去，平均會被沒填的那一邊拉歪。
 */
export async function surveyResults(slugOrId) {
  const activity = await repo.findActivityRow(slugOrId);
  if (!activity) throw notFound('找不到這個活動。');

  const [questions, responses, roster, days] = await Promise.all([
    repo.questionsOfActivity(activity.id),
    repo.responsesOfActivity(activity.id),
    repo.surveyRoster(activity.id),
    perDayPostSessions(activity, 'post'),
  ]);

  // 選天數報名：一個人可能有好幾份後測（一天一份）。前後對照用最後填的那一份
  const byStudent = new Map();
  for (const r of responses) {
    if (!byStudent.has(r.studentId)) {
      byStudent.set(r.studentId, { studentId: r.studentId, name: r.name, guest: r.guest, pre: null, post: null, posts: [] });
    }
    const p = byStudent.get(r.studentId);
    if (r.phase === 'post') {
      p.posts.push(r);
      if (!p.post || String(r.submittedAt) > String(p.post.submittedAt)) p.post = r;
    } else p[r.phase] = r;
  }
  const people = [...byStudent.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  const bothCount = people.filter((p) => p.pre && p.post).length;

  const scaleQuestions = questions.filter((q) => q.type === 'scale' && q.phase === 'both');
  const stats = scaleQuestions.map((q) => {
    // 只有前後都填的人才進平均，不然等於拿兩群不同的人相比
    const pairs = people
      .filter((p) => p.pre && p.post)
      .map((p) => [Number(p.pre.answers[q.id]), Number(p.post.answers[q.id])])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
    const avg = (list) => (list.length
      ? Math.round((list.reduce((s, n) => s + n, 0) / list.length) * 100) / 100 : null);
    const pre = avg(pairs.map(([a]) => a));
    const post = avg(pairs.map(([, b]) => b));
    return {
      questionId: q.id,
      text: q.text,
      category: q.category,
      n: pairs.length,
      pre,
      post,
      diff: pre === null || post === null ? null : Math.round((post - pre) * 100) / 100,
      improved: pairs.filter(([a, b]) => b > a).length,
      same: pairs.filter(([a, b]) => b === a).length,
      dropped: pairs.filter(([a, b]) => b < a).length,
    };
  });

  return {
    activity: {
      id: activity.id, slug: activity.slug, title: activity.title,
      preSurveyOpen: activity.preSurveyOpen, postSurveyOpen: activity.postSurveyOpen,
      surveyGuests: activity.surveyGuests,
    },
    questions: questions.map((q) => ({
      id: q.id, text: q.text, type: q.type, options: q.options, phase: q.phase, category: q.category,
    })),
    scaleLabels: SCALE_LABELS,
    // 應該要填的人（正取＋有來簽到的），後台拿來對「誰還沒填」
    roster,
    // 選天數報名：後測一天一份。每一天應該要填的人＝那天正取的＋那天有來簽到的
    perDayPost: Boolean(days),
    days: days ? await (async () => {
      const dayRoster = await repo.surveyDayRoster(activity.id);
      return days.map((ss) => ({
        sessionId: ss.id, label: dayLabel(ss.date), date: ss.date, roster: dayRoster.get(ss.id) || [],
      }));
    })() : [],
    defaultDay: days ? defaultSessionId(days) : '',
    counts: {
      pre: people.filter((p) => p.pre).length,
      post: people.filter((p) => p.post).length,
      both: bothCount,
    },
    stats,
    people: people.map((p) => ({
      studentId: p.studentId,
      name: p.name,
      // 沒報名過任何活動、只留了姓名的人
      guest: p.guest === true,
      preAt: p.pre?.submittedAt || '',
      postAt: p.post?.submittedAt || '',
      pre: p.pre?.answers || null,
      post: p.post?.answers || null,
      preId: p.pre?.id || '',
      postId: p.post?.id || '',
      // 選天數報名的每一份後測（哪一天、什麼時候填的）
      posts: p.posts.map((r) => ({
        // 改成一天一份之前就填好的後測沒有日期
        id: r.id, sessionId: r.sessionId, label: r.sessionDate ? dayLabel(r.sessionDate) : '未分日期',
        at: r.submittedAt, answers: r.answers,
      })),
    })),
  };
}

export async function removeSurveyResponse(id) {
  const done = await repo.deleteResponse(id);
  if (!done) throw notFound('找不到這筆作答。');
  return { ok: true };
}

// ---------------------------------------------------------------- 手動人次

/**
 * 手動人次。
 *
 * 跟別的單位合辦時，現場常常沒辦法讓每個人掃碼簽到 —— 場地是對方的、
 * 名單在對方手上、時間也趕。這種活動的服務量還是要進月報，
 * 所以讓工作人員直接把人次填進來。
 *
 * 這些數字在月報裡跟系統算出來的分開列，交出去的報表才講得清楚
 * 哪些有簽到紀錄可查、哪些是人工補的。
 */
function cleanManualCountInput(input) {
  const num = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };

  /*
   * 日期是新的填法：一場一列，人數拆成一般生男女與原住民男女 ——
   * 這樣才進得了社會局月報的活動明細。
   * 有給日期就從日期推月份，服務人次是四格加起來。
   *
   * 舊的填法（只給月份跟總人次）還是收，不然以前填的資料改不動。
   */
  const date = String(input.date ?? '').trim();
  if (date && !DATE_RE.test(date)) throw badRequest(`日期格式不正確：${date}（例：2026-08-05）。`);
  const month = date ? date.slice(0, 7) : String(input.month ?? '').trim();
  if (!MONTH_RE.test(month)) throw badRequest('請填正確的月份（例：2026-08）。');

  const title = String(input.title ?? '').trim();
  if (!title) throw badRequest('請填活動名稱。');

  const generalMale = num(input.generalMale);
  const generalFemale = num(input.generalFemale);
  const nativeMale = num(input.nativeMale);
  const nativeFemale = num(input.nativeFemale);
  const split = generalMale + generalFemale + nativeMale + nativeFemale;

  const headcount = split || num(input.headcount);
  if (!headcount) {
    throw badRequest(date
      ? `${date}「${title}」沒有填人數。`
      : '服務人次至少要 1。');
  }
  const people = num(input.people);
  if (people > headcount) throw badRequest('實際人數不能大於服務人次。');

  const data = {
    month,
    date,
    title,
    headcount,
    people,
    // 一場一列的填法，每一列就是一場
    sessions: date ? 1 : num(input.sessions, 1),
    generalMale,
    generalFemale,
    nativeMale,
    nativeFemale,
    programCategory: String(input.programCategory ?? '').trim(),
    serviceType: String(input.serviceType ?? '').trim(),
    subCategory: String(input.subCategory ?? '').trim(),
    note: String(input.note ?? '').trim(),
  };
  validateCategories(data);
  return data;
}

export async function listManualCounts(filter = {}) {
  return repo.manualCounts({
    month: String(filter.month || '').trim(),
    programCategory: String(filter.programCategory || '').trim(),
    serviceType: String(filter.serviceType || '').trim(),
    subCategory: String(filter.subCategory || '').trim(),
  });
}

export async function createManualCount(input) {
  const data = cleanManualCountInput(input);
  return repo.insertManualCount({ ...data, id: newId(), createdAt: nowInTaipei() });
}

/**
 * 一次補好幾場。
 *
 * 像烘焙課這種一個月上好幾次、每次來的人都不一樣的課程，社工要一場
 * 一場填。共用的部分（活動名稱、服務類型、細分類）在 shared 裡給一次，
 * rows 只放每一場自己的日期與人數。
 *
 * 先全部驗過再一起寫入：有一列填錯就整批不寫，不然社工要自己去找
 * 「到底存進去幾筆」。
 */
export async function createManualCounts(shared, rows) {
  if (!Array.isArray(rows) || !rows.length) throw badRequest('至少要填一場。');
  if (rows.length > 100) throw badRequest('一次最多 100 場，請分批填。');

  const cleaned = rows.map((row) => cleanManualCountInput({ ...shared, ...row }));

  // 同一場填兩次多半是手滑（例如複製了上一列忘了改日期）
  const seen = new Set();
  for (const c of cleaned) {
    const key = `${c.date}|${c.title}`;
    if (c.date && seen.has(key)) throw badRequest(`${c.date}「${c.title}」填了兩次。`);
    seen.add(key);
  }

  const createdAt = nowInTaipei();
  const batchId = newId();
  const saved = [];
  for (const data of cleaned) {
    saved.push(await repo.insertManualCount({ ...data, id: newId(), createdAt, batchId }));
  }

  const headcount = saved.reduce((n, c) => n + c.headcount, 0);
  const profiles = cleanProfileInput(shared, headcount);
  if (profiles.length) {
    await repo.replaceManualCountProfiles(batchId, saved[0].month, profiles);
  }

  return {
    created: saved.length,
    headcount,
    month: saved[0].month,
    batchId,
    counts: saved,
  };
}

/**
 * 補登表單裡的居住地區與年齡。
 *
 * 兩份都可以留白（趕時間先把人次補進去，分佈晚點再說），但只要填了就得
 * 加起來等於這個課程補登的總人次 —— 半套的數字比沒有更糟，月報印出來
 * 才發現對不上，整張要重填。
 */
function cleanProfileInput(shared, headcount) {
  const out = [];
  for (const kind of PROFILE_KEYS) {
    const spec = PROFILE_KINDS[kind];
    const rows = Array.isArray(shared?.[kind]) ? shared[kind] : [];
    const clean = rows
      .map((r) => ({ kind, label: String(r?.label ?? '').trim(), n: Math.max(0, Math.round(Number(r?.n) || 0)) }))
      .filter((r) => r.label || r.n);
    if (!clean.length) continue;

    const seen = new Set();
    for (const r of clean) {
      if (!r.label) throw badRequest(`${spec.title}：有一列填了人次卻沒選${spec.labelName}。`);
      if (spec.labelOptions && !spec.labelOptions.includes(r.label)) {
        throw badRequest(`${spec.title}：不認得的${spec.labelName}「${r.label}」。`);
      }
      if (seen.has(r.label)) throw badRequest(`${spec.title}：「${r.label}」填了兩次。`);
      seen.add(r.label);
    }
    const sum = clean.reduce((n, r) => n + r.n, 0);
    if (sum !== headcount) {
      throw badRequest(`${spec.title}：加起來是 ${sum} 人次，`
        + `跟這個課程補登的 ${headcount} 人次對不起來。`);
    }
    out.push(...clean);
  }
  return out;
}

/**
 * 編輯畫面要的東西：這一場，加上它所屬課程的居住地區／年齡。
 *
 * 地區與年齡是「整個課程一份」（補登時整批一起填的），不是每一場各一份，
 * 所以要連同課程裡其他場次的人次一起給前台，才算得出改完之後該對到多少。
 */
export async function manualCountDetail(id) {
  const row = await repo.findManualCount(id);
  if (!row) throw notFound('找不到這筆手動人次。');
  const siblings = row.batchId ? await repo.manualCountsOfBatch(row.batchId) : [row];
  const others = siblings.filter((s) => s.id !== id);
  return {
    manualCount: row,
    batch: {
      sessions: siblings.length,
      othersHeadcount: others.reduce((n, s) => n + s.headcount, 0),
      profiles: await repo.profilesOfBatch(row.batchId),
    },
  };
}

export async function updateManualCount(id, input) {
  const existing = await repo.findManualCount(id);
  if (!existing) throw notFound('找不到這筆手動人次。');
  const clean = cleanManualCountInput({ ...existing, ...input });

  const siblings = existing.batchId ? await repo.manualCountsOfBatch(existing.batchId) : [existing];
  const others = siblings.filter((s) => s.id !== id);
  const batchTotal = others.reduce((n, s) => n + s.headcount, 0) + clean.headcount;

  // 地區與年齡是整個課程一份、記在同一個月。只把其中一場搬到別的月份，
  // 人次跟分佈就會拆在兩個月、兩邊都對不起來
  if (others.length && clean.month !== existing.month) {
    throw badRequest(`這一場跟同一個課程的其他 ${others.length} 場是一起補登的，`
      + '不能單獨改到別的月份。要改月份的話，請刪掉整個課程重新補登。');
  }

  /*
   * 前台會把這個課程的地區／年齡一起送來（可以改、也可以清空）。
   * 沒送的話（例如只改備註的舊呼叫方式），原本填過的要還對得上改完的人次，
   * 對不上就擋 —— 月報印出來才發現分佈跟總數差幾個，比現在說清楚麻煩得多。
   */
  let profiles = null;
  if (input.profiles && typeof input.profiles === 'object') {
    profiles = cleanProfileInput(input.profiles, batchTotal);
  } else {
    const current = await repo.profilesOfBatch(existing.batchId);
    for (const kind of PROFILE_KEYS) {
      const sum = current.filter((p) => p.kind === kind).reduce((n, p) => n + p.n, 0);
      if (sum && sum !== batchTotal) {
        throw badRequest(`${PROFILE_KINDS[kind].title}：這個課程填的是 ${sum} 人次，`
          + `改完之後是 ${batchTotal} 人次，要一起調整。`);
      }
    }
  }

  await repo.updateManualCountRow(id, clean);
  if (profiles) {
    let { batchId } = existing;
    if (!batchId && profiles.length) {
      batchId = newId();
      await repo.setManualCountBatch(id, batchId);
    }
    if (batchId) await repo.replaceManualCountProfiles(batchId, clean.month, profiles);
  }
  return repo.findManualCount(id);
}

export async function deleteManualCount(id) {
  const existing = await repo.findManualCount(id);
  if (!existing) throw notFound('找不到這筆手動人次。');
  await repo.deleteManualCountRow(id);
  // 那一批補登被刪光了，掛在上面的居住地區與年齡也不該留著
  await repo.dropOrphanProfiles();
  return { deleted: existing.title };
}

// ---------------------------------------------------------------- 場地借用

/**
 * 場地借用。
 *
 * 原本是另外一份表單在管，搬進來的重點是「同一個場地不會被借兩次」——
 * 表單各填各的，撞到了要等有人發現；這裡在存檔前就比一次時段，撞到直接擋下來
 * 並且講出跟誰撞到。
 *
 * 借用跟活動是兩回事：借的人不一定是我們的少年，也不進月報人次，
 * 所以資料完全分開，只共用「時段有沒有重疊」這個判斷。
 */
function cleanVenueInput(input) {
  const name = String(input.name ?? '').trim();
  if (!name) throw badRequest('請填場地名稱。');
  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  return {
    name,
    note: String(input.note ?? '').trim(),
    // 給借用人的提醒（前台醒目顯示）。太長手機上會整片都是字，限 200 字
    publicNotice: String(input.publicNotice ?? '').trim().slice(0, 200),
    capacity: num(input.capacity),
    active: input.active === undefined ? true : Boolean(input.active),
    sortOrder: num(input.sortOrder),
  };
}

export async function listVenues() {
  return repo.allVenues();
}

export async function createVenue(input) {
  const data = cleanVenueInput(input);
  const existing = await repo.allVenues();
  if (existing.some((v) => v.name === data.name)) {
    throw badRequest(`已經有一個叫「${data.name}」的場地了。`);
  }
  // 沒指定順序就排在最後面
  const sortOrder = data.sortOrder || (existing.length + 1) * 10;
  return repo.insertVenue({
    ...data, sortOrder, id: newId(), createdAt: nowInTaipei(),
  });
}

/*
 * 場地借用頁最上面的公告（社工在後台「場地借用」寫）。
 * 可以設「顯示到哪一天」：過了那天前台自動不顯示，不用記得回來刪。
 */
const ANNOUNCEMENT_KEY = 'booking_announcement';
const ANNOUNCEMENT_MAX = 1000;

/** 後台看的：公告內容、顯示到哪天、最後修改時間，以及現在前台有沒有在顯示。 */
export async function bookingAnnouncement(today = todayInTaipei()) {
  const saved = await repo.getSetting(ANNOUNCEMENT_KEY);
  const text = String(saved?.value?.text || '');
  const until = String(saved?.value?.until || '');
  return {
    text,
    until,
    updatedAt: saved?.updatedAt || '',
    showing: Boolean(text) && (!until || until >= today),
    expired: Boolean(text) && Boolean(until) && until < today,
  };
}

/** 前台用：現在要顯示的公告，沒有（或過期了）就回 null。 */
export async function activeBookingAnnouncement(today = todayInTaipei()) {
  const a = await bookingAnnouncement(today);
  return a.showing ? { text: a.text, until: a.until } : null;
}

export async function saveBookingAnnouncement(input = {}) {
  const text = String(input.text ?? '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length > ANNOUNCEMENT_MAX) throw badRequest(`公告最多 ${ANNOUNCEMENT_MAX} 個字，現在是 ${text.length} 個字。`);
  const until = String(input.until ?? '').trim();
  if (until && !DATE_RE.test(until)) throw badRequest('「顯示到哪一天」的日期格式不正確。');
  await repo.setSetting(ANNOUNCEMENT_KEY, { text, until: text ? until : '' }, nowInTaipei());
  return bookingAnnouncement();
}

export async function updateVenue(id, input) {
  const existing = await repo.findVenue(id);
  if (!existing) throw notFound('找不到這個場地。');
  const data = cleanVenueInput({ ...existing, ...input });
  const others = (await repo.allVenues()).filter((v) => v.id !== id);
  if (others.some((v) => v.name === data.name)) {
    throw badRequest(`已經有一個叫「${data.name}」的場地了。`);
  }
  return repo.updateVenueRow(id, data);
}

/** 借過的場地不給刪 —— 刪掉之後那些借用紀錄就查不到借的是哪裡了。 */
export async function deleteVenue(id) {
  const existing = await repo.findVenue(id);
  if (!existing) throw notFound('找不到這個場地。');
  const used = await repo.bookingRows({ venueId: id });
  if (used.length) {
    throw conflict(
      `「${existing.name}」已經有 ${used.length} 筆借用紀錄，不能刪除。`
      + '不想再借出去的話，把它改成「停用」就好，舊紀錄還查得到。',
    );
  }
  await repo.deleteVenueRow(id);
  return { deleted: existing.name };
}

/** 借用單的欄位檢查。時間一定要填，不然沒辦法判斷撞不撞得到。 */
function cleanBookingInput(input) {
  const date = String(input.date ?? '').trim();
  if (!DATE_RE.test(date)) throw badRequest('請填正確的借用日期。');

  // 小時補成兩位數再存 —— 時段是拿字串直接比大小的，
  // '9:00' 跟 '10:00' 比會得到相反的答案
  const pad = (t) => {
    const value = String(t ?? '').trim();
    return /^\d:/.test(value) ? `0${value}` : value;
  };
  const startTime = pad(input.startTime);
  const endTime = pad(input.endTime);
  if (!TIME_RE.test(startTime)) throw badRequest('請填正確的開始時間（例：09:00）。');
  if (!TIME_RE.test(endTime)) throw badRequest('請填正確的結束時間（例：12:00）。');
  if (endTime <= startTime) throw badRequest('結束時間要晚於開始時間。');

  const borrower = String(input.borrower ?? '').trim();
  if (!borrower) throw badRequest('請填借用人。');

  const num = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const allowed = ['cancelled', 'closed', 'booked'];
  const status = allowed.includes(input.status) ? input.status : 'booked';
  return {
    activityType: String(input.activityType ?? '').trim(),
    staff: cleanStaff(input.staff),
    venueId: String(input.venueId ?? '').trim(),
    date,
    startTime,
    endTime,
    purpose: String(input.purpose ?? '').trim(),
    org: String(input.org ?? '').trim(),
    borrower,
    phone: String(input.phone ?? '').trim(),
    headcount: num(input.headcount),
    equipment: String(input.equipment ?? '').trim(),
    note: String(input.note ?? '').trim(),
    status,
  };
}

/** 姓名去識別化：借用表是公開的，只顯示「張Ｏ明」。 */
export function maskName(name) {
  const str = String(name || '').trim();
  if (!str) return '匿名借用';
  if (str.length <= 1) return str;
  if (str.length === 2) return `${str[0]}Ｏ`;
  return `${str[0]}Ｏ${str[str.length - 1]}`;
}

/**
 * 這個時段有沒有卡到別人。三種東西都會卡：
 *   1. 別人的借用
 *   2. 閉館公告
 *   3. 園裡自己的活動（活動選了空間就會佔用那個空間）
 *
 * 「全館」跟任何空間互斥 —— 借了全館，個別空間就不能再借，反之亦然。
 */
async function findBookingClash(data, excludeId = null) {
  const venue = await repo.findVenue(data.venueId);
  if (!venue) return null;

  const sameDay = await repo.bookingsOnDay(data.date);
  for (const b of sameDay) {
    if (b.id === excludeId) continue;
    if (!rules.venueClashes(venue.name, b.venueName)) continue;
    if (!rules.overlaps(data.startTime, data.endTime, b.startTime, b.endTime)) continue;
    if (b.status === 'closed') {
      return { type: 'closed', text: `${b.venueName} ${b.startTime}-${b.endTime} 公告休館（${b.purpose || '中心休館'}）` };
    }
    return {
      type: 'booking',
      text: `${b.venueName} ${b.startTime}-${b.endTime} 已經被借走了`
        + `（${b.kind === 'staff' ? '培力園活動' : maskName(b.borrower)}${b.org && b.org !== '無' ? `／${b.org}` : ''}）`,
    };
  }

  const usage = await repo.activityVenueUsageOn(data.date);
  for (const u of usage) {
    if (!rules.venueClashes(venue.name, u.venueName)) continue;
    // 活動沒填時間的那一堂當作整天都在用那個空間
    const start = u.startTime || '00:00';
    const end = u.endTime || '23:59';
    if (!rules.overlaps(data.startTime, data.endTime, start, end)) continue;
    return {
      type: 'activity',
      text: `${u.venueName} ${u.startTime ? `${start}-${end} ` : ''}是培力園的活動「${u.title}」在使用`,
    };
  }
  return null;
}

export async function listBookings(filter = {}) {
  const month = String(filter.month || '').trim();
  if (month && !MONTH_RE.test(month)) throw badRequest('月份格式不正確（例：2026-09）。');
  const venueId = String(filter.venueId || '').trim();
  const status = ['cancelled', 'booked', 'closed'].includes(filter.status) ? filter.status : '';
  const kind = ['public', 'staff', 'closure', 'activity'].includes(filter.kind) ? filter.kind : '';
  /*
   * 活動佔用的場地也是借用紀錄（園方的認定），跟借用放在同一張清單裡，
   * 標成「活動」。活動只有「有效」這一種狀態，篩已取消／閉館時就不會出現。
   */
  const wantActivities = (!kind || kind === 'activity') && (!status || status === 'booked');
  const [bookings, activities, venues, months] = await Promise.all([
    kind === 'activity' ? [] : repo.bookingRows({ month, venueId, status, kind }),
    wantActivities ? repo.activityVenueSessions({ month, venueId }) : [],
    repo.allVenues(),
    repo.bookingMonths(),
  ]);
  const merged = [...bookings, ...activities].sort((a, b) => (a.date === b.date
    ? String(a.startTime).localeCompare(String(b.startTime))
    : (a.date < b.date ? -1 : 1)));
  return {
    bookings: merged, venues, months, month, publicWindow: rules.publicWindow(), opensOn: rules.OPENS_ON,
  };
}

/**
 * 建立一筆借用。
 *
 * staffMode 是社工在後台鎖場地：不受時數、最少人數、開館時間限制，
 * 但一樣會擋重複借用 —— 兩個社工同時鎖同一間也是會撞到的。
 */
export async function createBooking(input, { staffMode = false } = {}) {
  /*
   * 開放日前後、暫停線上借用時，外面的人照「借哪一天」擋在伺服器這邊。
   *
   * 本來只有前台掛公告，伺服器照收 —— 那等於沒擋，有人照樣登記得成，
   * 而且那筆會混進統計裡讓數字對不起來。社工從後台代登記與鎖場地不受影響。
   */
  if (!staffMode) {
    const windowError = rules.publicWindowError(String(input?.date || '').trim());
    if (windowError) throw badRequest(windowError);
  }
  // 外面的人一定要看過規範、按了同意才收（前台送出時會跳視窗；這裡擋住繞過前台直接送的）。
  // 社工代登記是當面或電話講過了，不用。
  if (!staffMode && input?.agreeRules !== true) {
    throw badRequest(`請先閱讀場地借用規範，勾選「${rules.RULES_AGREEMENT}」再送出。`);
  }

  const data = cleanBookingInput(input);
  const venue = await repo.findVenue(data.venueId);
  if (!venue) throw badRequest('請選擇要借用的場地。');

  // 全館與烘焙教室不給外面的人自己借：全館是整棟一起用（社工鎖場地、
  // 閉館公告才會用到），烘焙教室由後台另外排。跟舊系統的選單一致。
  if (!staffMode && rules.PUBLIC_ONLY_HIDDEN.includes(venue.name)) {
    throw badRequest(`${venue.name}沒有開放線上借用，請洽培力園社工。`);
  }

  const errors = rules.checkRules(
    { ...data, venueName: venue.name, today: todayInTaipei() },
    { staffMode },
  );
  if (errors.length) throw badRequest(errors.join('\n'));

  // 整段包在同一個鎖裡，兩個人同時送出才不會兩邊都過
  return withLock(`booking:${data.date}`, async () => {
    const clash = await findBookingClash(data);
    if (clash) throw conflict(`這個時段沒辦法借：${clash.text}。請換時段或換空間。`);
    const booking = await repo.insertBooking({
      ...data,
      kind: staffMode ? 'staff' : 'public',
      id: newId(),
      createdAt: nowInTaipei(),
    });
    // 推播失敗不影響借用本身
    line.notify(bookingMessage(booking, venue.name)).catch(() => {});
    return booking;
  });
}

/**
 * 社工一次鎖好幾個時段（同一個場地、同一個名目）。
 *
 * 例如社團整學期每週二 17:45–20:15，或「貓培你飛」連續五天 10:00–21:00。
 * 原本要開五次表單、打五次一樣的東西。
 *
 * 全部先檢查過一遍才寫：只要有一個時段撞到，就一個都不鎖，並且把每一個
 * 撞到的時段跟撞到誰一次列出來 —— 鎖了一半的話，社工得自己去比對哪幾天
 * 成功、哪幾天沒有，很容易漏。
 */
const MAX_SLOTS = 100;

export async function createStaffBookings(input) {
  const slots = Array.isArray(input.slots) ? input.slots : [];
  if (!slots.length) throw badRequest('至少要有一個時段。');
  if (slots.length > MAX_SLOTS) throw badRequest(`一次最多鎖 ${MAX_SLOTS} 個時段。`);

  const shared = { ...input };
  delete shared.slots;
  const errors = [];
  const cleaned = [];
  for (const [i, slot] of slots.entries()) {
    const label = `第 ${i + 1} 個時段`;
    try {
      const data = cleanBookingInput({ ...shared, ...slot });
      cleaned.push(data);
    } catch (err) {
      errors.push(`${label}：${err.message}`);
    }
  }
  if (errors.length) throw badRequest(errors.join('\n'));

  const venue = await repo.findVenue(cleaned[0].venueId);
  if (!venue) throw badRequest('請選擇要借用的場地。');
  for (const [i, data] of cleaned.entries()) {
    const ruleErrors = rules.checkRules(
      // 社工鎖場地是自辦活動，週日、週一休館日也可以鎖
      { ...data, venueName: venue.name, today: todayInTaipei() }, { staffMode: true, allowClosedDays: true },
    );
    for (const e of ruleErrors) errors.push(`第 ${i + 1} 個時段（${data.date}）：${e}`);
  }
  // 同一批裡自己跟自己撞
  for (let a = 0; a < cleaned.length; a += 1) {
    for (let b = a + 1; b < cleaned.length; b += 1) {
      const x = cleaned[a];
      const y = cleaned[b];
      if (x.date === y.date && rules.overlaps(x.startTime, x.endTime, y.startTime, y.endTime)) {
        errors.push(`第 ${a + 1} 和第 ${b + 1} 個時段重疊了（${x.date} ${x.startTime}-${x.endTime}／${y.startTime}-${y.endTime}）。`);
      }
    }
  }
  if (errors.length) throw badRequest(errors.join('\n'));

  // 用到的每一天都鎖起來（跟單筆借用同一組鎖名），檢查跟寫入之間不會有人插隊
  const created = await withLocks(cleaned.map((d) => `booking:${d.date}`), async (client) => {
    const clashes = [];
    for (const data of cleaned) {
      const clash = await findBookingClash(data);
      if (clash) clashes.push(`${data.date} ${data.startTime}-${data.endTime}：${clash.text}`);
    }
    if (clashes.length) {
      throw conflict(`有 ${clashes.length} 個時段沒辦法鎖，所以全部都還沒鎖：\n${clashes.join('\n')}\n`
        + '把那幾個時段改掉或刪掉，再送一次。');
    }
    const rows = cleaned.map((data) => ({
      ...data, kind: 'staff', id: newId(), createdAt: nowInTaipei(),
    }));
    await repo.insertBookingsTx(client, rows);
    return rows;
  });

  // 一次鎖很多個時段，推播合成一則就好，不要一口氣洗 N 則
  const first = created[0];
  line.notify([
    `🔒 社工鎖場地：${venue.name}（${created.length} 個時段）`,
    `📌 ${first.org || first.purpose || '內部活動'}`,
    ...created.slice(0, 12).map((b) => `・${b.date} ${b.startTime}~${b.endTime}`),
    created.length > 12 ? `…還有 ${created.length - 12} 個時段` : '',
  ].filter(Boolean).join('\n')).catch(() => {});

  return { created: created.length, bookings: await Promise.all(created.map((b) => repo.findBooking(b.id))) };
}

/** 新借用的 LINE 通知，格式照園方原本那支機器人。 */
function bookingMessage(b, venueName) {
  return [
    '🌟 有新的預約進來了！',
    '',
    `📅 日期：${b.date}`,
    `⏰ 時間：${b.startTime} ~ ${b.endTime}`,
    `📍 空間：${venueName}`,
    `👤 預約人：${b.borrower}`,
    `📱 電話：${b.phone || '—'}`,
    `👥 人數：${b.headcount} 人`,
    `🤝 單位：${b.org || '無'}`,
    `🔌 設備：${b.equipment || '無'}`,
  ].join('\n');
}

export async function updateBooking(id, input) {
  const existing = await repo.findBooking(id);
  if (!existing) throw notFound('找不到這筆借用紀錄。');
  const data = cleanBookingInput({ ...existing, ...input });
  const venue = await repo.findVenue(data.venueId);
  if (!venue) throw badRequest('請選擇要借用的場地。');

  // 取消掉的借用不用比時段 —— 它本來就不佔位子了
  if (data.status === 'booked') {
    const clash = await findBookingClash(data, id);
    if (clash) throw conflict(`這個時段沒辦法借：${clash.text}。請換時段或換空間。`);
  }
  return repo.updateBookingRow(id, {
    ...data,
    cancelledAt: data.status === 'cancelled' ? (existing.cancelledAt || nowInTaipei()) : '',
  });
}

/** 取消借用：紀錄留著備查，只是改狀態。 */
export async function cancelBooking(id, { phone = '', admin = false } = {}) {
  const existing = await repo.findBooking(id);
  if (!existing) throw notFound('找不到這筆借用紀錄。');
  if (!admin) {
    const clean = String(phone || '').replace(/\D/g, '');
    if (!clean || clean !== String(existing.phone || '').replace(/\D/g, '')) {
      throw badRequest('電話號碼對不起來，沒辦法取消這筆預約。');
    }
  }
  await repo.updateBookingRow(id, {
    ...existing, status: 'cancelled', cancelledAt: nowInTaipei(),
  });
  return { cancelled: `${existing.venueName} ${existing.date} ${existing.startTime}-${existing.endTime}` };
}

/** 用電話查自己的預約（只回未來的、還有效的）。 */
export async function bookingsByPhone(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!/^09\d{8}$/.test(clean)) throw badRequest('請輸入正確的手機號碼（09 開頭 10 碼）。');
  const rows = await repo.bookingRows({ phone: clean, status: 'booked', from: todayInTaipei() });
  return rows.map((b) => ({
    id: b.id,
    venueName: b.venueName,
    date: b.date,
    startTime: b.startTime,
    endTime: b.endTime,
    equipment: b.equipment,
    headcount: b.headcount,
  }));
}

/** 閉館公告：其實就是一筆佔著時段的特別紀錄，跟舊系統一樣。 */
export async function createClosure(input) {
  const data = cleanBookingInput({
    ...input,
    borrower: '管理員',
    org: String(input.reason ?? '').trim() || '中心休館',
    purpose: String(input.reason ?? '').trim() || '中心休館',
    headcount: 0,
    status: 'closed',
  });
  const venue = await repo.findVenue(data.venueId);
  if (!venue) throw badRequest('請選擇要公告休館的空間。');

  const existing = (await repo.bookingsOnDay(data.date)).filter(
    (b) => b.status === 'booked' && rules.venueClashes(venue.name, b.venueName)
      && rules.overlaps(data.startTime, data.endTime, b.startTime, b.endTime),
  );
  // 已經有人借了還要休館：擋不住（園方有權），但要讓社工知道該通知誰
  const booking = await repo.insertBooking({
    ...data, status: 'closed', kind: 'closure', id: newId(), createdAt: nowInTaipei(),
  });
  return {
    booking,
    affected: existing.map((b) => ({
      venueName: b.venueName,
      time: `${b.startTime}-${b.endTime}`,
      borrower: b.borrower,
      phone: b.phone,
    })),
  };
}

export async function deleteBooking(id) {
  const existing = await repo.findBooking(id);
  if (!existing) throw notFound('找不到這筆借用紀錄。');
  await repo.deleteBookingRow(id);
  return { deleted: `${existing.venueName} ${existing.date}` };
}

/**
 * 公開的借用表：一段期間內每一天、每一個空間被誰借走了。
 *
 * 借用人的名字一律遮罩（張Ｏ明），社工鎖的場地顯示成「培力園(活動名)」——
 * 這張表誰都看得到，不能把人家的全名掛在網路上。
 */
export async function bookingCalendar({ from, to }) {
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw badRequest('日期格式不正確。');
  const [bookings, venues] = await Promise.all([
    repo.bookingRows({ from, to }),
    repo.allVenues(),
  ]);
  const usage = await repo.activityVenuesBetween(from, to);

  // 借用表上的空間：照園方原本的順序，名稱用帶 emoji 的簡稱
  const isWholeDay = (b) => {
    const earliest = rules.earliestStartOn(b.date);
    const latest = rules.latestEndOn(b.date);
    if (!earliest || !latest) return false;
    return rules.toMinutes(b.startTime) <= rules.toMinutes(earliest)
      && rules.toMinutes(b.endTime) >= rules.toMinutes(latest);
  };
  const rooms = venues
    .filter((v) => v.active !== false && !rules.HIDDEN_VENUES.includes(v.name)
      && v.name !== rules.WHOLE_VENUE)
    .map((v) => ({ id: v.id, name: v.name, shortName: rules.shortVenueName(v.name) }))
    .sort((a, b) => rules.venueOrder(a.name) - rules.venueOrder(b.name));

  const days = new Map();
  const dayOf = (date) => {
    if (!days.has(date)) days.set(date, { date, closed: !rules.hoursOn(date), items: [] });
    return days.get(date);
  };
  for (const b of bookings) {
    if (b.status === 'cancelled') continue;
    if (rules.HIDDEN_VENUES.includes(b.venueName)) continue;
    dayOf(b.date).items.push({
      venueName: b.venueName,
      shortName: rules.shortVenueName(b.venueName),
      startTime: b.startTime,
      endTime: b.endTime,
      kind: b.status === 'closed' ? 'closure' : b.kind,
      reason: b.status === 'closed' ? (b.purpose || '中心休館') : '',
      // 休館蓋滿當天整段可借時間 → 前台直接寫「全館休館」，不用寫幾點
      wholeDay: b.status === 'closed' && isWholeDay(b),
      who: b.kind === 'staff'
        ? `培力園(${b.org || b.purpose || '活動'})`
        : [b.org && b.org !== '無' ? b.org : '', maskName(b.borrower)].filter(Boolean).join(' '),
    });
  }
  for (const u of usage) {
    if (rules.HIDDEN_VENUES.includes(u.venueName)) continue;
    dayOf(u.date).items.push({
      venueName: u.venueName,
      shortName: rules.shortVenueName(u.venueName),
      startTime: u.startTime,
      endTime: u.endTime,
      kind: 'activity',
      reason: '',
      who: `培力園(${u.title})`,
    });
  }
  // 同一天的排序：先照空間的固定順序，同一個空間再照時間
  for (const day of days.values()) {
    day.items.sort((a, b) => (rules.venueOrder(a.venueName) - rules.venueOrder(b.venueName))
      || a.startTime.localeCompare(b.startTime));
  }
  return {
    from,
    to,
    rooms,
    opening: rules.OPENING_TEXT,
    days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

/**
 * 匯入舊的借用紀錄（園方原本那張「預約資料」試算表）。
 *
 * 欄位照舊表的順序：時間戳記／預約人／電話／單位／人數／活動類型／
 * 空間／日期／開始／結束／設備／狀態。日期與時間在 Excel 裡是數字，
 * 交給 xlsx.js 換算。
 *
 * 匯入是「照抄」，不套借用規則 —— 舊資料本來就有超過 3 小時、
 * 跨過開館時間、互相重疊的紀錄，那是歷史事實，不該被現在的規則擋掉。
 * 但同一筆不會匯兩次（空間＋日期＋起訖＋借用人一樣就跳過），
 * 所以同一個檔案重匯也安全。
 */
const VENUE_ALIASES = {
  三樓烘烘焙教室: '三樓烘焙教室',
  三樓烘炙教室: '三樓烘焙教室',
};
const STATUS_MAP = { 已預約: 'booked', 已取消: 'cancelled', 閉館: 'closed' };

export async function importBookings(rows, { dryRun = false } = {}) {
  if (!Array.isArray(rows) || !rows.length) throw badRequest('檔案裡沒有資料。');

  const venues = await repo.allVenues();
  const byName = new Map(venues.map((v) => [v.name, v]));
  const all = await repo.bookingRows({});

  /*
   * 舊表的「時間戳記」就是那一筆借用的唯一編號（一份 637 列的檔案就有
   * 637 個不重複的值），所以拿它來認「這是不是同一筆」。
   *
   * 為什麼不能只比對「空間＋日期＋時間＋借用人＋狀態」：
   * 重新到舊系統匯出一份新的檔案時，某一筆可能已經從「已預約」變成
   * 「已取消」。狀態算進 key 的話，那筆會被當成新的一筆又存一份，
   * 結果同一個借用在系統裡同時有「有效」跟「已取消」兩列，統計就多算。
   * 用時間戳記比對就認得出那是同一筆，直接把狀態更新掉。
   */
  const bySource = new Map();
  for (const b of all) if (b.sourceKey) bySource.set(b.sourceKey, b);

  // 這次的檔案裡有對到的，記下來；沒對到的最後要列出來提醒
  const matched = new Set();

  /*
   * 還沒有時間戳記的舊資料（這個功能之前匯進來的）。
   * 第一次用新版匯入時，照「空間＋日期＋時間＋借用人」把它們認回來並補上
   * 時間戳記，不然會整份重匯一次變成兩倍。
   *
   * 同一個 key 可能有兩列（取消之後又重借），所以存成陣列一個一個認領，
   * 而且優先配對狀態一樣的那一列。
   */
  const pool = new Map();
  for (const b of all) {
    if (b.sourceKey || b.note !== '從舊的借用表匯入') continue;
    const k = `${b.venueId}|${b.date}|${b.startTime}|${b.endTime}|${b.borrower}`;
    if (!pool.has(k)) pool.set(k, []);
    pool.get(k).push(b);
  }
  const claim = (k, status) => {
    const list = pool.get(k);
    if (!list || !list.length) return null;
    const i = list.findIndex((b) => b.status === status);
    return list.splice(i >= 0 ? i : 0, 1)[0];
  };

  const result = {
    total: 0, imported: 0, updated: 0, skipped: 0, failed: 0,
    byStatus: { booked: 0, cancelled: 0, closed: 0 },
    problems: [],
    newVenues: [],
    // 資料庫裡有、但這次的檔案裡找不到的舊匯入資料
    orphans: [],
  };

  // 第一列是標題（認得出「預約人」或「借用空間」就跳過）
  const body = /預約人|借用空間|狀態/.test(String(rows[0]?.join('') || '')) ? rows.slice(1) : rows;

  for (const [index, row] of body.entries()) {
    const line = index + 2;
    const [stamp, borrowerRaw, phoneRaw, orgRaw, headRaw, typeRaw,
      venueRaw, dateRaw, startRaw, endRaw, equipRaw, statusRaw] = row.map((c) => String(c ?? '').trim());
    if (!venueRaw && !dateRaw && !borrowerRaw) continue;
    result.total += 1;

    const venueName = VENUE_ALIASES[venueRaw] || venueRaw;
    const venue = byName.get(venueName);
    if (!venue) {
      // 已經取消的那幾筆本來就不算數，沒填空間也不用大驚小怪
      if (statusRaw === '已取消') {
        result.skipped += 1;
        result.problems.push(`第 ${line} 列：沒有填空間，但狀態是已取消，略過`);
      } else {
        result.failed += 1;
        result.problems.push(`第 ${line} 列：找不到空間「${venueRaw || '(空白)'}」`);
      }
      continue;
    }

    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateRaw) ? dateRaw : excelDate(dateRaw);
    const startTime = /^\d{1,2}:\d{2}$/.test(startRaw) ? startRaw : excelTime(startRaw);
    const endTime = /^\d{1,2}:\d{2}$/.test(endRaw) ? endRaw : excelTime(endRaw);
    if (!date || !startTime || !endTime) {
      result.failed += 1;
      result.problems.push(`第 ${line} 列：日期或時間看不懂（${dateRaw} ${startRaw}-${endRaw}）`);
      continue;
    }

    const borrower = borrowerRaw || '（未填）';
    // 舊表匯出成 xlsx 時，電話那欄常被試算表當成數字，開頭的 0 就不見了
    const phone = restoreLeadingZero(phoneRaw.replace(/[^0-9]/g, ''));
    const status = STATUS_MAP[statusRaw] || 'booked';

    // 舊系統是用電話 0000000000 代表社工自己鎖的場地
    let kind = 'public';
    if (statusRaw === '閉館' || typeRaw === '閉館公告' || borrower === '管理員') kind = 'closure';
    else if (phone === '0000000000' || borrower === '培力園社工') kind = 'staff';

    const fields = {
      venueId: venue.id,
      date,
      startTime,
      endTime,
      purpose: typeRaw === '閉館公告' ? (orgRaw || '中心休館') : typeRaw,
      org: orgRaw === '無' ? '' : orgRaw,
      borrower,
      phone: phone === '0000000000' ? '' : phone,
      headcount: Math.max(0, Math.round(Number(headRaw) || 0)),
      equipment: equipRaw === '無' ? '' : equipRaw,
      status,
      kind,
      activityType: typeRaw,
      sourceKey: stamp,
    };

    // 這一筆之前匯過了嗎：先看時間戳記，再看還沒補上時間戳記的舊資料
    const composite = `${venue.id}|${date}|${startTime}|${endTime}|${borrower}`;
    const found = (stamp && bySource.get(stamp)) || claim(composite, status);

    if (found) {
      /*
       * found.id 是空的代表對到的是「這個檔案裡前面那一列」，不是資料庫裡的
       * 一筆 —— 也就是這個檔案自己有兩列時間戳記一樣。那是重複的列，跳過就好，
       * 不能拿它去更新資料庫（沒有 id 可以更新）。
       */
      if (!found.id) { result.skipped += 1; continue; }
      matched.add(found.id);
      const changed = found.status !== status
        || found.headcount !== fields.headcount
        || found.date !== date
        || found.startTime !== startTime
        || found.endTime !== endTime
        || found.venueId !== venue.id
        || !found.sourceKey;
      if (!changed) { result.skipped += 1; continue; }
      if (found.status !== status) {
        result.problems.push(
          `第 ${line} 列：${date} ${venue.name} 的狀態已經改成「${statusRaw}」，一併更新`,
        );
      }
      result.updated += 1;
      if (stamp) bySource.set(stamp, { ...found, ...fields });
      if (dryRun) continue;
      await repo.applyImportedBooking(found.id, fields);
      continue;
    }

    result.byStatus[status] = (result.byStatus[status] || 0) + 1;
    result.imported += 1;
    if (stamp) bySource.set(stamp, fields);
    if (dryRun) continue;

    await repo.insertBooking({
      ...fields,
      id: newId(),
      note: '從舊的借用表匯入',
      staff: '',
      createdAt: excelDateTime(stamp) || nowInTaipei(),
    });
  }

  /*
   * 之前匯進來、但這次的檔案裡對不到的。
   *
   * 最常見的來源是「用舊版程式匯了兩次不同時間匯出的檔案」：某一筆在
   * 兩次匯出之間被取消了，舊版把它當成新的一筆又存一份，結果同一個借用
   * 同時有「有效」跟「已取消」兩列 —— 有效那列就一直被算進統計裡。
   * 另一種是那一列在舊系統裡被整列刪掉了。
   *
   * 不自己刪（刪掉救不回來），列出來連同 id 一起回傳，
   * 讓社工在畫面上看清楚之後自己按「清掉」。
   * 只看從舊表匯進來的，系統裡自己登記的借用不算。
   */
  for (const b of all) {
    if (b.note !== '從舊的借用表匯入' || matched.has(b.id)) continue;
    result.orphans.push({
      id: b.id,
      text: `${b.date} ${b.venueName} ${b.startTime}-${b.endTime} ${maskName(b.borrower)}`
        + `　${b.headcount} 人　${b.status === 'booked' ? '有效' : '已取消'}`,
    });
  }
  return result;
}

/**
 * 清掉匯入時對不到的那幾筆。
 *
 * 只能刪「從舊的借用表匯入」的 —— 系統裡自己登記的借用絕對不會被這裡刪掉，
 * 就算 id 傳進來了也一樣。
 */
export async function cleanupImportedBookings(ids) {
  if (!Array.isArray(ids) || !ids.length) throw badRequest('沒有指定要清掉哪幾筆。');
  let removed = 0;
  const kept = [];
  for (const id of ids) {
    const booking = await repo.findBooking(id);
    if (!booking) continue;
    if (booking.note !== '從舊的借用表匯入') {
      kept.push(`${booking.date} ${booking.venueName}（不是匯入的，沒有刪）`);
      continue;
    }
    await repo.deleteBookingRow(id);
    removed += 1;
  }
  return { removed, kept };
}

/** 後台的人數統計：那個月每個空間借了幾次、多少人次。 */
export async function bookingStats(month) {
  if (!MONTH_RE.test(String(month || ''))) throw badRequest('月份格式不正確（例：2026-09）。');
  /*
   * 有效的借用（外面登記＋社工鎖場地）加上活動佔用的每一堂課 ——
   * 跟社會局月報的「場地設施使用」同一個算法，兩邊的數字才對得起來。
   * 社工鎖了場地、同一時段又開活動的話兩邊都算，這是園方要的算法。
   */
  const [rows, activities] = await Promise.all([
    repo.bookingRows({ month, status: 'booked' }),
    repo.activityVenueSessions({ month }),
  ]);
  const byVenue = new Map();
  let times = 0;
  let people = 0;
  // 0 人的活動場次（停課、取消）沒有真的用到場地，跟社會局月報一樣不算
  for (const b of [...rows, ...activities.filter((a) => Number(a.headcount) > 0)]) {
    const cur = byVenue.get(b.venueName)
      || { venueName: b.venueName, times: 0, people: 0, activityTimes: 0, activityPeople: 0 };
    const n = Number(b.headcount) || 0;
    cur.times += 1;
    cur.people += n;
    if (b.kind === 'activity') { cur.activityTimes += 1; cur.activityPeople += n; }
    byVenue.set(b.venueName, cur);
    times += 1;
    people += n;
  }
  /*
   * 照場地本身的順序排（一樓 → 二樓 → 三樓，跟借用表單的選單一樣）。
   * 原本是照「這個月誰先被借」的順序排，每個月都不一樣，很難對照。
   */
  const order = new Map((await repo.allVenues()).map((v, i) => [v.name, i]));
  const sorted = [...byVenue.values()]
    .sort((a, b) => (order.get(a.venueName) ?? 999) - (order.get(b.venueName) ?? 999));
  return { month, rows: sorted, total: { times, people } };
}

/** 每天下午推播的「今日場地匯報」，內容照園方原本那支機器人。 */
export async function dailyBookingReport(date = todayInTaipei()) {
  const rows = (await repo.bookingRows({ from: date, to: date, status: 'booked' }));
  const lines = [`📊 【培力園今日 (${date}) 借用場地匯報】`, ''];
  if (!rows.length) {
    lines.push('今日沒有任何場地預約紀錄喔！休息一下吧 ☕');
  } else {
    for (const b of rows) {
      lines.push(`🔹 [${b.venueName}]`);
      lines.push(`⏰ ${b.startTime} - ${b.endTime}`);
      lines.push(`👤 ${b.borrower} (${b.org || '無'})`);
      lines.push('');
    }
    lines.push(`共計 ${rows.length} 筆預約。`);
  }
  const text = lines.join('\n');
  const sent = await line.notify(text);
  return { date, count: rows.length, sent, text };
}

/**
 * 社會局月報表（Excel）。
 *
 * 一次一個月、一張工作表，版面照園方那份月報表。
 * 場地設施使用與活動明細由系統填好，其他區塊留白讓社工自己補。
 */
/** 社會局月報一個月要的資料。 */
async function bureauMonthData(month) {
  const [usage, sessions, manual, entries] = await Promise.all([
    repo.bureauVenueUsage(month),
    repo.bureauActivitySessions(month),
    repo.manualCounts({ month }),
    repo.reportEntries(month),
  ]);

  // 參訪、外部資源連結、會議與教育訓練、FB／IG：後台填了就帶進去
  const extras = {};
  for (const kind of EXTRA_KEYS) extras[kind] = entries.filter((e) => e.kind === kind);
  /*
   * 會議那塊這個月還沒填的話，表上照樣先列出同工名字、次數留白 ——
   * 原表本來就印著名字，空一整塊反而要社工自己一個一個打回去。
   */
  const suggested = await suggestedLabels(month);
  for (const [kind, labels] of Object.entries(suggested)) {
    if (!extras[kind].length) {
      extras[kind] = labels.map((label) => ({ label, numbers: [], placeholder: true }));
    }
  }

  /*
   * 手動補的人次也要出現在活動明細裡 —— 那些課（例如烘焙）本來就是
   * 因為排課太雜沒辦法進系統，才用手動填的，但社會局要的就是這些列。
   *
   * 舊的手動資料沒有日期，也沒有男女／身分別的分格；那種就排在
   * 當月最後、日期留白，人數放在「一般生男」以外的地方也不對，
   * 所以四格都留 0，只讓它出現在名單上讓社工自己補。
   */
  const manualRows = manual.map((m) => ({
    date: m.date || '',
    title: m.title,
    serviceType: m.serviceType,
    subCategory: m.subCategory,
    generalMale: m.generalMale,
    generalFemale: m.generalFemale,
    nativeMale: m.nativeMale,
    nativeFemale: m.nativeFemale,
    manual: true,
    // 沒拆男女的舊資料，把總人次帶著，報表上會提醒社工那一列要自己分
    headcount: m.headcount,
  }));

  /*
   * 0 人的不上月報：颱風停課、臨時取消的課照樣排在系統裡，但沒有人來就沒有服務量。
   * 舊的補登只有總人次、沒拆男女，用總人次判斷。
   */
  const peopleOf = (s) => s.generalMale + s.generalFemale + s.nativeMale + s.nativeFemale;
  const held = (s) => (s.manual
    ? peopleOf(s) > 0 || Number(s.headcount) > 0
    : Number(s.attended) > 0);
  const all = [...sessions, ...manualRows].filter(held).sort((a, b) => {
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
  });

  const venues = venueRows(usage, { month });
  const hasData = all.length > 0
    || venues.some((v) => v.times || v.people)
    || entries.length > 0;
  return {
    month,
    venues,
    sessions: all,
    extras,
    // 原表沒有烘焙教室那一列，有借到的話報表下面會提醒
    offForm: offFormUsage(usage, { month }),
    hasData,
  };
}

/**
 * 這個月份以前，社會局月報用園方自己做的舊檔（系統 2026 年 9 月才開始用，
 * 之前的月份系統裡的資料不完整，園方手做的那幾張才是交出去的版本）。
 */
const ARCHIVE_BEFORE = '2026-09';

/** 上傳過的舊月報檔裡，ARCHIVE_BEFORE 以前的每一張（月份 → 工作表）。 */
async function archivedBureauSheets() {
  const archive = await repo.bureauArchive({ withData: true });
  const out = new Map();
  if (!archive) return out;
  const book = readRawSheets(archive.data);
  for (const sheet of book.sheets) {
    const month = monthOfSheet(sheet.name);
    if (month && month < ARCHIVE_BEFORE) out.set(month, { name: sheet.name, xml: sheet.xml, source: book });
  }
  return out;
}

/** 舊月報檔的狀態（給後台顯示）。 */
function archiveStatus(archive) {
  if (!archive) return { archive: null, before: ARCHIVE_BEFORE };
  const used = archive.sheets.filter((name) => {
    const month = monthOfSheet(name);
    return month && month < ARCHIVE_BEFORE;
  });
  return {
    archive: { filename: archive.filename, uploadedAt: archive.uploadedAt, sheets: archive.sheets, used },
    before: ARCHIVE_BEFORE,
  };
}

export async function bureauArchiveStatus() {
  return archiveStatus(await repo.bureauArchive());
}

/** 上傳（或換掉）園方的舊月報檔。 */
export async function saveBureauArchive({ filename, data }) {
  let book;
  try {
    book = readRawSheets(data);
  } catch (err) {
    throw badRequest(`這個檔案讀不出來：${err.message}`);
  }
  const sheets = book.sheets.map((s) => s.name).filter((name) => monthOfSheet(name));
  const usable = sheets.filter((name) => monthOfSheet(name) < ARCHIVE_BEFORE);
  if (!usable.length) {
    throw badRequest(`這個檔案裡沒有 ${sheetName(ARCHIVE_BEFORE)} 以前、用民國年月命名的工作表`
      + '（例如 11501、11508），請確認是不是原本那份月報檔。');
  }
  await repo.saveBureauArchive({
    filename: String(filename || '月報.xlsx').slice(0, 200),
    sheets,
    data,
    uploadedAt: nowInTaipei(),
  });
  return bureauArchiveStatus();
}

export async function deleteBureauArchive() {
  await repo.deleteBureauArchive();
  return bureauArchiveStatus();
}

/**
 * 社會局月報：一個檔案裡放「那一年 1 月到選的月份」，一個月一張工作表
 * （照園方大檔的做法，工作表名稱是民國年月：11501、11502…）。
 *
 * 年初還沒有任何資料的月份（系統開始用之前）不產生 ——
 * 一張全是 0 的表看起來像「那個月沒服務」，比沒有那一張更容易誤會。
 * 選的那個月份一定會有。
 */
export async function bureauMonthlySheet(month) {
  if (!MONTH_RE.test(String(month || ''))) throw badRequest('月份格式不正確（例：2026-09）。');
  const [year, last] = month.split('-').map(Number);
  const months = [];
  for (let m = 1; m <= last; m += 1) months.push(`${year}-${String(m).padStart(2, '0')}`);
  const [data, archived] = await Promise.all([
    Promise.all(months.map(bureauMonthData)),
    archivedBureauSheets(),
  ]);
  // 系統開始用之前的月份：園方有上傳舊月報檔，就用他們自己的那一張
  const items = data.map((d) => {
    const sheet = d.month < ARCHIVE_BEFORE ? archived.get(d.month) : null;
    return sheet ? { month: d.month, archived: sheet, hasData: true } : d;
  });
  const first = items.findIndex((d) => d.hasData);
  const included = first === -1 ? items.slice(-1) : items.slice(Math.min(first, items.length - 1));
  const buffer = buildBureauWorkbook(included);
  const current = data[data.length - 1];
  const { venues, sessions: all } = current;
  return {
    buffer,
    filename: `培力園_社會局月報_${sheetName(month)}.xlsx`,
    summary: {
      month,
      venueTimes: venues.reduce((n, v) => n + (v.times || 0), 0),
      venuePeople: venues.reduce((n, v) => n + (v.people || 0), 0),
      sessions: all.length,
      attendances: all.reduce(
        (n, s) => n + s.generalMale + s.generalFemale + s.nativeMale + s.nativeFemale, 0,
      ),
    },
  };
}

// ---------------------------------------------------------------- 月報手填欄位

/**
 * 月報上那幾塊只能手填的欄位（參訪、外部資源連結、會議與教育訓練、FB／IG）。
 *
 * 每一種各自的欄位定義在 src/report-extras.js，前台、這裡與 Excel 共用。
 */
export async function listReportExtras(month) {
  if (!MONTH_RE.test(String(month || ''))) throw badRequest('月份格式不正確（例：2026-09）。');
  const rows = await repo.reportEntries(month);
  const out = {};
  for (const kind of EXTRA_KEYS) out[kind] = rows.filter((r) => r.kind === kind);
  // 居住地區與年齡不在這裡 —— 那兩份跟著補登一起填，存在 manual_count_profiles
  return { month, kinds: EXTRA_KINDS, entries: out, suggested: await suggestedLabels(month) };
}

/**
 * 這個月還沒填的那幾塊，先帶入哪些名稱（目前只有會議那塊的同工名單）。
 *
 * 先找這個月之前最近一次填過的名單，找不到才用 report-extras.js 裡的預設。
 * 後台表單跟社會局月報都用這一份，兩邊看到的名單才會一樣。
 */
async function suggestedLabels(month) {
  const out = {};
  for (const [kind, spec] of Object.entries(EXTRA_KINDS)) {
    if (!spec.defaultLabels) continue;
    const last = await repo.latestEntryLabels(kind, month);
    out[kind] = last.length ? last : spec.defaultLabels;
  }
  return out;
}

/**
 * 整批存一塊。
 *
 * 前台送整張表過來（包含空白列），這裡把空的濾掉再整批換掉 ——
 * 社工刪掉一列之後直接按儲存就會生效，不用再去按每一列的刪除。
 */
export async function saveReportExtras(month, kind, rows) {
  if (!MONTH_RE.test(String(month || ''))) throw badRequest('月份格式不正確（例：2026-09）。');
  const spec = EXTRA_KINDS[kind];
  if (!spec) throw badRequest(`不認得的欄位種類：${kind}`);
  if (!Array.isArray(rows)) throw badRequest('資料格式不正確。');

  const count = numberCount(kind);
  const num = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };

  const cleaned = [];
  for (const [i, row] of rows.entries()) {
    const numbers = Array.from({ length: count }, (_, j) => num(row.numbers?.[j]));
    const label = String(row.label ?? '').trim();
    const date = String(row.date ?? '').trim();
    // 整列都空白的直接跳過 —— 表單上本來就留了幾列空的給人填
    if (!label && !date && !numbers.some(Boolean)) continue;

    if (date && !DATE_RE.test(date)) throw badRequest(`第 ${i + 1} 列的日期格式不正確：${date}`);
    if (date && date.slice(0, 7) !== month) {
      throw badRequest(`第 ${i + 1} 列的日期（${date}）不在 ${month} 裡。`);
    }
    if (spec.hasDate && !date) throw badRequest(`第 ${i + 1} 列還沒填日期。`);
    if (spec.labelName && !label) throw badRequest(`第 ${i + 1} 列還沒填${spec.labelName}。`);
    if (spec.fixedRows) {
      // 諮詢服務：只收原表那幾個項目，每項一列
      if (!spec.fixedRows.includes(label)) throw badRequest(`${spec.title}沒有「${label}」這一項。`);
      if (cleaned.some((r) => r.label === label)) throw badRequest(`「${label}」重複了。`);
      if (!numbers.some(Boolean)) continue;
      // 不分男女的項目只有人次，放在第一個數字
      if (!spec.splitRows.includes(label)) numbers.splice(1, numbers.length - 1, ...Array(numbers.length - 1).fill(0));
    }

    cleaned.push({ id: newId(), date, label, numbers, createdAt: nowInTaipei() });
  }

  if (spec.single && cleaned.length > 1) throw badRequest(`${spec.title}只會有一筆。`);
  // 固定項目照原表的順序存，月報才對得上列
  if (spec.fixedRows) cleaned.sort((a, b) => spec.fixedRows.indexOf(a.label) - spec.fixedRows.indexOf(b.label));

  const saved = await repo.replaceReportEntries(month, kind, cleaned);
  return { month, kind, saved };
}
