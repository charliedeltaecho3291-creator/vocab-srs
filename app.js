'use strict';
/* 単語帳 SRS — 端末内保存（localStorage）・間隔反復・辞書から自動入力 */

const APP_VERSION = '2026-12-19-1';
const KEY = 'vsrs.v1';
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5;
const DAY_START_H = 4;          // 1日の区切りは朝4時（夜ふかしでも同じ日扱い）
const LEARN_AHEAD = 20 * MIN;   // ほかに無ければ20分先の学習中カードを前倒し

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- データ ---------- */
const DEFAULT_SETTINGS = { newPerDay: 10, autoSpeak: true, dir: 'en' };
let db = load();

function load() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY));
    if (d && Array.isArray(d.cards)) {
      d.settings = { ...DEFAULT_SETTINGS, ...(d.settings || {}) };
      d.log = d.log || {};
      return d;
    }
  } catch (e) { /* 壊れていたら新規 */ }
  return { cards: [], settings: { ...DEFAULT_SETTINGS }, log: {} };
}
function save(opts = {}) {
  if (!opts.keepChange) db.lastChange = Date.now();
  const json = JSON.stringify(db);
  try { localStorage.setItem(KEY, json); }
  catch (e) { toast('保存できませんでした（容量不足の可能性）'); }
  idbPut(json); // 予備の保存先（IndexedDB）にも同じものを書く
}

