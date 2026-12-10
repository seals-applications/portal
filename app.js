/* ==========================================================================
   社内ポータル フロントエンド（Vanilla JS / SPA風）
   ========================================================================== */
'use strict';

const CONFIG = {
  // GAS Web アプリの URL（デプロイ後の「/exec」で終わる URL）。
  // 空のままだとデモモード（通信せずに画面だけ動く）で起動します。
  API_URL: 'https://script.google.com/macros/s/AKfycbxFV0yghLZJaB2MG4Mrdgpxqet_QaM7WkIL-kh2w_U7kq2wA1vlBhjaSFPRk7W0ubgc4Q/exec',

  // 既存の出退勤管理アプリの URL。空なら「準備中」扱い。
  ATTENDANCE_URL: 'https://seals-applications.github.io/kintai/',

  TZ: 'Asia/Tokyo',
  STORAGE_KEY: 'portal.auth.v1',
  NOW_DURATION: 60,
};

const DEMO = !CONFIG.API_URL;

/* ---------- 状態 ---------- */
const state = {
  auth: loadAuth(),      // { code, pin, name }
  status: null,          // getZoomStatus の結果
  lastResult: null,      // 直近に発行した会議
};

/* ---------- DOM ---------- */
const $ = (sel) => document.querySelector(sel);
const el = {
  views: { login: $('#view-login'), home: $('#view-home'), zoom: $('#view-zoom') },
  loading: $('#loading'), loadingText: $('#loading-text'), toast: $('#toast'),
};

/* ==========================================================================
   API
   ========================================================================== */
class ApiError extends Error {
  constructor(code, message, details) { super(message); this.code = code; this.details = details; }
}

/**
 * GAS へ POST。Content-Type を text/plain にすることで「単純リクエスト」となり、
 * プリフライト（OPTIONS）が発生しない＝GAS の CORS 制約を回避できる。
 */
async function api(action, params = {}, { auth = true } = {}) {
  const body = { action, ...params };
  if (auth) {
    if (!state.auth) throw new ApiError('AUTH_REQUIRED', 'ログインしてください。');
    body.code = state.auth.code;
    body.pin = state.auth.pin;
  }
  if (DEMO) return demoApi(body);

  let res;
  try {
    res = await fetch(CONFIG.API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      cache: 'no-store',
    });
  } catch (e) {
    throw new ApiError('NETWORK', '通信できませんでした。電波状況を確認して、もう一度お試しください。');
  }
  if (!res.ok) throw new ApiError('HTTP', `サーバーに接続できませんでした（${res.status}）。`);

  let json;
  try { json = await res.json(); } catch (e) {
    throw new ApiError('PARSE', 'サーバーの応答を読み取れませんでした。管理者に連絡してください。');
  }
  if (!json.ok) {
    const err = new ApiError(json.error, json.message || 'エラーが発生しました。', json.details);
    if (auth && json.error === 'AUTH_FAILED') forceLogout('ログイン情報が無効になりました。もう一度ログインしてください。');
    throw err;
  }
  return json.data;
}

/* ==========================================================================
   認証（localStorage に保持して次回から自動ログイン）
   ========================================================================== */
function loadAuth() {
  try {
    const a = JSON.parse(localStorage.getItem(CONFIG.STORAGE_KEY) || 'null');
    return a && a.code && a.pin ? a : null;
  } catch (e) { return null; }
}
function saveAuth(a) {
  state.auth = a;
  try { localStorage.setItem(CONFIG.STORAGE_KEY, JSON.stringify(a)); } catch (e) { /* プライベートモード等 */ }
}
/** 社員IDを6桁ゼロ埋めにそろえる（"2" → "000002"、全角数字も可） */
function normalizeEmployeeId(v) {
  const s = String(v || '').normalize('NFKC').replace(/\s/g, '');
  return /^\d{1,6}$/.test(s) ? s.padStart(6, '0') : s;
}
function clearAuth() {
  state.auth = null;
  try { localStorage.removeItem(CONFIG.STORAGE_KEY); } catch (e) { /* noop */ }
}
function forceLogout(message) {
  clearAuth();
  state.status = null;
  state.lastResult = null;
  location.hash = '#login';
  if (message) showFormError('#login-error', message);
}

