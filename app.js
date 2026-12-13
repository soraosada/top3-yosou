import { QUESTIONS } from './questions.js';
import { LETTERS, HANDS, scoreGuess, decodePicks, encodePicks } from './scoring.js';

// ===== 設定 =====
const params = new URLSearchParams(location.search);
const MOCK = params.has('mock');                       // ?mock=1 で PC のタブどうしの試しモード
const prefs = MOCK ? sessionStorage : localStorage;   // 試しモードはタブごとに別人にする
const MAX_PLAYERS = 6;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 見間違えやすい I O 0 1 を除く
const RANK_LABEL = ['1位', '2位', '3位'];
const PLAY_PHASES = ['choose', 'guess', 'reveal', 'standings'];

const appEl = document.getElementById('app');
const dlg = document.getElementById('dlg');
const toastEl = document.getElementById('toast');

let store = null;
let me = null;
let code = null;
let room = null;
let unwatch = null;
let unpresence = null;
let picks = { key: null, p: [null, null, null] };
let beepKey = null;
let beepLast = null;
let closeTried = { rid: null, at: 0 };
let animKey = null;
let closeArmed = false;
let wakeLock = null;

// ===== 小さな道具 =====
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return e;
}

const isCode = c => typeof c === 'string' && /^[A-Z2-9]{4}$/.test(c);

function rand(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}

function randomCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_CHARS[rand(CODE_CHARS.length)];
  return s;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 出題者の次の人から順に並べる（出題者は抜く）
function rotateAfter(order, idx) {
  return [...order.slice(idx + 1), ...order.slice(0, idx)];
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

// ===== 音と画面の点灯 =====
let actx = null;
document.addEventListener('pointerdown', () => {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch { /* 音が出せない端末は無音で続ける */ }
});

function beep(freq, dur) {
  if (!actx || actx.state !== 'running') return;
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = 'sine';
  o.frequency.value = freq;
  const t = actx.currentTime;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(actx.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

async function requestWake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch { /* 対応していない端末はそのまま */ }
}

function releaseWake() {
  try { wakeLock?.release(); } catch { /* なにもしない */ }
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && code) requestWake();
});

// ===== 自作のお題（この端末に保存） =====
function validQ(q) {
  return q && typeof q.t === 'string' && q.t.trim() && Array.isArray(q.o) && q.o.length === 7
    && q.o.every(x => typeof x === 'string' && x.trim());
}

function loadCustom() {
  try {
    const a = JSON.parse(prefs.getItem('top3_custom') || '[]');
    return Array.isArray(a) ? a.filter(validQ) : [];
  } catch { return []; }
}

function saveCustom(list) { prefs.setItem('top3_custom', JSON.stringify(list)); }

function customId(q) {
  let x = 5381;
  const s = `${q.t}|${q.o.join('|')}`;
  for (let i = 0; i < s.length; i++) x = ((x << 5) + x + s.charCodeAt(i)) | 0;
  return `c${(x >>> 0).toString(36)}`;
}

// セットの始めに山札を作り直す。この部屋でまだ出ていないお題から。足りなければ全部に戻す。
function buildDeck(used, need) {
  const custom = loadCustom().map(q => ({ id: customId(q), t: q.t.trim(), o: q.o.map(x => x.trim()) }));
  const seen = new Set();
  const pool = [...QUESTIONS, ...custom].filter(q => !seen.has(q.id) && seen.add(q.id));
  let fresh = pool.filter(q => !used[q.id]);
  let resetUsed = false;
  if (fresh.length < need) { fresh = pool; resetUsed = true; }
  return { deck: shuffle(fresh), resetUsed };
}

// ===== 部屋の情報を読む =====
const timerSec = () => room?.meta?.timerSec || 60;
const isHost = () => room?.meta?.hostUid === me;
const isOnline = uid => !!room?.players?.[uid]?.online;
const nameOf = uid => room?.players?.[uid]?.name || '（抜けた人）';

// 担当の人かホストが進める。担当もホストもつながっていなければ、だれでも進められる。
function canDrive(uids) {
  if (uids.includes(me) || isHost()) return true;
  return ![...uids, room.meta?.hostUid].some(isOnline);
}

// 待合室での並び順：決めた順＋あとから来た人（来た順）
function computeOrder() {
  const ps = room.players || {};
  const base = (room.state?.order || []).filter(u => ps[u]);
  const rest = Object.keys(ps).filter(u => !base.includes(u)).sort((a, b) => ps[a].joinedAt - ps[b].joinedAt);
  return [...base, ...rest].slice(0, MAX_PLAYERS);
}

// ===== 書き込み =====
async function txState(guard, mutate) {
  const r = await store.transaction(`rooms/${code}/state`, cur => {
    if (!cur || !guard(cur)) return undefined;
    return mutate(JSON.parse(JSON.stringify(cur)));
  });
  return r.committed;
}

async function createRoom(name) {
  for (let i = 0; i < 6; i++) {
    const c = randomCode();
    const r = await store.transaction(`rooms/${c}/meta`, cur => (cur ? undefined : { hostUid: me, createdAt: store.now(), timerSec: 60 }));
    if (!r.committed) continue;
    await store.update({ [`rooms/${c}/players/${me}`]: { name, joinedAt: store.now(), online: true } });
    await store.update({ [`rooms/${c}/state`]: { phase: 'lobby', set: 0, round: 0, order: [me], ptr: 0 } });
    enterRoom(c);
    return;
  }
  throw new Error('部屋を作れませんでした。もう一度押してください');
}

