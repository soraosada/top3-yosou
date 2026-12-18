// 部屋のチャット。自由に打つ文字と、ワンタップの決まった一言を送る。
// 遊ぶ画面（#app）は状態が変わるたびに描き直すので、チャットはその外（body の下）に置く。
// こうすると、打っている途中の文字や開いている欄が描き直しで消えない。
// 1人で遊ぶとき（コンピュータ相手）は出さない。
// 置き場は部屋（rooms/コード）とは別の chats/コード。部屋の中身はコードを知っていれば読めるが、
// チャットは部屋のメンバーだけが読めるようにルールで分けている（部屋を消すときは一緒に消す）。
export const CHAT_MAX = 30;                            // 1回に送れる文字数（絵文字も1文字と数える）
const KEEP = 50;                                       // 部屋に残す数。超えたらホストの端末が古いものから消す
const BUBBLE_MS = 3500;                                // 新しい発言の吹き出しを出しておく時間
const GAP_MS = 700;                                    // 続けて送るときの間（押し間違いの連打を止める）
export const STAMPS = ['はやく〜', 'むずい！', 'わかる〜', 'それな', 'えっ!?', '天才', 'ドンマイ', '😂', '👏', '🤔', '😱', '🔥'];

const chars = s => [...s].length;

// 文を整える：改行やタブは空白に、前後の空白は外し、長すぎたら切る
export function cleanText(s) {
  const t = String(s ?? '').replace(/[\s　]+/g, ' ').trim();
  return [...t].slice(0, CHAT_MAX).join('');
}

