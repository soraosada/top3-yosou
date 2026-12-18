import { QUESTIONS } from './questions.js';
import { LETTERS, HANDS, scoreGuess, decodePicks, encodePicks } from './scoring.js';
import { CPUS, cpuById, cpuAnswer, cpuGuess, cpuHint } from './cpu.js';
import { createSoloStore } from './store-mock.js';
import { createChat } from './chat.js';

// ===== 設定 =====
const params = new URLSearchParams(location.search);
const MOCK = params.has('mock');                       // ?mock=1 で PC のタブどうしの試しモード
const prefs = MOCK ? sessionStorage : localStorage;   // 試しモードはタブごとに別人にする
const MAX_PLAYERS = 6;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 見間違えやすい I O 0 1 を除く
const RANK_LABEL = ['1位', '2位', '3位'];
const PLAY_PHASES = ['choose', 'guess', 'reveal', 'standings'];
const APP_NAME = 'トップ3ダービー';
const SOLO_KEY = 'top3_solo';                          // 1人で遊ぶ部屋の保存先（このタブの中だけ）
const ICON_PREFIX = 'data:image/jpeg;base64,';
const ICON_MAX = 30000;                                // アイコン1枚の文字数の上限（ルールでも同じ上限）
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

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
let flow = { key: null, t0: 0 };                      // 発表の動きの始まり（途中で描き直しても続きから動かす）
let standAnim = null;                                 // 動いている途中の順位表（描き直しで止めない）
let viewKey = null;
let armed = null;                                     // 2回押しで動くボタンのうち、1回目を押したもの
let rulesOpen = false;                                // 「あそびかた」を開いているか（画面を描き直しても閉じない）
let wakeLock = null;
let netStore = null;                                  // 1人で遊ぶあいだ、通信する方の保存先をよけておく
let solo = false;
let cpuTimers = [];
const cpuPlanned = new Set();                          // コンピュータの番の二重予約を防ぐ
const standSeen = new Set();                           // 結果の動きを見せ終えたレース（同じ回で2度動かさない）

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

// ===== アイコン（写真から選ぶ・この端末に保存し、部屋の人にだけ見せる） =====
const validIcon = v => typeof v === 'string' && v.startsWith(ICON_PREFIX) && v.length <= ICON_MAX;
const myIcon = () => { const v = prefs.getItem('top3_icon'); return validIcon(v) ? v : null; };

// 写真を真ん中で正方形に切り、小さな JPEG にする（描き直すので位置情報などの写真の付帯情報は残らない）
async function toIcon(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((ok, ng) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = ng;
      i.src = url;
    });
    const S = 128;
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const g = c.getContext('2d');
    const m = Math.min(img.naturalWidth, img.naturalHeight);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, S, S);
    g.drawImage(img, (img.naturalWidth - m) / 2, (img.naturalHeight - m) / 2, m, m, 0, 0, S, S);
    for (const q of [0.82, 0.7, 0.55, 0.4]) {
      const d = c.toDataURL('image/jpeg', q);
      if (validIcon(d)) return d;
    }
    throw new Error('too big');
  } finally {
    URL.revokeObjectURL(url);
  }
}

// 写真を選ぶ入れ物は1つだけ置いておく（画面を描き直しても選んでいる途中の写真を失わない）
const fileIn = h('input', { type: 'file', accept: 'image/*', id: 'iconfile', class: 'hidden-file', tabindex: '-1', 'aria-hidden': 'true' });
document.body.append(fileIn);
fileIn.addEventListener('change', async () => {
  const f = fileIn.files?.[0];
  fileIn.value = '';
  if (!f) return;
  try { await saveIcon(await toIcon(f)); } catch { toast('写真を読み込めませんでした'); }
});
const pickPhoto = () => fileIn.click();

async function saveIcon(d) {
  if (d) prefs.setItem('top3_icon', d); else prefs.removeItem('top3_icon');
  if (code && room?.players?.[me]) {
    await store.update({ [`rooms/${code}/players/${me}/icon`]: d || null }).catch(() => toast('アイコンを送れませんでした'));
  }
  if (room) renderRoom();
  document.querySelectorAll('.picker').forEach(el => el.replaceWith(iconPicker()));
}

function avatarEl(icon, size = 'm') {
  return validIcon(icon)
    ? h('span', { class: `av ${size}` }, h('img', { src: icon, alt: '' }))
    : h('span', { class: `av ${size} none`, 'aria-hidden': 'true' });
}

function avatar(uid, size = 'm') {
  const p = room?.players?.[uid];
  const cpu = cpuById(uid);
  return cpu
    ? h('span', { class: `av ${size} cpu ${cpu.id}`, 'aria-hidden': 'true' }, cpu.face)
    : avatarEl(p?.icon, size);
}

function iconPicker() {
  const cur = myIcon();
  return h('div', { class: 'picker' },
    h('button', { class: 'av-btn', type: 'button', 'aria-label': 'アイコンの写真を選ぶ', onclick: pickPhoto }, avatarEl(cur, 'l'), h('span', { class: 'cam' }, '📷')),
    h('div', null,
      h('div', { class: 'pick-t' }, 'アイコン'),
      h('div', { class: 'note' }, cur ? '写真をタップすると変えられます' : '写真から選べます（なしでもOK）'),
      cur ? h('button', { class: 'linkbtn', type: 'button', onclick: () => saveIcon(null) }, '写真を外す') : null));
}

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

// 部屋のチャット（中身は chat.js。友達と遊ぶ部屋だけで出す）
const chat = createChat({
  h, prefs, toast, avatar,
  store: () => store, me: () => me, code: () => code, room: () => room, isHost: () => isHost(),
});

// 担当の人かホストが進める。担当もホストもつながっていなければ、だれでも進められる。
// コンピュータは自分では進められないので、担当がコンピュータのときはホストの番になる。
function canDrive(uids) {
  if (uids.includes(me) || isHost()) return true;
  return ![...uids, room.meta?.hostUid].some(u => isOnline(u) && !cpuOf(u));
}
const driverName = uid => nameOf(cpuOf(uid) ? room.meta?.hostUid : uid);

// 待合室での並び順：決めた順＋あとから来た人（来た順）。
// 定員を超えたらコンピュータが席をゆずる（後ろのコンピュータから抜く）。
function computeOrder() {
  const ps = room.players || {};
  const base = (room.state?.order || []).filter(u => ps[u]);
  const rest = Object.keys(ps).filter(u => !base.includes(u)).sort((a, b) => ps[a].joinedAt - ps[b].joinedAt);
  const all = [...base, ...rest];
  for (let i = all.length - 1; i >= 0 && all.length > MAX_PLAYERS; i--) if (cpuOf(all[i])) all.splice(i, 1);
  return all.slice(0, MAX_PLAYERS);
}

