// ---------- Guard meter, parry and block frame data ----------
// Pure tuning + pure helpers: no fighter state is stored here.

export const GUARD_MAX = 100;
export const GUARD_REGEN_DELAY = 1.1;  // s after the last blocked hit before regen starts
export const GUARD_REGEN_RATE = 24;    // guard points per second
export const GUARD_CRUSH_STUN = 0.9;   // s of stun when the meter hits zero
export const PARRY_WINDOW = 0.11;      // block pressed this recently before the hit = parry
export const PARRY_STUN = 0.55;        // attacker stun after being parried
export const FATALITY_MOTION_WINDOW = 0.35; // ↓ released at most this long before →+W

// How much guard a blocked move eats.
export function guardDamage(mv) {
  // jab ≈ 12, haymaker ≈ 27: a full Q-Q-Q string eats about half the meter
  return Math.round(mv.dmg * 1.4 + (mv.guardBreak ? 12 : 2));
}

// Defender block stun (cannot attack, stays in guard).
export function blockStun(mv) {
  return mv.blockStun != null ? mv.blockStun : 0.10 + mv.dmg * 0.007;
}

// Extra recovery for the attacker when the move is blocked: heavy moves are punishable.
export function blockRecovery(mv) {
  if (mv.blockRecovery != null) return mv.blockRecovery;
  if (mv.dmg >= 15) return 0.18;
  if (mv.dmg >= 11) return 0.09;
  return 0.02;
}

export function regenGuard(guard, regenDelayLeft, dt) {
  if (regenDelayLeft > 0) return guard;
  return Math.min(GUARD_MAX, guard + GUARD_REGEN_RATE * dt);
}
