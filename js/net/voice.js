// ---------- Voice chat over the existing PeerJS link (no backend) ----------
// Each side that turns its mic on places a one-way media call to the other side;
// incoming calls are answered receive-only. Two one-way calls = full duplex, and
// no renegotiation is needed when one player enables the mic later than the other.

const SPEAK_THRESHOLD = 0.035; // RMS level that counts as "talking"
const SPEAK_HOLD_MS = 450;

// Speech-tuned Opus: low bitrate + in-band FEC survives packet loss far better than
// the browser default (~32-40 kbps, no FEC), which is what made the voice choppy.
// 24 kbps: with FEC on, 16 kbps left too little for the voice itself once game noise leaked in.
const VOICE_BITRATE = 24000;       // bps, super-wideband speech
const VOICE_JITTER_MS = 100;       // receiver jitter buffer target
const OPUS_FMTP = {
  minptime: 10,
  useinbandfec: 1,                 // forward error correction for lost packets
  usedtx: 1,                       // don't send packets during silence
  stereo: 0,
  'sprop-stereo': 0,
  maxaveragebitrate: VOICE_BITRATE,
  maxplaybackrate: 24000,
  'sprop-maxcapturerate': 24000
};

// Rewrite the Opus fmtp line in both offer and answer, so each side asks the other to send lean audio.
function tuneOpusSdp(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!m) return sdp;
  const pt = m[1];
  const fmtpRe = new RegExp(`a=fmtp:${pt} ([^\r\n]*)`);
  const params = {};
  const cur = sdp.match(fmtpRe);
  if (cur) cur[1].split(';').forEach(kv => { const [k, v] = kv.trim().split('='); if (k) params[k] = v; });
  Object.assign(params, OPUS_FMTP);
  const line = `a=fmtp:${pt} ` + Object.entries(params).map(([k, v]) => `${k}=${v}`).join(';');
  if (cur) return sdp.replace(fmtpRe, line);
  return sdp.replace(m[0], `${m[0]}\r\n${line}`);
}

const SDP_OPTS = { sdpTransform: tuneOpusSdp };

// Hard cap on the sender, in case the remote browser ignores the fmtp hint.
function capSender(call, tries = 0) {
  const pc = call && call.peerConnection;
  const senders = pc ? pc.getSenders().filter(x => x.track && x.track.kind === 'audio') : [];
  if (!senders.length) {
    if (tries < 20) setTimeout(() => capSender(call, tries + 1), 150);
    return;
  }
  senders.forEach(sender => {
    try {
      const prm = sender.getParameters();
      if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
      prm.encodings[0].maxBitrate = VOICE_BITRATE;
      prm.encodings[0].priority = 'high';
      prm.encodings[0].networkPriority = 'high';
      sender.setParameters(prm).catch(() => {});
    } catch (e) {}
  });
}

function tuneReceivers(call) {
  const pc = call && call.peerConnection;
  if (!pc) return;
  pc.getReceivers().forEach(r => {
    try {
      if ('jitterBufferTarget' in r) r.jitterBufferTarget = VOICE_JITTER_MS;
      else if ('playoutDelayHint' in r) r.playoutDelayHint = VOICE_JITTER_MS / 1000;
    } catch (e) {}
  });
}

const state = {
  peer: null,
  rawStream: null,   // microphone as captured (stopped on leave)
  localStream: null, // processed stream that is actually sent
  outCall: null,
  inCall: null,
  micOn: false,      // mic stream acquired and track enabled
  requesting: false,
  error: '',
  remoteLive: false, // receiving remote audio
  remoteSpeaking: false,
  localSpeaking: false
};

// Mixer values pushed in from the settings panel.
const mix = { voiceVol: 1, outMuted: false, micGain: 1, gate: 0.025 };

// Microphone processing graph: band-pass for speech, leveler, noise gate, gain.
let micCtx = null;
let micNodes = null;
let micLevel = 0;
let micTimer = 0;
let micLoudAt = 0;

let hooks = { getRemoteId: () => null, onChange: () => {}, onRemoteSpeaking: () => {}, onLocalSpeaking: () => {} };
let audioEl = null;
let levelCtx = null;
let levelAnalyser = null;
let levelSource = null;
let levelTimer = 0;
let lastLoudAt = 0;

export function setupVoice(h) {
  hooks = { ...hooks, ...h };
}

export function getVoiceState() {
  return {
    hasMic: !!state.localStream,
    micOn: state.micOn,
    requesting: state.requesting,
    error: state.error,
    remoteLive: state.remoteLive,
    remoteSpeaking: state.remoteSpeaking,
    localSpeaking: state.localSpeaking
  };
}

function changed() {
  try { hooks.onChange(getVoiceState()); } catch (e) {}
}

