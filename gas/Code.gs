/**
 * 社内ポータル API（Google Apps Script Web アプリ）
 *
 * - フロントエンド（GitHub Pages）から text/plain で JSON を POST してもらう
 * - doPost(e) が「認証 → action によるルーティング」を一手に担う
 * - 機能を増やすときは doPost の switch に case を 1 行足し、処理関数を追加するだけ
 *
 * 必要なスクリプトプロパティ
 *   ZOOM_ACCOUNT_ID / ZOOM_CLIENT_ID / ZOOM_CLIENT_SECRET : Zoom Server-to-Server OAuth の認証情報
 *   ZOOM_USER_ID   (任意) : 会議を作成する有料ライセンスユーザーのメールアドレス。未設定なら "me"
 *   SPREADSHEET_ID (任意) : スタンドアロンで作る場合のみ。スプレッドシートにバインドしたなら不要
 */

const CONFIG = {
  TZ: 'Asia/Tokyo',
  SHEET_EMPLOYEES: '社員マスタ',
  SHEET_ZOOM_LOG: 'Zoom発行ログ',
  BUFFER_MIN: 10,                       // 既存会議の終了後、次の会議を入れられない時間（分）
  ALLOWED_DURATIONS: [30, 60, 90, 120], // 所要時間の選択肢（分）
  STATUS_DAYS: 7,                       // 空き状況として返す日数（本日を含む）
  MAX_AHEAD_DAYS: 90,                   // 何日先まで予約できるか
  LOGIN_MAX_FAIL: 5,                    // PIN を連続で間違えられる回数
  LOGIN_LOCK_SEC: 15 * 60,              // 上限を超えたときのロック時間（秒）
  EMPLOYEE_ID_DIGITS: 6,                // 社員IDの桁数（000001〜）
  LOCK_WAIT_MS: 20 * 1000,              // 同時発行時に順番待ちする最大時間
};

const EMPLOYEE_HEADERS = ['社員ID', '氏名', 'PIN', '有効', '権限', '備考'];
const ZOOM_LOG_HEADERS = [
  '発行日時', '社員ID', '発行者名', '会議名', '開始日時', '終了日時',
  '所要時間(分)', 'ミーティングID', '参加URL', 'パスコード', '発行種別',
];

/* =========================================================================
 * エントリポイント / ルーター
 * ========================================================================= */

function doPost(e) {
  let req;
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'BAD_REQUEST', message: 'リクエストの形式が正しくありません。' });
  }

  try {
    const action = String(req.action || '');
    if (action === 'ping') return json_({ ok: true, data: { time: Date.now() } });

    // ping 以外はすべて社員ID + PIN で認証
    const user = authenticate_(req.code, req.pin);

    let data;
    switch (action) {
      case 'login':
        data = { code: user.code, name: user.name, role: user.role };
        break;
      case 'getZoomStatus':
        data = getZoomStatus_(user, req);
        break;
      case 'createZoomMeeting':
        data = createZoomMeeting_(user, req);
        break;

      // ---- 将来の拡張はここに追加 ----
      // case 'clockIn':   data = clockIn_(user, req);   break;
      // case 'clockOut':  data = clockOut_(user, req);  break;
      // case 'getShift':  data = getShift_(user, req);  break;

      default:
        throw new AppError('UNKNOWN_ACTION', '不明な操作です: ' + action);
    }
    return json_({ ok: true, data: data });
  } catch (err) {
    if (err instanceof AppError) {
      return json_({ ok: false, error: err.code, message: err.message, details: err.details || null });
    }
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'INTERNAL', message: 'サーバーでエラーが発生しました。時間をおいて再度お試しください。' });
  }
}

/** ブラウザで /exec を開いたときの疎通確認用 */
function doGet() {
  return json_({ ok: true, data: { service: 'portal-api', time: Date.now() } });
}

class AppError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* =========================================================================
 * 認証（社員マスタ）
 * ========================================================================= */

