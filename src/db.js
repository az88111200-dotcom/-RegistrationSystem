// Postgres 連線與資料表結構。
//
// 為什麼要用資料庫：Vercel 是 serverless，檔案系統唯讀且用完即丟，
// 資料一定要放在外部。這裡用 Postgres（Neon 免費額度就夠用）。
//
// 本機開發：設 DATABASE_URL=postgres://postgres:test@localhost:5432/peiliyuan
// Vercel：在專案設定裡加 DATABASE_URL 環境變數（接 Neon 會自動帶入）

import pg from 'pg';

const { Pool } = pg;

// DATE 欄位預設會被轉成 JS Date 物件，再轉回字串時會被時區推移一天。
// 直接拿原始的 YYYY-MM-DD 字串最安全，系統其他地方也都用字串比對日期。
pg.types.setTypeParser(1082, (value) => value);

// Neon 等雲端 Postgres 都要 TLS；本機 localhost 不用。
function poolConfig() {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!connectionString) {
    throw new Error(
      '找不到 DATABASE_URL 環境變數。\n'
      + '本機測試：DATABASE_URL=postgres://postgres:test@localhost:5432/peiliyuan node server.js\n'
      + 'Vercel：到專案 Settings → Environment Variables 加上 DATABASE_URL。',
    );
  }
  const isLocal = /@(localhost|127\.0\.0\.1)/.test(connectionString);
  return {
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: true },
    // serverless 每個實例只需要少量連線，開太多會把 Neon 的連線數吃光
    max: Number(process.env.PG_POOL_MAX || 3),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
  };
}

let pool = null;

/** 取得連線池。serverless 環境下同一個實例會重複使用。 */
export function getPool() {
  if (!pool) pool = new Pool(poolConfig());
  return pool;
}

export function query(text, params) {
  return getPool().query(text, params);
}

/**
 * 在一個交易裡執行，並對整份資料上鎖。
 *
 * 報名的流程是「先讀名額、再寫入」，如果兩個少年同時按送出，
 * 沒有鎖的話會兩個人都讀到「還有 1 個名額」而一起報名成功。
 * 用 advisory lock 把同一個活動的寫入排成一列，就不會超收。
 */