/* ---------- 予備の保存先（IndexedDB） ---------- */
function idbOpen() {
  return new Promise((res, rej) => {
    if (!('indexedDB' in window)) { rej(new Error('no idb')); return; }
    const r = indexedDB.open('vsrs', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idbPut(json) {
  idbOpen().then((d) => { const tx = d.transaction('kv', 'readwrite'); tx.objectStore('kv').put(json, 'db'); tx.oncomplete = () => d.close(); }).catch(() => {});
}
function idbGet() {
  return idbOpen().then((d) => new Promise((res) => {
    const r = d.transaction('kv').objectStore('kv').get('db');
    r.onsuccess = () => { d.close(); res(r.result || null); };
    r.onerror = () => { d.close(); res(null); };
  })).catch(() => null);
}
/** 起動時：localStorage が空なのに予備に単語が残っていれば戻す */
async function restoreFromIdb() {
  if (db.cards.length) { idbPut(JSON.stringify(db)); return; }
  const json = await idbGet();
  if (!json) return;
  try {
    const d = JSON.parse(json);
    if (d && Array.isArray(d.cards) && d.cards.length) {
      db = { ...d, settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) }, log: d.log || {} };
      localStorage.setItem(KEY, JSON.stringify(db));
      toast(`予備の保存から${d.cards.length}語を戻しました`);
      if (currentView === 'today') renderToday();
    }
  } catch (e) { /* 予備が壊れていれば何もしない */ }
}
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function norm(w) { return String(w || '').trim().toLowerCase(); }
function findByWord(w) { const n = norm(w); return db.cards.find((c) => norm(c.word) === n); }

/* ---------- 日付 ---------- */
function dayStart(t = Date.now()) {
  const d = new Date(t - DAY_START_H * HOUR);
  d.setHours(0, 0, 0, 0);
  return d.getTime() + DAY_START_H * HOUR;
}
function dayKey(t = Date.now()) {
  const d = new Date(dayStart(t));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function todayLog() { return db.log[dayKey()] || { new: 0, rev: 0, again: 0 }; }

/* ---------- 間隔反復（SM-2 をもとにした4段階） ---------- */
function graduate(n, iv, now) {
  n.state = 'review';
  n.step = 0;
  n.interval = Math.max(1, Math.min(Math.round(iv), 3650));
  n.due = dayStart(now) + n.interval * DAY;
}

/** g: 1=もう一度 2=難しい 3=普通 4=簡単。元のカードは変えずに新しいカードを返す */
function schedule(c, g, now = Date.now()) {
  const n = { ...c };
  n.ease = n.ease || 2.5;
  n.step = n.step || 0;
  n.interval = n.interval || 0;
  if (n.state === 'new' || n.state === 'learning') {
    const relearn = n.state === 'learning' && n.interval > 0; // 復習で忘れて学び直し中
    if (g === 1) { n.state = 'learning'; n.step = 0; n.due = now + 1 * MIN; }
    else if (g === 2) { n.state = 'learning'; n.due = now + (n.step > 0 ? 10 : 6) * MIN; }
    else if (g === 3) {
      if (n.step === 0 && !relearn) { n.state = 'learning'; n.step = 1; n.due = now + 10 * MIN; }
      else graduate(n, relearn ? n.interval : 1, now);
    } else {
      graduate(n, relearn ? Math.max(n.interval + 1, n.interval * 1.3) : 4, now);
    }
  } else {
    const iv = n.interval || 1;
    if (g === 1) {
      n.lapses = (n.lapses || 0) + 1;
      n.ease = Math.max(1.3, n.ease - 0.2);
      n.interval = Math.max(1, Math.round(iv * 0.5));
      n.state = 'learning'; n.step = 0; n.due = now + 10 * MIN;
    } else if (g === 2) {
      n.ease = Math.max(1.3, n.ease - 0.15);
      graduate(n, Math.max(iv + 1, iv * 1.2), now);
    } else if (g === 3) {
      graduate(n, Math.max(iv + 1, iv * n.ease), now);
    } else {
      n.ease = n.ease + 0.15;
      graduate(n, Math.max(iv + 2, iv * n.ease * 1.3), now);
    }
  }
  n.reps = (n.reps || 0) + 1;
  n.last = now;
  return n;
}

function fmtDays(d) {
  if (d < 30) return `${d}日`;
  if (d < 365) return `${(d / 30).toFixed(1).replace(/\.0$/, '')}ヶ月`;
  return `${(d / 365).toFixed(1).replace(/\.0$/, '')}年`;
}
function fmtNext(n, now) {
  if (n.state === 'review') return fmtDays(n.interval);
  const ms = n.due - now;
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MIN))}分`;
  return `${Math.round(ms / HOUR)}時間`;
}

/* ---------- 出題の順番 ---------- */
function counts(now = Date.now()) {
  let learn = 0, rev = 0, nw = 0;
  for (const c of db.cards) {
    if (c.state === 'new') nw++;
    else if (c.due <= now) { if (c.state === 'learning') learn++; else rev++; }
  }
  const newLeft = Math.max(0, db.settings.newPerDay - todayLog().new);
  return { learn, rev, newAvail: Math.min(nw, newLeft), newTotal: nw };
}

function nextCard(now = Date.now()) {
  const byDue = (a, b) => a.due - b.due;
  const learnDue = db.cards.filter((c) => c.state === 'learning' && c.due <= now).sort(byDue);
  if (learnDue.length) return learnDue[0];
  const revDue = db.cards.filter((c) => c.state === 'review' && c.due <= now).sort(byDue);
  if (revDue.length) return revDue[0];
  if (counts(now).newAvail > 0) {
    const nw = db.cards.filter((c) => c.state === 'new').sort((a, b) => a.created - b.created);
    if (nw.length) return nw[0];
  }
  const ahead = db.cards.filter((c) => c.state === 'learning' && c.due <= now + LEARN_AHEAD).sort(byDue);
  return ahead[0] || null;
}

/** 続けている日数（今日まだやっていなければ、きのうまでの連続） */
function streakDays(now = Date.now()) {
  const did = (t) => { const l = db.log[dayKey(t)]; return !!(l && l.rev); };
  let t = dayStart(now);
  if (!did(t)) t -= DAY;
  let n = 0;
  for (; did(t); t -= DAY) n++;
  return n;
}
/** あした出てくる枚数（復習の予定＋新しい単語の枠） */
function tomorrowCount(now = Date.now()) {
  const ds = dayStart(now);
  let rev = 0, nw = 0;
  for (const c of db.cards) {
    if (c.state === 'new') nw++;
    else if (c.due < ds + 2 * DAY) rev++;
  }
  return rev + Math.min(nw, db.settings.newPerDay);
}

/* ---------- 読み上げ ---------- */
let enVoice = null;
function pickVoice() {
  if (!('speechSynthesis' in window)) return;
  const vs = speechSynthesis.getVoices();
  enVoice = vs.find((v) => v.lang === 'en-US' && /Samantha|Ava|Allison|Google US/i.test(v.name))
    || vs.find((v) => v.lang === 'en-US') || vs.find((v) => /^en/i.test(v.lang)) || null;
}
if ('speechSynthesis' in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'en-US';
  if (enVoice) u.voice = enVoice;
  u.rate = 0.9;
  speechSynthesis.speak(u);
}

/* ---------- 辞書・翻訳 ---------- */
async function fetchJSON(url, ms = 10000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    return { ok: r.ok, status: r.status, data: r.ok ? await r.json() : null };
  } finally { clearTimeout(t); }
}

const HAS_JA = /[\u3040-\u30ff\u3400-\u9fff]/;
/** 英文を日本語に（MyMemory）。だめなら ''。上限に達したら quota.hit = true */
async function translateJa(text, quota) {
  if (!text || quota.hit) return '';
  try {
    const r = await fetchJSON('https://api.mymemory.translated.net/get?langpair=en|ja&q=' + encodeURIComponent(text.slice(0, 450)));
    if (!r.ok || !r.data) return '';
    if (r.data.quotaFinished || r.data.responseStatus === 429 || /MYMEMORY WARNING/i.test((r.data.responseData || {}).translatedText || '')) { quota.hit = true; return ''; }
    const t = String((r.data.responseData || {}).translatedText || '').trim();
    return HAS_JA.test(t) ? t : '';
  } catch (e) { return ''; }
}

/** opts.detail=false なら、定義・例文の日本語訳は取らない（まとめて追加のとき。翻訳の1日の上限を守る） */
async function lookup(word, opts = {}) {
  const w = word.trim();
  const out = { word: w, phonetic: '', defs: [], meaningJa: '', problems: [] };

  // 英英辞書（dictionaryapi.dev）
  try {
    const r = await fetchJSON('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(w.toLowerCase()));
    if (r.ok && Array.isArray(r.data)) {
      const entries = r.data;
      for (const e of entries) {
        if (!out.phonetic) out.phonetic = e.phonetic || (e.phonetics || []).map((p) => p.text).find(Boolean) || '';
      }
      const byPos = new Map();
      for (const e of entries) for (const m of e.meanings || []) {
        const list = byPos.get(m.partOfSpeech) || [];
        for (const d of m.definitions || []) list.push(d);
        byPos.set(m.partOfSpeech, list);
      }
      for (const [pos, list] of byPos) {
        const picked = list.slice(0, 2).map((d) => ({ pos, def: d.definition, ex: d.example || '' }));
        if (!picked.some((p) => p.ex)) {
          const withEx = list.find((d) => d.example);
          if (withEx && picked.length) picked[0].ex = withEx.example;
        }
        out.defs.push(...picked);
        if (out.defs.length >= 4) break;
      }
      out.defs = out.defs.slice(0, 4); // 定義は4つまで（日本語訳を付けるので、翻訳の上限を使いすぎない）
    } else if (r.status === 404) {
      out.problems.push('英英辞書に見つかりませんでした（つづり・熟語を確認）');
    } else {
      out.problems.push('英英辞書の取得に失敗しました');
    }
  } catch (e) {
    out.problems.push('英英辞書に接続できませんでした');
  }

  // 日本語訳（MyMemory）
  try {
    const r = await fetchJSON('https://api.mymemory.translated.net/get?langpair=en|ja&q=' + encodeURIComponent(w));
    if (r.ok && r.data) {
      const hasJa = (s) => /[぀-ヿ㐀-鿿]/.test(s);
      const clean = (s) => String(s || '').replace(/[。．.]+$/, '').trim();
      const cands = [];
      const main = clean(r.data.responseData && r.data.responseData.translatedText);
      if (main && hasJa(main)) cands.push(main);
      for (const m of r.data.matches || []) {
        const t = clean(m.translation);
        if (t && hasJa(t) && t.length <= 20 && norm(m.segment) === norm(w)) cands.push(t);
      }
      const uniq = [...new Set(cands)].slice(0, 4);
      out.meaningJa = uniq.join('、');
      if (r.data.quotaFinished) out.problems.push('翻訳の1日の上限に達しました（意味は手で入力）');
    }
    if (!out.meaningJa) out.problems.push('日本語訳を取得できませんでした（意味は手で入力）');
  } catch (e) {
    out.problems.push('翻訳サイトに接続できませんでした（意味は手で入力）');
  }

  // 定義と例文の日本語訳（英語と並べて見せる）
  if (opts.detail !== false && out.defs.length) {
    const quota = { hit: false };
    await Promise.all(out.defs.map(async (d) => {
      d.defJa = await translateJa(d.def, quota);
      if (d.ex) d.exJa = await translateJa(d.ex, quota);
    }));
    if (quota.hit) out.problems.push('翻訳の1日の上限に達しました（定義・例文の日本語訳は、あした「辞書から取り直す」で入ります）');
    else if (out.defs.some((d) => !d.defJa)) out.problems.push('一部の日本語訳を取得できませんでした');
  }
  return out;
}

function newCard(info) {
  return {
    id: uid(), word: info.word, phonetic: info.phonetic || '', meaningJa: info.meaningJa || '',
    defs: info.defs || [], memo: info.memo || '',
    created: Date.now(), state: 'new', due: 0, interval: 0, ease: 2.5, step: 0, reps: 0, lapses: 0,
  };
}

/* ---------- 共通の表示部品 ---------- */
function highlight(ex, word) {
  const s = esc(ex);
  const base = esc(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!base) return s;
  return s.replace(new RegExp(`\\b(${base}\\w*)`, 'gi'), '<b>$1</b>');
}
function defsHTML(defs, word, removable) {
  if (!defs || !defs.length) return '<p class="note">英英の定義：資料なし</p>';
  return '<ul class="defs">' + defs.map((d, i) => `
    <li><div class="dtext"><span class="pos">${esc(d.pos)}</span>${esc(d.def)}
      ${d.defJa ? `<span class="dja">${esc(d.defJa)}</span>` : ''}
      ${d.ex ? `<span class="ex">${highlight(d.ex, word)}</span>` : ''}
      ${d.ex && d.exJa ? `<span class="exja">${esc(d.exJa)}</span>` : ''}</div>
      ${removable ? `<button type="button" class="x-btn" data-rm="${i}" aria-label="この定義を外す">✕</button>` : ''}</li>`).join('') + '</ul>';
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2400);
}

/* ---------- タブ ---------- */
const ANIM = 'flip'; // 画面の切り替えは「ページをめくる」に決定（2026-12-11 ユーザー。選ぶ欄はなし）
/** 画面やカードを出すときの動き。dir: 1=右（先）へ、-1=左（前）へ */
function animate(el, dir = 1, kind) {
  if (!el) return;
  const a = kind || ANIM;
  el.classList.remove('anim-sheet', 'anim-' + ANIM);
  el.style.setProperty('--dir', dir);
  void el.offsetWidth; // 同じ動きをもう一度はじめから
  el.classList.add('anim-' + a);
}
const VIEW_ORDER = ['today', 'add', 'list', 'settings'];

let currentView = 'today';
function show(v) {
  const moved = v !== currentView;
  const dir = VIEW_ORDER.indexOf(v) >= VIEW_ORDER.indexOf(currentView) ? 1 : -1;
  currentView = v;
  for (const s of document.querySelectorAll('.view')) s.hidden = s.id !== 'v-' + v;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', b.dataset.v === v);
  if (v === 'today') renderToday();
  if (v === 'list') renderList();
  if (v === 'settings') renderSettings();
  if (v === 'add') setTimeout(() => $('#lookupInput').focus(), 50);
  window.scrollTo(0, 0);
  if (moved) animate($('#v-' + v), dir);
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) show(b.dataset.v); });

/* ---------- 今日 ---------- */
function renderToday() {
  const now = Date.now();
  const c = counts(now);
  $('#cNew').textContent = c.newAvail;
  $('#cLearn').textContent = c.learn;
  $('#cRev').textContent = c.rev;
  const total = c.newAvail + c.learn + c.rev;
  const start = $('#startBtn');
  const note = $('#todayNote');
  $('#welcome').hidden = !!db.cards.length;
  $('#v-today').classList.toggle('empty', !db.cards.length);
  if (!db.cards.length) {
    start.disabled = true;
    note.textContent = 'まだ単語がありません。「追加」から登録してください。';
  } else if (total === 0) {
    const ahead = nextCard(now);
    start.disabled = !ahead;
    start.textContent = ahead ? '学習中の単語を前倒しで見る' : '学習をはじめる';
    const nextDue = db.cards.filter((x) => x.state !== 'new').map((x) => x.due).sort((a, b) => a - b)[0];
    note.textContent = '今日の分は終わりました。'
      + (nextDue ? ` 次は ${new Date(nextDue).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} ごろ。` : '')
      + (c.newTotal ? ` 未学習の単語はあと${c.newTotal}語（1日の新規数は設定で変えられます）。` : '');
  } else {
    start.disabled = false;
    start.textContent = '学習をはじめる';
    note.textContent = '';
  }
  $('#backupBanner').hidden = !needsBackup(now);
  const lg = todayLog();
  // 進み具合：今日答えた回数 ÷（答えた回数＋のこりの枚数）
  const pct = total + lg.rev ? Math.round((lg.rev / (lg.rev + total)) * 100) : 0;
  const pb = $('#progress');
  pb.hidden = !db.cards.length;
  pb.innerHTML = total === 0 && lg.rev
    ? `<div class="ptop"><span class="pmain">今日の分は完了</span><span class="psub">${lg.rev}回 答えました</span></div><div class="pbar full"><i style="width:100%"></i></div>`
    : `<div class="ptop"><span class="pmain">あと<b>${total}</b>枚</span><span class="psub">${lg.rev ? `${lg.rev}回 答えました・${pct}%` : 'まだ始めていません'}</span></div><div class="pbar"><i style="width:${pct}%"></i></div>`;

  // この1週間：やった日に印（中の数字は答えた回数）
  const st = streakDays(now);
  $('#streak').innerHTML = st ? `<b>${st}</b>日つづいています` : (db.cards.length ? '今日やると、ここに印がつきます' : '');
  const wd7 = ['日', '月', '火', '水', '木', '金', '土'];
  let wk = '';
  for (let i = 6; i >= 0; i--) {
    const t = dayStart(now) - i * DAY;
    const l = db.log[dayKey(t)];
    const n = (l && l.rev) || 0;
    wk += `<div class="d${n ? ' on' : ''}${i === 0 ? ' today' : ''}"><span class="dot">${n > 99 ? '99+' : n || ''}</span><span>${i === 0 ? '今日' : wd7[new Date(t).getDay()]}</span></div>`;
  }
  $('#week').innerHTML = wk;

  // 7日間の予定（新規を除く）
  const ds = dayStart(now);
  const days = [];
  for (let i = 0; i < 7; i++) days.push(0);
  for (const x of db.cards) {
    if (x.state === 'new') continue;
    const idx = Math.floor((Math.max(x.due, ds) - ds) / DAY);
    if (idx >= 0 && idx < 7) days[idx]++;
  }
  const max = Math.max(1, ...days);
  const wd = ['日', '月', '火', '水', '木', '金', '土'];
  $('#forecast').innerHTML = days.map((n, i) => {
    const label = i === 0 ? '今日' : wd[new Date(ds + i * DAY).getDay()];
    return `<div class="fc"><span class="n">${n}</span><div class="bar" style="height:${(n / max) * 80}%"></div><span>${label}</span></div>`;
  }).join('');
}
$('#startBtn').addEventListener('click', startStudy);
$('#welcomeAdd').addEventListener('click', () => show('add'));

/** 使いはじめ（これまでに答えた回数が少ないうち）は、評価ボタンの選び方を出す */
const HELP_UNTIL = 12;
function totalAnswered() { let n = 0; for (const k in db.log) n += db.log[k].rev || 0; return n; }

/* ---------- 学習 ---------- */
let cur = null;            // 出題中のカード
let curDir = 'en';         // 'en' 英→意味 / 'ja' 意味→英
let revealed = false;
let undoStack = [];

let sessionDone = 0;      // この回で答えた回数（上の細い棒用）
function renderStudyBar() {
  const c = counts();
  const left = c.newAvail + c.learn + c.rev;
  const pct = sessionDone + left ? (sessionDone / (sessionDone + left)) * 100 : 100;
  $('#sbarFill').style.width = (cur ? pct : 100) + '%';
}

function startStudy() {
  sessionDone = 0;
  undoStack = [];
  $('#undoBtn').disabled = true;
  $('#study').hidden = false;
  document.body.style.overflow = 'hidden';
  animate($('#study'), 1, 'sheet');
  nextInStudy();
}
function closeStudy() {
  $('#study').hidden = true;
  document.body.style.overflow = '';
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  show(currentView === 'today' ? 'today' : currentView);
}
$('#studyClose').addEventListener('click', closeStudy);

function renderStudyCounts() {
  const c = counts();
  const curKind = cur ? (cur.state === 'new' ? 'new' : cur.state === 'learning' ? 'learn' : 'rev') : '';
  $('#studyCounts').innerHTML =
    `<span class="c-new ${curKind === 'new' ? 'cur' : ''}">${c.newAvail}</span>` +
    `<span class="c-learn ${curKind === 'learn' ? 'cur' : ''}">${c.learn}</span>` +
    `<span class="c-rev ${curKind === 'rev' ? 'cur' : ''}">${c.rev}</span>`;
}

function nextInStudy() {
  cur = nextCard();
  revealed = false;
  renderStudyCounts();
  renderStudyBar();
  if (!cur) {
    const lg = todayLog();
    $('#cardArea').innerHTML = `<div class="done"><div class="check">✓</div><h2>今日の分はおわりです</h2>
      <p>おつかれさまでした。忘れかけたころにまた出てきます。</p>
      <div class="sum"><div><b>${lg.rev}</b><span>今日 答えた回数</span></div><div><b>${streakDays()}</b><span>つづけた日数</span></div><div><b>${tomorrowCount()}</b><span>あしたの枚数</span></div></div></div>`;
    $('#studyFoot').innerHTML = '<button class="btn primary big" id="doneBtn">もどる</button>';
    $('#doneBtn').addEventListener('click', closeStudy);
    return;
  }
  const d = db.settings.dir;
  curDir = d === 'mix' ? (Math.random() < 0.5 ? 'en' : 'ja') : d;
  if (curDir === 'ja' && !cur.meaningJa) curDir = 'en'; // 意味が空なら英語から
  renderCard();
  animate($('#qcard'), 1);
  if (curDir === 'en' && db.settings.autoSpeak) speak(cur.word);
}

function renderCard() {
  const c = cur;
  let html = '<div class="qcard" id="qcard">';
  if (curDir === 'en') {
    html += `<div class="q-word">${esc(c.word)}</div>`;
    if (c.phonetic) html += `<div class="q-phon">${esc(c.phonetic)}</div>`;
    html += `<button type="button" class="speak" data-speak>🔊 発音</button>`;
  } else {
    html += `<div class="q-ja">${esc(c.meaningJa)}</div>`;
    if (!revealed) html += `<div class="q-phon">英語で言うと？</div>`;
  }
  if (revealed) {
    html += '<div class="ans">';
    if (curDir === 'ja') {
      html += `<div class="a-word">${esc(c.word)}</div>`;
      if (c.phonetic) html += `<div class="q-phon" style="text-align:center">${esc(c.phonetic)}</div>`;
      html += `<div style="text-align:center"><button type="button" class="speak" data-speak>🔊 発音</button></div>`;
    } else {
      html += `<div class="a-ja">${c.meaningJa ? esc(c.meaningJa) : '<span class="note">日本語の意味：未入力</span>'}</div>`;
    }
    html += defsHTML(c.defs, c.word, false);
    if (c.memo) html += `<div class="memo">${esc(c.memo)}</div>`;
    html += '</div>';
  } else {
    html += '<div class="hint">タップして答えを見る</div>';
  }
  html += '</div>';
  $('#cardArea').innerHTML = html;
  $('#cardArea').scrollTop = 0;

  if (!revealed) {
    $('#studyFoot').innerHTML = '<button class="btn primary big" id="revealBtn">答えを見る</button>';
    $('#revealBtn').addEventListener('click', reveal);
  } else {
    const now = Date.now();
    const labels = ['もう一度', '難しい', '普通', '簡単'];
    const help = totalAnswered() < HELP_UNTIL
      ? '<p class="ghelp">どのくらい思い出せましたか？ 迷ったら「普通」。下の数字は、次に出るまでの時間です。</p>' : '';
    $('#studyFoot').innerHTML = help + '<div class="grades">' + [1, 2, 3, 4].map((g) =>
      `<button class="grade g${g}" data-g="${g}">${labels[g - 1]}<small>${fmtNext(schedule(c, g, now), now)}</small></button>`).join('') + '</div>';
  }
}

function reveal() {
  if (!cur || revealed) return;
  revealed = true;
  renderCard();
  if (curDir === 'ja' && db.settings.autoSpeak) speak(cur.word);
}

$('#cardArea').addEventListener('click', (e) => {
  if (e.target.closest('[data-speak]')) { e.stopPropagation(); speak(cur && cur.word); return; }
  if (e.target.closest('#qcard') && !revealed) reveal();
});

$('#studyFoot').addEventListener('click', (e) => {
  const b = e.target.closest('[data-g]');
  if (b) answer(Number(b.dataset.g));
});

function answer(g) {
  if (!cur || !revealed) return;
  const now = Date.now();
  const key = dayKey(now);
  const prevLog = db.log[key] ? { ...db.log[key] } : null;
  const before = { ...cur };
  const lg = db.log[key] || { new: 0, rev: 0, again: 0 };
  if (cur.state === 'new') lg.new++;
  lg.rev++;
  if (g === 1) lg.again = (lg.again || 0) + 1;
  db.log[key] = lg;
  const updated = schedule(cur, g, now);
  const i = db.cards.findIndex((x) => x.id === cur.id);
  if (i >= 0) db.cards[i] = updated;
  save();
  sessionDone++;
  undoStack.push({ before, key, prevLog });
  if (undoStack.length > 20) undoStack.shift();
  $('#undoBtn').disabled = false;
  nextInStudy();
}

$('#undoBtn').addEventListener('click', () => {
  const u = undoStack.pop();
  if (!u) return;
  const i = db.cards.findIndex((x) => x.id === u.before.id);
  if (i >= 0) db.cards[i] = u.before;
  if (u.prevLog) db.log[u.key] = u.prevLog; else delete db.log[u.key];
  save();
  sessionDone = Math.max(0, sessionDone - 1);
  cur = db.cards[i];
  revealed = false;
  $('#undoBtn').disabled = !undoStack.length;
  renderStudyCounts();
  renderStudyBar();
  curDir = db.settings.dir === 'ja' && cur.meaningJa ? 'ja' : 'en';
  renderCard();
  animate($('#qcard'), -1);
  toast('ひとつ前に戻しました');
});

// キーボード（PCで使うとき用）：スペース=答え、1〜4=評価
document.addEventListener('keydown', (e) => {
  if ($('#study').hidden || e.target.matches('input, textarea, select')) return;
  if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); if (!revealed) reveal(); else answer(3); }
  else if (revealed && ['1', '2', '3', '4'].includes(e.key)) answer(Number(e.key));
});

/* ---------- 追加 ---------- */
let pending = null;

$('#lookupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const w = $('#lookupInput').value.trim();
  if (!w) return;
  const dup = findByWord(w);
  const msg = $('#lookupMsg');
  msg.className = 'msg';
  if (dup) { msg.textContent = `「${dup.word}」はもう登録されています（一覧から編集できます）`; return; }
  $('#lookupBtn').disabled = true;
  msg.textContent = '調べています…';
  const info = await lookup(w);
  $('#lookupBtn').disabled = false;
  msg.textContent = info.problems.join(' / ');
  msg.className = info.problems.length ? 'msg err' : 'msg';
  pending = info;
  renderPreview();
});

function renderPreview() {
  const p = pending;
  const box = $('#preview');
  if (!p) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.className = 'preview';
  box.innerHTML = `
    <div><span class="pv-word">${esc(p.word)}</span><span class="pv-phon">${esc(p.phonetic)}</span>
      <button type="button" class="speak" data-speak-pv>🔊</button></div>
    <label class="field">日本語の意味<input id="pvJa" type="text" value="${esc(p.meaningJa)}" placeholder="意味を入力"></label>
    <div class="field">英英の定義（不要なものは ✕ で外す）</div>
    <div id="pvDefs">${defsHTML(p.defs, p.word, true)}</div>
    <label class="field">メモ（語源・覚え方・自分の例文など）<textarea id="pvMemo" rows="2"></textarea></label>
    <div class="dlg-actions">
      <button type="button" class="btn" id="pvCancel">やめる</button>
      <button type="button" class="btn primary" id="pvSave">この内容で追加</button>
    </div>`;
}

$('#preview').addEventListener('click', (e) => {
  if (e.target.closest('[data-speak-pv]')) { speak(pending && pending.word); return; }
  const rm = e.target.closest('[data-rm]');
  if (rm) {
    pending.meaningJa = $('#pvJa').value; // 入力中の値を残す
    const memo = $('#pvMemo').value;
    pending.defs.splice(Number(rm.dataset.rm), 1);
    renderPreview();
    $('#pvMemo').value = memo;
    return;
  }
  if (e.target.id === 'pvCancel') { pending = null; renderPreview(); $('#lookupMsg').textContent = ''; return; }
  if (e.target.id === 'pvSave') {
    if (findByWord(pending.word)) { toast('もう登録されています'); return; }
    pending.meaningJa = $('#pvJa').value.trim();
    pending.memo = $('#pvMemo').value.trim();
    db.cards.push(newCard(pending));
    save();
    toast(`「${pending.word}」を追加しました`);
    pending = null;
    renderPreview();
    $('#lookupInput').value = '';
    $('#lookupMsg').textContent = '';
    $('#lookupInput').focus();
  }
});

$('#bulkBtn').addEventListener('click', async () => {
  const words = [...new Set($('#bulkInput').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];
  const msg = $('#bulkMsg');
  if (!words.length) { msg.textContent = '単語を1行に1つずつ入れてください'; return; }
  if (words.length > 100) { msg.textContent = '一度に100語までにしてください'; return; }
  $('#bulkBtn').disabled = true;
  let added = 0, skipped = 0;
  const noJa = [], noDict = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    msg.textContent = `${i + 1} / ${words.length}：${w} を調べています…`;
    if (findByWord(w)) { skipped++; continue; }
    const info = await lookup(w, { detail: false });
    if (!info.meaningJa) noJa.push(w);
    if (!info.defs.length) noDict.push(w);
    db.cards.push(newCard(info));
    added++;
    save();
    await new Promise((r) => setTimeout(r, 350)); // 無料APIに負担をかけない
  }
  $('#bulkBtn').disabled = false;
  $('#bulkInput').value = '';
  msg.textContent = `${added}語を追加しました` + (skipped ? `（登録済み ${skipped}語はとばしました）` : '')
    + (noJa.length ? `。日本語訳なし：${noJa.join(', ')}` : '')
    + (noDict.length ? `。英英辞書なし：${noDict.join(', ')}` : '')
    + (noJa.length ? '（一覧から意味を入れてください）' : '')
    + (added ? '。定義・例文の日本語訳は、一覧で単語を開いて「辞書から取り直す」で入ります' : '');
});

/* ---------- 一覧 ---------- */
function statusChip(c, now) {
  if (c.state === 'new') return '<span class="chip new">未学習</span>';
  if (c.state === 'learning') return '<span class="chip learn">学習中</span>';
  if (c.due <= now) return '<span class="chip due">今日</span>';
  const days = Math.round((c.due - dayStart(now)) / DAY);
  return `<span class="chip">${days}日後</span>`;
}
function renderList() {
  const q = norm($('#searchInput').value);
  const sort = $('#sortSel').value;
  const now = Date.now();
  let list = db.cards.filter((c) => !q || norm(c.word).includes(q) || (c.meaningJa || '').toLowerCase().includes(q));
  const dueKey = (c) => (c.state === 'new' ? Infinity : c.due);
  if (sort === 'due') list.sort((a, b) => dueKey(a) - dueKey(b) || a.created - b.created);
  if (sort === 'new') list.sort((a, b) => b.created - a.created);
  if (sort === 'abc') list.sort((a, b) => norm(a.word).localeCompare(norm(b.word)));
  if (sort === 'lapse') list.sort((a, b) => (b.lapses || 0) - (a.lapses || 0) || dueKey(a) - dueKey(b));
  $('#listCount').textContent = `${db.cards.length}語`;
  $('#wordList').innerHTML = list.length ? list.map((c) => `
    <li data-id="${esc(c.id)}"><div class="main"><div class="w">${esc(c.word)}${c.meaningJa ? '' : '<span class="flag">意味なし</span>'}</div>
      <div class="m">${esc(c.meaningJa || (c.defs[0] && c.defs[0].def) || '')}</div></div>${statusChip(c, now)}</li>`).join('')
    : '<li class="note" style="cursor:default">該当する単語はありません</li>';
}
$('#searchInput').addEventListener('input', renderList);
$('#sortSel').addEventListener('change', renderList);
$('#wordList').addEventListener('click', (e) => {
  const li = e.target.closest('li[data-id]');
  if (li) openEdit(li.dataset.id);
});

/* ---------- 編集ダイアログ ---------- */
function openEdit(id) {
  const c = db.cards.find((x) => x.id === id);
  if (!c) return;
  const dlg = $('#editDlg');
  const fmtDate = (t) => new Date(t).toLocaleDateString('ja-JP');
  dlg.innerHTML = `
    <div><span class="pv-word">${esc(c.word)}</span><span class="pv-phon">${esc(c.phonetic)}</span>
      <button type="button" class="speak" data-act="speak">🔊</button></div>
    <label class="field">日本語の意味<input id="edJa" type="text" value="${esc(c.meaningJa)}"></label>
    <div class="field">英英の定義</div>
    <div id="edDefs">${defsHTML(c.defs, c.word, true)}</div>
    <label class="field">メモ<textarea id="edMemo" rows="3">${esc(c.memo)}</textarea></label>
    <p class="dlg-meta">追加 ${fmtDate(c.created)}・答えた回数 ${c.reps || 0}・忘れた回数 ${c.lapses || 0}`
    + (c.state === 'review' ? `・次の復習 ${fmtDate(c.due)}（間隔 ${fmtDays(c.interval)}）` : '') + `</p>
    <div class="dlg-actions">
      <button type="button" class="btn" data-act="close">閉じる</button>
      <button type="button" class="btn primary" data-act="save">保存</button>
    </div>
    <div class="dlg-more">
      <button type="button" class="btn sm" data-act="refetch">辞書から取り直す</button>
      <button type="button" class="btn sm" data-act="reset">最初から覚え直す</button>
    </div>
    <div class="dlg-del"><button type="button" class="btn danger sm" data-act="del">この単語を削除</button></div>`;
  dlg.dataset.id = id;
  dlg._defs = c.defs.slice();
  dlg.showModal();
}

$('#editDlg').addEventListener('click', async (e) => {
  const dlg = $('#editDlg');
  if (e.target === dlg) { dlg.close(); return; } // 外側タップで閉じる
  const c = db.cards.find((x) => x.id === dlg.dataset.id);
  if (!c) return;
  const rm = e.target.closest('[data-rm]');
  if (rm) {
    dlg._defs.splice(Number(rm.dataset.rm), 1);
    $('#edDefs').innerHTML = defsHTML(dlg._defs, c.word, true);
    return;
  }
  const act = e.target.closest('[data-act]') && e.target.closest('[data-act]').dataset.act;
  if (!act) return;
  if (act === 'speak') speak(c.word);
  if (act === 'close') dlg.close();
  if (act === 'save') {
    c.meaningJa = $('#edJa').value.trim();
    c.memo = $('#edMemo').value.trim();
    c.defs = dlg._defs;
    save(); dlg.close(); renderList(); toast('保存しました');
  }
  if (act === 'del') {
    if (!confirm(`「${c.word}」を削除しますか？`)) return;
    db.cards = db.cards.filter((x) => x.id !== c.id);
    save(); dlg.close(); renderList(); toast('削除しました');
  }
  if (act === 'reset') {
    if (!confirm('学習の記録を消して、未学習に戻しますか？')) return;
    Object.assign(c, { state: 'new', due: 0, interval: 0, ease: 2.5, step: 0, reps: 0, lapses: 0 });
    save(); dlg.close(); renderList(); toast('未学習に戻しました');
  }
  if (act === 'refetch') {
    e.target.disabled = true;
    e.target.textContent = '取得中…';
    const info = await lookup(c.word);
    e.target.disabled = false;
    e.target.textContent = '辞書から取り直す';
    if (info.defs.length) { dlg._defs = info.defs; $('#edDefs').innerHTML = defsHTML(dlg._defs, c.word, true); }
    if (info.meaningJa && !$('#edJa').value.trim()) $('#edJa').value = info.meaningJa;
    if (info.phonetic) c.phonetic = info.phonetic;
    toast(info.problems.length ? info.problems[0] : '取り直しました（保存で確定）');
  }
});

/* ---------- 設定 ---------- */
function renderSettings() {
  $('#setNew').value = db.settings.newPerDay;
  $('#setSpeak').checked = db.settings.autoSpeak;
  $('#setDir').value = db.settings.dir;
  const now = Date.now();
  const n = { new: 0, learning: 0, young: 0, mature: 0 };
  for (const c of db.cards) {
    if (c.state === 'new') n.new++;
    else if (c.state === 'learning') n.learning++;
    else if (c.interval >= 21) n.mature++;
    else n.young++;
  }
  const days = Object.keys(db.log).sort();
  let streak = 0;
  for (let t = dayStart(now); db.log[dayKey(t)] && db.log[dayKey(t)].rev; t -= DAY) streak++;
  if (!streak && db.log[dayKey(now - DAY)]) {
    for (let t = dayStart(now) - DAY; db.log[dayKey(t)] && db.log[dayKey(t)].rev; t -= DAY) streak++;
  }
  const total = days.reduce((s, k) => s + (db.log[k].rev || 0), 0);
  $('#statBox').innerHTML = [
    ['登録した単語', `${db.cards.length}語`],
    ['未学習', `${n.new}語`],
    ['学習中', `${n.learning}語`],
    ['覚えかけ（間隔21日未満）', `${n.young}語`],
    ['定着（間隔21日以上）', `${n.mature}語`],
    ['続けている日数', `${streak}日`],
    ['これまでに答えた回数', `${total}回`],
  ].map(([a, b]) => `<div class="statline"><span>${a}</span><span>${b}</span></div>`).join('');
  $('#lastBackupNote').textContent = db.lastBackup
    ? `前回のバックアップ：${new Date(db.lastBackup).toLocaleString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
      + ((db.lastChange || 0) > db.lastBackup ? '（そのあと変更あり）' : '（最新）')
    : 'まだバックアップしていません';
  $('#verNote').textContent = `版 ${APP_VERSION}`;
}
$('#setNew').addEventListener('change', (e) => {
  const v = Math.max(0, Math.min(200, Math.round(Number(e.target.value) || 0)));
  db.settings.newPerDay = v; e.target.value = v; save();
});
$('#setSpeak').addEventListener('change', (e) => { db.settings.autoSpeak = e.target.checked; save(); });
$('#setDir').addEventListener('change', (e) => { db.settings.dir = e.target.value; save(); });

/* ---------- バックアップ ---------- */
const BACKUP_EVERY = 3 * DAY; // 変更があって3日バックアップしていなければ知らせる

function needsBackup(now = Date.now()) {
  if (!db.cards.length) return false;
  const since = db.lastBackup || Math.min(...db.cards.map((c) => c.created || now));
  return (db.lastChange || 0) > (db.lastBackup || 0) && now - since >= BACKUP_EVERY;
}

/** iPhone は共有シート（「"ファイル"に保存」で iCloud Drive / OneDrive へ）、PC はダウンロード */
async function doBackup() {
  const name = `vocab-srs-backup-${dayKey()}.json`;
  const json = JSON.stringify({ app: 'vocab-srs', version: APP_VERSION, exported: new Date().toISOString(), ...db }, null, 1);
  const file = new File([json], name, { type: 'application/json' });
  const mobile = /iPhone|iPad|Android/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent));
  if (mobile && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: '単語帳のバックアップ' });
    } catch (e) {
      if (e.name === 'AbortError') { toast('バックアップをやめました'); return; }
      toast('共有できませんでした：' + e.message); return;
    }
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  db.lastBackup = Date.now();
  save({ keepChange: true });
  toast('バックアップしました');
  if (currentView === 'today') renderToday();
  if (currentView === 'settings') renderSettings();
}
$('#exportBtn').addEventListener('click', doBackup);
$('#backupNow').addEventListener('click', doBackup);

