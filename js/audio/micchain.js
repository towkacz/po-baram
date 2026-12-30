// ---------- Microphone processing chain with an adaptive noise gate ----------
// source -> highpass -> lowpass -> gain -> compressor -> gate -> MediaStreamDestination
// The gate level is measured AFTER the gain, and the threshold follows the noise floor,
// so quiet microphones (browser AGC is off) still open the gate on speech.

export const GATE_PARAMS = {
  pollMs: 30,
  windowMs: 3000,        // noise-floor window
  floorPercentile: 0.1,  // 10th percentile of recent RMS = noise floor
  floorFactor: 2.2,      // open when RMS > floor * 2.2
  voiceFactor: 3,        // "looks like voice" when RMS > floor * 3
  absMin: 0.004,         // never open below this RMS
  holdMs: 350,
  relaxMs: 4000,         // voice seen but manual threshold never crossed for this long -> ignore manual threshold
  attackS: 0.010 / 3,    // setTargetAtTime constants (~3 tau to settle)
  releaseS: 0.120 / 3,
  warmupFloor: 0.002,
  warmupSamples: 15
};

export function createGateState() {
  return { samples: [], loudAt: -Infinity, voiceLikeAt: -Infinity, crossedManualAt: -Infinity, open: false, floor: GATE_PARAMS.warmupFloor, threshold: 0 };
}

// Pure gate decision. Mutates and returns `state`; `state.open` is the result.
export function gateDecision(state, rms, nowMs, manualGate, P = GATE_PARAMS) {
  const s = state.samples;
  s.push([nowMs, rms]);
  while (s.length && nowMs - s[0][0] > P.windowMs) s.shift();

  if (s.length < P.warmupSamples) {
    state.floor = P.warmupFloor;
  } else {
    const sorted = s.map(x => x[1]).sort((a, b) => a - b);
    state.floor = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * P.floorPercentile))];
  }
  const adaptive = state.floor * P.floorFactor;
  const manual = Math.max(0, manualGate || 0);

  if (rms > state.floor * P.voiceFactor && rms > P.absMin) state.voiceLikeAt = nowMs;
  if (manual > 0 && rms > manual) state.crossedManualAt = nowMs;

  // Manual slider is only a lower bound; if voice keeps showing up but never reaches it, stop using it.
  const relax = manual > 0
    && nowMs - state.voiceLikeAt < P.relaxMs
    && nowMs - state.crossedManualAt > P.relaxMs;
  const threshold = Math.max(P.absMin, adaptive, relax ? 0 : manual);
  state.threshold = threshold;

  if (rms > threshold) state.loudAt = nowMs;
  state.open = nowMs - state.loudAt < P.holdMs;
  return state;
}

export function createMicChain(rawStream, { ctx, getGate = () => 0, getGain = () => 1, onSpeaking = () => {} } = {}) {
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  const P = GATE_PARAMS;

  const src = ctx.createMediaStreamSource(rawStream);
  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass'; hp.frequency.value = 100; hp.Q.value = 0.7;
  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass'; lp.frequency.value = 7800; lp.Q.value = 0.7;
  const gain = ctx.createGain();
  gain.gain.value = clampGain(getGain());
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -26; comp.knee.value = 10; comp.ratio.value = 4;
  comp.attack.value = 0.005; comp.release.value = 0.2;
  const gate = ctx.createGain();
  gate.gain.value = 0;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  const dest = ctx.createMediaStreamDestination();

  src.connect(hp).connect(lp).connect(gain);
  gain.connect(analyser);                 // level after gain, before gate
  gain.connect(comp).connect(gate).connect(dest);

  const stream = dest.stream;
  stream.getAudioTracks().forEach(t => { try { t.contentHint = 'speech'; } catch (e) {} });

  const st = createGateState();
  const buf = new Uint8Array(analyser.fftSize);
  let level = 0;
  let enabled = true;
  let speaking = false;
  let gateOpen = false;
  let destroyed = false;

  function setSpeaking(v) {
    if (speaking === v) return;
    speaking = v;
    try { onSpeaking(v); } catch (e) {}
  }

  function setGate(open, instant = false) {
    if (gateOpen === open && !instant) return;
    gateOpen = open;
    const now = ctx.currentTime;
    try {
      gate.gain.cancelScheduledValues(now);
      if (instant) gate.gain.setValueAtTime(open ? 1 : 0, now);
      else gate.gain.setTargetAtTime(open ? 1 : 0, now, open ? P.attackS : P.releaseS);
    } catch (e) {}
  }

  const timer = setInterval(() => {
    if (destroyed) return;
    analyser.getByteTimeDomainData(buf);
    let sum = 0;
    for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
    level = Math.sqrt(sum / buf.length);
    gateDecision(st, level, performance.now(), getGate(), P);
    const open = enabled && st.open;
    setGate(open);
    setSpeaking(open);
  }, P.pollMs);

  function clampGain(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(2, Math.max(0, n)) : 1;
  }

  return {
    stream,
    setGain(v) {
      try { gain.gain.setTargetAtTime(clampGain(v), ctx.currentTime, 0.05); } catch (e) {}
    },
    getLevel() { return level; },
    getThreshold() { return st.threshold; },
    setEnabled(on) {
      enabled = !!on;
      if (!enabled) { setGate(false, true); setSpeaking(false); }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      clearInterval(timer);
      [src, hp, lp, gain, comp, gate, analyser].forEach(n => { try { n.disconnect(); } catch (e) {} });
      stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      setSpeaking(false);
    }
  };
}
