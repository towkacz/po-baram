// ---------- Voice chat over the existing PeerJS link (no backend) ----------
// ONE two-way media call per room. The host dials the guest as soon as the data link is up,
// the guest answers. Both sides always send a track: a silent stub until the mic is on, then the
// processed mic track, swapped with RTCRtpSender.replaceTrack() — no redial, no renegotiation.
// (The old scheme with two one-way calls broke on many browsers: receive-only answers often never
// negotiated the return direction, so only one player could be heard.)

import { createMicChain } from '../audio/micchain.js';

const SPEAK_THRESHOLD = 0.035; // remote RMS level that counts as "talking"
const SPEAK_HOLD_MS = 450;
const REDIAL_MAX = 3;
const REDIAL_DELAY_MS = 1500;

// Speech-tuned Opus: low bitrate + in-band FEC survives packet loss far better than
// the browser default (~32-40 kbps, no FEC).
const VOICE_BITRATE = 24000;       // bps, super-wideband speech
const VOICE_JITTER_MS = 100;       // receiver jitter buffer target
const OPUS_FMTP = {
  minptime: 10,
  useinbandfec: 1,                 // forward error correction for lost packets
  usedtx: 1,                       // don't send packets during silence (the stub costs ~nothing)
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

function audioSender(call) {
  const pc = call && call.peerConnection;
  if (!pc) return null;
  const senders = pc.getSenders();
  return senders.find(s => s.track && s.track.kind === 'audio') || senders[0] || null;
}

// Hard cap on the sender, in case the remote browser ignores the fmtp hint.
function capSender(call, tries = 0) {
  const sender = audioSender(call);
  if (!sender) {
    if (tries < 20) setTimeout(() => capSender(call, tries + 1), 150);
    return;
  }
  try {
    const prm = sender.getParameters();
    if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
    prm.encodings[0].maxBitrate = VOICE_BITRATE;
    prm.encodings[0].priority = 'high';
    prm.encodings[0].networkPriority = 'high';
    sender.setParameters(prm).catch(() => {});
  } catch (e) {}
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
  call: null,            // the single two-way media call
  callState: 'none',     // 'none' | 'connecting' | 'connected' | 'failed'
  redials: 0,
  redialTimer: 0,
  rawStream: null,       // microphone as captured (stopped on leave)
  chain: null,           // processing chain from ../audio/micchain.js
  micOn: false,
  requesting: false,
  error: '',
  remoteLive: false,
  remoteSpeaking: false,
  localSpeaking: false
};

// Mixer values pushed in from the settings panel.
const mix = { voiceVol: 1, outMuted: false, micGain: 1, gate: 0.025 };

let hooks = {
  getRemoteId: () => null,
  getRole: () => 'guest',
  isConnected: null,
  onChange: () => {},
  onRemoteSpeaking: () => {},
  onLocalSpeaking: () => {}
};

let ctx = null;          // shared AudioContext: silent stub, mic chain, remote level meter
let stubTrack = null;
let audioEl = null;
let levelSource = null;
let levelAnalyser = null;
let levelTimer = 0;
let lastLoudAt = 0;
let statPrev = null;     // { pc, t, sent, recv } for kbps deltas

export function setupVoice(h) {
  hooks = { ...hooks, ...h };
}

function isLinkUp() {
  return hooks.isConnected ? !!hooks.isConnected() : !!hooks.getRemoteId();
}

export function getVoiceState() {
  return {
    hasMic: !!state.chain,
    micOn: state.micOn,
    requesting: state.requesting,
    error: state.error,
    remoteLive: state.remoteLive,
    remoteSpeaking: state.remoteSpeaking,
    localSpeaking: state.localSpeaking,
    callState: state.callState
  };
}

function changed() {
  try { hooks.onChange(getVoiceState()); } catch (e) {}
}

function getCtx() {
  if (ctx) return ctx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  try { ctx = new Ctx(); } catch (e) { ctx = null; }
  return ctx;
}

function resumeCtx() {
  const c = getCtx();
  if (c && c.state === 'suspended') c.resume().catch(() => {});
  return c;
}

// Silent track sent while the mic is off: keeps the call two-way from the first second.
function getStubTrack() {
  if (stubTrack && stubTrack.readyState === 'live') return stubTrack;
  const c = getCtx();
  if (c) {
    try {
      stubTrack = c.createMediaStreamDestination().stream.getAudioTracks()[0] || null;
    } catch (e) { stubTrack = null; }
  }
  return stubTrack;
}

function micTrack() {
  return state.chain && state.chain.stream ? (state.chain.stream.getAudioTracks()[0] || null) : null;
}

function currentTrack() {
  return (state.micOn && micTrack()) || getStubTrack();
}

function outgoingStream() {
  const t = currentTrack();
  return t ? new MediaStream([t]) : new MediaStream();
}

// Put the right track (mic or stub) on the live call's sender.
function applyTrack(tries = 0) {
  const call = state.call;
  if (!call) return; // picked up by outgoingStream() when the call starts
  const sender = audioSender(call);
  const t = currentTrack();
  if (!sender || !t) {
    if (tries < 20) setTimeout(() => { if (state.call === call) applyTrack(tries + 1); }, 150);
    return;
  }
  if (sender.track === t) return;
  sender.replaceTrack(t).then(() => capSender(call)).catch(() => {});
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
  applyOutput();
  return audioEl;
}

function resumeVoicePlayback() {
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  if (audioEl && audioEl.srcObject && audioEl.paused) {
    const pr = audioEl.play();
    if (pr && pr.catch) pr.catch(() => {});
  }
}

function applyOutput() {
  if (!audioEl) return;
  audioEl.muted = mix.outMuted;
  audioEl.volume = Math.min(1, Math.max(0, mix.voiceVol));
}

export function setVoiceOutputMuted(m) {
  mix.outMuted = !!m;
  ensureAudioEl();
  applyOutput();
}

export function setVoiceVolume(v) {
  mix.voiceVol = v;
  ensureAudioEl();
  applyOutput();
}

export function setMicGain(v) {
  mix.micGain = v;
  if (state.chain) { try { state.chain.setGain(v); } catch (e) {} }
}

export function setGateThreshold(v) {
  mix.gate = v; // the chain reads it through getGate()
}

// Live microphone level (RMS, 0..~0.5) for the settings meter.
export function getMicLevel() {
  if (!state.chain) return 0;
  try { return state.chain.getLevel() || 0; } catch (e) { return 0; }
}

// ---------- Call lifecycle ----------

// Register the incoming-call handler on a freshly created Peer.
export function attachVoicePeer(p) {
  state.peer = p;
  p.on('call', call => {
    if (state.peer !== p) { try { call.close(); } catch (e) {} return; }
    const remoteId = hooks.getRemoteId();
    if (remoteId && call.peer !== remoteId) { try { call.close(); } catch (e) {} return; }
    closeCall(); // a fresh dial from the host replaces whatever was there
    call.answer(outgoingStream(), SDP_OPTS);
    bindCall(call);
  });
}

function placeCall() {
  const remoteId = hooks.getRemoteId();
  if (!state.peer || !remoteId || !isLinkUp()) return;
  closeCall();
  let call = null;
  try { call = state.peer.call(remoteId, outgoingStream(), SDP_OPTS); } catch (e) { call = null; }
  if (!call) { scheduleRedial(); return; }
  bindCall(call);
}

function bindCall(call) {
  state.call = call;
  state.callState = 'connecting';
  changed();

  call.on('stream', stream => {
    if (state.call !== call) return;
    state.callState = 'connected';
    state.redials = 0;
    tuneReceivers(call);
    playRemote(stream);
  });
  const drop = (failed) => {
    if (state.call !== call) return;
    state.call = null;
    state.callState = failed ? 'failed' : 'none';
    stopRemote();
    scheduleRedial();
  };
  call.on('close', () => drop(false));
  call.on('error', () => drop(true));

  capSender(call);
  applyTrack();
  watchIce(call);
}

function watchIce(call, tries = 0) {
  const pc = call.peerConnection;
  if (!pc) {
    if (tries < 20) setTimeout(() => { if (state.call === call) watchIce(call, tries + 1); }, 150);
    return;
  }
  pc.addEventListener('iceconnectionstatechange', () => {
    if (state.call !== call) return;
    const s = pc.iceConnectionState;
    if (s === 'connected' || s === 'completed') {
      if (state.callState !== 'connected') { state.callState = 'connected'; state.redials = 0; changed(); }
    } else if (s === 'failed') {
      state.callState = 'failed';
      changed();
      try { call.close(); } catch (e) {} // 'close' → drop → redial
    }
  });
}

// Only the host redials, so the two sides never race each other with crossing calls.
function scheduleRedial() {
  clearTimeout(state.redialTimer);
  state.redialTimer = 0;
  if (hooks.getRole() !== 'host' || !state.peer || !isLinkUp()) { changed(); return; }
  if (state.redials >= REDIAL_MAX) { state.callState = 'failed'; changed(); return; }
  state.redials++;
  state.redialTimer = setTimeout(() => {
    state.redialTimer = 0;
    if (!state.call && isLinkUp()) placeCall();
  }, REDIAL_DELAY_MS);
  changed();
}

function closeCall() {
  clearTimeout(state.redialTimer);
  state.redialTimer = 0;
  const call = state.call;
  state.call = null;
  if (call) { try { call.close(); } catch (e) {} }
  statPrev = null;
}

// ---------- Remote audio ----------

function playRemote(stream) {
  const el = ensureAudioEl();
  el.srcObject = stream;
  const pr = el.play();
  if (pr && pr.catch) pr.catch(() => {}); // started on the next gesture by ensureAudioEl's listener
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
  const c = getCtx();
  if (!c) return;
  try {
    levelSource = c.createMediaStreamSource(stream);
    levelAnalyser = c.createAnalyser();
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

// ---------- Microphone ----------

async function acquireMic(c) {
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
      // Browser AGC fights the chain's leveler and pumps game noise up between words, so it stays off.
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 },
      video: false
    });
    state.chain = createMicChain(state.rawStream, {
      ctx: c,
      getGate: () => mix.gate,
      getGain: () => mix.micGain,
      onSpeaking: v => {
        if (state.localSpeaking === v) return;
        state.localSpeaking = v;
        try { hooks.onLocalSpeaking(v); } catch (e) {}
        changed();
      }
    });
    state.micOn = true;
    try { state.chain.setEnabled(true); } catch (e) {}
    return true;
  } catch (e) {
    state.error = (e && e.name === 'NotAllowedError')
      ? 'Доступ к микрофону запрещён — разреши его в настройках сайта'
      : 'Микрофон не найден или занят';
    if (state.rawStream) state.rawStream.getTracks().forEach(t => { try { t.stop(); } catch (er) {} });
    state.rawStream = null;
    state.chain = null;
    return false;
  } finally {
    state.requesting = false;
    changed();
  }
}