async function onLoginSubmit(ev) {
  ev.preventDefault();
  const code = normalizeEmployeeId($('#login-code').value);
  const pin = $('#login-pin').value.trim();
  showFormError('#login-error', '');
  if (!code || !pin) return showFormError('#login-error', '社員IDとPINを入力してください。');
  if (!/^\d{6}$/.test(code)) return showFormError('#login-error', '社員IDは6桁の数字で入力してください。');
  $('#login-code').value = code;

  showLoading('ログイン中…');
  try {
    const user = await api('login', { code, pin }, { auth: false });
    saveAuth({ code: user.code, pin, name: user.name });
    $('#login-pin').value = '';
    location.hash = '#home';
    toast(`${user.name} さん、ようこそ`);
  } catch (e) {
    showFormError('#login-error', e.message);
  } finally {
    hideLoading();
  }
}

/** 自動ログイン時：裏で PIN が今も有効か確認し、氏名を最新化 */
async function verifyStoredAuth() {
  try {
    const user = await api('login', { code: state.auth.code, pin: state.auth.pin }, { auth: false });
    saveAuth({ ...state.auth, name: user.name });
    renderUser();
  } catch (e) {
    if (e.code === 'AUTH_FAILED') forceLogout('ログイン情報が無効になりました。もう一度ログインしてください。');
    // 通信エラー等は無視（オフラインでもメニューは表示する）
  }
}

/* ==========================================================================
   画面切り替え（hash ルーティング：Android の戻るボタンにも対応）
   ========================================================================== */
const ROUTES = {
  login: { title: '社内ポータル', auth: false },
  home: { title: '社内ポータル', auth: true },
  zoom: { title: 'Zoom URL発行', auth: true, back: true, onEnter: enterZoom },
};

function route() {
  let name = location.hash.replace(/^#/, '') || 'home';
  if (!ROUTES[name]) name = 'home';
  if (ROUTES[name].auth && !state.auth) name = 'login';
  if (name === 'login' && state.auth) name = 'home';
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);

  const r = ROUTES[name];
  Object.entries(el.views).forEach(([k, v]) => { v.hidden = k !== name; });
  document.title = name === 'home' || name === 'login' ? '社内ポータル' : `${r.title} | 社内ポータル`;
  window.scrollTo(0, 0);
  renderUser();
  if (r.onEnter) r.onEnter();
}

function renderUser() {
  const name = state.auth ? state.auth.name || state.auth.code : '';
  $('#home-name').textContent = name ? `${name} さん` : '';
  $('#greeting').textContent = name ? `${greetingWord()}　${fmtDateLong(Date.now())}` : '';
}

function greetingWord() {
  const h = Number(jstParts(Date.now()).hour);
  if (h < 11) return 'おはようございます';
  if (h < 18) return 'こんにちは';
  return 'お疲れさまです';
}

/* ==========================================================================
   Zoom 発行画面
   ========================================================================== */
function enterZoom() {
  const startInput = $('#s-start');
  if (!startInput.value || parseLocalInput(startInput.value) < Date.now()) {
    startInput.value = toLocalInput(nextSlot(Date.now(), 30));
  }
  startInput.min = toLocalInput(Date.now() - 5 * 60000);
  updateScheduleSummary();
  loadStatus();
}

async function loadStatus({ silent = false } = {}) {
  const box = $('#status-list');
  if (!silent && !state.status) box.innerHTML = '<p class="muted">読み込み中…</p>';
  const btn = $('#btn-refresh');
  btn.disabled = true;
  try {
    state.status = await api('getZoomStatus');
    renderStatus();
  } catch (e) {
    box.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'form__error';
    p.textContent = e.message;
    box.appendChild(p);
  } finally {
    btn.disabled = false;
  }
}

function renderStatus() {
  const s = state.status;
  const box = $('#status-list');
  $('#buffer-note').textContent = `※ 各会議の終了後${s.bufferMin}分間は次の会議を入れられません。`;

  const todayKey = dateKey(Date.now());
  const groups = new Map([[todayKey, []]]);
  s.meetings.forEach((m) => {
    const k = m.live ? todayKey : dateKey(m.start);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  });

  const html = [];
  for (const [key, list] of groups) {
    const isToday = key === todayKey;
    html.push(`<h3 class="status__day">${isToday ? `本日 ${fmtDate(Date.now())}` : fmtDate(list[0].start)}</h3>`);
    if (!list.length) {
      html.push('<p class="status__empty">本日の予約はありません。いつでも発行できます。</p>');
      continue;
    }
    list.forEach((m) => {
      html.push(`
        <div class="slot${m.live ? ' slot--live' : ''}">
          <span class="slot__time">${fmtTime(m.start)}–${fmtTime(m.end)}</span>
          <span class="slot__topic">${m.live ? '<span class="slot__live">開催中</span>' : ''}${esc(m.topic)}</span>
          ${m.issuer ? `<span class="slot__meta">発行：${esc(m.issuer)}</span>` : ''}
        </div>`);
    });
  }
  box.innerHTML = html.join('');
  updateNowWarning();
}