export async function withLock(lockKey, fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [hashLockKey(lockKey)]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 同一個 transaction 裡一次拿好幾把鎖（例如社工一次鎖好幾天的場地）。
 *
 * 鎖名先排序再依序拿 —— 兩個人同時各拿一組、順序不同的話會互等到死。
 * fn 拿到 client，在裡面寫的東西要嘛全部成功、要嘛全部不算。
 */
export async function withLocks(lockKeys, fn) {
  const keys = [...new Set(lockKeys)].sort();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const key of keys) {
      await client.query('SELECT pg_advisory_xact_lock($1)', [hashLockKey(key)]);
    }
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** 把字串鎖名轉成 advisory lock 需要的 64 位元整數。 */
function hashLockKey(key) {
  let h = 0n;
  for (const ch of String(key)) {
    h = (h * 131n + BigInt(ch.codePointAt(0))) % 9223372036854775783n;
  }
  return h.toString();
}

/**
 * 報名紀錄上的「活動當天年齡」：用少年生日 s 跟活動第一堂日期 a 算。
 * 跟 util.js 的 ageOn() + ageBucket() 算法一樣：足歲，11 以下、19 以上併成一級。
 * repo.js 改生日、改活動日期時用它重算；下面的 SCHEMA 開機時也用它把舊的錯資料修好。
 */
export const AGE_AT_EVENT_SQL = `
  CASE
    WHEN s.birth_date > a.event_date THEN ''
    WHEN date_part('year', age(a.event_date, s.birth_date)) <= 11 THEN '11歲以下'
    WHEN date_part('year', age(a.event_date, s.birth_date)) >= 19 THEN '19歲以上'
    ELSE date_part('year', age(a.event_date, s.birth_date))::int::text
  END`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activities (
  id                      TEXT PRIMARY KEY,
  slug                    TEXT NOT NULL UNIQUE,
  title                   TEXT NOT NULL,
  summary                 TEXT NOT NULL DEFAULT '',
  description             TEXT NOT NULL DEFAULT '',
  event_date              DATE NOT NULL,
  event_time              TEXT NOT NULL DEFAULT '',
  location                TEXT NOT NULL DEFAULT '',
  gathering_place         TEXT NOT NULL DEFAULT '',
  capacity                INTEGER NOT NULL DEFAULT 0,
  registration_deadline   DATE,
  contact                 TEXT NOT NULL DEFAULT '',
  closed                  BOOLEAN NOT NULL DEFAULT FALSE,
  -- 給工作人員做月報統計用的分類，前台看不到
  program_category        TEXT NOT NULL DEFAULT '',
  service_type            TEXT NOT NULL DEFAULT '',
  sub_category            TEXT NOT NULL DEFAULT '',
  -- 最後一場的日期。單日活動等於 event_date，連續性課程是最後一堂
  end_date                DATE,
  -- 額滿之後還能不能排候補，以及候補要收幾個（0 = 不限）
  waitlist_open           BOOLEAN NOT NULL DEFAULT TRUE,
  waitlist_capacity       INTEGER NOT NULL DEFAULT 0,
  -- 封閉式團體：不列在前台的活動清單，只有拿到連結的人進得去
  unlisted                BOOLEAN NOT NULL DEFAULT FALSE,
  is_club                 BOOLEAN NOT NULL DEFAULT FALSE,
  -- 招收年齡（0 = 不限）。年齡不符仍然可以報名，只是錄取順序往後排
  min_age                 INTEGER NOT NULL DEFAULT 0,
  max_age                 INTEGER NOT NULL DEFAULT 0,
  created_at              TEXT NOT NULL
);

ALTER TABLE activities ADD COLUMN IF NOT EXISTS end_date DATE;

ALTER TABLE activities ADD COLUMN IF NOT EXISTS waitlist_open     BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS waitlist_capacity INTEGER NOT NULL DEFAULT 0;

ALTER TABLE activities ADD COLUMN IF NOT EXISTS program_category TEXT NOT NULL DEFAULT '';
ALTER TABLE activities ADD COLUMN IF NOT EXISTS service_type     TEXT NOT NULL DEFAULT '';
ALTER TABLE activities ADD COLUMN IF NOT EXISTS sub_category     TEXT NOT NULL DEFAULT '';

ALTER TABLE activities ADD COLUMN IF NOT EXISTS unlisted BOOLEAN NOT NULL DEFAULT FALSE;
-- 社團＝經常性活動（樂團、舞蹈社這種一開就是一整期的），
-- 後台的活動列表把它們獨立成一個分頁，不跟一次性的活動混在一起
ALTER TABLE activities ADD COLUMN IF NOT EXISTS is_club BOOLEAN NOT NULL DEFAULT FALSE;
-- 負責工作人員的代號（W/H/V/J/R/L，可以多個；ALL＝全園）。
-- 只給工作人員看，不會出現在前台；行事曆的事件顏色也照這個分。
ALTER TABLE activities ADD COLUMN IF NOT EXISTS staff TEXT NOT NULL DEFAULT '';

-- 這個活動用園裡哪一個空間（練團室、舞蹈教室…）。
-- 空白＝不在園內或不指定，地點就看 location 那一欄自由填寫的文字。
ALTER TABLE activities ADD COLUMN IF NOT EXISTS venue_id TEXT NOT NULL DEFAULT '';

ALTER TABLE activities ADD COLUMN IF NOT EXISTS min_age INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS max_age INTEGER NOT NULL DEFAULT 0;

-- 月報要依活動月份與分類篩選，先建好索引
CREATE INDEX IF NOT EXISTS activities_event_date_idx ON activities (event_date);

-- 場次：一個活動有 1..N 場。
-- 單日活動＝只有一場；連續性課程（例如水電課 7-8 月每週三）＝很多場。
-- 統一用這個結構，月報與簽到才不用分兩套邏輯。
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  activity_id   TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  session_date  DATE NOT NULL,
  start_time    TEXT NOT NULL DEFAULT '',
  end_time      TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  UNIQUE (activity_id, session_date, start_time)
);