$('#importFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (!d || !Array.isArray(d.cards)) throw new Error('形式が違います');
    const replace = db.cards.length === 0 || confirm(
      `${d.cards.length}語のデータです。\nOK：今のデータを丸ごと置き換える\nキャンセル：まだ無い単語だけ足す`);
    if (replace) {
      db = { cards: d.cards, settings: { ...DEFAULT_SETTINGS, ...(d.settings || {}) }, log: d.log || {} };
      save(); toast(`${d.cards.length}語で置き換えました`);
    } else {
      let add = 0;
      for (const c of d.cards) {
        if (!c || !c.word || findByWord(c.word)) continue;
        db.cards.push({ ...newCard(c), ...c, id: c.id || uid() });
        add++;
      }
      save(); toast(`${add}語を足しました`);
    }
    renderSettings();
  } catch (err) {
    toast('読み込めませんでした：' + err.message);
  }
});

$('#wipeBtn').addEventListener('click', () => {
  if (!db.cards.length) { toast('単語はありません'); return; }
  if (!confirm(`${db.cards.length}語と学習記録をすべて消します。先に「書き出す」でバックアップしましたか？`)) return;
  if (!confirm('本当に消しますか？元に戻せません。')) return;
  db.cards = []; db.log = {};
  save(); renderSettings(); toast('すべて消しました');
});

/* ---------- 起動 ---------- */
// 学習画面を開いたまま日付やカードの期限が変わっても、戻ったときに数え直す
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if ($('#study').hidden) { if (currentView === 'today') renderToday(); }
  else if (!revealed) renderStudyCounts();
});

show('today');
restoreFromIdb();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