/** 「今すぐ開始」が他の会議と重なる場合に事前に警告（最終判定はサーバー） */
function updateNowWarning() {
  const warn = $('#now-warning');
  const c = state.status ? findConflictsLocal(Date.now(), Date.now() + CONFIG.NOW_DURATION * 60000) : [];
  if (!c.length) { warn.hidden = true; return; }
  const m = c[0];
  warn.textContent = `「${m.topic}」（${fmtTime(m.start)}–${fmtTime(m.end)}）と重なるため、今は発行できない可能性があります。`;
  warn.hidden = false;
}

function findConflictsLocal(start, end) {
  if (!state.status) return [];
  const buf = state.status.bufferMin * 60000;
  return state.status.meetings.filter((m) => start < m.end + buf && end > m.start);
}

async function onNowClick() {
  const start = Date.now();
  const end = start + CONFIG.NOW_DURATION * 60000;
  const ok = await confirmDialog(
    '今すぐ会議を開始しますか？',
    `${fmtTime(start)}〜${fmtTime(end)}（${CONFIG.NOW_DURATION}分）の会議URLを発行します。`
  );
  if (!ok) return;
  createMeeting({ mode: 'now', duration: CONFIG.NOW_DURATION, topic: '' });
}

async function onScheduleSubmit(ev) {
  ev.preventDefault();
  showFormError('#schedule-error', '');
  const startStr = $('#s-start').value;
  const duration = Number(document.querySelector('input[name="duration"]:checked').value);
  const topic = $('#s-topic').value.trim();
  const start = parseLocalInput(startStr);

  if (!startStr || isNaN(start)) return showFormError('#schedule-error', '開始日時を選択してください。');
  if (start < Date.now() - 5 * 60000) return showFormError('#schedule-error', '過去の日時は指定できません。');

  const ok = await confirmDialog(
    'この内容で発行しますか？',
    `${topic || '（会議名なし）'}\n${fmtDateTimeRange(start, start + duration * 60000)}（${duration}分）`
  );
  if (!ok) return;
  createMeeting({ mode: 'schedule', start: startStr, duration, topic });
}

async function createMeeting(params) {
  showLoading('Zoom URLを発行中…');
  try {
    const r = await api('createZoomMeeting', params);
    state.lastResult = r;
    renderResult(r);
    $('#s-topic').value = '';
    toast('Zoom URLを発行しました', 'success');
    loadStatus({ silent: true });
  } catch (e) {
    let msg = e.message;
    if (e.code === 'CONFLICT' && e.details && e.details.conflicts) {
      msg += '\n' + e.details.conflicts
        .map((c) => `・${fmtDateShort(c.start)} ${fmtTime(c.start)}–${fmtTime(c.end)} ${c.topic}${c.issuer ? `（${c.issuer}）` : ''}`)
        .join('\n');
    }
    if (params.mode === 'schedule') {
      showFormError('#schedule-error', msg);
    } else {
      toast(e.message, 'error');
      showNowError(msg);
    }
    if (e.code === 'CONFLICT') loadStatus({ silent: true });
  } finally {
    hideLoading();
  }
}

function showNowError(msg) {
  const warn = $('#now-warning');
  warn.textContent = msg;
  warn.hidden = false;
}

function renderResult(r) {
  $('#r-topic').textContent = r.topic;
  $('#r-when').textContent = fmtDateTimeRange(r.start, r.end);
  const url = $('#r-url');
  url.href = r.joinUrl;
  url.textContent = r.joinUrl;
  $('#r-id').textContent = formatMeetingId(r.id);
  $('#r-pass').textContent = r.passcode;
  $('#btn-open-zoom').href = r.joinUrl;
  $('#r-invite').textContent = buildInvitation(r);
  $('#btn-share').hidden = !navigator.share;
  const card = $('#result');
  card.hidden = false;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  card.focus({ preventScroll: true });
}

/** LINE やメールにそのまま貼れる案内文 */
function buildInvitation(r) {
  return [
    '【Zoomミーティングのご案内】',
    '',
    `■ 会議名：${r.topic}`,
    `■ 日時：${fmtDateTimeRange(r.start, r.end, true)}`,
    '',
    '■ 参加URL',
    r.joinUrl,
    '',
    `■ ミーティングID：${formatMeetingId(r.id)}`,
    `■ パスコード：${r.passcode}`,
    '',
    '※ 開始時刻になりましたら上記URLからご参加ください。',
  ].join('\n');
}

