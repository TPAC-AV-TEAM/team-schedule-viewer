// ══════════════════════════════════════════════════════════
// 班表自動同步 — Google Apps Script (V2.11 日期存在性檢查版)
// 設定完成後，每次 Google Sheets 有人編輯，
// 自動解析並寫入 Firebase，index.html 隨時是最新資料。
// 需要在「專案設定 > 指令碼屬性」設定 SYNC_EMAIL、SYNC_PASSWORD。
//
// V2.4 重點：
//  1. 登入 / 寫入失敗一律丟出錯誤並寄通知（不再靜默成功）
//  2. 尾端防抖 + 失敗自動重試（最多 MAX_RETRY 次）
//  3. 儲存格文字先做全形→半形正規化（GT－A、ＢＢ-Ｂ 也能辨識）
//  4. 可疑儲存格（同時含場館與休假字樣、無法辨識、多個場館、名單同仁找不到）
//     不阻擋同步，但會寄一封「請人工確認」的通知（相同內容不重複寄）
//  5. 日期以「試算表時區」解析，不受 Apps Script 專案時區影響
//
// V2.5 新增：
//  6. 未來日期防護：日期超出「今天 + MAX_FUTURE_DAYS」（常見於年份打錯，如 2062）
//     的欄位不上傳，並寄「請人工確認」通知；其餘日期照常同步
//  7. 資料量改以 UTF-8 位元組數檢查（中文一字 3 bytes，原本用字元數會低估），
//     超過警告線（WARN_PAYLOAD_BYTES）寄提醒，超過上限（MAX_PAYLOAD_BYTES）取消寫入
//
// V2.6 新增：
//  8. 同一天出現在多張工作表時（月曆格式的前後月份重疊）改為「後處理的工作表、非空白內容優先」：
//     - 節目 / 提醒：新值為空白時保留先前工作表的內容，不再被空白蓋掉
//     - 排班：後面的工作表寫了場館班別，先清掉前一張表的場館排班，不會變成同時掛兩個場館（ST）
//     - 空白 / 無法辨識的儲存格不會蓋掉先前工作表的結果；明確的「休 / 辦公」字樣則會覆蓋
//  9. 過去日期防護：早於「今天 - MAX_PAST_DAYS」的日期（常見於年份打錯，如 2006）不上傳並寄通知
// 10. 名單外人名提醒：人員欄出現看起來像人名、但不在 STAFF_ORDER 的字串時，寄「請人工確認」通知
//     （新同仁需同步加入本檔 STAFF_ORDER 與 index.html 的 STAFF_ORDER / STAFF_INFO）
//
// V2.7 新增：
// 11. 未來日期防護：上次同步過、今天（含）以後的日期，這次不可以消失。
//     抓「插入/刪除列造成部分週區塊錯位」「整張表年份被打錯而被剔除」這類天數仍達標、卻悄悄少掉一段日期的情況。
//     刻意縮短或刪除未來的分頁時，請在 Apps Script 編輯器執行 forceSync() 強制同步（過去日期不受此限）。
// 12. 「資料量過大」提醒改用取整數級距，避免每次同步數字不同而重複寄信。
//
// V2.8 新增：
// 13. 「我的異動」追蹤：每次同步前先讀線上現有班表當基準，只比對 WATCH_NAMES 內的人，
//     把「哪一天、原本 → 改為」存到 Firestore 的 rosters/changelog（網頁「我的異動」讀取）。
//     只比兩邊都有的日期（新增分頁不算異動）、只記淨變更；基準讀不到或寫入失敗都不影響班表同步。
//
// V2.9 新增：
// 14. 「我的異動」改為網頁端自己勾選要看誰（長按標題），因此後端預設記錄 STAFF_ORDER 全員的異動（WATCH_ALL: true）。
//     勾選只決定「這支手機顯示誰」，不影響記錄；記錄量上限同步放寬到 1500 筆。
//     若想回到只記特定幾個人，把 WATCH_ALL 改為 false，並在 WATCH_NAMES 填名字。
// V2.10 新增：
// 15. 「我的異動」異動偵測改為「顯示標籤 + 比對鍵」雙軌ST 人員任一場館班別改變都會被記錄，
//     不再因只改第二個場館的班別字母而被漏記。顯示標籤仍維持 ST-首場館班別，與前端一致。
// V2.11 新增：
// 16. 日期存在性檢查：2/30、2026/02/30、2026/02/29（非閏年）這類「不存在的日期」視為無法辨識，
//     不再產生錯誤的日期鍵（前端會把 2/30 滾成 3/2，造成星期與日期對不上）。
//     該週區塊會被略過，並寄「請人工確認」通知（含工作表名稱與列號），不會悄悄漏掉。
// ══════════════════════════════════════════════════════════