function ensureAudioEl() {
  if (audioEl) return audioEl;
  audioEl = document.createElement('audio');
  audioEl.autoplay = true;
  audioEl.setAttribute('playsinline', '');
  audioEl.style.display = 'none';
  document.body.appendChild(audioEl);
  // Autoplay policy: if remote audio arrived before any click/key, start it on the next gesture.
  const kick = () => resumeVoicePlayback();
  ['pointerdown', 'keydown', 'touchend'].forEach(ev => window.addEventListener(ev, kick, { capture: true, passive: true }));
  return audioEl;
}

function resumeVoicePlayback() {
  if (levelCtx && levelCtx.state === 'suspended') levelCtx.resume().catch(() => {});
  if (audioEl && audioEl.srcObject && audioEl.paused) {
    const pr = audioEl.play();
    if (pr && pr.catch) pr.catch(() => {});
  }
}

function applyOutput() {
  const el = ensureAudioEl();
  el.muted = mix.outMuted;
  el.volume = Math.min(1, Math.max(0, mix.voiceVol));
}

export function setVoiceOutputMuted(m) {
  mix.outMuted = !!m;
  applyOutput();
}

export function setVoiceVolume(v) {
  mix.voiceVol = v;
  applyOutput();
}

export function setMicGain(v) {
  mix.micGain = v;
  if (micNodes && micCtx) micNodes.gain.gain.setTargetAtTime(v, micCtx.currentTime, 0.05);
}

export function setGateThreshold(v) {
  mix.gate = v;
}

// Live microphone level (RMS, 0..~0.5) for the settings meter.
export function getMicLevel() {
  return micLevel;
}

function buildMicChain(raw) {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return raw;
  try {
    if (!micCtx) micCtx = new Ctx();
    if (micCtx.state === 'suspended') micCtx.resume().catch(() => {});
    const src = micCtx.createMediaStreamSource(raw);
    const hp = micCtx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 110; hp.Q.value = 0.7;   // rumble, bass from speakers
    const lp = micCtx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 7800; lp.Q.value = 0.7;   // cymbals, hiss
    const comp = micCtx.createDynamicsCompressor();                    // even out loud/quiet speech
    comp.threshold.value = -26; comp.knee.value = 10; comp.ratio.value = 4;
    comp.attack.value = 0.005; comp.release.value = 0.2;
    const gate = micCtx.createGain();
    gate.gain.value = 0;
    const gain = micCtx.createGain();
    gain.gain.value = mix.micGain;
    const analyser = micCtx.createAnalyser();
    analyser.fftSize = 512;
    const dest = micCtx.createMediaStreamDestination();
    src.connect(hp).connect(lp);
    lp.connect(analyser);
    lp.connect(comp).connect(gate).connect(gain).connect(dest);
    micNodes = { src, gate, gain, analyser, dest };

    // Noise gate: open fast on speech, hold, close softly. Leaked music/hits below the threshold never go out,
    // and with DTX a closed gate means almost no packets are sent at all.
    const buf = new Uint8Array(analyser.fftSize);
    let open = false;
    micTimer = setInterval(() => {
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      micLevel = Math.sqrt(sum / buf.length);
      const now = performance.now();
      if (micLevel > mix.gate) micLoudAt = now;
      const shouldOpen = state.micOn && now - micLoudAt < 320;
      if (shouldOpen !== open) {
        open = shouldOpen;
        gate.gain.setTargetAtTime(open ? 1 : 0, micCtx.currentTime, open ? 0.008 : 0.08);
      }
      if (state.localSpeaking !== open) {
        state.localSpeaking = open;
        try { hooks.onLocalSpeaking && hooks.onLocalSpeaking(open); } catch (e) {}
        changed();
      }
    }, 30);
    const out = dest.stream;
    out.getAudioTracks().forEach(t => { try { t.contentHint = 'speech'; } catch (e) {} });
    return out;
  } catch (e) {
    return raw;
  }
}

function destroyMicChain() {
  clearInterval(micTimer);
  micTimer = 0;
  if (micNodes) { try { micNodes.src.disconnect(); } catch (e) {} }
  micNodes = null;
  micLevel = 0;
  if (state.localSpeaking) {
    state.localSpeaking = false;
    try { hooks.onLocalSpeaking && hooks.onLocalSpeaking(false); } catch (e) {}
  }
}

// Register the incoming-call handler on a freshly created Peer.
export function attachVoicePeer(p) {
  state.peer = p;
  p.on('call', call => {
    if (state.peer !== p) { try { call.close(); } catch (e) {} return; }
    const remoteId = hooks.getRemoteId();
    if (remoteId && call.peer !== remoteId) { try { call.close(); } catch (e) {} return; }
    if (state.inCall) { try { state.inCall.close(); } catch (e) {} }
    state.inCall = call;
    call.on('stream', stream => {
      if (state.inCall !== call) return;
      tuneReceivers(call);
      playRemote(stream);
    });
    const drop = () => {
      if (state.inCall !== call) return;
      state.inCall = null;
      stopRemote();
    };
    call.on('close', drop);
    call.on('error', drop);
    call.answer(undefined, SDP_OPTS); // receive-only: our own mic goes out on our own outgoing call
  });
}