function updateScheduleSummary() {
  const start = parseLocalInput($('#s-start').value);
  const checked = document.querySelector('input[name="duration"]:checked');
  const duration = Number(checked ? checked.value : 60);
  const hint = $('#s-summary');
  if (isNaN(start)) { hint.textContent = ''; return; }
  const end = start + duration * 60000;
  const c = findConflictsLocal(start, end);
  hint.textContent = `${fmtDateTimeRange(start, end)}` + (c.length ? `　⚠ 「${c[0].topic}」と重なっています` : '');
  hint.style.color = c.length ? 'var(--warn-fg)' : '';
}

/* ==========================================================================
   UI 部品
   ========================================================================== */
function showLoading(text) {
  el.loadingText.textContent = text || '処理中…';
  el.loading.hidden = false;
}
function hideLoading() { el.loading.hidden = true; }

let toastTimer;
/** type: '' | 'success'（緑） | 'error'（赤）… 勤怠報告アプリと同じ配色 */
function toast(message, type = '') {
  el.toast.textContent = message;
  el.toast.classList.toggle('success', type === 'success');
  el.toast.classList.toggle('error', type === 'error');
  el.toast.classList.add('is-show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('is-show'), type === 'error' ? 4000 : 2200);
}

function showFormError(sel, message) {
  const p = $(sel);
  p.textContent = message || '';
  p.hidden = !message;
}

function confirmDialog(title, text, okLabel = '発行する') {
  const dlg = $('#dlg-confirm');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = okLabel;
  return new Promise((resolve) => {
    dlg.returnValue = '';
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
    dlg.showModal();
  });
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // 古いブラウザ / 非 HTTPS 用のフォールバック
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    ta.remove();
    return ok;
  }
}

/* ==========================================================================
   日時ユーティリティ（端末のタイムゾーンに関係なく日本時間で扱う）
   ========================================================================== */
const fmtCache = {};
function fmt(key, opts) {
  return (fmtCache[key] ||= new Intl.DateTimeFormat('ja-JP', { timeZone: CONFIG.TZ, ...opts }));
}
function jstParts(ms) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CONFIG.TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(ms);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}
const fmtTime = (ms) => fmt('t', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ms);
const fmtDate = (ms) => fmt('d', { month: 'numeric', day: 'numeric', weekday: 'short' }).format(ms);
const fmtDateShort = (ms) => fmt('ds', { month: 'numeric', day: 'numeric' }).format(ms);
const fmtDateLong = (ms) => fmt('dl', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' }).format(ms);
function fmtDateTimeRange(start, end, long = false) {
  return `${long ? fmtDateLong(start) : fmtDate(start)} ${fmtTime(start)}〜${fmtTime(end)}`;
}
function dateKey(ms) { const p = jstParts(ms); return `${p.year}-${p.month}-${p.day}`; }
function toLocalInput(ms) { const p = jstParts(ms); return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`; }
function parseLocalInput(s) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(s || '');
  return m ? new Date(`${m[1]}T${m[2]}:00+09:00`).getTime() : NaN;
}
function nextSlot(ms, stepMin) { const step = stepMin * 60000; return Math.ceil((ms + 60000) / step) * step; }
function formatMeetingId(id) {
  const s = String(id);
  if (s.length === 11) return `${s.slice(0, 3)} ${s.slice(3, 7)} ${s.slice(7)}`;
  if (s.length === 10) return `${s.slice(0, 3)} ${s.slice(3, 6)} ${s.slice(6)}`;
  return s;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ==========================================================================
   デモモード（API_URL 未設定時のみ。画面確認用のダミー応答）
   ========================================================================== */
const demoDb = { meetings: null };
async function demoApi(body) {
  await new Promise((r) => setTimeout(r, 500));
  const fail = (code, message, details) => { throw new ApiError(code, message, details); };
  if (!body.code || !body.pin) fail('AUTH_REQUIRED', '社員IDとPINを入力してください。');
  if (body.pin !== '1234') fail('AUTH_FAILED', '社員IDまたはPINが正しくありません。（デモ：PINは 1234）');
  const name = 'デモ 太郎';
  const now = Date.now();
  if (!demoDb.meetings) {
    const today = parseLocalInput(toLocalInput(now).slice(0, 10) + 'T00:00');
    demoDb.meetings = [
      { id: '81234567890', topic: '朝会', start: today + 9.5 * 3600e3, end: today + 10 * 3600e3, issuer: '山田' },
      { id: '82345678901', topic: 'A社 打ち合わせ', start: today + 14 * 3600e3, end: today + 15 * 3600e3, issuer: '佐藤' },
      { id: '83456789012', topic: '週次定例', start: today + 24 * 3600e3 + 10 * 3600e3, end: today + 24 * 3600e3 + 11 * 3600e3, issuer: '鈴木' },
    ];
  }
  const list = () => demoDb.meetings
    .map((m) => ({ ...m, live: m.start <= now && now < m.end }))
    .filter((m) => m.end > now)
    .sort((a, b) => a.start - b.start);

  switch (body.action) {
    case 'login': return { code: body.code, name, role: '' };
    case 'getZoomStatus': return { now, bufferMin: 10, durations: [30, 60, 90, 120], meetings: list() };
    case 'createZoomMeeting': {
      const start = body.mode === 'now' ? now : parseLocalInput(body.start);
      const end = start + body.duration * 60000;
      const conflicts = list().filter((m) => start < m.end + 600000 && end > m.start);
      if (conflicts.length) fail('CONFLICT', '指定の時間帯は他の会議と重なっています（各会議の終了後10分間も予約できません）。', { bufferMin: 10, conflicts });
      const id = String(80000000000 + Math.floor(Math.random() * 9999999999));
      const topic = body.topic || `会議（${name}）`;
      demoDb.meetings.push({ id, topic, start, end, issuer: name });
      return { id, topic, start, end, duration: body.duration, joinUrl: `https://us06web.zoom.us/j/${id}?pwd=DEMO`, passcode: '123456', issuer: name };
    }
    default: return fail('UNKNOWN_ACTION', '不明な操作です');
  }
}

