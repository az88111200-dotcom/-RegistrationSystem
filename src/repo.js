// 資料庫存取層：SQL 資料列 ⇄ 系統內部使用的物件。
// 商業邏輯放在 model.js，這裡只負責讀寫。

import { query, withLock, AGE_AT_EVENT_SQL } from './db.js';
import { STUDENT_FIELDS } from './fields.js';
import { newId, toRocDate, periodMonths } from './util.js';

const STUDENT_KEYS = STUDENT_FIELDS.map((f) => f.key);

/** 有給交易用的連線就用它（同一個交易裡才看得到還沒 commit 的改動），沒有就用連線池。 */
const runner = (client) => (client ? client.query.bind(client) : query);

// ---------------------------------------------------------------- 轉換

export function rowToActivity(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    description: row.description,
    eventDate: row.event_date,
    eventTime: row.event_time,
    location: row.location,
    // 園裡的空間，可以選好幾個（行事曆仍然只建一個事件）
    venueIds: row.venue_ids || [],
    venueNames: row.venue_names || [],
    gatheringPlace: row.gathering_place,
    capacity: row.capacity,
    registrationDeadline: row.registration_deadline || '',
    contact: row.contact,
    closed: row.closed,
    programCategory: row.program_category || '',
    serviceType: row.service_type || '',
    subCategory: row.sub_category || '',
    endDate: row.end_date || row.event_date,
    createdAt: row.created_at,
    waitlistOpen: row.waitlist_open !== false,
    waitlistCapacity: Number(row.waitlist_capacity) || 0,
    unlisted: row.unlisted === true,
    isClub: row.is_club === true,
    // 報名時選要參加哪幾天（每天各自算名額）
    pickDays: row.pick_days === true,
    // pick_days 的活動才有：每一天的正取／候補人數
    dayStats: Array.isArray(row.day_stats) ? row.day_stats : [],
    staff: row.staff || '',
    preSurveyOpen: row.pre_survey_open === true,
    // 沒報名過的人也可以填前後測（只記姓名）
    surveyGuests: row.survey_guests === true,
    postSurveyOpen: row.post_survey_open === true,
    minAge: Number(row.min_age) || 0,
    maxAge: Number(row.max_age) || 0,
    // 有 JOIN 統計時才會有這兩個欄位
    registrationCount: row.registration_count === undefined
      ? undefined : Number(row.registration_count),
    waitlistCount: row.waitlist_count === undefined
      ? undefined : Number(row.waitlist_count),
  };
}

/**
 * 學生資料欄位存在 profile JSONB 裡，
 * 但身分證、姓名、生日另外開欄位，才能建唯一索引與加速查詢。
 */
export function rowToStudent(row) {
  if (!row) return null;
  const student = {
    id: row.id,
    ...row.profile,
    idNumber: row.id_number,
    name: row.name,
    birthDate: row.birth_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.registration_count !== undefined) {
    student.registrationCount = Number(row.registration_count);
  }
  if (row.last_registered_at !== undefined) {
    student.lastRegisteredAt = row.last_registered_at || '';
  }
  return student;
}

export function rowToRegistration(row) {
  if (!row) return null;
  return {
    id: row.id,
    activityId: row.activity_id,
    studentId: row.student_id,
    answers: row.answers,
    ageAtEvent: row.age_at_event,
    note: row.note,
    registeredAt: row.registered_at,
    status: row.status || 'confirmed',
  };
}

/** 只保留欄位定義裡有的鍵，避免前端塞進來的雜訊被存進資料庫。 */
function toProfile(data) {
  const profile = {};
  for (const key of STUDENT_KEYS) profile[key] = data[key] ?? '';
  profile.familyStatus = Array.isArray(data.familyStatus) ? data.familyStatus : [];
  return profile;
}

/**
 * 組出後台搜尋要比對的字串。
 * 除了原始欄位，也把民國生日算進去 —— 社工習慣講「99 年次」，
 * 直接輸入 99/10/14 就要查得到人。
 */
function buildSearchText(data) {
  return [
    ...STUDENT_KEYS.map((k) => (Array.isArray(data[k]) ? data[k].join(' ') : data[k] ?? '')),
    toRocDate(data.birthDate),
    toRocDate(data.guardianBirthDate),
  ].join(' ').toLowerCase();
}

// ---------------------------------------------------------------- 活動

// 正取與候補分開統計。registration_count 一律只算正取 ——
// 「報名 28 / 30 人」如果把候補也算進去，前台會看起來莫名其妙超額。
const ACTIVITY_SELECT = `
  SELECT a.*, COALESCE(r.n, 0) AS registration_count, COALESCE(r.w, 0) AS waitlist_count,
         ds.day_stats,
         COALESCE(av.ids, '{}') AS venue_ids,
         COALESCE(used.names, av.names, '{}') AS venue_names
  FROM activities a
  LEFT JOIN (
    SELECT av.activity_id,
           array_agg(av.venue_id ORDER BY v.sort_order, v.name) AS ids,
           array_agg(v.name      ORDER BY v.sort_order, v.name) AS names
    FROM activity_venues av JOIN venues v ON v.id = av.venue_id
    GROUP BY av.activity_id
  ) av ON av.activity_id = a.id
  -- 顯示用的空間名稱：每一堂實際用到的空間合起來（有幾天換了空間也列得出來）
  LEFT JOIN (
    SELECT x.activity_id, array_agg(x.name ORDER BY x.sort_order, x.name) AS names
    FROM (
      SELECT DISTINCT ss.activity_id, v.name, v.sort_order
      FROM sessions ss
      JOIN session_venue_map m ON m.session_id = ss.id
      JOIN venues v ON v.id = m.venue_id
    ) x
    GROUP BY x.activity_id
  ) used ON used.activity_id = a.id
  LEFT JOIN (
    SELECT activity_id,
           COUNT(*) FILTER (WHERE status = 'confirmed') AS n,
           COUNT(*) FILTER (WHERE status = 'waitlist')  AS w
    FROM registrations GROUP BY activity_id
  ) r ON r.activity_id = a.id
  -- 選天數報名的活動：每一天的正取／候補人數（不錄取的不算）
  LEFT JOIN LATERAL (
    SELECT json_agg(json_build_object(
             'sessionId', ss.id, 'date', ss.session_date,
             'startTime', ss.start_time, 'endTime', ss.end_time,
             'confirmed', COALESCE(dc.c, 0), 'waitlist', COALESCE(dc.w, 0))
           ORDER BY ss.session_date, ss.start_time) AS day_stats
    FROM sessions ss
    LEFT JOIN (
      SELECT d.session_id,
             COUNT(*) FILTER (WHERE d.status = 'confirmed') AS c,
             COUNT(*) FILTER (WHERE d.status = 'waitlist')  AS w
      FROM registration_days d JOIN registrations rr ON rr.id = d.registration_id
      WHERE rr.status <> 'rejected'
      GROUP BY d.session_id
    ) dc ON dc.session_id = ss.id
    WHERE ss.activity_id = a.id AND a.pick_days
  ) ds ON TRUE
`;

export async function allActivities() {
  const { rows } = await query(`${ACTIVITY_SELECT} ORDER BY a.event_date DESC`);
  return rows.map(rowToActivity);
}

export async function findActivityRow(idOrSlug, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(`${ACTIVITY_SELECT} WHERE a.id = $1 OR a.slug = $1 LIMIT 1`, [idOrSlug]);
  return rowToActivity(rows[0]);
}

export async function slugExists(slug, excludeId = null) {
  const { rows } = await query(
    'SELECT 1 FROM activities WHERE slug = $1 AND ($2::text IS NULL OR id <> $2) LIMIT 1',
    [slug, excludeId],
  );
  return rows.length > 0;
}