function authenticate_(code, pin) {
  code = normalizeEmployeeId_(code);
  pin = String(pin || '').trim();
  if (!code || !pin) throw new AppError('AUTH_REQUIRED', '社員IDとPINを入力してください。');

  const cache = CacheService.getScriptCache();
  const failKey = 'loginfail_' + code;
  const fails = Number(cache.get(failKey) || 0);
  if (fails >= CONFIG.LOGIN_MAX_FAIL) {
    throw new AppError('AUTH_LOCKED', 'PINの入力ミスが続いたため、一時的にロックしています。15分ほどおいて再度お試しください。');
  }

  const emp = findEmployee_(code);
  if (!emp || !emp.active || emp.pin !== pin) {
    cache.put(failKey, String(fails + 1), CONFIG.LOGIN_LOCK_SEC);
    throw new AppError('AUTH_FAILED', '社員IDまたはPINが正しくありません。');
  }
  if (fails) cache.remove(failKey);
  return emp;
}

function findEmployee_(code) {
  const values = getSheet_(CONFIG.SHEET_EMPLOYEES).getDataRange().getDisplayValues();
  const h = headerIndex_(values[0]);
  const idCol = h['社員ID'] != null ? h['社員ID'] : h['社員コード']; // 旧見出しにも対応
  if (idCol == null || h['氏名'] == null || h['PIN'] == null) {
    throw new AppError('CONFIG', '社員マスタの見出し（社員ID／氏名／PIN）が見つかりません。');
  }
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (normalizeEmployeeId_(row[idCol]) !== code) continue;
    const activeCell = h['有効'] == null ? '' : String(row[h['有効']]).trim().toUpperCase();
    return {
      code: code,
      name: String(row[h['氏名']]).trim(),
      pin: String(row[h['PIN']]).trim(),
      active: activeCell !== 'FALSE' && activeCell !== '無効',
      role: h['権限'] == null ? '' : String(row[h['権限']]).trim(),
    };
  }
  return null;
}

/**
 * 社員IDを 6 桁のゼロ埋め文字列にそろえる（"2" / 2 / "000002" → "000002"）。
 * シートで数値扱いになり先頭の 0 が消えていても照合できるようにする。
 */
function normalizeEmployeeId_(v) {
  const s = String(v == null ? '' : v).normalize('NFKC').trim(); // 全角数字も半角に
  if (!/^\d+$/.test(s)) return s;
  return s.length >= CONFIG.EMPLOYEE_ID_DIGITS ? s : ('000000000' + s).slice(-CONFIG.EMPLOYEE_ID_DIGITS);
}

/* =========================================================================
 * Zoom: 空き状況
 * ========================================================================= */

function getZoomStatus_(user, req) {
  const now = Date.now();
  const horizon = startOfDayJst_(now) + CONFIG.STATUS_DAYS * 86400000;
  const log = readZoomLog_();

  const meetings = listZoomMeetings_()
    .filter(function (m) { return (m.live || m.end > now) && m.start < horizon; })
    .map(function (m) {
      return {
        id: m.id,
        topic: m.topic,
        start: m.start,
        end: m.end,
        live: m.live,
        issuer: log.issuerById[m.id] || '',
      };
    });

  return { now: now, bufferMin: CONFIG.BUFFER_MIN, durations: CONFIG.ALLOWED_DURATIONS, meetings: meetings };
}

/* =========================================================================
 * Zoom: 会議の発行
 * ========================================================================= */