const CONFIG = {
  SHEET_ID:          '1_d08Y1-M2Kjb-ezWtdkghenqSL32pVD6MZqU17tGOh8',
  FIREBASE_API_KEY:  'AIzaSyA7tgFRxDCnZpOzEvfT978wIAcqcXNZXVQ',
  FIREBASE_PROJECT:  'team-schedule-viewer',
  APP_ID:            'team-schedule-viewer',

  VENUES: [ { id:'GT', excelRow:-4 }, { id:'BB', excelRow:-3 }, { id:'GP', excelRow:-2 } ],
  ST_ALIAS_MAP: { 'ST': ['GT','BB'] },
  SHIFT_MAP:    { A:'A', B:'B', C:'A', D:'B', E:'A', F:'B' },
  STAFF_ORDER:  ['王志剛','張國飛','張劭如','謝祥玄','張懷德','楊淯舒','黎祐甄','廖俊龍','曾健洋','劉智敏'],

  EXCEL_ROWS_START:      [4, 52, 100, 148, 196, 244],
  EXCEL_COLS_INDEX:      [2, 5, 8, 11, 14, 17, 20],
  EXCEL_STAFF_RANGE:     { start:2, end:30 },
  EXCEL_NOTE_ROW_OFFSET: -1,
  SKIP_SHEET_KEYWORDS:   ['設定','準則'],
  IGNORE_NAMES:          [],        // 人員欄中不是人名、但長得像人名的標籤（如 '備註'），加在這裡可避免誤報

  // 安全防禦門檻（未達標絕不覆蓋線上資料）
  MIN_DAYS_THRESHOLD:  7,
  MIN_STAFF_THRESHOLD: 5,
  MAX_FUTURE_DAYS:     400,      // 超過「今天 + 400 天」的日期視為異常（年份打錯等），不上傳
  MAX_PAST_DAYS:       400,      // 早於「今天 - 400 天」的日期視為異常，不上傳（若要保留更久的歷史資料請調高）

  // 「我的異動」追蹤（V2.8）
  WATCH_ALL:             true,        // true = 記錄 STAFF_ORDER 全員的異動（網頁端自行勾選要看誰）；false = 只記下方 WATCH_NAMES
  WATCH_NAMES:           [],          // WATCH_ALL 為 false 時才使用：要追蹤異動的人（試算表人員欄上的名字）；WATCH_ALL 為 false 且此處為 [] 即關閉此功能
  CHANGELOG_KEEP_DAYS:   90,          // 異動紀錄保留天數
  CHANGELOG_MAX_ENTRIES: 1500,        // 異動紀錄最多保留筆數（每筆約 110 bytes → 約 165 KB，遠低於 Firestore 單一文件上限 1 MiB）

  // Firestore 單一文件上限 1 MiB（1,048,576 bytes）；以 UTF-8 位元組計算，留餘裕
  WARN_PAYLOAD_BYTES:  700000,   // 超過：寄提醒（資料已同步）
  MAX_PAYLOAD_BYTES:   900000,   // 超過：取消寫入

  // 通知
  ALERT_COOLDOWN_SEC: 3600,    // 失敗/攔截通知：1 小時內不重複
  WARN_COOLDOWN_SEC:  21600,   // 「請人工確認」通知：相同內容 6 小時內不重複（CacheService 上限）
  MAX_WARN_LINES:     20,

  // 防抖與重試
  THROTTLE_MS: 60000,
  MAX_RETRY:   3,
};

// 休假 / 辦公關鍵字（只在儲存格「沒有場館班別」時才會用到）
const LEAVE_RE  = /休|例|休息|無排班|公假|婚假|喪假|病假|事假|特休|補休/;
const OFFICE_RE = /辦公|支援|居家|其他|其它/;
const NAME_LIKE_RE = /^[\u4e00-\u9fff]{2,4}$/;   // 看起來像中文人名（2~4 個漢字）

/* ══════════════════════════════════════════════════════════
   觸發器安裝（執行一次即可；更新程式碼後建議再執行一次）
   ══════════════════════════════════════════════════════════ */
function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(t => {
    const fn = t.getHandlerFunction();
    if (fn === 'onSheetEdit' || fn === 'runPendingSync') ScriptApp.deleteTrigger(t);
  });
  const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  ScriptApp.newTrigger('onSheetEdit').forSpreadsheet(ss).onEdit().create();
  Logger.log('✅ 觸發器安裝完成（尾端防抖 + 失敗重試）。試算表：' + ss.getName());
}

function checkTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  if (!triggers.length) { Logger.log('⚠️ 沒有任何觸發器！請執行 setupTrigger()'); return; }
  triggers.forEach(t => Logger.log('觸發器：' + t.getHandlerFunction() + ' | 類型：' + t.getEventType()));
  Logger.log('共 ' + triggers.length + ' 個觸發器');
}

/* ══════════════════════════════════════════════════════════
   主觸發函式（onEdit 自動呼叫）— 尾端防抖：
   60 秒內的編輯不會丟棄，而是排程補跑，確保最後一次修改一定會上傳。
   ══════════════════════════════════════════════════════════ */
function onSheetEdit(e) {
  const cache = CacheService.getScriptCache();
  const lastRun = cache.get('lastSync');
  if (lastRun && Date.now() - parseInt(lastRun, 10) < CONFIG.THROTTLE_MS) {
    schedulePendingSync();
    return;
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) {            // 已有同步進行中 → 排程補跑，不丟棄
    schedulePendingSync();
    return;
  }
  try { runSync_('同步'); } finally { lock.releaseLock(); }
}

