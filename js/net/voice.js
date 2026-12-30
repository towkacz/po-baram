// ---------- Voice chat over the existing PeerJS link (no backend) ----------
// Each side that turns its mic on places a one-way media call to the other side;
// incoming calls are answered receive-only. Two one-way calls = full duplex, and
// no renegotiation is needed when one player enables the mic later than the other.

const SPEAK_THRESHOLD = 0.035; // RMS level that counts as "talking"
const SPEAK_HOLD_MS = 450;

const state = {
  peer: null,
  localStream: null,
  outCall: null,
  inCall: null,
  micOn: false,      // mic stream acquired and track enabled
  requesting: false,
  error: '',
  remoteLive: false, // receiving remote audio
  remoteSpeaking: false
};

let hooks = { getRemoteId: () => null, onChange: () => {}, onRemoteSpeaking: () => {} };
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
    remoteSpeaking: state.remoteSpeaking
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

export function setVoiceOutputMuted(m) {
  ensureAudioEl().muted = !!m;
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
      playRemote(stream);
    });
    const drop = () => {
      if (state.inCall !== call) return;
      state.inCall = null;
      stopRemote();
    };
    call.on('close', drop);
    call.on('error', drop);
    call.answer(); // receive-only: our own mic goes out on our own outgoing call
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
  const call = state.peer.call(remoteId, state.localStream);
  if (!call) return;
  state.outCall = call;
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
    state.localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
    state.micOn = true;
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
  if (!state.localStream) {
    const ok = await acquireMic();
    if (ok) callRemote();
    return;
  }
  state.micOn = !state.micOn;
  state.localStream.getAudioTracks().forEach(t => { t.enabled = state.micOn; });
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
  if (state.localStream) {
    state.localStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
    state.localStream = null;
  }
  state.micOn = false;
  state.error = '';
  state.peer = null;
  changed();
}