function playRemote(stream) {
  const el = ensureAudioEl();
  el.srcObject = stream;
  const pr = el.play();
  if (pr && pr.catch) pr.catch(() => {}); // autoplay is unlocked by the in-game gesture
  state.remoteLive = true;
  startLevelMeter(stream);
  changed();
}

function stopRemote() {
  if (audioEl) audioEl.srcObject = null;
  stopLevelMeter();
  state.remoteLive = false;
  setRemoteSpeaking(false);
  changed();
}

function setRemoteSpeaking(v) {
  if (state.remoteSpeaking === v) return;
  state.remoteSpeaking = v;
  try { hooks.onRemoteSpeaking(v); } catch (e) {}
  changed();
}

function startLevelMeter(stream) {
  stopLevelMeter();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return;
  try {
    if (!levelCtx) levelCtx = new Ctx();
    if (levelCtx.state === 'suspended') levelCtx.resume().catch(() => {});
    levelSource = levelCtx.createMediaStreamSource(stream);
    levelAnalyser = levelCtx.createAnalyser();
    levelAnalyser.fftSize = 512;
    levelSource.connect(levelAnalyser); // analysis only, not routed to speakers
    const buf = new Uint8Array(levelAnalyser.fftSize);
    levelTimer = setInterval(() => {
      if (!levelAnalyser) return;
      levelAnalyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      if (rms > SPEAK_THRESHOLD) lastLoudAt = now;
      setRemoteSpeaking(now - lastLoudAt < SPEAK_HOLD_MS);
    }, 90);
  } catch (e) {}
}

function stopLevelMeter() {
  clearInterval(levelTimer);
  levelTimer = 0;
  try { if (levelSource) levelSource.disconnect(); } catch (e) {}
  levelSource = null;
  levelAnalyser = null;
}

function callRemote() {
  const remoteId = hooks.getRemoteId();
  if (!state.peer || !state.localStream || !remoteId) return;
  if (state.outCall) { try { state.outCall.close(); } catch (e) {} }
  const call = state.peer.call(remoteId, state.localStream, SDP_OPTS);
  if (!call) return;
  state.outCall = call;
  capSender(call);
  const drop = () => { if (state.outCall === call) state.outCall = null; };
  call.on('close', drop);
  call.on('error', drop);
}

async function acquireMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.error = 'Браузер не даёт доступ к микрофону (нужен HTTPS)';
    changed();
    return false;
  }
  state.requesting = true;
  state.error = '';
  changed();
  try {
    state.rawStream = await navigator.mediaDevices.getUserMedia({
      // Browser AGC fights our own leveler and pumps game noise up between words, so it stays off.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 },
      video: false
    });
    state.micOn = true;
    state.localStream = buildMicChain(state.rawStream);
    return true;
  } catch (e) {
    state.error = (e && e.name === 'NotAllowedError')
      ? 'Доступ к микрофону запрещён — разреши его в настройках сайта'
      : 'Микрофон не найден или занят';
    return false;
  } finally {
    state.requesting = false;
    changed();
  }
}

// Mic button: first press asks for the mic and starts sending; later presses mute/unmute.
export async function toggleMic() {
  if (state.requesting) return;
  ensureAudioEl();
  resumeVoicePlayback();
  if (micCtx && micCtx.state === 'suspended') micCtx.resume().catch(() => {});
  if (!state.localStream) {
    const ok = await acquireMic();
    if (ok) callRemote();
    return;
  }
  state.micOn = !state.micOn;
  state.localStream.getAudioTracks().forEach(t => { t.enabled = state.micOn; });
  if (micNodes && micCtx && !state.micOn) micNodes.gate.gain.setTargetAtTime(0, micCtx.currentTime, 0.02);
  changed();
}

// Data channel opened: if the mic is already on, start sending right away.
export function voiceOnConnected() {
  if (state.localStream) callRemote();
}

// Data channel lost: drop calls but keep the mic so a reconnect resumes voice.
export function voiceOnDisconnected() {
  if (state.outCall) { try { state.outCall.close(); } catch (e) {} state.outCall = null; }
  if (state.inCall) { try { state.inCall.close(); } catch (e) {} state.inCall = null; }
  stopRemote();
}

// Leaving the room: release the microphone completely.
export function stopVoiceChat() {
  voiceOnDisconnected();
  destroyMicChain();
  [state.rawStream, state.localStream].forEach(st => {
    if (st) st.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  });
  state.rawStream = null;
  state.localStream = null;
  state.micOn = false;
  state.error = '';
  state.peer = null;
  changed();
}