// 排程補跑（同一時間只保留一個）
function schedulePendingSync() {
  const pending = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'runPendingSync');
  if (!pending) {
    ScriptApp.newTrigger('runPendingSync').timeBased().after(60 * 1000).create();
    Logger.log('⏳ 已排程約 60 秒後補跑同步');
  }
}

// 補跑入口（由時間觸發器呼叫）
function runPendingSync() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'runPendingSync')
    .forEach(t => ScriptApp.deleteTrigger(t));
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) { schedulePendingSync(); return; }
  try { runSync_('延遲同步'); } finally { lock.releaseLock(); }
}

// 實際執行同步：失敗時寄通知，並在限次內自動重試（暫時性網路錯誤不會漏同步）
function runSync_(label) {
  const cache = CacheService.getScriptCache();
  cache.put('lastSync', String(Date.now()), 120);
  try {
    syncToFirebase();
    cache.remove('retryCount');
  } catch (err) {
    Logger.log('❌ ' + label + '失敗：' + err.message);
    notifyAdmin(label + '失敗', err.message);
    const n = parseInt(cache.get('retryCount') || '0', 10);
    if (n < CONFIG.MAX_RETRY) {
      cache.put('retryCount', String(n + 1), 900);
      schedulePendingSync();
      Logger.log('🔁 將自動重試（第 ' + (n + 1) + ' / ' + CONFIG.MAX_RETRY + ' 次）');
    } else {
      Logger.log('🛑 已達重試上限，等待下一次編輯或手動同步');
    }
  }
}

// 手動同步（在 Apps Script 編輯器選此函式執行測試；錯誤會直接顯示）
function manualSync() { syncToFirebase(); }

// 刻意縮短或刪除了未來的分頁時使用：清掉「上次同步日期」記錄後同步（其他安全檢查仍然有效）
function forceSync() {
  PropertiesService.getScriptProperties().deleteProperty('lastFutureDates');
  syncToFirebase();
}

/* ══════════════════════════════════════════════════════════
   通知（寄給腳本擁有者）
   第一次執行會要求授權寄信權限，請手動執行 testNotify() 完成授權。
   ══════════════════════════════════════════════════════════ */
function sendAdminMail_(title, body) {
  const to = Session.getEffectiveUser().getEmail();
  if (!to) return false;
  MailApp.sendEmail(to, '[班表同步] ' + title, body);
  return true;
}

// 失敗 / 攔截通知：冷卻期內不重複寄
function notifyAdmin(title, detail) {
  try {
    const cache = CacheService.getScriptCache();
    if (cache.get('lastAlert')) { Logger.log('📧 通知冷卻中，不重複寄信'); return; }
    const body = detail
      + '\n\n線上班表資料「未被覆蓋」，仍為上一次成功同步的內容。'
      + '\n請檢查試算表格式（是否插入/刪除列欄、改動人名或日期列）或 Script Properties 帳密。'
      + '\n時間：' + new Date().toISOString();
    if (sendAdminMail_(title, body)) {
      cache.put('lastAlert', '1', CONFIG.ALERT_COOLDOWN_SEC);
      Logger.log('📧 已寄出通知');
    }
  } catch (err) {
    Logger.log('⚠️ 通知寄送失敗：' + err.message);
  }
}

// 「請人工確認」通知：資料已同步，只是提醒；相同內容不重複寄
function notifyWarnings_(warnings) {
  if (!warnings || !warnings.length) return;
  try {
    const cache = CacheService.getScriptCache();
    const all = warnings.join('\n');
    const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, all));
    if (cache.get('warnHash') === hash) return;
    const lines = warnings.slice(0, CONFIG.MAX_WARN_LINES);
    let text = lines.map((w, i) => (i + 1) + '. ' + w).join('\n');
    if (warnings.length > lines.length) text += '\n…另有 ' + (warnings.length - lines.length) + ' 筆未列出';
    const body = '以下內容已依規則處理並同步到線上，但可能與預期不同，請人工確認：\n\n' + text
      + '\n\n時間：' + new Date().toISOString();
    if (sendAdminMail_('班表內容需確認（資料已同步）', body)) {
      cache.put('warnHash', hash, CONFIG.WARN_COOLDOWN_SEC);
      Logger.log('📧 已寄出「需確認」通知（' + warnings.length + ' 筆）');
    }
  } catch (err) {
    Logger.log('⚠️ 需確認通知寄送失敗：' + err.message);
  }
}

// 執行一次以完成寄信授權並確認收得到信
function testNotify() {
  CacheService.getScriptCache().remove('lastAlert');
  notifyAdmin('測試通知', '這是測試信，收到代表通知功能正常。');
}

/* ══════════════════════════════════════════════════════════
   核心同步邏輯（含安全防禦鎖）
   ══════════════════════════════════════════════════════════ */