-- 這一堂在 Google 行事曆上對應的事件，改日期或刪活動時要靠它找回去
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS gcal_event_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS sessions_activity_idx ON sessions (activity_id);
CREATE INDEX IF NOT EXISTS sessions_date_idx     ON sessions (session_date);

CREATE TABLE IF NOT EXISTS students (
  id            TEXT PRIMARY KEY,
  -- 身分證字號是一個人的唯一識別，用它判斷是不是老朋友
  id_number     TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  birth_date    DATE NOT NULL,
  profile       JSONB NOT NULL,
  -- 後台搜尋用的小寫字串，寫入時一併算好。
  -- 裡面也放了民國生日，社工才能直接用「99/10/14」查得到人。
  search_text   TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

ALTER TABLE students ADD COLUMN IF NOT EXISTS search_text TEXT NOT NULL DEFAULT '';

-- 老朋友快速報名要用姓名 + 身分證 + 生日三項比對，建索引加速
CREATE INDEX IF NOT EXISTS students_lookup_idx ON students (id_number, name, birth_date);

CREATE TABLE IF NOT EXISTS registrations (
  id            TEXT PRIMARY KEY,
  activity_id   TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  student_id    TEXT NOT NULL REFERENCES students(id)  ON DELETE CASCADE,
  answers       JSONB NOT NULL,
  age_at_event  TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  registered_at TEXT NOT NULL,
  -- confirmed = 正取，waitlist = 候補（順序照 registered_at 排），
  -- rejected = 工作人員勾了「不錄取」：不佔名額、不能簽到，紀錄留著備查。
  status        TEXT NOT NULL DEFAULT 'confirmed',
  -- 同一個人不能重複報名同一個活動，交給資料庫把關最保險
  UNIQUE (activity_id, student_id)
);

ALTER TABLE registrations ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'confirmed';

CREATE INDEX IF NOT EXISTS registrations_activity_idx ON registrations (activity_id);
CREATE INDEX IF NOT EXISTS registrations_status_idx ON registrations (activity_id, status, registered_at);
CREATE INDEX IF NOT EXISTS registrations_student_idx  ON registrations (student_id);

-- 報名時可以選要參加哪幾天的活動（activities.pick_days）：一個人報了哪幾天、
-- 每一天各自是正取還是候補。名額是每一天各自算（每天都套用活動的名額）。
-- 不是 pick_days 的活動不用這張表，整個活動報一次，跟以前一樣。
ALTER TABLE activities ADD COLUMN IF NOT EXISTS pick_days BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS registration_days (
  registration_id TEXT NOT NULL REFERENCES registrations(id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL REFERENCES sessions(id)      ON DELETE CASCADE,
  -- confirmed = 這一天正取，waitlist = 這一天候補（順序照報名時間）
  status          TEXT NOT NULL DEFAULT 'confirmed',
  PRIMARY KEY (registration_id, session_id)
);
CREATE INDEX IF NOT EXISTS registration_days_session_idx ON registration_days (session_id, status);

-- 簽到紀錄。每一筆＝某個人在某一場出席，月報的「出席人次」就是數這張表。
CREATE TABLE IF NOT EXISTS attendances (
  id             TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  student_id     TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  checked_in_at  TEXT NOT NULL,
  -- qr：少年自己掃碼簽到；manual：工作人員在後台代簽
  method         TEXT NOT NULL DEFAULT 'qr',
  -- 簽到當下是否有報名。現場臨時來的人也能簽到，但要標記出來
  was_registered BOOLEAN NOT NULL DEFAULT TRUE,
  -- 同一個人同一場只能簽到一次，交給資料庫把關
  UNIQUE (session_id, student_id)
);

CREATE INDEX IF NOT EXISTS attendances_session_idx ON attendances (session_id);
CREATE INDEX IF NOT EXISTS attendances_student_idx ON attendances (student_id);

-- ---------------------------------------------------------------- 前後測

-- 題庫。每個活動的問題都不一樣，但都是從這裡挑出來的，
-- 所以題目本身只寫一次，活動只記「用了哪幾題」。
CREATE TABLE IF NOT EXISTS survey_questions (
  id          TEXT PRIMARY KEY,
  text        TEXT NOT NULL,
  -- scale：1-5 量表（前後測要算進步幾分，靠的就是這種題）
  -- single / multi：單選、複選；text：開放式問答（自由填寫）
  type        TEXT NOT NULL DEFAULT 'scale',
  options     JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- 自己分的類別（例如：自我效能、人際、情緒），挑題時好找
  category    TEXT NOT NULL DEFAULT '',
  -- 停用而不是刪掉 —— 舊活動的作答還指著這一題，刪了歷史就對不起來
  archived    BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS survey_questions_order_idx
  ON survey_questions (archived, sort_order, created_at);

-- 這個活動挑了哪幾題、順序、前測問還是後測問。
CREATE TABLE IF NOT EXISTS activity_questions (
  id          TEXT PRIMARY KEY,
  activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  question_id TEXT NOT NULL REFERENCES survey_questions(id) ON DELETE CASCADE,
  -- pre：只放前測　post：只放後測　both：前後測都問（要比較的題目用這個）
  phase       TEXT NOT NULL DEFAULT 'both',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  UNIQUE (activity_id, question_id)
);

CREATE INDEX IF NOT EXISTS activity_questions_activity_idx
  ON activity_questions (activity_id, sort_order);

-- 一份作答＝某個人、某個活動、前測或後測。
-- UNIQUE 讓同一個人同一份只會有一筆，重填就是覆蓋，不會累積一堆。
CREATE TABLE IF NOT EXISTS survey_responses (
  id           TEXT PRIMARY KEY,
  activity_id  TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  student_id   TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  phase        TEXT NOT NULL,
  answers      JSONB NOT NULL DEFAULT '{}'::jsonb,
  submitted_at TEXT NOT NULL,
  UNIQUE (activity_id, student_id, phase)
);

-- 選天數報名的活動：後測是「每一天」各填一份（那天有來的人填那天的），
-- 所以同一個人同一份問卷可以有好幾筆，用 session_id 分開。其他情況 session_id 是空字串。
ALTER TABLE survey_responses ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE survey_responses DROP CONSTRAINT IF EXISTS survey_responses_activity_id_student_id_phase_key;
CREATE UNIQUE INDEX IF NOT EXISTS survey_responses_one_per_day
  ON survey_responses (activity_id, student_id, phase, session_id);

CREATE INDEX IF NOT EXISTS survey_responses_activity_idx
  ON survey_responses (activity_id, phase);

-- 沒報名過任何活動的人也能填前後測（每個活動自己決定要不要開放，activities.survey_guests）。
-- 這種人系統裡沒有學生資料，只記他填的姓名（guest_name），student_id 留空；
-- 不另外建一筆學生，才不會跑進學生總表、月報的人數。同一個姓名重填一樣是覆蓋。
ALTER TABLE survey_responses ALTER COLUMN student_id DROP NOT NULL;
ALTER TABLE survey_responses ADD COLUMN IF NOT EXISTS guest_name TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS survey_responses_guest_one_per_day
  ON survey_responses (activity_id, guest_name, phase, session_id) WHERE student_id IS NULL;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS survey_guests BOOLEAN NOT NULL DEFAULT FALSE;

-- 前後測各自可以獨立開關：上課前開前測，最後一堂再開後測。
ALTER TABLE activities ADD COLUMN IF NOT EXISTS pre_survey_open  BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE activities ADD COLUMN IF NOT EXISTS post_survey_open BOOLEAN NOT NULL DEFAULT FALSE;

-- ---------------------------------------------------------------- 手動人次

-- 跟別的單位合辦的活動，現場常常沒辦法讓每個人掃碼簽到
-- （場地是別人的、名單在對方手上、時間趕）。
-- 這種只好由工作人員自己把人次填進來，月報才不會少算服務量。
--
-- 這張表跟活動、報名都沒有關聯 —— 它就是一筆「某個月、某個活動、幾人次」的
-- 手寫紀錄。分開存才看得出月報裡哪些數字是系統算的、哪些是人填的。
CREATE TABLE IF NOT EXISTS manual_counts (
  id               TEXT PRIMARY KEY,
  -- 這筆人次算在哪個月（YYYY-MM）
  month            TEXT NOT NULL,
  title            TEXT NOT NULL,
  -- 服務人次；people 是實際人數（不重複計算的人頭），不知道就填 0
  headcount        INTEGER NOT NULL DEFAULT 0,
  people           INTEGER NOT NULL DEFAULT 0,
  -- 場次數，例如跟學校合辦連上三週就填 3
  sessions         INTEGER NOT NULL DEFAULT 1,
  -- 跟活動同一套分類，月報篩選才篩得到
  program_category TEXT NOT NULL DEFAULT '',
  service_type     TEXT NOT NULL DEFAULT '',
  sub_category     TEXT NOT NULL DEFAULT '',
  -- 合作單位、為什麼沒有簽到紀錄，寫在這裡備查
  note             TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS manual_counts_month_idx ON manual_counts (month);

/*
 * 一開始手動人次是「一個月一筆」的總量，但交給社會局的月報要的是
 * 「一場一列、而且人數要拆成一般生男女與原住民男女」。
 *
 * 像烘焙課這種一個月上好幾次、每次來的人都不一樣的課程，用總量填
 * 根本對不進那張表，所以補上日期與四個分格。舊資料沒有這些欄位，
 * 日期留白、四格都是 0，headcount 仍然是原本填的數字。
 */
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS event_date     TEXT NOT NULL DEFAULT '';
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS general_male   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS general_female INTEGER NOT NULL DEFAULT 0;
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS native_male    INTEGER NOT NULL DEFAULT 0;
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS native_female  INTEGER NOT NULL DEFAULT 0;

/*
 * 一次補一個課程會送出好幾列（烘焙課一個月上四次就是四列）。
 * batch_id 把同一次送出的那幾列綁在一起，居住地區與年齡才掛得上去 ——
 * 那兩份是整個課程一起算的，不是一場一份。
 *
 * 舊資料沒有 batch_id，留白，各自是自己一批。
 */
ALTER TABLE manual_counts ADD COLUMN IF NOT EXISTS batch_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS manual_counts_batch_idx ON manual_counts (batch_id);

/*
 * 補登人次的居住地區與年齡。
 *
 * 補登的課沒有個別的報名資料，系統算不出這些人住哪、幾歲，但月報的
 * 三張分佈表要這些數字，所以補登的時候順手填 —— 那時候社工手上才有
 * 簽到單。身分別不用存，補登已經分過一般生與原住民，換算得出來。
 *
 * 跟著 batch 走：那一批補登被刪光，這裡也跟著清掉，不會留下孤兒數字。
 */
CREATE TABLE IF NOT EXISTS manual_count_profiles (
  id         TEXT PRIMARY KEY,
  batch_id   TEXT NOT NULL,
  month      TEXT NOT NULL,
  -- district（居住地區）／age（年齡）
  kind       TEXT NOT NULL,
  label      TEXT NOT NULL,
  n          INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS manual_count_profiles_month_idx ON manual_count_profiles (month, kind);
CREATE INDEX IF NOT EXISTS manual_count_profiles_batch_idx ON manual_count_profiles (batch_id);

/*
 * 月報上那幾塊只能手填的欄位：參訪單位、外部資源連結、會議與教育訓練、
 * FB／IG 數據。本來沒地方記，社工每個月要另外翻紀錄再打進 Excel。
 *
 * 四種東西的形狀不一樣（有的要日期、有的一列四個數字），但都是
 * 「某個月的某一種、一列一筆」，所以共用一張表，用 kind 分。
 * 每一種各自用到幾個數字、每個數字叫什麼，寫在 src/report-extras.js。
 */

CREATE TABLE IF NOT EXISTS report_entries (
  id         TEXT PRIMARY KEY,
  month      TEXT NOT NULL,
  -- visit（參訪單位）／community（外部資源連結）／meeting（會議與教育訓練）
  -- ／fb／ig
  kind       TEXT NOT NULL,
  -- 參訪與社區工作要填日期，其餘留白
  entry_date TEXT NOT NULL DEFAULT '',
  -- 單位名稱或同工姓名；fb／ig 用不到
  label      TEXT NOT NULL DEFAULT '',
  n1         INTEGER NOT NULL DEFAULT 0,
  n2         INTEGER NOT NULL DEFAULT 0,
  n3         INTEGER NOT NULL DEFAULT 0,
  n4         INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS report_entries_month_idx ON report_entries (month, kind);

-- 園方自己做的舊月報（系統開始用之前的月份）。
-- 整個 Excel 原封不動存一份，下載社會局月報時，那幾個月直接用他們的原表
-- （內容、格式、公式都不動），之後的月份才由系統產生。只會有一份（id = 'current'）。
CREATE TABLE IF NOT EXISTS bureau_archive (
  id          TEXT PRIMARY KEY,
  filename    TEXT NOT NULL,
  -- 檔案裡有哪些月份的工作表（逗號分隔的民國年月：11501,11502,…）
  sheets      TEXT NOT NULL DEFAULT '',
  data        BYTEA NOT NULL,
  uploaded_at TEXT NOT NULL
);

-- ---------------------------------------------------------------- 場地借用
--
-- 培力園的空間常常要借給別的方案、學校或社區團體用，本來是另外一份
-- 表單在管。借用跟活動是兩回事（借用的人不一定是我們的少年，也不進月報），
-- 所以自己一張表，只跟「哪個場地、哪一天、幾點到幾點」有關。

-- 零星的設定值（例如場地借用頁最上面的公告），一個名稱一筆
CREATE TABLE IF NOT EXISTS site_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS venues (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  -- 容納人數、設備、注意事項，借的人挑場地時看得到
  note       TEXT NOT NULL DEFAULT '',
  capacity   INTEGER NOT NULL DEFAULT 0,
  -- 停用的場地不出現在借用表單裡，但既有的借用紀錄還查得到
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- 給借用人的提醒（例如「貓窩搬到三樓了，請不要走錯」）。
-- 前台選到這個場地、預約成功、查詢預約時都會醒目顯示；空白就不顯示。
ALTER TABLE venues ADD COLUMN IF NOT EXISTS public_notice TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS bookings (
  id           TEXT PRIMARY KEY,
  venue_id     TEXT NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
  booking_date DATE NOT NULL,
  start_time   TEXT NOT NULL,
  end_time     TEXT NOT NULL,
  -- 借來做什麼（例：小團體、家長座談、社區共餐）
  purpose      TEXT NOT NULL DEFAULT '',
  -- 借用單位與聯絡人
  org          TEXT NOT NULL DEFAULT '',
  borrower     TEXT NOT NULL DEFAULT '',
  phone        TEXT NOT NULL DEFAULT '',
  headcount    INTEGER NOT NULL DEFAULT 0,
  -- 需要的設備（投影機、音響、桌椅…），自由填寫
  equipment    TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  -- booked（有效）／cancelled（取消，留著備查不真的刪掉）
  status       TEXT NOT NULL DEFAULT 'booked',
  created_at   TEXT NOT NULL
);

/*
 * 園裡的空間。名稱與順序照園方原本那份借用表單，
 * 已經存在的（同名）不會重建，自己改過的名稱也不會被蓋掉。
 * 「全館」是整棟一起借，跟任何空間互斥；三樓烘焙教室不進借用表，
 * 由後台另外管理 —— 這兩條規則寫在 booking-rules.js。
 */
INSERT INTO venues (id, name, note, capacity, active, sort_order, created_at)
SELECT gen_random_uuid()::text, v.name, '', 0, TRUE, v.ord, to_char(now(), 'YYYY-MM-DD')
FROM (VALUES
  ('一樓練團室', 0), ('二樓舞蹈教室', 1), ('二樓貓窩', 2), ('二樓會議區', 3),
  ('三樓文創空間', 4), ('三樓烘焙教室', 5), ('全館', 9)
) AS v(name, ord)
WHERE NOT EXISTS (SELECT 1 FROM venues w WHERE w.name = v.name);

CREATE INDEX IF NOT EXISTS bookings_date_idx  ON bookings (booking_date);
CREATE INDEX IF NOT EXISTS bookings_venue_idx ON bookings (venue_id, booking_date);

-- 借用是誰登記的：public＝外面的人自己上網登記，staff＝社工內部鎖場地，
-- closure＝閉館公告（不是借用，但一樣佔著那個時段，所以放同一張表）
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'public';
-- 活動類型（舞蹈練習、開會討論…），以及社工鎖場地時的負責人代號
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS activity_type TEXT NOT NULL DEFAULT '';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS staff TEXT NOT NULL DEFAULT '';
-- 取消時間（紀錄留著備查，不真的刪掉）
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_at TEXT NOT NULL DEFAULT '';

/*
 * 舊借用表那一列的「時間戳記」。
 *
 * 舊系統每一筆送出都有自己的時間戳記（一份 637 列的檔案就有 637 個不重複
 * 的值），拿它當唯一編號，重新匯出的檔案再匯一次才認得出「這是同一筆、
 * 只是狀態改了」，而不是當成新的一筆又存一份。
 *
 * 系統裡自己登記的借用沒有這個值，留白。
 */
-- （放在 bookings 建好之後：全新的資料庫照順序跑才不會找不到表）
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS source_key TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS bookings_source_key_idx ON bookings (source_key);

/*
 * 一個活動可以用好幾個空間（例如營隊整層都要用）。
 * 行事曆上仍然只有一個事件，但每一個空間都會被佔用，別人借不到。
 */
CREATE TABLE IF NOT EXISTS activity_venues (
  activity_id TEXT NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  venue_id    TEXT NOT NULL REFERENCES venues(id)     ON DELETE CASCADE,
  PRIMARY KEY (activity_id, venue_id)
);
CREATE INDEX IF NOT EXISTS activity_venues_venue_idx ON activity_venues (venue_id);

-- 從單選那一版搬過來（activities.venue_id 之後就不再使用）
INSERT INTO activity_venues (activity_id, venue_id)
SELECT id, venue_id FROM activities
WHERE venue_id <> '' AND EXISTS (SELECT 1 FROM venues v WHERE v.id = activities.venue_id)
ON CONFLICT DO NOTHING;

-- 每一堂自己用的空間（同一個活動，第一天在文創空間、第二天在練團室）。
-- venues_custom = false 的那一堂照活動的「使用空間」；true 才看 session_venues
-- （可以是空的 —— 那天出去參訪，園裡的空間都沒用到）。
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS venues_custom BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS session_venues (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  venue_id   TEXT NOT NULL REFERENCES venues(id)   ON DELETE CASCADE,
  PRIMARY KEY (session_id, venue_id)
);
CREATE INDEX IF NOT EXISTS session_venues_venue_idx ON session_venues (venue_id);

-- 每一堂實際佔用哪些空間。場地衝突、借用表、使用統計、社會局月報都看這張，
-- 不直接看 activity_venues —— 不然某一天換了空間，那幾個地方會對不起來。
CREATE OR REPLACE VIEW session_venue_map AS
  SELECT s.id AS session_id, sv.venue_id
    FROM sessions s JOIN session_venues sv ON sv.session_id = s.id
   WHERE s.venues_custom
  UNION ALL
  SELECT s.id AS session_id, av.venue_id
    FROM sessions s JOIN activity_venues av ON av.activity_id = s.activity_id
   WHERE NOT s.venues_custom;

-- 人機驗證：每個 IP 十分鐘內送了幾次（src/human.js）。serverless 每次可能換機器，
-- 記在記憶體裡數不準，所以放資料庫。key 是「用途:IP」，window_start 是毫秒。
CREATE TABLE IF NOT EXISTS human_hits (
  key          TEXT PRIMARY KEY,
  window_start BIGINT NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0
);

-- 自己的短網址：/s/代號 → 本站的路徑（src/shortlink.js）。同一個路徑只配一個代號。
CREATE TABLE IF NOT EXISTS short_paths (
  code        TEXT PRIMARY KEY,
  path        TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL
);
-- 有設定 PicSee 的話，這個路徑在 PicSee 換到的短網址（pse.is/…）。換過就不再換（免費帳號一年 800 個）
ALTER TABLE short_paths ADD COLUMN IF NOT EXISTS picsee_url TEXT NOT NULL DEFAULT '';
ALTER TABLE short_paths ADD COLUMN IF NOT EXISTS picsee_target TEXT NOT NULL DEFAULT '';

-- 以前試過的 TinyURL 短網址（已停用，留著表不動）
CREATE TABLE IF NOT EXISTS short_links (
  long_url    TEXT PRIMARY KEY,
  short_url   TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- Cloudflare 人機驗證在誰的瀏覽器過不了（src/human.js）。只記原因、瀏覽器種類、網址，
-- 不記 IP 或任何個人資料。後台首頁會列出最近的紀錄，方便找出原因。
CREATE TABLE IF NOT EXISTS human_failures (
  day      TEXT NOT NULL,
  code     TEXT NOT NULL,
  browser  TEXT NOT NULL,
  host     TEXT NOT NULL,
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, code, browser, host)
);

-- 後台密碼輸錯次數的記錄。serverless 每次請求可能換一台機器，
-- 存在記憶體裡的計數會失效，所以要放進資料庫才擋得住暴力猜密碼。
CREATE TABLE IF NOT EXISTS login_attempts (
  ip          TEXT PRIMARY KEY,
  count       INTEGER NOT NULL DEFAULT 0,
  first_at    BIGINT  NOT NULL
);

-- 舊資料升級：以前的活動沒有場次，用活動日期自動補一場，
-- 這樣簽到與月報對舊活動也能運作。
INSERT INTO sessions (id, activity_id, session_date, start_time, created_at)
SELECT gen_random_uuid()::text, a.id, a.event_date, a.event_time, a.created_at
FROM activities a
WHERE NOT EXISTS (SELECT 1 FROM sessions s WHERE s.activity_id = a.id);

UPDATE activities a SET end_date = x.last_date
FROM (SELECT activity_id, MAX(session_date) AS last_date FROM sessions GROUP BY activity_id) x
WHERE x.activity_id = a.id AND (a.end_date IS DISTINCT FROM x.last_date);

-- 「活動當天年齡」跟生日、活動日期對不上的（以前改了生日不會重算）一律重算。
-- 只動對不上的那幾筆，平常一筆都不會改。
UPDATE registrations r SET age_at_event = ${AGE_AT_EVENT_SQL}
FROM students s, activities a
WHERE s.id = r.student_id AND a.id = r.activity_id
  AND r.age_at_event IS DISTINCT FROM ${AGE_AT_EVENT_SQL};
`;

let ready = null;

/** 建立資料表（重複執行安全）。第一次請求時自動跑一次。 */
export function ensureSchema() {
  if (!ready) {
    ready = query(SCHEMA).catch((err) => {
      ready = null; // 失敗就讓下一次請求重試，不要卡死
      throw err;
    });
  }
  return ready;
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
