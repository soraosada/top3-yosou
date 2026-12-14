// 試し用の同期（?mock=1）。同じ PC の同じブラウザのタブどうしだけでつながる。
// Firebase と同じ形の関数をそろえ、タブ1つ＝プレイヤー1人として動きを確かめるために使う。
const KEY = 'top3mockdb';

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
const split = p => p.split('/').filter(Boolean);

// Firebase と同じく、null と空のオブジェクトは「無い」扱いにする
function strip(v) {
  if (v === null || v === undefined) return undefined;
  if (Array.isArray(v)) return v.map(strip);
  if (typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) { const y = strip(x); if (y !== undefined) o[k] = y; }
    return Object.keys(o).length ? o : undefined;
  }
  return v;
}

function getAt(db, path) {
  let o = db;
  for (const k of split(path)) { if (o == null || typeof o !== 'object') return null; o = o[k]; }
  return o === undefined ? null : clone(o);
}

function setAt(db, path, val) {
  const ks = split(path);
  let o = db;
  const stack = [];
  for (let i = 0; i < ks.length - 1; i++) {
    if (typeof o[ks[i]] !== 'object' || o[ks[i]] === null) o[ks[i]] = {};
    stack.push([o, ks[i]]);
    o = o[ks[i]];
  }
  const last = ks[ks.length - 1];
  const v = strip(clone(val));
  if (v === undefined) delete o[last]; else o[last] = v;
  for (let i = stack.length - 1; i >= 0; i--) {
    const [p, k] = stack[i];
    if (p[k] && typeof p[k] === 'object' && Object.keys(p[k]).length === 0) delete p[k]; else break;
  }
}

// 1人で遊ぶとき用。通信せず、この端末の中だけに持つ（ページを読み込み直しても続きから遊べる）。
export function createSoloStore(saveKey) {
  let db = {};
  try { db = JSON.parse(sessionStorage.getItem(saveKey) || '{}'); } catch { /* 壊れていたら最初から */ }
  const watchers = new Set();
  const save = () => {
    try { sessionStorage.setItem(saveKey, JSON.stringify(db)); } catch { /* 保存できなくても遊べる */ }
    setTimeout(() => { for (const w of watchers) w(); }, 0);
  };
  return {
    uid: 'me',
    kind: 'solo',
    now: () => Date.now(),
    roomCode: () => Object.keys(db.rooms || {})[0] || null,
    async get(path) { return getAt(db, path); },
    watch(path, cb) {
      let last;
      const w = () => {
        const v = getAt(db, path);
        const s = JSON.stringify(v);
        if (s !== last) { last = s; cb(v); }
      };
      watchers.add(w);
      setTimeout(w, 0);
      return () => watchers.delete(w);
    },
    async update(updates) {
      for (const [p, v] of Object.entries(updates)) setAt(db, p, v);
      save();
    },
    async transaction(path, fn) {
      const nv = fn(getAt(db, path));
      if (nv === undefined) return { committed: false };
      setAt(db, path, nv);
      save();
      return { committed: true, value: getAt(db, path) };
    },
    presence() { return () => {}; },
  };
}

export function createMockStore() {
  const ch = new BroadcastChannel('top3mock');
  let uid = sessionStorage.getItem('mockuid');
  if (!uid) { uid = 'u' + Math.random().toString(36).slice(2, 10); sessionStorage.setItem('mockuid', uid); }
  const load = () => JSON.parse(localStorage.getItem(KEY) || '{}');
  const watchers = new Set();
  const notify = () => { for (const w of watchers) w(); };
  const save = db => { localStorage.setItem(KEY, JSON.stringify(db)); ch.postMessage(1); setTimeout(notify, 0); };
  ch.onmessage = () => notify();
  // 裏に回ったタブは知らせを取りこぼすことがあるので、保存の変化と1秒ごとの見直しでも拾う
  addEventListener('storage', e => { if (e.key === KEY) notify(); });
  setInterval(notify, 1000);

  return {
    uid,
    kind: 'mock',
    now: () => Date.now(),
    async get(path) { return getAt(load(), path); },
    watch(path, cb) {
      let last;
      const w = () => {
        const v = getAt(load(), path);
        const s = JSON.stringify(v);
        if (s !== last) { last = s; cb(v); }
      };
      watchers.add(w);
      setTimeout(w, 0);
      return () => watchers.delete(w);
    },
    async update(updates) {
      const db = load();
      for (const [p, v] of Object.entries(updates)) setAt(db, p, v);
      save(db);
    },
    async transaction(path, fn) {
      const db = load();
      const nv = fn(getAt(db, path));
      if (nv === undefined) return { committed: false };
      setAt(db, path, nv);
      save(db);
      return { committed: true, value: getAt(db, path) };
    },
    // 自分の online を true にし、タブを閉じたら false に戻す
    presence(path) {
      const parent = split(path).slice(0, -1).join('/');
      const db = load();
      if (getAt(db, parent)) { setAt(db, path, true); save(db); }
      const off = () => {
        const d = load();
        if (getAt(d, parent)) { setAt(d, path, false); save(d); }
      };
      addEventListener('pagehide', off);
      return () => removeEventListener('pagehide', off);
    },
  };
}
