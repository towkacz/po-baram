// ---------- Mixed combo strings (Q = hand, W = kick, A = head) ----------
// Pure data + pure helpers: no fighter state is stored here.

// Time after a move starts during which the next press continues the string.
export const COMBO_WINDOW = 0.68;
// Extra link time granted when a move finishes, so a press right after recovery still chains.
export const COMBO_LINK = 0.42;
// Longest remembered input string.
export const COMBO_MAX_LEN = 3;

// Neutral (no direction / no crouch) grounded strings. Longest match wins.
// Same-button strings (Q Q Q, W W W) stay in startAttack as the basic chains.
export const COMBOS = [
  { seq: ['hand', 'kick', 'head'], move: 'headbutt', name: 'БАРНЫЙ ФИНАЛ', dmgMult: 1.25 },
  { seq: ['hand', 'hand', 'kick'], move: 'spinkick', name: 'ТРОЙКА С ВЕРТУШКОЙ', dmgMult: 1.15 },
  { seq: ['kick', 'kick', 'hand'], move: 'haymaker', name: 'МЕЛЬНИЦА ПОСЛЕ ПЫРА', dmgMult: 1.15 },
  { seq: ['kick', 'hand'], move: 'uppercut', name: 'ПЫР-АППЕРКОТ', dmgMult: 1.10 },
  { seq: ['head', 'kick'], move: 'knee', name: 'ЛОБ И КОЛЕНО', dmgMult: 1.10 }
];

const BY_LENGTH = [...COMBOS].sort((a, b) => b.seq.length - a.seq.length);

// chain: kinds pressed so far including the current one, e.g. ['hand', 'hand', 'kick'].
export function matchCombo(chain) {
  for (const c of BY_LENGTH) {
    if (chain.length < c.seq.length) continue;
    const tail = chain.slice(chain.length - c.seq.length);
    if (tail.every((k, i) => k === c.seq[i])) return c;
  }
  return null;
}

export function pushChain(chain, kind) {
  return [...chain, kind].slice(-COMBO_MAX_LEN);
}

// Damage scaling: every hit already taken in the current combo removes 10%, floor 40%.
export function comboDamageScale(hitsAlreadyTaken) {
  return Math.max(0.4, 1 - 0.1 * Math.max(0, hitsAlreadyTaken));
}

// Juggle limit: after this many hits in the air the victim drops out of the combo.
export const JUGGLE_MAX_AIR_HITS = 3;