// ctx：h（要素を作る道具）／store()・me()・code()・room()／nameOf(uid)・avatar(uid, size)・isHost()／prefs／toast
export function createChat(ctx) {
  const { h } = ctx;
  let on = false;
  let open = false;
  let msgs = [];
  let roomCode = null;
  let seenAt = 0;                                      // ここまでの発言は読んだ（未読の数に入れない）
  let enteredAt = 0;                                   // 部屋に入る前の発言は吹き出しで出さない
  let lastSend = 0;
  let sending = false;
  let unwatch = null;
  const bubbled = new Set();

  // ---- 部品 ----
  const badge = h('span', { class: 'chat-badge', 'aria-hidden': 'true' });
  const fab = h('button', { class: 'chat-fab', type: 'button', 'aria-label': 'チャットを開く', onclick: () => setOpen(!open) },
    h('span', { class: 'chat-ico', 'aria-hidden': 'true' }, '💬'), badge);
  const bubble = h('button', { class: 'chat-bubble', type: 'button', tabindex: '-1', onclick: () => setOpen(true) });
  const list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite' });
  const input = h('input', { class: 'chat-in', maxlength: CHAT_MAX * 2, placeholder: `ひとこと（${CHAT_MAX}文字まで）`, autocomplete: 'off', enterkeyhint: 'send', 'aria-label': 'チャットに書く' });
  const count = h('span', { class: 'chat-count' });
  const sendBtn = h('button', { class: 'chat-send', type: 'button', onclick: () => send(input.value) }, '送る');
  const stamps = h('div', { class: 'chat-stamps' },
    STAMPS.map(t => h('button', { class: 'chat-stamp', type: 'button', onclick: () => send(t) }, t)));
  const sheet = h('section', { class: 'chat-sheet', 'aria-label': 'チャット' },
    h('div', { class: 'chat-head' },
      h('div', { class: 'chat-title' }, 'チャット'),
      h('button', { class: 'chat-x', type: 'button', 'aria-label': 'チャットを閉じる', onclick: () => setOpen(false) }, '×')),
    list, stamps,
    h('div', { class: 'chat-row' }, h('div', { class: 'chat-inwrap' }, input, count), sendBtn));
  const backdrop = h('div', { class: 'chat-back', onclick: () => setOpen(false) });
  const root = h('div', { class: 'chat', hidden: true }, backdrop, sheet, bubble, fab);
  document.body.append(root);

  input.addEventListener('input', () => {
    const n = chars(input.value.replace(/[\s　]+/g, ' ').trim());
    count.textContent = n > CHAT_MAX - 10 ? `${n}/${CHAT_MAX}` : '';
    count.classList.toggle('over', n > CHAT_MAX);
  });
  input.addEventListener('keydown', e => {
    // 日本語の変換を決める Enter では送らない
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    send(input.value);
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && open) setOpen(false); });

  // スマホでキーボードが出たとき、欄がキーボードの上に乗るようにする
  const vv = window.visualViewport;
  const fit = () => {
    if (!vv) return;
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty('--kb', `${kb}px`);
    root.style.setProperty('--vvh', `${vv.height}px`);
  };
  vv?.addEventListener('resize', fit);
  vv?.addEventListener('scroll', fit);

  // ---- 読んだところの覚え書き（部屋ごと・この端末だけ） ----
  const seenKey = () => `top3_chatseen_${roomCode}`;
  const loadSeen = () => { const v = Number(ctx.prefs.getItem(seenKey())); return Number.isFinite(v) && v > 0 ? v : 0; };
  const saveSeen = () => { try { ctx.prefs.setItem(seenKey(), String(seenAt)); } catch { /* 覚えられなくても使える */ } };

  function setOpen(v) {
    open = v;
    root.classList.toggle('open', v);
    document.body.classList.toggle('chat-open', v);
    fab.setAttribute('aria-label', v ? 'チャットを閉じる' : 'チャットを開く');
    if (v) {
      hideBubble();
      markSeen();
      drawList(true);
      fit();
    } else {
      input.blur();
    }
    drawBadge();
  }

  function markSeen() {
    const last = msgs.at(-1)?.at || 0;
    if (last > seenAt) { seenAt = last; saveSeen(); }
  }

  // ---- 表示 ----
  function drawBadge() {
    const me = ctx.me();
    const n = open ? 0 : msgs.filter(m => m.u !== me && m.at > seenAt).length;
    badge.textContent = n > 9 ? '9+' : n ? String(n) : '';
    fab.classList.toggle('has', n > 0);
  }

  function who(m) {
    const p = ctx.room()?.players?.[m.u];
    return p?.name || m.n || '（抜けた人）';
  }

  function drawList(toBottom) {
    const near = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const me = ctx.me();
    list.replaceChildren(...(msgs.length
      ? msgs.map(m => h('div', { class: `chat-msg${m.u === me ? ' mine' : ''}` },
        m.u === me ? null : ctx.avatar(m.u, 's'),
        h('div', { class: 'chat-b' },
          m.u === me ? null : h('div', { class: 'chat-name' }, who(m)),
          h('div', { class: 'chat-t' }, m.t))))
      : [h('div', { class: 'chat-empty' }, 'まだ何もありません。下の一言をタップして送れます')]));
    if (toBottom || near) list.scrollTop = list.scrollHeight;
  }

  function showBubble(m) {
    bubble.replaceChildren(ctx.avatar(m.u, 's'), h('span', { class: 'chat-bn' }, who(m)), h('span', { class: 'chat-bt' }, m.t));
    bubble.classList.remove('show');
    void bubble.offsetWidth;                           // 続けて来たときも出し直して見せる
    bubble.classList.add('show');
    clearTimeout(showBubble.t);
    showBubble.t = setTimeout(hideBubble, BUBBLE_MS);
  }
  function hideBubble() { bubble.classList.remove('show'); }

  // ---- 部屋の変化を受け取る ----
  function sync(chat) {
    if (!on) return;
    const me = ctx.me();
    msgs = Object.entries(chat || {})
      .map(([id, m]) => ({ id, ...m }))
      .filter(m => m && typeof m.t === 'string' && typeof m.u === 'string' && typeof m.at === 'number')
      .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
    if (open) { markSeen(); drawList(false); }
    // 部屋に入ってから来た、ほかの人の新しい発言だけを吹き出しで出す（開いているときは出さない）
    const fresh = msgs.filter(m => m.u !== me && m.at > enteredAt && !bubbled.has(m.id));
    fresh.forEach(m => bubbled.add(m.id));
    if (!open && fresh.length) showBubble(fresh.at(-1));
    drawBadge();
    prune();
  }

  // 古い発言を消す（ホストだけ。消せる人はルールでもホストに限っている）
  let pruning = false;
  async function prune() {
    if (pruning || !ctx.isHost() || msgs.length <= KEEP + 10) return;
    pruning = true;
    const old = msgs.slice(0, msgs.length - KEEP);
    const up = {};
    for (const m of old) up[`chats/${roomCode}/${m.id}`] = null;
    try { await ctx.store().update(up); } catch { /* 消せなくても使える。次の発言のときにもう一度 */ }
    pruning = false;
  }

  async function send(raw) {
    const t = cleanText(raw);
    if (!t || sending || !roomCode) return;
    if (chars(String(raw).replace(/[\s　]+/g, ' ').trim()) > CHAT_MAX) { ctx.toast(`${CHAT_MAX}文字までです`); return; }
    const store = ctx.store();
    const now = store.now();
    if (now - lastSend < GAP_MS) return;
    const me = ctx.me();
    const name = ctx.room()?.players?.[me]?.name;
    if (!name) return;
    lastSend = now;
    sending = true;
    const id = `${Math.floor(now).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    try {
      await store.update({ [`chats/${roomCode}/${id}`]: { u: me, n: name, t, at: now } });
      if (raw === input.value) { input.value = ''; count.textContent = ''; }
    } catch {
      ctx.toast('送れませんでした。もう一度押してください');
    } finally {
      sending = false;
    }
  }

  return {
    // 部屋に入ったら出す（1人で遊ぶときは呼ばない）
    show(c) {
      roomCode = c;
      on = true;
      msgs = [];
      bubbled.clear();
      enteredAt = ctx.store().now();
      seenAt = loadSeen() || enteredAt;
      root.hidden = false;
      document.body.classList.add('has-chat');
      setOpen(false);
      drawList(true);
      unwatch?.();
      unwatch = ctx.store().watch(`chats/${c}`, sync);
    },
    hide() {
      unwatch?.();
      unwatch = null;
      on = false;
      roomCode = null;
      msgs = [];
      input.value = '';
      count.textContent = '';
      hideBubble();
      setOpen(false);
      root.hidden = true;
      document.body.classList.remove('has-chat');
    },
    // 部屋の名前や写真が変わったとき、開いている欄の名前を合わせる
    refresh() { if (on && open) drawList(false); },
  };
}