// この回の予想と答え。人の分は本人が書いた場所から、コンピュータの分は state の中から読む。
const guessesOf = s => ({ ...(room.rounds?.[s.rid]?.guesses || {}), ...(s.cpu?.guesses || {}) });
const answerOf = s => s.cpu?.answer || room.rounds?.[s.rid]?.answer;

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
    await store.update({ [`rooms/${c}/players/${me}`]: playerRecord(name, store.now()) });
    await store.update({ [`rooms/${c}/state`]: { phase: 'lobby', set: 0, round: 0, order: [me], ptr: 0 } });
    saveHosted([...hostedRooms(), prefs.getItem('top3_last'), c].filter(isCode));
    tidyRooms(c);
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
    if (Object.keys(players).filter(u => !cpuOf(u)).length >= MAX_PLAYERS) throw new Error('満員です（6人まで）');
    if (Object.values(players).some(p => p.name === name)) throw new Error('同じなまえの人がいます。少し変えてください');
  }
  await store.update({ [`rooms/${c}/players/${me}`]: playerRecord(name, players[me]?.joinedAt || store.now()) });
  enterRoom(c);
}

// ===== 前の部屋の片付け（友達の名前と写真を残したままにしない） =====
// 部屋を消せるのは作った人だけなので、作った部屋のコードをこの端末で覚えておき、次の部屋を作ったときに前の分を消す。
// 時間がたっただけでは消さない（早めに配った招待リンクや、いつもの部屋が使えなくなるため）。
function hostedRooms() {
  try {
    const a = JSON.parse(prefs.getItem('top3_hosted') || '[]');
    return Array.isArray(a) ? a.filter(isCode) : [];
  } catch { return []; }
}

function saveHosted(list) {
  const a = [...new Set(list)];
  if (a.length) prefs.setItem('top3_hosted', JSON.stringify(a)); else prefs.removeItem('top3_hosted');
}

// 覚えている部屋のうち、keep（いま作った部屋）以外を消す。ほかの人が作った部屋は、覚え書きから外すだけ
async function tidyRooms(keep) {
  const [net, uid] = [store, me];                      // 途中で1人用に切り替わっても、通信する方を使い続ける
  for (const c of hostedRooms()) {
    if (c === keep) continue;
    try {
      if (await net.get(`rooms/${c}/meta/hostUid`) === uid) await net.update({ [`rooms/${c}`]: null, [`chats/${c}`]: null });
      saveHosted(hostedRooms().filter(x => x !== c));
    } catch { /* つながらなければ覚えたままにして、次に部屋を作ったときにもう一度試す */ }
  }
}

function playerRecord(name, joinedAt) {
  const icon = myIcon();
  return icon ? { name, joinedAt, online: true, icon } : { name, joinedAt, online: true };
}

// アドレスの ?r= をいまの部屋に合わせる（読み込み直しても同じ部屋に戻れるように）
function urlRoom(c) {
  const url = new URL(location.href);
  if (c) url.searchParams.set('r', c); else url.searchParams.delete('r');
  history.replaceState(null, '', url);
}

function enterRoom(c) {
  code = c;
  rulesOpen = false;
  if (!solo) {
    prefs.setItem('top3_last', c);
    urlRoom(c);
    forgetLeft();
  }
  if (!solo) chat.show(c);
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
  clearCpus();
  standSeen.clear();
  picks = { key: null, p: [null, null, null] };
  flow = { key: null, t0: 0 };
  standAnim = null;
  viewKey = null;
  chat.hide();
  releaseWake();
  if (solo) {
    solo = false;
    sessionStorage.removeItem(SOLO_KEY);
    store = netStore;
    me = store.uid;
    return;
  }
  urlRoom(null);
}

// ===== コンピュータ（1人で遊ぶとき・友達の部屋で足りない人数を埋めるとき） =====
const cpuOf = uid => (cpuById(uid) ? uid : null);
const cpuRecord = (c, joinedAt) => ({ name: c.name, joinedAt, online: true });

function useSoloStore() {
  netStore = netStore || store;
  store = createSoloStore(SOLO_KEY);
  me = store.uid;
  solo = true;
}

async function startSolo(name) {
  sessionStorage.removeItem(SOLO_KEY);
  useSoloStore();
  const c = `solo-${Date.now().toString(36)}`;
  const now = store.now();
  const [teiban, kimagure, amanoja] = CPUS;
  const players = { [me]: playerRecord(name, now) };
  [teiban, kimagure, amanoja].forEach((x, i) => { players[x.id] = cpuRecord(x, now + i + 1); });
  await store.update({
    [`rooms/${c}/meta`]: { hostUid: me, createdAt: now, timerSec: 60 },
    [`rooms/${c}/players`]: players,
    [`rooms/${c}/state`]: { phase: 'lobby', set: 0, round: 0, order: [teiban.id, me, kimagure.id, amanoja.id], ptr: 0 },
  });
  enterRoom(c);
}

// コンピュータを n 人足す（まだいない人から順に）
async function addCpus(n) {
  const now = store.now();
  const up = {};
  CPUS.filter(x => !computeOrder().includes(x.id)).slice(0, n)
    .forEach((x, i) => { up[`rooms/${code}/players/${x.id}`] = cpuRecord(x, now + i); });
  await store.update(up).catch(() => toast('コンピュータを呼べませんでした'));
}

function clearCpus() {
  cpuTimers.forEach(clearTimeout);
  cpuTimers = [];
  cpuPlanned.clear();
}

// コンピュータの番なら、少し考えるふりをしてから進める。
// 友達の部屋ではホストの端末が動かす。ホストが止まっていたら、ほかの端末が少し遅れて代わる
// （書く前に「まだ書かれていないか」を見るので、重なっても二重にはならない）。
function runCpus() {
  const s = room.state;
  const c = code;
  const wait = isHost() ? 0 : 5000;
  const later = (key, ms, fn) => {
    if (cpuPlanned.has(key)) return;
    cpuPlanned.add(key);
    cpuTimers.push(setTimeout(() => {
      cpuPlanned.delete(key);
      const cur = room?.state;
      if (code === c && cur && cur.phase === s.phase && cur.rid === s.rid) fn(cur).catch(() => {});
    }, ms + wait));
  };
  if (s.phase === 'choose' && cpuOf(s.asker)) {
    later(`${s.rid}|choose`, 2500, cur => {
      const picked = cpuAnswer(cur.asker, cur.q);
      const answer = encodePicks(picked);
      const hint = cpuHint(cur.q, picked); // 部屋に書いて、全員に同じヒントを見せる
      const deadline = store.now() + timerSec() * 1000;
      return txState(x => x.phase === 'choose' && x.rid === cur.rid, x => ({ ...x, phase: 'guess', deadline, cpu: { answer, hint } }));
    });
  }
  if (s.phase === 'guess') {
    for (const u of s.revealOrder) {
      if (!cpuOf(u) || s.cpu?.guesses?.[u]) continue;
      later(`${s.rid}|guess|${u}`, 1200 + rand(3000), cur => {
        const hinted = cur.cpu?.hint ? decodePicks(cur.cpu.answer)[0] : null;
        const g = { p: encodePicks(cpuGuess(u, cpuOf(cur.asker), cur.q, hinted)), done: true };
        return txState(x => x.phase === 'guess' && x.rid === cur.rid && !x.cpu?.guesses?.[u],
          x => ({ ...x, cpu: { ...(x.cpu || {}), guesses: { ...(x.cpu?.guesses || {}), [u]: g } } }));
      });
    }
  }
}

