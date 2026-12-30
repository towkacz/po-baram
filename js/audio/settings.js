// ---------- User mixer settings (persisted in localStorage) ----------
const KEY = 'pobaram.mixer.v2'; // v2: old saved gate (0.025) was too high for quiet mics

export const MIXER_DEFAULTS = {
  music: 0.6,   // 0..1   music (YouTube + built-in synth)
  sfx: 0.8,     // 0..1   hits, yells, UI sounds
  voice: 1.0,   // 0..1   friend's voice
  mic: 1.0,     // 0..2   my microphone gain
  gate: 0.008,  // 0..0.15 manual lower bound for the adaptive mic gate (RMS)
  ytMusic: 1    // 1 = music from YouTube, 0 = built-in synth (no traffic)
};

const LIMITS = { music: [0, 1], sfx: [0, 1], voice: [0, 1], mic: [0, 2], gate: [0, 0.15], ytMusic: [0, 1] };

const values = { ...MIXER_DEFAULTS };
const listeners = new Set();

try {
  const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
  if (saved && typeof saved === 'object') {
    for (const k of Object.keys(MIXER_DEFAULTS)) {
      const v = Number(saved[k]);
      if (Number.isFinite(v)) values[k] = clamp(k, v);
    }
  }
} catch (e) {}

function clamp(k, v) {
  const [lo, hi] = LIMITS[k];
  return Math.min(hi, Math.max(lo, v));
}

export function getMixer() {
  return { ...values };
}

export function setMixer(k, v) {
  if (!(k in values)) return;
  values[k] = clamp(k, Number(v));
  try { localStorage.setItem(KEY, JSON.stringify(values)); } catch (e) {}
  listeners.forEach(fn => { try { fn(getMixer(), k); } catch (e) {} });
}

export function resetMixer() {
  for (const k of Object.keys(MIXER_DEFAULTS)) values[k] = MIXER_DEFAULTS[k];
  try { localStorage.setItem(KEY, JSON.stringify(values)); } catch (e) {}
  listeners.forEach(fn => { try { fn(getMixer(), null); } catch (e) {} });
}

export function onMixerChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