async function joinRoom(c, name) {
  const meta = await store.get(`rooms/${c}/meta`);
  if (!meta) throw new Error('その部屋は見つかりません。コードを確かめてください');
  const players = (await store.get(`rooms/${c}/players`)) || {};
  if (!players[me]) {
    if (Object.keys(players).length >= MAX_PLAYERS) throw new Error('満員です（6人まで）');
    if (Object.values(players).some(p => p.name === name)) throw new Error('同じなまえの人がいます。少し変えてください');
  }
  await store.update({ [`rooms/${c}/players/${me}`]: { name, joinedAt: players[me]?.joinedAt || store.now(), online: true } });
  enterRoom(c);
}

function enterRoom(c) {
  code = c;
  prefs.setItem('top3_last', c);
  const url = new URL(location.href);
  url.searchParams.set('r', c);
  history.replaceState(null, '', url);
  unpresence = store.presence(`rooms/${c}/players/${me}/online`);
  unwatch = store.watch(`rooms/${c}`, onRoom);
  requestWake();
  renderLoading('部屋に入っています…');
}

function exitRoom() {
  unwatch?.();
  unpresence?.();
  unwatch = null;
  unpresence = null;
  code = null;
  room = null;
  const url = new URL(location.href);
  url.searchParams.delete('r');
  history.replaceState(null, '', url);
  releaseWake();
}

async function leaveRoom() {
  const c = code;
  exitRoom();
  prefs.removeItem('top3_last');
  await store.update({ [`rooms/${c}/players/${me}`]: null }).catch(() => {});
  renderHome('', '部屋から出ました');
}

async function closeRoom() {
  const c = code;
  await store.update({ [`rooms/${c}`]: null }).catch(() => toast('閉じられませんでした'));
}

async function setOrder(order) {
  await txState(c => c.phase === 'lobby' || c.phase === 'setEnd', c => ({ ...c, order }));
}

async function removePlayer(uid) {
  const order = computeOrder().filter(u => u !== uid);
  await store.update({ [`rooms/${code}/players/${uid}`]: null });
  await setOrder(order);
}

async function setTimer(sec) {
  await store.update({ [`rooms/${code}/meta/timerSec`]: sec }).catch(() => toast('変えられませんでした'));
}

async function startSet(keep) {
  const order = computeOrder();
  if (order.length < 2) { toast('2人以上で始められます'); return; }
  const { deck, resetUsed } = buildDeck(room.state.used || {}, order.length + 3);
  await store.update({ [`rooms/${code}/deck`]: deck });
  const now = store.now();
  const sec = timerSec();
  await txState(c => c.phase === 'lobby' || c.phase === 'setEnd', c => {
    const set = (c.set || 0) + 1;
    const used = resetUsed ? {} : { ...(c.used || {}) };
    const q = deck[0];
    used[q.id] = true;
    const n = {
      ...c, phase: 'choose', set, round: 0, order, rid: `${set}-0`, asker: order[0], q, ptr: 1, used,
      revealOrder: rotateAfter(order, 0), step: 0, deadline: now + sec * 1000,
      totals: keep ? (c.totals || {}) : {},
    };
    delete n.gains;
    return n;
  });
}

// 次の出題者へ。最後の人が終わっていればセット終了。
function advanceRound(c, deck, now, sec) {
  const r = (c.round || 0) + 1;
  if (r >= c.order.length) return { ...c, phase: 'setEnd' };
  let ptr = c.ptr || 0;
  if (ptr >= deck.length) ptr = 0;
  const q = deck[ptr];
  const used = { ...(c.used || {}) };
  used[q.id] = true;
  const n = {
    ...c, phase: 'choose', round: r, rid: `${c.set}-${r}`, asker: c.order[r], q, ptr: ptr + 1, used,
    revealOrder: rotateAfter(c.order, r), step: 0, deadline: now + sec * 1000,
  };
  delete n.gains;
  return n;
}

async function nextRound() {
  const rid = room.state.rid;
  const deck = room.deck || [];
  const now = store.now();
  const sec = timerSec();
  await txState(c => (c.phase === 'standings' || c.phase === 'choose') && c.rid === rid, c => advanceRound(c, deck, now, sec));
}

async function redraw() {
  const s = room.state;
  const deck = room.deck || [];
  if (!deck.length) return;
  const rid = s.rid;
  const now = store.now();
  const sec = timerSec();
  const ok = await txState(c => c.phase === 'choose' && c.rid === rid, c => {
    let ptr = c.ptr || 0;
    if (ptr >= deck.length) ptr = 0;
    const q = deck[ptr];
    const used = { ...(c.used || {}) };
    used[q.id] = true;
    return { ...c, q, ptr: ptr + 1, used, deadline: now + sec * 1000 };
  });
  if (ok) await store.update({ [`rooms/${code}/rounds/${rid}/answer`]: null }).catch(() => {});
}

