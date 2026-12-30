// 欄位定義 —— 依照少年培力園 Google 報名表單的題目、選項與驗證規則。
// 前端表單、後台表格、CSV 匯出都共用這份定義，改這裡就會全站一起改。

/** 新北市 29 個行政區（表單限定學籍/居住區域只能新北市） */
export const NTPC_DISTRICTS = [
  '泰山區', '新莊區', '五股區', '林口區', '板橋區', '三重區', '蘆洲區',
  '中和區', '永和區', '土城區', '樹林區', '鶯歌區', '三峽區', '淡水區',
  '八里區', '三芝區', '石門區', '金山區', '萬里區', '汐止區', '深坑區',
  '石碇區', '瑞芳區', '平溪區', '新店區', '雙溪區', '貢寮區', '坪林區',
  '烏來區',
];

/**
 * 學生基本資料欄位。
 * 這些資料報名過一次就會存進後台，之後報名其他活動會自動帶出。
 *
 * type: text | email | tel | date | radio | checkbox | select
 * other: true 代表該選擇題允許「其他」自由填答
 */
export const STUDENT_FIELDS = [
  {
    key: 'name', label: '姓名', type: 'text', required: true,
    group: 'student', autocomplete: 'name',
  },
  {
    key: 'idNumber', label: '身分證字號', type: 'text', required: true,
    group: 'student', help: '保險用，請填正確', transform: 'idNumber',
  },
  {
    key: 'birthDate', label: '出生年月日', type: 'date', required: true,
    group: 'student', help: '填西元生日，民國生日會自動換算',
  },
  {
    key: 'gender', label: '生理性別', type: 'radio', required: true,
    group: 'student', options: ['男', '女'], other: true,
  },
  {
    key: 'identityType', label: '身分別', type: 'radio', required: true,
    group: 'student', options: ['一般', '原住民', '新住民'],
  },
  {
    key: 'familyStatus', label: '特殊家庭狀況', type: 'checkbox', required: false,
    group: 'student', options: ['低收入戶/中低收入戶', '單親', '隔代教養', '無'], other: true,
  },
  {
    key: 'school', label: '就讀學校', type: 'text', required: true,
    group: 'student',
  },
  {
    key: 'grade', label: '年級', type: 'text', required: true,
    group: 'student', help: '以新學年為準，例：一年級、大二',
  },
  {
    key: 'district', label: '居住區域', type: 'select', required: true,
    group: 'student', options: NTPC_DISTRICTS, help: '限新北市，學籍或實際居住地皆可',
  },
  {
    key: 'address', label: '居住地址', type: 'text', required: true,
    group: 'student', help: '請填到樓層門牌',
  },
  {
    key: 'homePhone', label: '住家電話', type: 'text', required: true,
    group: 'student',
  },
  {
    key: 'mobile', label: '手機', type: 'tel', required: true,
    group: 'student', help: '號碼請標註「-」（範例：09xx-000000）',
    transform: 'phone', pattern: '-',
  },
  {
    key: 'lineId', label: 'LINE ID', type: 'text', required: true,
    group: 'student',
  },
  {
    key: 'email', label: 'Email', type: 'email', required: true,
    group: 'student', autocomplete: 'email',
  },

  // ---- 監護人（保險用）----
  // 報名時可以先空著、事後再補（少年在「查詢我的報名」補填，或工作人員在學生資料總集補）。
  // 保險名冊下載前，後台名單會提醒還有誰沒補。
  {
    key: 'guardianName', label: '姓名', type: 'text', required: false,
    group: 'guardian', help: '請填身分證上的姓名',
  },
  {
    key: 'guardianIdNumber', label: '身分證字號', type: 'text', required: false,
    group: 'guardian', transform: 'idNumber',
  },
  {
    key: 'guardianBirthDate', label: '出生年月日', type: 'date', required: false,
    group: 'guardian',
  },
  {
    key: 'guardianNationality', label: '國籍', type: 'text', required: false,
    group: 'guardian', default: '中華民國',
  },
  {
    key: 'guardianRelation', label: '與少年的關係', type: 'text', required: false,
    group: 'guardian', help: '例：母女、父子',
  },
  {
    key: 'guardianPhone', label: '聯絡電話', type: 'tel', required: false,
    group: 'guardian', help: '號碼請標註「-」（範例：09xx-000000）',
    transform: 'phone', pattern: '-',
  },
];

/**
 * 活動分類 —— 只給工作人員看，不會顯示在前台。
 * 用來產出給政府的月報統計。
 */
// 「專業人員教育訓練」只在月報統計那邊用（補登、篩選），新增活動的表單不列 —— 那不是給少年報名的活動
export const PROGRAM_CATEGORIES = ['社區與親子培力方案', '微創實驗方案', '專業人員教育訓練'];
// 「工作人員增能」跟上面的「專業人員教育訓練」一樣，只在月報統計那邊用（補登、篩選）
export const SERVICE_TYPES = ['團體工作', '方案服務', '社區工作', '工作人員增能'];