function syncToFirebase() {
  const ss = SpreadsheetApp.openById(CONFIG.SHEET_ID);
  const sheets = ss.getSheets().filter(sh => !CONFIG.SKIP_SHEET_KEYWORDS.some(kw => sh.getName().includes(kw)));
  if (!sheets.length) {
    notifyAdmin('同步被攔截（找不到工作表）', '沒有可解析的工作表，取消同步以保護線上資料！');
    return;
  }

  let data = { fR:{}, fS:{}, fH:{}, fN:{}, warnings:[], unknown:[] };
  sheets.forEach(sh => { data = processSheetData(sh, data); Logger.log('📋 已解析：' + sh.getName()); });

  // 日期範圍防護：先剔除異常日期（太遠的未來 / 太久的過去），後面的天數 / 人員 / 排班檢查都以剔除後的結果為準
  dropOutOfRangeDates_(data, ss.getSpreadsheetTimeZone());

  const allKeys = Object.keys(data.fR).sort();

  // ── 安全防禦鎖：未達標絕不上傳覆蓋 ──
  // 1. 檢查天數
  if (allKeys.length < CONFIG.MIN_DAYS_THRESHOLD) {
    const msg = '[安全攔截] 解析天數過少（僅 ' + allKeys.length + ' 天，門檻 ' + CONFIG.MIN_DAYS_THRESHOLD + ' 天）。可能試算表座標錯位，取消同步以保護線上資料！';
    Logger.log('🛑 ' + msg);
    notifyAdmin('同步被攔截（天數過少）', msg);
    return;
  }

  // 2. 檢查同仁匹配
  const hasRecord = name => allKeys.some(k =>
    CONFIG.VENUES.some(v => data.fR[k] && data.fR[k][v.id] && data.fR[k][v.id][name]) ||
    !!(data.fS[k] && data.fS[k][name])
  );
  const missingStaff = CONFIG.STAFF_ORDER.filter(n => !hasRecord(n));
  const matchedStaffCount = CONFIG.STAFF_ORDER.length - missingStaff.length;
  if (matchedStaffCount < CONFIG.MIN_STAFF_THRESHOLD) {
    const msg = '[安全攔截] 匹配到的人員過少（僅 ' + matchedStaffCount + ' / ' + CONFIG.STAFF_ORDER.length + ' 人）。試算表格式可能變更，取消同步以保護線上資料！';
    Logger.log('🛑 ' + msg);
    notifyAdmin('同步被攔截（人員過少）', msg);
    return;
  }

  // 3. 檢查場館排班（空白班別會記成休假並算進人員匹配，整張表班別全空仍會通過上面兩關）
  let rosterCount = 0;
  allKeys.forEach(k => CONFIG.VENUES.forEach(v => {
    rosterCount += Object.keys((data.fR[k] && data.fR[k][v.id]) || {}).length;
  }));
  if (rosterCount === 0) {
    const msg = '[安全攔截] 解析出 ' + allKeys.length + ' 天，但沒有任何場館排班資料（班別欄可能整片空白或格式改變），取消同步以保護線上資料！';
    Logger.log('🛑 ' + msg);
    notifyAdmin('同步被攔截（無場館排班）', msg);
    return;
  }

  // 4. 未來日期防護：上次同步過、今天（含）以後的日期，這次不可以消失。
  //    抓「插入/刪除列造成部分週區塊錯位」「整張表年份被打錯而被剔除」這類天數仍達標、卻悄悄少掉一段日期的情況。
  //    （過去的日期不在此限，所以刪除舊分頁不會被擋；刻意縮短或刪除未來分頁時，請執行 forceSync()）
  const props    = PropertiesService.getScriptProperties();
  const todayKey = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy/MM/dd');
  const prevFuture = (props.getProperty('lastFutureDates') || '').split(',').filter(k => k && k >= todayKey);
  if (prevFuture.length) {
    const nowSet = {};
    allKeys.forEach(k => { nowSet[k] = true; });
    const vanished = prevFuture.filter(k => !nowSet[k]);
    if (vanished.length) {
      const sample = vanished.slice(0, 5).join('、') + (vanished.length > 5 ? '…等 ' + vanished.length + ' 天' : '');
      const msg = '[安全攔截] 上次同步過、今天以後的日期，這次有 ' + vanished.length + ' 天解析不到（' + sample + '）。'
        + '可能是插入/刪除了列欄造成部分週區塊錯位，或整張表的年份被打錯，取消同步以保護線上資料！'
        + '\n若是刻意刪除或縮短了未來的分頁，請在 Apps Script 編輯器執行 forceSync() 強制同步。';
      Logger.log('🛑 ' + msg);
      notifyAdmin('同步被攔截（未來日期消失）', msg);
      return;
    }
  }

  if (missingStaff.length) {
    data.warnings.push('名單同仁在試算表中完全找不到：' + missingStaff.join('、') + '（可能改名或離職，請確認 STAFF_ORDER；若有新同仁也需手動加入名單）');
  }

  if (data.unknown.length) {
    data.warnings.push('人員欄出現不在名單內的名字：' + data.unknown.join('、')
      + '（若是新同仁，請同步加入本檔 STAFF_ORDER 與 index.html 的 STAFF_ORDER / STAFF_INFO；若不是人名，可加入 IGNORE_NAMES）');
  }

  Logger.log('📅 日期範圍：' + allKeys[0] + ' ➔ ' + allKeys[allKeys.length - 1]
    + '（共 ' + allKeys.length + ' 天，有效同仁 ' + matchedStaffCount + ' 人，場館排班 ' + rosterCount + ' 筆）');

  const token    = getFirebaseToken();
  const baseline = watchNames_().length ? fetchBaseline_(token) : null;   // 覆蓋前先讀線上現有班表，供「我的異動」比對
  const bytes = writeToFirestore(token, data);   // 失敗會丟出錯誤 → 由 runSync_ 通知並重試
  Logger.log('✅ 同步完成（資料量 ' + bytes + ' bytes）');
  try { props.setProperty('lastFutureDates', allKeys.filter(k => k >= todayKey).join(',')); }   // 記錄本次日期，供下次比對
  catch (err) { Logger.log('⚠️ 無法記錄本次同步日期：' + err.message); }
  trackWatchedChanges_(token, baseline, data);   // 「我的異動」：失敗只記警告，不影響已完成的班表同步
  if (bytes > CONFIG.WARN_PAYLOAD_BYTES) {
    // 訊息用「取整數級距」而非精確位元組數：否則每次同步數字都不同，會讓重複通知的去重機制失效、每次編輯都寄一封
    data.warnings.push('資料量已超過 ' + CONFIG.WARN_PAYLOAD_BYTES + ' bytes（目前約 ' + (Math.floor(bytes / 50000) * 50) + ' KB），接近 Firestore 單一文件 1 MiB 上限（超過 ' + CONFIG.MAX_PAYLOAD_BYTES + ' bytes 會停止同步）。建議清理過舊的日期資料。');
  }

  notifyWarnings_(data.warnings);               // 資料已落地後才提醒，不影響同步結果
}