// レースの途中で抜けた部屋は覚えておき、ホームに「さっきの部屋にもどる」を出す（順番に名前が残っているので同じ席・同じ点で戻れる）。
// 遊ぶ前（パドック）や表彰式で出たときは覚えない。
const LEFT_KEY = 'top3_left';
function leftRoom() {
  try {
    const v = JSON.parse(prefs.getItem(LEFT_KEY) || 'null');
    return v && isCode(v.code) ? v : null;
  } catch { return null; }
}
const forgetLeft = () => prefs.removeItem(LEFT_KEY);

async function leaveRoom() {
  const c = code;
  const midGame = PLAY_PHASES.includes(room?.state?.phase) && (room.state.order || []).includes(me);
  exitRoom();
  prefs.removeItem('top3_last');
  if (midGame) prefs.setItem(LEFT_KEY, JSON.stringify({ code: c, at: Date.now() })); else forgetLeft();
  await store.update({ [`rooms/${c}/players/${me}`]: null }).catch(() => {});
  renderHome('', '部屋から出ました');
}

async function rejoinLeft(name) {
  const v = leftRoom();
  if (!v) return;
  try {
    await joinRoom(v.code, name);
  } catch (e) {
    if (/見つかりません/.test(e.message || '')) { forgetLeft(); throw new Error('さっきの部屋はもう閉じられています'); }
    throw e;
  }
}

async function closeRoom() {
  const c = code;
  await store.update({ [`rooms/${c}`]: null, [`chats/${c}`]: null })   // チャットも一緒に消す（1回の書き込みで）
    .then(() => saveHosted(hostedRooms().filter(x => x !== c)))
    .catch(() => toast('閉じられませんでした'));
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
    const totals = keep ? { ...(c.totals || {}) } : {};
    for (const u of Object.keys(totals)) if (cpuOf(u) && !order.includes(u)) delete totals[u]; // 抜けたコンピュータの点は消す
    const n = {
      ...c, phase: 'choose', set, round: 0, order, rid: `${set}-0`, asker: order[0], q, ptr: 1, used,
      revealOrder: rotateAfter(order, 0), step: 0, deadline: now + sec * 1000,
      totals,
    };
    delete n.gains;
    delete n.cpu;
    delete n.early;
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
  delete n.cpu;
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
  const gs = guessesOf(s);
  const ans = decodePicks(answerOf(s));
  const gains = {};
  for (const u of s.revealOrder) {
    gains[u] = gs[u] ? scoreGuess(ans, decodePicks(gs[u].p)) : { pts: 0, hand: '未提出' };
  }
  return gains;
}

// 発表は2段：0＝全員の予想が出ている → 1＝答えが開いて点が入った → レースの結果へ
async function revealNext() {
  const s = room.state;
  const step = s.step || 0;
  const rid = s.rid;
  const at = c => c.phase === 'reveal' && c.rid === rid && (c.step || 0) === step;
  if (step === 0) {
    const gains = computeGains();
    await txState(at, c => {
      const totals = { ...(c.totals || {}) };
      for (const [u, g] of Object.entries(gains)) totals[u] = (totals[u] || 0) + g.pts;
      return { ...c, step: 1, gains, totals };
    });
  } else {
    await txState(at, c => ({ ...c, phase: 'standings' }));
  }
}

async function toLobby() {
  await txState(c => c.phase === 'setEnd', c => { const n = { ...c, phase: 'lobby' }; delete n.early; return n; });
}

// 途中でやめる：それまでに終わったレースの点で表彰式へ。1レースも終わっていなければパドックへもどす。
// 点は「答えが開いた時（reveal の step 1）」に足されているので、その回までを終わったレースに数える。
async function endEarly() {
  const ok = await txState(c => PLAY_PHASES.includes(c.phase), c => {
    const scored = c.phase === 'standings' || (c.phase === 'reveal' && (c.step || 0) >= 1);
    const done = (c.round || 0) + (scored ? 1 : 0);
    const n = { ...c, phase: done > 0 ? 'setEnd' : 'lobby', early: done };
    if (done === 0) { n.set = Math.max(0, (c.set || 1) - 1); delete n.early; }
    delete n.gains;
    delete n.cpu;
    delete n.deadline;
    return n;
  });
  if (!ok) toast('やめられませんでした。もう一度押してください');
}