// Mic button: first press asks for the mic and starts sending; later presses mute/unmute.
export async function toggleMic() {
  // Synchronously inside the click: create/resume the context before any await,
  // otherwise Safari/iOS keeps it suspended and only silence goes out.
  const c = resumeCtx();
  ensureAudioEl();
  resumeVoicePlayback();
  if (state.requesting) return;
  if (!state.chain) {
    const ok = await acquireMic(c);
    if (ok) applyTrack();
    return;
  }
  state.micOn = !state.micOn;
  try { state.chain.setEnabled(state.micOn); } catch (e) {}
  applyTrack(); // muted → silent stub goes out (and with DTX almost no packets)
  changed();
}

// Data channel opened: the host dials right away, the guest waits for the call.
export function voiceOnConnected() {
  getStubTrack();
  state.redials = 0;
  if (hooks.getRole() === 'host') placeCall();
}

// Data channel lost: drop the call but keep the mic so a reconnect resumes voice.
export function voiceOnDisconnected() {
  closeCall();
  state.callState = 'none';
  state.redials = 0;
  stopRemote();
}

// Leaving the room: release the microphone completely.
export function stopVoiceChat() {
  voiceOnDisconnected();
  if (state.chain) { try { state.chain.destroy(); } catch (e) {} }
  state.chain = null;
  if (state.rawStream) state.rawStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
  state.rawStream = null;
  state.micOn = false;
  state.error = '';
  if (state.localSpeaking) {
    state.localSpeaking = false;
    try { hooks.onLocalSpeaking(false); } catch (e) {}
  }
  state.peer = null;
  changed();
}