/**
 * 每次報名都要重新填的題目（跟該次活動有關，不會存進學生基本資料）。
 */
export const REGISTRATION_FIELDS = [
  {
    // 選項是從過去表單的實際回答歸納出來的（IG、臉書、社工推薦、同學邀請、海報…）
    key: 'source', label: '從哪裡得知此活動？', type: 'radio', required: true,
    group: 'registration', other: true,
    options: [
      'IG', '臉書 Facebook', '培力園社工推薦', '其他單位社工介紹',
      '同學或朋友邀請', '家人或親戚推薦', '培力園海報、傳單', '學校老師介紹',
    ],
  },
  {
    // 訂餐、準備點心用。過敏或不吃的東西寫在「其他」
    key: 'diet', label: '飲食習慣', type: 'radio', required: true,
    group: 'registration', other: true,
    options: ['葷食', '素食（全素）', '蛋奶素', '鍋邊素'],
    help: '有食物過敏或不吃的東西，請選「其他」寫下來（例：海鮮過敏、不吃牛肉）',
  },
  {
    key: 'reasons', label: '我想報名本活動的原因？', type: 'textarea', required: true,
    group: 'registration', rows: 4,
    help: '多說一點，讓我們更認識你',
    placeholder: '例如：想認識新朋友、對這個活動很有興趣、想挑戰看看自己…',
  },
  {
    key: 'commitment', label: '加 LINE 確認錄取結果',
    type: 'checkbox', required: true, minChoices: 1, group: 'registration',
    options: ['我知道了，會加 LINE 確認'],
    help: '報名成功不等於錄取　·　LINE ID：pilot.cafe',
  },
];

/**
 * 報名表下方要顯示的兩段說明。
 *
 * 放在這裡跟欄位定義一起，是因為這兩段跟表單題目一樣是「園方的內容」，
 * 之後要改字只要動這一個檔案，前台會跟著改。
 */
export const PRIVACY_NOTICE = {
  title: '【個人資料保護聲明】',
  body: '為保障您的隱私權益，本表單蒐集之個人資料，僅供本次課程報名、活動聯繫及'
    + '辦理保險等相關事宜使用。主辦單位將嚴格遵守《個人資料保護法》之規定，'
    + '妥善保管您的資料，未經同意絕不提供給任何第三方或作其他用途。',
};

/**
 * 培力園的 LINE。
 *
 * 報名成功不等於錄取，錄取結果一律在 LINE 上通知，所以報名完成的畫面
 * 直接給一顆按鈕，讓少年當下就加，不用自己去搜 ID。
 */
export const LINE_URL = 'https://line.me/ti/p/S1OCygSm5k';
export const LINE_ID = 'pilot.cafe';

/**
 * 招收年齡的說明句。
 *
 * 招收的歲數每個活動都不一樣（也會逐年調整），所以後台只填兩個數字，
 * 這句話由系統組出來，不用每次重打。
 */
export function ageRequirementText(minAge, maxAge) {
  const min = Number(minAge) || 0;
  const max = Number(maxAge) || 0;
  if (!min && !max) return '';
  const range = min && max ? `${min} 至 ${max} 歲` : (min ? `${min} 歲以上` : `${max} 歲以下`);
  return `設籍或居住於新北市 ${range}之青少年`;
}

/**
 * 選報名方式那一步要先講清楚的事。
 *
 * 系統剛換過來，資料庫是從這個網站開始建的 —— 以前用 Google 表單報過名
 * 的人，這裡查不到，還是得填一次完整報名表。不先講，少年會一直去按
 * 「老朋友快速報名」然後查不到資料，以為系統壞了。
 */
export const FIRST_TIME_NOTICE = {
  title: '第一次用這個網站報名，都要填完整報名表',
  body: '我們正在用這個網站重新建檔，之前透過 Google 表單報名過的不算在內。'
    + '填過一次之後，下次報名其他活動就可以用上面的快速報名，不用再填一遍。',
};

/** 年齡不符時要跟少年講的話。還是收，只是錄取順序往後排。 */
export const AGE_MISMATCH_NOTICE = '由於年齡不符，故會先以原定年齡優先報名。';

/**
 * 同一天撞到別的活動時要講的話。
 *
 * 一樣不擋 —— 有些少年是想先都報起來再決定，或者兩邊時間其實錯得開，
 * 系統只負責提醒，最後怎麼安排由少年跟社工自己決定。
 */
export const CLASH_NOTICE = {
  title: '提醒你：這幾天你也報名了別的活動',
  body: '同一段時間只能參加一個活動。如果確定不能來，請跟培力園說一聲，'
    + '把名額讓給在候補的人。',
};