// ───────────────────────── 「我的異動」追蹤（V2.8）─────────────────────────

function docUrl_(name) {
  return 'https://firestore.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT + '/databases/(default)/documents/artifacts/'
    + CONFIG.APP_ID + '/public/data/rosters/' + name;
}

// 覆蓋主資料之前，先讀線上現有的班表當比對基準。
// 讀不到（第一次尚無資料、網路錯誤）回傳 null → 本次不記錄異動，但不影響同步。
function fetchBaseline_(token) {
  try {
    const res = UrlFetchApp.fetch(docUrl_('master'), { method: 'get', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { Logger.log('ℹ️ 讀不到線上基準資料（' + res.getResponseCode() + '），本次不記錄異動'); return null; }
    const f = (JSON.parse(res.getContentText()).fields) || {};
    return { fR: JSON.parse((f.roster && f.roster.stringValue) || '{}'), fS: JSON.parse((f.statuses && f.statuses.stringValue) || '{}') };
  } catch (err) {
    Logger.log('⚠️ 讀取基準資料失敗（不影響同步）：' + err.message);
    return null;
  }
}

// 某人某天的「班別標籤」：GT-A / BB-B / ST-A（同時掛兩個場館）/ 辦公 / 休假。
// 沒有排班、也不是辦公的一律視為休假（與前端判斷一致）。
// 這次要記錄異動的人：WATCH_ALL 開啟時為 STAFF_ORDER 全員，否則為 WATCH_NAMES。
function watchNames_() { return CONFIG.WATCH_ALL ? CONFIG.STAFF_ORDER : CONFIG.WATCH_NAMES; }

// V2.10: 回傳 {label, key}。label 用於顯示（與前端一致：ST 取首場館班別），
// key 用於比對（所有場館班別都納入，任一館改變都會被偵測到）。
function labelOf_(fR, fS, dateKey, name) {
  const parts = [];
  CONFIG.VENUES.forEach(v => {
    const e = fR[dateKey] && fR[dateKey][v.id] && fR[dateKey][v.id][name];
    if (e) parts.push(v.id + '-' + (e.shift || ''));
  });
  if (parts.length === 0) {
    const off = ((fS[dateKey] && fS[dateKey][name]) === '辦公') ? '辦公' : '休假';
    return { label: off, key: off };
  }
  var label = parts.length > 1 ? 'ST-' + (parts[0].split('-')[1] || '') : parts[0];
  return { label: label, key: parts.join(',') };
}

// 只比「線上原本就有、這次也有」的日期；新增的日期（新分頁）不算異動，避免開新月份時灌入大量紀錄。
function diffWatched_(baseline, data) {
  const out = [];
  Object.keys(data.fR).sort().forEach(d => {
    if (!baseline.fR[d]) return;
    watchNames_().forEach(name => {
      const from = labelOf_(baseline.fR, baseline.fS, d, name);
      const to   = labelOf_(data.fR, data.fS, d, name);
      if (from.key !== to.key) out.push({ d: d, p: name, from: from.label, to: to.label });
    });
  });
  return out;
}

// 把這次的異動附加到 rosters/changelog（保留近 CHANGELOG_KEEP_DAYS 天、最多 CHANGELOG_MAX_ENTRIES 筆）。
// 任何失敗都只記警告：班表本身已經同步成功，不能因為紀錄失敗而回報同步失敗。
function trackWatchedChanges_(token, baseline, data) {
  if (!watchNames_().length || !baseline) return;
  try {
    const changes = diffWatched_(baseline, data);
    if (!changes.length) return;

    const url = docUrl_('changelog'), auth = { Authorization: 'Bearer ' + token };
    let entries = [];
    const got  = UrlFetchApp.fetch(url, { method: 'get', headers: auth, muteHttpExceptions: true });
    const code = got.getResponseCode();
    if (code === 200) {
      const f = (JSON.parse(got.getContentText()).fields) || {};
      entries = JSON.parse((f.entries && f.entries.stringValue) || '[]');
    } else if (code !== 404) {                      // 404 = 還沒建立過，視為空
      throw new Error('讀取異動紀錄失敗 (' + code + ')');
    }

    const now = new Date().toISOString();
    changes.forEach(c => entries.push({ t: now, d: c.d, p: c.p, from: c.from, to: c.to }));
    const cutoff = new Date(Date.now() - CONFIG.CHANGELOG_KEEP_DAYS * 86400000).toISOString();
    entries = entries.filter(e => e && e.t >= cutoff).slice(-CONFIG.CHANGELOG_MAX_ENTRIES);

    const res = UrlFetchApp.fetch(url, {
      method: 'patch', contentType: 'application/json', headers: auth, muteHttpExceptions: true,
      payload: JSON.stringify({ fields: { entries: { stringValue: JSON.stringify(entries) }, updatedAt: { stringValue: now } } }),
    });
    if (res.getResponseCode() !== 200) throw new Error('寫入異動紀錄失敗 (' + res.getResponseCode() + ')：' + res.getContentText());
    Logger.log('📝 已記錄 ' + changes.length + ' 筆異動（' + watchNames_().join('、') + '）');
  } catch (err) {
    Logger.log('⚠️ 異動紀錄失敗（不影響班表同步）：' + err.message);
    data.warnings.push('「我的異動」紀錄寫入失敗，這次的異動可能沒有被記錄：' + err.message);
  }
}

// 剔除超出範圍的日期：晚於「今天 + MAX_FUTURE_DAYS」或早於「今天 - MAX_PAST_DAYS」（以試算表時區的今天為基準）。
// 只剔除該日期，其餘資料照常同步；剔除的日期會列入「請人工確認」通知。
function dropOutOfRangeDates_(data, tz) {
  const zone  = tz || Session.getScriptTimeZone();
  const upper = Utilities.formatDate(new Date(Date.now() + CONFIG.MAX_FUTURE_DAYS * 86400000), zone, 'yyyy/MM/dd');
  const lower = Utilities.formatDate(new Date(Date.now() - CONFIG.MAX_PAST_DAYS   * 86400000), zone, 'yyyy/MM/dd');
  // 日期鍵為 yyyy/MM/dd（補零），字串比較即等於日期比較
  const keys     = Object.keys(data.fR);
  const tooLate  = keys.filter(k => k > upper).sort();
  const tooEarly = keys.filter(k => k < lower).sort();
  const describe = list => list.slice(0, 5).join('、') + (list.length > 5 ? '…等 ' + list.length + ' 天' : '');

  if (tooLate.length) {
    data.warnings.push('日期超過今天起 ' + CONFIG.MAX_FUTURE_DAYS + ' 天（上限 ' + upper + '），已略過不上傳：' + describe(tooLate) + '（常見原因：年份打錯）');
    Logger.log('🛑 已剔除異常未來日期：' + tooLate.join(', '));
  }
  if (tooEarly.length) {
    data.warnings.push('日期早於今天前 ' + CONFIG.MAX_PAST_DAYS + ' 天（下限 ' + lower + '），已略過不上傳：' + describe(tooEarly) + '（常見原因：年份打錯；若要保留更久的歷史資料，請調高 MAX_PAST_DAYS）');
    Logger.log('🛑 已剔除過舊日期：' + tooEarly.join(', '));
  }
  tooLate.concat(tooEarly).forEach(k => { delete data.fR[k]; delete data.fS[k]; delete data.fH[k]; delete data.fN[k]; });
}

/* ══════════════════════════════════════════════════════════
   工作表解析
   ══════════════════════════════════════════════════════════ */
// 儲存格文字正規化：全形→半形、各種破折號→「-」、去除不可見字元與連字號旁空白
function normalizeCode_(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u2010-\u2015\u2212\uFE63]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .trim();
}

// 把某人在某天的所有場館排班移除（後處理的工作表寫入新結果前使用）
function clearRoster_(fR, dateKey, name) {
  const day = fR[dateKey] || {};
  Object.keys(day).forEach(vid => { if (day[vid]) delete day[vid][name]; });
}

function processSheetData(sheet, existing) {
  const fR = JSON.parse(JSON.stringify(existing.fR || {}));
  const fS = JSON.parse(JSON.stringify(existing.fS || {}));
  const fH = JSON.parse(JSON.stringify(existing.fH || {}));
  const fN = JSON.parse(JSON.stringify(existing.fN || {}));
  const warnings = (existing.warnings || []).slice();
  const unknown  = (existing.unknown  || []).slice();

  const rows = sheet.getDataRange().getValues();
  if (!rows || rows.length === 0) return { fR, fS, fH, fN, warnings, unknown };

  const sheetName = sheet.getName();
  const tz = sheet.getParent().getSpreadsheetTimeZone();

  const VENUE_IDS = CONFIG.VENUES.map(v => v.id);
  const allCodes  = [...VENUE_IDS, ...Object.keys(CONFIG.ST_ALIAS_MAP)];
  const codePattern = '(?<![A-Za-z])(' + allCodes.join('|') + ')-([A-F])';
  const codeRegex   = new RegExp(codePattern, 'i');
  const codeRegexG  = new RegExp(codePattern, 'gi');

  CONFIG.EXCEL_ROWS_START.forEach(rS => {
    if (rS >= rows.length) return;
    CONFIG.EXCEL_COLS_INDEX.forEach(cI => {
      const dateCell = rows[rS] && rows[rS][cI];
      const dateKey = parseSheetDate(dateCell, tz);
      if (!dateKey) {
        // 看起來像日期、但不存在或格式不合（如 2/30）：略過該區塊並提醒，避免悄悄漏掉一週
        if (typeof dateCell === 'string' && /\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}\/\d{1,2}/.test(dateCell.normalize('NFKC'))) {
          warnings.push('日期不存在或無法辨識，該區塊已略過：「' + dateCell.trim() + '」← ' + sheetName + ' 第 ' + (rS + 1) + ' 列');
        }
        return;
      }
      if (!fR[dateKey]) fR[dateKey] = Object.fromEntries(VENUE_IDS.map(id => [id, {}]));
      if (!fS[dateKey]) fS[dateKey] = {};
      // 節目 / 提醒：同一天若已由先前的工作表寫入，新值為空白時保留舊值（非空白則以後處理的為準）
      const prevH = fH[dateKey] || {};
      fH[dateKey] = Object.fromEntries(CONFIG.VENUES.map(v => {
        const t = String((rows[rS + v.excelRow] && rows[rS + v.excelRow][cI]) || '').trim();
        return [v.id, t || prevH[v.id] || ''];
      }));
      const noteText = String((rows[rS + CONFIG.EXCEL_NOTE_ROW_OFFSET] && rows[rS + CONFIG.EXCEL_NOTE_ROW_OFFSET][cI]) || '').trim();
      fN[dateKey] = noteText || fN[dateKey] || '';

      for (let r = rS + CONFIG.EXCEL_STAFF_RANGE.start; r <= rS + CONFIG.EXCEL_STAFF_RANGE.end; r += 2) {
        if (r >= rows.length) break;
        const name = String((rows[r] && rows[r][1]) || '').trim();
        if (!CONFIG.STAFF_ORDER.includes(name)) {
          if (NAME_LIKE_RE.test(name) && !CONFIG.IGNORE_NAMES.includes(name) && !unknown.includes(name)) unknown.push(name);
          continue;
        }

        const rawCode = String((rows[r + 1] && rows[r + 1][cI]) || '').trim();
        const code    = normalizeCode_(rawCode);
        const where   = '「' + rawCode + '」← ' + sheetName + ' ' + dateKey + ' ' + name;

        // 1) 優先辨識場館班別（避免被「休/支援」等關鍵字吃掉，例如 GT-A 補休）
        const match = code.match(codeRegex);
        if (match) {
          const vid = match[1].toUpperCase();
          const sh  = CONFIG.SHIFT_MAP[match[2].toUpperCase()] || 'A';
          clearRoster_(fR, dateKey, name);   // 後處理的工作表優先：先清掉先前工作表留下的場館排班
          if (CONFIG.ST_ALIAS_MAP[vid]) {
            CONFIG.ST_ALIAS_MAP[vid].forEach(targetVid => {
              if (!fR[dateKey][targetVid]) fR[dateKey][targetVid] = {};
              fR[dateKey][targetVid][name] = { shift: sh };
            });
          } else {
            if (!fR[dateKey][vid]) fR[dateKey][vid] = {};
            fR[dateKey][vid][name] = { shift: sh };
          }
          fS[dateKey][name] = '';   // 有排班，清除狀態

          // 不阻擋同步，但提醒人工確認
          if (LEAVE_RE.test(code) || OFFICE_RE.test(code)) {
            warnings.push('同時含場館班別與休假/辦公字樣，已依場館班別排班 ' + where);
          }
          const multi = code.match(codeRegexG);
          if (multi && multi.length > 1) {
            warnings.push('含多個場館班別，僅採用第一個（' + match[0].toUpperCase() + '） ' + where);
          }
          continue;
        }

        // 2) 空白：不覆蓋先前工作表（同一天出現在多張表）已寫入的結果；先前沒有任何結果才記休假
        if (code === '') {
          if (fS[dateKey][name] === undefined) fS[dateKey][name] = '休假';
          continue;
        }

        // 3) 明確的休假 / 辦公字樣：後處理的工作表優先，先清掉先前工作表留下的場館排班
        if (LEAVE_RE.test(code))  { clearRoster_(fR, dateKey, name); fS[dateKey][name] = '休假'; continue; }
        if (OFFICE_RE.test(code)) { clearRoster_(fR, dateKey, name); fS[dateKey][name] = '辦公'; continue; }

        // 4) 無法辨識：暫記休假（與前端空白處理一致）並提醒人工確認；
        //    但不蓋掉先前工作表已有的結果（避免「-」「—」之類的佔位符洗掉正確資料）
        if (fS[dateKey][name] === undefined) fS[dateKey][name] = '休假';
        warnings.push('無法辨識，暫以休假處理 ' + where);
      }
    });
  });

  return { fR, fS, fH, fN, warnings, unknown };
}