// ---------- Diagnostics ----------

export async function getVoiceLinkStats() {
  const call = state.call;
  const pc = call && call.peerConnection;
  const sender = audioSender(call);
  const mt = micTrack();
  const base = {
    callState: state.callState,
    ice: pc ? pc.iceConnectionState : 'none',
    sendKbps: 0,
    recvKbps: 0,
    sending: !!(state.micOn && mt && sender && sender.track === mt),
    micOn: state.micOn
  };
  if (!pc) { statPrev = null; return base; }
  try {
    const rep = await pc.getStats();
    let sent = 0, recv = 0, t = performance.now();
    rep.forEach(r => {
      if (r.kind !== 'audio' && r.mediaType !== 'audio') return;
      if (r.type === 'outbound-rtp') sent += r.bytesSent || 0;
      else if (r.type === 'inbound-rtp') recv += r.bytesReceived || 0;
    });
    if (statPrev && statPrev.pc === pc && t > statPrev.t) {
      const sec = (t - statPrev.t) / 1000;
      base.sendKbps = Math.max(0, +((sent - statPrev.sent) * 8 / sec / 1000).toFixed(1));
      base.recvKbps = Math.max(0, +((recv - statPrev.recv) * 8 / sec / 1000).toFixed(1));
    }
    statPrev = { pc, t, sent, recv };
  } catch (e) {}
  return base;
}