async function confirmAnswer() {
  if (picks.p.includes(null)) return;
  const rid = room.state.rid;
  try {
    await store.update({ [`rooms/${code}/rounds/${rid}/answer`]: encodePicks(picks.p) });
    const now = store.now();
    const sec = timerSec();
    await txState(c => c.phase === 'choose' && c.rid === rid && c.asker === me, c => ({ ...c, phase: 'guess', deadline: now + sec * 1000 }));
  } catch { toast('送れませんでした。もう一度押してください'); }
}

function writeGuess(done) {
  if (done && picks.p.includes(null)) return;
  const rid = room.state.rid;
  store.update({ [`rooms/${code}/rounds/${rid}/guesses/${me}`]: { p: encodePicks(picks.p), done } })
    .catch(() => toast('送れませんでした。もう一度押してください'));
}

function tryCloseGuess() {
  const s = room?.state;
  if (!s || s.phase !== 'guess') return;
  const t = Date.now();
  if (closeTried.rid === s.rid && t - closeTried.at < 2500) return;
  closeTried = { rid: s.rid, at: t };
  const rid = s.rid;
  txState(c => c.phase === 'guess' && c.rid === rid, c => ({ ...c, phase: 'reveal', step: 0 })).catch(() => {});
}

function computeGains() {
  const s = room.state;
  const r = room.rounds?.[s.rid] || {};
  const ans = decodePicks(r.answer);
  const gains = {};
  for (const u of s.revealOrder) {
    const g = r.guesses?.[u];
    gains[u] = g ? scoreGuess(ans, decodePicks(g.p)) : { pts: 0, hand: '未提出' };
  }
  return gains;
}

async function revealNext() {
  const s = room.state;
  const G = s.revealOrder.length;
  const step = s.step || 0;
  const rid = s.rid;
  const at = c => c.phase === 'reveal' && c.rid === rid && (c.step || 0) === step;
  if (step < G) {
    await txState(at, c => ({ ...c, step: step + 1 }));
  } else if (step === G) {
    const gains = computeGains();
    await txState(at, c => {
      const totals = { ...(c.totals || {}) };
      for (const [u, g] of Object.entries(gains)) totals[u] = (totals[u] || 0) + g.pts;
      return { ...c, step: G + 1, gains, totals };
    });
  } else {
    await txState(at, c => ({ ...c, phase: 'standings' }));
  }
}

async function toLobby() {
  await txState(c => c.phase === 'setEnd', c => ({ ...c, phase: 'lobby' }));
}