function createZoomMeeting_(user, req) {
  const mode = req.mode === 'now' ? 'now' : 'schedule';
  const duration = Number(req.duration || 60);
  if (CONFIG.ALLOWED_DURATIONS.indexOf(duration) < 0) {
    throw new AppError('BAD_DURATION', '所要時間は ' + CONFIG.ALLOWED_DURATIONS.join('/') + ' 分から選んでください。');
  }

  let topic = String(req.topic || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!topic) topic = '会議（' + user.name + '）';

  const now = Date.now();
  let start;
  if (mode === 'now') {
    start = now;
  } else {
    start = parseJstLocal_(req.start);
    if (start == null) throw new AppError('BAD_START', '開始日時を正しく指定してください。');
    if (start < now - 5 * 60000) throw new AppError('PAST', '過去の日時は指定できません。');
    if (start > now + CONFIG.MAX_AHEAD_DAYS * 86400000) {
      throw new AppError('TOO_FAR', CONFIG.MAX_AHEAD_DAYS + '日以上先の予約はできません。');
    }
  }
  const end = start + duration * 60000;

  // 同時押し・二重発行の防止：重複チェック〜作成〜ログ記録までを直列化
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_WAIT_MS)) {
    throw new AppError('BUSY', '他の方が発行処理中です。数秒おいてもう一度お試しください。');
  }
  try {
    const log = readZoomLog_();
    const existing = mergeMeetings_(listZoomMeetings_(), log.recent);
    const conflicts = findConflicts_(existing, start, end);
    if (conflicts.length) {
      throw new AppError(
        'CONFLICT',
        '指定の時間帯は他の会議と重なっています（各会議の終了後' + CONFIG.BUFFER_MIN + '分間も予約できません）。',
        {
          bufferMin: CONFIG.BUFFER_MIN,
          conflicts: conflicts.map(function (m) {
            return { topic: m.topic, start: m.start, end: m.end, live: m.live, issuer: log.issuerById[m.id] || '' };
          }),
        }
      );
    }

    const passcode = generatePasscode_();
    const created = zoomApi_('post', '/users/' + encodeURIComponent(zoomUserId_()) + '/meetings', {
      topic: topic,
      type: 2, // 予約ミーティング
      start_time: Utilities.formatDate(new Date(start), CONFIG.TZ, "yyyy-MM-dd'T'HH:mm:ss"),
      duration: duration,
      timezone: CONFIG.TZ,
      password: passcode,
      agenda: '発行者: ' + user.name + '（社内ポータル）',
      settings: {
        // ホスト不在でも会議が成立するようにする
        join_before_host: true,
        jbh_time: 0,
        waiting_room: false,
        mute_upon_entry: true,
        host_video: false,
        participant_video: false,
        approval_type: 2,
        auto_recording: 'none',
        meeting_authentication: false,
      },
    });

    const result = {
      id: String(created.id),
      topic: created.topic || topic,
      start: start,
      end: end,
      duration: duration,
      joinUrl: created.join_url,
      passcode: created.password || passcode,
      issuer: user.name,
    };

    appendZoomLog_(user, result, mode);
    return result;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 重複判定：希望開始 < (既存終了 + バッファ) かつ 希望終了 > 既存開始
 */
function findConflicts_(meetings, start, end) {
  const buf = CONFIG.BUFFER_MIN * 60000;
  return meetings.filter(function (m) {
    return start < m.end + buf && end > m.start;
  });
}

/** Zoom API の upcoming + live を取得し、ミーティングIDで重複を除いて返す */
function listZoomMeetings_() {
  const userPath = '/users/' + encodeURIComponent(zoomUserId_()) + '/meetings';
  const now = Date.now();
  const byId = {};

  ['live', 'upcoming'].forEach(function (type) {
    let pageToken = '';
    do {
      const q = '?type=' + type + '&page_size=300' + (pageToken ? '&next_page_token=' + encodeURIComponent(pageToken) : '');
      const body = zoomApi_('get', userPath + q);
      (body.meetings || []).forEach(function (m) {
        if (!m.start_time) return; // 日時のない定期会議などは対象外
        const id = String(m.id);
        const start = new Date(m.start_time).getTime();
        let end = start + (Number(m.duration) || 60) * 60000;
        const live = type === 'live';
        if (live) end = Math.max(end, now); // 予定時間を過ぎても開催中なら「今」まで使用中
        const prev = byId[id];
        byId[id] = {
          id: id,
          topic: m.topic || '(無題)',
          start: prev ? Math.min(prev.start, start) : start,
          end: prev ? Math.max(prev.end, end) : end,
          live: live || (prev ? prev.live : false),
        };
      });
      pageToken = body.next_page_token || '';
    } while (pageToken);
  });

  return sortByStart_(Object.keys(byId).map(function (k) { return byId[k]; }));
}

/** Zoom 側の一覧反映が遅れた場合に備え、直近数分に発行したログも重複判定に加える */
function mergeMeetings_(apiMeetings, logMeetings) {
  const ids = {};
  apiMeetings.forEach(function (m) { ids[m.id] = true; });
  return sortByStart_(apiMeetings.concat(logMeetings.filter(function (m) { return !ids[m.id]; })));
}

function sortByStart_(list) {
  return list.sort(function (a, b) { return a.start - b.start; });
}

/* =========================================================================
 * Zoom API（Server-to-Server OAuth）
 * ========================================================================= */

function zoomUserId_() {
  return PropertiesService.getScriptProperties().getProperty('ZOOM_USER_ID') || 'me';
}

function getZoomToken_(forceRefresh) {
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    const cached = cache.get('zoom_access_token');
    if (cached) return cached;
  }

  const props = PropertiesService.getScriptProperties();
  const accountId = props.getProperty('ZOOM_ACCOUNT_ID');
  const clientId = props.getProperty('ZOOM_CLIENT_ID');
  const clientSecret = props.getProperty('ZOOM_CLIENT_SECRET');
  if (!accountId || !clientId || !clientSecret) {
    throw new AppError('CONFIG', 'Zoom連携の設定（スクリプトプロパティ）が完了していません。管理者に連絡してください。');
  }

  const res = UrlFetchApp.fetch(
    'https://zoom.us/oauth/token?grant_type=account_credentials&account_id=' + encodeURIComponent(accountId),
    {
      method: 'post',
      headers: { Authorization: 'Basic ' + Utilities.base64Encode(clientId + ':' + clientSecret) },
      muteHttpExceptions: true,
    }
  );
  if (res.getResponseCode() !== 200) {
    console.error('Zoom token error', res.getResponseCode(), res.getContentText());
    throw new AppError('ZOOM_AUTH', 'Zoomとの認証に失敗しました。管理者に連絡してください。');
  }
  const body = JSON.parse(res.getContentText());
  // 有効期限（通常 3600 秒）の 5 分前までキャッシュ
  const ttl = Math.max(60, Math.min(21600, (Number(body.expires_in) || 3600) - 300));
  cache.put('zoom_access_token', body.access_token, ttl);
  return body.access_token;
}