export const COURSE_NOTES = {
  title: '※ 課程備註',
  items: [
    '送出後畫面會顯示報名結果，請截圖保留。',
    '若報名超過名額，以未參加過中心活動者為優先。',
    '培力園保有隨時修改及終止活動之權利，如有任何變更內容或詳細注意事項將公布於本網頁，恕不另行通知。',
    '若有任何疑問，歡迎透過 LINE 私訊詢問。',
  ],
};

/** CSV 匯出的欄位順序與標題（跟 Google 表單的匯出欄位對齊）。 */
export const EXPORT_COLUMNS = [
  { key: 'registeredAt', label: '報名時間' },
  { key: 'activityTitle', label: '活動名稱' },
  { key: 'name', label: '少年姓名' },
  { key: 'gender', label: '生理性別' },
  { key: 'ageAtEvent', label: '參加者年齡' },
  { key: 'idNumber', label: '身份證字號' },
  { key: 'identityType', label: '身分別' },
  { key: 'familyStatus', label: '特殊家庭狀況' },
  { key: 'birthDate', label: '出生年月日' },
  { key: 'birthDateRoc', label: '出生年月日(民國)' },
  { key: 'school', label: '就讀學校' },
  { key: 'grade', label: '年級(新學年為準)' },
  { key: 'homePhone', label: '住家電話' },
  { key: 'mobile', label: '少年手機' },
  { key: 'district', label: '學籍/居住區域' },
  { key: 'address', label: '居住地址(*保險用*)' },
  { key: 'guardianName', label: '監護人姓名(*保險用*)' },
  { key: 'guardianIdNumber', label: '監護人身分證號' },
  { key: 'guardianBirthDate', label: '監護人出生年月日' },
  { key: 'guardianBirthDateRoc', label: '監護人出生年月日(民國)' },
  { key: 'guardianNationality', label: '監護人國籍' },
  { key: 'guardianRelation', label: '監護人與學生關係' },
  { key: 'guardianPhone', label: '監護人聯絡人電話' },
  { key: 'source', label: '從哪裡得知此活動？' },
  { key: 'diet', label: '飲食習慣' },
  { key: 'lineId', label: '少年LINE ID' },
  { key: 'reasons', label: '報名本活動的原因' },
  { key: 'commitment', label: '已知悉需加LINE確認' },
  { key: 'email', label: 'Email' },
  { key: 'note', label: '備註' },
];

/**
 * 保險用的名冊欄位。
 *
 * 送給保險公司只需要投保必要的資料，不用把整份報名表給出去 ——
 * 學校、地址、報名原因這些跟投保無關的個資就不要外流。
 * 民國生日一併附上，因為保單多半照民國年填。
 */
export const INSURANCE_COLUMNS = [
  { key: 'seq', label: '序號' },
  { key: 'name', label: '姓名' },
  { key: 'idNumber', label: '身分證字號' },
  { key: 'birthDate', label: '出生年月日(西元)' },
  { key: 'birthDateRoc', label: '出生年月日(民國)' },
  { key: 'mobile', label: '聯絡電話' },
  { key: 'guardianName', label: '監護人姓名' },
  { key: 'guardianIdNumber', label: '監護人身分證字號' },
  { key: 'guardianBirthDate', label: '監護人出生年月日(西元)' },
  { key: 'guardianBirthDateRoc', label: '監護人出生年月日(民國)' },
  { key: 'guardianPhone', label: '監護人電話' },
];

/** 學生總表匯出（沒有活動相關欄位）。 */
export const STUDENT_EXPORT_COLUMNS = [
  { key: 'name', label: '少年姓名' },
  { key: 'gender', label: '生理性別' },
  { key: 'age', label: '目前年齡' },
  { key: 'idNumber', label: '身份證字號' },
  { key: 'identityType', label: '身分別' },
  { key: 'familyStatus', label: '特殊家庭狀況' },
  { key: 'birthDate', label: '出生年月日' },
  { key: 'birthDateRoc', label: '出生年月日(民國)' },
  { key: 'school', label: '就讀學校' },
  { key: 'grade', label: '年級' },
  { key: 'homePhone', label: '住家電話' },
  { key: 'mobile', label: '少年手機' },
  { key: 'district', label: '學籍/居住區域' },
  { key: 'address', label: '居住地址' },
  { key: 'lineId', label: '少年LINE ID' },
  { key: 'email', label: 'Email' },
  { key: 'guardianName', label: '監護人姓名' },
  { key: 'guardianIdNumber', label: '監護人身分證號' },
  { key: 'guardianBirthDate', label: '監護人出生年月日' },
  { key: 'guardianBirthDateRoc', label: '監護人出生年月日(民國)' },
  { key: 'guardianNationality', label: '監護人國籍' },
  { key: 'guardianRelation', label: '監護人與學生關係' },
  { key: 'guardianPhone', label: '監護人聯絡人電話' },
  { key: 'registrationCount', label: '累計報名次數' },
  { key: 'lastRegisteredAt', label: '最近報名時間' },
  { key: 'createdAt', label: '首次建檔時間' },
];
