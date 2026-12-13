// 本番の同期（Firebase Realtime Database＋匿名ログイン）
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, signInAnonymously, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
import {
  getDatabase, ref, onValue, update, runTransaction, get, set, onDisconnect,
} from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js';

export async function createFirebaseStore(config) {
  if (!config.databaseURL) throw new Error('firebase-config.js に databaseURL がありません');
  const app = initializeApp(config);
  const auth = getAuth(app);
  const db = getDatabase(app);

  // 匿名ログイン（端末ごとに ID が振られ、次に開いたときも同じ ID になる）
  const user = await new Promise((resolve, reject) => {
    const stop = onAuthStateChanged(auth, u => {
      if (u) { stop(); resolve(u); }
    }, reject);
    signInAnonymously(auth).catch(reject);
  });

  // 端末の時計のずれを補正して、全員の制限時間をそろえる
  let offset = 0;
  onValue(ref(db, '.info/serverTimeOffset'), s => { offset = s.val() || 0; });

  return {
    uid: user.uid,
    kind: 'firebase',
    now: () => Date.now() + offset,
    async get(path) { return (await get(ref(db, path))).val(); },
    watch(path, cb) { return onValue(ref(db, path), s => cb(s.val())); },
    async update(updates) { await update(ref(db), updates); },
    async transaction(path, fn) {
      const r = await runTransaction(ref(db, path), cur => fn(cur));
      return { committed: r.committed, value: r.snapshot.val() };
    },
    presence(path) {
      const r = ref(db, path);
      const stop = onValue(ref(db, '.info/connected'), s => {
        if (s.val() === true) {
          onDisconnect(r).set(false).then(() => set(r, true)).catch(() => {});
        }
      });
      return () => { stop(); onDisconnect(r).cancel().catch(() => {}); };
    },
  };
}