function zoomApi_(method, path, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const options = {
      method: method,
      headers: { Authorization: 'Bearer ' + getZoomToken_(attempt > 0) },
      contentType: 'application/json',
      muteHttpExceptions: true,
    };
    if (payload) options.payload = JSON.stringify(payload);

    const res = UrlFetchApp.fetch('https://api.zoom.us/v2' + path, options);
    const status = res.getResponseCode();
    const text = res.getContentText();

    if (status === 401 && attempt === 0) continue; // トークン失効 → 取り直して 1 回だけ再試行
    if (status >= 200 && status < 300) return text ? JSON.parse(text) : {};

    console.error('Zoom API error', method.toUpperCase(), path, status, text);
    let detail = '';
    try { detail = JSON.parse(text).message || ''; } catch (e) { /* noop */ }
    if (status === 429) throw new AppError('ZOOM_RATE', 'Zoomへのアクセスが集中しています。少し待ってから再度お試しください。');
    throw new AppError('ZOOM_API', 'Zoomでエラーが発生しました（' + status + (detail ? '：' + detail : '') + '）。');
  }
}

/* =========================================================================
 * スプレッドシート（Zoom発行ログ）
 * ========================================================================= */

function appendZoomLog_(user, m, mode) {
  const sh = getSheet_(CONFIG.SHEET_ZOOM_LOG);
  sh.appendRow([
    new Date(),
    "'" + user.code,      // 先頭の0を保持
    user.name,
    m.topic,
    new Date(m.start),
    new Date(m.end),
    m.duration,
    "'" + m.id,           // 11桁のIDが指数表記にならないよう文字列で保存
    m.joinUrl,
    "'" + m.passcode,
    mode === 'now' ? '今すぐ' : '日時指定',
  ]);
}

/**
 * ログを読み、ミーティングID → 発行者名 の対応表と、
 * 直近 5 分以内に発行された未終了の会議（Zoom 一覧の反映遅れ対策）を返す
 */
function readZoomLog_() {
  const sh = getSheet_(CONFIG.SHEET_ZOOM_LOG);
  const values = sh.getDataRange().getValues();
  const h = headerIndex_(values[0]);
  const issuerById = {};
  const recent = [];
  const now = Date.now();

  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const id = String(row[h['ミーティングID']] || '').replace(/^'/, '').trim();
    if (!id) continue;
    issuerById[id] = String(row[h['発行者名']] || '');

    const issuedAt = toMs_(row[h['発行日時']]);
    const start = toMs_(row[h['開始日時']]);
    const end = toMs_(row[h['終了日時']]);
    if (issuedAt && start && end && now - issuedAt < 5 * 60000 && end > now - CONFIG.BUFFER_MIN * 60000) {
      recent.push({ id: id, topic: String(row[h['会議名']] || ''), start: start, end: end, live: false });
    }
  }
  return { issuerById: issuerById, recent: recent };
}