/* ==========================================================================
   起動
   ========================================================================== */
function bindEvents() {
  window.addEventListener('hashchange', route);
  $('#form-login').addEventListener('submit', onLoginSubmit);
  $('#btn-logout').addEventListener('click', async () => {
    const who = state.auth ? `${state.auth.name || ''} さん（社員ID：${state.auth.code}）` : '';
    if (await confirmDialog('ログアウトしますか？', who, 'ログアウト')) {
      forceLogout();
      toast('ログアウトしました');
    }
  });

  // ダイアログ外（背景）タップで閉じる
  document.querySelectorAll('dialog.sheet').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target === d) d.close('cancel'); });
  });

  const att = $('#menu-attendance');
  if (CONFIG.ATTENDANCE_URL) {
    att.href = CONFIG.ATTENDANCE_URL;
  } else {
    $('#attendance-desc').textContent = '現在準備中です';
    att.addEventListener('click', (e) => { e.preventDefault(); toast('出退勤管理は準備中です'); });
  }

  $('#btn-refresh').addEventListener('click', () => loadStatus());
  $('#btn-now').addEventListener('click', onNowClick);
  $('#form-schedule').addEventListener('submit', onScheduleSubmit);
  $('#s-start').addEventListener('change', updateScheduleSummary);
  $('#s-start').addEventListener('input', updateScheduleSummary);
  document.querySelectorAll('input[name="duration"]').forEach((r) => r.addEventListener('change', updateScheduleSummary));

  $('#btn-copy-invite').addEventListener('click', async () => {
    if (!state.lastResult) return;
    const ok = await copyText(buildInvitation(state.lastResult));
    toast(ok ? '案内文をコピーしました' : 'コピーできませんでした', ok ? 'success' : 'error');
  });
  $('#btn-copy-url').addEventListener('click', async () => {
    if (!state.lastResult) return;
    const ok = await copyText(state.lastResult.joinUrl);
    toast(ok ? 'URLをコピーしました' : 'コピーできませんでした', ok ? 'success' : 'error');
  });
  $('#btn-share').addEventListener('click', async () => {
    if (!state.lastResult || !navigator.share) return;
    try { await navigator.share({ text: buildInvitation(state.lastResult) }); } catch (e) { /* キャンセル */ }
  });
  $('#btn-result-close').addEventListener('click', () => {
    $('#result').hidden = true;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // アプリに戻ってきたとき（タブ復帰）に空き状況を最新化
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !el.views.zoom.hidden) loadStatus({ silent: true });
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => { /* 失敗してもアプリは動く */ });
  }
}

bindEvents();
route();
if (state.auth) verifyStoredAuth();
registerServiceWorker();
if (DEMO) setTimeout(() => toast('デモモード（API_URL 未設定）／PIN: 1234'), 400);