async function shareLink() {
  const url = new URL(location.origin + location.pathname);
  url.searchParams.set('r', code);
  if (MOCK) url.searchParams.set('mock', '1');
  const u = url.toString();
  if (navigator.share) {
    try { await navigator.share({ title: APP_NAME, text: `部屋のコード ${code}`, url: u }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(u); toast('リンクをコピーしました'); } catch { toast(u); }
}

// ===== 部屋の変化を受け取る =====
function onRoom(v) {
  if (!code) return;
  if (!v || !v.meta) {
    const wasSolo = solo;
    exitRoom();
    if (!wasSolo) prefs.removeItem('top3_last');
    renderHome('', wasSolo ? '' : '部屋が閉じられました');
    return;
  }
  room = v;
  if (!v.players?.[me]) {
    exitRoom();
    prefs.removeItem('top3_last');
    renderHome('', '部屋から外れました');
    return;
  }
  chat.refresh();
  if (!v.state) { renderLoading('部屋を準備しています…'); return; }
  const s = v.state;
  if (s.phase === 'guess') {
    const gs = guessesOf(s);
    const allDone = (s.revealOrder || []).every(u => gs[u]?.done);
    if (allDone || store.now() > s.deadline + 600) tryCloseGuess();
  }
  renderRoom();
  runCpus();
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
function banner(title, sub, uid) {
  return h('div', { class: 'banner' },
    uid ? avatar(uid, 'l') : null,
    h('div', { class: 'b-title' }, title), sub ? h('div', { class: 'b-sub' }, sub) : null);
}

function bunting(n = 14) {
  return h('div', { class: 'bunting', 'aria-hidden': 'true' }, Array.from({ length: n }, () => h('i')));
}

function timerEl(label) {
  return h('div', { class: 'timer', id: 'timer' },
    h('div', { class: 'trow' }, h('span', { class: 'tlab' }, label), h('span', { class: 'tnum' }, '')),
    h('div', { class: 'tbar' }, h('div', { class: 'tfill' })));
}

// 選ぶ画面の下に残る帯：残り時間と決めるボタン（選択肢が長くても、いつも両方見える）
function dock(...btns) {
  return h('div', { class: `dock${btns.length > 1 ? ' two' : ''}` },
    h('div', { class: 'timer', id: 'timer' },
      h('div', { class: 'tbar' }, h('div', { class: 'tfill' })),
      h('span', { class: 'tlab' }, '残り'), h('span', { class: 'tnum' }, '')),
    btns);
}

function youTag(uid) { return uid === me ? h('span', { class: 'you' }, 'あなた') : null; }

// コンピュータが出題者のときの「1位のヒント」（人が出題者のときは何も出さない）
function hintEl(s) {
  if (!s.cpu?.hint) return null;
  return h('div', { class: 'hint' }, avatar(s.asker, 's'),
    h('div', { class: 'hint-b' }, h('div', { class: 'hint-l' }, '1位のヒント'), h('div', { class: 'hint-t' }, s.cpu.hint)));
}

function questionCard(q, opts = {}) {
  const p = opts.picks || [null, null, null];
  return h('div', { class: 'card qcard' },
    h('div', { class: 'q-label' }, 'お題'),
    h('div', { class: 'q-title' }, q.t),
    opts.hint || null,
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

// 発表の1行：左に人、右に1〜3位。答えの行と予想の行で列がそろうので、縦に見比べられる。
// at = 答え合わせを始める時刻（ミリ秒）。null なら答え合わせ前。
function pickRow(uid, p, q, { ans = null, hidden = false, medal = false, gain = null, at = null, left = null } = {}) {
  const cells = [0, 1, 2].map(k => {
    const v = p[k];
    let cls = 'mini';
    let style = null;
    if (hidden) cls += ' back';
    else if (medal) { cls += ` medal r${k + 1}`; style = `animation-delay:${flowDelay(k * 260)}`; }
    else if (ans) {
      cls += ` judge ${v == null ? 'miss' : v === ans[k] ? 'ok' : ans.includes(v) ? 'part' : 'miss'}`;
      style = `animation-delay:${flowDelay(at + k * 130)}`;
    }
    return h('div', { class: cls, style },
      h('div', { class: 'mh' }, h('span', { class: 'mk' }, RANK_LABEL[k]), h('span', { class: 'mv' }, hidden ? '？' : (v == null ? '－' : LETTERS[v]))),
      hidden ? null : h('div', { class: 'mt' }, v == null ? '（未入力）' : q.o[v]));
  });
  return h('div', { class: 'prow' },
    h('div', { class: 'pl' },
      h('div', { class: 'pl-t' }, avatar(uid, 's'),
        gain ? h('span', { class: `ppt${gain.pts ? '' : ' zero'}`, style: `animation-delay:${flowDelay(at + 420)}` }, `+${gain.pts}`) : left),
      h('div', { class: 'pl-n' }, nameOf(uid)),
      gain ? h('div', { class: 'pl-h', style: `animation-delay:${flowDelay(at + 420)}` }, gain.hand) : null),
    h('div', { class: 'minis' }, cells));
}

// 発表の動きは CSS の待ち時間で並べる。始まりからの経過を引くので、途中で画面を描き直しても続きから動く。
function startFlow(key) {
  if (flow.key === key) return false;
  flow = { key, t0: performance.now() };
  return true;
}
const flowDelay = ms => `${Math.round(ms - (performance.now() - flow.t0))}ms`;
function flowSound(ms, fn) {
  const key = flow.key;
  setTimeout(() => { if (flow.key === key && room?.state?.phase === 'reveal') fn(); }, ms);
}

function progressCard(guessers, gs) {
  const done = guessers.filter(u => gs[u]?.done).length;
  return h('div', { class: 'card' },
    h('div', { class: 'sec-title' }, `提出 ${done}/${guessers.length}人`),
    h('ul', { class: 'prog' }, guessers.map(u => h('li', { class: gs[u]?.done ? 'ok' : '' },
      avatar(u, 's'),
      h('span', { class: 'pname' }, nameOf(u), youTag(u)),
      h('span', { class: 'pmark' }, gs[u]?.done ? '✓' : '…')))));
}

// ===== 点数と順位（この回の前と後） =====
const byTotal = (ids, tot) => [...ids].sort((a, b) => (tot[b] || 0) - (tot[a] || 0)); // 同点は出題順のまま
function ranksOf(sorted, tot) {
  const r = {};
  let prev = null;
  let rank = 0;
  sorted.forEach((u, i) => {
    const t = tot[u] || 0;
    if (t !== prev) { rank = i + 1; prev = t; }
    r[u] = rank;
  });
  return r;
}

function standingsData(s, withGain) {
  const totals = s.totals || {};
  const ids = [...new Set([...(s.order || []), ...Object.keys(totals)])].filter(u => room.players?.[u] || totals[u]);
  const before = {};
  for (const u of ids) before[u] = (totals[u] || 0) - (withGain ? (s.gains?.[u]?.pts || 0) : 0);
  const prev = byTotal(ids, before);
  const prevAt = new Map(prev.map((u, i) => [u, i]));
  // 同点に並んだときは、前から上にいた人を上のままにする（追いついた人が追い越したように見せない）
  const now = [...ids].sort((a, b) => (totals[b] || 0) - (totals[a] || 0) || prevAt.get(a) - prevAt.get(b));
  return {
    ids, totals, before, now, prev,
    rankNow: ranksOf(now, totals),
    rankBefore: ranksOf(prev, before),
    hadScore: ids.some(u => before[u] > 0),   // 最初の回は「上がった・下がった」を出さない
  };
}

// 1回だけの動き。終わったら印を外す（付けたままだと、画面を描き直したときにもう一度動いてしまう）
function playOnce(el, cls) {
  if (!el) return;
  el.classList.add(cls);
  el.addEventListener('animationend', () => el.classList.remove(cls), { once: true });
}

function countUp(el, from, to, ms) {
  if (from === to) { el.textContent = to; return; }
  const t0 = performance.now();
  const step = t => {
    const k = Math.min(1, (t - t0) / ms);
    el.textContent = Math.round(from + (to - from) * k);
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// 結果の順位表。animate のときは「前の順位」で並べて返し、あとは playStandings が1人ずつ点を入れる。
function rankingCard(s, { withGain = false, animate = false } = {}) {
  const d = standingsData(s, withGain);
  const ol = h('ol', { class: 'ranking' });
  const rows = new Map();
  for (const u of animate ? d.prev : d.now) {
    const g = withGain ? s.gains?.[u] : null;
    const r = {
      rnum: h('span', { class: 'rnum' }),
      tot: h('span', null),
      gainEl: g ? h('span', { class: `rgain${g.pts ? '' : ' zero'}` }, `+${g.pts} ${g.hand}`) : null,
      moveEl: h('span', { class: 'rmove' }),
    };
    r.li = h('li', { class: 'rrow' },
      r.rnum, avatar(u, 'm'),
      h('div', { class: 'rmain' },
        h('div', { class: 'rname' }, nameOf(u), youTag(u)),
        h('div', { class: 'rtags' }, withGain && u === s.asker ? h('span', { class: 'tag' }, '出題者') : null, r.gainEl, r.moveEl)),
      h('span', { class: 'rtotal' }, r.tot, h('small', null, '点')));
    rows.set(u, r);
    ol.append(r.li);
  }
  ol.lastChild?.classList.add('tail');
  const setRank = (u, rank) => {
    const { li, rnum } = rows.get(u);
    rnum.textContent = rank;
    for (let k = 1; k <= 4; k++) li.classList.toggle(`rank${k}`, k === Math.min(rank, 4));
  };
  const setMove = (u, pop) => {
    if (!withGain || !d.hadScore) return;
    const diff = d.rankBefore[u] - d.rankNow[u];
    const r = rows.get(u);
    r.moveEl.textContent = diff > 0 ? `▲${diff}` : diff < 0 ? `▼${-diff}` : '';
    r.moveEl.className = `rmove${diff > 0 ? ' up' : diff < 0 ? ' down' : ''}`;
    if (pop && diff) playOnce(r.moveEl, 'pop');
  };
  for (const u of rows.keys()) {
    setRank(u, animate ? d.rankBefore[u] : d.rankNow[u]);
    rows.get(u).tot.textContent = animate ? d.before[u] : d.totals[u] || 0;
    if (animate) rows.get(u).gainEl?.classList.add('pending'); else setMove(u, false);
  }

  // いまの点で並べ直す（いまの位置から新しい位置へすべらせる）。要素は動かさず order で並べるので、ほかの動きが途切れない。
  const reorder = cur => {
    const prevAt = new Map(d.prev.map((u, i) => [u, i]));
    const sorted = [...d.ids].sort((a, b) => cur[b] - cur[a] || prevAt.get(a) - prevAt.get(b));
    const rank = ranksOf(sorted, cur);
    const first = new Map(d.ids.map(u => [u, rows.get(u).li.getBoundingClientRect().top]));
    sorted.forEach((u, i) => {
      const { li } = rows.get(u);
      li.style.order = i;
      li.classList.toggle('tail', i === sorted.length - 1);
      li.style.transition = 'none';
      li.style.transform = '';
      setRank(u, rank[u]);
    });
    const dy = new Map(d.ids.map(u => [u, first.get(u) - rows.get(u).li.getBoundingClientRect().top]));
    let moved = false;
    for (const [u, y] of dy) if (Math.abs(y) > 1) { moved = true; rows.get(u).li.style.transform = `translateY(${y}px)`; }
    void ol.offsetHeight;
    for (const u of d.ids) {
      const { li } = rows.get(u);
      li.style.transition = 'transform .6s cubic-bezier(.2, .9, .25, 1)';
      li.style.transform = '';
    }
    return moved;
  };
  return { el: h('div', { class: 'card rcard' }, ol), d, rows, reorder, setMove };
}

// コース：出題順の枠に並び、合計点のぶんだけ前に進む
function raceCard(s, animate) {
  const d = standingsData(s, true);
  const lanes = (s.order || []).filter(u => d.ids.includes(u));
  const scale = Math.max(6, ...lanes.map(u => d.totals[u] || 0));
  const pos = t => 5 + (t / scale) * 84;
  const runners = new Map();
  const el = h('div', { class: `card race${lanes.length > 4 ? ' many' : ''}` },
    h('div', { class: 'sec-title' }, 'レース展開', h('small', null, `第${s.round + 1}レースまで`)),
    lanes.map((u, i) => {
      const runner = h('div', { class: 'runner', style: `left:${pos(animate ? d.before[u] : d.totals[u] || 0)}%` }, avatar(u, 's'));
      runners.set(u, runner);
      return h('div', { class: 'lane' },
        h('span', { class: `gate g${i + 1}` }, i + 1),
        h('div', { class: 'turf' }, runner));
    }));
  const run = (u, total) => {
    const r = runners.get(u);
    if (!r) return;
    r.style.left = `${pos(total)}%`;
    playOnce(r, 'go');
  };
  return { el, run };
}

// 1人ずつ点が入る → コースを進む → 順位が入れ替わる、を人の数だけつなげる。戻り値は終わるまでの時間。
function playStandings(s, race, rank) {
  const { d, rows } = rank;
  const cur = { ...d.before };
  const alive = () => rank.el.isConnected;
  let t = 700;
  for (const u of s.revealOrder.filter(x => rows.has(x))) {
    const pts = s.gains?.[u]?.pts || 0;
    const r = rows.get(u);
    setTimeout(() => {
      if (!alive()) return;
      for (const x of rows.values()) x.li.classList.remove('now');
      r.li.classList.add('now');
      r.gainEl?.classList.remove('pending');
      playOnce(r.gainEl, 'pop');
      if (!pts) return;
      const from = cur[u];
      cur[u] += pts;
      countUp(r.tot, from, cur[u], 350);
      race.run(u, cur[u]);
      beep(523 + pts * 60, 0.12);
    }, t);
    if (pts) setTimeout(() => {
      if (alive() && rank.reorder(cur)) { beep(784, 0.08); setTimeout(() => beep(1047, 0.12), 100); }
    }, t + 420);
    t += pts ? 1150 : 450;
  }
  setTimeout(() => {
    if (!alive()) return;
    for (const [u, x] of rows) { x.li.classList.remove('now'); rank.setMove(u, true); }
  }, t);
  return t + 500;
}

// 表彰台：左から2位・1位・3位
function podium(s) {
  const d = standingsData(s, false);
  const top = d.now.slice(0, 3);
  const cols = [top[1], top[0], top[2]];
  return h('div', { class: 'podium' }, cols.map((u, i) => (u
    ? h('div', { class: `pcol p${[2, 1, 3][i]}` },
      d.rankNow[u] === 1 ? h('div', { class: 'crown' }, '👑') : null,
      avatar(u, i === 1 ? 'xl' : 'l'),
      h('div', { class: 'pdname' }, nameOf(u)),
      h('div', { class: 'ppts' }, `${d.totals[u] || 0}点`),
      h('div', { class: 'pstep' }, d.rankNow[u]))
    : h('div', { class: 'pcol' }))));
}

function timerToggle() {
  const cur = timerSec();
  const host = isHost();
  return h('div', { class: 'seg' }, [60, 30].map(sec => h('button', {
    class: `segb${cur === sec ? ' on' : ''}`, type: 'button', disabled: !host,
    onclick: () => setTimer(sec),
  }, sec === 60 ? '1分' : '30秒')));
}

// 押し間違えると困るボタン：1回目で文が変わり、3秒のうちにもう一度押したら動く
function twoStepBtn(key, label, again, fn, cls = 'ghost') {
  return h('button', {
    class: `btn ${cls}${armed === key ? ' danger' : ''}`, type: 'button',
    onclick: () => {
      if (armed !== key) {
        armed = key;
        renderRoom();
        setTimeout(() => { if (armed === key) { armed = null; if (room) renderRoom(); } }, 3000);
        return;
      }
      armed = null;
      fn();
    },
  }, armed === key ? again : label);
}

const closeRoomBtn = () => (solo
  ? twoStepBtn('close', 'やめてホームにもどる', 'もう一度押すとやめます', closeRoom)
  : twoStepBtn('close', '部屋を閉じる', 'もう一度押すと部屋を閉じます', closeRoom));

// 遊んでいる途中の画面の一番下に出す「途中でやめる」ボタン
function quitButtons(s) {
  const out = [];
  const lastDone = s.phase === 'standings' && s.round + 1 >= s.order.length; // もう「表彰式へ」が出ている
  if (canDrive([]) && !lastDone) {
    out.push(twoStepBtn('early', 'ここでやめて表彰式へ', 'もう一度押すと、今までの点で表彰式へ', endEarly));
  }
  if (solo) out.push(closeRoomBtn());
  else if (!isHost()) out.push(twoStepBtn('leave', '部屋から出る', 'もう一度押すと部屋から出ます', leaveRoom));
  return out.length ? h('div', { class: 'quit' }, out) : null;
}

function spectatorNote() {
  return banner('見学中です', '次のセットから参加できます');
}

// ===== 画面 =====
// 表彰式だけ夜にする
function setNight(on) {
  document.body.classList.toggle('night', on);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', on ? '#16205a' : '#bfe6ff');
}

function renderLoading(msg) {
  setNight(false);
  appEl.replaceChildren(h('div', { class: 'loading' }, h('div', { class: 'spin' }), msg));
}

function renderFatal(msg) {
  setNight(false);
  appEl.replaceChildren(h('div', { class: 'card' }, h('div', { class: 'sec-title' }, 'うまく始められませんでした'), h('p', null, msg)));
}

function rulesCard() {
  return h('details', { class: 'card rules', open: rulesOpen, ontoggle: e => { rulesOpen = e.target.open; } },
    h('summary', null, 'あそびかたと点数'),
    h('ol', { class: 'steps' },
      h('li', null, '出題者がお題を1枚引き、A〜Gの中から自分の1〜3位をこっそり決めます'),
      h('li', null, 'ほかの全員が、出題者の1〜3位を予想して提出します'),
      h('li', null, '全員の予想がいっせいに出ます。理由を話したら、出題者が正解を発表'),
      h('li', null, '出題者以外の人に、当たり方に応じて1人ずつ点が入ります。点が入るたびに、合計点のレースと順位が入れ替わります'),
      h('li', null, '1問＝1レース。全員が1回ずつ出題したら1セット終わりで、表彰式。点数は足していきます'),
      h('li', null, '人数が足りないときは、パドックでコンピュータを足せます（合わせて6人まで）。コンピュータが出題するときは、1位のヒントが出ます')),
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
  // レースの途中で抜けた部屋があれば、一番上にもどる道を出す（招待リンクで別の部屋に来たときは出さない）
  const left = prefill ? null : leftRoom();
  const btnCreate = h('button', { class: `btn${prefill || left ? ' sub' : ''}`, type: 'button', onclick: () => {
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

  const btnSolo = h('button', { class: 'btn sub', type: 'button', onclick: () => {
    const n = getName();
    if (n) run(btnSolo, () => startSolo(n));
  } }, 'コンピュータと遊ぶ');
  const soloBlock = [h('label', { class: 'lab' }, '1人で遊ぶ'), btnSolo];

  const btnBack = left ? h('button', { class: 'btn', type: 'button', onclick: () => {
    const n = getName();
    if (n) run(btnBack, () => rejoinLeft(n));
  } }, `さっきの部屋にもどる（${left.code}）`) : null;
  const backBlock = left ? [
    h('label', { class: 'lab' }, '途中で抜けた部屋'), btnBack,
    h('div', { class: 'note' }, '同じ席・同じ点数で続きから入れます'),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => { forgetLeft(); renderHome(); } }, 'もどらない'),
    h('div', { class: 'gap' })] : [];

  const joinBlock = [h('label', { class: 'lab' }, '友達の部屋に入る'), codeIn, btnJoin];
  const createBlock = [h('label', { class: 'lab' }, '自分が部屋を作る'), btnCreate];

  setNight(false);
  appEl.replaceChildren(
    bunting(),
    h('div', { class: 'hero' },
      h('div', { class: 'logo' }, h('span', { class: 'm m1' }, '1'), h('span', { class: 'm m2' }, '2'), h('span', { class: 'm m3' }, '3')),
      h('h1', null, APP_NAME),
      h('p', { class: 'lead' }, 'あの人の1〜3位、当てられる？')),
    h('div', { class: 'card' },
      iconPicker(),
      h('div', { class: 'gap' }),
      h('label', { class: 'lab' }, 'あなたのなまえ'), nameIn,
      h('div', { class: 'gap' }),
      ...backBlock,
      ...(prefill ? [...joinBlock, h('div', { class: 'gap' }), ...createBlock] : [...createBlock, h('div', { class: 'gap' }), ...joinBlock]),
      h('div', { class: 'gap' }),
      ...soloBlock,
      err),
    rulesCard(),
    ...(MOCK ? [h('p', { class: 'note light' }, '試しモード：このPCの同じブラウザのタブどうしだけでつながります')] : []));
}

function renderRoom() {
  if (!room?.state) return;
  const s = room.state;
  const playing = PLAY_PHASES.includes(s.phase);
  setNight(s.phase === 'setEnd');
  const top = h('div', { class: 'top' },
    h('div', { class: 'brand' }, APP_NAME),
    h('div', { class: 'top-r' },
      playing ? h('span', { class: 'chip' }, `第${s.set}セット ${s.round + 1}/${s.order.length}R`) : null,
      h('span', { class: 'chip' }, solo ? 'ソロ' : `部屋 ${code}`)));
  let body;
  if (s.phase === 'lobby') body = viewLobby();
  else if (s.phase === 'choose') body = viewChoose();
  else if (s.phase === 'guess') body = viewGuess();
  else if (s.phase === 'reveal') body = viewReveal();
  else if (s.phase === 'standings') body = viewStandings();
  else if (s.phase === 'setEnd') body = viewSetEnd();
  else { renderFatal('知らない状態です'); return; }
  const quit = playing ? quitButtons(s) : null;
  appEl.replaceChildren(top, ...[body, quit].flat(Infinity).filter(x => x != null && x !== false));
  // 場面が変わったら一番上から見せる（下の「提出」を押したまま発表を見のがさないように）
  const vk = `${s.phase}|${s.rid}|${s.step || 0}`;
  if (viewKey !== vk) { viewKey = vk; scrollTo(0, 0); }
  tick();
}

// 足りない人数をコンピュータで埋める（メンバーを足せるのはホストだけ）
function cpuBlock(order) {
  const free = MAX_PLAYERS - order.length;
  if (!isHost() || free < 1) return null;
  return h('div', { class: 'cpu-add' },
    h('div', { class: 'note' }, `あと${free}人入れます。足りない分はコンピュータで遊べます${solo ? '' : '（あとから友達が来たら席をゆずります）'}`),
    h('div', { class: free > 1 ? 'row2 even' : '' },
      h('button', { class: 'btn sub', type: 'button', onclick: () => addCpus(1) }, '🤖 1人足す'),
      free > 1 ? h('button', { class: 'btn sub', type: 'button', onclick: () => addCpus(free) }, `🤖 残り${free}人を埋める`) : null));
}

function viewLobby() {
  const s = room.state;
  const order = computeOrder();
  const canEdit = canDrive([]);
  const out = [];
  out.push(banner('パドック', solo ? 'コンピュータと勝負！' : '全員そろったら、ゲートイン！'));
  if (!solo) out.push(h('div', { class: 'card center' },
    h('div', { class: 'q-label' }, '部屋のコード'),
    h('div', { class: 'bigcode' }, code),
    h('button', { class: 'btn', type: 'button', onclick: shareLink }, '招待リンクを送る'),
    h('div', { class: 'note' }, 'リンクを開くか、このコードを入れると参加できます')));

  out.push(h('div', { class: 'card' },
    h('div', { class: 'sec-title' }, '出走メンバー', h('small', null, `${order.length}/${MAX_PLAYERS}人`)),
    h('ol', { class: 'members' }, order.map((u, i) => h('li', { class: 'mem' },
      h('span', { class: `gate g${i + 1}` }, i + 1),
      u === me
        ? h('button', { class: 'av-btn', type: 'button', 'aria-label': 'アイコンの写真を選ぶ', onclick: pickPhoto }, avatar(u, 'm'), h('span', { class: 'cam' }, '📷'))
        : avatar(u, 'm'),
      h('div', { class: 'mmain' },
        h('div', { class: 'mline' },
          h('span', { class: `dot${isOnline(u) ? ' on' : ''}`, title: isOnline(u) ? 'つながっています' : 'つながっていません' }),
          h('span', { class: 'mname' }, nameOf(u))),
        h('div', { class: 'rtags' },
          !solo && u === room.meta.hostUid ? h('span', { class: 'tag' }, 'ホスト') : null,
          cpuOf(u) ? h('span', { class: 'tag' }, cpuById(u).tag) : null,
          youTag(u))),
      canEdit ? h('span', { class: 'mctl' },
        cpuOf(u) ? null : h('button', { class: 'ib', type: 'button', disabled: i === 0, 'aria-label': '上へ', onclick: () => { const o = [...order]; [o[i - 1], o[i]] = [o[i], o[i - 1]]; setOrder(o); } }, '↑'),
        cpuOf(u) ? null : h('button', { class: 'ib', type: 'button', disabled: i === order.length - 1, 'aria-label': '下へ', onclick: () => { const o = [...order]; [o[i + 1], o[i]] = [o[i], o[i + 1]]; setOrder(o); } }, '↓'),
        u !== me ? h('button', { class: 'ib x', type: 'button', 'aria-label': '外す', onclick: () => removePlayer(u) }, '×') : null) : null))),
    h('div', { class: 'note' }, '1番の人から順に出題します。自分のアイコンをタップすると写真を選べます'),
    cpuBlock(order),
    canEdit ? h('button', { class: 'btn sub', type: 'button', onclick: () => setOrder(shuffle(order)) }, '順番をシャッフル') : null));

  out.push(rulesCard());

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
      out.push(h('button', { class: 'btn big', type: 'button', disabled: few, onclick: () => startSet(false) }, few ? (solo ? 'コンピュータを足してください' : '2人以上で始められます') : 'ゲートイン！（ゲームを始める）'));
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
    out.push(banner('あなたが出題者です', timeUp ? '時間です！決まったら「これで決定」' : '自分の1〜3位を、1位から順にタップ', me));
    out.push(slots(picks.p, s.q, k => tapSlot(k, write)));
    out.push(questionCard(s.q, { picks: picks.p, onTap: i => tapOption(i, write) }));
    out.push(dock(
      h('button', { class: 'btn sub', type: 'button', onclick: redraw }, 'お題を変える'),
      h('button', { class: 'btn', type: 'button', disabled: picks.p.includes(null), onclick: confirmAnswer }, 'これで決定')));
  } else {
    if (!s.order.includes(me)) out.push(spectatorNote());
    out.push(banner(`${nameOf(s.asker)}さんが順位を決めています`, cpuOf(s.asker) ? cpuById(s.asker).style : 'どれを選びそうか、考えておこう', s.asker));
    out.push(timerEl('順位を決める時間'));
    // 出題者がいなくなったとき・時間が切れても決めないときは、ホストが次に進められる（ホストが出題者なら、ほかの人が進められる）
    if ((!isOnline(s.asker) || timeUp) && !cpuOf(s.asker) && (s.asker === room.meta?.hostUid || canDrive([]))) {
      out.push(twoStepBtn(`skip|${rid}`, `${nameOf(s.asker)}さんの番をとばす`, 'もう一度押すと次の人に進みます', nextRound, 'sub skip'));
    }
    out.push(questionCard(s.q));
  }
  return out;
}

function viewGuess() {
  const s = room.state;
  const rid = s.rid;
  const r = room.rounds?.[rid] || {};
  const gs = guessesOf(s);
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
      out.push(banner(`${nameOf(s.asker)}さんの1〜3位は？`, cpuOf(s.asker) ? cpuById(s.asker).style : '1位から順にタップして予想', s.asker));
      out.push(slots(picks.p, s.q, k => tapSlot(k, write)));
      out.push(questionCard(s.q, { picks: picks.p, onTap: i => tapOption(i, write), hint: hintEl(s) }));
      out.push(dock(h('button', { class: 'btn', type: 'button', disabled: picks.p.includes(null), onclick: () => writeGuess(true) }, 'これで提出')));
    }
  } else if (s.asker === me) {
    syncPicks(r.answer);
    out.push(banner('みんなが予想しています', 'あなたの答えは、発表までひみつ'));
    out.push(timerEl('予想の時間'));
    out.push(questionCard(s.q, { picks: picks.p }));
  } else {
    out.push(spectatorNote());
    out.push(timerEl('予想の時間'));
    out.push(questionCard(s.q, { hint: hintEl(s) }));
  }
  out.push(progressCard(s.revealOrder, gs));
  return out;
}

function viewReveal() {
  const s = room.state;
  const gs = guessesOf(s);
  const shown = (s.step || 0) > 0;
  const ans = decodePicks(answerOf(s));
  const n = s.revealOrder.length;
  const first = startFlow(`${code}|${s.rid}|${shown ? 1 : 0}`);
  const JUDGE = 1300;   // 答えが開ききってから、1人目の答え合わせを始めるまで
  const EACH = 850;     // 1人あたりの間
  const out = [];
  out.push(banner(shown ? '正解発表！' : 'みんなの予想、オープン！', s.q.t));
  if (s.cpu?.hint) out.push(hintEl(s));

  out.push(h('div', { class: `card pcard ans${shown ? ' open' : ''}` },
    pickRow(s.asker, shown ? ans : [null, null, null], s.q, { hidden: !shown, medal: shown, left: h('span', { class: 'tag' }, '出題者') })));

  s.revealOrder.forEach((u, i) => {
    const p = decodePicks(gs[u]?.p);
    const at = JUDGE + i * EACH;
    const gain = shown ? (s.gains?.[u] || { pts: 0, hand: '未提出' }) : null;
    out.push(h('div', {
      class: `card pcard${u === me ? ' mine' : ''}${shown ? ' spot' : ' bang'}`,
      style: `animation-delay:${flowDelay(shown ? at : 350)}`,
    }, pickRow(u, p, s.q, { ans: shown ? ans : null, gain, at, left: youTag(u) })));
  });

  if (shown) {
    out.push(h('div', { class: 'legend' },
      h('span', null, h('i', { class: 'sw ok' }), '順位まで当たり'),
      h('span', null, h('i', { class: 'sw part' }), '選択肢だけ当たり'),
      h('span', null, h('i', { class: 'sw miss' }), 'はずれ')));
  }

  if (first && !shown) flowSound(350, () => { beep(523, 0.12); beep(784, 0.2); navigator.vibrate?.(60); });
  if (first && shown) {
    [0, 1, 2].forEach(k => flowSound(k * 260, () => beep(587 + k * 110, 0.1)));
    s.revealOrder.forEach((u, i) => flowSound(JUDGE + i * EACH + 420, () => {
      const pts = s.gains?.[u]?.pts || 0;
      beep(pts ? 523 + pts * 60 : 220, pts ? 0.14 : 0.08);
    }));
  }

  if (canDrive([s.asker])) out.push(h('button', { class: 'btn big', type: 'button', onclick: revealNext }, shown ? 'レースの結果を見る' : '正解を発表する'));
  else out.push(h('div', { class: 'wait' }, `${driverName(s.asker)}さんが進めます`));
  return out;
}

function viewStandings() {
  const s = room.state;
  const last = s.round + 1 >= s.order.length;
  const nextAsker = last ? null : s.order[s.round + 1];
  const out = [];
  const key = `${code}|${s.set}|${s.rid}`;
  if (!REDUCED && !standSeen.has(key)) {
    standSeen.add(key);
    const race = raceCard(s, true);
    const rank = rankingCard(s, { withGain: true, animate: true });
    standAnim = { key, race, rank, until: performance.now() + playStandings(s, race, rank) };
  }
  // 動いている途中で描き直しが来ても、同じ表を置き直して続きを見せる
  const playing = standAnim?.key === key && performance.now() < standAnim.until ? standAnim : null;
  out.push(banner(`第${s.round + 1}レース 結果`, last ? 'このセット最後のレースでした' : `次は ${nameOf(nextAsker)}さんが出題します`));
  out.push((playing?.race || raceCard(s, false)).el);
  out.push((playing?.rank || rankingCard(s, { withGain: true })).el);
  const driver = last ? s.asker : nextAsker;
  if (canDrive([driver])) {
    out.push(h('button', { class: 'btn big', type: 'button', onclick: nextRound }, last ? '表彰式へ' : `次のレースへ（${nameOf(nextAsker)}さんが出題）`));
  } else {
    out.push(h('div', { class: 'wait' }, `${driverName(driver)}さんが進めます`));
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
  out.push(banner('表彰式', s.early ? `第${s.set}セット（${s.early}レースで終了）おつかれさま！` : `第${s.set}セット おつかれさま！`));
  out.push(h('div', { class: 'card win' },
    h('div', { class: 'fireworks', 'aria-hidden': 'true' }, [1, 2, 3, 4, 5, 6].map(i => h('i', { class: `fw f${i}` }))),
    h('div', { class: 'win-label' }, best > 0 ? '優勝' : '引き分け'),
    h('div', { class: 'wname' }, best > 0 ? `${winners.map(nameOf).join('さん・')}さん` : '全員0点'),
    h('div', { class: 'note' }, best > 0 ? `${best}点でトップ！` : 'もう1セットで取り返そう'),
    podium(s)));
  out.push(rankingCard(s).el);
  const newcomers = Object.keys(room.players || {}).filter(u => !cpuOf(u) && !s.order.includes(u));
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
  if (!r && sessionStorage.getItem(SOLO_KEY)) {
    useSoloStore();
    const c = store.roomCode();
    if (c) { enterRoom(c); return; }
    solo = false;
    store = netStore;
    me = store.uid;
  }
  // 招待リンクで来たときは、その部屋だけを見る（前の部屋が残っていても、そちらには入らない）。リンクなしなら前の部屋の続きに戻る
  const c = isCode(r) ? r : prefs.getItem('top3_last');
  const p = isCode(c) ? await store.get(`rooms/${c}/players/${me}`).catch(() => null) : null;
  if (p) { enterRoom(c); return; }
  renderHome(isCode(r) ? r : '');
}

boot();