export async function insertActivity(a) {
  await query(
    `INSERT INTO activities
       (id, slug, title, summary, description, event_date, event_time, location,
        gathering_place, capacity, registration_deadline, contact, closed,
        program_category, service_type, sub_category, created_at,
        waitlist_open, waitlist_capacity, unlisted, min_age, max_age,
        pre_survey_open, post_survey_open, is_club, staff, pick_days, survey_guests)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($11,'')::date,
             $12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
    [a.id, a.slug, a.title, a.summary, a.description, a.eventDate, a.eventTime,
      a.location, a.gatheringPlace, a.capacity, a.registrationDeadline, a.contact,
      a.closed, a.programCategory, a.serviceType, a.subCategory, a.createdAt,
      a.waitlistOpen !== false, Number(a.waitlistCapacity) || 0, a.unlisted === true,
      Number(a.minAge) || 0, Number(a.maxAge) || 0,
      a.preSurveyOpen === true, a.postSurveyOpen === true, a.isClub === true,
      a.staff || '', a.pickDays === true, a.surveyGuests === true],
  );
  return findActivityRow(a.id);
}

export async function updateActivityRow(id, a) {
  await query(
    `UPDATE activities SET
       slug = $2, title = $3, summary = $4, description = $5, event_date = $6,
       event_time = $7, location = $8, gathering_place = $9, capacity = $10,
       registration_deadline = NULLIF($11,'')::date, contact = $12, closed = $13,
       program_category = $14, service_type = $15, sub_category = $16,
       waitlist_open = $17, waitlist_capacity = $18, unlisted = $19,
       min_age = $20, max_age = $21,
       pre_survey_open = $22, post_survey_open = $23, is_club = $24, staff = $25,
       pick_days = $26, survey_guests = $27
     WHERE id = $1`,
    [id, a.slug, a.title, a.summary, a.description, a.eventDate, a.eventTime,
      a.location, a.gatheringPlace, a.capacity, a.registrationDeadline, a.contact,
      a.closed, a.programCategory, a.serviceType, a.subCategory,
      a.waitlistOpen !== false, Number(a.waitlistCapacity) || 0, a.unlisted === true,
      Number(a.minAge) || 0, Number(a.maxAge) || 0,
      a.preSurveyOpen === true, a.postSurveyOpen === true, a.isClub === true,
      a.staff || '', a.pickDays === true, a.surveyGuests === true],
  );
  return findActivityRow(id);
}

/** 這個活動用哪幾個空間（整批換掉，比一個一個加減好懂）。 */
export async function setActivityVenues(activityId, venueIds) {
  await query('DELETE FROM activity_venues WHERE activity_id = $1', [activityId]);
  for (const venueId of venueIds) {
    await query(
      `INSERT INTO activity_venues (activity_id, venue_id)
       SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM venues WHERE id = $2)
       ON CONFLICT DO NOTHING`,
      [activityId, venueId],
    );
  }
}

/**
 * 某一天佔用了空間的活動場次。
 *
 * 場地借用要擋掉「園裡自己的活動已經在用那個空間」的時段 ——
 * 不然活動上到一半有人抱著吉他進來。
 */
export async function activityVenueUsageOn(date) {
  const { rows } = await query(
    `SELECT a.id AS activity_id, a.title, a.event_time, av.venue_id, v.name AS venue_name,
            s.start_time, s.end_time
     FROM sessions s
     JOIN activities a  ON a.id = s.activity_id
     JOIN session_venue_map av ON av.session_id = s.id
     JOIN venues v ON v.id = av.venue_id
     WHERE s.session_date = $1::date
     ORDER BY s.start_time`,
    [date],
  );
  return rows.map((r) => ({
    activityId: r.activity_id,
    title: r.title,
    venueId: r.venue_id,
    venueName: r.venue_name || '',
    startTime: r.start_time || '',
    endTime: r.end_time || '',
  }));
}

/** 一段期間內，活動佔用了哪些空間（畫借用表用）。 */
export async function activityVenuesBetween(from, to) {
  const { rows } = await query(
    `SELECT a.title, s.session_date, s.start_time, s.end_time, v.name AS venue_name
     FROM sessions s
     JOIN activities a ON a.id = s.activity_id
     JOIN session_venue_map av ON av.session_id = s.id
     JOIN venues v ON v.id = av.venue_id
     WHERE s.session_date BETWEEN $1::date AND $2::date
     ORDER BY s.session_date, s.start_time`,
    [from, to],
  );
  return rows.map((r) => ({
    title: r.title,
    date: r.session_date,
    startTime: r.start_time || '',
    endTime: r.end_time || '',
    venueName: r.venue_name || '',
  }));
}

/** 刪除活動。報名紀錄靠外鍵 ON DELETE CASCADE 一起刪，學生主檔保留。 */
export async function deleteActivityRow(id) {
  const { rows } = await query(
    'SELECT (SELECT COUNT(*) FROM registrations WHERE activity_id = $1) AS n, title FROM activities WHERE id = $1',
    [id],
  );
  if (!rows.length) return null;
  await query('DELETE FROM activities WHERE id = $1', [id]);
  return { deleted: rows[0].title, removedRegistrations: Number(rows[0].n) };
}

// ---------------------------------------------------------------- 學生

const STUDENT_SELECT = `
  SELECT s.*, COALESCE(r.n, 0) AS registration_count, r.last_at AS last_registered_at
  FROM students s
  LEFT JOIN (
    SELECT student_id, COUNT(*) AS n, MAX(registered_at) AS last_at
    FROM registrations GROUP BY student_id
  ) r ON r.student_id = s.id
`;

export async function findStudentById(id, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(`${STUDENT_SELECT} WHERE s.id = $1`, [id]);
  return rowToStudent(rows[0]);
}

export async function findStudentByIdNumber(idNumber, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(`${STUDENT_SELECT} WHERE s.id_number = $1`, [idNumber]);
  return rowToStudent(rows[0]);
}

/**
 * 用姓名找學生，同名的全部回傳。
 * 比對前把空白拿掉，這樣「王 小明」跟「王小明」算同一個人，
 * 現場簽到少年打字時多按到空白也不會查不到。
 */
export async function findStudentsByName(name) {
  const { rows } = await query(
    `${STUDENT_SELECT} WHERE replace(s.name, ' ', '') = $1 ORDER BY s.created_at`,
    [String(name).replace(/\s+/g, '')],
  );
  return rows.map(rowToStudent);
}

/** 老朋友查詢：姓名 + 身分證 + 生日三項全對才回傳。 */
export async function lookupStudentRow(name, idNumber, birthDate) {
  const { rows } = await query(
    `${STUDENT_SELECT} WHERE s.id_number = $1 AND s.name = $2 AND s.birth_date = $3::date`,
    [idNumber, name, birthDate],
  );
  return rowToStudent(rows[0]);
}

/** 以身分證字號為準新增或更新學生主檔。 */
export async function upsertStudentRow(id, data, now, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `INSERT INTO students
       (id, id_number, name, birth_date, profile, search_text, created_at, updated_at)
     VALUES ($1, $2, $3, $4::date, $5::jsonb, $6, $7, $7)
     ON CONFLICT (id_number) DO UPDATE SET
       name = EXCLUDED.name,
       birth_date = EXCLUDED.birth_date,
       profile = EXCLUDED.profile,
       search_text = EXCLUDED.search_text,
       updated_at = EXCLUDED.updated_at
     RETURNING id`,
    [id, data.idNumber, data.name, data.birthDate,
      JSON.stringify(toProfile(data)), buildSearchText(data), now],
  );
  return findStudentById(rows[0].id, client);
}

export async function updateStudentRow(id, data, now) {
  await query(
    `UPDATE students SET id_number = $2, name = $3, birth_date = $4::date,
            profile = $5::jsonb, search_text = $6, updated_at = $7
     WHERE id = $1`,
    [id, data.idNumber, data.name, data.birthDate,
      JSON.stringify(toProfile(data)), buildSearchText(data), now],
  );
  return findStudentById(id);
}

export async function deleteStudentRow(id) {
  const { rows } = await query(
    'SELECT name, (SELECT COUNT(*) FROM registrations WHERE student_id = $1) AS n FROM students WHERE id = $1',
    [id],
  );
  if (!rows.length) return null;
  await query('DELETE FROM students WHERE id = $1', [id]);
  return { deleted: rows[0].name, removedRegistrations: Number(rows[0].n) };
}

/**
 * 學生總表搜尋。
 * 把所有可能被搜尋的欄位串成一段文字再比對，
 * 這樣姓名、身分證、學校、電話、監護人、民國生日都搜得到。
 */
export async function searchStudentRows(q) {
  if (!q) {
    const { rows } = await query(
      `${STUDENT_SELECT} ORDER BY COALESCE(r.last_at, s.created_at) DESC`,
    );
    return rows.map(rowToStudent);
  }
  const { rows } = await query(
    `${STUDENT_SELECT}
     WHERE s.search_text LIKE '%' || lower($1) || '%'
        OR s.birth_date::text LIKE '%' || $1 || '%'
     ORDER BY COALESCE(r.last_at, s.created_at) DESC`,
    [q],
  );
  return rows.map(rowToStudent);
}

// ---------------------------------------------------------------- 報名

/** 正取與候補各有幾人。判斷額滿、算候補順序都靠這個。 */
export async function countRegistrations(activityId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `SELECT COUNT(*) FILTER (WHERE status = 'confirmed') AS confirmed,
            COUNT(*) FILTER (WHERE status = 'waitlist')  AS waitlist
     FROM registrations WHERE activity_id = $1`,
    [activityId],
  );
  return { confirmed: Number(rows[0].confirmed), waitlist: Number(rows[0].waitlist) };
}

/** 候補名單最前面那一位，用來遞補。 */
export async function firstWaitlisted(activityId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `SELECT r.id, s.name FROM registrations r JOIN students s ON s.id = r.student_id
     WHERE r.activity_id = $1 AND r.status = 'waitlist'
     ORDER BY r.registered_at ASC LIMIT 1`,
    [activityId],
  );
  return rows[0] || null;
}

/** 把某一筆報名改成正取或候補。 */
export async function setRegistrationStatus(id, status, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rowCount } = await run(
    'UPDATE registrations SET status = $2 WHERE id = $1', [id, status],
  );
  return rowCount > 0;
}

export async function hasRegistered(activityId, studentId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    'SELECT 1 FROM registrations WHERE activity_id = $1 AND student_id = $2 LIMIT 1',
    [activityId, studentId],
  );
  return rows.length > 0;
}

/** 這個人在這個活動是什麼狀態（正取／候補／不錄取），沒報名就是 null。 */
export async function registrationStatusOf(activityId, studentId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    'SELECT status FROM registrations WHERE activity_id = $1 AND student_id = $2 LIMIT 1',
    [activityId, studentId],
  );
  return rows.length ? (rows[0].status || 'confirmed') : null;
}

/** 某人在某活動的報名編號（沒報名回 null）。 */
export async function registrationIdOf(activityId, studentId, client = null) {
  const { rows } = await runner(client)(
    'SELECT id FROM registrations WHERE activity_id = $1 AND student_id = $2 LIMIT 1',
    [activityId, studentId],
  );
  return rows[0]?.id || null;
}

export async function insertRegistration(r, client = null) {
  const run = client ? client.query.bind(client) : query;
  await run(
    `INSERT INTO registrations
       (id, activity_id, student_id, answers, age_at_event, note, registered_at, status)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)`,
    [r.id, r.activityId, r.studentId, JSON.stringify(r.answers),
      r.ageAtEvent, r.note, r.registeredAt, r.status || 'confirmed'],
  );
  return r;
}

export async function findRegistration(id, client = null) {
  const { rows } = await runner(client)('SELECT * FROM registrations WHERE id = $1', [id]);
  return rowToRegistration(rows[0]);
}

export async function deleteRegistrationRow(id) {
  const { rows } = await query(
    `DELETE FROM registrations r USING students s
     WHERE r.id = $1 AND s.id = r.student_id
     RETURNING s.name, r.activity_id, r.status`,
    [id],
  );
  if (!rows.length) return null;
  return {
    deleted: rows[0].name,
    activityId: rows[0].activity_id,
    status: rows[0].status,
  };
}

// ---------------------------------------------------------------- 選天數報名

/** 每一天的正取／候補人數（不錄取的不算）。回傳 Map：場次 → { confirmed, waitlist }。 */
export async function dayCounts(activityId, client = null) {
  const { rows } = await runner(client)(
    `SELECT d.session_id,
            COUNT(*) FILTER (WHERE d.status = 'confirmed')::int AS confirmed,
            COUNT(*) FILTER (WHERE d.status = 'waitlist')::int  AS waitlist
     FROM registration_days d
     JOIN registrations r ON r.id = d.registration_id
     WHERE r.activity_id = $1 AND r.status <> 'rejected'
     GROUP BY d.session_id`,
    [activityId],
  );
  return new Map(rows.map((r) => [r.session_id, { confirmed: r.confirmed, waitlist: r.waitlist }]));
}

export async function insertRegistrationDays(registrationId, days, client = null) {
  for (const d of days) {
    await runner(client)(
      `INSERT INTO registration_days (registration_id, session_id, status) VALUES ($1, $2, $3)
       ON CONFLICT (registration_id, session_id) DO UPDATE SET status = EXCLUDED.status`,
      [registrationId, d.sessionId, d.status],
    );
  }
}

/** 某一筆報名報了哪幾天。 */
export async function registrationDays(registrationId, client = null) {
  const { rows } = await runner(client)(
    `SELECT d.session_id, d.status, s.session_date, s.start_time
     FROM registration_days d JOIN sessions s ON s.id = d.session_id
     WHERE d.registration_id = $1 ORDER BY s.session_date, s.start_time`,
    [registrationId],
  );
  return rows.map((r) => ({ sessionId: r.session_id, status: r.status, date: r.session_date, startTime: r.start_time || '' }));
}

export async function setRegistrationDayStatus(registrationId, sessionId, status, client = null) {
  await runner(client)(
    'UPDATE registration_days SET status = $3 WHERE registration_id = $1 AND session_id = $2',
    [registrationId, sessionId, status],
  );
}

/** 某一天候補的第一位（照報名時間），用來遞補。 */
export async function firstWaitlistedForDay(sessionId, client = null) {
  const { rows } = await runner(client)(
    `SELECT r.id, st.name FROM registration_days d
     JOIN registrations r ON r.id = d.registration_id
     JOIN students st ON st.id = r.student_id
     WHERE d.session_id = $1 AND d.status = 'waitlist' AND r.status <> 'rejected'
     ORDER BY r.registered_at ASC LIMIT 1`,
    [sessionId],
  );
  return rows[0] || null;
}

/** 這一天候補裡，排在這一筆前面的有幾位（算「候補第幾位」）。 */
export async function dayWaitlistAhead(sessionId, registeredAt, client = null) {
  const { rows } = await runner(client)(
    `SELECT COUNT(*)::int AS n FROM registration_days d
     JOIN registrations r ON r.id = d.registration_id
     WHERE d.session_id = $1 AND d.status = 'waitlist' AND r.status <> 'rejected'
       AND r.registered_at < $2`,
    [sessionId, registeredAt],
  );
  return rows[0].n;
}

/** 整個活動每一筆報名報了哪幾天（名單用）。回傳 Map：報名 → [{ sessionId, date, startTime, status }]。 */
export async function activityRegistrationDays(activityId) {
  const { rows } = await query(
    `SELECT d.registration_id, d.session_id, d.status, s.session_date, s.start_time
     FROM registration_days d
     JOIN registrations r ON r.id = d.registration_id
     JOIN sessions s ON s.id = d.session_id
     WHERE r.activity_id = $1
     ORDER BY s.session_date, s.start_time`,
    [activityId],
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.registration_id)) map.set(r.registration_id, []);
    map.get(r.registration_id).push({
      sessionId: r.session_id, status: r.status, date: r.session_date, startTime: r.start_time || '',
    });
  }
  return map;
}

/**
 * 活動改成「選天數報名」時，已經報名的人當作每一天都報了（狀態照原本的正取／候補）。
 * 不然這些人不算進任何一天的名額，名單上也看不出他們要來。
 */
export async function backfillRegistrationDays(activityId) {
  await query(
    `INSERT INTO registration_days (registration_id, session_id, status)
     SELECT r.id, s.id, CASE WHEN r.status = 'waitlist' THEN 'waitlist' ELSE 'confirmed' END
     FROM registrations r JOIN sessions s ON s.activity_id = r.activity_id
     WHERE r.activity_id = $1
     ON CONFLICT DO NOTHING`,
    [activityId],
  );
}

export async function setRegistrationNoteRow(id, note) {
  const { rowCount } = await query('UPDATE registrations SET note = $2 WHERE id = $1', [id, note]);
  return rowCount > 0;
}

/** 某個活動的完整報名名冊，含學生資料，依報名時間排序。 */
export async function rosterRows(activityId) {
  const { rows } = await query(
    `SELECT r.*, s.id_number, s.name, s.birth_date, s.profile, s.created_at AS student_created_at
     FROM registrations r
     JOIN students s ON s.id = r.student_id
     WHERE r.activity_id = $1
     ORDER BY CASE r.status
                WHEN 'confirmed' THEN 0 WHEN 'waitlist' THEN 1 ELSE 2 END,
              r.registered_at ASC`,
    [activityId],
  );
  return rows;
}

/**
 * 這些學生報名的「別的活動」的上課場次，用來找時段衝突。
 *
 * 一次查一整份名單（不是一個人查一次），30 個人的名單才不會變成 30 次查詢。
 */
export async function otherSessionRows(studentIds, excludeActivityId, fromDate) {
  if (!studentIds.length) return [];
  const { rows } = await query(
    `SELECT r.student_id, r.status, a.id AS activity_id, a.title, a.slug,
            s.session_date, s.start_time, s.end_time
     FROM registrations r
     JOIN activities a ON a.id = r.activity_id
     JOIN sessions s   ON s.activity_id = a.id
     WHERE r.student_id = ANY($1)
       AND r.activity_id <> $2
       AND s.session_date >= $3
     ORDER BY s.session_date, s.start_time`,
    [studentIds, excludeActivityId, fromDate],
  );
  return rows;
}

/** 某位學生報名過哪些活動。 */
export async function studentHistoryRows(studentId) {
  const { rows } = await query(
    `SELECT r.id AS registration_id, r.registered_at, r.status,
            a.id AS activity_id, a.slug, a.title, a.event_date, a.end_date,
            a.event_time, a.location,
            -- 候補的話排第幾位：同一個活動裡比自己早報名的候補有幾個
            CASE WHEN r.status = 'waitlist' THEN (
              SELECT COUNT(*) + 1 FROM registrations w
              WHERE w.activity_id = r.activity_id AND w.status = 'waitlist'
                AND w.registered_at < r.registered_at
            ) ELSE 0 END AS waitlist_position
     FROM registrations r
     JOIN activities a ON a.id = r.activity_id
     WHERE r.student_id = $1
     ORDER BY a.event_date DESC`,
    [studentId],
  );
  return rows;
}

export async function statsRow() {
  const { rows } = await query(`
    SELECT
      (SELECT COUNT(*) FROM activities)     AS activities,
      (SELECT COUNT(*) FROM students)       AS students,
      (SELECT COUNT(*) FROM registrations)  AS registrations
  `);
  return rows[0];
}

// ---------------------------------------------------------------- 登入次數

const WINDOW_MS = 15 * 60 * 1000;

export async function recordLoginFailure(ip) {
  await query(
    `INSERT INTO login_attempts (ip, count, first_at) VALUES ($1, 1, $2)
     ON CONFLICT (ip) DO UPDATE SET
       count    = CASE WHEN $2 - login_attempts.first_at > $3 THEN 1
                       ELSE login_attempts.count + 1 END,
       first_at = CASE WHEN $2 - login_attempts.first_at > $3 THEN $2
                       ELSE login_attempts.first_at END`,
    [ip, Date.now(), WINDOW_MS],
  );
}

export async function loginFailureCount(ip) {
  const { rows } = await query('SELECT count, first_at FROM login_attempts WHERE ip = $1', [ip]);
  if (!rows.length) return 0;
  if (Date.now() - Number(rows[0].first_at) > WINDOW_MS) return 0;
  return rows[0].count;
}

export async function clearLoginFailures(ip) {
  await query('DELETE FROM login_attempts WHERE ip = $1', [ip]);
}

// ---------------------------------------------------------------- 月報統計

/**
 * 組出月報的篩選條件。
 *
 * basis 決定「這個月」怎麼算：
 *   event        —— 依活動舉辦月份（給政府的月報通常是這個：本月辦了哪些活動、服務多少人次）
 *   registration —— 依報名送出的月份
 */
function reportFilter({ month, basis, programCategory, serviceType, subCategory }) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };

  if (month) {
    // month 也可以是一季（2026-Q4）或一整年（2026），換成那幾個月
    const months = periodMonths(month) || [month];
    // 出席以「場次日期」歸月：連續性課程橫跨兩個月時，各月只算各月上的課
    if (basis === 'attendance') add("to_char(ss.session_date, 'YYYY-MM') = ANY(?::text[])", months);
    else add("to_char(a.event_date, 'YYYY-MM') = ANY(?::text[])", months);
  }
  if (programCategory) add('a.program_category = ?', programCategory);
  if (serviceType) add('a.service_type = ?', serviceType);
  if (subCategory) add('a.sub_category = ?', subCategory);

  return { clause: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/** 報名基準：一筆報名算一人次。 */
/*
 * 報名基準：一筆報名算一人次。
 *
 * 候補的人最後不一定來得成，不能算進交給政府的服務人次，所以先濾掉。
 * 條件寫在 JOIN 的 ON 裡（內連結時等同寫在 WHERE），
 * 因為後面接的篩選條件可能整段是空的，這裡自己加 WHERE 會湊不起來。
 */
const FROM_REGISTRATIONS = `
  FROM registrations r
  JOIN activities a ON a.id = r.activity_id
  JOIN students   s ON s.id = r.student_id AND r.status = 'confirmed'