/* ══════════════════════════════════════════════════════════
   日期解析
   ══════════════════════════════════════════════════════════ */
function pad2_(n) { return String(n).padStart(2, '0'); }

// 年月日是否為「真實存在」的日期（來回驗證：2/30、非閏年的 2/29 會得到 false）
function validYmd_(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

function parseSheetDate(cell, tz) {
  if (!cell) return null;

  // 真正的日期儲存格：以「試算表時區」取年月日，不受腳本時區影響
  if (cell instanceof Date) {
    if (isNaN(cell.getTime())) return null;
    return Utilities.formatDate(cell, tz || Session.getScriptTimeZone(), 'yyyy/MM/dd');
  }

  // 日期序號：視為純日期（UTC 基準），避免時區造成差一天
  if (typeof cell === 'number' && cell > 1000) {
    const d = new Date(Math.round((cell - 25569) * 86400 * 1000));
    return d.getUTCFullYear() + '/' + pad2_(d.getUTCMonth() + 1) + '/' + pad2_(d.getUTCDate());
  }

  if (typeof cell === 'string') {
    const s = cell.normalize('NFKC');

    // 文字內已含西元年：2026/11/03、2026-11-03、2026.11.03
    const full = s.match(/(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})/);
    if (full) {
      const mm = parseInt(full[2], 10), dd = parseInt(full[3], 10);
      if (validYmd_(parseInt(full[1], 10), mm, dd)) return full[1] + '/' + pad2_(mm) + '/' + pad2_(dd);
      return null;
    }

    // 只有月/日（如 11/3）：依今天推測年份，只在跨年前後修正
    const m = s.match(/(\d{1,2})\/(\d{1,2})/);
    if (m) {
      const mm = parseInt(m[1], 10), dd = parseInt(m[2], 10);
      if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
      const now = new Date();
      let y = now.getFullYear();
      if (now.getMonth() >= 10 && mm <= 2) y++;
      else if (now.getMonth() <= 1 && mm >= 11) y--;
      if (!validYmd_(y, mm, dd)) return null;
      return y + '/' + pad2_(mm) + '/' + pad2_(dd);
    }
  }
  return null;
}

