// 採点（出題者の1〜3位と、予想の1〜3位を比べる）
// 選択肢は 0〜6 の番号で持ち、画面では A〜G で見せる。
export const LETTERS = 'ABCDEFG';

// 当てはまる中で一番高いものだけを取る。上から順に調べれば、最初に当たったものが最高点になる。
export const HANDS = [
  { pts: 6, hand: 'サンレンタン', desc: '1〜3位の選択肢と順位がぴったり' },
  { pts: 4, hand: 'サンレンプク', desc: '1〜3位の選択肢だけが全部当たり（順位は違う）' },
  { pts: 3, hand: 'ニレンタン', desc: '1位と2位の選択肢と順位がぴったり' },
  { pts: 2, hand: 'プクプク', desc: '1〜3位のうち選択肢が2つだけ当たり' },
  { pts: 1, hand: 'タン', desc: '1位の選択肢と順位だけが当たり' },
];

// answer: 長さ3の配列（全部埋まっている） / guess: 長さ3の配列（null は未入力）
export function scoreGuess(answer, guess) {
  const g = [0, 1, 2].map(i => (guess && guess[i] != null ? guess[i] : null));
  const exact = g.map((x, i) => x !== null && x === answer[i]);
  const hits = new Set(g.filter(x => x !== null && answer.includes(x))).size;
  if (exact[0] && exact[1] && exact[2]) return { pts: 6, hand: 'サンレンタン' };
  if (hits === 3) return { pts: 4, hand: 'サンレンプク' };
  if (exact[0] && exact[1]) return { pts: 3, hand: 'ニレンタン' };
  if (hits === 2) return { pts: 2, hand: 'プクプク' };
  if (exact[0]) return { pts: 1, hand: 'タン' };
  return { pts: 0, hand: 'ハズレ' };
}

// 'AG-' のような3文字 ⇔ [0, 6, null]
export function decodePicks(s) {
  const out = [null, null, null];
  if (typeof s !== 'string') return out;
  for (let i = 0; i < 3; i++) {
    const k = LETTERS.indexOf(s[i]);
    out[i] = k >= 0 ? k : null;
  }
  return out;
}

export function encodePicks(p) {
  return [0, 1, 2].map(i => (p[i] == null ? '-' : LETTERS[p[i]])).join('');
}