`;

/**
 * 出席基準：一次簽到算一人次。
 * 連續性課程上了 8 堂、來了 6 次，就算 6 人次，這才是實際服務量。
 */
const FROM_ATTENDANCES = `
  FROM attendances t
  JOIN sessions   ss ON ss.id = t.session_id
  JOIN activities a  ON a.id = ss.activity_id
  JOIN students   s  ON s.id = t.student_id
`;

const reportFrom = (basis) => (basis === 'attendance' ? FROM_ATTENDANCES : FROM_REGISTRATIONS);

/**
 * 出席基準的年齡：直接用「上課那天」減生日算。
 *
 * 不沿用報名時記的年齡，因為連續性課程可能橫跨少年的生日，
 * 而且現場臨時參加的人根本沒有報名紀錄。
 */
const AGE_AT_SESSION = `
  CASE
    WHEN date_part('year', age(ss.session_date, s.birth_date)) <= 11 THEN '11歲以下'
    WHEN date_part('year', age(ss.session_date, s.birth_date)) >= 19 THEN '19歲以上'
    ELSE date_part('year', age(ss.session_date, s.birth_date))::int::text
  END`;

/**
 * 家庭型態（月報統計的「家庭型態人次」）。報名表沒有直接問雙親，用「特殊家庭狀況」那一題推：
 *   勾了「隔代教養」（或在「其他」寫了隔代教養）→ 隔代教養
 *   勾了「單親」→ 單親（兩個都勾的算隔代教養，一個人只算進一格，加起來才等於總人次）
 *   這一題有填、但兩個都沒勾 → 雙親
 *   這一題沒填 → （未填）
 */
const FAMILY_TYPE = `
  CASE
    WHEN COALESCE(s.profile->>'familyStatus', '') IN ('', '[]') THEN ''
    WHEN s.profile->>'familyStatus' LIKE '%隔代%' THEN '隔代教養'
    WHEN s.profile->>'familyStatus' LIKE '%單親%' THEN '單親'
    ELSE '雙親'
  END`;

/** 依某個欄位分組計算人次。 */
async function countBy(expr, filter) {
  const { clause, params } = reportFilter(filter);
  const field = filter.basis === 'attendance' && expr === 'r.age_at_event'
    ? AGE_AT_SESSION
    : expr;
  const { rows } = await query(
    `SELECT COALESCE(NULLIF(${field}, ''), '（未填）') AS key, COUNT(*)::int AS count
     ${reportFrom(filter.basis)} ${clause}
     GROUP BY 1 ORDER BY count DESC, key ASC`,
    params,
  );
  return rows;
}

/**
 * 月報主查詢：居住地區、年齡、身分別各自的人次，加上總計與活動清單。
 * 「人次」＝報名筆數；同一個人報名兩個活動算兩人次，這是政府報表的算法。
 */
export async function reportStats(filter) {
  const { clause, params } = reportFilter(filter);

  const isAttendance = filter.basis === 'attendance';

  const [byDistrict, byAge, byIdentity, byFamily, totals, activities] = await Promise.all([
    countBy("s.profile->>'district'", filter),
    countBy('r.age_at_event', filter),
    countBy("s.profile->>'identityType'", filter),
    countBy(FAMILY_TYPE, filter),
    query(
      `SELECT COUNT(*)::int AS registrations,
              COUNT(DISTINCT ${isAttendance ? 't.student_id' : 'r.student_id'})::int AS people,
              COUNT(DISTINCT a.id)::int AS activities,
              ${isAttendance ? 'COUNT(DISTINCT ss.id)::int' : '0'} AS sessions
       ${reportFrom(filter.basis)} ${clause}`,
      params,
    ).then((r) => r.rows[0]),
    // 活動清單另外查，才不會漏掉「有排但沒人報名」的活動
    (async () => {
      const f = reportFilter({ ...filter, basis: 'event' });
      const monthClause = filter.basis === 'registration'
        ? '' // 依報名月份時，活動清單改用有報名紀錄的活動
        : f.clause;
      if (filter.basis === 'attendance') {
        const { rows } = await query(
          `SELECT DISTINCT a.id, a.title, a.event_date, a.end_date, a.program_category,
                  a.service_type, a.sub_category,
                  (SELECT COUNT(*)::int FROM attendances x
                   JOIN sessions y ON y.id = x.session_id WHERE y.activity_id = a.id) AS n
           ${FROM_ATTENDANCES} ${clause}
           ORDER BY a.event_date DESC`,
          params,
        );
        return rows;
      }
      if (filter.basis === 'registration') {
        const { rows } = await query(
          `SELECT DISTINCT a.id, a.title, a.event_date, a.end_date, a.program_category,
                  a.service_type, a.sub_category,
                  (SELECT COUNT(*)::int FROM registrations x WHERE x.activity_id = a.id) AS n
           ${FROM_REGISTRATIONS} ${clause}
           ORDER BY a.event_date DESC`,
          params,
        );
        return rows;
      }
      const { rows } = await query(
        `SELECT a.id, a.title, a.event_date, a.end_date, a.program_category,
                a.service_type, a.sub_category,
                (SELECT COUNT(*)::int FROM registrations x WHERE x.activity_id = a.id) AS n
         FROM activities a ${monthClause}
         ORDER BY a.event_date DESC`,
        f.params,
      );
      return rows;
    })(),
  ]);

  return { byDistrict, byAge, byIdentity, byFamily, totals, activities };
}

/**
 * 月報的「本期活動明細」：一堂課一列（出席基準用）。
 *
 * 跟社會局月報的活動明細一樣，這個月排了的課都列出來，沒人簽到的那堂是 0 ——
 * 看得到哪一堂忘了點名。人次是那一堂自己的簽到數，不是整個課程加起來的。
 */
export async function reportSessions(filter) {
  const { clause, params } = reportFilter({ ...filter, basis: 'attendance' });
  const { rows } = await query(
    `SELECT ss.id AS session_id, ss.session_date, ss.start_time, ss.end_time,
            ss.title AS session_title,
            a.id, a.title, a.program_category, a.service_type, a.sub_category,
            (SELECT COUNT(*)::int FROM attendances x WHERE x.session_id = ss.id) AS n,
            (SELECT COUNT(*)::int FROM sessions z WHERE z.activity_id = ss.activity_id) AS total,
            (SELECT COUNT(*)::int FROM sessions z
              WHERE z.activity_id = ss.activity_id
                AND (z.session_date, z.start_time, z.id) <= (ss.session_date, ss.start_time, ss.id)) AS no
     FROM sessions ss
     JOIN activities a ON a.id = ss.activity_id
     ${clause}
     ORDER BY ss.session_date, ss.start_time, a.title`,
    params,
  );
  // 0 人的那一堂不上月報（颱風停課、臨時取消的課），「第幾堂」照原本排的算
  return rows.filter((r) => Number(r.n) > 0);
}

/** 有資料的月份清單，給月份下拉選單用。 */
export async function reportMonths(basis = 'event') {
  let sql;
  if (basis === 'attendance') {
    // 有排課的月份都列出來，就算還沒有人簽到也能先看
    sql = `SELECT DISTINCT to_char(session_date, 'YYYY-MM') AS month FROM sessions
           ORDER BY month DESC`;
  } else {
    sql = `SELECT DISTINCT to_char(event_date, 'YYYY-MM') AS month FROM activities
           ORDER BY month DESC`;
  }
  const { rows } = await query(sql);
  return rows.map((r) => r.month).filter(Boolean);
}

/** 目前實際用過的細分類，讓後台可以下拉挑，不用每次重打。 */
export async function usedSubCategories() {
  // 手動填入的人次也會有細分類，兩邊合起來才篩得到
  const { rows } = await query(
    `SELECT sub_category FROM activities WHERE sub_category <> ''
     UNION
     SELECT sub_category FROM manual_counts WHERE sub_category <> ''
     ORDER BY sub_category`,
  );
  return rows.map((r) => r.sub_category);
}

// ---------------------------------------------------------------- 場次

export function rowToSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    activityId: row.activity_id,
    date: row.session_date,
    startTime: row.start_time || '',
    endTime: row.end_time || '',
    title: row.title || '',
    createdAt: row.created_at,
    // 這一堂在 Google 行事曆上的事件代號（沒同步過就是空字串）
    gcalEventId: row.gcal_event_id || '',
    attendanceCount: row.attendance_count === undefined
      ? undefined : Number(row.attendance_count),
    // 這一堂是不是自己設了空間（false＝照活動的「使用空間」）
    venuesCustom: row.venues_custom === true,
    venueIds: row.venue_ids || [],
    venueNames: row.venue_names || [],
  };
}

/**
 * 設定某一堂自己用的空間。venueIds 是 null 就回到「照活動的使用空間」；
 * 是陣列（可以是空的）就用這一堂自己的。
 */
export async function setSessionVenues(sessionId, venueIds) {
  await query('DELETE FROM session_venues WHERE session_id = $1', [sessionId]);
  await query('UPDATE sessions SET venues_custom = $2 WHERE id = $1', [sessionId, Array.isArray(venueIds)]);
  for (const venueId of Array.isArray(venueIds) ? venueIds : []) {
    await query(
      `INSERT INTO session_venues (session_id, venue_id)
       SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM venues WHERE id = $2)
       ON CONFLICT DO NOTHING`,
      [sessionId, venueId],
    );
  }
}

const SESSION_SELECT = `
  SELECT s.*, COALESCE(t.n, 0) AS attendance_count,
         COALESCE(sv.ids, '{}') AS venue_ids, COALESCE(sv.names, '{}') AS venue_names
  FROM sessions s
  LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM attendances GROUP BY session_id) t
    ON t.session_id = s.id
  -- 這一堂實際用的空間（自己設的，或照活動的）
  LEFT JOIN LATERAL (
    SELECT array_agg(m.venue_id ORDER BY v.sort_order, v.name) AS ids,
           array_agg(v.name     ORDER BY v.sort_order, v.name) AS names
    FROM session_venue_map m JOIN venues v ON v.id = m.venue_id
    WHERE m.session_id = s.id
  ) sv ON TRUE