/* ══════════════════════════════════════════════════════════
   Firebase 固定帳號登入（帳密存在「指令碼屬性」，不寫在程式碼裡）
   需要的屬性：SYNC_EMAIL、SYNC_PASSWORD
   ══════════════════════════════════════════════════════════ */
function getFirebaseToken() {
  const props = PropertiesService.getScriptProperties();
  const email = props.getProperty('SYNC_EMAIL');
  const password = props.getProperty('SYNC_PASSWORD');
  if (!email || !password) throw new Error('缺少 Script Properties：SYNC_EMAIL / SYNC_PASSWORD');

  const url = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + CONFIG.FIREBASE_API_KEY;
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ email: email, password: password, returnSecureToken: true }),
    muteHttpExceptions: true,
  });

  let json = {};
  try { json = JSON.parse(res.getContentText()); } catch (e) { /* 非 JSON 回應，走下方錯誤 */ }
  if (!json.idToken) {
    throw new Error('Firebase 登入失敗 (' + res.getResponseCode() + ')：' + ((json.error && json.error.message) || 'unknown'));
  }
  Logger.log('🔑 Firebase 認證成功（固定帳號）');
  return json.idToken;
}

/* ══════════════════════════════════════════════════════════
   寫入 Firestore（只寫 fR / fS / fH / fN，warnings 不會上傳）；回傳寫入的位元組數
   ══════════════════════════════════════════════════════════ */
