// コンピュータ。性格の違う5人で、順位を決めるのも予想するのもこのファイルで考える。
// id はそのまま部屋の中での ID になる（1人で遊ぶときも、友達の部屋で足りない人数を埋めるときも同じ）。

export const CPUS = [
  { id: 'cpu-teiban', name: 'テイバン', face: '🤖', tag: '定番好き', style: '定番好き（みんなが選びそうなものを選ぶ）' },
  { id: 'cpu-kimagure', name: 'キマグレ', face: '🎲', tag: '気分屋', style: '気分屋（何を選ぶか読みにくい）' },
  { id: 'cpu-amanoja', name: 'アマノジャク', face: '😜', tag: 'ひねくれ者', style: 'ひねくれ者（人気のないものを選びがち）' },
  { id: 'cpu-sekkachi', name: 'セッカチ', face: '⏰', tag: 'せっかち', style: 'せっかち（上にある選択肢から選びがち）' },
  { id: 'cpu-hodohodo', name: 'ホドホド', face: '🍵', tag: 'ほどほど好き', style: 'ほどほど好き（一番人気も不人気も避ける）' },
];
export const cpuById = id => CPUS.find(c => c.id === id);

// お題ごとの「選ばれやすさ」（questions.js の A〜G の順・1〜9）。自作のお題は全部同じ扱い。
const POP = {
  q01: [9, 3, 6, 7, 3, 6, 4], q02: [8, 6, 3, 3, 7, 7, 4], q03: [8, 4, 3, 9, 4, 5, 6], q04: [8, 7, 7, 5, 5, 6, 2],
  q05: [9, 4, 7, 4, 6, 5, 4], q06: [6, 8, 5, 6, 9, 2, 4], q07: [5, 9, 6, 6, 4, 2, 7], q08: [8, 9, 3, 8, 3, 5, 5],
  q09: [6, 8, 9, 2, 3, 4, 3], q10: [7, 7, 6, 5, 8, 4, 7], q11: [8, 8, 7, 6, 3, 4, 3], q12: [9, 7, 5, 3, 7, 6, 3],
  q13: [9, 6, 2, 6, 6, 5, 2], q14: [9, 4, 6, 6, 2, 5, 4], q15: [9, 5, 4, 3, 4, 4, 7], q16: [7, 3, 9, 5, 4, 3, 6],
  q17: [7, 5, 8, 2, 2, 5, 7], q18: [9, 8, 4, 4, 3, 2, 6], q19: [9, 9, 5, 7, 3, 3, 4], q20: [9, 6, 5, 3, 8, 6, 4],
  q21: [4, 4, 2, 8, 7, 8, 3], q22: [9, 6, 4, 4, 7, 3, 5], q23: [8, 7, 6, 3, 5, 4, 6], q24: [9, 8, 6, 3, 6, 5, 4],
  q25: [5, 8, 9, 5, 8, 3, 3], q26: [8, 8, 2, 5, 3, 6, 8], q27: [9, 7, 3, 7, 5, 5, 2], q28: [9, 7, 6, 6, 5, 3, 5],
  q29: [6, 8, 8, 6, 2, 6, 4], q30: [6, 6, 9, 3, 7, 5, 2], q31: [5, 9, 8, 3, 2, 4, 2], q32: [9, 9, 8, 5, 4, 3, 6],
};
const popOf = q => POP[q.id] || [5, 5, 5, 5, 5, 5, 5];

// その性格の人が、各選択肢をどれくらい1〜3位に入れたがるか
function taste(id, pop) {
  if (id === 'cpu-teiban') return pop.map(w => w ** 3);
  if (id === 'cpu-amanoja') return pop.map(w => (10 - w) ** 2.5);
  if (id === 'cpu-sekkachi') return pop.map((w, i) => (7 - i) ** 2);
  if (id === 'cpu-hodohodo') return pop.map(w => Math.exp(-((w - 5.5) ** 2) / 3));
  return pop.map(w => w ** 0.4);
}

// 重みの大きいものほど出やすいくじを、重ならないように3回引く
function draw3(weights, rnd) {
  const left = weights.map((w, i) => ({ i, w }));
  const out = [];
  for (let k = 0; k < 3; k++) {
    let x = rnd() * left.reduce((s, o) => s + o.w, 0);
    let at = left.findIndex(o => (x -= o.w) < 0);
    if (at < 0) at = left.length - 1;
    out.push(left.splice(at, 1)[0].i);
  }
  return out;
}

// 出題者のときの1〜3位
export const cpuAnswer = (id, q, rnd = Math.random) => draw3(taste(id, popOf(q)), rnd);

// 予想。出題者がコンピュータならその性格を読み、人なら「定番寄り」と考える。
// 読みの鋭さは性格で違う（テイバンは手堅く、キマグレは勘で当てにいく）。
const SHARP = { 'cpu-teiban': 1.4, 'cpu-kimagure': 0.5, 'cpu-amanoja': 1, 'cpu-sekkachi': 0.8, 'cpu-hodohodo': 1.2 };
export function cpuGuess(guesserId, askerCpuId, q, rnd = Math.random) {
  const pop = popOf(q);
  const read = askerCpuId ? taste(askerCpuId, pop) : pop.map(w => w ** 2);
  return draw3(read.map(w => w ** (SHARP[guesserId] ?? 1)), rnd);
}