`;

export async function sessionsOf(activityId) {
  const { rows } = await query(
    `${SESSION_SELECT} WHERE s.activity_id = $1 ORDER BY s.session_date, s.start_time`,
    [activityId],
  );
  return rows.map(rowToSession);
}

export async function findSession(id) {
  const { rows } = await query(`${SESSION_SELECT} WHERE s.id = $1`, [id]);
  return rowToSession(rows[0]);
}

export async function insertSessions(list) {
  if (!list.length) return 0;
  const values = [];
  const params = [];
  list.forEach((s, i) => {
    const b = i * 6;
    values.push(`($${b + 1},$${b + 2},$${b + 3}::date,$${b + 4},$${b + 5},$${b + 6})`);
    params.push(s.id, s.activityId, s.date, s.startTime, s.endTime, s.title);
  });
  // 同一活動、同一天同一時段視為重複，直接略過不要報錯
  const { rowCount } = await query(
    `INSERT INTO sessions (id, activity_id, session_date, start_time, end_time, title, created_at)
     SELECT v.id, v.activity_id, v.session_date, v.start_time, v.end_time, v.title, now()::text
     FROM (VALUES ${values.join(',')})
       AS v(id, activity_id, session_date, start_time, end_time, title)
     ON CONFLICT (activity_id, session_date, start_time) DO NOTHING`,
    params,
  );
  return rowCount;
}

/**
 * 改場次的時間或名稱。
 * 場次代號原封不動，掛在上面的簽到紀錄才不會被牽連。
 */
export async function updateSession(id, s) {
  const { rowCount } = await query(
    `UPDATE sessions SET session_date = $2::date, start_time = $3, end_time = $4, title = $5
     WHERE id = $1`,
    [id, s.date, s.startTime, s.endTime, s.title ?? ''],
  );
  return rowCount > 0;
}

export async function deleteSession(id) {
  const { rowCount } = await query('DELETE FROM sessions WHERE id = $1', [id]);
  return rowCount > 0;
}

/** 把這一堂對應的 Google 行事曆事件代號記起來。 */
export async function setSessionEventId(id, eventId) {
  await query('UPDATE sessions SET gcal_event_id = $2 WHERE id = $1', [id, eventId || '']);
}

export async function deleteSessionsOf(activityId) {
  await query('DELETE FROM sessions WHERE activity_id = $1', [activityId]);
}

/** 場次異動後，把活動的起訖日期同步成第一場與最後一場。 */
export async function syncActivityDates(activityId) {
  await query(
    `UPDATE activities a
     SET event_date = COALESCE(x.first_date, a.event_date), end_date = x.last_date
     FROM (SELECT MIN(session_date) AS first_date, MAX(session_date) AS last_date
           FROM sessions WHERE activity_id = $1) x
     WHERE a.id = $1`,
    [activityId],
  );
  // 第一堂的日期變了，「活動當天年齡」也要跟著重算
  await refreshAgesAtEvent({ activityId });
}

/**
 * 報名紀錄上的「活動當天年齡」是報名當下算好存起來的（月報、名冊都直接讀它）。
 * 之後改了少年的生日、或活動改了日期，存著的年齡就會是錯的 —— 用這個重算。
 * 算法在 db.js 的 AGE_AT_EVENT_SQL。只改真的不一樣的那幾筆。
 */
export async function refreshAgesAtEvent({ studentId = null, activityId = null } = {}, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rowCount } = await run(
    `UPDATE registrations r SET age_at_event = ${AGE_AT_EVENT_SQL}
     FROM students s, activities a
     WHERE s.id = r.student_id AND a.id = r.activity_id
       AND ($1::text IS NULL OR r.student_id = $1)
       AND ($2::text IS NULL OR r.activity_id = $2)
       AND r.age_at_event IS DISTINCT FROM ${AGE_AT_EVENT_SQL}`,
    [studentId, activityId],
  );
  return rowCount;
}

// ---------------------------------------------------------------- 簽到

/**
 * 一段期間內的所有場次，行事曆用。
 * 帶上活動本身的資訊，前台才不用為了一格日期再去查一次活動。
 */
export async function sessionsBetween(from, to) {
  const { rows } = await query(
    `SELECT s.*, a.slug, a.title AS activity_title, a.unlisted, a.closed,
            a.capacity, a.registration_deadline, a.end_date, a.event_date,
            COALESCE(r.n, 0) AS registration_count
     FROM sessions s
     JOIN activities a ON a.id = s.activity_id
     LEFT JOIN (
       SELECT activity_id, COUNT(*) FILTER (WHERE status = 'confirmed') AS n
       FROM registrations GROUP BY activity_id
     ) r ON r.activity_id = a.id
     WHERE s.session_date BETWEEN $1::date AND $2::date
     ORDER BY s.session_date, s.start_time NULLS FIRST, a.title`,
    [from, to],
  );
  return rows.map((r) => ({
    ...rowToSession(r),
    slug: r.slug,
    activityTitle: r.activity_title,
    unlisted: r.unlisted === true,
    closed: r.closed === true,
    capacity: Number(r.capacity) || 0,
    registrationCount: Number(r.registration_count) || 0,
    registrationDeadline: r.registration_deadline || '',
    eventDate: r.event_date,
    endDate: r.end_date || r.event_date,
  }));
}

/** 今天（或指定日期）有場次的活動，簽到頁用這個列出可選課程。 */
export async function sessionsOnDate(date) {
  const { rows } = await query(
    `SELECT s.*, a.title AS activity_title, a.id AS act_id,
            COALESCE(t.n, 0) AS attendance_count
     FROM sessions s
     JOIN activities a ON a.id = s.activity_id
     LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM attendances GROUP BY session_id) t
       ON t.session_id = s.id
     WHERE s.session_date = $1::date
     ORDER BY s.start_time, a.title`,
    [date],
  );
  return rows.map((r) => ({ ...rowToSession(r), activityTitle: r.activity_title }));
}

export async function hasAttended(sessionId, studentId, client = null) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    'SELECT 1 FROM attendances WHERE session_id = $1 AND student_id = $2 LIMIT 1',
    [sessionId, studentId],
  );
  return rows.length > 0;
}

export async function insertAttendance(a) {
  await query(
    `INSERT INTO attendances
       (id, session_id, student_id, checked_in_at, method, was_registered)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [a.id, a.sessionId, a.studentId, a.checkedInAt, a.method, a.wasRegistered],
  );
  return a;
}