async function shareLink() {
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set('r', code);
  if (MOCK) url.searchParams.set('mock', '1');
  const u = url.toString();
  if (navigator.share) {
    try { await navigator.share({ title: 'トップ3予想', text: `部屋のコード ${code}`, url: u }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(u); toast('リンクをコピーしました'); } catch { toast(u); }
}

// ===== 部屋の変化を受け取る =====
function onRoom(v) {
  if (!code) return;
  if (!v || !v.meta) {
    exitRoom();
    prefs.removeItem('top3_last');
    renderHome('', '部屋が閉じられました');
    return;
  }
  room = v;
  if (!v.players?.[me]) {
    exitRoom();
    prefs.removeItem('top3_last');
    renderHome('', '部屋から外れました');
    return;
  }
  if (!v.state) { renderLoading('部屋を準備しています…'); return; }
  const s = v.state;
  if (s.phase === 'guess') {
    const gs = v.rounds?.[s.rid]?.guesses || {};
    const allDone = (s.revealOrder || []).every(u => gs[u]?.done);
    if (allDone || store.now() > s.deadline + 600) tryCloseGuess();
  }
  renderRoom();
}

function tick() {
  const s = room?.state;
  if (!s || (s.phase !== 'choose' && s.phase !== 'guess')) return;
  const rem = s.deadline - store.now();
  const sec = Math.max(0, Math.ceil(rem / 1000));
  const el = document.getElementById('timer');
  if (el) {
    el.querySelector('.tnum').textContent = rem > 0 ? `${sec}秒` : '時間切れ';
    el.querySelector('.tfill').style.width = `${Math.max(0, Math.min(100, rem / (timerSec() * 10)))}%`;
    el.classList.toggle('warn', rem > 0 && sec <= 10);
    el.classList.toggle('over', rem <= 0);
  }
  const key = `${s.rid}|${s.phase}|${s.deadline}`;
  if (beepKey !== key) { beepKey = key; beepLast = sec; }
  if (sec !== beepLast) {
    beepLast = sec;
    if (sec > 0 && sec <= 3) beep(740, 0.09);
    if (sec === 0) {
      beep(440, 0.6);
      navigator.vibrate?.(250);
      renderRoom();
    }
  }
  if (s.phase === 'guess' && rem < -600) tryCloseGuess();
}

// ===== 選ぶ操作（出題者の答え・予想で共通） =====
function syncPicks(src) {
  const s = room.state;
  const key = `${s.rid}|${s.phase}|${s.q?.id}`;
  if (picks.key !== key) picks = { key, p: decodePicks(src) };
}

function tapOption(i, write) {
  const p = picks.p;
  const at = p.indexOf(i);
  if (at >= 0) {
    p[at] = null;
  } else {
    const e = p.indexOf(null);
    if (e < 0) { toast('3つ選び終わっています。外すときは選んだものをもう一度タップ'); return; }
    p[e] = i;
  }
  write(encodePicks(p));
  renderRoom();
}

function tapSlot(k, write) {
  picks.p[k] = null;
  write(encodePicks(picks.p));
  renderRoom();
}

// ===== 部品 =====
function banner(title, sub) {
  return h('div', { class: 'banner' }, h('div', { class: 'b-title' }, title), sub ? h('div', { class: 'b-sub' }, sub) : null);
}

function timerEl(label) {
  return h('div', { class: 'timer', id: 'timer' },
    h('div', { class: 'trow' }, h('span', { class: 'tlab' }, label), h('span', { class: 'tnum' }, '')),
    h('div', { class: 'tbar' }, h('div', { class: 'tfill' })));
}

function youTag(uid) { return uid === me ? h('span', { class: 'you' }, 'あなた') : null; }

function questionCard(q, opts = {}) {
  const p = opts.picks || [null, null, null];
  return h('div', { class: 'card qcard' },
    h('div', { class: 'q-label' }, 'お題'),
    h('div', { class: 'q-title' }, q.t),
    h('div', { class: 'opts' }, q.o.map((txt, i) => {
      const r = p.indexOf(i);
      const cls = `opt${r >= 0 ? ` r${r + 1}` : ''}${opts.onTap ? '' : ' ro'}`;
      const kids = [
        h('span', { class: 'let' }, LETTERS[i]),
        h('span', { class: 'txt' }, txt),
        r >= 0 ? h('span', { class: `rk r${r + 1}` }, RANK_LABEL[r]) : null,
      ];
      return opts.onTap
        ? h('button', { class: cls, type: 'button', onclick: () => opts.onTap(i) }, kids)
        : h('div', { class: cls }, kids);
    })));
}

function slots(p, q, onClear) {
  return h('div', { class: 'slots' }, [0, 1, 2].map(k => {
    const v = p[k];
    const cls = `slot${v != null ? ` filled r${k + 1}` : ''}`;
    const kids = [
      h('div', { class: 'lab' }, RANK_LABEL[k]),
      h('div', { class: 'val' }, v != null ? LETTERS[v] : '？'),
      v != null ? h('div', { class: 'stxt' }, q.o[v]) : null,
    ];
    return onClear
      ? h('button', { class: cls, type: 'button', onclick: () => { if (v != null) onClear(k); } }, kids)
      : h('div', { class: cls }, kids);
  }));
}

function minis(p, ans, hidden) {
  return h('div', { class: 'minis' }, [0, 1, 2].map(k => {
    const v = p[k];
    let cls = 'mini';
    if (hidden) cls += ' back';
    else if (ans) cls += v == null ? ' miss' : v === ans[k] ? ' ok' : ans.includes(v) ? ' part' : ' miss';
    return h('div', { class: cls },
      h('span', { class: 'mk' }, RANK_LABEL[k]),
      h('span', { class: 'mv' }, hidden ? '？' : (v == null ? '－' : LETTERS[v])));
  }));
}

function rankRows(p, q, medal) {
  return h('div', { class: 'alist' }, [0, 1, 2].map(k => {
    const v = p[k];
    return h('div', { class: `arow${medal ? ` r${k + 1}` : ''}` },
      h('span', { class: 'rk' }, RANK_LABEL[k]),
      h('span', { class: 'let' }, v != null ? LETTERS[v] : '－'),
      h('span', { class: 'txt' }, v != null ? q.o[v] : '（未入力）'));
  }));
}

function progressCard(guessers, gs) {
  const done = guessers.filter(u => gs[u]?.done).length;
  return h('div', { class: 'card' },
    h('div', { class: 'sec-title' }, `提出 ${done}/${guessers.length}人`),
    h('ul', { class: 'prog' }, guessers.map(u => h('li', { class: gs[u]?.done ? 'ok' : '' },
      h('span', { class: 'pmark' }, gs[u]?.done ? '✓' : '…'),
      h('span', { class: 'pname' }, nameOf(u)), youTag(u)))));
}

function rankingCard(s, withGain) {
  const totals = s.totals || {};
  const ids = [...new Set([...(s.order || []), ...Object.keys(totals)])].filter(u => room.players?.[u] || totals[u]);
  ids.sort((a, b) => (totals[b] || 0) - (totals[a] || 0));
  let prev = null;
  let rank = 0;
  return h('div', { class: 'card' },
    h('ol', { class: 'ranking' }, ids.map((u, i) => {
      const t = totals[u] || 0;
      if (t !== prev) { rank = i + 1; prev = t; }
      const g = withGain ? s.gains?.[u] : null;
      return h('li', { class: `rrow rank${Math.min(rank, 4)}` },
        h('span', { class: 'rnum' }, rank),
        h('span', { class: 'rname' }, nameOf(u), youTag(u),
          withGain && u === s.asker ? h('span', { class: 'tag' }, '出題者') : null,
          g ? h('span', { class: `rgain${g.pts ? '' : ' zero'}` }, `+${g.pts} ${g.hand}`) : null),
        h('span', { class: 'rtotal' }, t, h('small', null, '点')));
    })));
}

function timerToggle() {
  const cur = timerSec();
  const host = isHost();
  return h('div', { class: 'seg' }, [60, 30].map(sec => h('button', {
    class: `segb${cur === sec ? ' on' : ''}`, type: 'button', disabled: !host,
    onclick: () => setTimer(sec),
  }, sec === 60 ? '1分' : '30秒')));
}

function closeRoomBtn() {
  return h('button', {
    class: `btn ghost${closeArmed ? ' danger' : ''}`, type: 'button',
    onclick: () => {
      if (!closeArmed) {
        closeArmed = true;
        renderRoom();
        setTimeout(() => { closeArmed = false; if (room) renderRoom(); }, 3000);
        return;
      }
      closeArmed = false;
      closeRoom();
    },
  }, closeArmed ? 'もう一度押すと部屋を閉じます' : '部屋を閉じる');
}

function spectatorNote() {
  return banner('見学中です', '次のセットから参加できます');
}

// ===== 画面 =====
function renderLoading(msg) {
  appEl.replaceChildren(h('div', { class: 'loading' }, h('div', { class: 'spin' }), msg));
}

function renderFatal(msg) {
  appEl.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'sec-title' }, 'うまく始められませんでした'), h('p', null, msg)));
}

