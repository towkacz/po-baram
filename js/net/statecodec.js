// ---------- Compact fighter-state codec for netplay ----------
// packF() objects carry ~37 named fields with float values. Sent 30x/s that is ~200+ kbps.
// Here each field becomes a quantized integer in a fixed position, and between keyframes only
// changed positions are sent. The data channel is reliable+ordered, so deltas never arrive out of order.

// [key, scale]: numbers are sent as Math.round(value * scale); scale 0 = send as is (strings, null).
const FIELDS = [
  ['x', 1000], ['y', 1000], ['vx', 100], ['vy', 100], ['fc', 1], ['hp', 10], ['mhp', 1], ['w', 1],
  ['st', 0], ['mv', 0], ['mt', 1000], ['cr', 1], ['gr', 1], ['bl', 1], ['sl', 1], ['dt', 1000],
  ['ct', 100], ['tt', 100], ['sn', 100], ['hz', 0], ['ck', 1], ['cd', 100], ['jp', 1000], ['lt', 1000],
  ['as', 100], ['wa', 1000], ['la', 1000], ['ta', 1000], ['lb', 0], ['gd', 1], ['cn', 0], ['cnt', 100]
];
const INDEX = Object.fromEntries(FIELDS.map(([k], i) => [k, i]));
const KEYFRAME_EVERY = 20; // full snapshot ~1.5 times per second at 30 Hz

function quantize(obj) {
  const arr = new Array(FIELDS.length);
  for (let i = 0; i < FIELDS.length; i++) {
    const [k, sc] = FIELDS[i];
    const v = obj[k];
    arr[i] = (sc && typeof v === 'number') ? Math.round(v * sc) : (v === undefined ? null : v);
  }
  return arr;
}

function extras(obj) {
  let ex = null;
  for (const k in obj) {
    if (!(k in INDEX)) { if (!ex) ex = {}; ex[k] = obj[k]; }
  }
  return ex;
}

export function createStateEncoder() {
  const last = {};
  let n = 0;
  return {
    // Returns a wire packet for one fighter slot ('p1' | 'p2').
    encode(slot, obj) {
      const q = quantize(obj);
      const ex = extras(obj);
      const prev = last[slot];
      last[slot] = q;
      if (!prev || n % KEYFRAME_EVERY === 0) return ex ? [0, q, ex] : [0, q];
      const d = [];
      for (let i = 0; i < q.length; i++) if (q[i] !== prev[i]) d.push(i, q[i]);
      return ex ? [1, d, ex] : [1, d];
    },
    tick() { n++; },
    reset() { delete last.p1; delete last.p2; n = 0; }
  };
}

export function createStateDecoder() {
  const last = {};
  return {
    // Returns a packF-shaped object, or null until the first keyframe arrives.
    decode(slot, pkt) {
      if (!Array.isArray(pkt)) return pkt || null; // old uncompressed format
      const [kind, body, ex] = pkt;
      let q;
      if (kind === 0) q = body.slice();
      else {
        if (!last[slot]) return null;
        q = last[slot].slice();
        for (let i = 0; i + 1 < body.length; i += 2) q[body[i]] = body[i + 1];
      }
      last[slot] = q;
      const obj = ex ? { ...ex } : {};
      for (let i = 0; i < FIELDS.length; i++) {
        const [k, sc] = FIELDS[i];
        const v = q[i];
        obj[k] = (sc && typeof v === 'number') ? v / sc : v;
      }
      return obj;
    },
    reset() { delete last.p1; delete last.p2; }
  };
}