export async function deleteAttendance(id) {
  const { rows } = await query(
    `DELETE FROM attendances t USING students s
     WHERE t.id = $1 AND s.id = t.student_id RETURNING s.name`,
    [id],
  );
  return rows.length ? { deleted: rows[0].name } : null;
}

/** 某一場的簽到名單。 */
export async function attendanceRows(sessionId) {
  const { rows } = await query(
    `SELECT t.*, s.name, s.id_number, s.birth_date, s.profile
     FROM attendances t JOIN students s ON s.id = t.student_id
     WHERE t.session_id = $1
     ORDER BY t.checked_in_at`,
    [sessionId],
  );
  return rows;
}

/** 某個活動的出席矩陣：報名者 × 各場次是否出席。 */
export async function attendanceMatrix(activityId) {
  const { rows } = await query(
    `SELECT t.session_id, t.student_id, t.checked_in_at, t.was_registered
     FROM attendances t
     JOIN sessions s ON s.id = t.session_id
     WHERE s.activity_id = $1`,
    [activityId],
  );
  return rows;
}

/**
 * 某一個活動的出席人次分佈（居住地區、年齡、身分別、性別），依月份分開。
 *
 * 算法跟月報統計的「依出席月份」一樣：一次簽到算一人次，年齡用上課那天的年齡，
 * 居住地區與身分別看學生資料 —— 這樣每個活動的數字加起來對得回月報。
 */
export async function activityAttendanceBreakdown(activityId) {
  const dims = {
    district: "s.profile->>'district'",
    age: AGE_AT_SESSION,
    identity: "s.profile->>'identityType'",
    gender: "s.profile->>'gender'",
  };
  const out = {};
  await Promise.all(Object.entries(dims).map(async ([dim, expr]) => {
    const { rows } = await query(
      `SELECT to_char(ss.session_date, 'YYYY-MM') AS month,
              COALESCE(NULLIF(${expr}, ''), '（未填）') AS key,
              COUNT(*)::int AS count,
              COUNT(DISTINCT t.student_id)::int AS people
       FROM attendances t
       JOIN sessions ss ON ss.id = t.session_id
       JOIN students s  ON s.id = t.student_id
       WHERE ss.activity_id = $1
       GROUP BY 1, 2`,
      [activityId],
    );
    out[dim] = rows;
  }));
  return out;
}

/** 出席過這個活動但沒報名的人（現場臨時參加）。 */
export async function walkInStudents(activityId) {
  const { rows } = await query(
    `SELECT DISTINCT s.id, s.name, s.id_number, s.birth_date, s.profile
     FROM attendances t
     JOIN sessions ss ON ss.id = t.session_id
     JOIN students s  ON s.id = t.student_id
     WHERE ss.activity_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM registrations r
         WHERE r.activity_id = $1 AND r.student_id = s.id)`,
    [activityId],
  );
  return rows;
}

/** 各活動的場次數，列表要顯示「共幾堂」。 */
export async function sessionCounts() {
  const { rows } = await query(
    'SELECT activity_id, COUNT(*)::int AS n FROM sessions GROUP BY activity_id',
  );
  return new Map(rows.map((r) => [r.activity_id, r.n]));
}

/**
 * 每一堂課配上那一堂的簽到數，給「按月統計」用。
 *
 * 以場次為單位而不是以活動為單位 —— 跨月的連續性團體要能算出
 * 「這個月上了幾堂、簽到幾人次」，用活動的日期分月會整團算到第一個月。
 */
export async function sessionAttendanceRows() {
  const { rows } = await query(
    `SELECT to_char(s.session_date, 'YYYY-MM') AS month,
            s.activity_id, s.session_date, s.start_time, s.end_time, s.title,
            COALESCE(t.n, 0)::int AS attendance
     FROM sessions s
     LEFT JOIN (SELECT session_id, COUNT(*) AS n FROM attendances GROUP BY session_id) t
       ON t.session_id = s.id
     ORDER BY s.session_date, s.start_time`,
  );
  return rows;
}

/** 每個月的實際人數（同一個人來幾堂都只算一個）。 */
export async function attendancePeopleByMonth() {
  const { rows } = await query(
    `SELECT to_char(s.session_date, 'YYYY-MM') AS month,
            COUNT(DISTINCT t.student_id)::int AS people
     FROM attendances t JOIN sessions s ON s.id = t.session_id
     GROUP BY 1`,
  );
  return new Map(rows.map((r) => [r.month, r.people]));
}

// ---------------------------------------------------------------- 前後測

function rowToQuestion(row) {
  if (!row) return null;
  return {
    id: row.id,
    text: row.text,
    type: row.type,
    options: Array.isArray(row.options) ? row.options : [],
    category: row.category || '',
    archived: row.archived === true,
    sortOrder: Number(row.sort_order) || 0,
    createdAt: row.created_at,
    // 有 JOIN 統計時才有：這一題被幾個活動用過
    usedBy: row.used_by === undefined ? undefined : Number(row.used_by),
  };
}

/** 題庫全部題目（含停用的，後台自己過濾）。 */
export async function allQuestions() {
  const { rows } = await query(
    `SELECT q.*, COALESCE(u.n, 0) AS used_by
     FROM survey_questions q
     LEFT JOIN (SELECT question_id, COUNT(DISTINCT activity_id) AS n
                FROM activity_questions GROUP BY question_id) u
       ON u.question_id = q.id
     ORDER BY q.category, q.sort_order, q.created_at`,
  );
  return rows.map(rowToQuestion);
}

export async function findQuestion(id) {
  const { rows } = await query('SELECT * FROM survey_questions WHERE id = $1', [id]);
  return rowToQuestion(rows[0]);
}

export async function insertQuestion(q) {
  await query(
    `INSERT INTO survey_questions (id, text, type, options, category, archived, sort_order, created_at)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)`,
    [q.id, q.text, q.type, JSON.stringify(q.options || []), q.category || '',
      q.archived === true, Number(q.sortOrder) || 0, q.createdAt],
  );
  return findQuestion(q.id);
}

export async function updateQuestionRow(id, q) {
  await query(
    `UPDATE survey_questions
     SET text = $2, type = $3, options = $4::jsonb, category = $5,
         archived = $6, sort_order = $7
     WHERE id = $1`,
    [id, q.text, q.type, JSON.stringify(q.options || []), q.category || '',
      q.archived === true, Number(q.sortOrder) || 0],
  );
  return findQuestion(id);
}

/** 有活動用過的題目不能刪，只能停用 —— 刪了舊活動的作答就對不回題目。 */
export async function questionUsage(id) {
  const { rows } = await query(
    'SELECT COUNT(DISTINCT activity_id)::int AS n FROM activity_questions WHERE question_id = $1',
    [id],
  );
  return Number(rows[0]?.n) || 0;
}