function rulesCard() {
  return h('details', { class: 'card rules' },
    h('summary', null, 'あそびかたと点数'),
    h('ol', { class: 'steps' },
      h('li', null, '出題者がお題を1枚引き、A〜Gの中から自分の1〜3位をこっそり決めます'),
      h('li', null, 'ほかの全員が、出題者の1〜3位を予想して提出します'),
      h('li', null, '出題者の次の人から1人ずつ予想をめくり、理由も話します。最後に正解を発表'),
      h('li', null, '出題者以外の人が、当たり方に応じて点をもらいます'),
      h('li', null, '全員が1回ずつ出題したら1セット終わり。点数は足していきます')),
    h('table', { class: 'hands' }, h('tbody', null, HANDS.map(x => h('tr', null,
      h('td', { class: 'hp' }, `${x.pts}点`), h('td', { class: 'hn' }, x.hand), h('td', null, x.desc))))),
    h('p', { class: 'note' }, 'いくつも当てはまるときは、一番高い点だけをもらいます。例：正解が A・G・C で予想が A・C・E なら、プクプクの2点（1位のAでタンの1点にも当たるが、高いほう）'));
}

function renderHome(prefill = '', msg = '') {
  const nameIn = h('input', { maxlength: 12, placeholder: 'なまえ（12文字まで）', autocomplete: 'off', enterkeyhint: 'done' });
  nameIn.value = prefs.getItem('top3_name') || '';
  const codeIn = h('input', { maxlength: 4, placeholder: '部屋のコード（4文字）', autocomplete: 'off', autocapitalize: 'characters', class: 'codein' });
  codeIn.value = prefill;
  codeIn.addEventListener('input', () => { codeIn.value = codeIn.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  const err = h('div', { class: 'note err' }, msg);

  const getName = () => {
    const n = nameIn.value.trim();
    if (!n) { err.textContent = 'なまえを入れてください'; nameIn.focus(); return null; }
    prefs.setItem('top3_name', n);
    return n;
  };
  const run = async (btn, fn) => {
    btn.disabled = true;
    err.textContent = '';
    try { await fn(); } catch (e) { err.textContent = e.message || 'うまくいきませんでした'; } finally { btn.disabled = false; }
  };
  const btnCreate = h('button', { class: `btn${prefill ? ' sub' : ''}`, type: 'button', onclick: () => {
    const n = getName();
    if (n) run(btnCreate, () => createRoom(n));
  } }, '部屋を作る');
  const btnJoin = h('button', { class: `btn${prefill ? '' : ' sub'}`, type: 'button', onclick: () => {
    const n = getName();
    if (!n) return;
    const c = codeIn.value.trim().toUpperCase();
    if (!isCode(c)) { err.textContent = 'コードは4文字です（英字と数字）'; codeIn.focus(); return; }
    run(btnJoin, () => joinRoom(c, n));
  } }, '部屋に入る');

  const joinBlock = [h('label', { class: 'lab' }, '友達の部屋に入る'), codeIn, btnJoin];
  const createBlock = [h('label', { class: 'lab' }, '自分が部屋を作る'), btnCreate];

  appEl.replaceChildren(
    h('div', { class: 'hero' },
      h('div', { class: 'logo' }, h('span', { class: 'm m1' }, '1'), h('span', { class: 'm m2' }, '2'), h('span', { class: 'm m3' }, '3')),
      h('h1', null, 'トップ3予想'),
      h('p', { class: 'lead' }, 'あの人の1〜3位、当てられる？')),
    h('div', { class: 'card' },
      h('label', { class: 'lab' }, 'あなたのなまえ'), nameIn,
      h('div', { class: 'gap' }),
      ...(prefill ? [...joinBlock, h('div', { class: 'gap' }), ...createBlock] : [...createBlock, h('div', { class: 'gap' }), ...joinBlock]),
      err),
    rulesCard(),
    ...(MOCK ? [h('p', { class: 'note light' }, '試しモード：このPCの同じブラウザのタブどうしだけでつながります')] : []));
}

function renderRoom() {
  if (!room?.state) return;
  const s = room.state;
  const playing = PLAY_PHASES.includes(s.phase);
  const top = h('div', { class: 'top' },
    h('div', { class: 'brand' }, 'トップ3予想'),
    h('div', { class: 'top-r' },
      playing ? h('span', { class: 'chip' }, `第${s.set}セット ${s.round + 1}/${s.order.length}問`) : null,
      h('span', { class: 'chip' }, `部屋 ${code}`)));
  let body;
  if (s.phase === 'lobby') body = viewLobby();
  else if (s.phase === 'choose') body = viewChoose();
  else if (s.phase === 'guess') body = viewGuess();
  else if (s.phase === 'reveal') body = viewReveal();
  else if (s.phase === 'standings') body = viewStandings();
  else if (s.phase === 'setEnd') body = viewSetEnd();
  else { renderFatal('知らない状態です'); return; }
  appEl.replaceChildren(top, ...[body].flat(Infinity).filter(x => x != null && x !== false));
  tick();
}

function viewLobby() {
  const s = room.state;
  const order = computeOrder();
  const canEdit = canDrive([]);
  const out = [];
  out.push(h('div', { class: 'card center' },
    h('div', { class: 'q-label' }, '部屋のコード'),
    h('div', { class: 'bigcode' }, code),
    h('button', { class: 'btn', type: 'button', onclick: shareLink }, '招待リンクを送る'),
    h('div', { class: 'note' }, 'リンクを開くか、このコードを入れると参加できます')));

  out.push(h('div', { class: 'card' },
    h('div', { class: 'sec-title' }, `メンバー ${order.length}/${MAX_PLAYERS}人`),
    h('ol', { class: 'members' }, order.map((u, i) => h('li', { class: 'mem' },
      h('span', { class: 'num' }, i + 1),
      h('span', { class: `dot${isOnline(u) ? ' on' : ''}`, title: isOnline(u) ? 'つながっています' : 'つながっていません' }),
      h('span', { class: 'mname' }, nameOf(u)),
      u === room.meta.hostUid ? h('span', { class: 'tag' }, 'ホスト') : null,
      youTag(u),
      canEdit ? h('span', { class: 'mctl' },
        h('button', { class: 'ib', type: 'button', disabled: i === 0, 'aria-label': '上へ', onclick: () => { const o = [...order]; [o[i - 1], o[i]] = [o[i], o[i - 1]]; setOrder(o); } }, '↑'),
        h('button', { class: 'ib', type: 'button', disabled: i === order.length - 1, 'aria-label': '下へ', onclick: () => { const o = [...order]; [o[i + 1], o[i]] = [o[i], o[i + 1]]; setOrder(o); } }, '↓'),
        u !== me ? h('button', { class: 'ib x', type: 'button', 'aria-label': '外す', onclick: () => removePlayer(u) }, '×') : null) : null))),
    h('div', { class: 'note' }, '1番の人から順に出題します。予想の発表は、出題者の次の人から'),
    canEdit ? h('button', { class: 'btn sub', type: 'button', onclick: () => setOrder(shuffle(order)) }, '順番をシャッフル') : null));

  out.push(h('div', { class: 'card' },
    h('div', { class: 'sec-title' }, '制限時間'),
    timerToggle(),
    h('div', { class: 'note' }, `出題者が順位を決める時間と、みんなが予想する時間の両方に使います${isHost() ? '' : '（ホストが変えられます）'}`),
    isHost() ? h('button', { class: 'btn sub', type: 'button', onclick: openCustomDialog }, `自作のお題（${loadCustom().length}問）`) : null));

  if (canEdit) {
    const few = order.length < 2;
    if ((s.set || 0) > 0) {
      out.push(h('button', { class: 'btn big', type: 'button', disabled: few, onclick: () => startSet(true) }, '続ける（点数を引き継ぐ）'));
      out.push(h('button', { class: 'btn sub', type: 'button', disabled: few, onclick: () => startSet(false) }, '最初から（0点にもどす）'));
    } else {
      out.push(h('button', { class: 'btn big', type: 'button', disabled: few, onclick: () => startSet(false) }, few ? '2人以上で始められます' : 'ゲームを始める'));
    }
  } else {
    out.push(h('div', { class: 'wait' }, `${nameOf(room.meta.hostUid)}さんが始めるのを待っています`));
  }
  out.push(isHost() ? closeRoomBtn() : h('button', { class: 'btn ghost', type: 'button', onclick: leaveRoom }, '部屋から出る'));
  return out;
}

function viewChoose() {
  const s = room.state;
  const rid = s.rid;
  const out = [];
  const timeUp = store.now() > s.deadline;
  if (s.asker === me) {
    syncPicks(room.rounds?.[rid]?.answer);
    const write = str => store.update({ [`rooms/${code}/rounds/${rid}/answer`]: str }).catch(() => toast('送れませんでした'));
    out.push(banner('あなたが出題者です', '自分の1〜3位を、1位から順にタップ'));
    out.push(timerEl(timeUp ? '時間です！決まったら「これで決定」' : '順位を決める時間'));
    out.push(slots(picks.p, s.q, k => tapSlot(k, write)));
    out.push(questionCard(s.q, { picks: picks.p, onTap: i => tapOption(i, write) }));
    out.push(h('div', { class: 'row2' },
      h('button', { class: 'btn sub', type: 'button', onclick: redraw }, 'お題を変える'),
      h('button', { class: 'btn', type: 'button', disabled: picks.p.includes(null), onclick: confirmAnswer }, 'これで決定')));
  } else {
    if (!s.order.includes(me)) out.push(spectatorNote());
    out.push(banner(`${nameOf(s.asker)}さんが順位を決めています`, 'どれを選びそうか、考えておこう'));
    out.push(timerEl('順位を決める時間'));
    out.push(questionCard(s.q));
    if (!isOnline(s.asker) && canDrive([])) {
      out.push(h('button', { class: 'btn ghost', type: 'button', onclick: nextRound }, `${nameOf(s.asker)}さんの番をとばす`));
    }
  }
  return out;
}

function viewGuess() {
  const s = room.state;
  const rid = s.rid;
  const r = room.rounds?.[rid] || {};
  const gs = r.guesses || {};
  const timeUp = store.now() > s.deadline;
  const out = [];
  if (s.revealOrder.includes(me)) {
    syncPicks(gs[me]?.p);
    const done = !!gs[me]?.done;
    const write = str => store.update({ [`rooms/${code}/rounds/${rid}/guesses/${me}`]: { p: str, done: false } }).catch(() => {});
    if (timeUp) {
      out.push(banner('締め切りました', '発表を待っています'));
      out.push(slots(picks.p, s.q));
    } else if (done) {
      out.push(banner('提出しました', 'ほかの人を待っています'));
      out.push(timerEl('予想の時間'));
      out.push(slots(picks.p, s.q));
      out.push(h('button', { class: 'btn sub', type: 'button', onclick: () => writeGuess(false) }, 'やり直す'));
    } else {
      out.push(banner(`${nameOf(s.asker)}さんの1〜3位は？`, '1位から順にタップして予想'));
      out.push(timerEl('予想の時間'));
      out.push(slots(picks.p, s.q, k => tapSlot(k, write)));
      out.push(questionCard(s.q, { picks: picks.p, onTap: i => tapOption(i, write) }));
      out.push(h('button', { class: 'btn big', type: 'button', disabled: picks.p.includes(null), onclick: () => writeGuess(true) }, 'これで提出'));
    }
  } else if (s.asker === me) {
    syncPicks(r.answer);
    out.push(banner('みんなが予想しています', 'あなたの答えは、発表までひみつ'));
    out.push(timerEl('予想の時間'));
    out.push(questionCard(s.q, { picks: picks.p }));
  } else {
    out.push(spectatorNote());
    out.push(timerEl('予想の時間'));
    out.push(questionCard(s.q));
  }
  out.push(progressCard(s.revealOrder, gs));
  return out;
}

function viewReveal() {
  const s = room.state;
  const r = room.rounds?.[s.rid] || {};
  const gs = r.guesses || {};
  const G = s.revealOrder.length;
  const step = s.step || 0;
  const shown = step > G;
  const ans = decodePicks(r.answer);
  const k = `${s.rid}:${step}`;
  const animate = animKey !== k;
  animKey = k;
  const out = [];
  out.push(banner(shown ? '正解発表！' : '予想を発表', s.q.t));

  out.push(h('div', { class: `card ans${shown ? ' open' : ''}${shown && animate ? ' flip' : ''}` },
    h('div', { class: 'who' }, `出題者 ${nameOf(s.asker)}さんの答え`, youTag(s.asker)),
    shown ? rankRows(ans, s.q, true) : minis([null, null, null], null, true)));

  s.revealOrder.forEach((u, i) => {
    const open = i < step;
    const latest = !shown && i === step - 1;
    const p = decodePicks(gs[u]?.p);
    const gain = shown ? (s.gains?.[u] || { pts: 0, hand: '未提出' }) : null;
    out.push(h('div', { class: `card gcard${latest ? ' latest' : ''}${open && animate && i === step - 1 ? ' flip' : ''}` },
      h('div', { class: 'grow' },
        h('div', { class: 'gname' }, nameOf(u), youTag(u)),
        gain ? h('div', { class: `gain${gain.pts ? '' : ' zero'}` }, h('span', { class: 'hand' }, gain.hand), h('span', { class: 'pts' }, `+${gain.pts}`)) : null),
      open ? (latest ? rankRows(p, s.q, false) : minis(p, shown ? ans : null)) : minis([null, null, null], null, true),
      open && !gs[u] ? h('div', { class: 'note' }, '時間内に予想が届きませんでした') : null));
  });

  if (shown) {
    out.push(h('div', { class: 'legend' },
      h('span', null, h('i', { class: 'sw ok' }), '順位まで当たり'),
      h('span', null, h('i', { class: 'sw part' }), '選択肢だけ当たり'),
      h('span', null, h('i', { class: 'sw miss' }), 'はずれ')));
  }

  let label;
  let drivers;
  if (step < G) { label = `${nameOf(s.revealOrder[step])}さんの予想をめくる`; drivers = [s.asker, s.revealOrder[step]]; }
  else if (step === G) { label = '正解を発表する'; drivers = [s.asker]; }
  else { label = '総合点を見る'; drivers = [s.asker]; }
  if (canDrive(drivers)) out.push(h('button', { class: 'btn big', type: 'button', onclick: revealNext }, label));
  else out.push(h('div', { class: 'wait' }, step < G ? `${nameOf(s.revealOrder[step])}さんか出題者がめくります` : `${nameOf(s.asker)}さんが進めます`));
  return out;
}

function viewStandings() {
  const s = room.state;
  const last = s.round + 1 >= s.order.length;
  const nextAsker = last ? null : s.order[s.round + 1];
  const out = [];
  out.push(banner(`${s.round + 1}問目の結果`, last ? 'このセット最後の問題でした' : `次は ${nameOf(nextAsker)}さんが出題します`));
  out.push(rankingCard(s, true));
  const drivers = last ? [s.asker] : [nextAsker];
  if (canDrive(drivers)) {
    out.push(h('button', { class: 'btn big', type: 'button', onclick: nextRound }, last ? 'セットの結果を見る' : `次へ（${nameOf(nextAsker)}さんが出題）`));
  } else {
    out.push(h('div', { class: 'wait' }, `${nameOf(drivers[0])}さんが進めます`));
  }
  return out;
}

function viewSetEnd() {
  const s = room.state;
  const totals = s.totals || {};
  const ids = (s.order || []).filter(u => room.players?.[u] || totals[u]);
  const best = Math.max(0, ...ids.map(u => totals[u] || 0));
  const winners = ids.filter(u => (totals[u] || 0) === best);
  const out = [];
  out.push(h('div', { class: 'card win' },
    h('div', { class: 'q-label' }, `第${s.set}セット 終了`),
    h('div', { class: 'trophy' }, '🏆'),
    h('div', { class: 'wname' }, best > 0 ? `${winners.map(nameOf).join('さん・')}さん` : '全員0点'),
    h('div', { class: 'note' }, best > 0 ? `${best}点でトップ！` : 'もう1セットで取り返そう')));
  out.push(rankingCard(s, false));
  const newcomers = Object.keys(room.players || {}).filter(u => !s.order.includes(u));
  if (newcomers.length) out.push(h('div', { class: 'note light' }, `次のセットから参加：${newcomers.map(nameOf).join('、')}`));
  if (canDrive([])) {
    out.push(h('div', { class: 'card' }, h('div', { class: 'sec-title' }, '制限時間'), timerToggle()));
    out.push(h('button', { class: 'btn big', type: 'button', onclick: () => startSet(true) }, 'もう1セット（点数を引き継ぐ）'));
    out.push(h('button', { class: 'btn sub', type: 'button', onclick: () => startSet(false) }, '最初から（0点にもどす）'));
    out.push(h('button', { class: 'btn sub', type: 'button', onclick: toLobby }, 'メンバー・順番を変える'));
  } else {
    out.push(h('div', { class: 'wait' }, `${nameOf(room.meta.hostUid)}さんが次を決めています`));
  }
  out.push(isHost() ? closeRoomBtn() : h('button', { class: 'btn ghost', type: 'button', onclick: leaveRoom }, '部屋から出る'));
  return out;
}

// ===== 自作のお題の編集（この端末に保存） =====
function openCustomDialog() {
  const list = loadCustom();
  const draw = () => {
    const titleIn = h('input', { maxlength: 40, placeholder: 'お題（例：〇〇なのは？）' });
    const optIns = [...LETTERS].map(L => h('input', { maxlength: 30, placeholder: `${L} の選択肢` }));
    const msg = h('div', { class: 'note err' });
    dlg.replaceChildren(h('div', { class: 'dlg-in' },
      h('div', { class: 'sec-title' }, '自作のお題'),
      h('div', { class: 'note' }, 'この端末に保存されます。次にセットを始めるときから山札に混ざります'),
      list.length
        ? h('ul', { class: 'clist' }, list.map((q, i) => h('li', null,
          h('span', null, q.t),
          h('button', { class: 'ib x', type: 'button', 'aria-label': '消す', onclick: () => { list.splice(i, 1); saveCustom(list); draw(); } }, '×'))))
        : h('div', { class: 'note' }, 'まだありません'),
      h('div', { class: 'sec-title' }, '新しく足す'),
      titleIn, ...optIns, msg,
      h('button', { class: 'btn', type: 'button', onclick: () => {
        const q = { t: titleIn.value.trim(), o: optIns.map(x => x.value.trim()) };
        if (!validQ(q)) { msg.textContent = 'お題と A〜G の7つをすべて入れてください'; return; }
        list.push(q);
        saveCustom(list);
        draw();
        toast('追加しました');
      } }, '追加する'),
      h('button', { class: 'btn sub', type: 'button', onclick: () => { dlg.close(); if (room) renderRoom(); } }, '閉じる')));
  };
  draw();
  dlg.showModal();
}

// ===== 起動 =====
async function loadStore() {
  if (MOCK) {
    const m = await import('./store-mock.js');
    return m.createMockStore();
  }
  const { firebaseConfig } = await import('./firebase-config.js');
  if (!firebaseConfig || !firebaseConfig.apiKey) throw new Error('Firebase の設定（firebase-config.js）がまだ入っていません');
  const f = await import('./store-firebase.js');
  return f.createFirebaseStore(firebaseConfig);
}

async function boot() {
  renderLoading('準備しています…');
  setInterval(tick, 200);
  try {
    store = await loadStore();
    me = store.uid;
  } catch (e) {
    renderFatal(e.message || '接続できませんでした');
    return;
  }
  const r = (params.get('r') || '').toUpperCase();
  const last = prefs.getItem('top3_last');
  for (const c of [r, last]) {
    if (!isCode(c)) continue;
    const p = await store.get(`rooms/${c}/players/${me}`).catch(() => null);
    if (p) { enterRoom(c); return; }
  }
  renderHome(isCode(r) ? r : '');
}

boot();