function writeToFirestore(token, data) {
  const docPath = 'artifacts/' + CONFIG.APP_ID + '/public/data/rosters/master';
  const url = 'https://firestore.googleapis.com/v1/projects/' + CONFIG.FIREBASE_PROJECT + '/databases/(default)/documents/' + docPath;

  const body = {
    fields: {
      roster:      { stringValue: JSON.stringify(data.fR) },
      statuses:    { stringValue: JSON.stringify(data.fS) },
      shows:       { stringValue: JSON.stringify(data.fH) },
      notes:       { stringValue: JSON.stringify(data.fN) },
      lastUpdated: { stringValue: new Date().toISOString() },
    }
  };
  const payload = JSON.stringify(body);
  // 以 UTF-8 位元組數計算（中文一字 3 bytes；用 payload.length 會嚴重低估）
  const bytes = Utilities.newBlob(payload, 'application/json').getBytes().length;
  if (bytes > CONFIG.MAX_PAYLOAD_BYTES) {
    throw new Error('資料量 ' + bytes + ' bytes，超過上限 ' + CONFIG.MAX_PAYLOAD_BYTES + ' bytes（Firestore 單一文件上限 1 MiB），已取消寫入。請清理過舊的日期資料。');
  }

  const res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: payload,
    muteHttpExceptions: true,
  });

  if (res.getResponseCode() !== 200) {
    throw new Error('Firestore 寫入失敗 (' + res.getResponseCode() + ')：' + res.getContentText());
  }
  Logger.log('📡 Firestore 寫入成功');
  return bytes;
}