export async function deleteQuestionRow(id) {
  const { rowCount } = await query('DELETE FROM survey_questions WHERE id = $1', [id]);
  return rowCount > 0;
}

/** 這個活動挑了哪幾題（帶題目內容，照挑選的順序）。 */
export async function questionsOfActivity(activityId) {
  const { rows } = await query(
    `SELECT q.*, aq.phase, aq.sort_order AS pick_order
     FROM activity_questions aq
     JOIN survey_questions q ON q.id = aq.question_id
     WHERE aq.activity_id = $1
     ORDER BY aq.sort_order, q.created_at`,
    [activityId],
  );
  return rows.map((r) => ({ ...rowToQuestion(r), phase: r.phase, sortOrder: Number(r.pick_order) || 0 }));
}

/** 重設這個活動的挑題。傳進來的就是最終結果。 */
export async function replaceActivityQuestions(activityId, picks) {
  await query('DELETE FROM activity_questions WHERE activity_id = $1', [activityId]);
  if (!picks.length) return questionsOfActivity(activityId);
  const values = [];
  const params = [];
  picks.forEach((p, i) => {
    const b = i * 5;
    values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5})`);
    params.push(p.id, activityId, p.questionId, p.phase, p.sortOrder);
  });
  await query(
    `INSERT INTO activity_questions (id, activity_id, question_id, phase, sort_order)
     VALUES ${values.join(',')}`,
    params,
  );
  return questionsOfActivity(activityId);
}

/** 送出一份作答。同一個人同一份重填就是覆蓋。 */
export async function upsertResponse(r) {
  if (!r.studentId) {
    // 沒報名過的人：照姓名認
    await query(
      `INSERT INTO survey_responses (id, activity_id, student_id, guest_name, phase, answers, submitted_at, session_id)
       VALUES ($1,$2,NULL,$3,$4,$5::jsonb,$6,$7)
       ON CONFLICT (activity_id, guest_name, phase, session_id) WHERE student_id IS NULL
       DO UPDATE SET answers = EXCLUDED.answers, submitted_at = EXCLUDED.submitted_at`,
      [r.id, r.activityId, r.guestName, r.phase, JSON.stringify(r.answers || {}), r.submittedAt, r.sessionId || ''],
    );
    return;
  }
  await query(
    `INSERT INTO survey_responses (id, activity_id, student_id, phase, answers, submitted_at, session_id)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)
     ON CONFLICT (activity_id, student_id, phase, session_id)
     DO UPDATE SET answers = EXCLUDED.answers, submitted_at = EXCLUDED.submitted_at`,
    [r.id, r.activityId, r.studentId, r.phase, JSON.stringify(r.answers || {}), r.submittedAt, r.sessionId || ''],
  );
}

/** 沒報名過的人填的那一份（照姓名找）。 */
export async function findGuestResponse(activityId, guestName, phase, sessionId = '') {
  const { rows } = await query(
    `SELECT * FROM survey_responses
     WHERE activity_id = $1 AND student_id IS NULL AND guest_name = $2 AND phase = $3 AND session_id = $4`,
    [activityId, guestName, phase, sessionId || ''],
  );
  const row = rows[0];
  return row ? { ...row, answers: row.answers || {}, submittedAt: row.submitted_at } : null;
}

/** sessionId：選天數報名的後測是哪一天的（其他情況空字串）。 */
export async function findResponse(activityId, studentId, phase, sessionId = '') {
  const { rows } = await query(
    `SELECT * FROM survey_responses
     WHERE activity_id = $1 AND student_id = $2 AND phase = $3 AND session_id = $4`,
    [activityId, studentId, phase, sessionId || ''],
  );
  const row = rows[0];
  return row ? { ...row, answers: row.answers || {}, submittedAt: row.submitted_at } : null;
}

/** 一個活動的所有作答，帶少年姓名。 */
/**
 * 這個活動「應該要填問卷」的人：正取的報名者，加上有來簽到過的（現場臨時參加的也算）。
 * 後台用它對出「誰還沒填」。attended＝來過幾堂，報名了卻一次都沒來的，畫面上會分開放。
 */
export async function surveyRoster(activityId) {
  const { rows } = await query(
    `WITH reg AS (
       SELECT DISTINCT student_id FROM registrations WHERE activity_id = $1 AND status = 'confirmed'
     ), att AS (
       SELECT t.student_id, COUNT(DISTINCT t.session_id)::int AS n
       FROM attendances t JOIN sessions ss ON ss.id = t.session_id
       WHERE ss.activity_id = $1
       GROUP BY t.student_id
     )
     SELECT s.id, s.name, (reg.student_id IS NOT NULL) AS registered, COALESCE(att.n, 0) AS attended
     FROM students s
     LEFT JOIN reg ON reg.student_id = s.id
     LEFT JOIN att ON att.student_id = s.id
     WHERE reg.student_id IS NOT NULL OR att.student_id IS NOT NULL
     ORDER BY s.name`,
    [activityId],
  );
  return rows.map((r) => ({
    studentId: r.id, name: r.name, registered: r.registered, attended: Number(r.attended) || 0,
  }));
}

export async function responsesOfActivity(activityId) {
  const { rows } = await query(
    `SELECT r.*, COALESCE(s.name, r.guest_name) AS name, ss.session_date
     FROM survey_responses r
     LEFT JOIN students s ON s.id = r.student_id
     LEFT JOIN sessions ss ON ss.id = NULLIF(r.session_id, '')
     WHERE r.activity_id = $1
     ORDER BY 2, r.phase, ss.session_date NULLS FIRST`,
    [activityId],
  );
  return rows.map((r) => ({
    id: r.id,
    // 沒報名過的人沒有學生編號，用姓名當代號（前後測照這個配對）
    studentId: r.student_id || `guest:${r.guest_name}`,
    guest: !r.student_id,
    name: r.name,
    phase: r.phase,
    answers: r.answers || {},
    submittedAt: r.submitted_at,
    sessionId: r.session_id || '',
    sessionDate: r.session_date || '',
  }));
}

/**
 * 選天數報名的後測：每一天「應該要填」的人＝那天正取的，加上那天有來簽到的。
 * 回傳 Map：場次 → [{ studentId, name, attended }]。
 */
export async function surveyDayRoster(activityId) {
  const { rows } = await query(
    `SELECT x.session_id, s.id AS student_id, s.name, bool_or(x.attended) AS attended
     FROM (
       SELECT d.session_id, r.student_id, FALSE AS attended
       FROM registration_days d JOIN registrations r ON r.id = d.registration_id
       WHERE r.activity_id = $1 AND r.status <> 'rejected' AND d.status = 'confirmed'
       UNION ALL
       SELECT t.session_id, t.student_id, TRUE
       FROM attendances t JOIN sessions ss ON ss.id = t.session_id
       WHERE ss.activity_id = $1
     ) x JOIN students s ON s.id = x.student_id
     GROUP BY x.session_id, s.id, s.name
     ORDER BY s.name`,
    [activityId],
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.session_id)) map.set(r.session_id, []);
    map.get(r.session_id).push({ studentId: r.student_id, name: r.name, attended: r.attended === true });
  }
  return map;
}

export async function deleteResponse(id) {
  const { rowCount } = await query('DELETE FROM survey_responses WHERE id = $1', [id]);
  return rowCount > 0;
}

// ---------------------------------------------------------------- 手動人次

function rowToManualCount(row) {
  if (!row) return null;
  return {
    id: row.id,
    month: row.month,
    // 哪一天辦的。舊資料沒填，社會局月報那邊會退回用月份第一天排序
    date: row.event_date || '',
    title: row.title,
    headcount: Number(row.headcount) || 0,
    people: Number(row.people) || 0,
    sessions: Number(row.sessions) || 0,
    generalMale: Number(row.general_male) || 0,
    generalFemale: Number(row.general_female) || 0,
    nativeMale: Number(row.native_male) || 0,
    nativeFemale: Number(row.native_female) || 0,
    programCategory: row.program_category || '',
    serviceType: row.service_type || '',
    subCategory: row.sub_category || '',
    note: row.note || '',
    createdAt: row.created_at,
    // 同一次送出的那幾列共用一個 batch，居住地區與年齡掛在 batch 上
    batchId: row.batch_id || '',
  };
}

/**
 * 手動人次。
 * 有給 filter 就照月份與分類篩，跟月報的篩選條件一致。
 */
export async function manualCounts(filter = {}) {
  const where = [];
  const params = [];
  const add = (sql, value) => {
    if (!value) return;
    params.push(value);
    where.push(sql.replace('$?', `$${params.length}`));
  };
  // 期間可以是一個月、一季或一整年
  add('month = ANY($?::text[])', filter.month ? (periodMonths(filter.month) || [filter.month]) : '');
  add('program_category = $?', filter.programCategory);
  add('service_type = $?', filter.serviceType);
  add('sub_category = $?', filter.subCategory);
  const { rows } = await query(
    `SELECT * FROM manual_counts
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY month DESC, event_date, created_at`,
    params,
  );
  return rows.map(rowToManualCount);
}

export async function findManualCount(id) {
  const { rows } = await query('SELECT * FROM manual_counts WHERE id = $1', [id]);
  return rowToManualCount(rows[0]);
}

export async function insertManualCount(c) {
  await query(
    `INSERT INTO manual_counts
       (id, month, event_date, title, headcount, people, sessions,
        general_male, general_female, native_male, native_female,
        program_category, service_type, sub_category, note, created_at, batch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [c.id, c.month, c.date || '', c.title, c.headcount, c.people, c.sessions,
      c.generalMale || 0, c.generalFemale || 0, c.nativeMale || 0, c.nativeFemale || 0,
      c.programCategory, c.serviceType, c.subCategory, c.note, c.createdAt,
      c.batchId || ''],
  );
  return findManualCount(c.id);
}