/* =========================================================================
 * ユーティリティ
 * ========================================================================= */

function getSpreadsheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  return id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
}

function getSheet_(name) {
  const sh = getSpreadsheet_().getSheetByName(name);
  if (!sh) throw new AppError('CONFIG', 'シート「' + name + '」が見つかりません。管理者に連絡してください。');
  return sh;
}

function headerIndex_(headerRow) {
  const map = {};
  (headerRow || []).forEach(function (v, i) { map[String(v).trim()] = i; });
  return map;
}

/** "2026-12-10T14:30"（日本時間）→ epoch ms */
function parseJstLocal_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/.exec(String(s || ''));
  if (!m) return null;
  const ms = new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':00+09:00').getTime();
  return isNaN(ms) ? null : ms;
}

function startOfDayJst_(ms) {
  const d = Utilities.formatDate(new Date(ms), CONFIG.TZ, 'yyyy-MM-dd');
  return new Date(d + 'T00:00:00+09:00').getTime();
}

function toMs_(v) {
  if (v instanceof Date) return v.getTime();
  const t = new Date(v).getTime();
  return isNaN(t) ? 0 : t;
}

function generatePasscode_() {
  let s = '';
  for (let i = 0; i < 6; i++) s += Math.floor(Math.random() * 10);
  return s;
}

/* =========================================================================
 * 管理者用（エディタから手動実行）
 * ========================================================================= */

/** 必要なシートと見出しを作成する。何度実行しても既存データは消えない */
function setupSheets() {
  const ss = getSpreadsheet_();
  ensureSheet_(ss, CONFIG.SHEET_EMPLOYEES, EMPLOYEE_HEADERS, function (sh) {
    sh.getRange('A:A').setNumberFormat('@'); // 社員ID：先頭の0を保持
    sh.getRange('C:C').setNumberFormat('@'); // PIN：先頭の0を保持
    sh.getRange('D2:D50').insertCheckboxes();
  });
  ensureSheet_(ss, CONFIG.SHEET_ZOOM_LOG, ZOOM_LOG_HEADERS, function (sh) {
    sh.getRange('A:A').setNumberFormat('yyyy/mm/dd hh:mm:ss');
    sh.getRange('B:B').setNumberFormat('@');
    sh.getRange('E:F').setNumberFormat('yyyy/mm/dd hh:mm');
    sh.getRange('H:H').setNumberFormat('@');
    sh.getRange('J:J').setNumberFormat('@');
  });
  console.log('シートの準備が完了しました。');
}

function ensureSheet_(ss, name, headers, init) {
  let sh = ss.getSheetByName(name);
  if (sh) {
    console.log('既存のシートを使用: ' + name);
    return sh;
  }
  sh = ss.insertSheet(name);
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#e8eefc');
  sh.setFrozenRows(1);
  if (init) init(sh);
  console.log('シートを作成: ' + name);
  return sh;
}

/** Zoom 連携の疎通確認。トークン取得と会議一覧の取得ができるかを確認する */
function testZoomConnection() {
  const token = getZoomToken_(true);
  console.log('アクセストークン取得 OK（' + token.length + '文字）');
  const user = zoomApi_('get', '/users/' + encodeURIComponent(zoomUserId_()));
  console.log('Zoomユーザー: ' + user.email + ' / ライセンス種別(type): ' + user.type + '（2 = 有料）');
  const meetings = listZoomMeetings_();
  console.log('予定・開催中の会議: ' + meetings.length + '件');
  meetings.slice(0, 10).forEach(function (m) {
    console.log(Utilities.formatDate(new Date(m.start), CONFIG.TZ, 'MM/dd HH:mm') + ' - ' +
      Utilities.formatDate(new Date(m.end), CONFIG.TZ, 'HH:mm') + ' ' + m.topic + (m.live ? '（開催中）' : ''));
  });
}