/** 一批補登的居住地區與年齡。整批取代，跟 report_entries 同一套做法。 */
export async function replaceManualCountProfiles(batchId, month, entries) {
  await withLock(`manual-profiles:${batchId}`, async () => {
    await query('DELETE FROM manual_count_profiles WHERE batch_id = $1', [batchId]);
    for (const [i, e] of entries.entries()) {
      await query(
        `INSERT INTO manual_count_profiles (id, batch_id, month, kind, label, n, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [newId(), batchId, month, e.kind, e.label, e.n, i],
      );
    }
  });
}

/** 某個月所有補登的居住地區與年齡，已經照 kind + label 加總過。 */
export async function manualCountProfiles(month) {
  // month 也可以是一季或一整年（月報統計看季／全年度時）
  const { rows } = await query(
    `SELECT kind, label, SUM(n)::int AS n
       FROM manual_count_profiles
      WHERE month = ANY($1::text[]) AND label <> ''
      GROUP BY kind, label`,
    [periodMonths(month) || [month]],
  );
  return rows.map((r) => ({ kind: r.kind, label: r.label, n: Number(r.n) || 0 }));
}

/** 那一批補登的人次全刪光了，分佈數字也不該留著。 */
export async function dropOrphanProfiles() {
  const { rowCount } = await query(
    `DELETE FROM manual_count_profiles p
      WHERE NOT EXISTS (SELECT 1 FROM manual_counts m WHERE m.batch_id = p.batch_id)`,
  );
  return rowCount;
}

/** 編輯畫面要把這一批原本填的地區與年齡帶回來。 */
export async function profilesOfBatch(batchId) {
  if (!batchId) return [];
  const { rows } = await query(
    `SELECT kind, label, n FROM manual_count_profiles
      WHERE batch_id = $1 ORDER BY kind, sort_order`,
    [batchId],
  );
  return rows.map((r) => ({ kind: r.kind, label: r.label, n: Number(r.n) || 0 }));
}

/** 同一批補登（同一個課程一起送出）的所有場次。沒有 batch 的舊資料回傳空陣列。 */
export async function manualCountsOfBatch(batchId) {
  if (!batchId) return [];
  const { rows } = await query(
    'SELECT * FROM manual_counts WHERE batch_id = $1 ORDER BY event_date, created_at', [batchId],
  );
  return rows.map(rowToManualCount);
}

/** 早期一筆一筆補的資料沒有 batch，第一次幫它填居住地區／年齡時才給一個。 */
export async function setManualCountBatch(id, batchId) {
  await query('UPDATE manual_counts SET batch_id = $2 WHERE id = $1', [id, batchId]);
}

export async function updateManualCountRow(id, c) {
  await query(
    `UPDATE manual_counts SET
       month = $2, event_date = $3, title = $4, headcount = $5, people = $6, sessions = $7,
       general_male = $8, general_female = $9, native_male = $10, native_female = $11,
       program_category = $12, service_type = $13, sub_category = $14, note = $15
     WHERE id = $1`,
    [id, c.month, c.date || '', c.title, c.headcount, c.people, c.sessions,
      c.generalMale || 0, c.generalFemale || 0, c.nativeMale || 0, c.nativeFemale || 0,
      c.programCategory, c.serviceType, c.subCategory, c.note],
  );
  return findManualCount(id);
}

export async function deleteManualCountRow(id) {
  const { rowCount } = await query('DELETE FROM manual_counts WHERE id = $1', [id]);
  return rowCount > 0;
}

/** 手動人次用過的月份，月報的月份下拉要一起列出來。 */
export async function manualCountMonths() {
  const { rows } = await query('SELECT DISTINCT month FROM manual_counts ORDER BY month DESC');
  return rows.map((r) => r.month);
}

// ---------------------------------------------------------------- 場地借用

function rowToVenue(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    note: row.note || '',
    publicNotice: row.public_notice || '',
    capacity: Number(row.capacity) || 0,
    active: row.active !== false,
    sortOrder: Number(row.sort_order) || 0,
    createdAt: row.created_at,
    // 有 JOIN 統計時才有：這個場地被借過幾次
    bookingCount: row.booking_count === undefined ? undefined : Number(row.booking_count),
  };
}

function rowToBooking(row) {
  if (!row) return null;
  return {
    id: row.id,
    venueId: row.venue_id,
    venueName: row.venue_name || '',
    date: row.booking_date,
    startTime: row.start_time || '',
    endTime: row.end_time || '',
    purpose: row.purpose || '',
    org: row.org || '',
    borrower: row.borrower || '',
    phone: row.phone || '',
    headcount: Number(row.headcount) || 0,
    equipment: row.equipment || '',
    note: row.note || '',
    status: row.status || 'booked',
    kind: row.kind || 'public',
    activityType: row.activity_type || '',
    staff: row.staff || '',
    cancelledAt: row.cancelled_at || '',
    // 從舊表匯入的那一列的時間戳記，系統裡自己登記的是空的
    sourceKey: row.source_key || '',
    createdAt: row.created_at,
  };
}

export async function allVenues() {
  const { rows } = await query(
    `SELECT v.*, COALESCE(b.n, 0) AS booking_count
     FROM venues v
     LEFT JOIN (SELECT venue_id, COUNT(*) AS n FROM bookings GROUP BY venue_id) b
       ON b.venue_id = v.id
     ORDER BY v.sort_order, v.created_at`,
  );
  return rows.map(rowToVenue);
}

// ---------------------------------------------------------------- 設定值

export async function getSetting(key) {
  const { rows } = await query('SELECT value, updated_at FROM site_settings WHERE key = $1', [key]);
  return rows[0] ? { value: rows[0].value, updatedAt: rows[0].updated_at } : null;
}

export async function setSetting(key, value, now) {
  await query(
    `INSERT INTO site_settings (key, value, updated_at) VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, JSON.stringify(value), now],
  );
}

export async function findVenue(id) {
  const { rows } = await query('SELECT * FROM venues WHERE id = $1', [id]);
  return rowToVenue(rows[0]);
}

export async function insertVenue(v) {
  await query(
    `INSERT INTO venues (id, name, note, capacity, active, sort_order, created_at, public_notice)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [v.id, v.name, v.note, v.capacity, v.active, v.sortOrder, v.createdAt, v.publicNotice || ''],
  );
  return findVenue(v.id);
}

export async function updateVenueRow(id, v) {
  await query(
    `UPDATE venues SET name = $2, note = $3, capacity = $4, active = $5, sort_order = $6,
       public_notice = $7
     WHERE id = $1`,
    [id, v.name, v.note, v.capacity, v.active, v.sortOrder, v.publicNotice || ''],
  );
  return findVenue(id);
}

export async function deleteVenueRow(id) {
  const { rowCount } = await query('DELETE FROM venues WHERE id = $1', [id]);
  return rowCount > 0;
}

const BOOKING_SELECT = `
  SELECT b.*, v.name AS venue_name
  FROM bookings b JOIN venues v ON v.id = b.venue_id
`;

/** 借用紀錄。可以只看某個月、某個場地，或只看有效的。 */
export async function bookingRows(filter = {}) {
  const where = [];
  const params = [];
  const add = (sql, value) => {
    if (!value) return;
    params.push(value);
    where.push(sql.replace('$?', `$${params.length}`));
  };
  add("to_char(b.booking_date, 'YYYY-MM') = $?", filter.month);
  add('b.venue_id = $?', filter.venueId);
  add('b.status = $?', filter.status);
  add('b.kind = $?', filter.kind);
  add('b.phone = $?', filter.phone);
  add('b.booking_date <= $?::date', filter.to);
  if (filter.from) { params.push(filter.from); where.push(`b.booking_date >= $${params.length}`); }

  const { rows } = await query(
    `${BOOKING_SELECT}
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY b.booking_date, b.start_time`,
    params,
  );
  return rows.map(rowToBooking);
}

export async function findBooking(id) {
  const { rows } = await query(`${BOOKING_SELECT} WHERE b.id = $1`, [id]);
  return rowToBooking(rows[0]);
}

/** 同一個場地、同一天，還沒取消的其他借用（拿來比時段有沒有撞到）。 */
export async function bookingsOnDate(venueId, date, excludeId = null) {
  const { rows } = await query(
    `${BOOKING_SELECT}
     WHERE b.venue_id = $1 AND b.booking_date = $2::date AND b.status = 'booked'
       AND ($3::text IS NULL OR b.id <> $3)
     ORDER BY b.start_time`,
    [venueId, date, excludeId],
  );
  return rows.map(rowToBooking);
}

/** 這一天所有場地的有效借用（畫借用表、檢查全館衝突都用得到）。 */
export async function bookingsOnDay(date) {
  const { rows } = await query(
    `${BOOKING_SELECT}
     WHERE b.booking_date = $1::date AND b.status IN ('booked','closed')
     ORDER BY b.start_time`,
    [date],
  );
  return rows.map(rowToBooking);
}

function insertBookingSql(run, b) {
  return run(
    `INSERT INTO bookings
       (id, venue_id, booking_date, start_time, end_time, purpose, org, borrower,
        phone, headcount, equipment, note, status, created_at,
        kind, activity_type, staff, source_key)
     VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
    [b.id, b.venueId, b.date, b.startTime, b.endTime, b.purpose, b.org, b.borrower,
      b.phone, b.headcount, b.equipment, b.note, b.status, b.createdAt,
      b.kind || 'public', b.activityType || '', b.staff || '', b.sourceKey || ''],
  );
}

export async function insertBooking(b) {
  await insertBookingSql(query, b);
  return findBooking(b.id);
}

/** 在呼叫端開好的 transaction 裡寫好幾筆（要嘛全部寫進去、要嘛一筆都不算）。 */
export async function insertBookingsTx(client, list) {
  for (const b of list) await insertBookingSql((text, params) => client.query(text, params), b);
}

export async function updateBookingRow(id, b) {
  await query(
    `UPDATE bookings SET
       venue_id = $2, booking_date = $3::date, start_time = $4, end_time = $5,
       purpose = $6, org = $7, borrower = $8, phone = $9, headcount = $10,
       equipment = $11, note = $12, status = $13, cancelled_at = $14
     WHERE id = $1`,
    [id, b.venueId, b.date, b.startTime, b.endTime, b.purpose, b.org, b.borrower,
      b.phone, b.headcount, b.equipment, b.note, b.status, b.cancelledAt || ''],
  );
  return findBooking(id);
}

export async function deleteBookingRow(id) {
  const { rowCount } = await query('DELETE FROM bookings WHERE id = $1', [id]);
  return rowCount > 0;
}

/** 有借用紀錄的月份，月份下拉用。 */
export async function bookingMonths() {
  // 活動佔用的場地也算借用紀錄，月份清單要把有活動佔場地的月份一起列進來
  const { rows } = await query(
    `SELECT to_char(booking_date, 'YYYY-MM') AS month FROM bookings
     UNION
     SELECT to_char(s.session_date, 'YYYY-MM') FROM sessions s
       JOIN session_venue_map av ON av.session_id = s.id
     ORDER BY month DESC`,
  );
  return rows.map((r) => r.month).filter(Boolean);
}

/**
 * 活動佔用的場地，一堂課 × 一間場地一列，形狀跟借用紀錄一樣，
 * 後台場地借用頁的清單、使用統計、下載都直接跟借用紀錄放在一起。
 *
 * 人數是那一堂實際簽到的人數（還沒上的課就是 0）—— 跟社會局月報同一個算法。
 */
export async function activityVenueSessions(filter = {}) {
  const where = [];
  const params = [];
  if (filter.month) { params.push(filter.month); where.push(`to_char(s.session_date, 'YYYY-MM') = $${params.length}`); }
  if (filter.venueId) { params.push(filter.venueId); where.push(`av.venue_id = $${params.length}`); }
  const { rows } = await query(
    `SELECT s.id AS session_id, s.session_date, s.start_time, s.end_time,
            a.id AS activity_id, a.title, a.event_time, a.staff,
            v.id AS venue_id, v.name AS venue_name,
            (SELECT COUNT(*)::int FROM attendances t WHERE t.session_id = s.id) AS attended
     FROM sessions s
     JOIN activities a ON a.id = s.activity_id
     JOIN session_venue_map av ON av.session_id = s.id
     JOIN venues v ON v.id = av.venue_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY s.session_date, s.start_time`,
    params,
  );
  return rows.map((r) => ({
    id: `activity:${r.session_id}:${r.venue_id}`,
    kind: 'activity',
    status: 'booked',
    activityId: r.activity_id,
    sessionId: r.session_id,
    date: r.session_date,
    // 沒填時間的那一堂，在場地衝突判斷裡是當整天佔用；這裡照實寫「整天」
    startTime: r.start_time || '',
    endTime: r.end_time || '',
    allDay: !r.start_time,
    venueId: r.venue_id,
    venueName: r.venue_name,
    purpose: r.title,
    org: '',
    borrower: '培力園活動',
    phone: '',
    headcount: Number(r.attended) || 0,
    activityType: '活動',
    equipment: '',
    staff: r.staff || '',
    note: '人數是當天實際簽到人數',
  }));
}

// -------------------------------------------------- 社會局月報用的兩份查詢

/**
 * 活動明細：一堂課一列。
 *
 * 社會局那份表是「一場一列」，所以查的是 sessions 而不是 activities ——
 * 連續性團體（例如每週的社團）在表上本來就會出現好幾列。
 *
 * 人數照實際簽到算，再依「性別 × 身分別」拆成四格。身分別只有
 * 原住民要另外列，新住民與一般都算在一般生（社會局的表只有這兩欄）。
 */
export async function bureauActivitySessions(month) {
  const { rows } = await query(
    `SELECT s.id, s.session_date, a.title, a.service_type, a.sub_category,
            COUNT(*) FILTER (
              WHERE st.profile->>'identityType' <> '原住民' AND st.profile->>'gender' = '男'
            )::int AS general_male,
            COUNT(*) FILTER (
              WHERE st.profile->>'identityType' <> '原住民' AND st.profile->>'gender' = '女'
            )::int AS general_female,
            COUNT(*) FILTER (
              WHERE st.profile->>'identityType' = '原住民' AND st.profile->>'gender' = '男'
            )::int AS native_male,
            COUNT(*) FILTER (
              WHERE st.profile->>'identityType' = '原住民' AND st.profile->>'gender' = '女'
            )::int AS native_female,
            COUNT(*)::int AS total,
            COUNT(t.id)::int AS attended
     FROM sessions s
     JOIN activities a ON a.id = s.activity_id
     LEFT JOIN attendances t ON t.session_id = s.id
     LEFT JOIN students st   ON st.id = t.student_id
     WHERE to_char(s.session_date, 'YYYY-MM') = $1
     GROUP BY s.id, s.session_date, a.title, a.service_type, a.sub_category, a.event_date
     ORDER BY a.event_date, a.title, s.session_date`,
    [month],
  );
  return rows.map((r) => ({
    date: r.session_date,
    title: r.title,
    serviceType: r.service_type || '',
    subCategory: r.sub_category || '',
    generalMale: r.general_male,
    generalFemale: r.general_female,
    nativeMale: r.native_male,
    nativeFemale: r.native_female,
    // 沒有人簽到的那一場，四格都是 0（LEFT JOIN 會留下一列空的）
    total: r.total && r.general_male + r.general_female + r.native_male + r.native_female,
    // 實際簽到幾人（含沒填性別的）：0 的那一堂不上月報
    attended: r.attended,
  }));
}

/**
 * 場地使用：外面的人登記的借用，加上培力園自己活動佔用的場次。
 *
 * 兩邊分開回傳，報表上會加起來，但分開才看得出哪些是外借、
 * 哪些是自己的活動（社工核對數字時會想知道）。
 */
export async function bureauVenueUsage(month) {
  const [booked, activity] = await Promise.all([
    query(
      `SELECT v.name AS venue_name, COUNT(*)::int AS times,
              COALESCE(SUM(b.headcount), 0)::int AS people
       FROM bookings b JOIN venues v ON v.id = b.venue_id
       WHERE to_char(b.booking_date, 'YYYY-MM') = $1 AND b.status = 'booked'
       GROUP BY v.name`,
      [month],
    ),
    // 一堂課用到兩個空間就兩個空間各算一次 —— 場地使用率本來就是分開看的
    query(
      `SELECT v.name AS venue_name, COUNT(DISTINCT s.id)::int AS times,
              COALESCE(SUM(att.n), 0)::int AS people
       FROM sessions s
       JOIN session_venue_map av ON av.session_id = s.id
       JOIN venues v ON v.id = av.venue_id
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS n FROM attendances t WHERE t.session_id = s.id
       ) att ON TRUE
       -- 0 人的那一堂（停課、取消）沒有真的用到場地，不算次數
       WHERE to_char(s.session_date, 'YYYY-MM') = $1 AND att.n > 0
       GROUP BY v.name`,
      [month],
    ),
  ]);
  const shape = (rows) => rows.map((r) => ({
    venueName: r.venue_name, times: r.times, people: r.people,
  }));
  return { booked: shape(booked.rows), activity: shape(activity.rows) };
}

// -------------------------------------------------- 園方的舊月報檔

/** 目前存著的舊月報（沒有就回 null）。withData：要不要連檔案本身一起拿。 */
export async function bureauArchive({ withData = false } = {}) {
  const { rows } = await query(
    `SELECT id, filename, sheets, uploaded_at${withData ? ', data' : ''}
       FROM bureau_archive WHERE id = 'current'`,
  );
  const row = rows[0];
  if (!row) return null;
  return {
    filename: row.filename,
    sheets: row.sheets ? row.sheets.split(',') : [],
    uploadedAt: row.uploaded_at,
    ...(withData ? { data: row.data } : {}),
  };
}

/** 換成新的一份（只留一份）。 */
export async function saveBureauArchive({ filename, sheets, data, uploadedAt }) {
  await query(
    `INSERT INTO bureau_archive (id, filename, sheets, data, uploaded_at)
     VALUES ('current', $1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE
       SET filename = EXCLUDED.filename, sheets = EXCLUDED.sheets,
           data = EXCLUDED.data, uploaded_at = EXCLUDED.uploaded_at`,
    [filename, sheets.join(','), data, uploadedAt],
  );
}

export async function deleteBureauArchive() {
  await query("DELETE FROM bureau_archive WHERE id = 'current'");
}

// -------------------------------------------------- 月報的手填欄位

function rowToReportEntry(row) {
  return {
    id: row.id,
    month: row.month,
    kind: row.kind,
    date: row.entry_date || '',
    label: row.label || '',
    numbers: [row.n1, row.n2, row.n3, row.n4].map((n) => Number(n) || 0),
  };
}

/** 某個月的手填欄位。不指定 kind 就全部拿。 */
export async function reportEntries(month, kind = '') {
  const params = [month];
  let where = 'month = $1';
  if (kind) { params.push(kind); where += ' AND kind = $2'; }
  const { rows } = await query(
    `SELECT * FROM report_entries WHERE ${where} ORDER BY kind, sort_order, entry_date, created_at`,
    params,
  );
  return rows.map(rowToReportEntry);
}

/**
 * 某一塊在這個月「之前」最近一次填過的名稱清單（例如會議那塊的同工名字）。
 *
 * 同工每個月都是同一批人，新的月份直接沿用上一次的名單 ——
 * 有人離職或新進，社工在某個月改一次，之後的月份就跟著新名單走，
 * 不必每次都重打，也不用找工程師改程式。
 */
export async function latestEntryLabels(kind, month) {
  const { rows } = await query(
    `SELECT label FROM report_entries
     WHERE kind = $1 AND label <> ''
       AND month = (SELECT MAX(month) FROM report_entries WHERE kind = $1 AND month < $2)
     ORDER BY sort_order, created_at`,
    [kind, month],
  );
  return rows.map((r) => r.label);
}

/**
 * 整批換掉某個月某一種的內容。
 *
 * 這些欄位是月底一次填完的，不是一筆一筆長出來的，所以用「整批取代」
 * 比一筆一筆新增刪除單純得多 —— 前台送出整張表，這裡先刪再寫。
 */
export async function replaceReportEntries(month, kind, entries) {
  // withLock 順便開了 transaction，而且兩個人同時存同一塊時不會互相蓋掉
  return withLock(`report-extra:${month}:${kind}`, async (client) => {
    await client.query('DELETE FROM report_entries WHERE month = $1 AND kind = $2', [month, kind]);
    for (const [i, e] of entries.entries()) {
      await client.query(
        `INSERT INTO report_entries
           (id, month, kind, entry_date, label, n1, n2, n3, n4, sort_order, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [e.id, month, kind, e.date || '', e.label || '',
          e.numbers[0] || 0, e.numbers[1] || 0, e.numbers[2] || 0, e.numbers[3] || 0,
          i, e.createdAt],
      );
    }
    return entries.length;
  });
}

/** 有手填資料的月份，月份下拉要一起列出來。 */
export async function reportEntryMonths() {
  const { rows } = await query(
    'SELECT DISTINCT month FROM report_entries ORDER BY month DESC',
  );
  return rows.map((r) => r.month).filter(Boolean);
}

/**
 * 重新匯入時，把舊表那一筆的內容蓋回已經存在的那一列。
 *
 * 只動匯入會帶來的欄位，id 與建立時間留著 —— 這樣借用的網址、
 * 之前在系統裡對它做過的事都不會斷掉。
 */
export async function applyImportedBooking(id, b) {
  await query(
    `UPDATE bookings SET
       venue_id = $2, booking_date = $3::date, start_time = $4, end_time = $5,
       purpose = $6, org = $7, borrower = $8, phone = $9, headcount = $10,
       equipment = $11, status = $12, kind = $13, activity_type = $14,
       source_key = $15
     WHERE id = $1`,
    [id, b.venueId, b.date, b.startTime, b.endTime, b.purpose, b.org, b.borrower,
      b.phone, b.headcount, b.equipment, b.status, b.kind, b.activityType, b.sourceKey],
  );
  return findBooking(id);
}
