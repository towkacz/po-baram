import * as THREE from 'three';
import { STAGE_MIN_X, STAGE_MAX_X, GRAVITY, JUMP_VEL, MAX_HP, ROUND_TIME, DAMAGE_SCALE } from './data/constants.js';
import { MOVES, FATALITY_POOL, FATALITIES, FATALITY_BY_MOVE, pickNextFatality } from './data/moves.js';
import { ROSTER, getCharDef, DRUNK_YELLS, PAIN_SHOUTS } from './data/roster.js';
import { LOCATIONS } from './data/locations.js';
import { COMBO_WINDOW, COMBO_LINK, matchCombo, pushChain, comboDamageScale, JUGGLE_MAX_AIR_HITS } from './combat/combos.js';
import { GUARD_MAX, GUARD_REGEN_DELAY, GUARD_CRUSH_STUN, PARRY_WINDOW, PARRY_STUN, FATALITY_MOTION_WINDOW, guardDamage, blockStun, blockRecovery, regenGuard } from './combat/guard.js';
import { setupVoice, attachVoicePeer, toggleMic, voiceOnConnected, voiceOnDisconnected, stopVoiceChat, setVoiceOutputMuted, getVoiceState, setVoiceVolume, setMicGain, setGateThreshold, getMicLevel, getVoiceLinkStats } from './net/voice.js';
import { getMixer, setMixer, resetMixer, onMixerChange } from './audio/settings.js';
import { createStateEncoder, createStateDecoder } from './net/statecodec.js';
import { setupChat, setChatEnabled, chatReceive, openChat, isChatOpen } from './net/chat.js';
import { isTelegram, initTelegram, getTelegramStartRoom, hasTelegramDeepLink, telegramInviteUrl, shareToTelegram, shareToTelegramFromWeb, haptic, setTelegramBack, setTelegramCloseConfirm } from './platform/telegram.js';

const $ = id => document.getElementById(id);

function hash(a, b) {
  let h = (a * 73856093) ^ (b * 19349663);
  h = (h ^ (h >>> 13)) * 1274126177;
  return (h ^ (h >>> 16)) >>> 0;
}

// ---------- Web Audio API + YouTube Menu & Fight Tracks + Rich Fight SFX ----------
const MENU_YT_ID = 'EAwWPadFsOA';   // Mortal Kombat Theme (стартовая музыка)
const FIGHT_YT_ID = '-HnaSObWgGQ';  // ENZRO — Ты не бойся ночи, ведь я рядом
let actx = null;
let masterComp = null;
let sfxGain = null;
let musicGain = null;
let noiseBuf = null;
let metalDistCurve = null;
let softSatCurve = null;

let muted = false;
let musicMuted = false;
let musicDucked = false;
let voiceSpeaking = false;
let voiceChatTalking = false; // friend is talking in voice chat
let localTalking = false;     // my mic gate is open
let musicMode = 'none'; // 'none' | 'metal' | 'fight'
let audioUnlocked = false;

function makeDistortionCurve(amount = 300) {
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    // Asymmetric high-gain tube clipping for gnarly hardcore metal harmonics
    const bias = x + 0.08;
    curve[i] = Math.tanh(bias * (amount / 28)) * 0.92;
  }
  return curve;
}

function initAudioGraph() {
  if (actx) return;
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    masterComp = actx.createDynamicsCompressor();
    masterComp.threshold.value = -12;
    masterComp.knee.value = 18;
    masterComp.ratio.value = 6;
    masterComp.attack.value = 0.003;
    masterComp.release.value = 0.14;
    masterComp.connect(actx.destination);

    sfxGain = actx.createGain();
    sfxGain.gain.value = 0.95;
    sfxGain.connect(masterComp);

    musicGain = actx.createGain();
    musicGain.gain.value = 0.42;
    musicGain.connect(masterComp);

    // Pre-generate 1.5s white noise buffer for drums, cymbals & impacts
    const len = Math.floor(actx.sampleRate * 1.5);
    noiseBuf = actx.createBuffer(1, len, actx.sampleRate);
    const ch = noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;

    metalDistCurve = makeDistortionCurve(340);
    softSatCurve = makeDistortionCurve(70);
  } catch (e) {}
}

function syncAudioGains() {
  const mx = getMixer();
  // Voice chat always wins: friend talking pushes music/hits far down, my own talking a bit (less leaks into the mic).
  const talkMus = voiceChatTalking ? 0.25 : (localTalking ? 0.55 : 1);
  const talkSfx = voiceChatTalking ? 0.45 : (localTalking ? 0.75 : 1);
  if (actx && sfxGain && musicGain) {
    const now = actx.currentTime;
    const sfxTarget = muted ? 0.0001 : Math.max(0.0001, 0.95 * mx.sfx * talkSfx);
    const musTarget = (muted || musicMuted) ? 0.0001 : Math.max(0.0001, (voiceSpeaking ? 0.09 : (musicDucked ? 0.14 : 0.42)) * mx.music * talkMus);
    try {
      sfxGain.gain.setTargetAtTime(sfxTarget, now, 0.03);
      musicGain.gain.setTargetAtTime(musTarget, now, 0.04);
    } catch (e) {}
  }
  if (ytPlayer && ytReady) {
    try {
      if (muted || musicMuted || (musicMode !== 'fight' && musicMode !== 'metal')) {
        ytPlayer.mute();
      } else {
        ytPlayer.unMute();
        ytPlayer.setVolume(ytVolume());
      }
    } catch (e) {}
  }
  updateMusicPill();
}

function ytVolume() {
  const talk = voiceChatTalking ? 0.25 : (localTalking ? 0.55 : 1);
  return Math.round((voiceSpeaking ? 16 : (musicDucked ? 22 : 74)) * getMixer().music * talk);
}

function ytEnabled() {
  return getMixer().ytMusic >= 0.5;
}

function unlockAudio() {
  initAudioGraph();
  if (typeof initVoices === 'function') initVoices();
  const tryPlayYt = () => {
    if (!muted && !musicMuted && (musicMode === 'metal' || musicMode === 'fight') && ytReady && !ytPlaying && !ytFailed) {
      playYtTrack(musicMode, false);
    }
  };
  if (!actx) { tryPlayYt(); return; }
  if (actx.state === 'suspended') {
    actx.resume().then(() => {
      audioUnlocked = true;
      syncAudioGains();
      tryPlayYt();
      if (musicMode === 'fight' && !ytPlaying && !fallbackTimer && ytFailed) startNightFallback();
      updateMusicPill();
    }).catch(() => {});
  } else if (actx.state === 'running') {
    audioUnlocked = true;
    tryPlayYt();
    updateMusicPill();
  }
}

// ---------- Hardcore Thrash Metal Sequencer (Plays on Game Load & Character Select) ----------
const MIDI_HZ = m => 440 * Math.pow(2, (m - 69) / 12);
let metalTimer = null;
let metalStep = 0;
let metalNextTime = 0;
const METAL_BPM = 168;
const METAL_STEP_DUR = 60 / METAL_BPM / 4; // 16th note (~0.0893s)

// 64-step (4-bar) Drop-D / D Phrygian evil hardcore metal riff:
// [midiNote | null, palmMuted (bool), accent (bool)]
const METAL_RIFF = [
  // Bar 1: Furious palm-muted gallop + evil Phrygian b2 (Eb) & tritone (Ab)
  [38, 1, 1], [38, 1, 0], [38, 1, 0], [38, 1, 0], [39, 0, 1], [38, 1, 0], [38, 1, 0], [38, 1, 0],
  [44, 0, 1], [43, 0, 1], [38, 1, 0], [38, 1, 0], [41, 0, 1], [39, 0, 1], [38, 1, 0], [37, 1, 0],
  // Bar 2: Crushing power-chord breakdown slams
  [38, 0, 1], null,       [38, 1, 0], [38, 1, 0], [39, 0, 1], null,       [38, 1, 0], [38, 1, 0],
  [44, 0, 1], null,       [43, 0, 1], [41, 0, 1], [39, 0, 1], [38, 1, 0], [39, 0, 1], [41, 0, 1],
  // Bar 3: Thrash assault (chugs under screaming lead)
  [38, 1, 1], [38, 1, 0], [38, 1, 0], [38, 1, 0], [43, 0, 1], [38, 1, 0], [38, 1, 0], [38, 1, 0],
  [45, 0, 1], [44, 0, 1], [43, 0, 1], [41, 0, 1], [39, 0, 1], [38, 1, 0], [38, 1, 0], [38, 1, 0],
  // Bar 4: Mosh-pit hardcore breakdown with dramatic rests
  [38, 0, 1], null,       null,       [38, 0, 1], null,       [38, 1, 0], [38, 1, 0], null,
  [39, 0, 1], null,       [44, 0, 1], null,       [43, 0, 1], [41, 0, 1], [39, 0, 1], [37, 0, 1]
];

// Screaming high-gain lead guitar shred (bars 3 & 4)
const METAL_LEAD = [
  null,null,null,null, null,null,null,null, null,null,null,null, null,null,null,null,
  null,null,null,null, null,null,null,null, null,null,null,null, 62,  63,  65,  68,
  74,  null,75,  74,   70,  null,69,  70,   74,  75,  77,  80,   79,  77,  75,  74,
  74,  null,null,75,   null,74,  null,null, 80,  null,79,  null, 75,  74,  69,  62
];

function playMetalGuitar(t, midi, dur, palmMuted, accent) {
  if (!actx || !musicGain) return;
  const f0 = MIDI_HZ(midi);
  const f5 = MIDI_HZ(midi + 7);
  const f8 = MIDI_HZ(midi + 12);

  const pre = actx.createGain();
  pre.gain.value = accent ? 0.85 : 0.62;

  const shaper = actx.createWaveShaper();
  shaper.curve = metalDistCurve;
  shaper.oversample = '2x';

  // Metal guitar cabinet EQ: low punch + scooped mids + crunchy cab roll-off
  const scoop = actx.createBiquadFilter();
  scoop.type = 'peaking';
  scoop.frequency.value = 640;
  scoop.Q.value = 1.2;
  scoop.gain.value = -7.5;

  const cab = actx.createBiquadFilter();
  cab.type = 'lowpass';
  cab.Q.value = palmMuted ? 2.6 : 1.3;
  cab.frequency.setValueAtTime(palmMuted ? 2100 : 3700, t);
  cab.frequency.exponentialRampToValueAtTime(palmMuted ? 520 : 2100, t + dur);

  const env = actx.createGain();
  const peak = (palmMuted ? 0.17 : 0.21) * (accent ? 1.15 : 0.88);
  env.gain.setValueAtTime(0.001, t);
  env.gain.linearRampToValueAtTime(peak, t + 0.006);
  env.gain.exponentialRampToValueAtTime(0.001, t + dur);

  pre.connect(shaper).connect(scoop).connect(cab).connect(env).connect(musicGain);

  // Double-tracked power chord oscillators
  const notes = [[f0, -6], [f0, 6], [f5, 3], [f8, -4]];
  for (const [freq, det] of notes) {
    const o = actx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(freq, t);
    o.detune.setValueAtTime(det, t);
    o.connect(pre);
    o.start(t);
    o.stop(t + dur + 0.015);
  }
}

function playMetalLead(t, midi, dur) {
  if (!actx || !musicGain) return;
  const f = MIDI_HZ(midi);
  const o1 = actx.createOscillator();
  const o2 = actx.createOscillator();
  const lfo = actx.createOscillator();
  const lfoG = actx.createGain();
  o1.type = 'sawtooth'; o1.frequency.setValueAtTime(f, t);
  o2.type = 'square'; o2.frequency.setValueAtTime(f, t); o2.detune.value = 9;
  lfo.frequency.value = 7.5;
  lfoG.gain.value = 14;
  lfo.connect(lfoG).connect(o1.detune);

  const shaper = actx.createWaveShaper();
  shaper.curve = metalDistCurve;
  const bp = actx.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 1950;
  bp.Q.value = 0.85;

  const g = actx.createGain();
  g.gain.setValueAtTime(0.001, t);
  g.gain.linearRampToValueAtTime(0.11, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);

  o1.connect(shaper); o2.connect(shaper);
  shaper.connect(bp).connect(g).connect(musicGain);
  o1.start(t); o2.start(t); lfo.start(t);
  o1.stop(t + dur + 0.02); o2.stop(t + dur + 0.02); lfo.stop(t + dur + 0.02);
}

function playMetalBass(t, midi, dur) {
  if (!actx || !musicGain) return;
  const o = actx.createOscillator();
  o.type = 'sawtooth';
  o.frequency.setValueAtTime(MIDI_HZ(midi - 12), t);
  const lp = actx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 260;
  const g = actx.createGain();
  g.gain.setValueAtTime(0.001, t);
  g.gain.linearRampToValueAtTime(0.24, t + 0.008);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(lp).connect(g).connect(musicGain);
  o.start(t); o.stop(t + dur + 0.01);
}

function playMetalKick(t, vol = 0.34) {
  if (!actx || !musicGain) return;
  // Sub punch
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(155, t);
  o.frequency.exponentialRampToValueAtTime(38, t + 0.085);
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
  o.connect(g).connect(musicGain);
  o.start(t); o.stop(t + 0.12);
  // Metal clicky beater transient
  if (noiseBuf) {
    const src = actx.createBufferSource();
    src.buffer = noiseBuf;
    const bp = actx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 3400; bp.Q.value = 1.8;
    const cg = actx.createGain();
    cg.gain.setValueAtTime(vol * 0.45, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.022);
    src.connect(bp).connect(cg).connect(musicGain);
    src.start(t, Math.random() * 0.4, 0.03);
  }
}

function playMetalSnare(t, vol = 0.28) {
  if (!actx || !musicGain) return;
  const o = actx.createOscillator();
  const og = actx.createGain();
  o.type = 'triangle';
  o.frequency.setValueAtTime(215, t);
  o.frequency.exponentialRampToValueAtTime(110, t + 0.08);
  og.gain.setValueAtTime(vol * 0.75, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.10);
  o.connect(og).connect(musicGain);
  o.start(t); o.stop(t + 0.11);

  if (noiseBuf) {
    const src = actx.createBufferSource();
    src.buffer = noiseBuf;
    const hp = actx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 1400;
    const ng = actx.createGain();
    ng.gain.setValueAtTime(vol, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
    src.connect(hp).connect(ng).connect(musicGain);
    src.start(t, Math.random() * 0.5, 0.16);
  }
}

function playMetalCymbal(t, dur = 0.22, vol = 0.11, freq = 6200) {
  if (!actx || !musicGain || !noiseBuf) return;
  const src = actx.createBufferSource();
  src.buffer = noiseBuf;
  const hp = actx.createBiquadFilter();
  hp.type = 'highpass'; hp.frequency.value = freq;
  const g = actx.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(hp).connect(g).connect(musicGain);
  src.start(t, Math.random() * 0.5, dur + 0.02);
}

function scheduleMetalStep(step, t) {
  const s = step % 64;
  const inBar = s % 16;
  const bar = Math.floor(s / 16);

  const gNote = METAL_RIFF[s];
  if (gNote) {
    const [midi, pm, acc] = gNote;
    const dur = pm ? METAL_STEP_DUR * 0.85 : METAL_STEP_DUR * 2.1;
    playMetalGuitar(t, midi, dur, !!pm, !!acc);
    playMetalBass(t, midi, dur * 1.15);
  }

  const lNote = METAL_LEAD[s];
  if (lNote) {
    playMetalLead(t, lNote, METAL_STEP_DUR * 1.9);
  }

  // Aggressive hardcore double-kick patterns!
  const isBreakdown = bar === 3;
  const kickHit = isBreakdown
    ? (inBar === 0 || inBar === 3 || inBar === 5 || inBar === 6 || inBar === 8 || inBar === 10 || inBar === 12 || inBar === 14 || inBar === 15)
    : (inBar === 0 || inBar === 1 || inBar === 2 || inBar === 6 || inBar === 8 || inBar === 9 || inBar === 10 || inBar === 14);
  if (kickHit) playMetalKick(t, inBar % 4 === 0 ? 0.35 : 0.27);

  // Brutal snare on beats 2 & 4 (plus fill at end of bar 4)
  if (inBar === 4 || inBar === 12 || (bar === 3 && (inBar === 13 || inBar === 15))) {
    playMetalSnare(t, inBar === 4 || inBar === 12 ? 0.30 : 0.20);
  }

  // Crash cymbal on bar starts & breakdown accents; gritty ride/hat on 8ths
  if (inBar === 0 || (isBreakdown && (inBar === 3 || inBar === 8 || inBar === 10))) {
    playMetalCymbal(t, 0.42, 0.14, 5200);
  } else if (inBar % 2 === 0) {
    playMetalCymbal(t, 0.08, 0.07, 7800);
  }
}

function startMetalLoop() {
  // Replaced heavy real-time Web Audio metal synth with YouTube track EAwWPadFsOA (zero CPU freezes!)
  playYtTrack('metal', false);
}

function stopMetalLoop() {
  if (metalTimer) { clearInterval(metalTimer); metalTimer = null; }
}

// ---------- YouTube Dual-Track Player (Menu: EAwWPadFsOA · Fight: -HnaSObWgGQ) + Fallback ----------
let ytPlayer = null;
let ytReady = false;
let ytPlaying = false;
let ytFailed = false;
let ytWatchdog = null;
let ytApiLoaded = false;
let ytCurrentVideoId = MENU_YT_ID;

function getYtIdForMode(mode) {
  return mode === 'metal' ? MENU_YT_ID : FIGHT_YT_ID;
}

function playYtTrack(mode, restartTrack = false) {
  if (!ytEnabled() || !ytPlayer || !ytReady || ytFailed || muted || musicMuted) return false;
  if (mode !== 'metal' && mode !== 'fight') return false;
  const targetId = getYtIdForMode(mode);
  try {
    ytPlayer.unMute();
    ytPlayer.setVolume(ytVolume());
    if (ytCurrentVideoId !== targetId) {
      ytCurrentVideoId = targetId;
      ytPlayer.loadVideoById({ videoId: targetId, startSeconds: 0, suggestedQuality: 'tiny' });
    } else {
      if (restartTrack) ytPlayer.seekTo(0, true);
      ytPlayer.playVideo();
    }
    return true;
  } catch (e) {
    return false;
  }
}

// The music player is invisible, so ask YouTube for the smallest stream to leave bandwidth for voice and netplay.
// YouTube may ignore the hint (the API marks it deprecated); the tiny player size keeps it low anyway.
function forceYtLowQuality() {
  if (!ytPlayer) return;
  try { if (typeof ytPlayer.setPlaybackQuality === 'function') ytPlayer.setPlaybackQuality('tiny'); } catch (e) {}
  try { if (typeof ytPlayer.setPlaybackQualityRange === 'function') ytPlayer.setPlaybackQualityRange('tiny', 'small'); } catch (e) {}
}

function loadYouTubeAPI() {
  if (ytApiLoaded) return;
  ytApiLoaded = true;
  window.onYouTubeIframeAPIReady = () => {
    try {
      const originParam = (location.protocol === 'http:' || location.protocol === 'https:') ? location.origin : undefined;
      ytCurrentVideoId = getYtIdForMode(musicMode === 'fight' ? 'fight' : 'metal');
      ytPlayer = new window.YT.Player('ytAudioHost', {
        width: '240',
        height: '135',
        videoId: ytCurrentVideoId,
        playerVars: {
          autoplay: 0,
          controls: 0,
          disablekb: 1,
          fs: 0,
          iv_load_policy: 3,
          modestbranding: 1,
          playsinline: 1,
          rel: 0,
          vq: 'tiny',          // lowest stream: video is hidden, only the audio matters
          loop: 1,
          playlist: ytCurrentVideoId,
          ...(originParam ? { origin: originParam } : {})
        },
        events: {
          onReady: () => {
            ytReady = true;
            forceYtLowQuality();
            try { ytPlayer.setVolume(ytVolume()); } catch (e) {}
            if ((musicMode === 'metal' || musicMode === 'fight') && !muted && !musicMuted) {
              playYtTrack(musicMode, false);
            }
            updateMusicPill();
          },
          onStateChange: (ev) => {
            const YT = window.YT;
            if (!YT) return;
            if (ev.data === YT.PlayerState.PLAYING) {
              forceYtLowQuality();
              ytPlaying = true;
              ytFailed = false;
              if (ytWatchdog) { clearTimeout(ytWatchdog); ytWatchdog = null; }
              stopNightFallback();
              if (musicMode !== 'fight' && musicMode !== 'metal') {
                try { ytPlayer.pauseVideo(); } catch (e) {}
                ytPlaying = false;
              } else {
                syncAudioGains();
              }
            } else if (ev.data === YT.PlayerState.ENDED) {
              if ((musicMode === 'fight' || musicMode === 'metal') && !muted && !musicMuted) {
                try { ytPlayer.seekTo(0, true); ytPlayer.playVideo(); } catch (e) {}
              } else {
                ytPlaying = false;
              }
            } else if (ev.data === YT.PlayerState.PAUSED) {
              ytPlaying = false;
            }
            updateMusicPill();
          },
          onError: () => {
            ytPlaying = false;
            if (ytWatchdog) { clearTimeout(ytWatchdog); ytWatchdog = null; }
            if (musicMode === 'fight') {
              ytFailed = true;
              startNightFallback();
            }
            updateMusicPill();
          }
        }
      });
    } catch (e) {
      ytFailed = true;
      if (musicMode === 'fight') startNightFallback();
    }
  };
  const tag = document.createElement('script');
  tag.src = 'https://www.youtube.com/iframe_api';
  tag.async = true;
  tag.onerror = () => {
    ytFailed = true;
    if (musicMode === 'fight') startNightFallback();
    updateMusicPill();
  };
  document.head.appendChild(tag);
}

// Atmospheric night deep-house fallback (auto-plays ONLY if YouTube is unavailable/blocked)
let fallbackTimer = null;
let fbStep = 0;
let fbNextTime = 0;
const FB_STEP_DUR = 60 / 120 / 4; // 120 BPM deep-house groove
const FB_CHORDS = [
  [57, 60, 64, 67], // Am7
  [53, 57, 60, 64], // Fmaj7
  [50, 53, 57, 60], // Dm7
  [52, 56, 59, 62]  // E7
];
const FB_BASS = [45, 41, 38, 40];
const FB_MEL = [
  76, null, 72, null, 71, null, 69, null, 72, null, 71, null, 69, null, 64, null,
  72, null, 69, null, 67, null, 65, null, 69, null, 67, null, 64, null, null, null,
  74, null, 72, null, 69, null, 65, null, 69, null, 72, null, 74, null, 72, null,
  71, null, 68, null, 64, null, 68, null, 71, null, 76, null, 74, null, 71, null
];

function scheduleNightFallbackStep(step, t) {
  if (!actx || !musicGain) return;
  const s = step % 64;
  const bar = Math.floor(s / 16);
  const inBar = s % 16;

  // Four-on-the-floor warm deep house kick
  if (inBar % 4 === 0) {
    const o = actx.createOscillator(), g = actx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(118, t);
    o.frequency.exponentialRampToValueAtTime(42, t + 0.12);
    g.gain.setValueAtTime(0.32, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    o.connect(g).connect(musicGain);
    o.start(t); o.stop(t + 0.19);
  }
  // Soft deep clap on beats 2 & 4 + crisp off-beat hat
  if (inBar === 4 || inBar === 12) playMetalSnare(t, 0.13);
  if (inBar % 4 === 2) playMetalCymbal(t, 0.06, 0.055, 8400);

  // Rolling deep house sub-bassline
  if (inBar === 0 || inBar === 3 || inBar === 6 || inBar === 10 || inBar === 14) {
    const o = actx.createOscillator(), lp = actx.createBiquadFilter(), g = actx.createGain();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(MIDI_HZ(FB_BASS[bar] - (inBar === 14 ? 2 : 0)), t);
    lp.type = 'lowpass'; lp.frequency.value = 320;
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.20, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + FB_STEP_DUR * 2.5);
    o.connect(lp).connect(g).connect(musicGain);
    o.start(t); o.stop(t + FB_STEP_DUR * 2.6);
  }

  // Warm lush night pad chords on bar start
  if (inBar === 0) {
    for (const m of FB_CHORDS[bar]) {
      const o = actx.createOscillator(), lp = actx.createBiquadFilter(), g = actx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(MIDI_HZ(m), t);
      lp.type = 'lowpass'; lp.frequency.value = 1100;
      g.gain.setValueAtTime(0.001, t);
      g.gain.linearRampToValueAtTime(0.055, t + 0.18);
      g.gain.exponentialRampToValueAtTime(0.001, t + FB_STEP_DUR * 15.5);
      o.connect(lp).connect(g).connect(musicGain);
      o.start(t); o.stop(t + FB_STEP_DUR * 16);
    }
  }

  // Emotive night-pop lead melody
  const mel = FB_MEL[s];
  if (mel) {
    const o = actx.createOscillator(), lp = actx.createBiquadFilter(), g = actx.createGain();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(MIDI_HZ(mel), t);
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1900, t);
    lp.frequency.exponentialRampToValueAtTime(650, t + FB_STEP_DUR * 2.2);
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.085, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + FB_STEP_DUR * 2.4);
    o.connect(lp).connect(g).connect(musicGain);
    o.start(t); o.stop(t + FB_STEP_DUR * 2.5);
  }
}

function startNightFallback() {
  if (fallbackTimer || !actx || actx.state !== 'running' || ytPlaying) return;
  fbStep = 0;
  fbNextTime = actx.currentTime + 0.05;
  fallbackTimer = setInterval(() => {
    if (!actx || actx.state !== 'running' || (musicMode !== 'fight' && musicMode !== 'metal') || ytPlaying) return;
    if (fbNextTime < actx.currentTime - 0.25) fbNextTime = actx.currentTime + 0.04;
    while (fbNextTime < actx.currentTime + 0.18) {
      if (!muted && !musicMuted) scheduleNightFallbackStep(fbStep, fbNextTime);
      fbNextTime += FB_STEP_DUR;
      fbStep = (fbStep + 1) % 64;
    }
  }, 40);
}

function stopNightFallback() {
  if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
}

function setMusicDucked(duck) {
  musicDucked = duck;
  syncAudioGains();
}

function setMusicMode(mode, restartTrack = false) {
  musicMode = mode;
  musicDucked = false;
  if (ytWatchdog) { clearTimeout(ytWatchdog); ytWatchdog = null; }

  if (mode === 'metal') {
    stopMetalLoop();
    stopNightFallback();
    if (!muted && !musicMuted) {
      if (ytEnabled()) playYtTrack('metal', restartTrack);
      else startNightFallback(); // built-in synth, zero traffic
    }
  } else if (mode === 'fight') {
    stopMetalLoop();
    if (!muted && !musicMuted && !ytEnabled()) {
      startNightFallback();
    } else if (!muted && !musicMuted) {
      const ok = playYtTrack('fight', restartTrack);
      if (ytFailed) {
        startNightFallback();
      } else if (ok || ytApiLoaded) {
        // If YouTube doesn't enter PLAYING within 2.8s (blocked/embed-restricted), auto-start night fallback
        ytWatchdog = setTimeout(() => {
          ytWatchdog = null;
          if (musicMode === 'fight' && !ytPlaying && !muted && !musicMuted) {
            startNightFallback();
            updateMusicPill();
          }
        }, 2800);
      }
    }
  } else {
    stopMetalLoop();
    stopNightFallback();
    if (ytPlayer && ytReady) {
      try { ytPlayer.pauseVideo(); } catch (e) {}
    }
    ytPlaying = false;
  }
  syncAudioGains();
}

function updateMusicPill() {
  const pill = $('musicPill');
  const btnM = $('btnMusic');
  if (!pill || !btnM) return;
  const off = muted || musicMuted;
  btnM.classList.toggle('muted-btn', off);
  btnM.textContent = off ? '🔇' : '🎵';
  pill.classList.toggle('muted', off);

  if (off) {
    pill.classList.remove('pulse');
    pill.textContent = '🔇 МУЗЫКА ВЫКЛ';
  } else if (!ytEnabled() && (musicMode === 'metal' || musicMode === 'fight')) {
    pill.classList.toggle('pulse', !fallbackTimer);
    pill.textContent = fallbackTimer ? '🎹 ВСТРОЕННАЯ МУЗЫКА' : '🎹 ВКЛЮЧИТЬ МУЗЫКУ';
  } else if (musicMode === 'metal') {
    pill.classList.toggle('pulse', !ytPlaying);
    pill.textContent = ytPlaying ? '🔥 MORTAL KOMBAT · ПО БАРАМ' : '🔥 ВКЛЮЧИТЬ МУЗЫКУ';
  } else if (musicMode === 'fight') {
    pill.classList.remove('pulse');
    pill.textContent = ytPlaying
      ? '🎵 ENZRO — Ты не бойся ночи'
      : '🎵 ENZRO — Ты не бойся ночи ♪';
  } else {
    pill.classList.remove('pulse');
    pill.textContent = '🎵 МУЗЫКА';
  }
}

// ---------- Rich Procedural Fight, Movement & UI SFX ----------
function playTone(f0, f1, dur, type = 'triangle', vol = 0.12, delay = 0) {
  if (muted || !actx || !sfxGain) return;
  try {
    const o = actx.createOscillator(), g = actx.createGain(), t = actx.currentTime + delay;
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1) o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(sfxGain);
    o.start(t);
    o.stop(t + dur + 0.01);
  } catch (e) {}
}

function playNoise(dur, vol = 0.14, freq = 600, filterType = 'bandpass', delay = 0) {
  if (muted || !actx || !sfxGain || !noiseBuf) return;
  try {
    const t = actx.currentTime + delay;
    const src = actx.createBufferSource();
    src.buffer = noiseBuf;
    const flt = actx.createBiquadFilter();
    flt.type = filterType;
    flt.frequency.value = freq;
    const g = actx.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(flt).connect(g).connect(sfxGain);
    src.start(t, Math.random() * 0.4, dur + 0.02);
  } catch (e) {}
}

// Dual-formant human vocal synthesizer (realistic sighs, gasps, grunts, ahhs, and pain groans!)
function playVocalFormant({ pitch = 135, pitchEnd = 95, dur = 0.22, f1Start = 680, f1End = 520, f2Start = 1220, f2End = 980, breath = 0.10, vol = 0.16, delay = 0, rasp = false }) {
  if (muted || !actx || !sfxGain) return;
  try {
    const t = actx.currentTime + delay;
    const o = actx.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(Math.max(45, pitch), t);
    o.frequency.exponentialRampToValueAtTime(Math.max(38, pitchEnd), t + dur);

    // Subtle human vocal cord tremor
    const lfo = actx.createOscillator();
    const lfoG = actx.createGain();
    lfo.frequency.value = rasp ? 24 : 9 + Math.random() * 5;
    lfoG.gain.value = rasp ? 16 : 6;
    lfo.connect(lfoG).connect(o.frequency);

    const srcNode = rasp && softSatCurve ? (() => {
      const sh = actx.createWaveShaper();
      sh.curve = softSatCurve;
      o.connect(sh);
      return sh;
    })() : o;

    const flt1 = actx.createBiquadFilter();
    flt1.type = 'bandpass'; flt1.Q.value = 4.2;
    flt1.frequency.setValueAtTime(f1Start, t);
    flt1.frequency.exponentialRampToValueAtTime(Math.max(120, f1End), t + dur);

    const flt2 = actx.createBiquadFilter();
    flt2.type = 'bandpass'; flt2.Q.value = 5.0;
    flt2.frequency.setValueAtTime(f2Start, t);
    flt2.frequency.exponentialRampToValueAtTime(Math.max(250, f2End), t + dur);

    const g1 = actx.createGain();
    g1.gain.setValueAtTime(0.001, t);
    g1.gain.linearRampToValueAtTime(vol, t + Math.min(0.03, dur * 0.2));
    g1.gain.exponentialRampToValueAtTime(0.001, t + dur);

    const g2 = actx.createGain();
    g2.gain.setValueAtTime(0.001, t);
    g2.gain.linearRampToValueAtTime(vol * 0.62, t + Math.min(0.03, dur * 0.2));
    g2.gain.exponentialRampToValueAtTime(0.001, t + dur);

    srcNode.connect(flt1).connect(g1).connect(sfxGain);
    srcNode.connect(flt2).connect(g2).connect(sfxGain);
    o.start(t); o.stop(t + dur + 0.02);
    lfo.start(t); lfo.stop(t + dur + 0.02);

    // Human lung exhale / gasp aspiration noise
    if (breath > 0 && noiseBuf) {
      const bSrc = actx.createBufferSource();
      bSrc.buffer = noiseBuf;
      const bFlt = actx.createBiquadFilter();
      bFlt.type = 'bandpass'; bFlt.Q.value = 1.6;
      bFlt.frequency.setValueAtTime((f1Start + f2Start) * 0.65, t);
      const bG = actx.createGain();
      bG.gain.setValueAtTime(0.001, t);
      bG.gain.linearRampToValueAtTime(breath, t + 0.02);
      bG.gain.exponentialRampToValueAtTime(0.001, t + dur * 1.15);
      bSrc.connect(bFlt).connect(bG).connect(sfxGain);
      bSrc.start(t, Math.random() * 0.4, dur * 1.2 + 0.03);
    }
  } catch (e) {}
}

const sfx = {
  uiClick: () => {
    playTone(520, 260, 0.055, 'square', 0.06);
    playNoise(0.03, 0.05, 2200, 'highpass');
  },
  charPick: (def) => {
    if (!def) return;
    if (def.id === 'itguy') {
      playNoise(0.025, 0.10, 3200, 'bandpass', 0.00);
      playNoise(0.025, 0.09, 3600, 'bandpass', 0.045);
      playNoise(0.03,  0.11, 2900, 'bandpass', 0.09);
    } else if (def.id === 'crypto') {
      playTone(1318, 1318, 0.16, 'sine', 0.11, 0.00);
      playTone(1760, 1760, 0.24, 'triangle', 0.11, 0.07);
    } else if (def.id === 'barista') {
      playNoise(0.18, 0.08, 4200, 'highpass', 0.00);
      playTone(940, 880, 0.06, 'triangle', 0.12, 0.08);
    } else if (def.id === 'glamour') {
      playNoise(0.03, 0.11, 2800, 'bandpass', 0.00);
      playTone(420, 980, 0.08, 'sine', 0.11, 0.06);
    } else {
      playNoise(0.12, 0.08, 2400, 'bandpass', 0.00);
      playTone(330, 328, 0.22, 'triangle', 0.08, 0.02);
      playTone(415, 413, 0.22, 'triangle', 0.07, 0.05);
      playTone(494, 492, 0.24, 'triangle', 0.07, 0.08);
    }
    sfx.yell(def.voicePitch, true);
  },
  fightStart: () => {
    playTone(110, 55, 0.45, 'sawtooth', 0.20, 0.00);
    playTone(165, 82, 0.42, 'sawtooth', 0.14, 0.00);
    playNoise(0.22, 0.22, 950, 'bandpass', 0.00);
    playTone(880, 845, 0.55, 'sine', 0.15, 0.06);
    playTone(1320, 1280, 0.40, 'triangle', 0.09, 0.06);
  },
  step: (charId) => {
    if (charId === 'glamour') {
      playNoise(0.025, 0.065, 3400, 'bandpass');
      playTone(1450, 900, 0.022, 'triangle', 0.04);
    } else {
      playNoise(0.04, 0.045, 420, 'lowpass');
    }
  },
  land: (pitch = 135, heavy = false) => {
    playTone(heavy ? 105 : 92, 34, heavy ? 0.16 : 0.11, 'sine', heavy ? 0.17 : 0.12);
    playNoise(heavy ? 0.12 : 0.08, heavy ? 0.13 : 0.09, 300, 'lowpass');
    // Subtle human landing exhale / grunt ("ххф!")
    playVocalFormant({
      pitch: pitch * 0.88, pitchEnd: pitch * 0.68,
      dur: heavy ? 0.16 : 0.10,
      f1Start: 430, f1End: 340, f2Start: 920, f2End: 740,
      breath: heavy ? 0.12 : 0.075, vol: heavy ? 0.11 : 0.07
    });
  },
  bodyThud: (pitch = 135) => {
    // Heavy body slamming onto Tbilisi stone tiles on knockdown/KO!
    playTone(85, 24, 0.24, 'sine', 0.25);
    playNoise(0.18, 0.22, 260, 'lowpass');
    playNoise(0.09, 0.14, 1400, 'bandpass', 0.01);
    playVocalFormant({
      pitch: pitch * 0.78, pitchEnd: pitch * 0.54,
      dur: 0.26, f1Start: 480, f1End: 340, f2Start: 940, f2End: 680,
      breath: 0.14, vol: 0.13, rasp: true
    });
  },
  whoosh: (kick = false, charId = '') => {
    if (charId === 'romantic' && !kick) {
      playNoise(0.14, 0.12, 2200, 'bandpass');
      playTone(260, 140, 0.09, 'triangle', 0.06);
    } else if (charId === 'glamour' && !kick) {
      playNoise(0.13, 0.13, 1250, 'bandpass');
      playTone(320, 150, 0.10, 'triangle', 0.07);
    } else {
      playNoise(kick ? 0.17 : 0.11, kick ? 0.14 : 0.10, kick ? 520 : 940, 'bandpass');
      playTone(kick ? 180 : 260, kick ? 75 : 120, kick ? 0.13 : 0.08, 'sine', 0.06);
    }
  },
  attackEffort: (pitch = 135, heavy = false) => {
    // Short sharp human exertion breath on strong swings ("ХЫА!" / "ХА!")
    playVocalFormant({
      pitch: pitch * (heavy ? 1.18 : 1.05),
      pitchEnd: pitch * (heavy ? 0.85 : 0.92),
      dur: heavy ? 0.16 : 0.10,
      f1Start: 760, f1End: 560, f2Start: 1380, f2End: 1080,
      breath: heavy ? 0.11 : 0.07, vol: heavy ? 0.12 : 0.075
    });
  },
  boneCrunch: (severe = false) => {
    // Visceral multi-snap bone / cartilage crunch + wet impact crack!
    const snaps = severe ? [0.00, 0.017, 0.036, 0.062] : [0.00, 0.020, 0.044];
    const freqs = [1850, 3100, 2400, 4150];
    snaps.forEach((d, idx) => {
      playNoise(0.026, (severe ? 0.24 : 0.17) * (1 - idx * 0.12), freqs[idx % freqs.length], 'bandpass', d);
      playTone(freqs[idx % freqs.length] * 0.42, 160, 0.03, 'sawtooth', severe ? 0.11 : 0.075, d);
    });
    // Wet fleshy crunch body underneath
    playNoise(0.09, severe ? 0.22 : 0.15, 680, 'bandpass', 0.012);
  },
  painGrunt: (pitch = 135, heavy = false, zone = 'head', isKO = false) => {
    // Rich varied physical human pain groans, moans, gasps & wheezes
    if (isKO) {
      playVocalFormant({
        pitch: pitch * 1.15, pitchEnd: pitch * 0.52, dur: 0.64,
        f1Start: 760, f1End: 340, f2Start: 1320, f2End: 680,
        breath: 0.18, vol: 0.22, delay: 0.03, rasp: true
      });
      return;
    }
    const v = Math.floor(Math.random() * 6);
    if (zone === 'body') {
      // Wind-knocked gut groans ("УУФФ!" / "ЫЫГХ!" / "КХ-АА!")
      const presets = [
        { p0: 0.92, p1: 0.60, dur: 0.28, f1: [440, 300], f2: [880, 600], rasp: heavy },
        { p0: 0.84, p1: 0.54, dur: 0.34, f1: [520, 330], f2: [940, 650], rasp: true },
        { p0: 1.02, p1: 0.68, dur: 0.22, f1: [480, 350], f2: [990, 720], rasp: false }
      ];
      const pr = presets[v % presets.length];
      playVocalFormant({
        pitch: pitch * pr.p0, pitchEnd: pitch * pr.p1, dur: heavy ? pr.dur + 0.08 : pr.dur * 0.78,
        f1Start: pr.f1[0], f1End: pr.f1[1], f2Start: pr.f2[0], f2End: pr.f2[1],
        breath: heavy ? 0.18 : 0.13, vol: heavy ? 0.18 : 0.13, delay: 0.02, rasp: pr.rasp
      });
    } else if (heavy) {
      // Heavy painful groans & wails ("АААГХ!" / "ОООХ!" / "УУУАХ!" / "ЭЭЭХ!")
      const presets = [
        { p0: 1.32, p1: 0.68, dur: 0.38, f1: [840, 460], f2: [1460, 920] },
        { p0: 1.18, p1: 0.62, dur: 0.44, f1: [680, 390], f2: [1180, 780] },
        { p0: 1.40, p1: 0.82, dur: 0.32, f1: [920, 560], f2: [1620, 1080] }
      ];
      const pr = presets[v % presets.length];
      playVocalFormant({
        pitch: pitch * (pr.p0 + Math.random() * 0.10), pitchEnd: pitch * pr.p1,
        dur: pr.dur + Math.random() * 0.07,
        f1Start: pr.f1[0], f1End: pr.f1[1], f2Start: pr.f2[0], f2End: pr.f2[1],
        breath: 0.15, vol: 0.20, delay: 0.02, rasp: true
      });
    } else {
      // Quick sharp wince / moan ("АХ!" / "ОЙ!" / "ЫХ!" / "УХ!")
      const presets = [
        { p0: 1.26, p1: 0.86, f1: [800, 490], f2: [1380, 900] },
        { p0: 1.10, p1: 0.76, f1: [620, 420], f2: [1120, 820] },
        { p0: 1.34, p1: 0.96, f1: [880, 580], f2: [1520, 1040] },
        { p0: 0.96, p1: 0.68, f1: [500, 360], f2: [960, 720] }
      ];
      const pr = presets[v % presets.length];
      playVocalFormant({
        pitch: pitch * pr.p0, pitchEnd: pitch * pr.p1,
        dur: 0.15 + Math.random() * 0.07,
        f1Start: pr.f1[0], f1End: pr.f1[1], f2Start: pr.f2[0], f2End: pr.f2[1],
        breath: 0.11, vol: 0.14, delay: 0.02, rasp: v % 3 === 0
      });
    }
  },
  hit: (heavy, charId = '', crunch = false) => {
    playNoise(heavy ? 0.19 : 0.10, heavy ? 0.30 : 0.19, heavy ? 420 : 760, 'bandpass');
    playNoise(heavy ? 0.09 : 0.05, heavy ? 0.22 : 0.14, 2400, 'highpass');
    playTone(heavy ? 138 : 195, 34, heavy ? 0.25 : 0.13, 'sawtooth', heavy ? 0.22 : 0.14);
    playTone(heavy ? 90 : 120, 30, heavy ? 0.22 : 0.11, 'sine', heavy ? 0.24 : 0.15);
    if (crunch) sfx.boneCrunch(heavy);
    if (charId === 'glamour') playTone(680, 320, 0.07, 'square', 0.07);
    else if (charId === 'romantic') playNoise(0.11, 0.12, 3100, 'bandpass', 0.02);
    else if (charId === 'crypto') playTone(1580, 1180, 0.08, 'triangle', 0.06); // gold chain jingle on hit!
  },
  parry: () => {
    playTone(1320, 1760, 0.10, 'triangle', 0.11);
    playTone(880, 1320, 0.16, 'sine', 0.08, 0.03);
    playNoise(0.05, 0.08, 4200, 'highpass');
  },
  headCrack: () => {
    playTone(140, 55, 0.12, 'square', 0.12);
    playNoise(0.09, 0.16, 900, 'lowpass');
  },
  block: (guardBreak = false) => {
    playTone(guardBreak ? 310 : 480, guardBreak ? 95 : 210, guardBreak ? 0.18 : 0.08, 'square', guardBreak ? 0.14 : 0.09);
    playTone(150, 75, 0.07, 'triangle', 0.10);
    playNoise(guardBreak ? 0.14 : 0.06, guardBreak ? 0.18 : 0.10, 1750, 'bandpass');
  },
  jump: (pitch = 135) => {
    // Dynamic springy takeoff whoosh + human exertion breath ("ХП! / УП!")
    playTone(155, 360, 0.13, 'sine', 0.08);
    playNoise(0.08, 0.07, 680, 'bandpass');
    playVocalFormant({
      pitch: pitch * 0.96, pitchEnd: pitch * 1.24,
      dur: 0.10, f1Start: 500, f1End: 660, f2Start: 1020, f2End: 1260,
      breath: 0.09, vol: 0.09
    });
  },
  courage: () => {
    playTone(220, 440, 0.28, 'triangle', 0.10, 0.04);
    playTone(330, 660, 0.30, 'sine', 0.09, 0.09);
  },
  round: () => {
    playTone(110, 52, 0.22, 'triangle', 0.18, 0.00);
    playTone(330, 330, 0.24, 'sawtooth', 0.08, 0.04);
    playTone(440, 440, 0.28, 'sawtooth', 0.09, 0.10);
  },
  bell: () => {
    playTone(880, 860, 0.48, 'sine', 0.15);
    playTone(1320, 1300, 0.38, 'triangle', 0.09);
    playTone(1760, 1740, 0.24, 'sine', 0.05);
  },
  yell: (basePitch = 130, short = false) => {
    if (muted || !actx || !sfxGain) return;
    try {
      const t0 = actx.currentTime;
      const syllables = short ? 2 : (3 + Math.floor(Math.random() * 2));
      let cur = t0;
      for (let i = 0; i < syllables; i++) {
        const dur = (short ? 0.10 : 0.14) + Math.random() * (short ? 0.06 : 0.13);
        const o = actx.createOscillator();
        const lfo = actx.createOscillator();
        const lfoGain = actx.createGain();
        const flt = actx.createBiquadFilter();
        const g = actx.createGain();

        o.type = 'sawtooth';
        const pStart = basePitch * (0.85 + Math.random() * 0.45);
        const pEnd = pStart * (0.72 + Math.random() * 0.55);
        o.frequency.setValueAtTime(pStart, cur);
        o.frequency.linearRampToValueAtTime(pEnd, cur + dur);

        lfo.frequency.value = 11 + Math.random() * 8;
        lfoGain.gain.value = 12;
        lfo.connect(lfoGain).connect(o.frequency);

        flt.type = 'bandpass';
        flt.Q.value = 3.2;
        const formants = [480, 680, 920, 1250];
        flt.frequency.setValueAtTime(formants[i % formants.length] + Math.random() * 140, cur);
        flt.frequency.linearRampToValueAtTime(formants[(i + 1) % formants.length], cur + dur);

        g.gain.setValueAtTime(0.001, cur);
        g.gain.linearRampToValueAtTime(short ? 0.12 : 0.16, cur + 0.025);
        g.gain.exponentialRampToValueAtTime(0.001, cur + dur);

        o.connect(flt).connect(g).connect(sfxGain);
        o.start(cur); o.stop(cur + dur + 0.01);
        lfo.start(cur); lfo.stop(cur + dur + 0.01);
        cur += dur * 0.88 + 0.025;
      }
      if (!short && Math.random() < 0.55) {
        const ht = cur + 0.04;
        const ho = actx.createOscillator(), hg = actx.createGain();
        ho.type = 'triangle';
        ho.frequency.setValueAtTime(basePitch * 1.4, ht);
        ho.frequency.exponentialRampToValueAtTime(basePitch * 2.8, ht + 0.07);
        hg.gain.setValueAtTime(0.12, ht);
        hg.gain.exponentialRampToValueAtTime(0.001, ht + 0.09);
        ho.connect(hg).connect(sfxGain);
        ho.start(ht); ho.stop(ht + 0.1);
      }
    } catch (e) {}
  },
  ko: (pitch = 135) => {
    sfx.boneCrunch(true);
    sfx.painGrunt(pitch, true, 'head', true);
    playNoise(0.32, 0.30, 320, 'bandpass', 0.00);
    playTone(155, 26, 0.65, 'sawtooth', 0.22, 0.00);
    playTone(95, 24, 0.72, 'sine', 0.26, 0.00);
    playTone(2480, 2120, 0.16, 'sine', 0.07, 0.05);
    playTone(720, 708, 0.45, 'sine', 0.14, 0.14);
    playTone(720, 708, 0.45, 'sine', 0.14, 0.34);
    playTone(720, 702, 0.65, 'sine', 0.15, 0.54);
  },
  victory: () => {
    const notes = [[262, 0.00], [330, 0.11], [392, 0.22], [523, 0.34]];
    for (const [f, d] of notes) {
      playTone(f, f * 1.005, 0.32, 'sawtooth', 0.09, d);
      playTone(f * 0.5, f * 0.5, 0.34, 'triangle', 0.11, d);
    }
  },
  defeat: () => {
    playTone(294, 277, 0.26, 'sawtooth', 0.11, 0.00);
    playTone(277, 262, 0.26, 'sawtooth', 0.11, 0.28);
    playTone(262, 247, 0.26, 'sawtooth', 0.11, 0.56);
    playTone(247, 196, 0.65, 'sawtooth', 0.12, 0.84);
  },
  scooterBell: () => {
    playTone(2350, 2320, 0.16, 'sine', 0.045, 0.00);
    playTone(2350, 2320, 0.22, 'sine', 0.045, 0.14);
  },
  woltHorn: () => {
    playTone(460, 455, 0.09, 'sawtooth', 0.035, 0.00);
    playTone(580, 575, 0.09, 'sawtooth', 0.035, 0.12);
  },
  dogBark: () => {
    playVocalFormant({ pitch: 380, pitchEnd: 240, dur: 0.09, f1Start: 880, f1End: 520, f2Start: 1650, f2End: 1100, breath: 0.04, vol: 0.055, delay: 0.00 });
    playVocalFormant({ pitch: 410, pitchEnd: 260, dur: 0.09, f1Start: 920, f1End: 540, f2Start: 1700, f2End: 1150, breath: 0.04, vol: 0.050, delay: 0.14 });
  },
  catMeow: () => {
    playVocalFormant({ pitch: 620, pitchEnd: 780, dur: 0.13, f1Start: 950, f1End: 1450, f2Start: 2250, f2End: 2800, breath: 0.03, vol: 0.045, delay: 0.00 });
    playVocalFormant({ pitch: 760, pitchEnd: 520, dur: 0.16, f1Start: 1400, f1End: 820, f2Start: 2700, f2End: 1850, breath: 0.03, vol: 0.040, delay: 0.11 });
  },
  // ---------- MK-Style Signature Fatality SFX ----------
  fatalityStart: () => {
    // Deep dramatic MK gong + sub-bass drop + tension chord
    playTone(110, 32, 0.72, 'sawtooth', 0.22, 0.00);
    playTone(55, 24, 0.85, 'sine', 0.26, 0.00);
    playTone(220, 440, 0.22, 'triangle', 0.12, 0.02);
    playTone(311, 293, 0.42, 'sawtooth', 0.10, 0.05);
    playNoise(0.28, 0.22, 520, 'bandpass', 0.00);
  },
  fatalityShriek: (pitch = 200) => {
    // Wild high-pitched handbag-tornado shriek + whipping air gusts!
    playVocalFormant({ pitch: pitch * 1.85, pitchEnd: pitch * 2.55, dur: 0.42, f1Start: 980, f1End: 1350, f2Start: 2250, f2End: 2850, breath: 0.18, vol: 0.22, delay: 0.00, rasp: true });
    playVocalFormant({ pitch: pitch * 2.35, pitchEnd: pitch * 1.75, dur: 0.46, f1Start: 1280, f1End: 920, f2Start: 2650, f2End: 2050, breath: 0.18, vol: 0.20, delay: 0.36, rasp: true });
    for (let i = 0; i < 4; i++) {
      playNoise(0.14, 0.16, 1500 + i * 250, 'bandpass', 0.10 + i * 0.20);
      playTone(460, 210, 0.13, 'triangle', 0.09, 0.10 + i * 0.20);
    }
  },
  fatalityBoomerang: () => {
    // Pulsing cyber-boomerang glasses whirr!
    for (let i = 0; i < 6; i++) {
      playTone(580 + (i % 2) * 280, 920 - (i % 2) * 220, 0.13, 'sine', 0.09, i * 0.15);
      playNoise(0.09, 0.10, 2400, 'bandpass', i * 0.15);
    }
  },
  fatalityBelly: () => {
    // Earth-shaking seismic belly impact + golden Bitcoin coin cascade!
    playTone(95, 22, 0.65, 'sine', 0.30, 0.00);
    playTone(135, 28, 0.50, 'sawtooth', 0.22, 0.00);
    playNoise(0.32, 0.28, 280, 'lowpass', 0.00);
    for (let i = 0; i < 7; i++) {
      playTone(1760 + i * 190, 1580 + i * 140, 0.12, 'triangle', 0.06, 0.06 + i * 0.05);
    }
  },
  fatalitySpirits: () => {
    // Haunting Japanese pentatonic shrine chimes + spectral ghostly wail!
    const notes = [523, 659, 784, 1046, 1318, 987];
    notes.forEach((f, i) => {
      playTone(f, f * 1.03, 0.42, 'sine', 0.08, i * 0.11);
      playTone(f * 2, f * 1.98, 0.26, 'triangle', 0.04, i * 0.11 + 0.02);
    });
    playVocalFormant({ pitch: 310, pitchEnd: 480, dur: 0.55, f1Start: 520, f1End: 920, f2Start: 1200, f2End: 2100, breath: 0.22, vol: 0.14, delay: 0.08 });
  },
  fatalityBoom: () => {
    // Thunderous flower-bouquet grenade detonation!
    playTone(125, 20, 0.85, 'sawtooth', 0.28, 0.00);
    playTone(82, 18, 0.92, 'sine', 0.32, 0.00);
    playNoise(0.62, 0.36, 360, 'lowpass', 0.00);
    playNoise(0.28, 0.24, 1900, 'bandpass', 0.02);
  },
  fatalityFart: () => {
    // EARTH-SHAKING LOUD SUB-BASS CLUB FART ("PRRRRRR-BRRRRR-PFFFT!")
    if (muted || !actx || !sfxGain) return;
    try {
      const t0 = actx.currentTime;
      const dur = 0.96;

      // Primary sputtering sub-bass sawtooth + square pair
      const o1 = actx.createOscillator();
      const o2 = actx.createOscillator();
      o1.type = 'sawtooth';
      o2.type = 'square';
      o1.frequency.setValueAtTime(76, t0);
      o1.frequency.exponentialRampToValueAtTime(52, t0 + 0.36);
      o1.frequency.exponentialRampToValueAtTime(31, t0 + dur);
      o2.frequency.setValueAtTime(38, t0);
      o2.frequency.exponentialRampToValueAtTime(24, t0 + dur);

      // Aggressive wet flapping LFO (classic loud raspberry/fart sputter!)
      const lfo = actx.createOscillator();
      const lfoF = actx.createGain();
      const lfoA = actx.createOscillator();
      const lfoAG = actx.createGain();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(36, t0);
      lfo.frequency.linearRampToValueAtTime(22, t0 + 0.55);
      lfo.frequency.linearRampToValueAtTime(14, t0 + dur);
      lfoF.gain.setValueAtTime(32, t0);
      lfoF.gain.linearRampToValueAtTime(18, t0 + dur);
      lfo.connect(lfoF);
      lfoF.connect(o1.frequency);
      lfoF.connect(o2.frequency);

      // Resonant low-mid brassy filter sweep for thick juicy timbre
      const flt = actx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.Q.value = 3.4;
      flt.frequency.setValueAtTime(240, t0);
      flt.frequency.linearRampToValueAtTime(520, t0 + 0.22);
      flt.frequency.exponentialRampToValueAtTime(165, t0 + dur);

      const lp = actx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 950;

      const g = actx.createGain();
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.68, t0 + 0.03);
      g.gain.setValueAtTime(0.62, t0 + 0.58);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);

      lfoA.frequency.setValueAtTime(31, t0);
      lfoA.frequency.linearRampToValueAtTime(15, t0 + dur);
      lfoAG.gain.value = 0.22;
      lfoA.connect(lfoAG).connect(g.gain);

      const o2G = actx.createGain();
      o2G.gain.value = 0.52;
      o1.connect(flt);
      o2.connect(o2G).connect(flt);
      flt.connect(lp).connect(g).connect(sfxGain);

      o1.start(t0); o1.stop(t0 + dur + 0.04);
      o2.start(t0); o2.stop(t0 + dur + 0.04);
      lfo.start(t0); lfo.stop(t0 + dur + 0.04);
      lfoA.start(t0); lfoA.stop(t0 + dur + 0.04);

      // Club subwoofer 808 punch + raspy air blast + cheeky high squeak tail!
      playTone(62, 22, 0.72, 'sine', 0.36, 0.00);
      playNoise(0.76, 0.34, 420, 'bandpass', 0.02);
      playTone(195, 118, 0.16, 'sawtooth', 0.14, 0.76);
    } catch (e) {}
  },
  fatalityQuake: () => {
    // 2.3-second deep tectonic earthquake rumble + cracking stone slabs + aftershocks!
    if (muted || !actx || !sfxGain) return;
    try {
      const t0 = actx.currentTime;
      const dur = 2.35;
      const o1 = actx.createOscillator();
      const o2 = actx.createOscillator();
      o1.type = 'sine';
      o2.type = 'sawtooth';
      o1.frequency.setValueAtTime(48, t0);
      o1.frequency.linearRampToValueAtTime(34, t0 + 1.2);
      o1.frequency.linearRampToValueAtTime(24, t0 + dur);
      o2.frequency.setValueAtTime(62, t0);
      o2.frequency.linearRampToValueAtTime(41, t0 + dur);

      // Slow seismic tremor modulation
      const lfo = actx.createOscillator();
      const lfoG = actx.createGain();
      lfo.frequency.value = 11;
      lfoG.gain.value = 14;
      lfo.connect(lfoG).connect(o2.frequency);

      const lp = actx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(220, t0);
      lp.frequency.linearRampToValueAtTime(140, t0 + dur);

      const g = actx.createGain();
      g.gain.setValueAtTime(0.001, t0);
      g.gain.linearRampToValueAtTime(0.54, t0 + 0.08);
      g.gain.setValueAtTime(0.48, t0 + 1.75);
      g.gain.exponentialRampToValueAtTime(0.001, t0 + dur);

      const o2G = actx.createGain();
      o2G.gain.value = 0.35;
      o1.connect(g);
      o2.connect(o2G).connect(lp).connect(g);
      g.connect(sfxGain);

      o1.start(t0); o1.stop(t0 + dur + 0.04);
      o2.start(t0); o2.stop(t0 + dur + 0.04);
      lfo.start(t0); lfo.stop(t0 + dur + 0.04);

      // 3 heavy seismic ground shock bursts & stone cracking noise
      for (let i = 0; i < 3; i++) {
        const d = i * 0.72;
        playTone(95, 22, 0.45, 'sine', 0.32, d);
        playNoise(0.55, 0.34, 240 + i * 35, 'lowpass', d);
        playNoise(0.24, 0.20, 1450, 'bandpass', d + 0.04);
      }
    } catch (e) {}
  },
  fatalityLaser: () => {
    // High-energy orbital laser charge -> scorching beam roar -> electric crackle
    playTone(180, 1450, 0.38, 'sawtooth', 0.16, 0.00);
    playTone(92, 46, 1.35, 'sawtooth', 0.24, 0.26);
    playTone(54, 28, 1.45, 'sine', 0.30, 0.26);
    playNoise(1.25, 0.28, 1650, 'bandpass', 0.28);
    playNoise(0.45, 0.22, 3400, 'highpass', 0.34);
  },
  fatalityCrash: () => {
    // Colossal falling slab / red candle / BSOD / wrecking ball slam!
    playTone(420, 58, 0.42, 'sawtooth', 0.18, 0.00);
    playTone(110, 20, 0.95, 'sine', 0.36, 0.32);
    playTone(82, 18, 0.85, 'sawtooth', 0.26, 0.32);
    playNoise(0.85, 0.38, 280, 'lowpass', 0.32);
    playNoise(0.35, 0.26, 1950, 'bandpass', 0.34);
  },
  fatalityRocket: () => {
    // Roaring rocket liftoff -> high whistle -> cataclysmic meteor re-entry!
    playNoise(0.95, 0.30, 520, 'bandpass', 0.00);
    playTone(95, 620, 0.78, 'sawtooth', 0.18, 0.02);
    playTone(1250, 190, 0.52, 'sine', 0.14, 0.82);
    playTone(115, 22, 0.95, 'sine', 0.38, 1.30);
    playNoise(0.75, 0.40, 260, 'lowpass', 1.30);
  },
  fatalityWave: () => {
    // Roaring steam geyser / giant matcha tsunami rushing across the street!
    playNoise(1.45, 0.32, 680, 'bandpass', 0.00);
    playNoise(1.15, 0.26, 1650, 'highpass', 0.12);
    playTone(140, 42, 1.25, 'sine', 0.26, 0.04);
    playTone(260, 74, 0.90, 'triangle', 0.16, 0.18);
  },
  fatalitySlashes: () => {
    // 5 razor-sharp anime katana slashes in the dark -> thunderous sakura burst!
    for (let i = 0; i < 5; i++) {
      const d = 0.08 + i * 0.22;
      playTone(1850 + i * 190, 340, 0.12, 'sawtooth', 0.14, d);
      playNoise(0.10, 0.20, 3200 + i * 350, 'highpass', d);
    }
    playTone(105, 22, 0.85, 'sine', 0.34, 1.28);
    playNoise(0.55, 0.32, 420, 'lowpass', 1.28);
  },
  fatalityRave: () => {
    // Club riser -> monstrous 1000kW sub-bass rave drop & acid laser sweeps!
    for (let i = 0; i < 6; i++) {
      playTone(160 + i * 95, 220 + i * 130, 0.11, 'sawtooth', 0.12, i * 0.11);
    }
    playTone(68, 22, 1.15, 'sine', 0.42, 0.68);
    playTone(136, 36, 0.95, 'sawtooth', 0.24, 0.68);
    playNoise(0.75, 0.32, 340, 'lowpass', 0.68);
  },
  fatalityGuitar: () => {
    // Distorted arena-rock power chord + shattering glass + sub-boom!
    const chord = [110, 165, 220, 277, 330];
    chord.forEach((f, i) => {
      playTone(f, f * 0.985, 1.35, 'sawtooth', 0.11, i * 0.015);
      playTone(f * 2, f * 1.98, 0.95, 'square', 0.06, i * 0.015);
    });
    playNoise(0.45, 0.24, 2800, 'highpass', 0.22);
    playTone(88, 24, 0.90, 'sine', 0.30, 0.10);
  },
  fatalityCork: () => {
    // Supersonic champagne cork POP! -> fizzy roaring golden jet -> fireworks!
    playTone(240, 760, 0.08, 'sine', 0.28, 0.00);
    playNoise(0.08, 0.26, 1800, 'bandpass', 0.00);
    playNoise(1.25, 0.28, 2400, 'highpass', 0.09);
    for (let i = 0; i < 4; i++) {
      const d = 0.38 + i * 0.26;
      playTone(140, 28, 0.35, 'sine', 0.24, d);
      playNoise(0.26, 0.24, 1400 + i * 350, 'bandpass', d);
    }
  },
  fatalityPaparazzi: () => {
    // Rapid camera shutter clicks + blinding strobe zaps + glitter wave!
    for (let i = 0; i < 6; i++) {
      const d = i * 0.22;
      playNoise(0.05, 0.24, 3800, 'highpass', d);
      playTone(1200 + (i % 2) * 420, 480, 0.07, 'triangle', 0.14, d);
    }
    playTone(105, 26, 0.72, 'sine', 0.30, 1.28);
    playNoise(0.45, 0.28, 650, 'bandpass', 1.28);
  },
  fatalityVortex: () => {
    // Whirling gadget tornado / spinning vinyl saws + sonic explosion!
    for (let i = 0; i < 7; i++) {
      playTone(320 + i * 110, 620 + i * 80, 0.16, 'sawtooth', 0.11, i * 0.16);
      playNoise(0.16, 0.16, 950 + i * 240, 'bandpass', i * 0.16);
    }
    playTone(98, 24, 0.75, 'sine', 0.32, 1.18);
    playNoise(0.48, 0.30, 380, 'lowpass', 1.18);
  },
  // ---------- Vodka Bottle Gulp, Full-HP Heal Chime & Loud Rolling Burp! ----------
  gulp: () => {
    // 4 juicy liquid glug-glug swallows from the vodka bottle
    for (let i = 0; i < 4; i++) {
      const d = 0.14 + i * 0.15;
      playTone(185 + i * 16, 440 + i * 24, 0.09, 'sine', 0.16, d);
      playTone(125, 260, 0.07, 'triangle', 0.11, d + 0.02);
      playNoise(0.06, 0.07, 980, 'bandpass', d);
    }
  },
  healChime: () => {
    // Crisp icy-fresh full health restoration shimmer
    const notes = [523, 659, 784, 1046, 1318];
    notes.forEach((f, i) => {
      playTone(f, f * 1.01, 0.24, 'triangle', 0.11, i * 0.045);
      playTone(f * 2, f * 2, 0.18, 'sine', 0.05, i * 0.045 + 0.02);
    });
  },
  burp: (voicePitch = 130) => {
    // LOUD, juicy, gut-rumbling drunken belch with throaty flap LFO + vocal formants!
    if (muted || !actx || !sfxGain) return;
    try {
      const t0 = actx.currentTime;
      const dur = 0.78;
      const base = Math.max(46, Math.min(88, voicePitch * 0.52));

      // Main raspy guttural sawtooth + sub-harmonic square
      const o1 = actx.createOscillator();
      const o2 = actx.createOscillator();
      o1.type = 'sawtooth';
      o2.type = 'square';
      o1.frequency.setValueAtTime(base * 1.18, t0);
      o1.frequency.exponentialRampToValueAtTime(base * 0.96, t0 + 0.28);
      o1.frequency.exponentialRampToValueAtTime(base * 0.62, t0 + dur);
      o2.frequency.setValueAtTime(base * 0.58, t0);
      o2.frequency.exponentialRampToValueAtTime(base * 0.36, t0 + dur);

      // Rapid 26Hz throaty esophageal flutter (classic wet burp rattle!)
      const lfo = actx.createOscillator();
      const lfoFreqGain = actx.createGain();
      const lfoAmp = actx.createOscillator();
      const lfoAmpGain = actx.createGain();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(29, t0);
      lfo.frequency.linearRampToValueAtTime(17, t0 + dur);
      lfoFreqGain.gain.setValueAtTime(24, t0);
      lfoFreqGain.gain.linearRampToValueAtTime(12, t0 + dur);
      lfo.connect(lfoFreqGain);
      lfoFreqGain.connect(o1.frequency);
      lfoFreqGain.connect(o2.frequency);

      // Dual open-mouth vocal formant resonators ("BRRRRUUUAAAGH!")
      const f1 = actx.createBiquadFilter();
      f1.type = 'bandpass'; f1.Q.value = 4.2;
      f1.frequency.setValueAtTime(340, t0);
      f1.frequency.linearRampToValueAtTime(620, t0 + 0.24);
      f1.frequency.linearRampToValueAtTime(420, t0 + dur);

      const f2 = actx.createBiquadFilter();
      f2.type = 'bandpass'; f2.Q.value = 4.8;
      f2.frequency.setValueAtTime(860, t0);
      f2.frequency.linearRampToValueAtTime(1240, t0 + 0.26);
      f2.frequency.linearRampToValueAtTime(780, t0 + dur);

      const sumG = actx.createGain();
      sumG.gain.setValueAtTime(0.001, t0);
      sumG.gain.linearRampToValueAtTime(0.56, t0 + 0.045);
      sumG.gain.setValueAtTime(0.52, t0 + 0.42);
      sumG.gain.exponentialRampToValueAtTime(0.001, t0 + dur);

      // Amplitude flutter modulation
      lfoAmp.frequency.setValueAtTime(25, t0);
      lfoAmp.frequency.linearRampToValueAtTime(15, t0 + dur);
      lfoAmpGain.gain.value = 0.16;
      lfoAmp.connect(lfoAmpGain).connect(sumG.gain);

      const o2G = actx.createGain();
      o2G.gain.value = 0.45;
      o1.connect(f1); o1.connect(f2);
      o2.connect(o2G); o2G.connect(f1); o2G.connect(f2);
      f1.connect(sumG); f2.connect(sumG);
      sumG.connect(sfxGain);

      o1.start(t0); o1.stop(t0 + dur + 0.03);
      o2.start(t0); o2.stop(t0 + dur + 0.03);
      lfo.start(t0); lfo.stop(t0 + dur + 0.03);
      lfoAmp.start(t0); lfoAmp.stop(t0 + dur + 0.03);

      // Wet raspy breath blast layered underneath for extra loudness & punch
      playNoise(0.58, 0.28, 680, 'bandpass', 0.02);
      playNoise(0.28, 0.18, 1250, 'bandpass', 0.12);
    } catch (e) {}
  }
};

// ---------- Russian Spoken Voice Engine (Web Speech API + Web Audio Formant Fallback) ----------
const speechSynth = ('speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined')
  ? window.speechSynthesis : null;
let ruVoices = [];
let allVoices = [];
let voicePriority = 0;
let voiceEndTimer = null;
let activeUtterance = null;

function initVoices() {
  if (!speechSynth) return;
  try {
    allVoices = speechSynth.getVoices() || [];
    const byLang = allVoices.filter(v => /^ru([-_]|$)/i.test(v.lang || ''));
    ruVoices = byLang.length ? byLang : allVoices.filter(v => /russian|русск/i.test(v.name || ''));
  } catch (e) {}
}
if (speechSynth) {
  initVoices();
  try { speechSynth.addEventListener('voiceschanged', initVoices); } catch (e) { speechSynth.onvoiceschanged = initVoices; }
}

function pickRussianVoice() {
  if (!ruVoices.length) initVoices();
  if (!ruVoices.length) return null;
  // Always use the same reliable Russian male voice for all characters (female fighters pitch-shift it up!)
  const maleRe = /yuri|dmitry|pavel|maxim|aleksandr|sergey|ivan|nikolay|andrey|anton|male|мужск/i;
  const matched = ruVoices.find(v => maleRe.test(v.name || ''));
  if (matched) return matched;
  return ruVoices.find(v => /google/i.test(v.name || '')) || ruVoices[0];
}

function clearVoiceDuck() {
  clearTimeout(voiceEndTimer);
  voiceEndTimer = null;
  activeUtterance = null;
  voicePriority = 0;
  if (voiceSpeaking) {
    voiceSpeaking = false;
    syncAudioGains();
  }
}

function stopVoice() {
  if (speechSynth) {
    try { speechSynth.cancel(); } catch (e) {}
  }
  clearVoiceDuck();
}

let lastPainShoutMs = 0;
let lastAttackShoutMs = 0;
function pickCharLine(fighter, list, fallback) {
  const pool = (list && list.length) ? list : fallback;
  if (!pool || !pool.length) return 'Бля!';
  const last = fighter && fighter._lastLine;
  let line = pool[Math.floor(Math.random() * pool.length)];
  if (pool.length > 1 && line === last) {
    line = pool[(pool.indexOf(line) + 1 + Math.floor(Math.random() * (pool.length - 1))) % pool.length];
  }
  if (fighter) fighter._lastLine = line;
  return line;
}

function maybePainShout(fighter, heavy = false) {
  const now = performance.now();
  if (now - lastPainShoutMs < (heavy ? 680 : 1150)) return;
  if (!heavy && Math.random() > 0.52) return;
  lastPainShoutMs = now;
  const line = pickCharLine(fighter, fighter && fighter.def && fighter.def.pains, PAIN_SHOUTS);
  speakPhrase(fighter, line, { priority: 1, urgent: true });
}

function maybeAttackShout(fighter, heavy = false) {
  const now = performance.now();
  if (now - lastAttackShoutMs < (heavy ? 1100 : 1800)) return;
  if (Math.random() > (heavy ? 0.42 : 0.18)) return;
  lastAttackShoutMs = now;
  const line = pickCharLine(fighter, fighter && fighter.def && fighter.def.yells, DRUNK_YELLS);
  speakPhrase(fighter, line, { priority: 1, urgent: heavy });
}

function speakPhrase(fighterOrDef, text, opts = {}) {
  if (!text) return false;
  const fighter = (fighterOrDef && fighterOrDef.def) ? fighterOrDef : null;
  const prio = opts.priority ?? 1;
  const urgent = !!opts.urgent;
  if (netRole === 'host' && netConnected && fighter && (gameMode === 'fight' || gameMode === 'roundEnd') && !opts.fromNet) {
    netEmit('speak', { who: fighter.id, text, prio, urgent });
  }
  if (muted) return false;
  const def = fighter ? fighter.def : fighterOrDef;
  const talkDur = Math.max(0.35, Math.min(0.75, text.length * 0.055));
  if (fighter) fighter.talkT = Math.max(fighter.talkT || 0, talkDur);

  // Don't let lower-priority chatter interrupt an active higher-priority fatality shout
  if (voiceSpeaking && prio < voicePriority) return false;

  const vp = (def && def.voiceProfile) || { gender: 'm', pitch: 1.0, rate: 1.0 };
  const basePitch = (def && def.voicePitch) || 135;

  if (speechSynth) {
    initVoices();
    const chosenVoice = pickRussianVoice();
    if (chosenVoice || allVoices.length === 0) {
      try {
        speechSynth.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'ru-RU';
        if (chosenVoice) u.voice = chosenVoice;
        const jitter = (Math.random() - 0.5) * 0.06;
        // Keep female pitch ~3-5 semitones above male (1.36..1.48) where all TTS engines stay at full volume!
        const targetPitch = vp.gender === 'f'
          ? (vp.pitch >= 1.30 ? 1.46 : (vp.pitch >= 1.26 ? 1.42 : 1.38))
          : (vp.pitch + (urgent ? 0.06 : 0));
        u.pitch = THREE.MathUtils.clamp(targetPitch + jitter, 0.72, 1.52);
        u.rate = THREE.MathUtils.clamp(1.12 + (urgent ? 0.10 : 0) + jitter * 0.4, 1.04, 1.28);
        u.volume = Math.max(0, Math.min(1, getMixer().sfx * (voiceChatTalking ? 0.5 : 1)));

        activeUtterance = u; // prevent GC before onend in Chrome/Safari
        voicePriority = prio;
        voiceSpeaking = true;
        syncAudioGains();

        const finish = () => {
          if (activeUtterance === u) clearVoiceDuck();
        };
        u.onend = finish;
        u.onerror = () => {
          finish();
          sfx.yell(basePitch, true);
        };
        clearTimeout(voiceEndTimer);
        voiceEndTimer = setTimeout(finish, 1250);
        speechSynth.speak(u);
        return true;
      } catch (e) {
        clearVoiceDuck();
      }
    }
  }

  // Short snappy fallback when no Russian TTS voice is installed
  sfx.yell(basePitch, true);
  return false;
}

// Kick off YouTube API loading immediately so fight music is ready when the user clicks "В БОЙ!"
// (skipped when the player chose built-in music: the YouTube player alone is ~1 MB of scripts)
if (ytEnabled()) loadYouTubeAPI();

// ---------- Three.js Renderer, Scene, Lights ----------
const canvas = $('gl');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (err) {
  $('oTitle').textContent = 'WEBGL НЕДОСТУПЕН';
  $('oText').textContent = 'Ваш браузер не поддерживает 3D WebGL. Попробуйте обновить браузер или открыть страницу в Chrome / Safari.';
  $('oBtn').style.display = 'none';
  throw err;
}

let highQuality = !/Mobi|Android/i.test(navigator.userAgent) || (navigator.hardwareConcurrency || 4) >= 6;
// Night bar-crawl optimization: crisp grounded contact shadows + wall AO instead of costly 2nd shadow-map render pass!
renderer.shadowMap.enabled = false;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.04;

const scene = new THREE.Scene();
// Deep nocturnal Tbilisi bar-crawl night atmosphere
scene.background = new THREE.Color(0x0b101d);
scene.fog = new THREE.FogExp2(0x0b101d, 0.024);

// Procedural Night Sky Dome with stars, drifting night clouds & subtle Tbilisi city horizon glow per bar!
function makeSkyTexture(mode) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  if (mode === 'buro') {
    g.addColorStop(0.00, '#050812');
    g.addColorStop(0.38, '#0c1324');
    g.addColorStop(0.68, '#1a2236');
    g.addColorStop(0.84, '#2c2530');
    g.addColorStop(1.00, '#12131a');
  } else if (mode === 'poddon') {
    g.addColorStop(0.00, '#060a14');
    g.addColorStop(0.38, '#0e1728');
    g.addColorStop(0.68, '#1a2838');
    g.addColorStop(0.84, '#222d36');
    g.addColorStop(1.00, '#10141c');
  } else if (mode === 'soda') {
    g.addColorStop(0.00, '#070914');
    g.addColorStop(0.36, '#12172a');
    g.addColorStop(0.66, '#232438');
    g.addColorStop(0.84, '#36292a');
    g.addColorStop(1.00, '#141218');
  } else {
    g.addColorStop(0.00, '#060a14');
    g.addColorStop(0.38, '#10182b');
    g.addColorStop(0.68, '#1e273a');
    g.addColorStop(0.84, '#302a2e');
    g.addColorStop(1.00, '#12141b');
  }
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 512, 256);

  // Subtle twinkling night stars
  for (let i = 0; i < 110; i++) {
    const sx = hash(i, 7) % 512;
    const sy = hash(i, 13) % 120;
    const r = (i % 8 === 0) ? 1.3 : 0.75;
    ctx.fillStyle = `rgba(235,244,255,${0.22 + (hash(i, 3) % 58) / 100})`;
    ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2); ctx.fill();
  }

  // Soft dark night clouds catching faint city glow
  const cloudCol = mode === 'soda' ? 'rgba(92, 78, 96, 0.14)' : 'rgba(74, 92, 124, 0.14)';
  for (let i = 0; i < 20; i++) {
    const cx = (hash(i, 19) % 512);
    const cy = 50 + (hash(i, 29) % 95);
    const rx = 34 + (hash(i, 37) % 62);
    const ry = 7 + (hash(i, 41) % 13);
    const cg = ctx.createRadialGradient(cx, cy, 2, cx, cy, rx);
    cg.addColorStop(0, cloudCol);
    cg.addColorStop(1, 'rgba(20,28,44,0)');
    ctx.fillStyle = cg;
    ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  return tex;
}

const SKY_TEXTURES = {
  birja:  makeSkyTexture('birja'),
  buro:   makeSkyTexture('buro'),
  poddon: makeSkyTexture('poddon'),
  soda:   makeSkyTexture('soda')
};
const skyDomeMat = new THREE.MeshBasicMaterial({ map: SKY_TEXTURES.birja, side: THREE.BackSide, depthWrite: false, fog: false });
const skyDome = new THREE.Mesh(new THREE.SphereGeometry(110, 20, 12), skyDomeMat);
scene.add(skyDome);

// Night PMREM Environment Map (applied ONLY to reflective glass, metal, puddles & fighter accents for top FPS!)
let ENV_TEX = null;
(() => {
  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x101828);
    const mkPanel = (col, sx, sy, x, y, z) => {
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(sx, sy),
        new THREE.MeshBasicMaterial({ color: col, side: THREE.DoubleSide })
      );
      m.position.set(x, y, z);
      m.lookAt(0, 0, 0);
      envScene.add(m);
    };
    mkPanel(0xffbe6b, 14,  8,   8,  9,   8); // warm streetlamp specular highlight
    mkPanel(0x5278b8, 22, 10, -12, 11,  -8); // cool midnight sky rim
    mkPanel(0xff9c48, 14,  6,   0,  3, -12); // warm bar interior & doorway spill
    mkPanel(0x1c1e24, 28, 28,   0, -8,   0); // dark wet stone ground bounce
    const rt = pmrem.fromScene(envScene, 0.04);
    ENV_TEX = rt.texture;
    pmrem.dispose();
  } catch (e) {}
})();

const isSoftGL = (() => {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const r = (ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '') + ' ' + (gl.getParameter(gl.RENDERER) || '');
    return /swiftshader|llvmpipe|software|basic render|mesa/i.test(String(r));
  } catch (e) { return false; }
})();

const camera = new THREE.PerspectiveCamera(44, innerWidth / innerHeight, 0.3, 180);

// Nocturnal Streetlamp & Bar-Entrance Lighting Rig (zero daylight sun, zero shadow-map bottleneck!)
const hemi = new THREE.HemisphereLight(0x4a6696, 0x1a171c, 0.56);
scene.add(hemi);

// Cool moonlight rim separating fighter silhouettes cleanly from the dark Tbilisi night facades!
const rimLight = new THREE.DirectionalLight(0x7aa4e6, 0.62);
rimLight.position.set(-7, 10, -10);
scene.add(rimLight);

// Primary warm overhead streetlamp illuminating the fighting promenade
const lampLight = new THREE.PointLight(0xffca7a, 4.2, 20, 1.35);
lampLight.position.set(4.5, 5.4, 1.4);
scene.add(lampLight);

// Secondary warm streetlamp / opposite sidewalk lamp so both fighters stay crisp & dramatic at night
const lampLight2 = new THREE.PointLight(0xffb866, 3.0, 18, 1.4);
lampLight2.position.set(-4.8, 5.0, 2.2);
scene.add(lampLight2);

// Practical bar-interior / sign glow
const barGlow = new THREE.PointLight(0xff9244, 3.2, 14, 1.4);
barGlow.position.set(0.6, 2.7, -3.6);
scene.add(barGlow);

// Warm doorway / basement spill
const doorGlow = new THREE.PointLight(0xffb862, 2.6, 11, 1.45);
doorGlow.position.set(2.9, 1.5, -1.9);
scene.add(doorGlow);

const fatalityLight = new THREE.PointLight(0xff3864, 0, 14, 1.2);
fatalityLight.position.set(0, 2.6, 2.5);
scene.add(fatalityLight);

// Ultra-lightweight additive lantern glow halo (zero Bloom shader cost, instant night atmosphere!)
const GLOW_HALO_TEX = (() => {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
  g.addColorStop(0.00, 'rgba(255,250,235,0.92)');
  g.addColorStop(0.28, 'rgba(255,214,148,0.44)');
  g.addColorStop(0.62, 'rgba(255,175,92,0.12)');
  g.addColorStop(1.00, 'rgba(255,150,70,0.00)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();
function addGlowHalo(parent, x, y, z, color = 0xffca7a, size = 2.6, opacity = 0.72) {
  const mat = new THREE.SpriteMaterial({
    map: GLOW_HALO_TEX,
    color,
    transparent: true,
    opacity,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  const sp = new THREE.Sprite(mat);
  sp.position.set(x, y, z);
  sp.scale.set(size, size, 1);
  parent.add(sp);
  return sp;
}

// ---------- Fast Procedural Surface Texture Library (256x256 diffuse maps, instant load & 60 FPS!) ----------
function createEnvTex(kind, repeatX = 2, repeatY = 2) {
  const S = 256;
  const diffC = document.createElement('canvas');
  diffC.width = S; diffC.height = S;
  const dctx = diffC.getContext('2d');
  const dImg = dctx.createImageData(S, S);
  const dd = dImg.data;

  const valNoise = (x, y, freq, seed) => {
    const fx = (x / S) * freq;
    const fy = (y / S) * freq;
    const ix = Math.floor(fx), iy = Math.floor(fy);
    const tx = fx - ix, ty = fy - iy;
    const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
    const h = (ax, ay) => (hash(((ax % freq) + freq) % freq + seed * 31, ((ay % freq) + freq) % freq + seed * 17) & 1023) / 1023;
    const a = h(ix, iy), b = h(ix + 1, iy), c = h(ix, iy + 1), d = h(ix + 1, iy + 1);
    return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
  };

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      let lum = 230;
      if (kind === 'plaster') {
        const crack = Math.abs(valNoise(x, y, 6, 9) - 0.5) < 0.012 ? -0.22 : 0;
        const h = valNoise(x, y, 4, 1) * 0.45 + valNoise(x, y, 12, 2) * 0.35 + valNoise(x, y, 32, 3) * 0.20 + crack;
        lum = Math.round(212 + h * 40 + crack * 90);
      } else if (kind === 'stone') {
        const seam = Math.max((x % 128 < 3 || x % 128 > 125) ? 0.28 : 0, (y % 128 < 3 || y % 128 > 125) ? 0.28 : 0);
        const h = Math.max(0, valNoise(x, y, 6, 4) * 0.42 + valNoise(x, y, 18, 5) * 0.34 + valNoise(x, y, 48, 6) * 0.24 - seam);
        lum = Math.round(208 + h * 46 - seam * 95);
      } else if (kind === 'wood') {
        const warp = valNoise(x, y, 4, 11) * 14;
        const ring = Math.sin(((y + warp) / S) * Math.PI * 18) * 0.5 + 0.5;
        const h = ring * 0.62 + valNoise(x, y, 28, 12) * 0.38;
        lum = Math.round(200 + h * 52);
      } else { // foliage
        const h = valNoise(x, y, 8, 21) * 0.55 + valNoise(x, y, 24, 22) * 0.45;
        lum = Math.round(192 + h * 60);
      }
      const p = (y * S + x) * 4;
      const cVal = Math.max(90, Math.min(255, lum));
      dd[p] = dd[p + 1] = dd[p + 2] = cVal; dd[p + 3] = 255;
    }
  }
  dctx.putImageData(dImg, 0, 0);

  const map = new THREE.CanvasTexture(diffC);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);
  return { map };
}

const ENV_PBR = {
  plaster: createEnvTex('plaster', 2, 2),
  stone:   createEnvTex('stone', 1, 1),
  wood:    createEnvTex('wood', 2, 2),
  foliage: createEnvTex('foliage', 2, 2)
};

// ---------- Fast Night Material Helpers (Textured Lambert for walls/ground + Reflective Standard for glass/metal!) ----------
const matCache = new Map();
function lambert(color, opts = {}) {
  const pbr = opts.pbr || '';
  const key = `${color}|${opts.emissive || 0}|${opts.emissiveIntensity || 0}|${opts.opacity ?? 1}|${pbr}|${opts.rough ?? ''}|${opts.metal ?? ''}`;
  if (matCache.has(key)) return matCache.get(key);

  if (pbr === 'glass') {
    const m = new THREE.MeshStandardMaterial({
      color,
      roughness: opts.rough ?? 0.08,
      metalness: opts.metal ?? 0.16,
      envMap: ENV_TEX || undefined,
      envMapIntensity: 1.65,
      transparent: true,
      opacity: opts.opacity ?? 0.80
    });
    matCache.set(key, m);
    return m;
  }

  const em = opts.emissive || 0;
  const emI = opts.emissiveIntensity || 0;

  if (pbr === 'metal' || opts.metal !== undefined) {
    const m = new THREE.MeshStandardMaterial({
      color,
      roughness: opts.rough ?? 0.34,
      metalness: opts.metal ?? 0.72,
      envMap: ENV_TEX || undefined,
      envMapIntensity: 1.25,
      emissive: em,
      emissiveIntensity: emI,
      transparent: opts.opacity !== undefined && opts.opacity < 1,
      opacity: opts.opacity ?? 1
    });
    matCache.set(key, m);
    return m;
  }

  const set = pbr && ENV_PBR[pbr];
  const m = new THREE.MeshLambertMaterial({
    color,
    map: set ? set.map : null,
    emissive: em,
    emissiveIntensity: emI,
    transparent: opts.opacity !== undefined && opts.opacity < 1,
    opacity: opts.opacity ?? 1
  });
  matCache.set(key, m);
  return m;
}

// Realistic wet Tbilisi night puddles (soft-feathered damp rim + warm streetlamp reflection!)
const PUDDLE_ALPHA_TEX = (() => {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);
  const d = img.data;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const nx = (x / S) * 2 - 1;
      const ny = (y / S) * 2 - 1;
      const ang = Math.atan2(ny, nx);
      const wobble = 0.78 + Math.sin(ang * 3 + 0.7) * 0.10 + Math.cos(ang * 2 - 0.5) * 0.08 + Math.sin(ang * 5 + 1.4) * 0.04;
      const dist = Math.hypot(nx, ny) / wobble;
      const edge = Math.max(0, Math.min(1, (1.0 - dist) * 2.6));
      const soft = edge * edge * (3 - 2 * edge);
      const v = Math.round(soft * 255);
      const idx = (y * S + x) * 4;
      d[idx] = d[idx + 1] = d[idx + 2] = v;
      d[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return new THREE.CanvasTexture(c);
})();
const PUDDLE_GEO = new THREE.PlaneGeometry(2, 2);
const PUDDLE_MAT = new THREE.MeshStandardMaterial({
  color: 0x09101a,
  roughness: 0.06,
  metalness: 0.24,
  alphaMap: PUDDLE_ALPHA_TEX,
  envMap: ENV_TEX || undefined,
  envMapIntensity: 1.15,
  transparent: true,
  opacity: 0.52,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -2
});

function addPuddles(stage, specs) {
  for (const [px, pz, rx, rz, rot = 0] of specs) {
    const mesh = new THREE.Mesh(PUDDLE_GEO, PUDDLE_MAT);
    mesh.rotation.x = -Math.PI / 2;
    mesh.rotation.z = rot;
    mesh.scale.set(rx * 1.15, rz * 1.15, 1);
    mesh.position.set(px, 0.008, pz);
    stage.add(mesh);
  }
}

// Soft contact Ambient Occlusion strip along building/wall/stair bases so architecture sits heavily on stone!
const WALL_AO_TEX = (() => {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 128;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 128);
  g.addColorStop(0.0, 'rgba(10, 12, 18, 0.48)');
  g.addColorStop(0.45, 'rgba(10, 12, 18, 0.20)');
  g.addColorStop(1.0, 'rgba(10, 12, 18, 0.00)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 128);
  return new THREE.CanvasTexture(c);
})();
const WALL_AO_MAT = new THREE.MeshBasicMaterial({
  map: WALL_AO_TEX,
  transparent: true,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -1
});

function addWallAO(stage, x, z, w, depth = 0.85, y = 0.007) {
  const m = new THREE.Mesh(new THREE.PlaneGeometry(w, depth), WALL_AO_MAT);
  m.rotation.x = -Math.PI / 2;
  m.position.set(x, y, z + depth * 0.5);
  stage.add(m);
}

const BOX1 = new THREE.BoxGeometry(1, 1, 1);
const CYL6 = new THREE.CylinderGeometry(0.5, 0.5, 1, 6);
const CYL8 = new THREE.CylinderGeometry(0.5, 0.5, 1, 8);
const DODEC = new THREE.DodecahedronGeometry(0.5, 0);
const ICOSA = new THREE.IcosahedronGeometry(0.5, 1);

function part(parent, geo, mat, sx, sy, sz, x = 0, y = 0, z = 0, cast = true, recv = true) {
  const m = new THREE.Mesh(geo, mat);
  m.scale.set(sx, sy, sz);
  m.position.set(x, y, z);
  m.castShadow = cast;
  m.receiveShadow = recv;
  parent.add(m);
  return m;
}

let selectedLocation = 'birja';
const stageGroups = {};

// Stage 1: «БИРЖА» — Modern Tbilisi Bar Promenade & Underground BIRJA² Stairs
function buildBirjaStage() {
  const stage = new THREE.Group();
  scene.add(stage);

  // 1. Wide light-grey tiled stone promenade (InstancedMesh mosaic matching the photo)
  const cols = 30, rows = 8;
  const tileGeo = new THREE.BoxGeometry(0.76, 0.14, 0.62);
  const tileMat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    map: ENV_PBR.stone.map
  });
  const tiles = new THREE.InstancedMesh(tileGeo, tileMat, cols * rows);
  tiles.receiveShadow = true;
  const palette = [0xc2bfb5, 0xb5b1a7, 0xccc9bf, 0xa8a49b, 0xbdb9ae];
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const h = hash(c, r);
      const x = (c - (cols - 1) / 2) * 0.78 + (r % 2) * 0.2;
      const z = -2.2 + r * 0.64;
      dummy.position.set(x, -0.07 + (h % 3) * 0.004, z);
      dummy.updateMatrix();
      tiles.setMatrixAt(idx, dummy.matrix);
      col.setHex(palette[h % palette.length]);
      tiles.setColorAt(idx, col);
      idx++;
    }
  }
  tiles.instanceMatrix.needsUpdate = true;
  if (tiles.instanceColor) tiles.instanceColor.needsUpdate = true;
  stage.add(tiles);

  // Concrete front curb & foreground green lawn strip
  part(stage, BOX1, lambert(0x8c8a83), 26, 0.22, 0.32, 0, -0.06, 2.75, false, true);
  part(stage, BOX1, lambert(0x4a693d), 44, 0.2, 10, 0, -0.18, 7.6, false, true);
  // Background ground slabs split around the underground stairwell pit (x: 2.55..6.15, z: -6.2..-2.1)
  part(stage, BOX1, lambert(0x5d5e63), 27.55, 0.2, 26, -11.225, -0.16, -15, false, true);
  part(stage, BOX1, lambert(0x5d5e63), 18.85, 0.2, 26,  15.575, -0.16, -15, false, true);
  part(stage, BOX1, lambert(0x5d5e63), 4.2,   0.2, 22,   4.35,  -0.16, -17, false, true);

  // Low foreground trimmed shrubs
  for (const [bx, bz, s] of [[-5.6, 3.2, 0.85], [6.4, 3.1, 0.9], [7.6, 3.2, 0.8]]) {
    part(stage, DODEC, lambert(0x2f4d28), s * 1.3, s * 0.75, s * 1.1, bx, s * 0.28, bz, false, false);
  }

  // 2. Midground trimmed dark-green hedge behind left side of walkway
  part(stage, BOX1, lambert(0x2c4727), 8.6, 1.35, 1.35, -6.1, 0.67, -3.25, true, true);
  for (let i = -10.2; i <= -2.1; i += 0.95) {
    part(stage, DODEC, lambert(i % 2 ? 0x35572e : 0x284223), 1.15, 0.95, 1.1, i, 1.25 + (hash(i * 10 | 0, 2) % 3) * 0.08, -3.25, false, true);
  }

  // 3. Iconic Wide Concrete Staircase UP + Metallic Handrails (center)
  const stairs = new THREE.Group();
  stairs.position.set(0.45, 0, -2.55);
  stage.add(stairs);
  const stepMat = lambert(0x8a877f);
  const stepDark = lambert(0x6e6c66);
  for (let s = 0; s < 10; s++) {
    part(stairs, BOX1, s % 2 ? stepMat : stepDark, 3.5, 0.22, 0.42, 0, 0.11 + s * 0.20, -s * 0.34, true, true);
  }
  part(stairs, BOX1, lambert(0x9a978f), 6.2, 2.0, 4.6, -1.15, 1.0, -5.6, false, true);
  const railMat = lambert(0xcfd4dc);
  for (const rx of [-1.70, 1.70]) {
    const rail = part(stairs, BOX1, railMat, 0.07, 0.07, 3.9, rx, 1.68, -1.65, false, false);
    rail.rotation.x = 0.52;
    for (let p = 0; p <= 3; p++) {
      part(stairs, CYL6, railMat, 0.06, 0.9, 0.06, rx, 0.45 + p * 0.58, -0.15 - p * 1.05, false, false);
    }
  }

  // 3B. Underground Basement Staircase DOWN (right of the main stairs) + Backlit "BIRJA²" Sign!
  function makeBirjaSignTexture() {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 420;
    const ctx = c.getContext('2d');
    const bgGrad = ctx.createLinearGradient(0, 0, 960, 420);
    bgGrad.addColorStop(0.0, '#c89b66');
    bgGrad.addColorStop(0.45, '#be9361');
    bgGrad.addColorStop(0.54, '#92857a');
    bgGrad.addColorStop(1.0, '#786e66');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, c.width, c.height);

    for (let i = 0; i < 4200; i++) {
      const gx = (hash(i, 11) % 1024);
      const gy = (hash(i, 23) % 420);
      ctx.fillStyle = i % 2 === 0 ? 'rgba(60,38,20,0.08)' : 'rgba(255,235,205,0.07)';
      ctx.fillRect(gx, gy, 2 + (i % 3), 2);
    }
    ctx.strokeStyle = 'rgba(58, 42, 28, 0.28)';
    ctx.lineWidth = 2;
    for (const sx of [235, 495, 760]) {
      ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, 420); ctx.stroke();
    }
    ctx.beginPath(); ctx.moveTo(0, 148); ctx.lineTo(1024, 148); ctx.stroke();

    ctx.fillStyle = '#c8c4be';
    ctx.beginPath();
    ctx.moveTo(645, 0); ctx.lineTo(1024, 0); ctx.lineTo(1024, 118); ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#6f655c';
    ctx.lineWidth = 4;
    ctx.beginPath(); ctx.moveTo(645, 0); ctx.lineTo(1024, 118); ctx.stroke();

    function traceBirjaLetters() {
      ctx.beginPath();
      ctx.moveTo(116, 178); ctx.lineTo(116, 338);
      ctx.moveTo(116, 182); ctx.bezierCurveTo(212, 168, 220, 242, 134, 254);
      ctx.bezierCurveTo(234, 256, 232, 344, 116, 336);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(292, 176); ctx.quadraticCurveTo(288, 260, 292, 346);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(378, 176); ctx.lineTo(378, 338);
      ctx.moveTo(378, 180); ctx.bezierCurveTo(476, 172, 474, 256, 384, 258);
      ctx.lineTo(466, 330);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(558, 176);
      ctx.bezierCurveTo(518, 178, 524, 146, 566, 148);
      ctx.bezierCurveTo(604, 150, 622, 142, 628, 140);
      ctx.lineTo(628, 292);
      ctx.bezierCurveTo(628, 348, 540, 348, 528, 314);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(698, 344);
      ctx.quadraticCurveTo(726, 242, 748, 184);
      ctx.quadraticCurveTo(776, 246, 804, 344);
      ctx.stroke();
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.save();
    ctx.shadowColor = 'rgba(255, 224, 138, 0.98)';
    ctx.shadowBlur = 42;
    ctx.strokeStyle = '#fff5d1';
    ctx.lineWidth = 40;
    traceBirjaLetters();
    ctx.shadowColor = 'rgba(255, 198, 92, 0.95)';
    ctx.shadowBlur = 22;
    ctx.strokeStyle = '#fffbe8';
    ctx.lineWidth = 34;
    traceBirjaLetters();
    ctx.restore();

    ctx.strokeStyle = '#4e3c2f';
    ctx.lineWidth = 26;
    traceBirjaLetters();
    ctx.strokeStyle = '#654f3d';
    ctx.lineWidth = 14;
    traceBirjaLetters();

    function traceTwo() {
      ctx.beginPath();
      ctx.moveTo(816, 118);
      ctx.bezierCurveTo(812, 84, 876, 78, 874, 112);
      ctx.bezierCurveTo(872, 138, 802, 152, 800, 174);
      ctx.lineTo(892, 166);
      ctx.stroke();
    }
    ctx.save();
    ctx.shadowColor = 'rgba(255, 32, 42, 0.98)';
    ctx.shadowBlur = 34;
    ctx.strokeStyle = '#ff202b';
    ctx.lineWidth = 26;
    traceTwo();
    ctx.shadowBlur = 14;
    ctx.strokeStyle = '#ff6b6b';
    ctx.lineWidth = 14;
    traceTwo();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = '#ffecec';
    ctx.lineWidth = 5;
    traceTwo();
    ctx.restore();

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    return tex;
  }

  const downStairs = new THREE.Group();
  downStairs.position.set(4.35, 0, -2.45);
  stage.add(downStairs);

  const downTread = lambert(0xa09d95);
  const downRiser = lambert(0x63615b);
  for (let s = 0; s < 9; s++) {
    part(downStairs, BOX1, s % 2 ? downTread : downRiser, 3.2, 0.22, 0.42, 0, -0.11 - s * 0.19, -s * 0.34, false, true);
  }
  part(downStairs, BOX1, lambert(0x4b4a48), 3.6, 0.20, 2.2, 0, -1.82, -3.55, false, true);
  const pitWallMat = lambert(0x8f8c84);
  part(downStairs, BOX1, pitWallMat, 0.36, 2.6, 3.9, -1.78, -0.92, -1.80, true, true);
  part(downStairs, BOX1, pitWallMat, 0.36, 2.6, 3.9,  1.78, -0.92, -1.80, true, true);
  part(downStairs, BOX1, lambert(0xa6a39a), 0.42, 0.38, 3.6, -1.78, 0.19, -1.65, true, true);
  part(downStairs, BOX1, lambert(0xa6a39a), 0.42, 0.38, 3.6,  1.78, 0.19, -1.65, true, true);
  for (const rx of [-1.52, 1.52]) {
    const dRail = part(downStairs, BOX1, railMat, 0.07, 0.07, 3.7, rx, 0.12, -1.65, false, false);
    dRail.rotation.x = -0.50;
    for (let p = 0; p <= 3; p++) {
      part(downStairs, CYL6, railMat, 0.06, 0.9, 0.06, rx, 0.45 - p * 0.56, -0.15 - p * 1.02, false, false);
    }
  }
  part(downStairs, BOX1, lambert(0xa6a39a), 3.4, 0.95, 0.42, 3.55, 0.47, -0.35, true, true);

  const travertineMat = lambert(0xb59167);
  part(downStairs, BOX1, travertineMat, 4.2, 5.6, 0.55, 0, 0.95, -3.55, true, true);
  part(downStairs, BOX1, lambert(0x1b1719), 2.35, 2.35, 0.35, 0, -0.62, -3.26, false, false);
  part(downStairs, BOX1, lambert(0xff9e44, { emissive: 0xff6e24, emissiveIntensity: 1.25 }), 1.55, 1.95, 0.12, 0, -0.78, -3.14, false, false);
  part(downStairs, BOX1, lambert(0x231f22), 2.8, 0.22, 0.55, 0, 0.62, -3.18, true, false);

  const birjaTex = makeBirjaSignTexture();
  const birjaSignMat = new THREE.MeshStandardMaterial({
    map: birjaTex,
    emissiveMap: birjaTex,
    emissive: new THREE.Color(0xffe0b2),
    emissiveIntensity: 0.78,
    roughness: 0.62,
    metalness: 0.05
  });
  const birjaBoard = new THREE.Mesh(new THREE.PlaneGeometry(3.85, 1.58), birjaSignMat);
  birjaBoard.position.set(0, 2.08, -3.24);
  downStairs.add(birjaBoard);
  part(downStairs, BOX1, lambert(0x2e2620), 3.98, 0.08, 0.12, 0, 2.90, -3.26, false, false);
  part(downStairs, BOX1, lambert(0x2e2620), 3.98, 0.08, 0.12, 0, 1.26, -3.26, false, false);

  const birjaGlow = new THREE.PointLight(0xffaa52, 2.5, 9.5, 1.5);
  birjaGlow.position.set(4.35, 1.65, -4.75);
  stage.add(birjaGlow);
  const birjaRedGlow = new THREE.PointLight(0xff2e3b, 1.2, 4.8, 1.6);
  birjaRedGlow.position.set(5.75, 2.45, -5.15);
  stage.add(birjaRedGlow);

  // Parked electric scooter by the stairs
  const scoot = new THREE.Group();
  scoot.position.set(-1.75, 0, -2.42);
  scoot.rotation.y = 0.42;
  part(scoot, BOX1, lambert(0x23262c), 0.16, 0.06, 0.72, 0, 0.11, 0, true, false);
  const stem = part(scoot, CYL6, lambert(0x2c3038), 0.05, 0.92, 0.05, 0, 0.55, 0.28, false, false);
  stem.rotation.x = -0.16;
  part(scoot, BOX1, lambert(0x22c55e), 0.36, 0.05, 0.05, 0, 0.98, 0.21, false, false);
  part(scoot, CYL8, lambert(0x16181d), 0.18, 0.06, 0.18, 0, 0.09, -0.28, false, false).rotation.z = Math.PI / 2;
  part(scoot, CYL8, lambert(0x16181d), 0.18, 0.06, 0.18, 0, 0.09,  0.30, false, false).rotation.z = Math.PI / 2;
  stage.add(scoot);

  // Upper entrance canopy & glowing amber sign
  const barEntry = new THREE.Group();
  barEntry.position.set(0.45, 2.0, -5.8);
  part(barEntry, BOX1, lambert(0x221d20), 2.8, 2.2, 0.6, 0, 1.1, 0, false, false);
  part(barEntry, BOX1, lambert(0xffb55a, { emissive: 0xff8c2b, emissiveIntensity: 1.15 }), 1.5, 1.45, 0.12, 0, 0.85, 0.32, false, false);
  part(barEntry, BOX1, lambert(0x1a171c), 2.3, 0.48, 0.18, 0, 1.98, 0.36, false, false);
  part(barEntry, BOX1, lambert(0xffd25a, { emissive: 0xffaa2b, emissiveIntensity: 1.4 }), 1.95, 0.20, 0.08, 0, 1.98, 0.46, false, false);
  stage.add(barEntry);

  // 4. Background Buildings
  const beigeBldg = new THREE.Group();
  beigeBldg.position.set(-14.5, 0, -9.5);
  beigeBldg.rotation.y = 0.18;
  part(beigeBldg, BOX1, lambert(0xd9c2a3), 7.8, 22, 6.4, 0, 11, 0, false, false);
  for (let fl = 2; fl <= 18; fl += 2.2) {
    for (let wx = -2.4; wx <= 2.4; wx += 2.4) {
      part(beigeBldg, BOX1, lambert(0x525d6b), 1.0, 1.2, 0.12, wx, fl, 3.22, false, false);
    }
  }
  stage.add(beigeBldg);

  const darkTower = new THREE.Group();
  darkTower.position.set(-4.2, 0, -10.8);
  darkTower.rotation.y = 0.12;
  const charMat = lambert(0x2d2e33);
  const darkGlass = lambert(0x3a4654, { emissive: 0x212c38, emissiveIntensity: 0.25 });
  part(darkTower, BOX1, charMat, 7.6, 26, 7.0, 0, 13, 0, false, false);
  part(darkTower, BOX1, lambert(0x25262b), 3.4, 26, 7.5, -2.5, 13, 0.35, false, false).rotation.y = 0.14;
  for (let y = 2.6; y <= 23.5; y += 2.5) {
    part(darkTower, BOX1, darkGlass, 7.8, 1.15, 7.15, 0, y, 0.08, false, false);
    if (y === 5.1 || y === 10.1 || y === 15.1) {
      part(darkTower, BOX1, lambert(0xffd78c, { emissive: 0xffb84d, emissiveIntensity: 0.85 }), 1.4, 1.0, 0.1, 1.4, y, 3.68, false, false);
    }
  }
  stage.add(darkTower);

  const whiteTower = new THREE.Group();
  whiteTower.position.set(4.6, 0, -12.4);
  whiteTower.rotation.y = -0.14;
  const glassMat = lambert(0x475c6e, { emissive: 0x283a4a, emissiveIntensity: 0.32 });
  const finMat = lambert(0xe8eaef);
  const darkBase = lambert(0x1f2229);
  part(whiteTower, BOX1, darkBase, 9.6, 2.4, 7.8, 0, 1.2, 0, false, false);
  part(whiteTower, BOX1, glassMat, 9.2, 29, 7.2, 0, 16.5, 0, false, false);
  for (let rx = -4.5; rx <= 4.55; rx += 0.68) {
    part(whiteTower, BOX1, finMat, 0.24, 29.5, 0.52, rx, 17.0, 3.62, false, false);
    part(whiteTower, BOX1, finMat, 0.24, 29.5, 0.52, rx, 17.0, -3.62, false, false);
  }
  for (let rz = -3.2; rz <= 3.3; rz += 0.82) {
    part(whiteTower, BOX1, finMat, 0.50, 29.5, 0.24, -4.62, 17.0, rz, false, false);
  }
  for (const [wx, wy] of [[-2.1, 6.2], [1.4, 9.5], [2.8, 5.4], [-0.7, 12.5]]) {
    part(whiteTower, BOX1, lambert(0xffe19c, { emissive: 0xffc65c, emissiveIntensity: 0.7 }), 0.45, 1.4, 0.08, wx, wy, 3.64, false, false);
  }
  stage.add(whiteTower);

  const rightTower = new THREE.Group();
  rightTower.position.set(14.2, 0, -11.2);
  rightTower.rotation.y = -0.35;
  part(rightTower, BOX1, lambert(0x6d747f), 8.2, 26, 6.8, 0, 13, 0, false, false);
  for (let y = 3.2; y <= 24.5; y += 1.25) {
    part(rightTower, BOX1, lambert(0xdedbd2), 8.7, 0.46, 7.3, 0, y, 0, false, false);
  }
  stage.add(rightTower);

  // 5. Lush Green Tbilisi Plane/Sycamore Street Trees
  function makeTree(x, z, scale = 1.0) {
    const t = new THREE.Group();
    t.position.set(x, 0, z);
    part(t, CYL6, lambert(0x52483f), 0.24 * scale, 3.4 * scale, 0.24 * scale, 0, 1.7 * scale, 0, true, true);
    const leafColors = [0x3b6e32, 0x4b823c, 0x2f5c28, 0x569144];
    const blobs = [
      [0, 3.8, 0, 1.85], [-0.85, 3.4, 0.35, 1.35], [0.9, 3.5, -0.25, 1.4],
      [0.2, 4.7, 0.15, 1.45], [-0.6, 4.4, -0.4, 1.25], [0.7, 4.3, 0.45, 1.2]
    ];
    blobs.forEach(([bx, by, bz, br], i) => {
      part(t, DODEC, lambert(leafColors[i % leafColors.length]),
        br * scale * 1.4, br * scale * 1.15, br * scale * 1.35,
        bx * scale, by * scale, bz * scale, false, false);
    });
    stage.add(t);
  }
  makeTree(-9.0, -3.5, 1.35);
  makeTree(-6.2, -4.7, 1.20);
  makeTree(-2.2, -4.6, 0.96);
  makeTree(7.7, -4.0, 1.15);
  makeTree(10.2, -2.9, 1.30);

  // 6. Modern Dark-Grey Curved Night Streetlamps Flanking the Birja ² Promenade
  const poleMat = lambert(0x23252a, { pbr: 'metal' });
  const bulbMat = lambert(0xfff1c9, { emissive: 0xffd17a, emissiveIntensity: 1.8 });
  for (const [lx, dir] of [[6.45, -1], [-6.65, 1]]) {
    const lamp = new THREE.Group();
    lamp.position.set(lx, 0, 1.65);
    part(lamp, CYL8, poleMat, 0.28, 1.6, 0.28, 0, 0.8, 0, false, false);
    part(lamp, CYL8, poleMat, 0.16, 4.8, 0.16, 0, 3.8, 0, false, false);
    const arm = part(lamp, BOX1, poleMat, 1.8, 0.10, 0.12, dir * 0.82, 5.9, -0.35, false, false);
    arm.rotation.z = -dir * 0.22;
    arm.rotation.y = dir * 0.35;
    part(lamp, BOX1, bulbMat, 0.46, 0.08, 0.22, dir * 1.65, 5.72, -0.68, false, false);
    addGlowHalo(lamp, dir * 1.65, 5.65, -0.68, 0xffd07a, 3.8, 0.72);
    stage.add(lamp);
  }
  // Warm glow spilling out of the Birja ² underground stairs & main upper doorway
  addGlowHalo(stage, 3.85, 1.35, -2.25, 0xffa64d, 3.4, 0.48);
  addGlowHalo(stage, 0.20, 2.55, -4.35, 0xffb866, 3.2, 0.42);

  // Contact AO along stairs/curbs & reflective wet Tbilisi night puddles on stone tiles
  addWallAO(stage, 0, -2.15, 22, 0.95);
  addPuddles(stage, [
    [-4.2,  0.95, 1.15, 0.48,  0.15],
    [ 2.8,  1.25, 0.92, 0.40, -0.22],
    [ 5.4, -0.65, 0.80, 0.36,  0.10]
  ]);

  return stage;
}

// Stage 2: «БЮРО» — Iconic Old-Tbilisi Stone Archway Bar (from Reference Photo!)
function buildBuroStage() {
  const stage = new THREE.Group();
  stage.visible = false;
  scene.add(stage);

  // Procedural Gritty Old-Tbilisi Asphalt Street Texture
  function makeAsphaltTex() {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 512;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#5c5955';
    ctx.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 9000; i++) {
      const gx = hash(i, 3) % 512, gy = hash(i, 9) % 512;
      const v = 64 + (hash(i, 17) % 56);
      ctx.fillStyle = `rgb(${v + 4},${v + 2},${v - 2})`;
      ctx.fillRect(gx, gy, 1 + (i % 3), 1 + (i % 2));
    }
    // Subtle warm patch & hairline asphalt crack
    ctx.strokeStyle = 'rgba(30,28,26,0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(40, 180); ctx.lineTo(145, 205); ctx.lineTo(260, 195); ctx.lineTo(390, 230);
    ctx.stroke();
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(8, 4);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // Procedural Textured Old-Tbilisi Stucco & Stone Wall Texture
  function makeStuccoTex(baseHex = '#525250') {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 256;
    const ctx = c.getContext('2d');
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 4500; i++) {
      const gx = hash(i, 13) % 256, gy = hash(i, 29) % 256;
      ctx.fillStyle = i % 2 ? 'rgba(255,248,236,0.06)' : 'rgba(18,18,22,0.10)';
      ctx.fillRect(gx, gy, 2 + (i % 4), 2 + (i % 3));
    }
    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(3, 2);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // Signature Left Interior Wall Mural: White canvas with swirling black calligraphy & bold "BURO"!
  function makeBuroMuralTex() {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 512;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f3eadb';
    ctx.fillRect(0, 0, 512, 512);
    // Bold organic swirling black curves (matching the photo's left wall artwork!)
    ctx.strokeStyle = '#1b1918';
    ctx.lineCap = 'round';
    for (let i = 0; i < 5; i++) {
      ctx.lineWidth = 14 - i * 2;
      ctx.beginPath();
      ctx.moveTo(40 + i * 32, 480);
      ctx.bezierCurveTo(60 + i * 20, 310, 260 - i * 18, 250, 120 + i * 48, 70);
      ctx.stroke();
    }
    ctx.fillStyle = '#1b1918';
    ctx.font = '900 108px "Montserrat", "Arial Black", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('BURO', 270, 225);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // Left Glass Storefront Decal: stacked white "BU / RO" + cool blue neon reflection!
  function makeBuroGlassTex() {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 384;
    const ctx = c.getContext('2d');
    ctx.fillStyle = 'rgba(18, 26, 36, 0.72)';
    ctx.fillRect(0, 0, 256, 384);
    // Subtle cyan neon reflection inside the glass
    const g = ctx.createRadialGradient(110, 115, 10, 110, 115, 95);
    g.addColorStop(0, 'rgba(90, 225, 255, 0.48)');
    g.addColorStop(1, 'rgba(90, 225, 255, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 240);
    // Crisp white stacked "BU" / "RO" door lettering
    ctx.fillStyle = '#ffffff';
    ctx.font = '900 66px "Montserrat", "Arial Black", sans-serif';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('BU', 238, 215);
    ctx.fillText('RO', 238, 282);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  // 1. Gritty Old-Tbilisi Asphalt Street & Warm Interior Threshold Floor
  const asphaltMat = new THREE.MeshStandardMaterial({ map: makeAsphaltTex(), roughness: 0.92, metalness: 0.02 });
  const street = new THREE.Mesh(new THREE.BoxGeometry(36, 0.20, 14), asphaltMat);
  street.position.set(0, -0.10, 3.6);
  street.receiveShadow = true;
  stage.add(street);

  // Light concrete threshold strip & dark entrance doormat right in front of the archway
  part(stage, BOX1, lambert(0xaca498), 7.2, 0.04, 0.75, 0, 0.005, -2.95, false, true);
  part(stage, BOX1, lambert(0x3a3532), 1.45, 0.025, 0.62, 0.15, 0.015, -3.15, false, true);
  // Warm interior limestone/wood ground floor extending deep into the bar
  part(stage, BOX1, lambert(0xdcc7a4), 8.6, 0.20, 7.6, 0, -0.095, -6.9, false, true);

  // 2. Iconic Rustic Old-Tbilisi Stone Archway Facade (z = -3.35)
  const archZ = -3.35;
  const stuccoMat = new THREE.MeshStandardMaterial({ map: makeStuccoTex('#4f5050'), roughness: 0.90 });
  const darkIron = lambert(0x1b1e23);
  const stonePalette = [0xcab696, 0xb9a282, 0xd4c3a4, 0xa89274, 0x998873];

  const archR = 2.48;
  const archCY = 1.66;

  // Upper facade wall above the arch (y: 4.35..11.2) & wide left/right street facade wings
  part(stage, BOX1, stuccoMat, 36, 7.0, 0.65, 0, 7.85, archZ, false, true);
  // Left & right side piers framing the central archway opening (x = -2.50..+2.50)
  part(stage, BOX1, stuccoMat, 14.5, 4.5, 0.65, -9.85, 2.25, archZ, true, true);
  part(stage, BOX1, stuccoMat, 14.5, 4.5, 0.65,  9.85, 2.25, archZ, true, true);
  // Clean spandrel wedges kept strictly outside the curved arch opening
  for (const s of [-1, 1]) {
    part(stage, BOX1, stuccoMat, 1.35, 1.55, 0.65, s * 2.85, 3.80, archZ, false, true);
    part(stage, BOX1, stuccoMat, 1.10, 0.95, 0.65, s * 2.25, 4.25, archZ, false, true);
  }
  // Rustic stone ledge cornice high above the arch
  part(stage, BOX1, lambert(0x454749), 5.2, 0.44, 0.84, -0.30, 5.55, archZ + 0.14, true, false);

  // Curved Inner Molding Arch Ring + 19 Sculpted Rustic Limestone Voussoirs fanning cleanly around the opening!
  const innerRing = new THREE.Mesh(new THREE.TorusGeometry(archR + 0.08, 0.14, 10, 30, Math.PI), lambert(0x6e6a64));
  innerRing.position.set(0, archCY, archZ + 0.30);
  stage.add(innerRing);
  const darkRim = new THREE.Mesh(new THREE.TorusGeometry(archR - 0.04, 0.075, 8, 30, Math.PI), darkIron);
  darkRim.position.set(0, archCY, archZ + 0.34);
  stage.add(darkRim);
  // Vertical stone jamb pillars down to street level
  for (const s of [-1, 1]) {
    part(stage, BOX1, lambert(0x6c6862), 0.30, 1.85, 0.72, s * (archR + 0.08), 0.90, archZ + 0.06, true, true);
    part(stage, BOX1, darkIron, 0.11, 1.78, 0.20, s * (archR - 0.04), 0.88, archZ + 0.32, false, false);
  }

  // Sculpted Irregular Sandstone Voussoir Stones radiating tightly around the stone arch!
  for (let i = 0; i <= 18; i++) {
    const a = (i / 18) * Math.PI;
    const h = hash(i, 7);
    const rr = archR + 0.42 + (h % 3) * 0.03;
    const vx = Math.cos(a) * rr;
    const vy = archCY + Math.sin(a) * rr;
    const stone = part(
      stage, BOX1, lambert(stonePalette[h % stonePalette.length]),
      0.38 + (h % 2) * 0.07, 0.62 + (h % 3) * 0.09, 0.28 + (h % 2) * 0.07,
      vx, vy, archZ + 0.24, true, true
    );
    stone.rotation.z = a - Math.PI / 2;
  }
  // Irregular rustic stone blocks cladding the lower right facade behind the glass door (matching the photo!)
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 3; col++) {
      const h = hash(row * 7 + col, 19);
      const sx = 3.15 + col * 0.66 + (row % 2) * 0.20;
      const sy = 0.42 + row * 0.64;
      part(stage, BOX1, lambert(stonePalette[h % stonePalette.length]), 0.58, 0.56, 0.18 + (h % 2) * 0.06, sx, sy, archZ + 0.22, false, true);
    }
  }

  // Flanking Arched Black-Iron & Glass Storefront Doors (left x = -4.05, right x = +4.05)
  const buroGlassMat = new THREE.MeshStandardMaterial({ map: makeBuroGlassTex(), transparent: true, opacity: 0.90, roughness: 0.14, metalness: 0.25 });
  const rightGlassMat = new THREE.MeshStandardMaterial({ color: 0x222c38, transparent: true, opacity: 0.56, roughness: 0.12, metalness: 0.30 });

  // Left Glass Arch Storefront with "BU / RO" white window lettering
  const leftStore = new THREE.Group();
  leftStore.position.set(-4.08, 0, archZ + 0.34);
  const leftPane = new THREE.Mesh(new THREE.PlaneGeometry(2.45, 3.25), buroGlassMat);
  leftPane.position.set(0, 1.64, 0.02);
  leftStore.add(leftPane);
  part(leftStore, BOX1, darkIron, 0.10, 3.35, 0.14, -1.22, 1.68, 0.03, false, false);
  part(leftStore, BOX1, darkIron, 0.10, 3.35, 0.14,  1.22, 1.68, 0.03, false, false);
  part(leftStore, BOX1, darkIron, 0.08, 3.35, 0.12,  0.08, 1.68, 0.03, false, false);
  part(leftStore, BOX1, darkIron, 2.52, 0.09, 0.14,  0,    2.32, 0.04, false, false);
  part(leftStore, BOX1, darkIron, 2.52, 0.12, 0.16,  0,    0.06, 0.04, false, false);
  const lArchBar = new THREE.Mesh(new THREE.TorusGeometry(1.32, 0.055, 8, 20, Math.PI * 0.58), darkIron);
  lArchBar.position.set(-0.08, 2.28, 0.04);
  leftStore.add(lArchBar);
  stage.add(leftStore);

  // Right Arched Glass Door revealing rustic stone masonry behind it
  const rightStore = new THREE.Group();
  rightStore.position.set(4.08, 0, archZ + 0.34);
  const rightPane = new THREE.Mesh(new THREE.PlaneGeometry(2.45, 3.25), rightGlassMat);
  rightPane.position.set(0, 1.64, 0.02);
  rightStore.add(rightPane);
  part(rightStore, BOX1, darkIron, 0.10, 3.35, 0.14, -1.22, 1.68, 0.03, false, false);
  part(rightStore, BOX1, darkIron, 0.10, 3.35, 0.14,  1.22, 1.68, 0.03, false, false);
  part(rightStore, BOX1, darkIron, 0.08, 3.35, 0.12, -0.05, 1.68, 0.03, false, false);
  part(rightStore, BOX1, darkIron, 2.52, 0.09, 0.14,  0,    2.32, 0.04, false, false);
  part(rightStore, BOX1, darkIron, 2.52, 0.12, 0.16,  0,    0.06, 0.04, false, false);
  const rArchBar = new THREE.Mesh(new THREE.TorusGeometry(1.32, 0.055, 8, 20, Math.PI * 0.58), darkIron);
  rArchBar.position.set(0.08, 2.28, 0.04);
  rArchBar.rotation.z = Math.PI * 0.42;
  rightStore.add(rArchBar);
  stage.add(rightStore);

  // Hanging Vintage Keystone Lantern with Cool Cyan-White Glow (prominently framed at arch crown!)
  const CONE_B = new THREE.ConeGeometry(0.5, 1, 12);
  const lantern = new THREE.Group();
  lantern.position.set(0, archCY + archR + 0.36, archZ + 0.56);
  part(lantern, CYL6, darkIron, 0.045, 0.48, 0.045, 0, 0.38, 0, false, false);
  part(lantern, CONE_B, darkIron, 0.30, 0.16, 0.30, 0, 0.14, 0, false, false);
  part(lantern, CYL8, lambert(0xdaf7ff, { emissive: 0x8be9ff, emissiveIntensity: 2.3 }), 0.22, 0.30, 0.22, 0, -0.05, 0, false, false);
  part(lantern, CONE_B, darkIron, 0.12, 0.12, 0.12, 0, -0.23, 0, false, false).rotation.x = Math.PI;
  stage.add(lantern);
  const lanternLight = new THREE.PointLight(0x9ceeff, 1.8, 6.5, 1.5);
  lanternLight.position.set(0, archCY + archR + 0.25, archZ + 0.85);
  stage.add(lanternLight);

  // Iconic Outdoor Tbilisi AC Units (Upper-Left "BAUF" & Upper-Right "Gree" — framed cleanly in view!)
  function makeACUnit(x, y, z) {
    const ac = new THREE.Group();
    ac.position.set(x, y, z);
    part(ac, BOX1, lambert(0xe4e5e8), 1.26, 0.78, 0.44, 0, 0, 0, true, false);
    part(ac, CYL8, lambert(0x2a2d34), 0.58, 0.06, 0.58, -0.22, -0.02, 0.21, false, false).rotation.x = Math.PI / 2;
    for (let r = -0.20; r <= 0.20; r += 0.10) {
      part(ac, BOX1, lambert(0x525660), 0.56, 0.022, 0.04, -0.22, r, 0.24, false, false);
    }
    part(ac, BOX1, lambert(0x3a3e47), 0.28, 0.11, 0.04, 0.34, 0.21, 0.22, false, false);
    part(ac, BOX1, darkIron, 0.06, 0.06, 0.48, -0.40, -0.43, 0, false, false);
    part(ac, BOX1, darkIron, 0.06, 0.06, 0.48,  0.40, -0.43, 0, false, false);
    stage.add(ac);
  }
  makeACUnit(-3.85, 3.85, archZ + 0.52);
  makeACUnit( 3.92, 4.10, archZ + 0.52);

  // 3. Warm Golden Two-Story BURO Bar Interior Visible Through the Archway!
  const interior = new THREE.Group();
  interior.position.set(0, 0, archZ - 0.15);
  stage.add(interior);

  const creamWall = lambert(0xf2e4cc, { emissive: 0x5c3e20, emissiveIntensity: 0.22 });
  const woodBeam = lambert(0x59361d);
  const warmWood = lambert(0x9e6a3b);
  const mustardChair = lambert(0xe4a826);

  // Interior walls & ceiling shell (depth 5.2 units behind arch)
  part(interior, BOX1, creamWall, 0.25, 4.9, 5.8, -2.55, 2.45, -2.8, false, true); // left inner wall
  part(interior, BOX1, lambert(0x8c8780), 0.25, 4.9, 5.8,  2.55, 2.45, -2.8, false, true); // right concrete wall
  part(interior, BOX1, lambert(0x4a382b), 5.4, 4.9, 0.25,  0,    2.45, -5.65, false, true); // deep back wall
  part(interior, BOX1, creamWall, 5.4, 0.25, 5.8, 0, 4.55, -2.8, false, false); // arch ceiling
  // Slatted dark-wood ceiling beams over the 2nd floor bar
  for (let bz = -2.2; bz >= -5.2; bz -= 0.42) {
    part(interior, BOX1, woodBeam, 5.0, 0.15, 0.14, 0, 3.95, bz, false, false);
  }

  // Left inner wall signature "BURO" calligraphic mural!
  const mural = new THREE.Mesh(new THREE.PlaneGeometry(1.95, 1.85), new THREE.MeshStandardMaterial({ map: makeBuroMuralTex(), roughness: 0.72 }));
  mural.position.set(-2.38, 2.25, -1.25);
  mural.rotation.y = Math.PI / 2;
  interior.add(mural);

  // Right inner concrete wall framed art posters
  for (const [pz, col] of [[-1.2, 0xd46a3e], [-2.2, 0x3b6ea5]]) {
    part(interior, BOX1, darkIron, 0.06, 0.80, 0.60, 2.40, 2.45, pz, false, false);
    part(interior, BOX1, lambert(col, { emissive: col, emissiveIntensity: 0.25 }), 0.07, 0.68, 0.48, 2.38, 2.45, pz, false, false);
  }

  // Ground-Floor Cozy Dining Alcove: Slatted vertical wooden balustrade, tables & mustard-yellow chairs!
  part(interior, BOX1, warmWood, 3.05, 0.09, 0.09, -0.50, 1.48, -4.25, false, false);
  for (let sx = -1.95; sx <= 0.90; sx += 0.22) {
    part(interior, BOX1, warmWood, 0.055, 1.48, 0.055, sx, 0.74, -4.25, false, false);
  }
  part(interior, BOX1, warmWood, 1.12, 0.07, 1.60, -0.52, 0.76, -3.15, false, true);
  part(interior, BOX1, woodBeam, 0.10, 0.74, 0.10, -0.52, 0.37, -3.15, false, false);
  for (let cz = -2.1; cz >= -3.9; cz -= 0.56) {
    for (const cx of [-1.62, 0.52]) {
      part(interior, BOX1, mustardChair, 0.40, 0.07, 0.40, cx, 0.45, cz, false, false);
      part(interior, BOX1, mustardChair, 0.08, 0.46, 0.40, cx + (cx < 0 ? -0.17 : 0.17), 0.68, cz, false, false);
      part(interior, BOX1, woodBeam, 0.05, 0.45, 0.05, cx - 0.15, 0.22, cz - 0.15, false, false);
      part(interior, BOX1, woodBeam, 0.05, 0.45, 0.05, cx + 0.15, 0.22, cz + 0.15, false, false);
    }
  }
  part(interior, BOX1, lambert(0x2a2725), 0.95, 1.95, 0.12, 1.45, 0.98, -4.85, false, false);

  // Right Interior Staircase leading up to the 2nd floor mezzanine!
  for (let st = 0; st < 8; st++) {
    part(interior, BOX1, warmWood, 0.92, 0.15, 0.34, 1.88, 0.13 + st * 0.24, -0.85 - st * 0.30, false, true);
  }
  const intRail = part(interior, BOX1, darkIron, 0.05, 0.05, 2.8, 1.42, 1.64, -2.0, false, false);
  intRail.rotation.x = 0.65;

  // Mezzanine / 2nd-Floor Balcony & Glowing Cocktail Bar Counter!
  part(interior, BOX1, lambert(0x3a2a1e), 5.1, 0.20, 3.4, 0, 1.98, -3.95, false, true);
  part(interior, BOX1, darkIron, 3.85, 0.065, 0.065, -0.48, 2.88, -2.35, false, false);
  for (let rx = -2.32; rx <= 1.38; rx += 0.25) {
    part(interior, BOX1, darkIron, 0.032, 0.86, 0.032, rx, 2.44, -2.35, false, false);
  }
  part(interior, BOX1, warmWood, 3.55, 0.13, 0.68, -0.32, 2.98, -3.35, false, false);
  part(interior, BOX1, lambert(0xffe19c, { emissive: 0xffb347, emissiveIntensity: 1.35 }), 3.4, 0.48, 0.10, -0.32, 3.28, -4.45, false, false);
  const bottleCols = [0x42b883, 0xf59e0b, 0xef4444, 0x3b82f6, 0xfbbf24, 0xa855f7, 0x22c55e];
  for (let b = 0; b < 9; b++) {
    part(interior, CYL6, lambert(bottleCols[b % bottleCols.length], { emissive: bottleCols[b % bottleCols.length], emissiveIntensity: 0.35 }), 0.075, 0.32, 0.075, -1.65 + b * 0.33, 3.26, -4.22, false, false);
  }
  part(interior, CYL6, lambert(0xd9e4ec), 0.15, 0.24, 0.15, 0.32, 3.16, -3.28, false, false);
  part(interior, DODEC, lambert(0x528c45), 0.32, 0.26, 0.32, 0.32, 3.38, -3.28, false, false);
  part(interior, DODEC, lambert(0xfff1c9, { emissive: 0xffe4a0, emissiveIntensity: 0.4 }), 0.22, 0.18, 0.22, 0.32, 3.48, -3.24, false, false);

  // Dazzling Golden Crystal Chandelier Hanging Inside the Arch!
  const chand = new THREE.Group();
  chand.position.set(0.32, 3.68, -1.55);
  part(chand, CYL6, lambert(0xd4af37), 0.04, 0.85, 0.04, 0, 0.50, 0, false, false);
  const crystalMat = lambert(0xfff8dc, { emissive: 0xffe49e, emissiveIntensity: 2.1 });
  part(chand, CYL8, crystalMat, 1.08, 0.24, 1.08, 0,  0.04, 0, false, false);
  part(chand, CYL8, crystalMat, 0.84, 0.22, 0.84, 0, -0.15, 0, false, false);
  part(chand, CONE_B, crystalMat, 0.56, 0.20, 0.56, 0, -0.32, 0, false, false).rotation.x = Math.PI;
  interior.add(chand);

  // Warm golden interior bar lights spilling out of the archway onto the street!
  const buroChandelierLight = new THREE.PointLight(0xffd78c, 3.4, 14, 1.35);
  buroChandelierLight.position.set(0.25, 3.65, archZ - 1.35);
  stage.add(buroChandelierLight);
  const buroInteriorFill = new THREE.PointLight(0xffae52, 2.4, 11, 1.45);
  buroInteriorFill.position.set(-0.2, 1.85, archZ - 3.6);
  stage.add(buroInteriorFill);

  // 4. Signature Street-Level Props Right Outside the Arch (kept cleanly behind passerby lane at z <= -2.35!)

  // (A) Left Sidewalk Bistro Café Table & Vintage Bentwood Chairs
  const patio = new THREE.Group();
  patio.position.set(-3.15, 0, -2.55);
  const bistroWood = lambert(0x4a2f1d);
  part(patio, CYL8, bistroWood, 0.92, 0.06, 0.92, 0, 0.74, 0, true, true);
  part(patio, CYL6, darkIron, 0.09, 0.72, 0.09, 0, 0.37, 0, false, false);
  part(patio, CYL8, darkIron, 0.45, 0.05, 0.45, 0, 0.025, 0, false, false);
  // Drinks & candle on the table
  part(patio, CYL6, lambert(0xf5efe2), 0.08, 0.14, 0.08, -0.18, 0.84, 0.12, false, false);
  part(patio, CYL6, lambert(0xffb84d, { emissive: 0xff9822, emissiveIntensity: 1.5 }), 0.06, 0.12, 0.06, 0.16, 0.83, -0.08, false, false);
  for (const [cx, cz, ry] of [[-0.68, 0.05, 1.4], [0.15, 0.56, 3.0], [0.68, -0.08, -1.5]]) {
    const ch = new THREE.Group();
    ch.position.set(cx, 0, cz);
    ch.rotation.y = ry;
    part(ch, CYL8, bistroWood, 0.42, 0.05, 0.42, 0, 0.46, 0, true, false);
    part(ch, BOX1, bistroWood, 0.38, 0.46, 0.05, 0, 0.71, -0.18, true, false);
    for (const [lx, lz] of [[-0.14, -0.14], [0.14, -0.14], [-0.14, 0.14], [0.14, 0.14]]) {
      part(ch, CYL6, bistroWood, 0.04, 0.46, 0.04, lx, 0.23, lz, false, false);
    }
    patio.add(ch);
  }
  stage.add(patio);

  // (B) Iconic Crimson-Red Road Bicycle Parked Right of the Archway!
  const bike = new THREE.Group();
  bike.position.set(2.55, 0, -2.56);
  bike.rotation.y = -0.34;
  const bikeRed = lambert(0xd6242c);
  const bikeTire = lambert(0x181a1f);
  const bikeChrome = lambert(0xcfd5de);
  // Thin front & rear spoked road wheels
  for (const wx of [-0.52, 0.52]) {
    const w = new THREE.Mesh(new THREE.TorusGeometry(0.35, 0.028, 8, 22), bikeTire);
    w.position.set(wx, 0.36, 0);
    w.castShadow = true;
    bike.add(w);
    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.31, 0.014, 6, 18), bikeChrome);
    rim.position.set(wx, 0.36, 0);
    bike.add(rim);
    part(bike, CYL6, bikeChrome, 0.06, 0.08, 0.06, wx, 0.36, 0, false, false).rotation.x = Math.PI / 2;
  }
  // Red diamond road frame + fork + drop handlebars + saddle
  const topTube = part(bike, CYL6, bikeRed, 0.036, 0.58, 0.036, 0.02, 0.74, 0, true, false); topTube.rotation.z = Math.PI / 2 - 0.08;
  const downTube = part(bike, CYL6, bikeRed, 0.040, 0.64, 0.040, 0.14, 0.52, 0, true, false); downTube.rotation.z = -0.78;
  const seatTube = part(bike, CYL6, bikeRed, 0.036, 0.56, 0.036, -0.18, 0.62, 0, false, false); seatTube.rotation.z = 0.25;
  const fork = part(bike, CYL6, bikeRed, 0.034, 0.54, 0.034, 0.43, 0.57, 0, false, false); fork.rotation.z = 0.32;
  const stay = part(bike, CYL6, bikeRed, 0.028, 0.52, 0.028, -0.36, 0.53, 0, false, false); stay.rotation.z = -0.62;
  part(bike, BOX1, bikeTire, 0.24, 0.055, 0.11, -0.26, 0.92, 0, false, false); // saddle
  part(bike, CYL6, bikeTire, 0.03, 0.38, 0.03, 0.34, 0.85, 0, false, false).rotation.x = Math.PI / 2; // handlebar
  part(bike, CYL6, lambert(0x20242c), 0.065, 0.18, 0.065, 0.08, 0.52, 0, false, false).rotation.z = -0.78; // water bottle
  stage.add(bike);

  // (C) Small Round Wooden Side Stool/Table with Ashtray next to the Bicycle!
  const stool = new THREE.Group();
  stool.position.set(3.85, 0, -2.50);
  const paleWood = lambert(0xd9b675);
  part(stool, CYL8, paleWood, 0.44, 0.05, 0.44, 0, 0.54, 0, true, true);
  part(stool, CYL6, lambert(0x23262d), 0.12, 0.04, 0.12, 0.04, 0.58, 0.02, false, false); // ashtray
  for (const [lx, lz] of [[-0.13, -0.13], [0.13, -0.13], [-0.13, 0.13], [0.13, 0.13]]) {
    part(stool, CYL6, paleWood, 0.04, 0.54, 0.04, lx, 0.27, lz, false, false);
  }
  stage.add(stool);

  // 5. Flanking Old-Tbilisi Courtyard Details (Warm Upstairs Windows, Drainpipes & Potted Shrubs for 3D Orbit!)
  for (const side of [-1, 1]) {
    // Classic dark vertical rainwater drainpipe
    part(stage, CYL6, darkIron, 0.11, 10.5, 0.11, side * 5.95, 5.2, archZ + 0.42, false, false);
    // Warm lit Old-Tbilisi wooden-shuttered upper windows
    for (const wx of [side * 7.8, side * 11.4]) {
      part(stage, BOX1, lambert(0x2a2624), 1.65, 2.35, 0.18, wx, 6.2, archZ + 0.34, false, false);
      part(stage, BOX1, lambert(0xffd288, { emissive: 0xffa644, emissiveIntensity: 0.72 }), 1.32, 1.98, 0.10, wx, 6.2, archZ + 0.40, false, false);
      // Small wrought-iron balcony railing
      part(stage, BOX1, darkIron, 1.95, 0.10, 0.65, wx, 5.05, archZ + 0.62, false, false);
      part(stage, BOX1, darkIron, 1.95, 0.06, 0.06, wx, 5.85, archZ + 0.90, false, false);
    }
    // Cozy street terracotta planter pot on the far edges
    part(stage, CYL8, lambert(0x9a563c, { pbr: 'plaster' }), 0.65, 0.62, 0.65, side * 7.4, 0.31, -2.55, true, true);
    part(stage, DODEC, lambert(0x3a6832, { pbr: 'foliage' }), 0.95, 0.95, 0.95, side * 7.4, 0.95, -2.55, false, false);
  }

  // Nocturnal glow halos on BURO arch keystone lantern, interior chandelier, cyan sign & flanking wall lanterns
  addGlowHalo(stage, 0.0, 4.05, archZ + 0.55, 0xffe09a, 2.8, 0.68);
  addGlowHalo(stage, 0.1, 3.65, archZ - 1.15, 0xffc66e, 3.6, 0.55);
  addGlowHalo(stage, -2.55, 2.35, archZ + 0.48, 0x52e5ec, 2.6, 0.40);
  for (const side of [-1, 1]) {
    part(stage, BOX1, darkIron, 0.18, 0.28, 0.22, side * 5.2, 3.55, archZ + 0.44, false, false);
    part(stage, BOX1, lambert(0xffe6b0, { emissive: 0xffc266, emissiveIntensity: 1.6 }), 0.12, 0.20, 0.12, side * 5.2, 3.53, archZ + 0.54, false, false);
    addGlowHalo(stage, side * 5.2, 3.53, archZ + 0.62, 0xffc872, 2.6, 0.62);
  }

  // Atmospheric night puddles reflecting the BURO chandelier & street lanterns + wall contact AO!
  addWallAO(stage, 0, -3.15, 22, 1.05);
  addPuddles(stage, [
    [-3.1,  0.65, 1.25, 0.52,  0.18],
    [ 0.4,  1.10, 1.40, 0.55, -0.10],
    [ 3.9,  0.35, 1.00, 0.42,  0.24],
    [-5.8, -0.85, 0.85, 0.38, -0.15]
  ]);

  return stage;
}

// Stage 3: «PODDON» — Iconic Old-Tbilisi Pallet-Sign Bar, Stickered Arched Door & Courtyard Steps
function buildPoddonStage() {
  const stage = new THREE.Group();
  scene.add(stage);

  // 1. Blue-grey stone courtyard paving tiles (fast textured Lambert)
  const cols = 30, rows = 9;
  const tileGeo = new THREE.BoxGeometry(0.76, 0.14, 0.62);
  const tileMat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    map: ENV_PBR.stone.map
  });
  const tiles = new THREE.InstancedMesh(tileGeo, tileMat, cols * rows);
  tiles.receiveShadow = true;
  const tilePal = [0x878f9a, 0x7c8490, 0x9198a3, 0x737b86, 0x8b929d];
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const h = hash(c + 41, r + 13);
      const x = (c - (cols - 1) / 2) * 0.78 + (r % 2) * 0.18;
      const z = -2.55 + r * 0.64;
      dummy.position.set(x, -0.07 + (h % 3) * 0.004, z);
      dummy.updateMatrix();
      tiles.setMatrixAt(idx, dummy.matrix);
      col.setHex(tilePal[h % tilePal.length]);
      tiles.setColorAt(idx, col);
      idx++;
    }
  }
  tiles.instanceMatrix.needsUpdate = true;
  if (tiles.instanceColor) tiles.instanceColor.needsUpdate = true;
  stage.add(tiles);

  // Foreground street continuation & side asphalt roadway
  part(stage, BOX1, lambert(0x7c8086), 44, 0.20, 12, 0, -0.14, 8.2, false, true);
  part(stage, BOX1, lambert(0x9ea2a6), 16, 0.28, 20, -13.5, 0.05, -2.0, false, true);

  // Curved concrete retaining curb on the left (curving around the sunken courtyard)
  const curbMat = lambert(0x989996);
  const curbCap = lambert(0xb4b3ae);
  for (let i = 0; i < 9; i++) {
    const a = -0.35 + i * 0.24;
    const cx = -6.15 + Math.cos(a) * 1.65;
    const cz = -1.65 + Math.sin(a) * 3.15;
    const seg = part(stage, BOX1, curbMat, 0.34, 0.56, 0.92, cx, 0.24, cz, true, true);
    seg.rotation.y = -a * 0.72;
    const cap = part(stage, BOX1, curbCap, 0.40, 0.10, 0.94, cx, 0.54, cz, false, true);
    cap.rotation.y = -a * 0.72;
  }

  // 2. Main Old-Tbilisi Warm Sandy-Beige Stone Facade (z = -2.95)
  const wallZ = -2.95;
  const stoneMain = lambert(0xcab59e);
  const stoneAlt = lambert(0xbfa992);
  const stoneLight = lambert(0xd4c1ab);
  const stoneJoint = lambert(0x7e6d5b);
  const plinthMat = lambert(0x787672);
  const corniceMat = lambert(0xebe4d6);
  const upperPlaster = lambert(0xede6d8);

  // Base continuous stone backing wall + bright creamy upper floor
  part(stage, BOX1, stoneMain, 26, 3.85, 0.65, 1.5, 1.925, wallZ - 0.35, false, true);
  part(stage, BOX1, upperPlaster, 28, 7.5, 0.70, 1.5, 7.65, wallZ - 0.30, false, true);
  // Protruding creamy-white horizontal cornice ledge above the stone blocks
  part(stage, BOX1, corniceMat, 27, 0.24, 0.36, 1.5, 3.92, wallZ + 0.08, true, true);
  part(stage, BOX1, lambert(0xd8cfc0), 27, 0.10, 0.28, 1.5, 3.76, wallZ + 0.05, false, true);
  // Dark grey bottom stone plinth along ground
  part(stage, BOX1, plinthMat, 24, 0.32, 0.12, 1.5, 0.16, wallZ + 0.03, false, true);

  // Sculpted ashlar stone blocks & mortar joints matching the photo's masonry
  const blocks = [
    // Left pier next to drainpipe & door
    [-3.75, 2.05, 1.55, 3.45, stoneAlt],
    [-2.42, 1.95, 0.92, 3.50, stoneLight],
    // Above door arch
    [-1.20, 3.36, 1.72, 0.72, stoneMain],
    // Right of door / behind & above PODDON pallet
    [0.85,  2.95, 2.25, 1.48, stoneLight],
    [3.18,  2.95, 2.25, 1.48, stoneMain],
    [5.55,  2.95, 2.35, 1.48, stoneAlt],
    [0.85,  1.25, 2.25, 1.78, stoneAlt],
    [3.18,  1.25, 2.25, 1.78, stoneLight],
    [5.55,  1.25, 2.35, 1.78, stoneMain],
    [8.20,  2.05, 2.80, 3.45, stoneAlt]
  ];
  for (const [bx, by, bw, bh, mat] of blocks) {
    part(stage, BOX1, mat, bw - 0.04, bh - 0.04, 0.08, bx, by, wallZ + 0.02, false, true);
  }
  // Subtle dark horizontal & vertical seam lines
  part(stage, BOX1, stoneJoint, 11.5, 0.03, 0.04, 3.5, 2.18, wallZ + 0.05, false, false);
  for (const jx of [-2.88, -0.32, 2.02, 4.35, 6.75]) {
    part(stage, BOX1, stoneJoint, 0.03, 3.65, 0.04, jx, 1.90, wallZ + 0.05, false, false);
  }

  // 3. Arched Wooden Door Covered in Stickers + Black Wrought-Iron Scrollwork (doorX = -1.20)
  const doorX = -1.20;
  const doorGrp = new THREE.Group();
  doorGrp.position.set(doorX, 0, wallZ + 0.085);
  stage.add(doorGrp);

  const woodDark = lambert(0x523722);
  const woodMid = lambert(0x6e4b30);
  const woodTrim = lambert(0x825a39);
  const ironBlack = lambert(0x18191e);

  // Recessed stone arch jamb shadow (cleanly in front of stone wall & joints at wallZ + 0.07)
  part(doorGrp, BOX1, lambert(0x3a322c), 1.66, 2.32, 0.06, 0, 1.16, 0.00, false, true);
  const jambArch = new THREE.Mesh(new THREE.CircleGeometry(0.83, 24, 0, Math.PI), lambert(0x3a322c));
  jambArch.position.set(0, 2.32, 0.036);
  doorGrp.add(jambArch);

  // Wooden arched door surround
  part(doorGrp, BOX1, woodMid, 1.48, 2.30, 0.05, 0, 1.15, 0.045, false, true);
  const doorTopWood = new THREE.Mesh(new THREE.CircleGeometry(0.74, 24, 0, Math.PI), woodMid);
  doorTopWood.position.set(0, 2.30, 0.078);
  doorGrp.add(doorTopWood);
  // Sculpted wooden outer arch molding
  const archRim = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.065, 8, 24, Math.PI), woodTrim);
  archRim.position.set(0, 2.30, 0.125);
  doorGrp.add(archRim);
  // Side wooden door stiles & mid horizontal rail (cleanly proud of the glass plane)
  part(doorGrp, BOX1, woodTrim, 0.11, 2.30, 0.09, -0.68, 1.15, 0.095, true, true);
  part(doorGrp, BOX1, woodTrim, 0.11, 2.30, 0.09,  0.68, 1.15, 0.095, true, true);
  part(doorGrp, BOX1, woodTrim, 1.48, 0.11, 0.10,  0,    1.04, 0.105, true, true);

  // Lower carved wooden door panel with recessed molding & diamond boss (distinct stepped Z layers)
  part(doorGrp, BOX1, woodDark, 1.12, 0.84, 0.03, 0, 0.52, 0.088, false, true);
  part(doorGrp, BOX1, woodMid,  0.90, 0.64, 0.03, 0, 0.52, 0.112, false, true);
  const boss = part(doorGrp, BOX1, woodTrim, 0.38, 0.38, 0.028, 0, 0.52, 0.134, false, false);
  boss.rotation.z = Math.PI / 4;
  // Brass keyhole & tiny vintage knobs
  part(doorGrp, CYL8, lambert(0xb89652), 0.06, 0.06, 0.06, -0.14, 0.96, 0.155, false, false).rotation.x = Math.PI / 2;
  part(doorGrp, CYL8, lambert(0xb89652), 0.06, 0.06, 0.06,  0.14, 0.96, 0.155, false, false).rotation.x = Math.PI / 2;

  // Procedural CanvasTexture: Colorful sticker-bombed arched glass + black wrought-iron scrollwork grille!
  const doorTexCanvas = document.createElement('canvas');
  doorTexCanvas.width = 512; doorTexCanvas.height = 640;
  const dctx = doorTexCanvas.getContext('2d');
  dctx.clearRect(0, 0, 512, 640);
  // Clip to arched glass silhouette
  dctx.save();
  dctx.beginPath();
  dctx.moveTo(26, 624);
  dctx.lineTo(26, 256);
  dctx.arc(256, 256, 230, Math.PI, 0, false);
  dctx.lineTo(486, 624);
  dctx.closePath();
  dctx.clip();

  // Translucent bright frosted glass backing
  const gBg = dctx.createLinearGradient(0, 0, 0, 640);
  gBg.addColorStop(0, '#eef1f6');
  gBg.addColorStop(1, '#d7dde6');
  dctx.fillStyle = gBg;
  dctx.fillRect(0, 0, 512, 640);

  // 130 layered colorful street stickers covering the door glass!
  const stickerCols = ['#ffffff', '#ff3b5c', '#ffd43b', '#38d9ff', '#ff7b29', '#70e052', '#c855ff', '#1c1d22', '#ff85b3', '#f4f1de'];
  for (let i = 0; i < 135; i++) {
    const sx = 28 + (hash(i, 3) % 440);
    const sy = 34 + (hash(i, 7) % 575);
    const sw = 24 + (hash(i, 11) % 48);
    const sh = 18 + (hash(i, 17) % 38);
    const ang = ((hash(i, 23) % 40) - 20) * 0.025;
    dctx.save();
    dctx.translate(sx, sy);
    dctx.rotate(ang);
    dctx.fillStyle = stickerCols[hash(i, 29) % stickerCols.length];
    if (i % 4 === 0) {
      dctx.beginPath();
      dctx.arc(0, 0, sw * 0.36, 0, Math.PI * 2);
      dctx.fill();
      dctx.strokeStyle = '#18181b';
      dctx.lineWidth = 2;
      dctx.stroke();
    } else {
      dctx.fillRect(-sw / 2, -sh / 2, sw, sh);
      dctx.strokeStyle = 'rgba(20,20,25,0.45)';
      dctx.lineWidth = 1.8;
      dctx.strokeRect(-sw / 2, -sh / 2, sw, sh);
      // Tiny bold stripe/glyph inside sticker
      dctx.fillStyle = stickerCols[hash(i + 5, 31) % stickerCols.length];
      dctx.fillRect(-sw * 0.32, -sh * 0.14, sw * 0.64, sh * 0.28);
    }
    dctx.restore();
  }

  // Ornate black wrought-iron grille scrollwork over the stickers (matching the photo!)
  dctx.strokeStyle = '#121318';
  dctx.lineCap = 'round';
  dctx.lineWidth = 11;
  // Outer arch frame + vertical & horizontal muntins
  dctx.beginPath();
  dctx.moveTo(42, 616); dctx.lineTo(42, 256);
  dctx.arc(256, 256, 214, Math.PI, 0, false);
  dctx.lineTo(470, 616); dctx.closePath();
  dctx.stroke();
  dctx.lineWidth = 9;
  for (const xBar of [150, 256, 362]) {
    dctx.beginPath(); dctx.moveTo(xBar, 52); dctx.lineTo(xBar, 616); dctx.stroke();
  }
  for (const yBar of [256, 440]) {
    dctx.beginPath(); dctx.moveTo(42, yBar); dctx.lineTo(470, yBar); dctx.stroke();
  }
  // Decorative wrought-iron S-scrolls & central medallions
  dctx.lineWidth = 10;
  for (const cy of [175, 348, 525]) {
    dctx.beginPath(); dctx.arc(256, cy, 48, 0, Math.PI * 2); dctx.stroke();
    for (const s of [-1, 1]) {
      dctx.beginPath();
      dctx.arc(256 + s * 96, cy - 22, 34, 0, Math.PI * 1.55);
      dctx.stroke();
      dctx.beginPath();
      dctx.arc(256 + s * 96, cy + 28, 30, Math.PI * 0.4, Math.PI * 1.9);
      dctx.stroke();
    }
  }
  dctx.restore();

  const doorGlassTex = new THREE.CanvasTexture(doorTexCanvas);
  doorGlassTex.colorSpace = THREE.SRGBColorSpace;
  const doorGlass = new THREE.Mesh(
    new THREE.PlaneGeometry(1.18, 1.80),
    new THREE.MeshBasicMaterial({ map: doorGlassTex, transparent: true, polygonOffset: true, polygonOffsetFactor: -1 })
  );
  doorGlass.position.set(0, 1.98, 0.105);
  doorGrp.add(doorGlass);

  // Two small red-and-white round stickers flanking the top of the door arch (exact photo detail!)
  for (const sx of [-0.66, 0.62]) {
    const stOuter = new THREE.Mesh(new THREE.CircleGeometry(0.10, 14), new THREE.MeshBasicMaterial({ color: 0xe6293d }));
    stOuter.position.set(sx, 3.16, 0.030);
    doorGrp.add(stOuter);
    const stInner = new THREE.Mesh(new THREE.CircleGeometry(0.055, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    stInner.position.set(sx, 3.16, 0.048);
    doorGrp.add(stInner);
  }

  // 4. ICONIC WOODEN PALLET SIGN «PODDON» WITH TURQUOISE PAINT DRIPS (right of door!)
  const palGrp = new THREE.Group();
  palGrp.position.set(1.85, 1.74, wallZ + 0.24);
  palGrp.rotation.z = -0.025; // slight authentic rustic tilt like on the wall!
  stage.add(palGrp);

  const palBackWood = lambert(0x705134);
  // 3 vertical structural pallet stringers behind the planks
  for (const bx of [-1.22, 0, 1.22]) {
    part(palGrp, BOX1, palBackWood, 0.19, 1.54, 0.14, bx, 0, -0.08, true, true);
  }
  // 4 wide horizontal wooden pallet slats with procedural turquoise paint drips!
  function makePalletPlankMat(seed) {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 128;
    const ctx = c.getContext('2d');
    // Aged raw pallet pine wood base
    const wg = ctx.createLinearGradient(0, 0, 512, 128);
    wg.addColorStop(0, '#9e7a50');
    wg.addColorStop(0.5, '#ad885d');
    wg.addColorStop(1, '#8c6943');
    ctx.fillStyle = wg;
    ctx.fillRect(0, 0, 512, 128);
    // Horizontal wood grain streaks & nails
    for (let i = 0; i < 36; i++) {
      ctx.fillStyle = i % 2 ? 'rgba(65, 42, 20, 0.16)' : 'rgba(220, 185, 140, 0.12)';
      ctx.fillRect(0, (hash(i, seed) % 124), 512, 2 + (i % 4));
    }
    // Signature dripping turquoise/mint paint along the top of every plank!
    const dripTop = 26 + (seed % 2) * 8;
    ctx.fillStyle = '#6fe3e8';
    ctx.fillRect(0, 0, 512, dripTop);
    for (let x = 0; x < 512; x += 6) {
      const h1 = hash(x, seed * 19 + 5) % 92;
      const dripLen = dripTop + (h1 > 38 ? h1 : 10 + (h1 % 22));
      const w = 3 + (hash(x, seed * 7) % 5);
      ctx.fillStyle = (x % 18 === 0) ? '#9cf5f8' : ((x % 12 === 0) ? '#4ac0c8' : '#6ce0e5');
      ctx.fillRect(x, dripTop - 4, w, Math.min(126 - dripTop, dripLen - dripTop));
      // Rounded paint droplet tip
      ctx.beginPath();
      ctx.arc(x + w * 0.5, Math.min(124, dripLen - 3), w * 0.55, 0, Math.PI * 2);
      ctx.fill();
    }
    // Subtle dark nail heads over the 3 stringers
    ctx.fillStyle = '#2d231b';
    for (const nx of [46, 256, 466]) {
      ctx.beginPath(); ctx.arc(nx, 38, 4, 0, Math.PI * 2); ctx.fill();
      ctx.beginPath(); ctx.arc(nx, 92, 4, 0, Math.PI * 2); ctx.fill();
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshLambertMaterial({ map: tex });
  }
  const plankYs = [0.60, 0.20, -0.20, -0.60];
  plankYs.forEach((py, i) => {
    part(palGrp, BOX1, makePalletPlankMat(i + 1), 3.02, 0.29, 0.06, 0, py, 0.02, true, true);
  });

  // Black painted sign board with bold white stencil letters «PODDON» centered on plank 3!
  const podSignCanvas = document.createElement('canvas');
  podSignCanvas.width = 512; podSignCanvas.height = 128;
  const pctx = podSignCanvas.getContext('2d');
  pctx.fillStyle = '#15161a';
  pctx.fillRect(0, 0, 512, 128);
  // Subtle weathered wooden-board border & paint flecks
  pctx.strokeStyle = '#33363e';
  pctx.lineWidth = 6;
  pctx.strokeRect(4, 4, 504, 120);
  for (let i = 0; i < 24; i++) {
    pctx.fillStyle = 'rgba(120, 230, 236, 0.25)';
    pctx.fillRect(hash(i, 5) % 500, hash(i, 11) % 24, 5, 10 + (hash(i, 17) % 14));
  }
  pctx.fillStyle = '#f6f5ef';
  pctx.font = '900 84px "Russo One", "Arial Black", sans-serif';
  pctx.textAlign = 'center';
  pctx.textBaseline = 'middle';
  pctx.fillText('PODDON', 256, 68);
  const podSignTex = new THREE.CanvasTexture(podSignCanvas);
  podSignTex.colorSpace = THREE.SRGBColorSpace;
  part(palGrp, BOX1, new THREE.MeshBasicMaterial({ map: podSignTex }), 1.68, 0.34, 0.04, -0.05, -0.18, 0.065, false, false);

  // Hanging metal chains suspending the pallet to the stone wall above (exact photo detail!)
  const chainMat = lambert(0x4b4e54);
  for (const [x1, x2] of [[-1.08, -0.58], [-0.58, -0.08]]) {
    const ch = part(palGrp, CYL6, chainMat, 0.025, 0.68, 0.025, (x1 + x2) * 0.5, 1.02, -0.04, false, false);
    ch.rotation.z = Math.atan2(x2 - x1, 0.45);
  }
  for (const [x1, x2] of [[-1.08, -0.82], [-0.08, -0.34]]) {
    const ch2 = part(palGrp, CYL6, chainMat, 0.022, 0.58, 0.022, (x1 + x2) * 0.5, 0.98, -0.04, false, false);
    ch2.rotation.z = -Math.atan2(x2 - x1, 0.45) * 0.85;
  }

  // 5. Wall Street-Art Above the Pallet (Iconic Black-and-White Pacman/QR Sticker + Black Spray Blobs!)
  const artCanvas = document.createElement('canvas');
  artCanvas.width = 512; artCanvas.height = 256;
  const actx2 = artCanvas.getContext('2d');
  actx2.clearRect(0, 0, 512, 256);
  // Two sprayed black cover-up graffiti blotches along top right (matching photo!)
  for (const [gx, gy, rx, ry] of [[155, 58, 72, 22], [190, 82, 34, 18], [365, 62, 68, 22], [352, 86, 26, 20]]) {
    const gr = actx2.createRadialGradient(gx, gy, 6, gx, gy, rx);
    gr.addColorStop(0, 'rgba(22, 22, 25, 0.92)');
    gr.addColorStop(0.68, 'rgba(26, 26, 30, 0.78)');
    gr.addColorStop(1, 'rgba(26, 26, 30, 0)');
    actx2.fillStyle = gr;
    actx2.beginPath();
    actx2.ellipse(gx, gy, rx, ry, 0, 0, Math.PI * 2);
    actx2.fill();
  }
  // Iconic white-outlined black Pacman-style sticker with inner light QR square!
  actx2.save();
  actx2.translate(155, 168);
  actx2.fillStyle = '#f2f3f5';
  actx2.beginPath();
  actx2.arc(0, 0, 62, 0.42, Math.PI * 2 - 0.42);
  actx2.lineTo(14, 4);
  actx2.closePath();
  actx2.fill();
  actx2.fillStyle = '#181a1f';
  actx2.beginPath();
  actx2.arc(0, 0, 52, 0.46, Math.PI * 2 - 0.46);
  actx2.lineTo(18, 4);
  actx2.closePath();
  actx2.fill();
  // Small QR-like white square inside the sticker
  actx2.fillStyle = '#e8ebef';
  actx2.fillRect(-30, -14, 24, 26);
  actx2.fillStyle = '#25272d';
  for (let q = 0; q < 14; q++) {
    actx2.fillRect(-27 + (hash(q, 2) % 18), -11 + (hash(q, 9) % 20), 4, 4);
  }
  actx2.restore();
  const artTex = new THREE.CanvasTexture(artCanvas);
  artTex.colorSpace = THREE.SRGBColorSpace;
  const wallArt = new THREE.Mesh(
    new THREE.PlaneGeometry(3.4, 1.65),
    new THREE.MeshBasicMaterial({ map: artTex, transparent: true, depthWrite: false })
  );
  wallArt.position.set(2.75, 3.06, wallZ + 0.105);
  stage.add(wallArt);

  // 6. Sticker-Bombed White Drainpipe + Dark-Grey Metal Trash Bin (left of door!)
  const pipeCanvas = document.createElement('canvas');
  pipeCanvas.width = 256; pipeCanvas.height = 1024;
  const dpCtx = pipeCanvas.getContext('2d');
  dpCtx.fillStyle = '#e6e4de';
  dpCtx.fillRect(0, 0, 256, 1024);
  for (let i = 0; i < 160; i++) {
    const sy = 140 + (hash(i, 7) % 860);
    const sx = hash(i, 3) % 220;
    const sw = 24 + (hash(i, 13) % 52);
    const sh = 16 + (hash(i, 19) % 34);
    dpCtx.fillStyle = stickerCols[hash(i, 23) % stickerCols.length];
    dpCtx.fillRect(sx, sy, sw, sh);
    dpCtx.fillStyle = 'rgba(20,20,24,0.35)';
    dpCtx.fillRect(sx + 4, sy + sh * 0.35, sw - 8, 4);
  }
  const pipeTex = new THREE.CanvasTexture(pipeCanvas);
  pipeTex.colorSpace = THREE.SRGBColorSpace;
  const pipeMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.115, 0.115, 9.4, 14),
    new THREE.MeshLambertMaterial({ map: pipeTex })
  );
  pipeMesh.position.set(-2.78, 4.7, wallZ + 0.24);
  pipeMesh.castShadow = true;
  stage.add(pipeMesh);
  // Pipe mounting brackets
  for (const by of [1.2, 3.4, 5.8]) {
    part(stage, BOX1, lambert(0x4b4d52), 0.28, 0.06, 0.24, -2.78, by, wallZ + 0.14, false, false);
  }

  // Dark grey cylindrical outdoor ashtray trash bin at base of drainpipe!
  const binGrp = new THREE.Group();
  binGrp.position.set(-2.52, 0, wallZ + 0.54);
  stage.add(binGrp);
  const binBody = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.19, 0.86, 16), lambert(0x4c5057));
  binBody.position.y = 0.43;
  binBody.castShadow = true;
  binBody.receiveShadow = true;
  binGrp.add(binBody);
  // Metallic silver top ashtray rim + dark inner pit + front trash slot
  const binTop = new THREE.Mesh(new THREE.CylinderGeometry(0.21, 0.205, 0.06, 16), lambert(0x9ca2ac));
  binTop.position.y = 0.86;
  binGrp.add(binTop);
  const binPit = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.07, 14), lambert(0x1b1d21));
  binPit.position.y = 0.87;
  binGrp.add(binPit);
  part(binGrp, BOX1, lambert(0x15171b), 0.18, 0.14, 0.08, 0, 0.62, 0.18, false, false);

  // 7. Wide Dark-Grey Granite Courtyard Steps (Right Side) + White Paint Bucket & Red Mop!
  const stepDark = lambert(0x5d636c);
  const stepTop = lambert(0x707782);
  for (let i = 0; i < 4; i++) {
    const sx = 2.65 + i * 0.68;
    const sh = (i + 1) * 0.24;
    part(stage, BOX1, stepDark, 0.72, sh, 1.35, sx, sh * 0.5, wallZ + 0.76, true, true);
    part(stage, BOX1, stepTop,  0.74, 0.04, 1.38, sx, sh + 0.01, wallZ + 0.76, false, true);
  }
  // Upper landing slab continuing right
  part(stage, BOX1, stepDark, 4.6, 0.96, 1.42, 7.2, 0.48, wallZ + 0.76, true, true);
  part(stage, BOX1, stepTop,  4.6, 0.04, 1.44, 7.2, 0.97, wallZ + 0.76, false, true);

  // Iconic white plastic paint bucket sitting right below the PODDON pallet next to the steps!
  const bucketGrp = new THREE.Group();
  bucketGrp.position.set(1.18, 0, wallZ + 0.74);
  stage.add(bucketGrp);
  const buckWall = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.18, 0.44, 16), lambert(0xe4e7ea));
  buckWall.position.y = 0.22;
  buckWall.castShadow = true;
  buckWall.receiveShadow = true;
  bucketGrp.add(buckWall);
  const buckRim = new THREE.Mesh(new THREE.TorusGeometry(0.24, 0.018, 8, 18), lambert(0xf2f4f6));
  buckRim.rotation.x = Math.PI / 2;
  buckRim.position.y = 0.43;
  bucketGrp.add(buckRim);
  const buckIn = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.16, 0.04, 14), lambert(0x9ea5ad));
  buckIn.position.y = 0.41;
  bucketGrp.add(buckIn);
  // Small turquoise paint smudge on bucket side + yellow/blue sponge next to it
  part(bucketGrp, BOX1, lambert(0x68dce0), 0.10, 0.14, 0.02, 0.04, 0.26, 0.21, false, false);
  part(stage, BOX1, lambert(0xe9d842), 0.18, 0.05, 0.12, 0.78, 0.025, wallZ + 0.62, false, false);
  part(stage, BOX1, lambert(0x2876c9), 0.18, 0.02, 0.12, 0.78, 0.055, wallZ + 0.62, false, false);
  // Red mop handle leaning behind the left side of the pallet
  const mop = part(stage, CYL6, lambert(0xc92c2c), 0.032, 1.45, 0.032, 0.62, 0.72, wallZ + 0.16, false, false);
  mop.rotation.z = -0.05;

  // 8. Sunny Neighboring Old-Tbilisi Building on Left (Brown Glass Door + Potted Green Bush!)
  const neigh = new THREE.Group();
  neigh.position.set(-8.1, 0.12, -3.55);
  neigh.rotation.y = 0.34;
  stage.add(neigh);
  part(neigh, BOX1, lambert(0xebe3d3, { pbr: 'plaster' }), 5.6, 8.2, 0.8, 0, 4.1, 0, true, true);
  part(neigh, BOX1, lambert(0x5c3a22, { pbr: 'wood' }), 1.38, 2.75, 0.16, 0.25, 1.38, 0.40, false, true);
  part(neigh, BOX1, lambert(0x282d33, { pbr: 'glass', opacity: 0.88 }), 0.96, 1.75, 0.08, 0.25, 1.75, 0.46, false, false);
  // White street planter + bright sunny spherical green bush (exact top-left photo detail!)
  const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.22, 0.56, 14), lambert(0xe8e5dd, { pbr: 'plaster' }));
  pot.position.set(-0.92, 0.28, 0.78);
  pot.castShadow = true;
  neigh.add(pot);
  part(neigh, DODEC, lambert(0x7ca63d, { pbr: 'foliage' }), 0.96, 0.86, 0.92, -0.92, 0.88, 0.78, true, true);
  part(neigh, DODEC, lambert(0x95bf4e, { pbr: 'foliage' }), 0.66, 0.62, 0.66, -0.78, 1.04, 0.92, false, false);

  // Upper Old-Tbilisi wooden shuttered windows (warm night glow!) & wrought-iron balconies above PODDON
  for (const wx of [-2.2, 2.2, 6.2]) {
    part(stage, BOX1, lambert(0x3a2c22, { pbr: 'wood' }), 1.55, 2.15, 0.16, wx, 6.3, wallZ + 0.04, false, false);
    const isLit = wx !== 6.2;
    part(stage, BOX1, isLit
      ? lambert(0xffcf80, { emissive: 0xffa03d, emissiveIntensity: 0.72 })
      : lambert(0x1b2738, { pbr: 'glass', opacity: 0.88 }),
      1.24, 1.82, 0.10, wx, 6.3, wallZ + 0.10, false, false);
    part(stage, BOX1, lambert(0x18191e, { pbr: 'metal' }), 1.85, 0.08, 0.55, wx, 5.20, wallZ + 0.30, false, false);
    part(stage, BOX1, lambert(0x18191e, { pbr: 'metal' }), 1.85, 0.05, 0.05, wx, 5.95, wallZ + 0.55, false, false);
  }

  // Nocturnal Tbilisi courtyard wall lanterns (over arched sticker door & pallet sign) + streetlamp on left!
  const ironPole = lambert(0x1b1e24, { pbr: 'metal' });
  const warmBulb = lambert(0xfff0c4, { emissive: 0xffc668, emissiveIntensity: 1.8 });
  // Wall lantern right above the PODDON arched doorway
  part(stage, BOX1, ironPole, 0.10, 0.08, 0.36, -0.35, 3.65, wallZ + 0.22, false, false);
  part(stage, CYL6, warmBulb, 0.22, 0.26, 0.22, -0.35, 3.52, wallZ + 0.36, false, false);
  addGlowHalo(stage, -0.35, 3.52, wallZ + 0.44, 0xffca72, 3.2, 0.72);
  // Subtle turquoise-white bar accent glow over the PODDON painted pallet
  addGlowHalo(stage, 1.95, 1.85, wallZ + 0.55, 0x62e6ee, 2.8, 0.38);
  // Tall night streetlamp on the right edge of the courtyard
  const pLamp = new THREE.Group();
  pLamp.position.set(6.4, 0, 1.25);
  part(pLamp, CYL8, ironPole, 0.22, 1.4, 0.22, 0, 0.7, 0, false, false);
  part(pLamp, CYL8, ironPole, 0.12, 4.6, 0.12, 0, 3.4, 0, false, false);
  part(pLamp, BOX1, ironPole, 1.15, 0.08, 0.10, -0.52, 5.55, -0.18, false, false);
  part(pLamp, CYL6, warmBulb, 0.34, 0.24, 0.34, -1.05, 5.42, -0.25, false, false);
  addGlowHalo(pLamp, -1.05, 5.42, -0.25, 0xffcc78, 3.8, 0.72);
  stage.add(pLamp);

  // Contact AO along courtyard wall/steps + reflective wet night courtyard puddles
  addWallAO(stage, 0.5, wallZ + 0.04, 18, 0.90);
  addPuddles(stage, [
    [-3.6,  0.80, 0.95, 0.42,  0.12],
    [ 1.6, -0.72, 0.82, 0.34, -0.18],
    [ 4.6,  1.05, 0.90, 0.38,  0.08]
  ]);

  return stage;
}

// Stage 4: «SODA» — Historic 2-Story Old-Tbilisi Building, Wrought-Iron Balcony, SODA Aperitivo Bar & Graffiti Fence
function buildSodaStage() {
  const stage = new THREE.Group();
  stage.visible = false;
  scene.add(stage);
  const CYL12 = new THREE.CylinderGeometry(0.5, 0.5, 1, 12);
  const SPHERE8 = new THREE.SphereGeometry(0.5, 10, 8);

  // 1. Old-Tbilisi grey stone sidewalk slabs + curb + dark night asphalt foreground (fast textured Lambert!)
  const cols = 30, rows = 8;
  const tileGeo = new THREE.BoxGeometry(0.82, 0.14, 0.64);
  const tileMat = new THREE.MeshLambertMaterial({
    color: 0xffffff,
    map: ENV_PBR.stone.map
  });
  const tiles = new THREE.InstancedMesh(tileGeo, tileMat, cols * rows);
  tiles.receiveShadow = true;
  const tilePal = [0x9ea2a6, 0x91959b, 0xa8acb0, 0x868b92, 0x989ca2];
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let idx = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const h = hash(c + 41, r + 13);
      const x = (c - (cols - 1) / 2) * 0.84 + (r % 2) * 0.22;
      const z = -2.55 + r * 0.66;
      dummy.position.set(x, -0.07 + (h % 3) * 0.004, z);
      dummy.rotation.set(0, ((h % 5) - 2) * 0.004, 0);
      dummy.updateMatrix();
      tiles.setMatrixAt(idx, dummy.matrix);
      col.setHex(tilePal[h % tilePal.length]);
      tiles.setColorAt(idx, col);
      idx++;
    }
  }
  tiles.instanceMatrix.needsUpdate = true;
  tiles.instanceColor.needsUpdate = true;
  stage.add(tiles);
  part(stage, BOX1, lambert(0x7c8086, { pbr: 'stone' }), 28, 0.16, 0.24, 0, -0.06, 2.52, false, true); // street curb
  part(stage, BOX1, lambert(0x5d6168, { pbr: 'stone', rough: 0.90 }), 32, 0.14, 6.0, 0, -0.14, 5.6, false, true);    // street asphalt

  // Shared PBR materials
  const wallZ = -3.35;
  const plasterLower = lambert(0xcfd4d8, { pbr: 'plaster' }); // cool pale-grey weathered plaster of SODA ground floor
  const plasterUpper = lambert(0xd5c9b4, { pbr: 'plaster' }); // warm vintage cream-ochre 2nd floor of Old Tbilisi building
  const corniceM = lambert(0xc2b6a2, { pbr: 'plaster' });
  const darkFrame = lambert(0x1f2626, { pbr: 'metal', rough: 0.42, metal: 0.45 });
  const greenWinFrame = lambert(0x46635b, { pbr: 'wood' });
  const darkGlass = lambert(0x162426, { pbr: 'glass', opacity: 0.72 });
  const warmInterior = lambert(0x3a2e22, { emissive: 0x6b451e, emissiveIntensity: 0.55 });
  const ironBlack = lambert(0x1c1e22, { pbr: 'metal' });
  const woodDark = lambert(0x4c3525, { pbr: 'wood' });
  const woodWarm = lambert(0xa67446, { pbr: 'wood' });
  const wickerM = lambert(0x5e493c, { pbr: 'wood' });
  const brickExposed = lambert(0xa4624a, { pbr: 'stone' });
  const bulbGlow = lambert(0xffe9a8, { emissive: 0xffc654, emissiveIntensity: 2.5 });

  // Helper: potted lush plant
  function addPottedPlant(parent, x, y, z, potCol, potW, potH, bushSc, squarePot = false) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    parent.add(g);
    if (squarePot) {
      part(g, BOX1, lambert(potCol), potW, potH, potW, 0, potH * 0.5, 0, true, true);
      part(g, BOX1, lambert(0x4a3b2c), potW * 0.86, 0.04, potW * 0.86, 0, potH - 0.01, 0, false, false);
    } else {
      const pm = new THREE.Mesh(new THREE.CylinderGeometry(potW * 0.54, potW * 0.40, potH, 14), lambert(potCol));
      pm.position.y = potH * 0.5; pm.castShadow = true; pm.receiveShadow = true;
      g.add(pm);
    }
    const leafCols = [0x3b6e2c, 0x4d8736, 0x2f5a23, 0x5c9a42];
    const count = bushSc > 0.7 ? 10 : 6;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (i % 2) * 0.4;
      const rad = bushSc * (i % 3 === 0 ? 0.14 : 0.34);
      const ly = potH + bushSc * (0.28 + (i % 4) * 0.24);
      const s = bushSc * (0.36 + (i % 3) * 0.12);
      part(g, DODEC, lambert(leafCols[i % leafCols.length]), s, s * 0.92, s, Math.cos(a) * rad, ly, Math.sin(a) * rad * 0.85, true, true);
    }
    return g;
  }

  // Helper: Parisian/Tbilisi bistro round table + 2 wicker chairs
  function addBistroSet(parent, x, z, withCan = false) {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    parent.add(g);
    // Table
    part(g, CYL12, ironBlack, 0.06, 0.72, 0.06, 0, 0.36, 0, true, false);
    part(g, CYL12, ironBlack, 0.36, 0.03, 0.36, 0, 0.015, 0, false, true);
    part(g, CYL12, lambert(0x283030), 0.68, 0.045, 0.68, 0, 0.73, 0, true, true);
    if (withCan) {
      part(g, CYL8, lambert(0xd94436), 0.065, 0.13, 0.065, -0.06, 0.815, 0.04, false, false);
      part(g, CYL8, lambert(0x38b6b0), 0.066, 0.05, 0.066, -0.06, 0.80, 0.04, false, false);
    }
    // 2 Wicker chairs facing the table
    for (const side of [-1, 1]) {
      const ch = new THREE.Group();
      ch.position.set(side * 0.56, 0, 0.06);
      ch.rotation.y = -side * 1.15;
      g.add(ch);
      part(ch, BOX1, wickerM, 0.42, 0.05, 0.40, 0, 0.44, 0, true, true);
      part(ch, BOX1, wickerM, 0.42, 0.36, 0.05, 0, 0.66, -0.18, true, false).rotation.x = -0.14;
      for (const [lx, lz] of [[-0.17, -0.16], [0.17, -0.16], [-0.17, 0.16], [0.17, 0.16]]) {
        part(ch, CYL6, ironBlack, 0.025, 0.44, 0.025, lx, 0.22, lz, false, false);
      }
      // Curved armrests
      for (const ax of [-0.20, 0.20]) {
        part(ch, BOX1, ironBlack, 0.03, 0.03, 0.36, ax, 0.62, -0.02, false, false);
      }
    }
  }

  // Helper: outdoor AC unit (like the TCL unit on photo 1)
  function addAcUnit(parent, x, y, z, withTcl = true) {
    const ac = new THREE.Group();
    ac.position.set(x, y, z);
    parent.add(ac);
    part(ac, BOX1, lambert(0xd8d2c5), 0.92, 0.62, 0.36, 0, 0, 0, true, true);
    part(ac, CYL12, lambert(0x4b4843), 0.44, 0.04, 0.44, -0.14, 0, 0.17, false, false).rotation.x = Math.PI / 2;
    part(ac, CYL12, lambert(0xbcb5a6), 0.38, 0.05, 0.38, -0.14, 0, 0.175, false, false).rotation.x = Math.PI / 2;
    for (let i = -3; i <= 3; i++) {
      part(ac, BOX1, lambert(0x6e6a63), 0.42, 0.015, 0.02, -0.14, i * 0.052, 0.195, false, false);
    }
    if (withTcl) {
      part(ac, BOX1, lambert(0xc8242b), 0.15, 0.09, 0.02, 0.24, 0.18, 0.185, false, false);
    }
    // Wall brackets underneath
    for (const bx of [-0.30, 0.30]) {
      part(ac, BOX1, lambert(0x78746c), 0.05, 0.06, 0.42, bx, -0.34, -0.02, false, false);
      part(ac, BOX1, lambert(0x78746c), 0.05, 0.26, 0.05, bx, -0.44, -0.18, false, false);
    }
  }

  // 2. Main 2-Story Historic Old-Tbilisi Building (x = -12.4 .. +3.0)
  // Ground floor wall carved with a true recessed doorway/window opening (x = -1.20 .. +2.00, y = 0 .. 3.00)
  part(stage, BOX1, plasterLower, 11.35, 3.95, 0.70, -6.875, 1.975, wallZ - 0.35, true, true); // left section
  part(stage, BOX1, plasterLower,  1.05, 3.95, 0.70,  2.525, 1.975, wallZ - 0.35, true, true); // right section
  part(stage, BOX1, plasterLower,  3.24, 0.95, 0.70,  0.400, 3.475, wallZ - 0.35, true, true); // lintel above doorway
  // Subtle peeling plaster & exposed old brick patches on the SODA facade (cleanly proud of wall)
  part(stage, BOX1, brickExposed, 0.14, 0.22, 0.03, 2.04, 3.06, wallZ + 0.198, false, false);
  part(stage, BOX1, brickExposed, 0.28, 0.20, 0.04, -2.26, 0.22, wallZ + 0.025, false, false);
  part(stage, BOX1, lambert(0xb8bec4), 1.4, 0.26, 0.03, -3.2, 3.62, wallZ + 0.02, false, false);

  // 2nd floor wall (historic warm Tbilisi cream-ochre facade!)
  part(stage, BOX1, plasterUpper, 15.8, 4.95, 0.74, -4.75, 6.38, wallZ - 0.34, true, true);
  // Molded cornice dividing 1st & 2nd floor + ornate top roof cornice
  part(stage, BOX1, corniceM, 16.0, 0.24, 0.30, -4.75, 3.96, wallZ + 0.04, true, true);
  part(stage, BOX1, corniceM, 16.2, 0.36, 0.42, -4.75, 8.75, wallZ + 0.12, true, true);
  part(stage, BOX1, lambert(0x6e4332), 16.4, 0.24, 1.8, -4.75, 9.02, wallZ - 0.45, false, false); // vintage tiled roof edge

  // 2nd Floor Historic Tall Windows + Iconic Wrought-Iron Tbilisi Balcony!
  for (const wx of [-8.8, -4.4, -1.0, 1.45]) {
    // Cream ornamental frame & sill
    part(stage, BOX1, lambert(0xe4dac8), 1.56, 2.52, 0.14, wx, 6.12, wallZ + 0.04, false, true);
    part(stage, BOX1, lambert(0x4b3526), 1.32, 2.26, 0.12, wx, 6.12, wallZ + 0.08, false, false);
    part(stage, BOX1, lambert(0x4e6478), 1.10, 2.02, 0.08, wx, 6.12, wallZ + 0.12, false, false);
    // Warm sunlit curtains & mullions
    part(stage, BOX1, lambert(0xebdcb8), 0.34, 1.96, 0.04, wx - 0.34, 6.12, wallZ + 0.14, false, false);
    part(stage, BOX1, lambert(0x4b3526), 0.06, 2.06, 0.10, wx, 6.12, wallZ + 0.15, false, false);
    part(stage, BOX1, lambert(0x4b3526), 1.14, 0.06, 0.10, wx, 6.52, wallZ + 0.15, false, false);
    part(stage, BOX1, corniceM, 1.72, 0.14, 0.24, wx, 7.42, wallZ + 0.10, false, false);
  }

  // Ornate Wrought-Iron Tbilisi Balcony above the left-center of SODA (matching top-left of Photo 1!)
  const balc = new THREE.Group();
  balc.position.set(-4.35, 4.18, wallZ + 0.62);
  stage.add(balc);
  part(balc, BOX1, woodDark, 4.4, 0.14, 1.24, 0, 0, 0, true, true); // wooden balcony floor
  // Ornate iron support brackets underneath
  for (const bx of [-1.85, -0.62, 0.62, 1.85]) {
    part(balc, BOX1, ironBlack, 0.07, 0.12, 1.18, bx, -0.10, -0.02, false, false);
    const brace = part(balc, BOX1, ironBlack, 0.06, 0.72, 0.06, bx, -0.36, -0.26, false, false);
    brace.rotation.x = 0.78;
  }
  // Front & side wrought-iron railings with decorative scroll circles!
  part(balc, BOX1, ironBlack, 4.44, 0.06, 0.06, 0, 0.96, 0.59, true, false);  // top handrail
  part(balc, BOX1, ironBlack, 4.44, 0.05, 0.05, 0, 0.14, 0.59, false, false); // bottom bar
  for (let i = -8; i <= 8; i++) {
    part(balc, CYL6, ironBlack, 0.028, 0.90, 0.028, i * 0.26, 0.52, 0.59, false, false);
    if (i < 8) {
      const scroll = new THREE.Mesh(new THREE.TorusGeometry(0.11, 0.018, 6, 12), ironBlack);
      scroll.position.set(i * 0.26 + 0.13, 0.52, 0.59);
      balc.add(scroll);
    }
  }
  for (const sx of [-2.2, 2.2]) {
    part(balc, BOX1, ironBlack, 0.06, 0.06, 1.20, sx, 0.96, 0, false, false);
    for (let j = -2; j <= 2; j++) {
      part(balc, CYL6, ironBlack, 0.026, 0.90, 0.026, sx, 0.52, j * 0.24, false, false);
    }
  }
  // String of warm Edison bulbs hanging under the balcony & across SODA entrance!
  for (let i = 0; i < 9; i++) {
    const lx = -6.0 + i * 1.12;
    const ly = 3.72 - Math.sin((i % 4) * 0.78) * 0.12;
    part(stage, CYL6, ironBlack, 0.012, 0.26, 0.012, lx, ly + 0.14, wallZ + 0.52, false, false);
    part(stage, SPHERE8, bulbGlow, 0.075, 0.095, 0.075, lx, ly, wallZ + 0.52, false, false);
  }

  // 3. Left Neighbor: Georgian Wine Shop «ვინერო VINO» (Photo 1 far left!)
  const vinoSignC = document.createElement('canvas');
  vinoSignC.width = 512; vinoSignC.height = 128;
  const vctx = vinoSignC.getContext('2d');
  vctx.fillStyle = '#cf2433';
  vctx.fillRect(0, 0, 512, 128);
  vctx.fillStyle = '#ffffff';
  vctx.font = 'bold 54px "Rubik", sans-serif';
  vctx.textAlign = 'center'; vctx.textBaseline = 'middle';
  vctx.fillText('ვინერო  VINO', 256, 66);
  const vinoTex = new THREE.CanvasTexture(vinoSignC);
  part(stage, BOX1, new THREE.MeshBasicMaterial({ map: vinoTex }), 2.85, 0.62, 0.14, -7.15, 2.86, wallZ + 0.10, true, false);
  // White shop door frame & glass
  part(stage, BOX1, lambert(0xf0f2f4), 2.55, 2.52, 0.12, -7.15, 1.26, wallZ + 0.04, false, true);
  part(stage, BOX1, lambert(0x4c5862), 2.18, 2.22, 0.08, -7.15, 1.24, wallZ + 0.08, false, false);
  // Black wine menu board next to Vino shop
  const wMenuC = document.createElement('canvas');
  wMenuC.width = 256; wMenuC.height = 512;
  const wm = wMenuC.getContext('2d');
  wm.fillStyle = '#191b1f'; wm.fillRect(0, 0, 256, 512);
  wm.fillStyle = '#e8ecf0'; wm.font = 'bold 24px monospace';
  ['SAPERAVI  12₾', 'RKATSITELI 10₾', 'KINDZMARAULI', 'KHVANCHKARA', 'ALAZANI  9₾', 'CHACHA   6₾', 'APEROL  16₾'].forEach((t, i) => {
    wm.fillText(t, 18, 56 + i * 62);
  });
  part(stage, BOX1, new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(wMenuC) }), 0.72, 1.48, 0.04, -5.32, 1.92, wallZ + 0.06, false, false);
  // 3 white round emblem plaques on the left of Vino shop
  for (let i = 0; i < 3; i++) {
    const pl = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.04, 16), lambert(0xf2f0eb));
    pl.rotation.x = Math.PI / 2;
    pl.position.set(-8.82, 2.18 - i * 0.44, wallZ + 0.05);
    stage.add(pl);
  }
  // Wooden wine barrel high-table with glass top & 2 wine glasses (Photo 1 left!)
  const barrel = new THREE.Group();
  barrel.position.set(-6.18, 0, wallZ + 0.78);
  stage.add(barrel);
  const bBody = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.34, 0.96, 16), lambert(0x9a6d43));
  bBody.position.y = 0.48; bBody.castShadow = true; bBody.receiveShadow = true;
  barrel.add(bBody);
  for (const hy of [0.16, 0.38, 0.64, 0.84]) {
    const hoop = new THREE.Mesh(new THREE.CylinderGeometry(0.368, 0.368, 0.035, 16), ironBlack);
    hoop.position.y = hy; barrel.add(hoop);
  }
  part(barrel, CYL12, new THREE.MeshLambertMaterial({ color: 0xd8eef5, transparent: true, opacity: 0.55 }), 0.96, 0.03, 0.96, 0, 1.02, 0, false, false);
  for (const gx of [-0.12, 0.10]) {
    part(barrel, CYL8, lambert(0xd84654), 0.06, 0.10, 0.06, gx, 1.14, 0.04, false, false);
    part(barrel, CYL6, lambert(0xeef6fa), 0.014, 0.10, 0.014, gx, 1.07, 0.04, false, false);
  }

  // Two Outdoor AC Units (one left above Vino, one TCL unit right above SODA's green window & bush!)
  addAcUnit(stage, -5.95, 3.22, wallZ + 0.22, false);
  addAcUnit(stage, -2.55, 3.36, wallZ + 0.24, true);

  // 4. Left Half of SODA Bar: Green-Framed Window, Bistro Set, Lush Bush in Stone Planter & Georgian «სოდა» Column (Photo 1)
  // Green wooden window frame & reflective dark glass
  part(stage, BOX1, greenWinFrame, 1.92, 2.48, 0.14, -3.55, 1.38, wallZ + 0.05, true, true);
  part(stage, BOX1, darkGlass, 1.62, 1.48, 0.08, -3.55, 1.72, wallZ + 0.09, false, false);
  part(stage, BOX1, greenWinFrame, 1.64, 0.68, 0.09, -3.55, 0.54, wallZ + 0.09, false, false);
  part(stage, BOX1, greenWinFrame, 0.09, 2.40, 0.14, -3.55, 1.38, wallZ + 0.10, false, false);

  // Bistro table & 2 wicker chairs in front of the green window
  addBistroSet(stage, -3.95, wallZ + 0.85, false);

  // Big lush green bush in square textured stone planter + little water bowl for street dogs!
  addPottedPlant(stage, -2.42, 0, wallZ + 0.72, 0xaba294, 0.66, 0.58, 1.08, true);
  // Little blue-white dog water bowl right next to the planter (bottom of Photo 1!)
  const bowl = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.16, 0.08, 14), lambert(0xdde6ec));
  bowl.position.set(-1.82, 0.04, wallZ + 0.88);
  stage.add(bowl);
  part(stage, CYL12, lambert(0x7cc8e8), 0.22, 0.02, 0.22, -1.82, 0.075, wallZ + 0.88, false, false);

  // Left White Plaster Column with Iconic Vertical Georgian Calligraphy «სოდა» + «ბარი აპერიტივო»!
  const geoColC = document.createElement('canvas');
  geoColC.width = 256; geoColC.height = 768;
  const gctx = geoColC.getContext('2d');
  gctx.fillStyle = '#d3d7db';
  gctx.fillRect(0, 0, 256, 768);
  // Subtle plaster texture speckles
  for (let i = 0; i < 240; i++) {
    gctx.fillStyle = i % 2 ? 'rgba(90,95,100,0.08)' : 'rgba(255,255,255,0.14)';
    gctx.fillRect((i * 73) % 256, (i * 139) % 768, 6, 4);
  }
  gctx.fillStyle = '#232629';
  gctx.strokeStyle = '#232629';
  gctx.lineWidth = 4;
  gctx.font = '400 108px "Rubik", sans-serif';
  gctx.textAlign = 'center';
  gctx.fillText('ს', 132, 138);
  // Stylized circled «ო» matching the hand-painted Georgian SODA logo
  gctx.beginPath();
  gctx.ellipse(142, 238, 56, 48, -0.15, 0, Math.PI * 2);
  gctx.stroke();
  gctx.font = '400 84px "Rubik", sans-serif';
  gctx.fillText('ო', 142, 262);
  gctx.font = '400 104px "Rubik", sans-serif';
  gctx.fillText('დ', 120, 366);
  gctx.fillText('ა', 138, 466);
  // Little aperitivo bubble
  gctx.beginPath(); gctx.arc(92, 412, 8, 0, Math.PI * 2); gctx.stroke();
  gctx.font = 'bold 21px "Rubik", sans-serif';
  gctx.fillText('ბარი აპერიტივო', 128, 558);
  const geoColMat = new THREE.MeshLambertMaterial({ map: new THREE.CanvasTexture(geoColC), polygonOffset: true, polygonOffsetFactor: -1 });
  part(stage, BOX1, plasterLower, 0.88, 3.65, 0.24, -1.66, 1.825, wallZ + 0.06, true, true);
  const geoColPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.84, 3.12), geoColMat);
  geoColPlane.position.set(-1.66, 2.02, wallZ + 0.192);
  stage.add(geoColPlane);

  // 5. Center Entrance & Panorama Window of SODA Bar (Photos 1 & 2!)
  // Dark grey ribbed roller-shutter housing box across door & bar window
  part(stage, BOX1, lambert(0x3a3f42), 3.26, 0.62, 0.44, 0.40, 3.32, wallZ + 0.22, true, true);
  for (let i = 0; i < 5; i++) {
    part(stage, BOX1, lambert(0x282c2f), 3.28, 0.025, 0.016, 0.40, 3.08 + i * 0.11, wallZ + 0.452, false, false);
  }
  // Entrance recessed cozy glowing interior behind door & window (deeply recessed so ajar door never clips!)
  part(stage, BOX1, warmInterior, 3.06, 2.95, 0.08, 0.40, 1.48, wallZ - 0.42, false, false);
  // Glowing interior bar pendant lamps + round mirror visible inside!
  for (const ix of [-0.15, 0.25, 1.05]) {
    part(stage, SPHERE8, bulbGlow, 0.10, 0.10, 0.10, ix, 2.42, wallZ - 0.22, false, false);
  }
  const mirror = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.32, 0.04, 18), lambert(0xd9cab0, { emissive: 0x705634, emissiveIntensity: 0.35 }));
  mirror.rotation.x = Math.PI / 2;
  mirror.position.set(-0.08, 1.88, wallZ - 0.34);
  stage.add(mirror);

  // Dark green-black entrance frame (cleanly tucked between columns x=-1.20..+2.00 and recessed behind z=wallZ+0.16!)
  part(stage, BOX1, darkFrame, 3.20, 0.12, 0.16, 0.40, 2.96, wallZ + 0.08, true, false);
  for (const px of [-1.14, 0.20, 1.94]) {
    part(stage, BOX1, darkFrame, 0.12, 3.02, 0.16, px, 1.51, wallZ + 0.08, true, true);
  }
  // Slightly ajar hollow-frame glass door leaf with delicate white bubble logo & icons (Photo 1!)
  const doorC = document.createElement('canvas');
  doorC.width = 256; doorC.height = 512;
  const dctx = doorC.getContext('2d');
  dctx.fillStyle = 'rgba(20, 38, 34, 0.54)';
  dctx.fillRect(0, 0, 256, 512);
  dctx.strokeStyle = 'rgba(240, 244, 240, 0.85)';
  dctx.lineWidth = 3;
  dctx.beginPath();
  dctx.ellipse(128, 250, 56, 86, 0.08, 0, Math.PI * 2);
  dctx.stroke();
  for (let b = 0; b < 5; b++) {
    dctx.beginPath(); dctx.arc(102, 208 + b * 22, 5, 0, Math.PI * 2); dctx.stroke();
  }
  dctx.fillStyle = 'rgba(235, 242, 238, 0.88)';
  dctx.font = '18px sans-serif'; dctx.textAlign = 'center';
  dctx.fillText('🍸   ☕   🍷', 128, 390);
  const doorGrp = new THREE.Group();
  doorGrp.position.set(-1.07, 0, wallZ + 0.09);
  doorGrp.rotation.y = 0.24; // slightly open inward without clipping!
  stage.add(doorGrp);
  // Hollow 4-piece door frame (left/right stiles + top/bottom rails) so glass never z-fights!
  part(doorGrp, BOX1, darkFrame, 0.10, 2.86, 0.07, 0.05, 1.43, 0, true, true);
  part(doorGrp, BOX1, darkFrame, 0.10, 2.86, 0.07, 1.13, 1.43, 0, true, true);
  part(doorGrp, BOX1, darkFrame, 1.18, 0.14, 0.07, 0.59, 2.79, 0, true, true);
  part(doorGrp, BOX1, darkFrame, 1.18, 0.22, 0.07, 0.59, 0.11, 0, true, true);
  const doorGlassPane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.98, 2.50),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(doorC), transparent: true, side: THREE.DoubleSide, depthWrite: false })
  );
  doorGlassPane.position.set(0.59, 1.47, 0.01);
  doorGrp.add(doorGlassPane);
  part(doorGrp, BOX1, lambert(0xd4b254), 0.12, 0.04, 0.14, 1.07, 1.16, 0.06, false, false); // brass door handle

  // Panorama window glass (x = 0.26 .. 1.88)
  part(stage, BOX1, darkGlass, 1.62, 2.74, 0.04, 1.07, 1.52, wallZ + 0.06, false, false);

  // Outdoor High Wood Counter + White Pot (Photo 1 right) & Distressed Turquoise Wooden Trestle with 2 Black Pots (Photo 2 left!)
  const counter = new THREE.Group();
  counter.position.set(0.62, 0, wallZ + 0.56);
  stage.add(counter);
  part(counter, BOX1, woodWarm, 0.72, 0.06, 0.42, 0, 0.96, 0, true, true);
  for (const [lx, lz] of [[-0.32, -0.17], [0.32, -0.17], [-0.32, 0.17], [0.32, 0.17]]) {
    part(counter, BOX1, ironBlack, 0.04, 0.95, 0.04, lx, 0.475, lz, false, false);
  }
  addPottedPlant(counter, 0.02, 0.99, 0, 0xd4d7d9, 0.34, 0.32, 0.46, false);

  // Distressed turquoise-green wooden trestle bench + 2 black potted plants + black cylindrical ashtray bin (Photo 2!)
  const trestle = new THREE.Group();
  trestle.position.set(1.54, 0, wallZ + 0.62);
  stage.add(trestle);
  const turqWood = lambert(0x3a7c73);
  part(trestle, BOX1, turqWood, 0.98, 0.06, 0.46, 0, 0.94, 0, true, true);
  for (const [lx, lz] of [[-0.44, -0.18], [0.44, -0.18], [-0.44, 0.18], [0.44, 0.18]]) {
    part(trestle, BOX1, turqWood, 0.06, 0.94, 0.06, lx, 0.47, lz, true, false);
  }
  // Diagonal cross-braces of the wooden trestle
  const diag = part(trestle, BOX1, turqWood, 0.98, 0.06, 0.04, 0, 0.48, 0.18, false, false);
  diag.rotation.z = 0.68;
  part(trestle, BOX1, turqWood, 0.94, 0.05, 0.05, 0, 0.22, 0.18, false, false);
  addPottedPlant(trestle, -0.22, 0.97, 0, 0x1a1c1e, 0.28, 0.28, 0.44, false);
  addPottedPlant(trestle,  0.22, 0.97, 0, 0x1a1c1e, 0.28, 0.28, 0.44, false);
  // Black cylindrical ashtray trash bin underneath
  part(trestle, CYL12, lambert(0x1e2024), 0.18, 0.54, 0.18, -0.05, 0.27, 0.02, true, false);

  // 6. Right White Column with Iconic Vertical «S O D ° A / aperitivo bar» Signage (Photo 2!)
  const sodaColC = document.createElement('canvas');
  sodaColC.width = 256; sodaColC.height = 768;
  const sctx = sodaColC.getContext('2d');
  sctx.fillStyle = '#d3d7db';
  sctx.fillRect(0, 0, 256, 768);
  for (let i = 0; i < 220; i++) {
    sctx.fillStyle = i % 2 ? 'rgba(95,105,115,0.08)' : 'rgba(255,255,255,0.16)';
    sctx.fillRect((i * 89) % 256, (i * 131) % 768, 7, 5);
  }
  sctx.strokeStyle = '#1f2226';
  sctx.fillStyle = '#1f2226';
  sctx.lineWidth = 4.5;
  sctx.font = '300 96px "Rubik", sans-serif';
  sctx.textAlign = 'center';
  // Staggered minimalist S O D ° A vertical layout matching Photo 2!
  sctx.fillText('S', 96, 138);
  sctx.beginPath();
  sctx.ellipse(146, 244, 48, 54, -0.18, 0, Math.PI * 2);
  sctx.stroke();
  sctx.fillText('D', 102, 368);
  sctx.beginPath();
  sctx.arc(106, 404, 9, 0, Math.PI * 2);
  sctx.stroke();
  sctx.fillText('A', 150, 484);
  sctx.font = '500 22px "Rubik", sans-serif';
  sctx.fillText('aperitivo bar', 128, 568);
  const sodaColMat = new THREE.MeshLambertMaterial({ map: new THREE.CanvasTexture(sodaColC), polygonOffset: true, polygonOffsetFactor: -1 });
  part(stage, BOX1, plasterLower, 0.94, 3.68, 0.24, 2.52, 1.84, wallZ + 0.06, true, true);
  const sodaColPlane = new THREE.Mesh(new THREE.PlaneGeometry(0.88, 3.16), sodaColMat);
  sodaColPlane.position.set(2.52, 2.02, wallZ + 0.192);
  stage.add(sodaColPlane);

  // 7. Historic Stone Gate Pillar + Iconic «SHOW ME YOUR tips» Chalkboard A-Frame (Photo 2!)
  part(stage, BOX1, lambert(0xbcb6aa), 0.72, 3.02, 0.48, 3.42, 1.51, wallZ + 0.10, true, true);
  part(stage, BOX1, lambert(0xa9a296), 0.84, 0.16, 0.56, 3.42, 3.02, wallZ + 0.10, false, false);
  // Decorative semi-round medallion on stone gate pillar
  const med = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.20, 0.08, 16), lambert(0xc5bfb3));
  med.rotation.x = Math.PI / 2;
  med.position.set(3.42, 2.48, wallZ + 0.35);
  stage.add(med);

  // Wooden A-frame chalkboard with «SHOW ME YOUR tips» + two clinking martini glasses!
  const tipsC = document.createElement('canvas');
  tipsC.width = 384; tipsC.height = 512;
  const tctx = tipsC.getContext('2d');
  tctx.fillStyle = '#181a1c';
  tctx.fillRect(0, 0, 384, 512);
  // Chalk dust texture
  tctx.fillStyle = 'rgba(255,255,255,0.03)';
  for (let i = 0; i < 40; i++) tctx.fillRect((i * 47) % 384, (i * 83) % 512, 36, 12);
  // Two drawn chalk cocktail glasses clinking on top
  tctx.strokeStyle = 'rgba(220,232,235,0.85)';
  tctx.lineWidth = 4;
  // Left martini glass
  tctx.beginPath(); tctx.moveTo(118, 86); tctx.lineTo(164, 96); tctx.lineTo(136, 132); tctx.closePath(); tctx.stroke();
  tctx.beginPath(); tctx.moveTo(136, 132); tctx.lineTo(126, 168); tctx.moveTo(110, 166); tctx.lineTo(142, 172); tctx.stroke();
  // Right champagne flute
  tctx.beginPath(); tctx.moveTo(212, 92); tctx.lineTo(256, 84); tctx.lineTo(240, 132); tctx.closePath(); tctx.stroke();
  tctx.beginPath(); tctx.moveTo(240, 132); tctx.lineTo(248, 168); tctx.moveTo(232, 172); tctx.lineTo(264, 166); tctx.stroke();
  // Chalk text «SHOW ME / YOUR tips»
  tctx.fillStyle = 'rgba(232, 238, 240, 0.92)';
  tctx.font = 'bold 62px "Russo One", sans-serif';
  tctx.textAlign = 'center';
  tctx.fillText('SHOW ME', 192, 266);
  tctx.textAlign = 'left';
  tctx.fillText('YOUR', 28, 344);
  tctx.font = 'italic 68px Georgia, serif';
  tctx.fillText('tips', 228, 352);

  const aframe = new THREE.Group();
  aframe.position.set(3.48, 0, wallZ + 0.88);
  aframe.rotation.y = -0.18;
  stage.add(aframe);
  const frontLeaf = new THREE.Group();
  frontLeaf.position.set(0, 0.62, 0.14);
  frontLeaf.rotation.x = -0.18;
  aframe.add(frontLeaf);
  part(frontLeaf, BOX1, lambert(0x7c5838), 0.78, 1.24, 0.05, 0, 0, 0, true, true);
  const tipsPlane = new THREE.Mesh(
    new THREE.PlaneGeometry(0.68, 1.12),
    new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(tipsC) })
  );
  tipsPlane.position.set(0, 0, 0.032);
  frontLeaf.add(tipsPlane);
  const backLeaf = part(aframe, BOX1, lambert(0x69492e), 0.76, 1.22, 0.04, 0, 0.61, -0.14, true, false);
  backLeaf.rotation.x = 0.18;

  // 8. Corrugated Metal Fence with Red/Turquoise Street Graffiti + Sidewalk Tables + Overhanging Trees (Photo 2 right!)
  const grafC = document.createElement('canvas');
  grafC.width = 512; grafC.height = 256;
  const gr = grafC.getContext('2d');
  gr.fillStyle = '#9aa1a8';
  gr.fillRect(0, 0, 512, 256);
  // Horizontal corrugated metal ribs
  for (let y = 0; y < 256; y += 16) {
    gr.fillStyle = 'rgba(255,255,255,0.22)';
    gr.fillRect(0, y, 512, 5);
    gr.fillStyle = 'rgba(30,36,44,0.26)';
    gr.fillRect(0, y + 7, 512, 5);
  }
  // Wild red & turquoise street graffiti strokes matching Photo 2!
  gr.lineCap = 'round'; gr.lineJoin = 'round';
  gr.strokeStyle = 'rgba(225, 42, 48, 0.85)';
  gr.lineWidth = 10;
  for (let i = 0; i < 6; i++) {
    const bx = 46 + i * 78;
    gr.beginPath();
    gr.moveTo(bx, 38); gr.lineTo(bx - 14, 218);
    gr.moveTo(bx, 42); gr.lineTo(bx + 44, 72); gr.lineTo(bx + 12, 146); gr.lineTo(bx + 48, 214);
    gr.stroke();
  }
  gr.strokeStyle = 'rgba(42, 210, 195, 0.78)';
  gr.lineWidth = 8;
  gr.beginPath();
  gr.moveTo(22, 118); gr.bezierCurveTo(130, 55, 240, 190, 380, 96);
  gr.moveTo(180, 196); gr.lineTo(470, 152);
  gr.stroke();

  const grafTex = new THREE.CanvasTexture(grafC);
  grafTex.wrapS = THREE.RepeatWrapping;
  grafTex.repeat.set(2.0, 1);
  // Concrete low ledge + corrugated graffiti fence (x = 3.8 .. 12.2)
  part(stage, BOX1, lambert(0xa7a298), 8.6, 0.62, 0.44, 8.05, 0.31, wallZ + 0.08, true, true);
  part(stage, BOX1, new THREE.MeshLambertMaterial({ map: grafTex }), 8.5, 2.38, 0.12, 8.05, 1.78, wallZ - 0.04, true, true);

  // Two sidewalk bistro tables right beside the graffiti fence!
  addBistroSet(stage, 5.25, wallZ + 0.88, true);
  addBistroSet(stage, 7.65, wallZ + 0.88, false);

  // Big lush sunny Tbilisi courtyard trees rising behind the graffiti fence (Photo 2 top right!)
  for (const [tx, tz, th] of [[4.8, wallZ - 0.72, 4.4], [6.6, wallZ - 0.92, 5.2], [9.2, wallZ - 0.80, 4.8]]) {
    part(stage, CYL8, lambert(0x524030, { pbr: 'wood' }), 0.34, th, 0.34, tx, th * 0.5, tz, true, false);
    const crownCols = [0x4c7c2c, 0x629638, 0x3b6622, 0x77ab44];
    for (let k = 0; k < 7; k++) {
      const a = (k / 7) * Math.PI * 2;
      const sc = 1.15 + (k % 3) * 0.35;
      part(stage, DODEC, lambert(crownCols[k % crownCols.length], { pbr: 'foliage' }),
        sc * 1.25, sc * 0.92, sc,
        tx + Math.cos(a) * 1.05, th - 0.25 + (k % 3) * 0.55, tz + 0.65 + Math.sin(a) * 0.75, true, false);
    }
  }

  // Nocturnal Edison sconce halos, warm aperitivo doorway glow & sidewalk night streetlamp
  addGlowHalo(stage, -1.52, 3.25, wallZ + 0.34, 0xffcc72, 2.6, 0.65);
  addGlowHalo(stage,  1.22, 3.25, wallZ + 0.34, 0xffcc72, 2.6, 0.65);
  addGlowHalo(stage, -0.25, 2.15, wallZ + 0.38, 0xffb85c, 3.2, 0.45);
  addGlowHalo(stage, -4.40, 2.25, wallZ + 0.34, 0xffad52, 2.8, 0.42);
  // Classic wrought-iron streetlamp near the SODA sidewalk bistro tables
  const sLamp = new THREE.Group();
  sLamp.position.set(6.55, 0, 1.35);
  const sPole = lambert(0x1b1e24, { pbr: 'metal' });
  const sBulb = lambert(0xfff0c4, { emissive: 0xffc668, emissiveIntensity: 1.8 });
  part(sLamp, CYL8, sPole, 0.22, 1.4, 0.22, 0, 0.7, 0, false, false);
  part(sLamp, CYL8, sPole, 0.12, 4.6, 0.12, 0, 3.4, 0, false, false);
  part(sLamp, BOX1, sPole, 1.15, 0.08, 0.10, -0.52, 5.55, -0.18, false, false);
  part(sLamp, CYL6, sBulb, 0.34, 0.24, 0.34, -1.05, 5.42, -0.25, false, false);
  addGlowHalo(sLamp, -1.05, 5.42, -0.25, 0xffcc76, 3.8, 0.72);
  stage.add(sLamp);

  // Contact AO strip along historic building facade + reflective wet night aperitivo puddles
  addWallAO(stage, -0.5, wallZ + 0.04, 24, 0.95);
  addPuddles(stage, [
    [-4.8, 0.92, 1.05, 0.44, 0.14],
    [ 1.1, 1.15, 0.92, 0.38, -0.18],
    [ 5.8, 0.80, 1.00, 0.40, 0.10]
  ]);

  return stage;
}

stageGroups.birja = buildBirjaStage();
stageGroups.buro = buildBuroStage();
stageGroups.poddon = buildPoddonStage();
stageGroups.soda = buildSodaStage();

function setLocation(locId, clearDecals = true) {
  selectedLocation = (locId === 'buro' || locId === 'poddon' || locId === 'soda') ? locId : 'birja';
  for (const [id, grp] of Object.entries(stageGroups)) {
    grp.visible = (id === selectedLocation);
  }
  if (skyDomeMat && SKY_TEXTURES[selectedLocation]) {
    skyDomeMat.map = SKY_TEXTURES[selectedLocation];
    skyDomeMat.needsUpdate = true;
  }

  if (selectedLocation === 'buro') {
    // Deep nocturnal Old-Tbilisi courtyard lit by BURO golden chandelier, arch lantern & cyan neon!
    scene.background.setHex(0x090d18);
    scene.fog.color.setHex(0x090d18);
    scene.fog.density = 0.025;
    hemi.color.setHex(0x4a6494);
    hemi.groundColor.setHex(0x181418);
    hemi.intensity = 0.56;
    rimLight.color.setHex(0x7ca6e8);
    rimLight.intensity = 0.64;
    lampLight.color.setHex(0xffc978);
    lampLight.position.set(4.8, 4.6, 1.4);
    lampLight.intensity = 3.8;
    lampLight2.color.setHex(0xffb562);
    lampLight2.position.set(-4.8, 4.6, 1.6);
    lampLight2.intensity = 3.2;
    barGlow.color.setHex(0xffb24c);
    barGlow.position.set(0.1, 2.8, -2.2);
    barGlow.intensity = 4.2;
    doorGlow.color.setHex(0x52e0e8);
    doorGlow.position.set(-2.5, 2.2, -2.2);
    doorGlow.intensity = 2.6;
  } else if (selectedLocation === 'poddon') {
    // Moody midnight Old-Tbilisi courtyard lit by yard streetlamp, arched doorway lantern & turquoise pallet!
    scene.background.setHex(0x080d17);
    scene.fog.color.setHex(0x080d17);
    scene.fog.density = 0.024;
    hemi.color.setHex(0x486492);
    hemi.groundColor.setHex(0x17181d);
    hemi.intensity = 0.58;
    rimLight.color.setHex(0x7eaee6);
    rimLight.intensity = 0.64;
    lampLight.color.setHex(0xffcc78);
    lampLight.position.set(5.2, 5.2, 1.4);
    lampLight.intensity = 4.4;
    lampLight2.color.setHex(0xffbb68);
    lampLight2.position.set(-4.2, 4.6, 2.0);
    lampLight2.intensity = 3.1;
    barGlow.color.setHex(0x5ee4ec);
    barGlow.position.set(1.9, 2.0, -1.8);
    barGlow.intensity = 2.8;
    doorGlow.color.setHex(0xffbe64);
    doorGlow.position.set(-0.35, 3.0, -1.8);
    doorGlow.intensity = 3.4;
  } else if (selectedLocation === 'soda') {
    // Warm late-night Old-Tbilisi aperitivo street lit by Edison sconces, streetlamp & ajar SODA doorway!
    scene.background.setHex(0x0b0d18);
    scene.fog.color.setHex(0x0b0d18);
    scene.fog.density = 0.024;
    hemi.color.setHex(0x506694);
    hemi.groundColor.setHex(0x1c1718);
    hemi.intensity = 0.56;
    rimLight.color.setHex(0x82a8e4);
    rimLight.intensity = 0.62;
    lampLight.color.setHex(0xffc974);
    lampLight.position.set(5.4, 5.2, 1.5);
    lampLight.intensity = 4.4;
    lampLight2.color.setHex(0xffb862);
    lampLight2.position.set(-4.5, 4.6, 1.9);
    lampLight2.intensity = 3.2;
    barGlow.color.setHex(0xffbc62);
    barGlow.position.set(0.0, 2.6, -2.0);
    barGlow.intensity = 3.8;
    doorGlow.color.setHex(0xffa94d);
    doorGlow.position.set(-3.8, 2.2, -1.8);
    doorGlow.intensity = 2.8;
  } else {
    // Birja ² — nocturnal Tbilisi promenade lit by twin boulevard streetlamps & warm basement bar glow!
    scene.background.setHex(0x0a0f1c);
    scene.fog.color.setHex(0x0a0f1c);
    scene.fog.density = 0.024;
    hemi.color.setHex(0x4c6898);
    hemi.groundColor.setHex(0x17181d);
    hemi.intensity = 0.58;
    rimLight.color.setHex(0x7ca6e8);
    rimLight.intensity = 0.62;
    lampLight.color.setHex(0xffcc78);
    lampLight.position.set(4.8, 5.4, 1.4);
    lampLight.intensity = 4.5;
    lampLight2.color.setHex(0xffc06c);
    lampLight2.position.set(-5.0, 5.4, 1.4);
    lampLight2.intensity = 3.8;
    barGlow.color.setHex(0xff9644);
    barGlow.position.set(0.4, 2.7, -3.4);
    barGlow.intensity = 3.2;
    doorGlow.color.setHex(0xffb256);
    doorGlow.position.set(3.6, 1.5, -1.7);
    doorGlow.intensity = 3.4;
  }
  if (clearDecals && typeof clearBloodDecals === 'function') clearBloodDecals();
  if (clearDecals && typeof resetPassersbyForLocation === 'function') resetPassersbyForLocation();
}
setLocation('birja', false);

// ---------- High-Poly Sculpted Stylized PBR Humans (Fighters + Passersby) ----------
function makeNoiseBumpTexture(mode = 'skin') {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 256, 256);

  if (mode === 'fabric') {
    // Soft woven cotton / sweater micro-weave
    for (let y = 0; y < 256; y += 4) {
      ctx.fillStyle = y % 8 === 0 ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.16)';
      ctx.fillRect(0, y, 256, 2);
    }
    for (let x = 0; x < 256; x += 4) {
      ctx.fillStyle = x % 8 === 0 ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.14)';
      ctx.fillRect(x, 0, 2, 256);
    }
  } else if (mode === 'denim') {
    // Diagonal denim twill weave
    ctx.strokeStyle = 'rgba(255,255,255,0.18)';
    ctx.lineWidth = 2;
    for (let i = -256; i < 512; i += 6) {
      ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i + 256, 256); ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(0,0,0,0.15)';
    for (let i = -256; i < 512; i += 6) {
      ctx.beginPath(); ctx.moveTo(i + 3, 0); ctx.lineTo(i + 259, 256); ctx.stroke();
    }
  } else if (mode === 'hair') {
    // Fine vertical hair strands
    for (let x = 0; x < 256; x += 2) {
      const v = 96 + (hash(x, 17) % 68);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect(x, 0, 2, 256);
    }
  } else if (mode === 'leather') {
    // Pebbled leather grain
    for (let i = 0; i < 2400; i++) {
      const gx = hash(i, 31) % 256, gy = hash(i, 47) % 256;
      const r = 1.5 + (i % 3);
      ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.18)';
      ctx.beginPath(); ctx.arc(gx, gy, r, 0, Math.PI * 2); ctx.fill();
    }
  } else {
    // Subtle realistic human skin pores & organic variation
    for (let i = 0; i < 3200; i++) {
      const gx = hash(i, 7) % 256, gy = hash(i, 19) % 256;
      ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)';
      ctx.fillRect(gx, gy, 2, 2);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(mode === 'hair' ? 3 : 2, mode === 'hair' ? 1 : 2);
  return tex;
}

const PBR_BUMPS = {
  skin: makeNoiseBumpTexture('skin'),
  fabric: makeNoiseBumpTexture('fabric'),
  denim: makeNoiseBumpTexture('denim'),
  leather: makeNoiseBumpTexture('leather'),
  hair: makeNoiseBumpTexture('hair')
};

// Realistic detailed eyeball texture (warm sclera + radial iris fibers + dark pupil + specular highlight)
const eyeMatCache = new Map();
function makeEyeMat(irisColor = '#4a3525') {
  if (eyeMatCache.has(irisColor)) return eyeMatCache.get(irisColor);
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const ctx = c.getContext('2d');
  // Sclera with natural soft warm edge shading
  ctx.fillStyle = '#f6f1ea';
  ctx.fillRect(0, 0, 256, 128);
  const cx = 128, cy = 64;
  // Vivid iris with limbal ring & radial fibers
  const irisGrad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 46);
  irisGrad.addColorStop(0.0, '#101014');
  irisGrad.addColorStop(0.42, irisColor);
  irisGrad.addColorStop(0.84, irisColor);
  irisGrad.addColorStop(1.0, '#161214');
  ctx.fillStyle = irisGrad;
  ctx.beginPath(); ctx.arc(cx, cy, 46, 0, Math.PI * 2); ctx.fill();
  // Radial iris fibers
  ctx.strokeStyle = 'rgba(255,248,230,0.28)';
  ctx.lineWidth = 1.6;
  for (let i = 0; i < 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * 16, cy + Math.sin(a) * 16);
    ctx.lineTo(cx + Math.cos(a) * 41, cy + Math.sin(a) * 41);
    ctx.stroke();
  }
  // Deep pupil
  ctx.fillStyle = '#090a0e';
  ctx.beginPath(); ctx.arc(cx, cy, 19, 0, Math.PI * 2); ctx.fill();
  // Crisp wet cornea catchlights
  ctx.fillStyle = '#ffffff';
  ctx.beginPath(); ctx.arc(cx + 12, cy - 11, 7.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,0.70)';
  ctx.beginPath(); ctx.arc(cx - 10, cy + 10, 3.2, 0, Math.PI * 2); ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.10,
    metalness: 0.04,
    envMap: !isSoftGL ? ENV_TEX : null,
    envMapIntensity: 0.75
  });
  eyeMatCache.set(irisColor, mat);
  return mat;
}

const stdCache = new Map();
function stdMat(color, opts = {}) {
  const texKind = opts.tex || '';
  const key = `s|${color}|${opts.rough ?? 0.68}|${opts.metal ?? 0.04}|${opts.emissive ?? 0}|${opts.emissiveIntensity ?? 0}|${opts.opacity ?? 1}|${texKind}`;
  if (stdCache.has(key)) return stdCache.get(key);

  const rough = opts.rough ?? (texKind === 'skin' ? 0.56 : texKind === 'leather' ? 0.34 : texKind === 'hair' ? 0.56 : texKind === 'gloss' ? 0.14 : 0.72);
  const metal = opts.metal ?? 0.04;
  const cfg = {
    color,
    roughness: rough,
    metalness: metal,
    emissive: opts.emissive ?? 0,
    emissiveIntensity: opts.emissiveIntensity ?? 0,
    transparent: opts.opacity !== undefined && opts.opacity < 1,
    opacity: opts.opacity ?? 1
  };
  if (!isSoftGL && texKind && PBR_BUMPS[texKind]) {
    cfg.bumpMap = PBR_BUMPS[texKind];
    cfg.bumpScale = texKind === 'skin' ? 0.004 : texKind === 'hair' ? 0.014 : texKind === 'leather' ? 0.012 : 0.009;
  }
  // Scope reflections to genuinely reflective materials (gloss, leather, metals) so skin/fabric stay warm & fast!
  if (!isSoftGL && ENV_TEX && (texKind === 'gloss' || texKind === 'leather' || metal >= 0.30)) {
    cfg.envMap = ENV_TEX;
    cfg.envMapIntensity = (texKind === 'gloss' || metal >= 0.4) ? 0.90 : 0.52;
  }
  const m = new THREE.MeshStandardMaterial(cfg);
  stdCache.set(key, m);
  return m;
}

// Smooth high-poly character primitives (balanced for crisp curves & 60 FPS across desktop + mobile!)
const SPHERE18 = new THREE.SphereGeometry(0.5, 18, 12);
const CYL16 = new THREE.CylinderGeometry(0.5, 0.5, 1, 18);
const HALF_LID = new THREE.SphereGeometry(0.036, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.46);
const TORUS14 = new THREE.TorusGeometry(0.5, 0.14, 10, 18);
const CONE12 = new THREE.ConeGeometry(0.5, 1, 16);

function makeLathe(pts, segs = 22) {
  const g = new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), segs);
  g.computeVertexNormals();
  return g;
}

// Anatomical high-poly Male & Female Torsos (24 smooth radial segments)
const TORSO_LATHE = makeLathe([
  [0.01, 0.00], [0.215, 0.03], [0.228, 0.14], [0.248, 0.27],
  [0.278, 0.42], [0.312, 0.55], [0.285, 0.61], [0.195, 0.66], [0.105, 0.69], [0.01, 0.70]
], 24);

const TORSO_LATHE_FEM = makeLathe([
  [0.01, 0.00], [0.220, 0.03], [0.188, 0.17], [0.196, 0.29],
  [0.245, 0.43], [0.258, 0.54], [0.232, 0.61], [0.155, 0.66], [0.092, 0.69], [0.01, 0.70]
], 24);

// Sculpted Anatomical Head (chin -> tapered jaw -> cheekbones -> cranium, 24 segments)
const HEAD_LATHE = makeLathe([
  [0.01, 0.065], [0.068, 0.082], [0.112, 0.125], [0.148, 0.185],
  [0.165, 0.248], [0.168, 0.308], [0.154, 0.365], [0.115, 0.405], [0.055, 0.425], [0.01, 0.430]
], 24);

// Anatomical Tapered Limbs with Rounded Joint Caps (18 radial segments — seamless elbows & knees!)
const CAP_ARM = makeLathe([
  [0.01, -0.185], [0.058, -0.172], [0.070, -0.135], [0.074, -0.05],
  [0.086, 0.05], [0.088, 0.13], [0.068, 0.175], [0.01, 0.188]
], 18);

const CAP_FOREARM = makeLathe([
  [0.01, -0.178], [0.044, -0.164], [0.052, -0.12], [0.058, -0.04],
  [0.070, 0.06], [0.072, 0.14], [0.058, 0.172], [0.01, 0.182]
], 18);

const CAP_THIGH = makeLathe([
  [0.01, -0.258], [0.076, -0.242], [0.088, -0.195], [0.098, -0.08],
  [0.116, 0.06], [0.122, 0.18], [0.095, 0.242], [0.01, 0.258]
], 18);

const CAP_SHIN = makeLathe([
  [0.01, -0.238], [0.054, -0.222], [0.062, -0.12], [0.086, 0.04],
  [0.090, 0.13], [0.084, 0.212], [0.068, 0.234], [0.01, 0.244]
], 18);

const FINGER_GEO = new THREE.CapsuleGeometry(0.016, 0.042, 3, 6);

// Sculpted Anatomical Hand with individual curled fingers & opposable thumb!
function makeSculptedHand(skinMat, side, isFem = false, clenched = true) {
  const hand = new THREE.Group();
  const s = isFem ? 0.86 : 1.0;
  // Palm
  part(hand, SPHERE18, skinMat, 0.105 * s, 0.115 * s, 0.062 * s, 0, -0.01, 0);
  // 4 sculpted fingers with knuckles
  for (let i = 0; i < 4; i++) {
    const fx = (-0.036 + i * 0.024) * s;
    const fLen = (i === 1 || i === 2 ? 1.08 : 0.92) * s;
    const f = new THREE.Mesh(FINGER_GEO, skinMat);
    f.scale.set(s, fLen, s);
    if (clenched) {
      f.position.set(fx, -0.052 * s, 0.026 * s);
      f.rotation.x = 1.15;
    } else {
      f.position.set(fx, -0.072 * s, 0.010 * s);
      f.rotation.x = 0.22;
    }
    hand.add(f);
  }
  // Opposable thumb
  const thumb = new THREE.Mesh(FINGER_GEO, skinMat);
  thumb.scale.set(s * 1.12, s * 0.95, s * 1.12);
  thumb.position.set(-side * 0.056 * s, -0.015 * s, 0.036 * s);
  thumb.rotation.set(clenched ? 0.85 : 0.35, 0, side * (clenched ? 0.72 : 0.42));
  hand.add(thumb);
  return hand;
}

// Detailed Sculpted Sneaker / High-Heel Shoe
function makeSculptedShoe(shoeMat, soleMat, isHeel = false, skinMat = null) {
  const foot = new THREE.Group();
  if (isHeel) {
    // Sleek glossy stiletto pump with contoured arch & exposed instep!
    if (skinMat) part(foot, SPHERE18, skinMat, 0.10, 0.08, 0.17, 0, 0.035, 0.01, false, false);
    part(foot, SPHERE18, shoeMat, 0.125, 0.082, 0.26, 0, 0.005, 0.035);
    part(foot, SPHERE18, shoeMat, 0.095, 0.060, 0.13, 0, -0.005, 0.135, false, false);
    part(foot, CYL16, shoeMat, 0.028, 0.115, 0.028, 0, -0.028, -0.085, false, false); // stiletto heel
  } else {
    // Sculpted sneaker with cushioned midsole, toe cap, collar, tongue & laces!
    part(foot, SPHERE18, shoeMat, 0.165, 0.135, 0.27, 0, 0.015, 0.015);
    part(foot, SPHERE18, shoeMat, 0.150, 0.098, 0.17, 0, -0.005, 0.125, false, false); // toe box
    part(foot, SPHERE18, soleMat, 0.175, 0.055, 0.31, 0, -0.042, 0.035, false, false); // cushioned rubber midsole
    part(foot, SPHERE18, shoeMat, 0.13, 0.09, 0.12, 0, 0.065, -0.04, false, false);     // ankle collar
    for (let l = 0; l < 3; l++) {
      part(foot, CYL16, soleMat, 0.014, 0.095, 0.014, 0, 0.048 - l * 0.016, 0.065 + l * 0.032, false, false).rotation.z = Math.PI / 2;
    }
  }
  return foot;
}

// Detailed Facial Features Helper (textured eyes with irises, eyelids, contoured nose & lips!)
function buildDetailedFace(head, { skin, blush, hair, isFem = false, iris = '#4a3525', glamour = false, drunken = true, mustache = false }) {
  // Anatomical neck + sculpted cranium/jaw
  part(head, CYL16, skin, isFem ? 0.115 : 0.142, 0.17, isFem ? 0.115 : 0.142, 0, 0.04, -0.01);
  const skull = new THREE.Mesh(HEAD_LATHE, skin);
  skull.scale.set(isFem ? 0.92 : 1.0, 1.0, isFem ? 0.96 : 1.02);
  skull.castShadow = true; skull.receiveShadow = true;
  head.add(skull);

  // Sculpted ears with inner ear contour
  for (const side of [-1, 1]) {
    part(head, SPHERE18, skin, 0.058, 0.098, 0.048, side * (isFem ? 0.155 : 0.168), 0.235, -0.012, false, false);
    part(head, SPHERE18, blush, 0.028, 0.056, 0.028, side * (isFem ? 0.162 : 0.176), 0.235, -0.004, false, false);
  }

  // Realistic Textured Eyeballs with Vivid Radial Irises & Fitted Eyelids
  const eyeM = makeEyeMat(iris);
  const bagMat = stdMat(0xc78d78, { rough: 0.65, tex: 'skin' });
  for (const side of [-1, 1]) {
    const ex = side * (isFem ? 0.064 : 0.068);
    const eye = new THREE.Mesh(SPHERE18, eyeM);
    eye.scale.set(0.068, 0.066, 0.064);
    eye.position.set(ex, 0.250, 0.144);
    eye.rotation.y = -Math.PI / 2; // orient iris squarely forward (+Z)
    head.add(eye);

    // Fitted upper eyelid (+ soft glam eyeshadow for Эскортница)
    const lid = new THREE.Mesh(HALF_LID, glamour ? stdMat(0xa64d84, { rough: 0.45 }) : skin);
    lid.position.set(ex, 0.254, 0.145);
    lid.rotation.x = drunken ? 0.12 : -0.04;
    lid.rotation.z = side * (drunken ? -0.08 : -0.03);
    head.add(lid);

    if (drunken && !isFem) {
      part(head, SPHERE18, bagMat, 0.056, 0.016, 0.024, ex, 0.218, 0.152, false, false);
    }
    if (glamour) {
      part(head, BOX1, stdMat(0x141216, { rough: 0.35 }), 0.068, 0.013, 0.022, ex + side * 0.010, 0.272, 0.168, false, false).rotation.z = side * 0.20;
    }
    // Contoured expressive eyebrow (2-segment arch!)
    const b1 = part(head, CYL16, hair, 0.019, 0.052, 0.019, ex - side * 0.012, 0.304, 0.152, false, false);
    b1.rotation.z = Math.PI / 2 + side * (drunken ? 0.18 : 0.08);
    const b2 = part(head, CYL16, hair, 0.016, 0.042, 0.016, ex + side * 0.024, 0.300, 0.148, false, false);
    b2.rotation.z = Math.PI / 2 - side * 0.22;
  }

  // Sculpted Anatomical Nose (bridge + tip + subtle nostrils) & Soft Cheek Blush
  const bridge = part(head, CYL16, skin, 0.032, 0.072, 0.038, 0, 0.228, 0.158, false, false);
  bridge.rotation.x = -0.24;
  part(head, SPHERE18, drunken ? blush : skin, isFem ? 0.048 : 0.060, 0.044, 0.056, 0, 0.198, 0.175, false, false);
  part(head, SPHERE18, skin, 0.025, 0.021, 0.025, -0.022, 0.190, 0.166, false, false);
  part(head, SPHERE18, skin, 0.025, 0.021, 0.025,  0.022, 0.190, 0.166, false, false);
  if (drunken) {
    part(head, SPHERE18, blush, 0.074, 0.040, 0.022, -0.098, 0.182, 0.136, false, false);
    part(head, SPHERE18, blush, 0.074, 0.040, 0.022,  0.098, 0.182, 0.136, false, false);
  }
  if (mustache) {
    part(head, SPHERE18, hair, 0.078, 0.032, 0.036, -0.028, 0.162, 0.154, false, false).rotation.z = 0.18;
    part(head, SPHERE18, hair, 0.078, 0.032, 0.036,  0.028, 0.162, 0.154, false, false).rotation.z = -0.18;
  }
}

function makeFighterMesh(def) {
  const root = new THREE.Group();
  const id = def.id;

  // Contact shadow disc under feet
  const shadow = new THREE.Mesh(
    new THREE.CircleGeometry(0.66 * Math.min(1.15, def.scaleXZ), 24),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.34 })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.018;
  root.add(shadow);

  // Amber "Кураж!" floor aura ring when hyped up from yelling (E)
  const courageRing = new THREE.Mesh(
    new THREE.RingGeometry(0.48, 0.64, 24),
    new THREE.MeshBasicMaterial({ color: 0xffc83d, transparent: true, opacity: 0, side: THREE.DoubleSide })
  );
  courageRing.rotation.x = -Math.PI / 2;
  courageRing.position.y = 0.024;
  root.add(courageRing);

  // Character body pivot with distinct height & build proportions
  const rig = new THREE.Group();
  rig.scale.set(def.scaleXZ, def.scaleY, def.scaleXZ);
  root.add(rig);

  const skin = stdMat(def.skin, { tex: 'skin', rough: 0.50 });
  const blush = stdMat(0xe27870, { tex: 'skin', rough: 0.48 });
  const hair = stdMat(def.hair, { tex: 'hair', rough: 0.52 });
  const goldMat = stdMat(0xf5c842, { rough: 0.20, metal: 0.88 });
  const leather = stdMat(0x231d1b, { tex: 'leather', rough: 0.34, metal: 0.08 });
  const sole = stdMat(0xf0ece2, { rough: 0.65 });

  // Character-specific PBR outfit palettes (woven fabric, denim twill, pebbled leather & gloss)
  const isFem = id === 'barista' || id === 'glamour' || id === 'broker';
  let topMat, pantsMat, sleeveMat, foreMat, shoeLMat, shoeRMat;
  if (id === 'itguy') {
    topMat = stdMat(0x1db8a6, { tex: 'fabric', rough: 0.78 });
    pantsMat = stdMat(0xf08c2b, { tex: 'denim', rough: 0.80 });
    sleeveMat = stdMat(0xe84393, { tex: 'fabric', rough: 0.78 });
    foreMat = stdMat(0xffd23f, { tex: 'fabric', rough: 0.78 });
    shoeLMat = stdMat(0x2563eb, { tex: 'leather', rough: 0.38 });
    shoeRMat = stdMat(0x65d63e, { tex: 'leather', rough: 0.38 });
  } else if (id === 'crypto') {
    topMat = stdMat(0xf8f8fa, { tex: 'fabric', rough: 0.72 });
    pantsMat = stdMat(0x181920, { tex: 'fabric', rough: 0.56 });
    sleeveMat = stdMat(0x16171e, { tex: 'leather', rough: 0.28, metal: 0.14 });
    foreMat = sleeveMat;
    shoeLMat = stdMat(0x14151a, { tex: 'leather', rough: 0.26, metal: 0.18 });
    shoeRMat = shoeLMat;
  } else if (id === 'barista') {
    topMat = stdMat(0xf4efe3, { tex: 'fabric', rough: 0.80 });
    pantsMat = stdMat(0x252c3b, { tex: 'fabric', rough: 0.82 });
    sleeveMat = stdMat(0x364a63, { tex: 'fabric', rough: 0.78 });
    foreMat = sleeveMat;
    shoeLMat = stdMat(0x222228, { tex: 'leather', rough: 0.45 });
    shoeRMat = shoeLMat;
  } else if (id === 'glamour') {
    topMat = stdMat(0xc91e3a, { tex: 'gloss', rough: 0.28, metal: 0.18, clearcoat: 0.65 });
    pantsMat = skin;
    sleeveMat = skin;
    foreMat = skin;
    shoeLMat = stdMat(0xc9122b, { tex: 'gloss', rough: 0.16, metal: 0.14, clearcoat: 1.0 });
    shoeRMat = shoeLMat;
  } else if (id === 'dj') {
    // Total-black club streetwear + screaming bright neon-lime/orange sneakers!
    topMat = stdMat(0x111216, { tex: 'fabric', rough: 0.82 });
    pantsMat = stdMat(0x0d0e12, { tex: 'fabric', rough: 0.84 });
    sleeveMat = stdMat(0x13141a, { tex: 'fabric', rough: 0.80 });
    foreMat = sleeveMat;
    shoeLMat = stdMat(0x39ff14, { tex: 'gloss', rough: 0.22, metal: 0.08, emissive: 0x1ea808, emissiveIntensity: 0.42 });
    shoeRMat = shoeLMat;
  } else if (id === 'broker') {
    // Chic Tbilisi real-estate broker: burgundy blazer, crisp ivory blouse, wide warm-sand palazzo trousers!
    topMat = stdMat(0xfaf6ee, { tex: 'fabric', rough: 0.72 });
    pantsMat = stdMat(0xd4be9c, { tex: 'fabric', rough: 0.80 });
    sleeveMat = stdMat(0x732044, { tex: 'fabric', rough: 0.70 });
    foreMat = sleeveMat;
    shoeLMat = stdMat(0x2e211e, { tex: 'leather', rough: 0.34 });
    shoeRMat = shoeLMat;
  } else {
    topMat = stdMat(0x267a56, { tex: 'fabric', rough: 0.74 });
    pantsMat = stdMat(0x527399, { tex: 'denim', rough: 0.82 });
    sleeveMat = stdMat(0xf2ead7, { tex: 'fabric', rough: 0.76 });
    foreMat = sleeveMat;
    shoeLMat = stdMat(0xe8e5dc, { tex: 'leather', rough: 0.40 });
    shoeRMat = shoeLMat;
  }

  // Hips & pelvis
  const hips = new THREE.Group();
  hips.position.set(0, 0.96, 0);
  rig.add(hips);

  if (id === 'glamour') {
    const skirtMat = stdMat(0x1b1822, { tex: 'leather', rough: 0.30, metal: 0.12 });
    const skirtGeo = new THREE.CylinderGeometry(0.20, 0.31, 0.34, 30);
    const skirt = new THREE.Mesh(skirtGeo, skirtMat);
    skirt.position.set(0, -0.07, 0);
    skirt.castShadow = true; skirt.receiveShadow = true;
    hips.add(skirt);
    part(hips, CYL16, goldMat, 0.41, 0.038, 0.31, 0, 0.08, 0);
  } else if (id === 'barista') {
    part(hips, SPHERE18, pantsMat, 0.50, 0.26, 0.36, 0, -0.02, 0);
    part(hips, CYL16, stdMat(0xa83e32, { tex: 'fabric', rough: 0.72 }), 0.47, 0.12, 0.36, 0, 0.07, 0);
    part(hips, SPHERE18, stdMat(0xc44c3d, { tex: 'fabric', rough: 0.72 }), 0.16, 0.11, 0.10, 0.14, 0.07, -0.18);
  } else if (id === 'dj') {
    // Baggy total-black club cargo pants with dark metallic buckle
    part(hips, SPHERE18, pantsMat, 0.49, 0.26, 0.36, 0, -0.02, 0);
    part(hips, CYL16, stdMat(0x181a20, { tex: 'leather', rough: 0.42 }), 0.48, 0.075, 0.36, 0, 0.06, 0);
    part(hips, BOX1, stdMat(0x7c828f, { rough: 0.28, metal: 0.75 }), 0.09, 0.065, 0.04, 0, 0.06, 0.18);
  } else if (id === 'broker') {
    // High-waisted wide sand palazzo trousers with slim dark leather belt & gold clasp
    part(hips, SPHERE18, pantsMat, 0.50, 0.26, 0.36, 0, -0.02, 0);
    part(hips, CYL16, stdMat(0x3b231d, { tex: 'leather', rough: 0.35 }), 0.46, 0.07, 0.34, 0, 0.07, 0);
    part(hips, BOX1, goldMat, 0.08, 0.055, 0.04, 0, 0.07, 0.175);
  } else {
    part(hips, SPHERE18, pantsMat, 0.46, 0.24, 0.34, 0, -0.02, 0);
    const belt = part(hips, CYL16, leather, 0.46, 0.075, 0.35, 0, 0.06, 0);
    belt.rotation.z = -0.04;
    part(hips, BOX1, goldMat, 0.095, 0.07, 0.04, 0.03, 0.06, 0.175);
  }

  // Sculpted Anatomical Torso (32-segment male/female mesh!)
  const torso = new THREE.Group();
  torso.position.set(0, 0.07, 0);
  hips.add(torso);
  const torsoMesh = new THREE.Mesh(isFem ? TORSO_LATHE_FEM : TORSO_LATHE, topMat);
  torsoMesh.scale.set(isFem ? 0.94 : (id === 'dj' ? 1.07 : 1.0), 1.0, isFem ? 0.72 : (id === 'dj' ? 0.80 : 0.74));
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  torso.add(torsoMesh);

  let dangleProp = null;
  let shirtTail = null;
  let bellyProp = null;
  let glassesProp = null;
  let bagProp = null;
  let bouquetProp = null;
  let vodkaProp = null;

  if (id === 'itguy') {
    part(torso, SPHERE18, stdMat(0xffd23f, { tex: 'fabric', rough: 0.78 }), 0.28, 0.26, 0.14, -0.11, 0.42, 0.14, false, false);
    part(torso, SPHERE18, stdMat(0xe84393, { tex: 'fabric', rough: 0.78 }), 0.26, 0.24, 0.14,  0.12, 0.24, 0.15, false, false);
    part(torso, SPHERE18, stdMat(0x8b5cf6, { tex: 'fabric', rough: 0.78 }), 0.24, 0.20, 0.12, -0.08, 0.18, 0.15, false, false);
    part(torso, TORUS14, stdMat(0xff6b35, { tex: 'fabric', rough: 0.78 }), 0.25, 0.24, 0.16, 0, 0.65, 0.0, false, false).rotation.x = Math.PI / 2;
    shirtTail = new THREE.Group();
    shirtTail.position.set(0.12, 0.03, 0.12);
    part(shirtTail, SPHERE18, stdMat(0xffd23f, { tex: 'fabric', rough: 0.8 }), 0.24, 0.22, 0.09, 0, -0.08, 0.01);
    torso.add(shirtTail);
    dangleProp = new THREE.Group();
    dangleProp.position.set(0, 0.38, -0.24);
    const bpMain = stdMat(0x2d406b, { tex: 'fabric', rough: 0.74 });
    const bpAccent = stdMat(0xff6b35, { tex: 'fabric', rough: 0.70 });
    const bpLime = stdMat(0x84cc16, { rough: 0.60 });
    part(dangleProp, SPHERE18, bpMain, 0.48, 0.58, 0.30, 0, 0, -0.06);
    part(dangleProp, SPHERE18, bpAccent, 0.38, 0.26, 0.14, 0, -0.10, -0.17);
    part(dangleProp, BOX1, bpLime, 0.28, 0.05, 0.06, 0, 0.10, -0.20, false, false);
    part(torso, CYL16, stdMat(0x1f2738, { tex: 'fabric', rough: 0.8 }), 0.068, 0.56, 0.048, -0.20, 0.36, 0.18, false, false);
    part(torso, CYL16, stdMat(0x1f2738, { tex: 'fabric', rough: 0.8 }), 0.068, 0.56, 0.048,  0.20, 0.36, 0.18, false, false);
    torso.add(dangleProp);
  } else if (id === 'crypto') {
    bellyProp = part(torso, SPHERE18, topMat, 0.52, 0.42, 0.38, 0, 0.22, 0.13);
    const jkt = sleeveMat;
    part(torso, SPHERE18, jkt, 0.26, 0.68, 0.44, -0.22, 0.34, -0.01).rotation.z = 0.06;
    part(torso, SPHERE18, jkt, 0.26, 0.68, 0.44,  0.22, 0.34, -0.01).rotation.z = -0.06;
    part(torso, SPHERE18, jkt, 0.58, 0.66, 0.24,  0, 0.35, -0.14);
    part(torso, CYL16, goldMat, 0.052, 0.50, 0.052, -0.15, 0.36, 0.21, false, false);
    part(torso, CYL16, goldMat, 0.052, 0.50, 0.052,  0.15, 0.36, 0.21, false, false);
    part(torso, TORUS14, jkt, 0.32, 0.32, 0.24, 0, 0.63, -0.01).rotation.x = Math.PI / 2;
    dangleProp = new THREE.Group();
    dangleProp.position.set(0, 0.58, 0.18);
    const chain = part(dangleProp, TORUS14, goldMat, 0.26, 0.30, 0.12, 0, -0.10, 0.02, false, false);
    chain.rotation.x = 0.18;
    const coin = part(dangleProp, CYL16, goldMat, 0.16, 0.035, 0.16, 0, -0.27, 0.06, false, false);
    coin.rotation.x = Math.PI / 2;
    torso.add(dangleProp);
  } else if (id === 'barista') {
    const haori = sleeveMat;
    const trim = stdMat(0xe8dfc8, { tex: 'fabric', rough: 0.78 });
    part(torso, SPHERE18, haori, 0.23, 0.68, 0.38, -0.19, 0.34, -0.01);
    part(torso, SPHERE18, haori, 0.23, 0.68, 0.38,  0.19, 0.34, -0.01);
    part(torso, SPHERE18, haori, 0.50, 0.66, 0.20,  0, 0.35, -0.13);
    part(torso, CYL16, trim, 0.058, 0.54, 0.048, -0.11, 0.37, 0.17, false, false).rotation.z = 0.08;
    part(torso, CYL16, trim, 0.058, 0.54, 0.048,  0.11, 0.37, 0.17, false, false).rotation.z = -0.08;
    part(torso, SPHERE18, topMat, 0.28, 0.17, 0.17, 0, 0.44, 0.095, false, false);
  } else if (id === 'glamour') {
    part(torso, SPHERE18, topMat, 0.32, 0.20, 0.21, 0, 0.44, 0.10);
    part(torso, TORUS14, goldMat, 0.20, 0.20, 0.075, 0, 0.64, 0.03, false, false).rotation.x = Math.PI / 2;
    part(torso, CYL16, skin, 0.33, 0.14, 0.23, 0, 0.12, 0.01);
  } else if (id === 'dj') {
    // Oversized total-black hoodie: draped hood, front kangaroo pocket, black drawstrings & coiled headphone cord!
    const hoodMat = stdMat(0x16171d, { tex: 'fabric', rough: 0.80 });
    part(torso, TORUS14, hoodMat, 0.36, 0.36, 0.30, 0, 0.63, -0.04).rotation.x = Math.PI / 2;
    part(torso, SPHERE18, hoodMat, 0.36, 0.24, 0.24, 0, 0.58, -0.17);
    part(torso, BOX1, hoodMat, 0.34, 0.17, 0.08, 0, 0.19, 0.20, false, false); // front pocket
    part(torso, CYL16, stdMat(0x282b34, { rough: 0.7 }), 0.018, 0.26, 0.018, -0.07, 0.47, 0.215, false, false);
    part(torso, CYL16, stdMat(0x282b34, { rough: 0.7 }), 0.018, 0.26, 0.018,  0.07, 0.47, 0.215, false, false);
    // Swinging black coiled headphone cable down the left chest
    dangleProp = new THREE.Group();
    dangleProp.position.set(-0.18, 0.60, 0.12);
    part(dangleProp, CYL16, stdMat(0x22252d, { rough: 0.45 }), 0.024, 0.36, 0.024, 0, -0.16, 0.03, false, false);
    torso.add(dangleProp);
  } else if (id === 'broker') {
    // Fitted burgundy real-estate blazer over crisp ivory blouse + gold broker keyring!
    const blz = sleeveMat;
    const lapel = stdMat(0x571632, { tex: 'fabric', rough: 0.65 });
    part(torso, SPHERE18, blz, 0.24, 0.66, 0.36, -0.18, 0.34, -0.01);
    part(torso, SPHERE18, blz, 0.24, 0.66, 0.36,  0.18, 0.34, -0.01);
    part(torso, SPHERE18, blz, 0.48, 0.64, 0.20,  0,    0.35, -0.12);
    part(torso, CYL16, lapel, 0.062, 0.48, 0.045, -0.10, 0.40, 0.165, false, false).rotation.z = 0.16;
    part(torso, CYL16, lapel, 0.062, 0.48, 0.045,  0.10, 0.40, 0.165, false, false).rotation.z = -0.16;
    part(torso, SPHERE18, topMat, 0.29, 0.18, 0.18, 0, 0.44, 0.095, false, false);
    // Gold broker keyring & apartment keys swinging at her hip!
    dangleProp = new THREE.Group();
    dangleProp.position.set(0.22, 0.08, 0.14);
    part(dangleProp, TORUS14, goldMat, 0.07, 0.07, 0.025, 0, -0.03, 0, false, false);
    part(dangleProp, BOX1, goldMat, 0.022, 0.13, 0.012, -0.02, -0.11, 0, false, false).rotation.z = 0.18;
    part(dangleProp, BOX1, stdMat(0xd4dce6, { rough: 0.2, metal: 0.85 }), 0.022, 0.14, 0.012, 0.02, -0.12, 0.01, false, false).rotation.z = -0.16;
    torso.add(dangleProp);
  } else {
    part(torso, SPHERE18, stdMat(0xf5f5f5, { tex: 'fabric', rough: 0.78 }), 0.45, 0.14, 0.32, 0, 0.05, 0.01);
    part(torso, BOX1, stdMat(0xffd23f, { tex: 'fabric', rough: 0.68 }), 0.15, 0.13, 0.04, 0.10, 0.44, 0.205, false, false);
    part(torso, CYL16, stdMat(0xf2ead7, { rough: 0.45, metal: 0.4 }), 0.026, 0.54, 0.026, 0, 0.35, 0.205, false, false);
    part(torso, TORUS14, topMat, 0.32, 0.32, 0.26, 0, 0.62, -0.05).rotation.x = Math.PI / 2;
  }

  // Sculpted High-Poly Neck, Anatomical Head & Textured Iris Face!
  const head = new THREE.Group();
  head.position.set(0, 0.70, 0.02);
  torso.add(head);
  const irisMap = { itguy: '#3b8252', crypto: '#3d281c', barista: '#241b16', glamour: '#3b82c4', romantic: '#6b4a2b', dj: '#2f6d8f', broker: '#8a5220' };
  buildDetailedFace(head, { skin, blush, hair, isFem, iris: irisMap[id] || '#4a3525', glamour: id === 'glamour', drunken: true });

  // Gold hoop earrings for Эскортница
  if (id === 'glamour') {
    for (const side of [-1, 1]) {
      part(head, TORUS14, goldMat, 0.075, 0.075, 0.036, side * 0.166, 0.175, 0.0, false, false).rotation.y = Math.PI / 2;
    }
  }

  // High-Poly Multi-Layered Sculpted Hairstyles!
  if (id === 'itguy') {
    part(head, SPHERE18, hair, 0.36, 0.24, 0.36, 0, 0.355, -0.02);
    for (const sx of [-0.16, -0.10, -0.04, 0.02, 0.08, 0.15]) {
      const strand = part(head, CAP_FOREARM, hair, 0.92, 1.48, 0.88, sx, 0.06, -0.135);
      strand.rotation.x = 0.14;
      strand.rotation.z = sx * -0.5;
    }
    part(head, CAP_FOREARM, hair, 0.78, 1.25, 0.78, -0.172, 0.10, -0.005).rotation.z = 0.13;
    part(head, CAP_FOREARM, hair, 0.78, 1.25, 0.78,  0.172, 0.10, -0.005).rotation.z = -0.13;
    part(head, SPHERE18, hair, 0.17, 0.10, 0.14, -0.07, 0.435, 0.105).rotation.z = 0.30;
  } else if (id === 'crypto') {
    part(head, SPHERE18, hair, 0.34, 0.15, 0.35, 0, 0.362, -0.015);
    part(head, CYL16, hair, 0.32, 0.07, 0.32, 0, 0.325, -0.015);
  } else if (id === 'barista') {
    part(head, SPHERE18, hair, 0.34, 0.24, 0.35, 0, 0.35, -0.02);
    part(head, SPHERE18, hair, 0.33, 0.26, 0.24, 0, 0.22, -0.09);
    // Layered Japanese straight front bangs
    for (const bx of [-0.08, -0.03, 0.03, 0.08]) {
      part(head, SPHERE18, hair, 0.095, 0.105, 0.07, bx, 0.342, 0.138);
    }
    part(head, CAP_FOREARM, hair, 0.76, 0.78, 0.78, -0.155, 0.20, 0.02).rotation.z = 0.06;
    part(head, CAP_FOREARM, hair, 0.76, 0.78, 0.78,  0.155, 0.20, 0.02).rotation.z = -0.06;
    part(head, SPHERE18, hair, 0.16, 0.15, 0.16, 0, 0.475, -0.06);
    const pin = part(head, CYL16, stdMat(0xc44c3d, { tex: 'gloss', rough: 0.25 }), 0.022, 0.28, 0.022, 0, 0.485, -0.06, false, false);
    pin.rotation.z = 1.15;
  } else if (id === 'glamour') {
    // Flowing layered blonde waves framing the face cleanly
    part(head, SPHERE18, hair, 0.38, 0.25, 0.38, 0, 0.355, -0.015);
    for (const sx of [-0.14, -0.08, -0.025, 0.025, 0.08, 0.14]) {
      const wave = part(head, CAP_THIGH, hair, 0.72, 1.44, 0.72, sx, 0.03, -0.115);
      wave.rotation.x = 0.12;
      wave.rotation.z = sx * -0.25;
    }
    part(head, CAP_FOREARM, hair, 0.90, 1.24, 0.86, -0.156, 0.11, 0.005).rotation.z = 0.05;
    part(head, CAP_FOREARM, hair, 0.90, 1.24, 0.86,  0.156, 0.11, 0.005).rotation.z = -0.05;
    part(head, SPHERE18, hair, 0.16, 0.12, 0.16, -0.12, 0.37, 0.075, false, false).rotation.z = 0.22;
    part(head, SPHERE18, hair, 0.16, 0.12, 0.16,  0.12, 0.37, 0.075, false, false).rotation.z = -0.22;
  } else if (id === 'dj') {
    // Sleek dark buzz/fade crop + OVERSIZED STUDIO DJ HEADPHONES!
    part(head, SPHERE18, hair, 0.34, 0.18, 0.35, 0, 0.358, -0.018);
    part(head, SPHERE18, hair, 0.22, 0.09, 0.18, 0, 0.420, 0.045);

    const hpBandMat = stdMat(0x14161c, { tex: 'gloss', rough: 0.22, metal: 0.25 });
    const hpPadMat = stdMat(0x1c1e24, { tex: 'leather', rough: 0.55 });
    const hpCupMat = stdMat(0x0c0d12, { tex: 'gloss', rough: 0.14, metal: 0.45 });
    const hpAccent = stdMat(0x39ff14, { tex: 'gloss', rough: 0.20, emissive: 0x26cc0c, emissiveIntensity: 0.65 });
    const hpChrome = stdMat(0xcfd6e2, { rough: 0.18, metal: 0.85 });

    // Thick padded arched headband going over the top of the head
    const band = new THREE.Mesh(new THREE.TorusGeometry(0.215, 0.028, 10, 24, Math.PI), hpBandMat);
    band.position.set(0, 0.265, 0.0);
    band.castShadow = true;
    head.add(band);
    // Chrome adjustment sliders & oversized earcups on both ears!
    for (const side of [-1, 1]) {
      part(head, BOX1, hpChrome, 0.022, 0.09, 0.032, side * 0.208, 0.275, 0, false, false);
      // Soft leather ear cushion
      const pad = part(head, CYL16, hpPadMat, 0.145, 0.055, 0.145, side * 0.185, 0.215, 0, false, false);
      pad.rotation.z = Math.PI / 2;
      // Glossy outer DJ studio cup
      const cup = part(head, CYL16, hpCupMat, 0.135, 0.070, 0.135, side * 0.228, 0.215, 0, true, false);
      cup.rotation.z = Math.PI / 2;
      // Bright glowing neon ring accent on outer cup matching the bright shoes!
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.052, 0.011, 8, 18), hpAccent);
      ring.rotation.y = Math.PI / 2;
      ring.position.set(side * 0.264, 0.215, 0);
      head.add(ring);
    }
  } else if (id === 'broker') {
    // Lush voluminous fluffy bouffant crown + thick long cascading wavy locks below shoulders!
    const hairHi = stdMat(0x753922, { tex: 'hair', rough: 0.56 });
    // High voluminous fluffy top & side puffs framing her face
    part(head, SPHERE18, hair,   0.46, 0.34, 0.44,  0,    0.395, -0.02);
    part(head, SPHERE18, hairHi, 0.28, 0.24, 0.28, -0.17, 0.37,  -0.01);
    part(head, SPHERE18, hairHi, 0.28, 0.24, 0.28,  0.17, 0.37,  -0.01);
    part(head, SPHERE18, hair,   0.26, 0.22, 0.26, -0.18, 0.25,  -0.04);
    part(head, SPHERE18, hair,   0.26, 0.22, 0.26,  0.18, 0.25,  -0.04);
    part(head, SPHERE18, hairHi, 0.22, 0.16, 0.20, -0.11, 0.44,   0.08).rotation.z = 0.25;
    part(head, SPHERE18, hair,   0.22, 0.16, 0.20,  0.11, 0.44,   0.08).rotation.z = -0.25;
    // Thick, long voluminous waves cascading far down her back & shoulders!
    for (const sx of [-0.18, -0.11, -0.04, 0.04, 0.11, 0.18]) {
      const matL = Math.abs(sx) > 0.08 ? hairHi : hair;
      const lock = part(head, CAP_THIGH, matL, 0.96, 1.72, 0.92, sx, -0.04, -0.13);
      lock.rotation.x = 0.15;
      lock.rotation.z = sx * -0.35;
      part(head, SPHERE18, matL, 0.19, 0.18, 0.17, sx * 1.12, -0.22, -0.16, false, false);
    }
    // Fluffy side curls framing shoulders in front
    for (const side of [-1, 1]) {
      part(head, CAP_FOREARM, hairHi, 1.12, 1.52, 1.08, side * 0.185, 0.06, 0.015).rotation.z = -side * 0.12;
      part(head, SPHERE18, hair, 0.17, 0.17, 0.16, side * 0.20, -0.12, 0.02, false, false);
    }
  } else {
    part(head, SPHERE18, hair, 0.35, 0.22, 0.35, 0, 0.355, -0.02);
    part(head, SPHERE18, hair, 0.33, 0.22, 0.18, 0, 0.255, -0.105);
    for (const [tx, ty, tz, rz] of [[-0.10, 0.435, 0.095, 0.45], [0.10, 0.425, 0.105, -0.45], [0, 0.455, 0.05, 0.1], [-0.04, 0.445, 0.11, 0.25], [0.05, 0.44, 0.11, -0.25]]) {
      part(head, SPHERE18, hair, 0.14, 0.11, 0.13, tx, ty, tz).rotation.z = rz;
    }
  }

  // Eyewear (Glasses for Айтишник, Glossy Black Sunglasses for Криптан!)
  if (id === 'itguy') {
    glassesProp = new THREE.Group();
    const frameMat = stdMat(0x1c1e26, { tex: 'gloss', rough: 0.22, clearcoat: 0.8 });
    const lensMat = stdMat(0xb8e2ff, { tex: 'gloss', rough: 0.06, metal: 0.15, opacity: 0.34, clearcoat: 1.0 });
    for (const side of [-1, 1]) {
      const gx = side * 0.072;
      part(glassesProp, TORUS14, frameMat, 0.112, 0.102, 0.036, gx, 0.248, 0.172, false, false);
      part(glassesProp, CYL16, lensMat, 0.098, 0.010, 0.088, gx, 0.248, 0.170, false, false).rotation.x = Math.PI / 2;
      part(glassesProp, BOX1, frameMat, 0.014, 0.014, 0.18, side * 0.142, 0.252, 0.085, false, false);
    }
    part(glassesProp, BOX1, frameMat, 0.052, 0.014, 0.014, 0, 0.252, 0.172, false, false);
    head.add(glassesProp);
  } else if (id === 'crypto') {
    const shadeMat = stdMat(0x0b0c10, { tex: 'gloss', rough: 0.05, metal: 0.72, clearcoat: 1.0 });
    for (const side of [-1, 1]) {
      part(head, BOX1, shadeMat, 0.132, 0.082, 0.032, side * 0.078, 0.252, 0.176, false, false);
      part(head, BOX1, goldMat, 0.016, 0.018, 0.19, side * 0.152, 0.256, 0.085, false, false);
    }
    part(head, BOX1, goldMat, 0.062, 0.020, 0.020, 0, 0.264, 0.178, false, false);
  }

  // Animated Sculpted Mouth & Lips (Glossy plump bright-red lips for Эскортница!)
  const mouth = new THREE.Group();
  mouth.position.set(0, 0.132, 0.148);
  head.add(mouth);

  let mouthClosed;
  if (id === 'glamour') {
    const lipMat = stdMat(0xeb172f, { tex: 'gloss', rough: 0.10, metal: 0.05, clearcoat: 1.0, emissive: 0x5c0610, emissiveIntensity: 0.22 });
    mouthClosed = new THREE.Group();
    part(mouthClosed, SPHERE18, lipMat, 0.142, 0.056, 0.072, -0.023, 0.017, 0.015, false, false);
    part(mouthClosed, SPHERE18, lipMat, 0.142, 0.056, 0.072,  0.023, 0.017, 0.015, false, false);
    part(mouthClosed, SPHERE18, lipMat, 0.152, 0.066, 0.080,  0,    -0.021, 0.018, false, false);
    mouth.add(mouthClosed);
  } else {
    const natLip = stdMat(isFem ? 0xc46468 : 0xa6645e, { tex: 'skin', rough: 0.44 });
    mouthClosed = new THREE.Group();
    part(mouthClosed, SPHERE18, natLip, 0.078, 0.022, 0.032, 0,  0.008, 0.005, false, false);
    part(mouthClosed, SPHERE18, natLip, 0.072, 0.024, 0.032, 0, -0.010, 0.006, false, false);
    mouthClosed.rotation.z = 0.06;
    mouth.add(mouthClosed);
  }

  const mouthOpen = new THREE.Group();
  mouthOpen.visible = false;
  part(mouthOpen, SPHERE18, stdMat(0x2e0b10, { rough: 0.9 }), 0.105, 0.095, 0.055, 0, -0.01, 0, false, false);
  if (id === 'glamour') {
    part(mouthOpen, TORUS14, stdMat(0xeb172f, { tex: 'gloss', rough: 0.10, clearcoat: 1.0, emissive: 0x5c0610, emissiveIntensity: 0.22 }), 0.142, 0.132, 0.085, 0, -0.008, 0.02, false, false);
  }
  part(mouthOpen, BOX1, stdMat(0xf7f2e4, { tex: 'gloss', rough: 0.2 }), 0.072, 0.022, 0.024, 0, 0.024, 0.022, false, false);
  part(mouthOpen, SPHERE18, stdMat(0xd45b63, { rough: 0.55 }), 0.062, 0.032, 0.032, 0, -0.036, 0.015, false, false);
  mouth.add(mouthOpen);

  // Sculpted Anatomical Arms with Tapered Forearms & Fingered Hands!
  function makeArm(side) {
    const sh = new THREE.Group();
    sh.position.set(side * (isFem ? 0.28 : 0.33), 0.56, 0);
    torso.add(sh);
    part(sh, SPHERE18, sleeveMat, isFem ? 0.145 : 0.18, isFem ? 0.145 : 0.18, isFem ? 0.145 : 0.18, 0, -0.02, 0);
    const up = new THREE.Mesh(CAP_ARM, sleeveMat);
    up.position.set(0, -0.15, 0);
    if (id === 'barista') up.scale.set(1.38, 1.0, 1.38);
    else if (isFem) up.scale.set(0.80, 1.0, 0.80);
    up.castShadow = true; up.receiveShadow = true;
    sh.add(up);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.30, 0);
    sh.add(elbow);
    part(elbow, SPHERE18, foreMat, isFem ? 0.118 : 0.144, isFem ? 0.118 : 0.144, isFem ? 0.118 : 0.144, 0, 0, 0);
    const lo = new THREE.Mesh(CAP_FOREARM, foreMat);
    lo.position.set(0, -0.15, 0);
    if (id === 'barista') lo.scale.set(1.45, 1.0, 1.45);
    else if (isFem) lo.scale.set(0.80, 1.0, 0.80);
    lo.castShadow = true; lo.receiveShadow = true;
    elbow.add(lo);

    if (id === 'crypto' && side < 0) {
      part(elbow, CYL16, goldMat, 0.142, 0.042, 0.142, 0, -0.25, 0);
    }

    const fist = makeSculptedHand(skin, side, isFem, true);
    fist.position.set(0, -0.31, 0.01);

    // Handheld Signature Props!
    if (id === 'glamour' && side > 0) {
      const bag = new THREE.Group();
      bag.position.set(0.03, -0.18, 0.06);
      const bagMat = stdMat(0xd61c4e, { tex: 'leather', rough: 0.24, metal: 0.14 });
      part(bag, TORUS14, goldMat, 0.16, 0.22, 0.038, 0, 0.13, 0, false, false);
      part(bag, BOX1, bagMat, 0.30, 0.22, 0.11, 0, -0.02, 0);
      part(bag, BOX1, stdMat(0xb0153f, { tex: 'leather', rough: 0.26 }), 0.31, 0.08, 0.12, 0, 0.05, 0.005);
      part(bag, BOX1, goldMat, 0.06, 0.05, 0.03, 0, 0.01, 0.065, false, false);
      fist.add(bag);
      bagProp = bag;
    } else if (id === 'romantic' && side > 0) {
      const bq = new THREE.Group();
      bq.position.set(0.02, -0.02, 0.14);
      bq.rotation.x = 0.55;
      part(bq, CONE12, stdMat(0xd9b382, { tex: 'fabric', rough: 0.84 }), 0.32, 0.42, 0.32, 0, 0.08, 0).rotation.x = Math.PI;
      part(bq, CYL16, stdMat(0xd92b3a, { tex: 'gloss', rough: 0.35 }), 0.12, 0.055, 0.12, 0, -0.04, 0, false, false);
      const leafMat = stdMat(0x2f8540, { rough: 0.72 });
      const flowerCols = [0xe6293d, 0xff6b9d, 0xffd23f, 0xfff5e4, 0xf24472, 0xff8c2b];
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        part(bq, SPHERE18, leafMat, 0.13, 0.06, 0.10, Math.cos(a) * 0.13, 0.27, Math.sin(a) * 0.13, false, false);
        part(bq, SPHERE18, stdMat(flowerCols[i], { rough: 0.48 }), 0.115, 0.11, 0.115, Math.cos(a) * 0.10, 0.33 + (i % 2) * 0.03, Math.sin(a) * 0.10, false, false);
      }
      part(bq, SPHERE18, stdMat(0xe6293d, { rough: 0.45 }), 0.13, 0.12, 0.13, 0, 0.37, 0, false, false);
      fist.add(bq);
      bouquetProp = bq;
    } else if (side < 0) {
      // 3D Glass Vodka Bottle (appears in left hand when healing with a shot!)
      const btl = new THREE.Group();
      btl.position.set(0.0, -0.04, 0.14);
      btl.rotation.x = Math.PI / 2;
      btl.visible = false;
      const glassM = stdMat(0xd6f4ff, { tex: 'gloss', rough: 0.08, metal: 0.12, opacity: 0.86, emissive: 0x2688a8, emissiveIntensity: 0.28 });
      const liqM = stdMat(0x9eeeff, { rough: 0.12, emissive: 0x35c8e8, emissiveIntensity: 0.35 });
      const lblM = stdMat(0xf8f6f0, { rough: 0.65 });
      const redBand = stdMat(0xd91c2b, { rough: 0.40 });
      const capM = stdMat(0xdce2ea, { rough: 0.22, metal: 0.72 });
      // Bottle body, liquid core, shoulder, tall neck, foil cap & Russian vodka label!
      part(btl, CYL16, glassM, 0.13, 0.32, 0.13, 0, -0.04, 0, false, false);
      part(btl, CYL16, liqM, 0.105, 0.22, 0.105, 0, -0.07, 0, false, false);
      part(btl, CONE12, glassM, 0.13, 0.11, 0.13, 0, 0.16, 0, false, false);
      part(btl, CYL16, glassM, 0.052, 0.18, 0.052, 0, 0.26, 0, false, false);
      part(btl, CYL16, capM, 0.058, 0.055, 0.058, 0, 0.36, 0, false, false);
      part(btl, CYL16, lblM, 0.136, 0.14, 0.136, 0, -0.03, 0, false, false);
      part(btl, CYL16, redBand, 0.139, 0.034, 0.139, 0, 0.015, 0, false, false);
      fist.add(btl);
      vodkaProp = btl;
    }

    elbow.add(fist);
    return { sh, elbow, fist };
  }
  const armL = makeArm(-1);
  const armR = makeArm(1);

  // Sculpted Anatomical Legs (High-Poly Hakama / Tapered Calves + Detailed Footwear!)
  function makeLeg(side) {
    const hip = new THREE.Group();
    hip.position.set(side * (isFem ? 0.125 : 0.145), -0.05, 0);
    hips.add(hip);

    if (id === 'barista' || id === 'broker') {
      const thGeo = new THREE.CylinderGeometry(0.14, 0.195, 0.44, 24);
      const th = new THREE.Mesh(thGeo, pantsMat);
      th.position.set(0, -0.22, 0);
      th.castShadow = true; th.receiveShadow = true;
      hip.add(th);
    } else {
      const th = new THREE.Mesh(CAP_THIGH, pantsMat);
      th.position.set(0, -0.22, 0);
      if (id === 'glamour') th.scale.set(0.84, 1.0, 0.84);
      else if (id === 'romantic') th.scale.set(1.14, 1.0, 1.14);
      th.castShadow = true; th.receiveShadow = true;
      hip.add(th);
      if (id === 'romantic') {
        part(hip, BOX1, stdMat(0x466487, { tex: 'denim', rough: 0.84 }), 0.06, 0.14, 0.13, side * 0.13, -0.26, 0, false, false);
      }
    }

    const knee = new THREE.Group();
    knee.position.set(0, -0.44, 0);
    hip.add(knee);

    if (id === 'barista' || id === 'broker') {
      const snGeo = new THREE.CylinderGeometry(0.19, 0.23, 0.42, 24);
      const sn = new THREE.Mesh(snGeo, pantsMat);
      sn.position.set(0, -0.20, 0);
      sn.castShadow = true; sn.receiveShadow = true;
      knee.add(sn);
    } else {
      part(knee, SPHERE18, pantsMat, id === 'glamour' ? 0.148 : 0.175, id === 'glamour' ? 0.155 : 0.175, id === 'glamour' ? 0.148 : 0.175, 0, 0, 0);
      const sn = new THREE.Mesh(CAP_SHIN, pantsMat);
      sn.position.set(0, -0.205, 0);
      if (id === 'glamour') sn.scale.set(0.82, 1.0, 0.82);
      else if (id === 'romantic') sn.scale.set(1.16, 1.0, 1.16);
      sn.castShadow = true; sn.receiveShadow = true;
      knee.add(sn);
    }

    const shoeMat = side < 0 ? shoeLMat : shoeRMat;
    const djSole = id === 'dj' ? stdMat(0xff3b1f, { rough: 0.30, emissive: 0xd9260a, emissiveIntensity: 0.38 }) : null;
    const foot = makeSculptedShoe(shoeMat, id === 'crypto' ? goldMat : (djSole || sole), id === 'glamour', skin);
    foot.position.set(0, -0.42, 0.04);
    knee.add(foot);
    return { hip, knee, foot };
  }
  const legL = makeLeg(-1);
  const legR = makeLeg(1);

  // Dizzy golden KO stars orbiting head (hidden until KO!)
  const stars = new THREE.Group();
  stars.position.set(0, 0.56, 0);
  stars.visible = false;
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    part(stars, DODEC, lambert(0xffda47, { emissive: 0xffb300, emissiveIntensity: 0.9 }),
      0.13, 0.13, 0.13, Math.cos(a) * 0.42, 0, Math.sin(a) * 0.42, false, false);
  }
  head.add(stars);

  // Fighter-only 3D key + fill + rim illumination (zero extra lights, zero bleed onto passersby or dark night street!)
  rig.traverse(obj => {
    if (!obj.isMesh || !obj.material) return;
    if (Array.isArray(obj.material)) obj.material = obj.material.map(getFighterLitMat);
    else obj.material = getFighterLitMat(obj.material);
  });

  root.userData = {
    shadow, courageRing, rig, hips, torso, head,
    tie: dangleProp, shirtTail, mouthClosed, mouthOpen,
    armL, armR, legL, legR, stars,
    belly: bellyProp, glasses: glassesProp, bag: bagProp, bouquet: bouquetProp, vodka: vodkaProp
  };
  return root;
}

const fighterMatCache = new WeakMap();
function getFighterLitMat(baseMat) {
  if (!baseMat || !baseMat.isMeshStandardMaterial) return baseMat;
  if (fighterMatCache.has(baseMat)) return fighterMatCache.get(baseMat);
  const m = baseMat.clone();
  m.customProgramCacheKey = () => 'fighter_keyrim_v1';
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
      vec3 fViewDir = normalize(vViewPosition);
      float fKey = max(dot(normal, normalize(vec3(0.24, 0.56, 0.79))), 0.0);
      float fFill = max(dot(normal, normalize(vec3(-0.55, 0.25, 0.65))), 0.0);
      float fRim = pow(1.0 - max(dot(normal, fViewDir), 0.0), 2.3);
      vec3 fAlbedo = max(diffuseColor.rgb, vec3(0.024, 0.027, 0.036));
      totalEmissiveRadiance += fAlbedo * (0.18 + fKey * 0.66 + fFill * 0.22) + vec3(0.96, 0.90, 0.80) * fRim * 0.30;`
    );
  };
  fighterMatCache.set(baseMat, m);
  return m;
}

// ---------- Detailed Visceral FX: Blood Sprays, Floor Blood Decals, Bone Shards, Shockwaves, Dust & Crunch Popups ----------
const fxGroup = new THREE.Group();
scene.add(fxGroup);
const decalGroup = new THREE.Group();
scene.add(decalGroup);

let particles = []; // blood droplets, bone shards, teeth, petals, dust puffs, sparks
let shockwaves = []; // expanding impact rings & slashes
let bloodDecals = []; // persistent blood splatters on Tbilisi stone tiles

function makeBloodSplatterTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, 256, 256);

  // Irregular dark crimson central puddle
  const grad = ctx.createRadialGradient(128, 128, 12, 128, 128, 92);
  grad.addColorStop(0, 'rgba(95, 4, 10, 0.94)');
  grad.addColorStop(0.55, 'rgba(148, 10, 18, 0.86)');
  grad.addColorStop(1, 'rgba(120, 6, 12, 0.0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * Math.PI * 2;
    const r = 48 + Math.sin(i * 3.1) * 14 + Math.cos(i * 5.7) * 11;
    const px = 128 + Math.cos(a) * r;
    const py = 128 + Math.sin(a) * r;
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();

  // Organic splatter streaks & peripheral droplets
  for (let i = 0; i < 22; i++) {
    const a = (i / 22) * Math.PI * 2 + (hash(i, 7) % 10) * 0.04;
    const dist = 54 + (hash(i, 13) % 58);
    const rx = 5 + (hash(i, 19) % 12);
    const ry = 3 + (hash(i, 29) % 7);
    ctx.save();
    ctx.translate(128 + Math.cos(a) * dist, 128 + Math.sin(a) * dist);
    ctx.rotate(a);
    ctx.fillStyle = i % 3 === 0 ? 'rgba(92, 4, 10, 0.88)' : 'rgba(156, 12, 20, 0.82)';
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const BLOOD_TEX = makeBloodSplatterTexture();
const BLOOD_DROP_GEO = new THREE.ConeGeometry(0.055, 0.19, 6);
BLOOD_DROP_GEO.rotateX(Math.PI / 2);
const BONE_SHARD_GEO = new THREE.BoxGeometry(0.05, 0.11, 0.04);
const PETAL_GEO = new THREE.PlaneGeometry(0.14, 0.09);
const RING_GEO = new THREE.RingGeometry(0.24, 0.36, 20);
const SLASH_GEO = new THREE.PlaneGeometry(0.85, 0.11);

const BLOOD_MATS = [
  stdMat(0x9b0812, { rough: 0.18, metal: 0.06 }),
  stdMat(0xc91420, { rough: 0.16, metal: 0.05 }),
  stdMat(0x6b040a, { rough: 0.22, metal: 0.04 })
];
const BONE_MAT = stdMat(0xf5eedb, { rough: 0.42, metal: 0.04 });
const DUST_MAT = new THREE.MeshLambertMaterial({ color: 0xc8c3b8, transparent: true, opacity: 0.55, depthWrite: false });

function spawnBloodDecal(x, z, scale = 0.65) {
  const mat = new THREE.MeshStandardMaterial({
    map: BLOOD_TEX,
    transparent: true,
    opacity: 0.88,
    roughness: 0.18,
    metalness: 0.08,
    depthWrite: false
  });
  const m = new THREE.Mesh(new THREE.PlaneGeometry(scale, scale * (0.78 + Math.random() * 0.45)), mat);
  m.rotation.x = -Math.PI / 2;
  m.rotation.z = Math.random() * Math.PI * 2;
  m.position.set(
    THREE.MathUtils.clamp(x, STAGE_MIN_X - 0.5, STAGE_MAX_X + 0.5),
    0.012 + (bloodDecals.length % 25) * 0.0004,
    THREE.MathUtils.clamp(z, -1.75, 1.85)
  );
  decalGroup.add(m);
  bloodDecals.push(m);
  if (bloodDecals.length > 42) {
    const old = bloodDecals.shift();
    decalGroup.remove(old);
    old.geometry.dispose();
    old.material.dispose();
  }
}

function clearBloodDecals() {
  for (const d of bloodDecals) {
    decalGroup.remove(d);
    d.geometry.dispose();
    d.material.dispose();
  }
  bloodDecals = [];
}

function spawnDustPuff(x, z, count = 5, spread = 1.6) {
  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(DODEC, DUST_MAT);
    const sc = 0.14 + Math.random() * 0.12;
    m.scale.set(sc * 1.3, sc * 0.65, sc * 1.3);
    m.position.set(x + (Math.random() - 0.5) * 0.35, 0.06, z + (Math.random() - 0.5) * 0.3);
    fxGroup.add(m);
    const a = Math.random() * Math.PI * 2;
    const sp = (0.6 + Math.random() * 1.1) * spread;
    particles.push({
      kind: 'dust', mesh: m,
      vx: Math.cos(a) * sp, vy: 0.45 + Math.random() * 0.75, vz: Math.sin(a) * sp * 0.6,
      grav: 1.2, t: 0.38 + Math.random() * 0.14, maxT: 0.52, baseScale: sc
    });
  }
}

function spawnHitEffects({ x, y, z = 0.18, dir = 1, blocked = false, guardBreak = false, heavy = false, crunch = false, bloodLevel = 1, floral = false, gold = false, ko = false, zone = 'head' }) {
  haptic(ko ? 'heavy' : (guardBreak ? 'rigid' : (blocked ? 'soft' : (heavy ? 'medium' : 'light'))));
  // 1. Impact Shockwave Ring + Sharp Directional Slash Flare (replaces old circle dots!)
  const ringMat = new THREE.MeshBasicMaterial({
    color: blocked ? (guardBreak ? 0xff9438 : 0x7ae6ff) : (crunch || heavy ? 0xff2b38 : 0xffcf5c),
    transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthWrite: false
  });
  const ring = new THREE.Mesh(RING_GEO, ringMat);
  ring.position.set(x, y, z + 0.12);
  ring.rotation.y = (Math.random() - 0.5) * 0.5;
  fxGroup.add(ring);
  shockwaves.push({ mesh: ring, t: heavy || ko ? 0.24 : 0.17, maxT: heavy || ko ? 0.24 : 0.17, maxScale: ko ? 3.8 : (heavy ? 2.4 : 1.55) });

  // Crossed comic impact slash streaks
  const slashCount = heavy || ko ? 3 : 2;
  for (let i = 0; i < slashCount; i++) {
    const sm = new THREE.MeshBasicMaterial({
      color: blocked ? 0xb8f3ff : (i === 0 ? 0xffffff : 0xff4636),
      transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthWrite: false
    });
    const sl = new THREE.Mesh(SLASH_GEO, sm);
    sl.position.set(x, y, z + 0.14);
    sl.rotation.z = (i * 0.95) + (Math.random() - 0.5) * 0.6;
    fxGroup.add(sl);
    shockwaves.push({ mesh: sl, t: 0.13, maxT: 0.13, maxScale: heavy ? 2.2 : 1.35 });
  }

  if (blocked) {
    // Crisp metallic blue guard sparks (stretched linear shards)
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(BONE_SHARD_GEO, lambert(guardBreak ? 0xff9e44 : 0x8be4ff, { emissive: guardBreak ? 0xff6224 : 0x52c8ff, emissiveIntensity: 0.9 }));
      m.position.set(x, y, z);
      fxGroup.add(m);
      const a = Math.random() * Math.PI * 2;
      const sp = 3.4 + Math.random() * 3.8;
      particles.push({
        kind: 'spark', mesh: m,
        vx: dir * (1.2 + Math.random() * 2.5) + Math.cos(a) * sp * 0.5,
        vy: 1.5 + Math.random() * 3.2,
        vz: (Math.random() - 0.5) * 3.5,
        grav: 15, t: 0.28, maxT: 0.28, baseScale: 1.0
      });
    }
    return;
  }

  // 2. Arterial Blood Spray & Droplets flying along strike vector + staining the tiles!
  const bloodCount = ko ? 26 : Math.min(20, 6 + bloodLevel * 4 + (heavy ? 5 : 0));
  for (let i = 0; i < bloodCount; i++) {
    const m = new THREE.Mesh(BLOOD_DROP_GEO, BLOOD_MATS[i % BLOOD_MATS.length]);
    const sc = (heavy || ko ? 0.95 : 0.72) + Math.random() * 0.95;
    m.scale.set(sc * 0.75, sc * 0.75, sc * 1.45);
    m.position.set(x + (Math.random() - 0.5) * 0.16, y + (Math.random() - 0.5) * 0.16, z);
    fxGroup.add(m);
    const speed = (heavy || ko ? 4.4 : 2.8) + Math.random() * 4.5;
    const spreadY = -0.3 + Math.random() * 4.4;
    particles.push({
      kind: 'blood', mesh: m,
      vx: dir * speed * (0.45 + Math.random() * 0.85) + (Math.random() - 0.5) * 2.2,
      vy: spreadY + (ko ? 1.8 : 0),
      vz: (Math.random() - 0.5) * 3.6,
      grav: 21, t: 0.75 + Math.random() * 0.35, maxT: 1.1, baseScale: sc,
      canStain: i % 2 === 0 || ko
    });
  }

  // Immediate big blood stain under target on severe / KO hits
  if (heavy || ko || bloodLevel >= 3) {
    spawnBloodDecal(x + dir * (0.35 + Math.random() * 0.45), (Math.random() - 0.5) * 0.55, ko ? 1.25 : (heavy ? 0.85 : 0.58));
  }

  // 3. Bouncing Bone Shards & Knocked-Out Tooth on crunch / heavy / KO hits!
  if (crunch || heavy || ko) {
    const boneCount = ko ? 6 : (heavy ? 4 : 2);
    for (let i = 0; i < boneCount; i++) {
      const m = new THREE.Mesh(BONE_SHARD_GEO, BONE_MAT);
      const sc = 0.85 + Math.random() * 0.75;
      m.scale.set(sc, sc * (i === 0 ? 1.35 : 0.9), sc);
      m.position.set(x, y, z + 0.08);
      fxGroup.add(m);
      particles.push({
        kind: 'bone', mesh: m,
        vx: dir * (2.6 + Math.random() * 3.6) + (Math.random() - 0.5) * 1.8,
        vy: 3.4 + Math.random() * 3.4,
        vz: (Math.random() - 0.5) * 3.0,
        grav: 22, t: 0.95 + Math.random() * 0.35, maxT: 1.3, baseScale: sc, bounces: 0
      });
    }
  }

  // 4. Character signature debris: Flower petals (Прошмандовец) or Gold glint (Криптан)
  if (floral) {
    const pCols = [0xff5c8a, 0xffd23f, 0xe6293d, 0xffffff, 0x52c466];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.Mesh(PETAL_GEO, new THREE.MeshLambertMaterial({ color: pCols[i % pCols.length], side: THREE.DoubleSide }));
      m.position.set(x, y, z);
      fxGroup.add(m);
      particles.push({
        kind: 'petal', mesh: m,
        vx: dir * (1.8 + Math.random() * 2.8) + (Math.random() - 0.5) * 2.4,
        vy: 1.6 + Math.random() * 2.8,
        vz: (Math.random() - 0.5) * 3.2,
        grav: 4.5, t: 0.85 + Math.random() * 0.35, maxT: 1.2, baseScale: 1.0
      });
    }
  } else if (gold) {
    for (let i = 0; i < 6; i++) {
      const m = new THREE.Mesh(CYL16, stdMat(0xffd24c, { rough: 0.25, metal: 0.42, emissive: 0xc28a12, emissiveIntensity: 0.55 }));
      m.scale.set(0.11, 0.025, 0.11);
      m.position.set(x, y, z);
      fxGroup.add(m);
      particles.push({
        kind: 'bone', mesh: m,
        vx: dir * (2.2 + Math.random() * 3.0) + (Math.random() - 0.5) * 2.0,
        vy: 3.0 + Math.random() * 3.0,
        vz: (Math.random() - 0.5) * 2.8,
        grav: 20, t: 0.85, maxT: 0.85, baseScale: 1.0, bounces: 0
      });
    }
  }
}

// ---------- MK-Style Fatality 3D Projectiles, Summoned Spirits & Cinematic FX ----------
let specialFx = []; // active 3D projectiles, summoned spirits, floor runes, fireballs, cinema set-pieces
let fatalityT = 0;  // active fatality dramatic spotlight/vignette duration
let fatalityDur = 2.2;
let fatalityElapsed = 0;
let fatalityActor = null;
let fatalityMove = null;
let lastKOByFatality = false;
let quakeT = 0;     // active full-scene earthquake/stage-shake duration
let quakePower = 1.0;
let quakeDebrisEnabled = true;
let quakeDebrisT = 0;
let blackoutT = 0;  // dramatic night blackout for anime slashes & Berghain lasers
let strobeT = 0;    // rapid strobe flashes for rave drop, paparazzi & BSOD
let strobeColor = 0xffffff;
let savedLightState = null;

function restoreNightLights() {
  if (!savedLightState) return;
  hemi.intensity = savedLightState.hemi;
  rimLight.intensity = savedLightState.rim;
  lampLight.intensity = savedLightState.lamp1;
  lampLight2.intensity = savedLightState.lamp2;
  barGlow.intensity = savedLightState.bar;
  doorGlow.intensity = savedLightState.door;
  savedLightState = null;
}

function triggerArenaShake(dur = 1.6, power = 0.85, debris = true) {
  quakeT = Math.max(quakeT, dur);
  quakePower = Math.max(quakePower, power);
  quakeDebrisEnabled = quakeDebrisEnabled || debris;
  shakeAmt = Math.max(shakeAmt, 0.55 * power);
  shakeT = Math.max(shakeT, Math.min(dur, 1.8));
}

function clearSpecialFx() {
  for (const fx of specialFx) {
    fxGroup.remove(fx.mesh);
    if (fx.disposeOnEnd) disposeFxGroup(fx.mesh);
  }
  specialFx = [];
  fatalityT = 0;
  fatalityElapsed = 0;
  fatalityActor = null;
  fatalityMove = null;
  quakeT = 0;
  quakePower = 1.0;
  quakeDebrisEnabled = true;
  quakeDebrisT = 0;
  blackoutT = 0;
  strobeT = 0;
  restoreNightLights();
  for (const grp of Object.values(stageGroups)) grp.position.set(0, 0, 0);
  fatalityLight.intensity = 0;
  const vig = $('fatalityVignette');
  if (vig) vig.classList.remove('show');
  // Restore any hidden handheld/face props on both fighters
  for (const f of [p1, p2]) {
    if (!f || !f.mesh) continue;
    const u = f.mesh.userData;
    if (u.glasses) u.glasses.visible = true;
    if (u.bouquet) u.bouquet.visible = true;
    if (u.belly) u.belly.scale.set(0.52, 0.42, 0.38);
  }
}

const SHARED_GEOS = new Set([BOX1, CYL6, CYL8, DODEC, ICOSA, SPHERE18, CYL16, TORUS14, CONE12]);
function disposeFxGroup(obj) {
  if (!obj) return;
  obj.traverse(c => {
    if (c.geometry && !SHARED_GEOS.has(c.geometry)) { try { c.geometry.dispose(); } catch (e) {} }
    if (c.material) {
      const mats = Array.isArray(c.material) ? c.material : [c.material];
      for (const m of mats) {
        if (m && !m.userData?.shared) { try { m.dispose(); } catch (e) {} }
      }
    }
  });
}

function triggerFatalityImpact(atk, def, opts = {}) {
  if (netRole === 'guest') return;
  if (!def || def.state === 'ko' || def.state === 'drink') return;
  const dmg = Math.max(1, Math.round((opts.dmg ?? 14) * atk.def.dmgMult * DAMAGE_SCALE));
  const dir = opts.dir ?? atk.facing;
  const hitX = opts.x ?? def.x;
  const hitY = opts.y ?? (1.35 * def.def.scaleY + def.y * 0.65);

  def.hp = Math.max(0, def.hp - dmg);
  def.vx = dir * (opts.kb ?? 5.8);
  def.hitZone = opts.zone || 'head';
  def.leanVel -= 9.5;
  def.tieVel += 14;
  if (opts.launch) {
    def.vy = Math.max(def.vy, opts.launch);
    def.grounded = false;
    def.airSpin = -dir * 1.25;
  }
  def.move = null;
  def.queuedAction = null;
  def.handCombo = 0;
  def.kickCombo = 0;
  def.dirKickChain = 0;
  def.jumpPrepT = 0;
  if (def.state === 'hit') def.comboTaken++;
  else def.comboTaken = 1;
  def.comboDisplayT = 1.35;

  const isKO = def.hp <= 0;
  const fxOpts = {
    x: hitX, y: hitY, dir,
    blocked: false, heavy: true, crunch: true,
    bloodLevel: 3, floral: !!opts.floral, gold: !!opts.gold, ko: isKO, zone: def.hitZone
  };
  spawnHitEffects(fxOpts);

  if (isKO) {
    lastKOByFatality = true;
    def.state = 'ko';
    def.stunT = 99;
    def.vy = Math.max(6.2, opts.launch || 6.2);
    def.vx = dir * 8.2;
    def.grounded = false;
    def.koBounced = false;
    def.airSpin = -dir * 1.8;
    def.mesh.userData.stars.visible = true;
    timeScale = 0.20;
    slowMoT = 1.55;
    flashAlpha = 0.55;
    shakeAmt = 0.55;
    shakeT = 0.60;
    sfx.ko(def.def.voicePitch);
    netEmit('hitFx', { fx: fxOpts, ko: true, fat: true, defPitch: def.def.voicePitch });
    endRound(atk);
  } else {
    def.state = 'hit';
    def.stunT = opts.stun ?? 0.56;
    hitstopT = opts.hitstop ?? 0.065;
    shakeAmt = Math.max(shakeAmt, opts.shake ?? 0.34);
    shakeT = Math.max(shakeT, 0.32);
    sfx.hit(true, atk.def.id, true);
    sfx.painGrunt(def.def.voicePitch, true, def.hitZone, false);
    maybePainShout(def, true);
    netEmit('hitFx', {
      fx: fxOpts, ko: false, heavy: true, crunch: true,
      atkId: atk.def.id, defPitch: def.def.voicePitch, zone: def.hitZone,
      hitstop: opts.hitstop ?? 0.065, shake: opts.shake ?? 0.34, shakeT: 0.32
    });
  }
}

function spawnFatalityRing(x, y, z, colorHex, maxScale = 2.6, flat = false, dur = 0.38) {
  const mat = new THREE.MeshBasicMaterial({ color: colorHex, transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthWrite: false });
  const mesh = new THREE.Mesh(RING_GEO, mat);
  mesh.position.set(x, y, z);
  if (flat) mesh.rotation.x = -Math.PI / 2;
  mesh.scale.setScalar(0.35);
  fxGroup.add(mesh);
  shockwaves.push({ mesh, t: dur, maxT: dur, maxScale });
}

function spawnSparkBurst(x, y, z, colorHex, count = 10, speed = 4.5, grav = 9) {
  const mat = new THREE.MeshBasicMaterial({ color: colorHex });
  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(DODEC, mat);
    const sc = 0.08 + Math.random() * 0.08;
    m.scale.setScalar(sc);
    m.position.set(x, y, z);
    fxGroup.add(m);
    const a = Math.random() * Math.PI * 2;
    particles.push({
      kind: 'spark', mesh: m,
      vx: Math.cos(a) * (1.2 + Math.random() * speed),
      vy: (Math.random() - 0.2) * speed,
      vz: Math.sin(a) * (1.2 + Math.random() * speed),
      grav, t: 0.35 + Math.random() * 0.25, maxT: 0.60, baseScale: sc
    });
  }
}

// 1. АЙТИШНИК: Spinning Glowing 3D Glasses Boomerang!
function spawnFatalityGlasses(atk, opp) {
  const g = new THREE.Group();
  const frameM = lambert(0x161922, { emissive: 0x00d4ff, emissiveIntensity: 0.9 });
  const lensM = lambert(0x7ef2ff, { emissive: 0x38e8ff, emissiveIntensity: 1.6, opacity: 0.85 });
  for (const s of [-1, 1]) {
    part(g, TORUS14, frameM, 0.24, 0.22, 0.07, s * 0.15, 0, 0, false, false);
    part(g, CYL16, lensM, 0.20, 0.02, 0.18, s * 0.15, 0, 0, false, false).rotation.x = Math.PI / 2;
    part(g, BOX1, frameM, 0.03, 0.03, 0.32, s * 0.29, 0, -0.15, false, false);
  }
  part(g, BOX1, frameM, 0.10, 0.03, 0.03, 0, 0.02, 0, false, false);
  // Glowing cyan energy boomerang halo
  const halo = new THREE.Mesh(
    new THREE.RingGeometry(0.32, 0.44, 20),
    new THREE.MeshBasicMaterial({ color: 0x38f2ff, transparent: true, opacity: 0.72, side: THREE.DoubleSide })
  );
  halo.rotation.x = Math.PI / 2;
  g.add(halo);

  const sx = atk.x + atk.facing * 0.55;
  const sy = 1.55 * atk.def.scaleY;
  g.position.set(sx, sy, 0.08);
  fxGroup.add(g);
  if (atk.mesh.userData.glasses) atk.mesh.userData.glasses.visible = false;
  sfx.fatalityBoomerang();

  specialFx.push({
    kind: 'glasses_boomerang', mesh: g, atk, opp, dir: atk.facing,
    x: sx, y: sy, startX: atk.x, t: 0, maxT: 1.02,
    hitOut: false, hitBack: false, trailT: 0
  });
}

// 2. БАРИСТА: Glowing Japanese Shrine Rune + 3 Homing Spectral Spirits!
function spawnBaristaRune(atk) {
  const rune = new THREE.Group();
  const outer = new THREE.Mesh(
    new THREE.RingGeometry(0.95, 1.15, 28),
    new THREE.MeshBasicMaterial({ color: 0x4bffc4, transparent: true, opacity: 0.85, side: THREE.DoubleSide })
  );
  outer.rotation.x = -Math.PI / 2;
  rune.add(outer);
  const inner = new THREE.Mesh(
    new THREE.RingGeometry(0.55, 0.66, 20),
    new THREE.MeshBasicMaterial({ color: 0xff82b2, transparent: true, opacity: 0.8, side: THREE.DoubleSide })
  );
  inner.rotation.x = -Math.PI / 2;
  rune.add(inner);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    part(rune, BOX1, lambert(0x4bffc4, { emissive: 0x22e8a8, emissiveIntensity: 1.8 }), 0.16, 0.02, 0.42, Math.cos(a) * 0.8, 0.01, Math.sin(a) * 0.8, false, false).rotation.y = -a;
  }
  rune.position.set(atk.x, 0.04, 0);
  fxGroup.add(rune);
  specialFx.push({ kind: 'rune', mesh: rune, t: 0, maxT: 1.45 });
}

function spawnFatalitySpirit(atk, opp, idx) {
  const sp = new THREE.Group();
  const bodyM = lambert(0x64ffda, { emissive: 0x1ee6b8, emissiveIntensity: 1.9, opacity: 0.88 });
  const earM = lambert(0xff9cc2, { emissive: 0xff5a9c, emissiveIntensity: 1.6, opacity: 0.90 });
  const eyeM = lambert(0xffffff, { emissive: 0xffffff, emissiveIntensity: 2.5 });
  // Spectral Kitsune/Oni spirit orb + pointed spirit ears + glowing eyes + wispy tail!
  part(sp, SPHERE18, bodyM, 0.46, 0.48, 0.46, 0, 0, 0, false, false);
  part(sp, CONE12, earM, 0.14, 0.30, 0.14, -0.14, 0.28, 0, false, false).rotation.z = 0.28;
  part(sp, CONE12, earM, 0.14, 0.30, 0.14,  0.14, 0.28, 0, false, false).rotation.z = -0.28;
  part(sp, SPHERE18, eyeM, 0.09, 0.06, 0.06, -0.09, 0.05, 0.20, false, false);
  part(sp, SPHERE18, eyeM, 0.09, 0.06, 0.06,  0.09, 0.05, 0.20, false, false);
  // Translucent spectral tail cone
  const tail = part(sp, CONE12, bodyM, 0.34, 0.85, 0.34, 0, 0, -0.45, false, false);
  tail.rotation.x = -Math.PI / 2;

  const sx = atk.x + atk.facing * (0.25 + idx * 0.12);
  const sy = 0.45 + idx * 0.55;
  const sz = (idx - 1) * 0.55;
  sp.position.set(sx, sy, sz);
  fxGroup.add(sp);
  spawnFatalityRing(sx, sy, sz, 0x4bffc4, 1.4, false, 0.28);

  specialFx.push({
    kind: 'spirit', mesh: sp, atk, opp, idx,
    x: sx, y: sy, z: sz, t: 0, maxT: 1.15, hit: false, trailT: 0
  });
}

// 3. ПРОШМАНДОВЕЦ: Throwing Explosive Flower Bouquet Grenade!
function spawnBouquetExplosion(x, y, atk, opp) {
  sfx.fatalityBoom();
  flashAlpha = 0.46;
  shakeAmt = Math.max(shakeAmt, 0.58);
  shakeT = Math.max(shakeT, 0.52);

  // Expanding fiery crimson-orange fireball core
  const fb = new THREE.Group();
  const coreM = new THREE.MeshBasicMaterial({ color: 0xfff3b0, transparent: true, opacity: 0.96 });
  const midM = new THREE.MeshBasicMaterial({ color: 0xff6b2b, transparent: true, opacity: 0.88 });
  const outerM = new THREE.MeshBasicMaterial({ color: 0xe61c42, transparent: true, opacity: 0.72 });
  fb.add(new THREE.Mesh(new THREE.SphereGeometry(0.45, 16, 12), coreM));
  fb.add(new THREE.Mesh(new THREE.SphereGeometry(0.75, 16, 12), midM));
  fb.add(new THREE.Mesh(new THREE.SphereGeometry(1.05, 16, 12), outerM));
  fb.position.set(x, Math.max(0.55, y), 0);
  fxGroup.add(fb);
  specialFx.push({ kind: 'fireball', mesh: fb, t: 0, maxT: 0.55 });

  // Double crimson & golden explosion shockwaves
  spawnFatalityRing(x, Math.max(0.55, y), 0.1, 0xffaa2b, 3.8, false, 0.42);
  spawnFatalityRing(x, 0.06, 0, 0xff3b6b, 4.2, true, 0.46);
  spawnSparkBurst(x, Math.max(0.6, y), 0, 0xffae2b, 18, 7.5, 12);

  // Massive shower of 30 colorful exploding rose petals!
  const pCols = [0xff2e55, 0xff6b9d, 0xffd23f, 0xfff5e4, 0xff5a2b, 0x45c466];
  for (let i = 0; i < 30; i++) {
    const m = new THREE.Mesh(PETAL_GEO, new THREE.MeshLambertMaterial({ color: pCols[i % pCols.length], side: THREE.DoubleSide }));
    m.scale.setScalar(1.4 + Math.random() * 0.9);
    m.position.set(x, Math.max(0.5, y), 0);
    fxGroup.add(m);
    const a = Math.random() * Math.PI * 2;
    particles.push({
      kind: 'petal', mesh: m,
      vx: Math.cos(a) * (2.5 + Math.random() * 6.5),
      vy: 2.5 + Math.random() * 6.5,
      vz: Math.sin(a) * (2.5 + Math.random() * 5.0),
      grav: 5.5, t: 1.15 + Math.random() * 0.45, maxT: 1.6, baseScale: 1.4
    });
  }

  // Massive splash blast damage if opponent is within explosion radius (2.7 units!)
  if (Math.abs(opp.x - x) < 2.85) {
    triggerFatalityImpact(atk, opp, {
      dmg: 33, dir: Math.sign(opp.x - x) || atk.facing,
      x: opp.x, y: 1.35 * opp.def.scaleY, kb: 8.8, launch: 6.4,
      stun: 0.72, shake: 0.56, floral: true, popup: 'БУКЕТ-БАБАААХ!!'
    });
  }
}

function spawnFatalityBouquet(atk, opp) {
  const bq = new THREE.Group();
  part(bq, CONE12, stdMat(0xd9b382, { rough: 0.84 }), 0.40, 0.52, 0.40, 0, 0.08, 0, false, false).rotation.x = Math.PI;
  part(bq, CYL16, stdMat(0xd92b3a, { rough: 0.35 }), 0.16, 0.07, 0.16, 0, -0.05, 0, false, false);
  const fCols = [0xe6293d, 0xff6b9d, 0xffd23f, 0xfff5e4, 0xf24472, 0xff8c2b];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    part(bq, SPHERE18, lambert(fCols[i], { emissive: 0xff5a2b, emissiveIntensity: 0.55 }), 0.14, 0.14, 0.14, Math.cos(a) * 0.12, 0.38, Math.sin(a) * 0.12, false, false);
  }
  // Glowing sizzling fuse spark on top of the bouquet!
  part(bq, SPHERE18, lambert(0xfff1a8, { emissive: 0xffaa00, emissiveIntensity: 2.5 }), 0.16, 0.16, 0.16, 0, 0.48, 0, false, false);

  const sx = atk.x + atk.facing * 0.55;
  const sy = 1.68 * atk.def.scaleY;
  bq.position.set(sx, sy, 0.05);
  fxGroup.add(bq);
  if (atk.mesh.userData.bouquet) atk.mesh.userData.bouquet.visible = false;
  sfx.whoosh(true, 'romantic');

  const dist = THREE.MathUtils.clamp(Math.abs(opp.x - sx), 1.4, 6.2);
  const flightT = THREE.MathUtils.clamp(dist / 7.8, 0.24, 0.62);
  const vx = atk.facing * (dist / flightT);
  const vy = (1.15 - sy + 0.5 * 19.5 * flightT * flightT) / flightT;

  specialFx.push({
    kind: 'bouquet_bomb', mesh: bq, atk, opp,
    x: sx, y: sy, vx, vy, grav: 19.5, t: 0, maxT: 1.15, trailT: 0
  });
}

// 4. ДИДЖЕЙ: Loud Sub-Bass Toxic Fart Cloud Blast!
function spawnFatalityFart(atk, opp) {
  sfx.fatalityFart();
  flashAlpha = 0.38;
  shakeAmt = Math.max(shakeAmt, 0.62);
  shakeT = Math.max(shakeT, 0.56);

  const dir = atk.facing;
  const sx = atk.x + dir * 0.42;
  const sy = 0.78 * atk.def.scaleY;

  // Expanding layered toxic neon-green gas blast cloud flying toward the opponent!
  const cloud = new THREE.Group();
  const c1 = new THREE.MeshBasicMaterial({ color: 0xb8ff3b, transparent: true, opacity: 0.88, depthWrite: false });
  const c2 = new THREE.MeshBasicMaterial({ color: 0x62d91e, transparent: true, opacity: 0.76, depthWrite: false });
  const c3 = new THREE.MeshBasicMaterial({ color: 0x3b7a12, transparent: true, opacity: 0.62, depthWrite: false });
  cloud.add(new THREE.Mesh(new THREE.SphereGeometry(0.46, 14, 10), c1));
  const m2 = new THREE.Mesh(new THREE.SphereGeometry(0.76, 14, 10), c2);
  m2.position.set(dir * 0.32, 0.14, 0.08);
  cloud.add(m2);
  const m3 = new THREE.Mesh(new THREE.SphereGeometry(0.98, 14, 10), c3);
  m3.position.set(dir * 0.62, -0.06, -0.08);
  cloud.add(m3);
  cloud.position.set(sx, sy, 0);
  fxGroup.add(cloud);
  specialFx.push({ kind: 'fart_cloud', mesh: cloud, dir, vx: dir * 4.8, t: 0, maxT: 0.85 });

  // Double club sub-bass green shockwave rings!
  spawnFatalityRing(sx + dir * 0.35, sy, 0.1, 0x7dff2e, 4.0, false, 0.46);
  spawnFatalityRing(sx + dir * 0.65, 0.06, 0, 0x4bc418, 4.4, true, 0.50);

  // 24 billowing toxic green gas puffs shooting toward opponent!
  const gCols = [0x8cff2e, 0xb8e828, 0x4ea816, 0x6cd926];
  for (let i = 0; i < 24; i++) {
    const m = new THREE.Mesh(DODEC, new THREE.MeshLambertMaterial({ color: gCols[i % gCols.length], transparent: true, opacity: 0.82 }));
    const sc = 0.22 + Math.random() * 0.26;
    m.scale.setScalar(sc);
    m.position.set(sx, sy + (Math.random() - 0.5) * 0.35, (Math.random() - 0.5) * 0.35);
    fxGroup.add(m);
    particles.push({
      kind: 'petal', mesh: m,
      vx: dir * (3.2 + Math.random() * 6.4),
      vy: 0.6 + Math.random() * 3.4,
      vz: (Math.random() - 0.5) * 3.6,
      grav: -1.6, t: 0.80 + Math.random() * 0.45, maxT: 1.25, baseScale: sc
    });
  }

  // Massive knockback blast if opponent is in front of the sub-bass fart wave!
  const dx = opp.x - atk.x;
  if (Math.abs(dx) < 4.9 && (Math.sign(dx) === dir || Math.abs(dx) < 1.35)) {
    triggerFatalityImpact(atk, opp, {
      dmg: 34, dir, zone: 'body',
      x: opp.x, y: 1.15 * opp.def.scaleY,
      kb: 9.8, launch: 6.8, stun: 0.78, shake: 0.64
    });
  }
}

// 5. МАКЛЕР: 2+ Second Full-Arena Earthquake with Fissures, Flying Cobblestones & Violent Shaking!
function spawnQuakeWave(centerX) {
  spawnFatalityRing(centerX, 0.06, 0, 0xff8c24, 5.4, true, 0.56);
  spawnFatalityRing(centerX, 0.08, 0, 0xffcf5c, 3.8, true, 0.42);
  spawnDustPuff(centerX, 0, 12, 3.4);
  const rockCols = [0x8c877d, 0x6b6760, 0xa89f91, 0x4e4a44];
  for (let i = 0; i < 14; i++) {
    const m = new THREE.Mesh(DODEC, new THREE.MeshLambertMaterial({ color: rockCols[i % rockCols.length] }));
    const sc = 0.12 + Math.random() * 0.18;
    m.scale.set(sc * 1.2, sc * 0.85, sc);
    const rx = THREE.MathUtils.clamp(centerX + (Math.random() - 0.5) * 9.5, STAGE_MIN_X, STAGE_MAX_X);
    m.position.set(rx, 0.10, (Math.random() - 0.5) * 2.2);
    fxGroup.add(m);
    particles.push({
      kind: 'bone', mesh: m,
      vx: (Math.random() - 0.5) * 3.2,
      vy: 3.4 + Math.random() * 4.8,
      vz: (Math.random() - 0.5) * 2.6,
      grav: 20, t: 0.9 + Math.random() * 0.4, maxT: 1.3, baseScale: sc, bounces: 0
    });
  }
}

function spawnEarthquake(atk) {
  quakeT = 2.35;
  quakeDebrisT = 0;
  sfx.fatalityQuake();
  flashAlpha = 0.32;
  shakeAmt = Math.max(shakeAmt, 0.82);
  shakeT = Math.max(shakeT, 2.35);

  // Glowing jagged tectonic fissure crack running across the Tbilisi street!
  const crack = new THREE.Group();
  const darkM = new THREE.MeshBasicMaterial({ color: 0x1a0c06, transparent: true, opacity: 0.92, side: THREE.DoubleSide, depthWrite: false });
  const glowM = new THREE.MeshBasicMaterial({ color: 0xff7b1c, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false });
  for (let i = 0; i < 8; i++) {
    const segX = -5.2 + i * 1.48;
    const segZ = ((i % 2) ? 0.24 : -0.24) + (Math.random() - 0.5) * 0.14;
    const segRot = (i % 2 ? 0.34 : -0.34);
    const outer = new THREE.Mesh(new THREE.PlaneGeometry(1.75, 0.26), darkM);
    outer.rotation.x = -Math.PI / 2;
    outer.rotation.z = segRot;
    outer.position.set(segX, 0.025, segZ);
    crack.add(outer);
    const inner = new THREE.Mesh(new THREE.PlaneGeometry(1.62, 0.09), glowM);
    inner.rotation.x = -Math.PI / 2;
    inner.rotation.z = segRot;
    inner.position.set(segX, 0.032, segZ);
    crack.add(inner);
  }
  fxGroup.add(crack);
  specialFx.push({ kind: 'quake_crack', mesh: crack, t: 0, maxT: 2.55 });
  spawnQuakeWave(atk.x);
}

// ---------- 21 Brand-New Cinematic Arena-Shaking 3D Fatality Set-Pieces ----------
const fatSignCache = new Map();
function makeFatSignTex(key, lines, bg, fg, accent) {
  if (fatSignCache.has(key)) return fatSignCache.get(key);
  const c = document.createElement('canvas');
  c.width = 256; c.height = 160;
  const ctx = c.getContext('2d');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 256, 160);
  ctx.strokeStyle = accent;
  ctx.lineWidth = 8;
  ctx.strokeRect(6, 6, 244, 148);
  ctx.fillStyle = fg;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  lines.forEach((ln, i) => {
    ctx.font = `900 ${i === 0 ? 36 : 24}px "Arial Black", sans-serif`;
    ctx.fillText(ln, 128, lines.length === 1 ? 80 : (54 + i * 48));
  });
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  fatSignCache.set(key, tex);
  return tex;
}

function spawnColorFissure(cx, glowColor = 0xff7b1c, maxT = 2.0) {
  const crack = new THREE.Group();
  const darkM = new THREE.MeshBasicMaterial({ color: 0x120a10, transparent: true, opacity: 0.90, side: THREE.DoubleSide, depthWrite: false });
  const glowM = new THREE.MeshBasicMaterial({ color: glowColor, transparent: true, opacity: 0.88, side: THREE.DoubleSide, depthWrite: false });
  for (let i = 0; i < 6; i++) {
    const segX = cx - 3.6 + i * 1.44;
    const segZ = ((i % 2) ? 0.22 : -0.22);
    const segRot = i % 2 ? 0.32 : -0.32;
    const outer = new THREE.Mesh(new THREE.PlaneGeometry(1.65, 0.24), darkM);
    outer.rotation.x = -Math.PI / 2; outer.rotation.z = segRot; outer.position.set(segX, 0.025, segZ);
    crack.add(outer);
    const inner = new THREE.Mesh(new THREE.PlaneGeometry(1.52, 0.09), glowM);
    inner.rotation.x = -Math.PI / 2; inner.rotation.z = segRot; inner.position.set(segX, 0.033, segZ);
    crack.add(inner);
  }
  fxGroup.add(crack);
  specialFx.push({ kind: 'quake_crack', mesh: crack, t: 0, maxT });
}

function startNightBlackout(dur) {
  if (!savedLightState) {
    savedLightState = {
      hemi: hemi.intensity, rim: rimLight.intensity,
      lamp1: lampLight.intensity, lamp2: lampLight2.intensity,
      bar: barGlow.intensity, door: doorGlow.intensity
    };
  }
  blackoutT = Math.max(blackoutT, dur);
}

function spawnCinemaFatality(moveId, atk, opp) {
  const tx = THREE.MathUtils.clamp(opp ? opp.x : (atk.x + atk.facing * 2.4), STAGE_MIN_X + 0.6, STAGE_MAX_X - 0.6);
  const ax = atk.x;
  const dir = atk.facing || 1;
  const g = new THREE.Group();
  const mkB = (col, op = 0.92, add = false) => new THREE.MeshBasicMaterial({
    color: col, transparent: op < 1 || add, opacity: op, depthWrite: !add && op >= 0.99,
    blending: add ? THREE.AdditiveBlending : THREE.NormalBlending, side: THREE.DoubleSide
  });
  const mkL = (col, em = 0, emI = 0) => new THREE.MeshLambertMaterial({ color: col, emissive: em, emissiveIntensity: emI });

  let maxT = 2.0;
  let onUpdate = () => {};

  if (moveId === 'fat_it_laser') {
    // 1. АЙТИШНИК: DDOS-ОРБИТАЛЬНЫЙ ЛАЗЕР
    sfx.fatalityLaser();
    triggerArenaShake(1.85, 0.92, true);
    const core = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.42, 16, 14), mkB(0xd8ffea, 0.95, true));
    core.position.set(tx, 8, 0);
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.35, 16, 16, 1, true), mkB(0x18ff6a, 0.48, true));
    beam.position.set(tx, 8, 0);
    const grid = new THREE.Mesh(new THREE.RingGeometry(0.3, 2.8, 20), mkB(0x18ff6a, 0.72, true));
    grid.rotation.x = -Math.PI / 2; grid.position.set(tx, 0.04, 0);
    const rings = [];
    for (let i = 0; i < 4; i++) {
      const r = new THREE.Mesh(TORUS14, mkB(i % 2 ? 0x00ffaa : 0x6bff8e, 0.85, true));
      r.rotation.x = Math.PI / 2; r.scale.set(2.4, 2.4, 1.0); r.position.set(tx, 0.4 + i * 2.2, 0);
      g.add(r); rings.push(r);
    }
    // Glowing hacker laptop floating right in front of Айтишник
    const lap = new THREE.Mesh(BOX1, mkL(0x182028, 0x18ff6a, 0.9));
    lap.scale.set(0.46, 0.30, 0.04); lap.position.set(ax + dir * 0.65, 1.38, 0.25); lap.rotation.y = dir * -0.4;
    g.add(core, beam, grid, lap);
    spawnColorFissure(tx, 0x18ff6a, 2.1);
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      const grow = p < 0.14 ? smoothstep(p / 0.14) : (p > 0.78 ? Math.max(0, (1 - p) / 0.22) : 1);
      const pulse = 0.88 + Math.sin(fx.t * 44) * 0.16;
      core.scale.set(grow * pulse, 1, grow * pulse);
      beam.scale.set(grow * (1.05 + Math.sin(fx.t * 28) * 0.18), 1, grow);
      grid.scale.setScalar(0.5 + grow * 1.15);
      grid.rotation.z += dt * 4.5;
      rings.forEach((r, i) => { r.position.y = ((fx.t * 7.5 + i * 2.4) % 9.5); r.scale.setScalar(grow * (2.6 - r.position.y * 0.12)); });
      if (Math.random() < 0.35 && p < 0.8) spawnSparkBurst(tx + (Math.random() - 0.5) * 1.4, 0.3 + Math.random() * 2.4, 0, 0x18ff6a, 2, 4.5, 6);
    };
  } else if (moveId === 'fat_it_bsod') {
    // 2. АЙТИШНИК: СИНИЙ ЭКРАН СМЕРТИ (BSOD)
    sfx.fatalityCrash();
    strobeT = 0.9; strobeColor = 0x1f6bff;
    const tex = makeFatSignTex('bsod', [':( BSOD', 'FATAL ERROR', '404 PROD'], '#0b47c8', '#ffffff', '#ff3b52');
    const slab = new THREE.Group();
    const body = new THREE.Mesh(BOX1, mkL(0x0b47c8, 0x1f6bff, 0.85)); body.scale.set(3.4, 2.2, 0.36);
    const face = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 2.0), new THREE.MeshBasicMaterial({ map: tex }));
    face.position.z = 0.19;
    slab.add(body, face);
    slab.position.set(tx, 12.5, 0);
    // Red jagged lightning bolts flanking impact
    const bolts = [];
    for (let i = 0; i < 4; i++) {
      const b = new THREE.Mesh(BOX1, mkB(i % 2 ? 0xff2b4a : 0x52c8ff, 0.9, true));
      b.scale.set(0.14, 9.5, 0.14);
      b.position.set(tx + (i - 1.5) * 1.25, 4.8, 0.1);
      b.rotation.z = (i % 2 ? 0.18 : -0.18);
      b.visible = false;
      g.add(b); bolts.push(b);
    }
    g.add(slab);
    maxT = 1.90;
    let slammed = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.24) {
        const u = smoothstep(p / 0.24);
        slab.position.y = THREE.MathUtils.lerp(12.5, 1.15, u * u);
        slab.rotation.z = (1 - u) * 0.24;
      } else {
        if (!slammed) {
          slammed = true;
          slab.position.y = 1.15; slab.rotation.z = 0;
          triggerArenaShake(1.45, 1.0, true);
          flashAlpha = 0.50;
          spawnColorFissure(tx, 0x2a88ff, 1.8);
          spawnFatalityRing(tx, 0.08, 0, 0x2a88ff, 5.2, true, 0.52);
          spawnSparkBurst(tx, 0.9, 0.2, 0xff2b4a, 18, 7.2, 10);
        }
        bolts.forEach((b, i) => { b.visible = p < 0.72 && ((Math.floor(fx.t * 28) + i) % 2 === 0); });
        if (p > 0.78) {
          const fade = Math.max(0, (1 - p) / 0.22);
          slab.scale.setScalar(0.3 + fade * 0.7);
          slab.position.y = 1.15 * fade;
        }
      }
    };
  } else if (moveId === 'fat_it_tornado') {
    // 3. АЙТИШНИК: ВИХРЬ ГАДЖЕТОВ
    sfx.fatalityVortex();
    triggerArenaShake(1.85, 0.85, false);
    const funnel = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 0.45, 7.2, 16, 1, true), mkB(0x00e5ff, 0.28, true));
    funnel.position.set(tx, 3.6, 0);
    g.add(funnel);
    const items = [];
    const cols = [0x1c2430, 0x00f0ff, 0xff6b35, 0x84cc16, 0xe84393];
    for (let i = 0; i < 14; i++) {
      const m = new THREE.Mesh(i % 3 === 0 ? BOX1 : (i % 3 === 1 ? SPHERE18 : TORUS14), mkL(cols[i % cols.length], cols[i % cols.length], 0.55));
      m.scale.set(i % 3 === 0 ? 0.52 : 0.28, i % 3 === 0 ? 0.08 : 0.22, 0.28);
      g.add(m);
      items.push({ m, ang: (i / 14) * Math.PI * 2, h: (i / 14) * 5.8, rad: 0.7 + (i / 14) * 1.9 });
    }
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      const sc = p < 0.15 ? smoothstep(p / 0.15) : (p > 0.80 ? Math.max(0, (1 - p) / 0.20) : 1);
      funnel.rotation.y += dt * 10;
      funnel.scale.set(sc, sc, sc);
      items.forEach((it, idx) => {
        const a = it.ang + fx.t * (7.5 + (idx % 3) * 1.8);
        const y = 0.35 + ((it.h + fx.t * 3.8) % 6.2) * sc;
        const r = (0.65 + y * 0.32) * sc;
        it.m.position.set(tx + Math.cos(a) * r, y, Math.sin(a) * r);
        it.m.rotation.set(fx.t * 8 + idx, a, fx.t * 6);
      });
    };
  } else if (moveId === 'fat_cr_rocket') {
    // 4. КРИПТАН: ТУЗЕМУН-РАКЕТА
    sfx.fatalityRocket();
    triggerArenaShake(2.1, 0.95, true);
    const rocket = new THREE.Group();
    const rBody = new THREE.Mesh(CYL16, mkL(0xffc928, 0xff9e00, 0.65)); rBody.scale.set(0.95, 2.6, 0.95); rBody.position.y = 1.3;
    const rNose = new THREE.Mesh(CONE12, mkL(0xff3838, 0xff2222, 0.55)); rNose.scale.set(0.98, 1.05, 0.98); rNose.position.y = 3.1;
    const rFlame = new THREE.Mesh(CONE12, mkB(0xff6b1a, 0.9, true)); rFlame.scale.set(1.1, 2.2, 1.1); rFlame.rotation.x = Math.PI; rFlame.position.y = -0.9;
    for (let i = 0; i < 3; i++) {
      const fin = new THREE.Mesh(BOX1, mkL(0xe6322a)); fin.scale.set(0.14, 0.85, 0.65);
      const a = (i / 3) * Math.PI * 2;
      fin.position.set(Math.cos(a) * 0.55, 0.45, Math.sin(a) * 0.55); fin.rotation.y = -a;
      rocket.add(fin);
    }
    rocket.add(rBody, rNose, rFlame);
    rocket.position.set(tx, -0.5, 0);
    g.add(rocket);
    maxT = 2.15;
    let crashed = false;
    onUpdate = (fx, dt, p) => {
      rFlame.scale.y = 1.8 + Math.sin(fx.t * 50) * 0.55;
      if (p < 0.42) {
        // Blast sky-high!
        const u = p / 0.42;
        rocket.position.y = -0.3 + u * u * 16.5;
        rocket.rotation.z = Math.sin(fx.t * 32) * 0.06;
        if (Math.random() < 0.45) spawnSparkBurst(tx, Math.max(0.2, rocket.position.y - 1.2), 0, 0xff9e19, 2, 4.2, 5);
      } else if (p < 0.64) {
        // Flip & plummet down as fiery meteor!
        const u = (p - 0.42) / 0.22;
        rocket.rotation.z = Math.PI;
        rocket.position.y = THREE.MathUtils.lerp(15.5, 0.6, u * u);
      } else {
        rocket.visible = false;
        if (!crashed) {
          crashed = true;
          flashAlpha = 0.58;
          triggerArenaShake(1.1, 1.15, true);
          spawnColorFissure(tx, 0xff7b1c, 1.6);
          spawnFatalityRing(tx, 0.08, 0, 0xffae19, 6.2, true, 0.58);
          spawnFatalityRing(tx, 0.14, 0, 0xff3b1f, 4.4, true, 0.44);
          spawnSparkBurst(tx, 0.8, 0, 0xffca3a, 24, 8.8, 12);
        }
      }
    };
  } else if (moveId === 'fat_cr_candle') {
    // 5. КРИПТАН: КРАХ БИРЖИ (КРАСНАЯ СВЕЧА -99%)
    sfx.fatalityCrash();
    const tex = makeFatSignTex('crash99', ['КРАХ', '-99.9%', 'LIQUIDATED'], '#b80f20', '#ffffff', '#ffd23f');
    const candle = new THREE.Group();
    const bar = new THREE.Mesh(BOX1, mkL(0xe61c2e, 0xff1e2d, 0.82)); bar.scale.set(1.65, 5.4, 1.25); bar.position.y = 2.7;
    const wick = new THREE.Mesh(BOX1, mkB(0xff5263, 0.95)); wick.scale.set(0.22, 8.2, 0.22); wick.position.y = 3.2;
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.55, 1.05), new THREE.MeshBasicMaterial({ map: tex }));
    sign.position.set(0, 2.3, 0.65);
    candle.add(bar, wick, sign);
    candle.position.set(tx, 14, 0);
    g.add(candle);
    maxT = 1.88;
    let hit = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.22) {
        const u = p / 0.22;
        candle.position.y = THREE.MathUtils.lerp(14, 0, u * u);
      } else {
        if (!hit) {
          hit = true;
          candle.position.y = 0;
          flashAlpha = 0.52;
          triggerArenaShake(1.45, 1.08, true);
          spawnColorFissure(tx, 0xff2838, 1.8);
          spawnFatalityRing(tx, 0.08, 0, 0xff2838, 5.8, true, 0.52);
          spawnSparkBurst(tx, 1.2, 0.2, 0xffd23f, 22, 8.0, 12);
        }
        if (p > 0.78) candle.position.y = -((p - 0.78) / 0.22) * 6.5;
      }
    };
  } else if (moveId === 'fat_cr_bullion') {
    // 6. КРИПТАН: МЕТЕОРИТНЫЙ ДОЖДЬ ЗОЛОТЫХ СЛИТКОВ
    sfx.fatalityCrash();
    triggerArenaShake(1.95, 0.95, true);
    const bars = [];
    for (let i = 0; i < 10; i++) {
      const mega = i === 9;
      const b = new THREE.Mesh(BOX1, mkL(0xffcf33, 0xffa600, 0.65));
      b.scale.set(mega ? 2.4 : 0.95, mega ? 0.85 : 0.38, mega ? 1.15 : 0.52);
      const bx = mega ? tx : THREE.MathUtils.clamp(tx + (i - 4.5) * 1.15, STAGE_MIN_X + 0.8, STAGE_MAX_X - 0.8);
      b.position.set(bx, 13 + i * 0.6, (i % 3 - 1) * 0.45);
      b.rotation.set(0.2, i * 0.4, (i % 2 ? 0.15 : -0.15));
      g.add(b);
      bars.push({ m: b, bx, delay: mega ? 0.52 : i * 0.055, hit: false, mega });
    }
    maxT = 2.05;
    onUpdate = (fx, dt, p) => {
      for (const b of bars) {
        const lp = (p - b.delay) / 0.22;
        if (lp <= 0) continue;
        if (lp < 1) {
          b.m.position.y = THREE.MathUtils.lerp(13, b.mega ? 0.45 : 0.22, lp * lp);
        } else {
          if (!b.hit) {
            b.hit = true;
            b.m.position.y = b.mega ? 0.45 : 0.22; b.m.rotation.x = 0; b.m.rotation.z = 0;
            spawnFatalityRing(b.bx, 0.06, 0, 0xffd740, b.mega ? 5.6 : 2.2, true, 0.38);
            spawnSparkBurst(b.bx, 0.4, 0, 0xffe066, b.mega ? 20 : 6, 6.5, 10);
            if (b.mega) { flashAlpha = 0.48; spawnColorFissure(tx, 0xffd740, 1.4); }
          }
          if (p > 0.82) b.m.scale.multiplyScalar(Math.max(0.01, 1 - dt * 5));
        }
      }
    };
  } else if (moveId === 'fat_ba_geyser') {
    // 7. БАРИСТА: ЭСПРЕССО-ГЕЙЗЕР
    sfx.fatalityWave();
    triggerArenaShake(1.90, 0.92, true);
    const cols = [];
    const xs = [tx - 2.1, tx, tx + 2.1];
    xs.forEach((cx, i) => {
      const col = new THREE.Group();
      const coffee = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.85, 8.5, 14), mkB(0x522810, 0.90));
      coffee.position.y = 4.25;
      const steam = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 0.65, 9.2, 14, 1, true), mkB(0xffe8cc, 0.42, true));
      steam.position.y = 4.6;
      const foam = new THREE.Mesh(SPHERE18, mkB(0xf2d3a8, 0.82)); foam.scale.set(1.8, 0.9, 1.8); foam.position.y = 0.3;
      col.add(coffee, steam, foam);
      col.position.set(THREE.MathUtils.clamp(cx, STAGE_MIN_X + 0.8, STAGE_MAX_X - 0.8), 0, 0);
      col.scale.set(1, 0.01, 1);
      g.add(col);
      cols.push({ col, delay: i === 1 ? 0 : 0.14 });
    });
    spawnColorFissure(tx, 0xd47634, 2.0);
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      cols.forEach((c, i) => {
        const lp = Math.max(0, p - c.delay);
        const h = lp < 0.16 ? smoothstep(lp / 0.16) : (p > 0.76 ? Math.max(0.01, (1 - p) / 0.24) : 1);
        c.col.scale.set(0.92 + Math.sin(fx.t * 30 + i) * 0.14, h, 0.92 + Math.cos(fx.t * 30 + i) * 0.14);
        c.col.rotation.y += dt * 7;
      });
      if (Math.random() < 0.4 && p < 0.78) spawnSparkBurst(tx + (Math.random() - 0.5) * 3.8, 1.5 + Math.random() * 3.2, 0, 0xffe0b2, 2, 5.2, 6);
    };
  } else if (moveId === 'fat_ba_tsunami') {
    // 8. БАРИСТА: МАТЧА-ЦУНАМИ
    sfx.fatalityWave();
    triggerArenaShake(1.90, 0.88, false);
    const wave = new THREE.Group();
    const wMain = new THREE.Mesh(new THREE.CylinderGeometry(1.9, 2.3, 4.6, 16, 1, false, 0, Math.PI * 1.25), mkB(0x1fd96e, 0.78));
    wMain.rotation.x = Math.PI / 2; wMain.rotation.z = dir > 0 ? -0.4 : Math.PI + 0.4; wMain.position.y = 2.05;
    const wFoam = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.5, 4.8, 12), mkB(0xc8ffe0, 0.72, true));
    wFoam.rotation.x = Math.PI / 2; wFoam.position.set(dir * 0.85, 3.35, 0);
    const wBase = new THREE.Mesh(BOX1, mkB(0x12994c, 0.68)); wBase.scale.set(3.4, 1.5, 4.5); wBase.position.y = 0.75;
    wave.add(wMain, wFoam, wBase);
    wave.position.set(ax - dir * 2.5, 0, 0);
    g.add(wave);
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      const startX = ax - dir * 2.8, endX = ax + dir * 11.5;
      wave.position.x = THREE.MathUtils.lerp(startX, endX, smoothstep(Math.min(1, p * 1.15)));
      wave.scale.y = 0.4 + Math.sin(Math.min(1, p) * Math.PI) * 1.05;
      wFoam.rotation.y += dt * 9;
      if (Math.random() < 0.5 && p < 0.85) spawnSparkBurst(wave.position.x + dir * 1.2, 0.8 + Math.random() * 2.5, (Math.random() - 0.5) * 2.4, Math.random() < 0.45 ? 0xff8ec4 : 0x52ff9b, 2, 5.0, 5);
    };
  } else if (moveId === 'fat_ba_slashes') {
    // 9. БАРИСТА: ТЫСЯЧА РАССЕЧЕНИЙ (Аниме-блэкаут + 5 разрезов!)
    sfx.fatalitySlashes();
    startNightBlackout(1.65);
    const slashes = [];
    const angles = [0.42, -0.58, 0.18, -0.92, 0.75];
    for (let i = 0; i < 5; i++) {
      const s = new THREE.Mesh(BOX1, mkB(i % 2 ? 0xffd25a : 0xff5ea8, 0.95, true));
      s.scale.set(9.5, 0.16, 0.08);
      s.position.set(tx, 1.45 + (i - 2) * 0.35, 0.35);
      s.rotation.z = angles[i];
      s.visible = false;
      g.add(s);
      slashes.push({ m: s, at: 0.06 + i * 0.12, fired: false });
    }
    maxT = 2.05;
    let boomed = false;
    onUpdate = (fx, dt, p) => {
      slashes.forEach((s) => {
        if (p >= s.at && !s.fired) {
          s.fired = true;
          s.m.visible = true;
          flashAlpha = 0.28;
          shakeAmt = Math.max(shakeAmt, 0.36); shakeT = Math.max(shakeT, 0.18);
          spawnSparkBurst(tx, 1.5, 0.2, 0xff8ec4, 10, 6.2, 4);
        }
        if (s.fired) {
          const age = p - s.at;
          s.m.scale.y = Math.max(0.01, 0.22 * (1 - age * 2.2));
          s.m.material.opacity = Math.max(0, 1 - age * 2.0);
        }
      });
      if (p >= 0.66 && !boomed) {
        boomed = true;
        flashAlpha = 0.62;
        triggerArenaShake(1.0, 1.05, true);
        spawnFatalityRing(tx, 1.3, 0.1, 0xff6eb4, 6.0, false, 0.55);
        spawnFatalityRing(tx, 0.1, 0, 0xffd25a, 5.4, true, 0.50);
        spawnSparkBurst(tx, 1.4, 0, 0xff8ec4, 28, 9.5, 6);
      }
    };
  } else if (moveId === 'fat_gl_kiss') {
    // 10. ЭСКОРТНИЦА: МЕГА-ПОЦЕЛУЙ (Гигантские неоновые 3D-губы!)
    sfx.fatalityShriek(atk.def.voicePitch);
    const lips = new THREE.Group();
    const lipM = mkL(0xff1458, 0xff1f68, 0.92);
    const uL = new THREE.Mesh(SPHERE18, lipM); uL.scale.set(1.35, 0.58, 0.55); uL.position.set(-0.42, 0.24, 0); uL.rotation.z = 0.24;
    const uR = new THREE.Mesh(SPHERE18, lipM); uR.scale.set(1.35, 0.58, 0.55); uR.position.set( 0.42, 0.24, 0); uR.rotation.z = -0.24;
    const low = new THREE.Mesh(SPHERE18, lipM); low.scale.set(2.05, 0.66, 0.58); low.position.set(0, -0.22, 0);
    const halo = new THREE.Mesh(TORUS14, mkB(0xff7eb8, 0.62, true)); halo.scale.set(2.5, 1.6, 0.6);
    lips.add(uL, uR, low, halo);
    lips.position.set(ax + dir * 0.9, 1.55, 0.15);
    g.add(lips);
    maxT = 1.90;
    let exploded = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.56) {
        const u = smoothstep(p / 0.56);
        lips.position.x = THREE.MathUtils.lerp(ax + dir * 0.9, tx, u);
        lips.position.y = 1.55 + Math.sin(u * Math.PI) * 0.45;
        lips.scale.setScalar(0.55 + u * 1.15);
        halo.rotation.z += dt * 8;
        if (Math.random() < 0.45) spawnSparkBurst(lips.position.x, lips.position.y, 0.2, 0xff5ca8, 2, 3.6, 3);
      } else if (!exploded) {
        exploded = true;
        lips.visible = false;
        sfx.fatalityBoom();
        flashAlpha = 0.55;
        triggerArenaShake(1.15, 1.0, true);
        spawnFatalityRing(tx, 1.4, 0.1, 0xff1f68, 6.2, false, 0.54);
        spawnFatalityRing(tx, 0.08, 0, 0xff7eb8, 5.4, true, 0.48);
        spawnSparkBurst(tx, 1.4, 0.1, 0xff2e7a, 28, 9.0, 8);
      }
    };
  } else if (moveId === 'fat_gl_meteor') {
    // 11. ЭСКОРТНИЦА: КАБЛУК-МЕТЕОР
    sfx.fatalityCrash();
    const comet = new THREE.Group();
    const heel = new THREE.Mesh(CONE12, mkL(0xe620ff, 0xff2ea8, 0.9)); heel.scale.set(1.1, 2.8, 1.1); heel.rotation.x = Math.PI;
    const aura = new THREE.Mesh(SPHERE18, mkB(0xff52d8, 0.55, true)); aura.scale.set(2.2, 3.4, 2.2); aura.position.y = 0.6;
    comet.add(heel, aura);
    comet.position.set(tx, 14, 0);
    g.add(comet);
    maxT = 1.95;
    let landed = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.34) {
        const u = p / 0.34;
        comet.position.y = THREE.MathUtils.lerp(14, 0.6, u * u);
        comet.rotation.y += dt * 14;
      } else {
        if (!landed) {
          landed = true;
          comet.visible = false;
          flashAlpha = 0.60;
          triggerArenaShake(1.5, 1.15, true);
          spawnColorFissure(tx, 0xe638ff, 1.9);
          spawnFatalityRing(tx, 0.08, 0, 0xe638ff, 6.4, true, 0.56);
          spawnFatalityRing(tx, 0.14, 0, 0xffd23f, 4.2, true, 0.44);
          spawnSparkBurst(tx, 0.7, 0.1, 0xff4ae2, 26, 9.2, 11);
        }
      }
    };
  } else if (moveId === 'fat_gl_paparazzi') {
    // 12. ЭСКОРТНИЦА: ОГЛУШЕНИЕ ПАПАРАЦЦИ (Шквал фотовспышек!)
    sfx.fatalityPaparazzi();
    strobeT = 1.45; strobeColor = 0xffffff;
    triggerArenaShake(1.55, 0.78, false);
    const bulbs = [];
    for (let i = 0; i < 8; i++) {
      const sp = new THREE.Mesh(SPHERE18, mkB(i % 2 ? 0xffffff : 0xffb8e6, 0.95, true));
      const a = (i / 8) * Math.PI * 2;
      sp.position.set(tx + Math.cos(a) * 3.2, 1.2 + (i % 3) * 1.1, Math.sin(a) * 1.4 + 0.8);
      sp.scale.setScalar(0.1);
      g.add(sp);
      bulbs.push(sp);
    }
    maxT = 1.95;
    let waveDone = false;
    onUpdate = (fx, dt, p) => {
      bulbs.forEach((b, i) => {
        const flash = Math.pow(Math.max(0, Math.sin(fx.t * 22 + i * 1.7)), 6);
        b.scale.setScalar(0.12 + flash * 1.75);
        b.material.opacity = (p < 0.8 ? 1 : (1 - p) / 0.2) * (0.25 + flash * 0.75);
      });
      if (p > 0.68 && !waveDone) {
        waveDone = true;
        flashAlpha = 0.65;
        spawnFatalityRing(tx, 1.35, 0.2, 0xffffff, 6.2, false, 0.52);
        spawnSparkBurst(tx, 1.4, 0.1, 0xff9ed8, 26, 8.8, 7);
      }
    };
  } else if (moveId === 'fat_ro_thorns') {
    // 13. ПРОШМАНДОВЕЦ: ШИПЫ РОЗ ИЗ ПРЕИСПОДНЕЙ
    sfx.fatalityQuake();
    triggerArenaShake(1.85, 0.95, true);
    spawnColorFissure(tx, 0xe62048, 2.0);
    const vines = [];
    for (let i = 0; i < 7; i++) {
      const vg = new THREE.Group();
      const stem = new THREE.Mesh(CONE12, mkL(0x164a22, 0x0b2e12, 0.4)); stem.scale.set(0.36, 3.8, 0.36); stem.position.y = 1.9;
      const bud = new THREE.Mesh(DODEC, mkL(0xe6143c, 0xff1e4a, 0.75)); bud.scale.setScalar(0.55); bud.position.y = 3.65;
      vg.add(stem, bud);
      const vx = tx + (i - 3) * 0.82;
      vg.position.set(THREE.MathUtils.clamp(vx, STAGE_MIN_X + 0.6, STAGE_MAX_X - 0.6), -3.8, (i % 2 ? 0.35 : -0.35));
      vg.rotation.z = (i - 3) * -0.14;
      g.add(vg);
      vines.push({ vg, delay: Math.abs(i - 3) * 0.05 });
    }
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      vines.forEach(v => {
        const lp = Math.max(0, p - v.delay);
        const rise = lp < 0.18 ? smoothstep(lp / 0.18) : (p > 0.78 ? Math.max(0, (1 - p) / 0.22) : 1);
        v.vg.position.y = -3.8 + rise * 3.8;
      });
      if (Math.random() < 0.4 && p < 0.75) spawnSparkBurst(tx + (Math.random() - 0.5) * 3.2, 1.2 + Math.random() * 2.2, 0.1, 0xff2854, 2, 5.0, 6);
    };
  } else if (moveId === 'fat_ro_champagne') {
    // 14. ПРОШМАНДОВЕЦ: ПУШКА ИЗ ШАМПАНСКОГО
    sfx.fatalityCork();
    triggerArenaShake(1.85, 0.88, false);
    const bot = new THREE.Mesh(CYL16, mkL(0x1b5e2e, 0x0d3818, 0.3)); bot.scale.set(0.52, 1.45, 0.52);
    bot.position.set(ax + dir * 0.85, 1.35, 0.2); bot.rotation.z = -dir * 1.25;
    const jet = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 1.25, 8.2, 14, 1, true), mkB(0xffe066, 0.76, true));
    jet.rotation.z = -dir * Math.PI / 2; jet.position.set(ax + dir * 5.2, 1.5, 0.15);
    const cork = new THREE.Mesh(CYL8, mkL(0xd4a259, 0xffcc55, 0.5)); cork.scale.set(0.28, 0.42, 0.28);
    cork.position.set(ax + dir * 1.4, 1.5, 0.15);
    g.add(bot, jet, cork);
    maxT = 1.95;
    let fwStep = 0;
    onUpdate = (fx, dt, p) => {
      cork.position.x = ax + dir * (1.4 + p * 18);
      cork.rotation.z += dt * 22;
      const jp = p < 0.12 ? smoothstep(p / 0.12) : (p > 0.78 ? Math.max(0, (1 - p) / 0.22) : 1);
      jet.scale.set(jp * (0.9 + Math.sin(fx.t * 36) * 0.16), jp, jp);
      if (p > 0.22 + fwStep * 0.18 && fwStep < 4) {
        fwStep++;
        const fxX = tx + (fwStep - 2.5) * 1.35;
        const fxY = 2.6 + (fwStep % 2) * 1.3;
        spawnFatalityRing(fxX, fxY, 0.1, fwStep % 2 ? 0xffd54f : 0xff4da6, 3.2, false, 0.42);
        spawnSparkBurst(fxX, fxY, 0.1, fwStep % 2 ? 0xffe066 : 0xff66b8, 16, 7.8, 6);
      }
    };
  } else if (moveId === 'fat_ro_serenade') {
    // 15. ПРОШМАНДОВЕЦ: АККОРД РАЗБИТЫХ СЕРДЕЦ
    sfx.fatalityGuitar();
    triggerArenaShake(1.85, 0.92, true);
    const guitar = new THREE.Group();
    const gBody = new THREE.Mesh(BOX1, mkL(0xff2e88, 0xff2e88, 0.8)); gBody.scale.set(0.62, 0.85, 0.16);
    const gNeck = new THREE.Mesh(BOX1, mkL(0x281e24)); gNeck.scale.set(0.14, 1.15, 0.10); gNeck.position.y = 0.95;
    guitar.add(gBody, gNeck);
    guitar.position.set(ax + dir * 0.48, 1.32, 0.36); guitar.rotation.z = -dir * 0.75;
    g.add(guitar);
    const rings = [];
    for (let i = 0; i < 6; i++) {
      const r = new THREE.Mesh(TORUS14, mkB(i % 2 ? 0xff3da8 : 0xb347ff, 0.88, true));
      r.position.set(ax + dir * 0.6, 1.45, 0.1);
      r.scale.setScalar(0.2);
      g.add(r);
      rings.push({ r, delay: i * 0.11 });
    }
    maxT = 1.95;
    onUpdate = (fx, dt, p) => {
      guitar.rotation.z = -dir * (0.75 + Math.sin(fx.t * 24) * 0.18);
      rings.forEach(o => {
        const lp = Math.max(0, (p - o.delay) / 0.55);
        o.r.visible = lp > 0 && lp < 1;
        if (o.r.visible) {
          o.r.position.x = ax + dir * (0.6 + lp * 8.5);
          o.r.scale.setScalar(0.4 + lp * 4.2);
          o.r.material.opacity = Math.max(0, (1 - lp) * 0.92);
        }
      });
      if (Math.random() < 0.35 && p < 0.78) spawnSparkBurst(tx, 1.4, 0.2, 0xb8f0ff, 2, 6.0, 9);
    };
  } else if (moveId === 'fat_dj_drop') {
    // 16. ДИДЖЕЙ: МЕГА-ДРОП 1000 КВТ (Гигантские сабвуферы + рейв!)
    sfx.fatalityRave();
    strobeT = 1.55; strobeColor = 0x39ff14;
    const subs = [];
    for (const side of [-1, 1]) {
      const sub = new THREE.Group();
      const cab = new THREE.Mesh(BOX1, mkL(0x14161c)); cab.scale.set(1.55, 2.7, 1.25); cab.position.y = 1.35;
      const w1 = new THREE.Mesh(TORUS14, mkB(0x39ff14, 0.95, true)); w1.scale.set(0.92, 0.92, 0.5); w1.position.set(0, 0.85, 0.65);
      const w2 = new THREE.Mesh(TORUS14, mkB(0x00e5ff, 0.95, true)); w2.scale.set(0.82, 0.82, 0.5); w2.position.set(0, 2.00, 0.65);
      sub.add(cab, w1, w2);
      sub.position.set(THREE.MathUtils.clamp(ax + side * 2.1, STAGE_MIN_X + 0.8, STAGE_MAX_X - 0.8), 11, -0.45);
      g.add(sub);
      subs.push({ sub, w1, w2 });
    }
    maxT = 2.05;
    let dropped = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.20) {
        const u = smoothstep(p / 0.20);
        subs.forEach(s => { s.sub.position.y = THREE.MathUtils.lerp(11, 0, u * u); });
      } else {
        const beat = 1 + Math.abs(Math.sin(fx.t * 32)) * 0.26;
        subs.forEach(s => {
          s.sub.position.y = 0;
          s.w1.scale.set(0.92 * beat, 0.92 * beat, 0.5);
          s.w2.scale.set(0.82 * beat, 0.82 * beat, 0.5);
        });
        if (p >= 0.36 && !dropped) {
          dropped = true;
          flashAlpha = 0.62;
          triggerArenaShake(1.45, 1.18, true);
          spawnColorFissure(tx, 0x39ff14, 1.7);
          spawnFatalityRing(ax, 0.10, 0, 0x39ff14, 7.2, true, 0.58);
          spawnFatalityRing(tx, 1.25, 0, 0x00e5ff, 5.2, false, 0.48);
          spawnSparkBurst(tx, 1.3, 0.1, 0x39ff14, 26, 9.2, 10);
        }
        if (p > 0.82) subs.forEach(s => { s.sub.position.y = -((p - 0.82) / 0.18) * 4.5; });
      }
    };
  } else if (moveId === 'fat_dj_vinyl') {
    // 17. ДИДЖЕЙ: ВИНИЛОВАЯ ПИЛА (3 раскалённых диска!)
    sfx.fatalityVortex();
    triggerArenaShake(1.85, 0.88, false);
    const discs = [];
    const rimCols = [0xff2e55, 0x00e5ff, 0x39ff14];
    for (let i = 0; i < 3; i++) {
      const d = new THREE.Group();
      const plate = new THREE.Mesh(CYL16, mkL(0x101218)); plate.scale.set(1.55, 0.08, 1.55);
      const rim = new THREE.Mesh(TORUS14, mkB(rimCols[i], 0.95, true)); rim.rotation.x = Math.PI / 2; rim.scale.set(1.62, 1.62, 0.5);
      const lbl = new THREE.Mesh(CYL8, mkB(0xffd23f, 0.95)); lbl.scale.set(0.48, 0.10, 0.48);
      d.add(plate, rim, lbl);
      g.add(d);
      discs.push({ d, phase: (i / 3) * Math.PI * 2, col: rimCols[i] });
    }
    maxT = 2.00;
    let converged = false;
    onUpdate = (fx, dt, p) => {
      discs.forEach((o, i) => {
        const rad = p < 0.72 ? (2.6 - p * 1.4) : Math.max(0.05, (1 - (p - 0.72) / 0.12) * 1.5);
        const a = o.phase + fx.t * 10.5;
        o.d.position.set(tx + Math.cos(a) * rad, 1.35 + Math.sin(a * 2) * 0.75, Math.sin(a) * 1.2);
        o.d.rotation.set(0.45 * (i - 1), fx.t * 22, 0.35);
        if (p > 0.84) o.d.visible = false;
      });
      if (p >= 0.78 && !converged) {
        converged = true;
        flashAlpha = 0.55;
        spawnFatalityRing(tx, 1.35, 0.1, 0xff2e55, 5.8, false, 0.50);
        spawnSparkBurst(tx, 1.4, 0.1, 0x00e5ff, 26, 9.2, 8);
      }
    };
  } else if (moveId === 'fat_dj_lasers') {
    // 18. ДИДЖЕЙ: ЛАЗЕРЫ БЕРГХАЙНА (Блэкаут + 8 клубных лазеров!)
    sfx.fatalityRave();
    startNightBlackout(1.85);
    triggerArenaShake(1.90, 0.96, false);
    const beams = [];
    const lCols = [0x00f0ff, 0xff2ea8, 0x39ff14, 0x6b5bff];
    for (let i = 0; i < 8; i++) {
      const bm = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.18, 15, 8), mkB(lCols[i % lCols.length], 0.82, true));
      bm.position.set(tx, 7.5, 0);
      g.add(bm);
      beams.push({ bm, baseAngle: -0.95 + (i / 7) * 1.90 });
    }
    maxT = 2.05;
    let blasted = false;
    onUpdate = (fx, dt, p) => {
      const focus = smoothstep(Math.min(1, p / 0.65));
      beams.forEach((b, i) => {
        const ang = b.baseAngle * (1 - focus * 0.72) + Math.sin(fx.t * 14 + i) * 0.12 * (1 - focus * 0.5);
        b.bm.rotation.z = ang;
        b.bm.position.set(tx - Math.sin(ang) * 6.5, 1.3 + Math.cos(ang) * 6.5, (i % 2 ? 0.25 : -0.25));
        b.bm.material.opacity = p > 0.84 ? Math.max(0, (1 - p) / 0.16) * 0.82 : 0.82;
      });
      if (p >= 0.70 && !blasted) {
        blasted = true;
        strobeT = 0.55; strobeColor = 0x00f0ff;
        flashAlpha = 0.64;
        spawnFatalityRing(tx, 1.3, 0.1, 0x00f0ff, 6.4, false, 0.54);
        spawnColorFissure(tx, 0x00f0ff, 1.3);
        spawnSparkBurst(tx, 1.4, 0.1, 0xff2ea8, 28, 9.6, 8);
      }
    };
  } else if (moveId === 'fat_br_wreck') {
    // 19. МАКЛЕР: СНОС ЗДАНИЯ (Гигантский чугунный шар-баба!)
    sfx.fatalityCrash();
    const pivot = new THREE.Group();
    pivot.position.set(tx, 10.5, 0);
    const chain = new THREE.Mesh(CYL8, mkL(0x3a3e46)); chain.scale.set(0.14, 9.0, 0.14); chain.position.y = -4.5;
    const ball = new THREE.Mesh(SPHERE18, mkL(0x1e2128, 0xff5a1f, 0.25)); ball.scale.setScalar(2.25); ball.position.y = -9.1;
    pivot.add(chain, ball);
    pivot.rotation.z = -dir * 1.15;
    g.add(pivot);
    maxT = 1.95;
    let smashed = false;
    onUpdate = (fx, dt, p) => {
      const swing = smoothstep(Math.min(1, p / 0.55));
      pivot.rotation.z = THREE.MathUtils.lerp(-dir * 1.15, dir * 1.10, swing);
      if (p >= 0.28 && !smashed) {
        smashed = true;
        flashAlpha = 0.56;
        triggerArenaShake(1.45, 1.15, true);
        spawnColorFissure(tx, 0xff6d1f, 1.7);
        spawnFatalityRing(tx, 1.25, 0.1, 0xff6d1f, 6.0, false, 0.52);
        spawnDustPuff(tx, 0, 14, 3.8);
        spawnSparkBurst(tx, 1.3, 0.1, 0xffb347, 24, 9.2, 12);
      }
      if (p > 0.78) pivot.position.y = 10.5 + ((p - 0.78) / 0.22) * 8;
    };
  } else if (moveId === 'fat_br_cage') {
    // 20. МАКЛЕР: КЛЕТКА ИПОТЕКИ
    sfx.fatalityCrash();
    triggerArenaShake(1.85, 0.92, true);
    const tex = makeFatSignTex('debt300', ['ДОЛГ', '300%', 'ИПОТЕКА'], '#1d1f26', '#ff3b48', '#ff3b48');
    const cage = new THREE.Group();
    const colM = mkL(0x7c7a74);
    const barM = mkL(0x1c1e24);
    for (const [cx, cz] of [[-1.1, -0.8], [1.1, -0.8], [-1.1, 0.8], [1.1, 0.8]]) {
      const pMesh = new THREE.Mesh(BOX1, colM); pMesh.scale.set(0.28, 3.2, 0.28); pMesh.position.set(cx, 1.6, cz);
      cage.add(pMesh);
    }
    for (let i = -3; i <= 3; i++) {
      const b = new THREE.Mesh(CYL6, barM); b.scale.set(0.07, 3.0, 0.07); b.position.set(i * 0.34, 1.5, 0.82);
      cage.add(b);
    }
    const roof = new THREE.Mesh(BOX1, colM); roof.scale.set(2.55, 0.32, 1.9); roof.position.y = 3.25;
    const stamp = new THREE.Mesh(new THREE.PlaneGeometry(2.1, 1.25), new THREE.MeshBasicMaterial({ map: tex }));
    stamp.position.set(0, 2.25, 0.92);
    cage.add(roof, stamp);
    cage.position.set(tx, -3.6, 0);
    g.add(cage);
    maxT = 2.05;
    let exploded = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.20) {
        cage.position.y = THREE.MathUtils.lerp(-3.6, 0, smoothstep(p / 0.20));
      } else if (p < 0.68) {
        const sq = 1 - ((p - 0.20) / 0.48) * 0.28;
        cage.position.y = 0;
        cage.scale.set(sq, 1 + (1 - sq) * 0.2, sq);
        cage.position.x = tx + Math.sin(fx.t * 54) * 0.08;
      } else if (!exploded) {
        exploded = true;
        cage.visible = false;
        sfx.fatalityBoom();
        flashAlpha = 0.56;
        triggerArenaShake(1.0, 1.10, true);
        spawnFatalityRing(tx, 1.35, 0.1, 0xff2b38, 6.2, false, 0.52);
        // Flying white mortgage contracts & gold keys!
        for (let i = 0; i < 18; i++) {
          const pm = new THREE.Mesh(BOX1, new THREE.MeshLambertMaterial({ color: i % 4 === 0 ? 0xffcf40 : 0xf4f1e8 }));
          pm.scale.set(0.32, 0.42, 0.02);
          pm.position.set(tx, 1.4, 0.1);
          fxGroup.add(pm);
          particles.push({
            kind: 'petal', mesh: pm,
            vx: (Math.random() - 0.5) * 9.5, vy: 2.5 + Math.random() * 6.5, vz: (Math.random() - 0.5) * 5.0,
            grav: 7.5, t: 1.1, maxT: 1.1, baseScale: 1
          });
        }
      }
    };
  } else if (moveId === 'fat_br_slab') {
    // 21. МАКЛЕР: ПЛИТА $5000/МЕС
    sfx.fatalityCrash();
    const tex = makeFatSignTex('rent5k', ['$5000 / МЕС', 'ДЕПОЗИТ ×3', 'БЕЗ ЖИВОТНЫХ!'], '#2a2826', '#ffcc33', '#ff4d2e');
    const slab = new THREE.Group();
    const stone = new THREE.Mesh(BOX1, mkL(0x747068)); stone.scale.set(3.8, 2.3, 0.78);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(3.45, 1.95), new THREE.MeshBasicMaterial({ map: tex }));
    sign.position.z = 0.41;
    slab.add(stone, sign);
    slab.position.set(tx, 14.5, 0);
    g.add(slab);
    maxT = 1.95;
    let slammed = false;
    onUpdate = (fx, dt, p) => {
      if (p < 0.24) {
        const u = p / 0.24;
        slab.position.y = THREE.MathUtils.lerp(14.5, 1.15, u * u);
      } else {
        if (!slammed) {
          slammed = true;
          slab.position.y = 1.15;
          flashAlpha = 0.58;
          triggerArenaShake(1.55, 1.2, true);
          spawnColorFissure(tx, 0xff9426, 1.9);
          spawnFatalityRing(tx, 0.08, 0, 0xffb326, 6.4, true, 0.56);
          spawnDustPuff(tx, 0, 16, 4.0);
          spawnSparkBurst(tx, 0.9, 0.2, 0xffc83b, 24, 8.8, 12);
        }
        if (p > 0.78) slab.position.y = 1.15 - ((p - 0.78) / 0.22) * 3.5;
      }
    };
  }

  fxGroup.add(g);
  specialFx.push({ kind: 'cinema', moveId, mesh: g, t: 0, maxT, onUpdate, disposeOnEnd: true });
}

function updateSpecialFx(rawDt, dt) {
  // Active Full-Stage Shake (Earthquake + Big Cinema Fatalities): violently tremble the 3D stage & bounce cobblestones!
  if (quakeT > 0) {
    quakeT = Math.max(0, quakeT - rawDt);
    const qPower = Math.min(1, quakeT / 0.45) * quakePower;
    const activeStage = stageGroups[selectedLocation];
    if (activeStage) {
      if (quakeT > 0) {
        activeStage.position.set(
          (Math.sin(clock * 62) * 0.5 + (Math.random() - 0.5)) * 0.16 * qPower,
          (Math.cos(clock * 78) * 0.5 + (Math.random() - 0.5)) * 0.10 * qPower,
          0
        );
      } else {
        activeStage.position.set(0, 0, 0);
        quakePower = 1.0;
        quakeDebrisEnabled = true;
      }
    }
    quakeDebrisT -= rawDt;
    if (quakeDebrisEnabled && quakeDebrisT <= 0 && quakeT > 0.15) {
      quakeDebrisT = 0.16;
      const rx = (Math.random() - 0.5) * 11.5;
      spawnDustPuff(rx, (Math.random() - 0.5) * 1.4, 3, 2.0);
      const m = new THREE.Mesh(DODEC, new THREE.MeshLambertMaterial({ color: 0x7b766e }));
      const sc = 0.11 + Math.random() * 0.15;
      m.scale.setScalar(sc);
      m.position.set(rx, 0.08, (Math.random() - 0.5) * 1.6);
      fxGroup.add(m);
      particles.push({
        kind: 'bone', mesh: m,
        vx: (Math.random() - 0.5) * 2.4,
        vy: 2.8 + Math.random() * 3.8,
        vz: (Math.random() - 0.5) * 2.0,
        grav: 20, t: 0.75, maxT: 0.75, baseScale: sc, bounces: 0
      });
    }
  }

  // Dramatic temporary streetlamp blackout (Anime slashes / Berghain laser show)
  if (blackoutT > 0) {
    blackoutT = Math.max(0, blackoutT - rawDt);
    if (blackoutT > 0) {
      const dim = blackoutT < 0.25 ? (1 - blackoutT / 0.25) : 0.08;
      if (savedLightState) {
        hemi.intensity = savedLightState.hemi * (0.20 + dim * 0.80);
        rimLight.intensity = savedLightState.rim * (0.25 + dim * 0.75);
        lampLight.intensity = savedLightState.lamp1 * dim;
        lampLight2.intensity = savedLightState.lamp2 * dim;
        barGlow.intensity = savedLightState.bar * (0.15 + dim * 0.85);
        doorGlow.intensity = savedLightState.door * (0.15 + dim * 0.85);
      }
    } else {
      restoreNightLights();
    }
  }

  // Rapid strobe pulse (Rave drop / Paparazzi / BSOD)
  if (strobeT > 0) {
    strobeT = Math.max(0, strobeT - rawDt);
    const on = Math.sin(clock * 46) > 0.25;
    fatalityLight.color.setHex(on ? strobeColor : 0xff2870);
    fatalityLight.intensity = on ? 9.5 : 2.2;
  }

  // Update dramatic MK Fatality lighting, progress & crimson vignette
  if (fatalityT > 0) {
    fatalityT = Math.max(0, fatalityT - rawDt);
    fatalityElapsed += rawDt;
    const vig = $('fatalityVignette');
    if (vig) vig.classList.toggle('show', fatalityT > 0.08);
    if (fatalityActor && strobeT <= 0) {
      const fat = (fatalityMove && FATALITY_BY_MOVE[fatalityMove]) || FATALITIES[fatalityActor.def.id];
      fatalityLight.color.setHex(fat ? fat.color : 0xff3864);
      fatalityLight.position.set(fatalityActor.x, 2.45, 2.1);
      fatalityLight.intensity = fatalityT > 0.15 ? 5.2 : (fatalityT / 0.15) * 5.2;
    }
    if (fatalityT <= 0) {
      fatalityLight.intensity = 0;
      fatalityActor = null;
      fatalityMove = null;
      fatalityElapsed = 0;
      if (vig) vig.classList.remove('show');
    }
  }

  for (const fx of specialFx) {
    fx.t += dt;
    if (fx.kind === 'glasses_boomerang') {
      // Smooth boomerang arc: outbound fast -> curve back to Айтишник's face!
      const half = 0.44;
      const p = fx.t / fx.maxT;
      if (fx.t < half) {
        const u = smoothstep(fx.t / half);
        fx.x = fx.startX + fx.dir * (0.55 + u * 5.2);
      } else {
        const u = smoothstep((fx.t - half) / (fx.maxT - half));
        const apex = fx.startX + fx.dir * 5.75;
        fx.x = THREE.MathUtils.lerp(apex, fx.atk.x + fx.dir * 0.2, u);
      }
      fx.y = 1.45 * fx.atk.def.scaleY + Math.sin(p * Math.PI) * 0.22;
      fx.mesh.position.set(fx.x, fx.y, Math.sin(p * Math.PI * 2) * 0.28);
      fx.mesh.rotation.y += dt * 30;
      fx.mesh.rotation.z = Math.sin(fx.t * 18) * 0.22;

      fx.trailT -= dt;
      if (fx.trailT <= 0) {
        fx.trailT = 0.045;
        spawnSparkBurst(fx.x, fx.y, fx.mesh.position.z, 0x38f2ff, 2, 1.8, 3);
      }
      // Outbound slice + Return slice!
      if (!fx.hitOut && fx.t < half && Math.abs(fx.x - fx.opp.x) < 0.72) {
        fx.hitOut = true;
        spawnFatalityRing(fx.x, fx.y, 0.1, 0x38f2ff, 2.2, false, 0.30);
        triggerFatalityImpact(fx.atk, fx.opp, {
          dmg: 14, dir: fx.dir, x: fx.x, y: fx.y, kb: 3.6, launch: 2.2,
          stun: 0.48, shake: 0.28, popup: 'ПРОД УПАЛ!!'
        });
      } else if (!fx.hitBack && fx.t >= half && Math.abs(fx.x - fx.opp.x) < 0.78) {
        fx.hitBack = true;
        spawnFatalityRing(fx.x, fx.y, 0.1, 0x00ffaa, 2.6, false, 0.35);
        triggerFatalityImpact(fx.atk, fx.opp, {
          dmg: 17, dir: -fx.dir, x: fx.x, y: fx.y, kb: 5.8, launch: 4.8,
          stun: 0.62, shake: 0.40, popup: 'РЕФАКТОРИНГ!!'
        });
      }
      if (fx.t >= fx.maxT) {
        if (fx.atk && fx.atk.mesh && fx.atk.mesh.userData.glasses) fx.atk.mesh.userData.glasses.visible = true;
      }
    } else if (fx.kind === 'rune') {
      fx.mesh.rotation.y += dt * 3.4;
      const sc = fx.t < 0.25 ? smoothstep(fx.t / 0.25) : (fx.t > fx.maxT - 0.35 ? Math.max(0.01, (fx.maxT - fx.t) / 0.35) : 1);
      fx.mesh.scale.setScalar(sc * (1 + Math.sin(fx.t * 10) * 0.06));
    } else if (fx.kind === 'spirit') {
      // Homing Japanese spirit rises gracefully then dives through opponent!
      const tx = fx.opp.x;
      const ty = 1.25 * fx.opp.def.scaleY + fx.opp.y * 0.5;
      const dx = tx - fx.x;
      const dy = ty - fx.y;
      const dz = 0 - fx.z;
      const d = Math.hypot(dx, dy, dz) || 0.01;
      const sp = fx.t < 0.20 ? 3.8 : 11.2;
      fx.x += (dx / d) * sp * dt;
      fx.y += ((dy / d) * sp + (fx.t < 0.20 ? 2.8 : 0)) * dt;
      fx.z += (dz / d) * sp * dt;
      fx.mesh.position.set(fx.x, fx.y, fx.z);
      fx.mesh.lookAt(tx, ty, 0);
      fx.mesh.scale.setScalar(0.92 + Math.sin(fx.t * 22) * 0.12);

      fx.trailT -= dt;
      if (fx.trailT <= 0) {
        fx.trailT = 0.05;
        spawnSparkBurst(fx.x, fx.y, fx.z, fx.idx % 2 ? 0xff82b2 : 0x4bffc4, 2, 1.6, 2);
      }
      if (!fx.hit && d < 0.72) {
        fx.hit = true;
        fx.t = fx.maxT;
        spawnFatalityRing(fx.x, fx.y, 0.1, fx.idx === 2 ? 0xff6b9d : 0x4bffc4, 2.5, false, 0.34);
        spawnSparkBurst(fx.x, fx.y, 0, 0x4bffc4, 12, 5.2, 5);
        triggerFatalityImpact(fx.atk, fx.opp, {
          dmg: fx.idx === 2 ? 13 : 10, dir: fx.atk.facing, x: fx.x, y: fx.y,
          kb: fx.idx === 2 ? 6.8 : 2.6, launch: fx.idx === 2 ? 5.6 : 2.6,
          stun: 0.52, shake: fx.idx === 2 ? 0.44 : 0.24,
          popup: fx.idx === 2 ? 'ЙОКАЙ-УДАР!!' : 'ДУХ МАТЧА!!'
        });
      }
    } else if (fx.kind === 'bouquet_bomb') {
      fx.vy -= fx.grav * dt;
      fx.x += fx.vx * dt;
      fx.y += fx.vy * dt;
      fx.mesh.position.set(fx.x, fx.y, 0.06);
      fx.mesh.rotation.z -= fx.atk.facing * dt * 15;
      fx.mesh.rotation.x += dt * 9;

      fx.trailT -= dt;
      if (fx.trailT <= 0) {
        fx.trailT = 0.04;
        spawnSparkBurst(fx.x, fx.y, 0.06, 0xffaa2b, 2, 2.2, 6);
      }
      const hitOpp = Math.abs(fx.x - fx.opp.x) < 0.72 && Math.abs(fx.y - (1.15 * fx.opp.def.scaleY + fx.opp.y)) < 1.05;
      if (hitOpp || fx.y <= 0.16) {
        fx.t = fx.maxT;
        spawnBouquetExplosion(fx.x, Math.max(0.45, fx.y), fx.atk, fx.opp);
      }
    } else if (fx.kind === 'fireball') {
      const p = Math.min(1, fx.t / fx.maxT);
      const sc = 0.45 + smoothstep(Math.min(1, p * 2.2)) * 2.25;
      fx.mesh.scale.setScalar(sc);
      fx.mesh.rotation.y += dt * 6;
      const op = Math.max(0, 1 - p * 1.15);
      fx.mesh.children.forEach((c, idx) => { c.material.opacity = op * (0.95 - idx * 0.14); });
    } else if (fx.kind === 'fart_cloud') {
      const p = Math.min(1, fx.t / fx.maxT);
      fx.mesh.position.x += fx.vx * dt * (1 - p * 0.65);
      fx.mesh.position.y += dt * 0.75;
      const sc = 0.50 + smoothstep(Math.min(1, p * 1.85)) * 2.35;
      fx.mesh.scale.set(sc * 1.25, sc * 0.92, sc);
      fx.mesh.rotation.z -= fx.dir * dt * 2.2;
      const op = Math.max(0, 1 - p * 1.12);
      fx.mesh.children.forEach((c, idx) => { c.material.opacity = op * (0.86 - idx * 0.14); });
    } else if (fx.kind === 'quake_crack') {
      const p = Math.min(1, fx.t / fx.maxT);
      const fade = p > 0.78 ? Math.max(0, (1 - p) / 0.22) : 1;
      const pulse = 0.75 + Math.sin(fx.t * 28) * 0.25;
      fx.mesh.children.forEach((c, idx) => {
        c.material.opacity = fade * (idx % 2 === 1 ? pulse : 0.9);
      });
    } else if (fx.kind === 'cinema' && fx.onUpdate) {
      const p = Math.min(1, fx.t / fx.maxT);
      fx.onUpdate(fx, dt, p);
    }
  }

  for (const fx of specialFx) {
    if (fx.t >= fx.maxT) {
      fxGroup.remove(fx.mesh);
      if (fx.disposeOnEnd) disposeFxGroup(fx.mesh);
      else if (fx.kind === 'fireball' || fx.kind === 'fart_cloud' || fx.kind === 'quake_crack') fx.mesh.children.forEach(c => { c.geometry.dispose(); c.material.dispose(); });
    }
  }
  specialFx = specialFx.filter(fx => fx.t < fx.maxT);
}

// ---------- Fighter State & Dynamic Character Switching ----------
function createFighter(id, startX, facing, charId) {
  const def = getCharDef(charId);
  const mesh = makeFighterMesh(def);
  scene.add(mesh);
  return {
    id, def, mesh, x: startX, y: 0, vx: 0, vy: 0, prevVx: 0, facing,
    hp: def.maxHp, maxHp: def.maxHp, wins: 0,
    crouching: false, grounded: true, blocking: false,
    state: 'idle', // 'idle'|'walk'|'attack'|'drink'|'hit'|'ko'
    move: null, moveT: 0, moveHit: false,
    handCombo: 0, kickCombo: 0, comboWindow: 0, queuedAction: null,
    dirKickChain: 0, dirKickTimer: 0, superCooldown: 0, fatStage: 0,
    shotsLeft: id === 1 ? 2 : 0, drinkT: 0, drinkHealed: false, drinkBurped: false,
    talkT: 0, courageT: 0,
    stunT: 0, hitZone: 'head', comboTaken: 0, comboDisplayT: 0,
    jumpPrepT: 0, jumpDir: 0, landT: 0, airSpin: 0, koBounced: false,
    walkAnim: 0, swaySeed: id === 1 ? 0 : 2.3,
    leanVel: 0, leanAngle: 0, tieAngle: 0, tieVel: 0,
    stateLabel: '', labelT: 0,
    // combat v2: guard meter, parry timing, block stun, mixed strings, juggle limit
    guard: GUARD_MAX, guardRegenT: 0, blockHeldT: 0, blockStunT: 0, recoveryBonus: 0,
    chain: [], comboMult: 1, comboName: '', comboNameT: 0, atkSeq: 0,
    airHits: 0, juggleOut: false, downAgo: 9
  };
}

function setFighterChar(f, charId) {
  const def = getCharDef(charId);
  if (f.mesh) scene.remove(f.mesh);
  f.def = def;
  f.maxHp = def.maxHp;
  f.hp = def.maxHp;
  f.fatBag = [];
  f.lastFatMove = null;
  f.mesh = makeFighterMesh(def);
  scene.add(f.mesh);
  f.leanVel = 2.6;
  animateFighter(f, clock);
}

let selectedP1 = 'itguy';
let selectedP2 = 'crypto';
let pickingSlot = 1; // 1 = choosing P1, 2 = choosing P2

const p1 = createFighter(1, -1.8, 1, selectedP1);
const p2 = createFighter(2,  1.8, -1, selectedP2);

// ---------- Lively Tbilisi Street Passersby (Random Crowd Walking/Riding Around the Fight!) ----------
const crowdGroup = new THREE.Group();
scene.add(crowdGroup);
let passersby = [];
let passerSpawnT = 1.6;
let lastPasserType = '';

function makeWoltLogoTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#009de0';
  ctx.fillRect(0, 0, 256, 256);
  // Subtle thermo-bag seam & reflective strip
  ctx.strokeStyle = 'rgba(255,255,255,0.28)';
  ctx.lineWidth = 6;
  ctx.strokeRect(12, 12, 232, 232);
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.fillRect(14, 198, 228, 16);
  // Signature crisp white "Wolt" logo
  ctx.fillStyle = '#ffffff';
  ctx.font = 'italic 900 78px "Montserrat", "Arial Black", sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('Wolt', 128, 122);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
const WOLT_TEX = makeWoltLogoTexture();
const WOLT_BOX_MAT = new THREE.MeshStandardMaterial({ map: WOLT_TEX, roughness: 0.42, metalness: 0.06 });

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// High-poly anatomical PBR pedestrian human figure facing +Z
function makePedestrianHuman(opts = {}) {
  const g = new THREE.Group();
  const sY = opts.scaleY ?? 0.96;
  const sXZ = opts.scaleXZ ?? 0.92;
  const rig = new THREE.Group();
  rig.scale.set(sXZ, sY, sXZ);
  g.add(rig);

  const isFem = !!opts.fem;
  const skin = stdMat(opts.skin ?? pick([0xf3ccb0, 0xe8b896, 0xf6d5be, 0xddb08d]), { tex: 'skin', rough: 0.50 });
  const blush = stdMat(0xe08278, { tex: 'skin', rough: 0.52 });
  const hair = stdMat(opts.hair ?? pick([0x231d1b, 0x4f3524, 0x8a613c, 0xc9a362]), { tex: 'hair', rough: 0.54 });
  const top = stdMat(opts.top ?? 0x3b6ea5, { tex: 'fabric', rough: 0.74 });
  const pants = stdMat(opts.pants ?? 0x2f3b52, { tex: (opts.longSkirt || opts.skirt) ? 'fabric' : 'denim', rough: 0.78 });
  const shoes = stdMat(opts.shoes ?? 0x25262c, { tex: 'leather', rough: 0.36 });
  const sole = stdMat(0xf0ece2, { rough: 0.65 });
  const leather = stdMat(0x231d1b, { tex: 'leather', rough: 0.34, metal: 0.08 });

  // Ground shadow
  const sh = new THREE.Mesh(
    new THREE.CircleGeometry(0.42, 20),
    new THREE.MeshBasicMaterial({ color: 0x111520, transparent: true, opacity: 0.24, depthWrite: false })
  );
  sh.rotation.x = -Math.PI / 2;
  sh.position.y = 0.013;
  if (!opts.noShadow) g.add(sh);

  // Hips / High-Poly Skirt
  const hips = new THREE.Group();
  hips.position.set(0, 0.92, 0);
  rig.add(hips);
  if (opts.longSkirt) {
    const sk = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.34, 0.74, 28), pants);
    sk.position.set(0, -0.35, 0);
    sk.castShadow = true; sk.receiveShadow = true;
    hips.add(sk);
  } else if (opts.skirt) {
    const sk = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.29, 0.39, 28), pants);
    sk.position.set(0, -0.14, 0);
    sk.castShadow = true; sk.receiveShadow = true;
    hips.add(sk);
  } else {
    part(hips, SPHERE18, pants, 0.40, 0.22, 0.30, 0, -0.02, 0);
    part(hips, CYL16, leather, 0.41, 0.055, 0.29, 0, 0.06, 0, false, false); // waist belt
  }

  // Sculpted Anatomical Torso (male vs female silhouette)
  const torso = new THREE.Group();
  torso.position.set(0, 0.05, 0);
  hips.add(torso);
  const tMesh = new THREE.Mesh(isFem ? TORSO_LATHE_FEM : TORSO_LATHE, top);
  tMesh.scale.set(isFem ? 0.92 : 0.95, 0.96, isFem ? 0.68 : 0.70);
  tMesh.castShadow = true; tMesh.receiveShadow = true;
  torso.add(tMesh);
  // Subtle shirt collar rim
  const col = part(torso, TORUS14, top, isFem ? 0.16 : 0.19, isFem ? 0.16 : 0.19, 0.05, 0, 0.65, 0.01, false, false);
  col.rotation.x = Math.PI / 2;

  // Sculpted Anatomical Head + Detailed Face (textured eyes, eyelids, eyebrows, contoured nose & lips!)
  const head = new THREE.Group();
  head.position.set(0, 0.66, 0.02);
  torso.add(head);
  buildDetailedFace(head, {
    skin, blush, hair, isFem,
    iris: pick(['#4e3422', '#2d587a', '#3c6e47', '#6b4e2e', '#32485c']),
    drunken: false,
    mustache: !!opts.mustache
  });
  const lipM = stdMat(isFem ? 0xc46068 : 0xbd736a, { tex: 'skin', rough: isFem ? 0.32 : 0.48 });
  part(head, SPHERE18, lipM, 0.070, 0.018, 0.025, 0, 0.148, 0.148, false, false);
  part(head, SPHERE18, lipM, 0.064, 0.020, 0.027, 0, 0.136, 0.148, false, false);

  // Detailed Layered Hair / Headwear
  const hs = opts.hairStyle || 'short';
  if (hs === 'short') {
    part(head, SPHERE18, hair, 0.34, 0.19, 0.35, 0, 0.35, -0.015);
    part(head, SPHERE18, hair, 0.31, 0.16, 0.14, 0, 0.27, -0.12);
    for (let i = -1; i <= 1; i++) {
      part(head, SPHERE18, hair, 0.10, 0.06, 0.12, i * 0.075, 0.37, 0.08, false, false);
    }
  } else if (hs === 'long') {
    part(head, SPHERE18, hair, 0.36, 0.22, 0.36, 0, 0.35, -0.015);
    part(head, SPHERE18, hair, 0.36, 0.40, 0.22, 0, 0.12, -0.10);
    for (const s of [-1, 1]) {
      part(head, SPHERE18, hair, 0.12, 0.36, 0.16, s * 0.15, 0.16, -0.03);
      part(head, SPHERE18, hair, 0.09, 0.26, 0.11, s * 0.14, 0.21, 0.07, false, false);
    }
  } else if (hs === 'bun') {
    part(head, SPHERE18, hair, 0.35, 0.21, 0.35, 0, 0.35, -0.015);
    part(head, SPHERE18, hair, 0.16, 0.15, 0.16, 0, 0.46, -0.08);
    const scrunch = part(head, TORUS14, top, 0.13, 0.13, 0.04, 0, 0.42, -0.06, false, false);
    scrunch.rotation.x = Math.PI / 2 - 0.35;
  } else if (hs === 'cap') {
    const capM = stdMat(opts.capColor ?? 0x202530, { tex: 'fabric', rough: 0.72 });
    part(head, SPHERE18, hair, 0.32, 0.16, 0.33, 0, 0.28, -0.04);
    part(head, SPHERE18, capM, 0.355, 0.19, 0.365, 0, 0.355, -0.01);
    part(head, SPHERE18, capM, 0.04, 0.025, 0.04, 0, 0.45, -0.01, false, false);
    const brim = part(head, SPHERE18, capM, 0.26, 0.032, 0.21, 0, 0.315, opts.capBack ? -0.15 : 0.15);
    brim.rotation.x = opts.capBack ? -0.08 : 0.08;
  } else if (hs === 'flatcap') {
    const capM = stdMat(opts.capColor ?? 0x454952, { tex: 'fabric', rough: 0.80 });
    part(head, SPHERE18, hair, 0.32, 0.14, 0.32, 0, 0.27, -0.04);
    part(head, SPHERE18, capM, 0.40, 0.12, 0.44, 0, 0.365, 0.02);
    part(head, SPHERE18, capM, 0.24, 0.028, 0.17, 0, 0.315, 0.19);
  } else if (hs === 'kerchief') {
    // Classic Tbilisi grandma headscarf tied softly with fabric weave & silver bangs!
    const scarfM = stdMat(opts.scarfColor ?? 0x9b2c3b, { tex: 'fabric', rough: 0.80 });
    part(head, SPHERE18, scarfM, 0.38, 0.35, 0.39, 0, 0.275, -0.025);
    part(head, CONE12, scarfM, 0.27, 0.28, 0.23, 0, 0.08, -0.13);
    part(head, SPHERE18, scarfM, 0.16, 0.09, 0.12, 0, 0.09, 0.08, false, false); // chin knot
    part(head, SPHERE18, stdMat(0xdcdde2, { tex: 'hair', rough: 0.62 }), 0.19, 0.072, 0.085, 0, 0.345, 0.125, false, false); // grey bangs
  } else if (hs === 'helmet') {
    // Glossy clearcoat full-face courier helmet with reflective visor & Wolt stripe!
    const helmM = stdMat(opts.helmetColor ?? 0xf4f7fa, { tex: 'gloss', rough: 0.16, metal: 0.18 });
    const visorM = stdMat(0x131722, { tex: 'gloss', rough: 0.06, metal: 0.72 });
    const stripeM = stdMat(0x009de0, { tex: 'gloss', rough: 0.22, metal: 0.12 });
    part(head, SPHERE18, helmM, 0.42, 0.40, 0.44, 0, 0.255, -0.01);
    part(head, SPHERE18, stripeM, 0.07, 0.41, 0.45, 0, 0.26, -0.01, false, false);
    part(head, SPHERE18, visorM, 0.34, 0.145, 0.18, 0, 0.26, 0.135, false, false);
    part(head, SPHERE18, helmM, 0.31, 0.11, 0.16, 0, 0.145, 0.135, false, false); // chin bar
  }

  // 2-Segment Articulated Anatomical Arms (shoulder -> tapered upper arm -> elbow -> forearm -> sculpted fingered hand!)
  function makePedArm(side) {
    const sh = new THREE.Group();
    sh.position.set(side * (isFem ? 0.24 : 0.29), 0.56, 0);
    torso.add(sh);
    const upper = new THREE.Mesh(CAP_ARM, top);
    upper.scale.set(isFem ? 0.72 : 0.80, 0.76, isFem ? 0.72 : 0.80);
    upper.position.set(0, -0.125, 0);
    upper.castShadow = true; upper.receiveShadow = true;
    sh.add(upper);

    const elbow = new THREE.Group();
    elbow.position.set(0, -0.24, 0);
    sh.add(elbow);
    const foreMat = opts.shortSleeve ? skin : top;
    part(elbow, SPHERE18, foreMat, isFem ? 0.095 : 0.112, isFem ? 0.095 : 0.112, isFem ? 0.095 : 0.112, 0, 0, 0, false, false);
    const fore = new THREE.Mesh(CAP_FOREARM, foreMat);
    fore.scale.set(isFem ? 0.74 : 0.82, 0.74, isFem ? 0.74 : 0.82);
    fore.position.set(0, -0.115, 0);
    fore.castShadow = true; fore.receiveShadow = true;
    elbow.add(fore);

    const hand = makeSculptedHand(skin, side, isFem, false);
    hand.position.set(0, -0.235, 0.01);
    elbow.add(hand);
    return { sh, elbow, hand };
  }
  const armL = makePedArm(-1);
  const armR = makePedArm(1);

  // Accessories (attached to articulated forearms/hands so they swing naturally!)
  if (opts.accessory === 'cane') {
    const caneM = stdMat(0x5c3a21, { tex: 'leather', rough: 0.45 });
    part(armR.elbow, CYL16, caneM, 0.032, 0.86, 0.032, 0.02, -0.63, 0.04, true, false);
    part(armR.elbow, TORUS14, caneM, 0.09, 0.09, 0.04, 0.02, -0.20, 0.04, false, false);
    part(armR.elbow, CYL16, leather, 0.038, 0.04, 0.038, 0.02, -1.06, 0.04, false, false);
  }
  if (opts.bag) {
    const bagM = stdMat(opts.bagColor ?? 0xd8a148, { tex: opts.groceries ? 'fabric' : 'leather', rough: opts.groceries ? 0.78 : 0.36 });
    part(armL.elbow, BOX1, bagM, 0.22, 0.28, 0.14, -0.04, -0.41, 0.02, true, false);
    part(armL.elbow, TORUS14, bagM, 0.11, 0.11, 0.022, -0.04, -0.25, 0.02, false, false);
    if (opts.groceries) {
      part(armL.elbow, CYL16, stdMat(0xd49448, { tex: 'fabric', rough: 0.82 }), 0.07, 0.22, 0.07, -0.02, -0.23, 0.03, false, false).rotation.z = 0.25; // baguette
      part(armL.elbow, SPHERE18, stdMat(0x4b9e3f, { rough: 0.78 }), 0.11, 0.11, 0.11, -0.06, -0.24, -0.01, false, false); // greens
    }
  }
  if (opts.accessory === 'coffee') {
    part(armR.elbow, CYL16, stdMat(0xf5efe2, { rough: 0.45 }), 0.07, 0.125, 0.07, 0, -0.22, 0.07, false, false);
    part(armR.elbow, CYL16, stdMat(0xb88454, { tex: 'fabric', rough: 0.82 }), 0.074, 0.055, 0.074, 0, -0.22, 0.07, false, false); // cardboard sleeve
    part(armR.elbow, CYL16, stdMat(0x232428, { rough: 0.38 }), 0.078, 0.022, 0.078, 0, -0.15, 0.07, false, false);
  } else if (opts.accessory === 'phone') {
    part(armR.elbow, BOX1, stdMat(0x1b1f29, { tex: 'gloss', rough: 0.18, emissive: 0x4da6ff, emissiveIntensity: 0.75 }), 0.062, 0.115, 0.014, 0, -0.20, 0.09, false, false);
  }

  // 2-Segment Articulated Anatomical Legs (hip -> tapered thigh -> knee -> sculpted calf -> detailed sneaker!)
  const legMat = opts.skirt ? skin : pants;
  function makePedLeg(side) {
    const hip = new THREE.Group();
    hip.position.set(side * (isFem ? 0.105 : 0.12), -0.05, 0);
    hips.add(hip);
    if (!opts.longSkirt) {
      const thigh = new THREE.Mesh(CAP_THIGH, legMat);
      thigh.scale.set(isFem ? 0.76 : 0.82, 0.86, isFem ? 0.76 : 0.82);
      thigh.position.set(0, -0.20, 0);
      thigh.castShadow = true; thigh.receiveShadow = true;
      hip.add(thigh);
    }
    const knee = new THREE.Group();
    knee.position.set(0, -0.405, 0);
    hip.add(knee);
    if (!opts.longSkirt) {
      part(knee, SPHERE18, legMat, isFem ? 0.128 : 0.146, isFem ? 0.132 : 0.146, isFem ? 0.128 : 0.146, 0, 0, 0, false, false);
    }
    const shin = new THREE.Mesh(CAP_SHIN, opts.longSkirt ? skin : legMat);
    shin.scale.set(isFem ? 0.74 : 0.80, 0.88, isFem ? 0.74 : 0.80);
    shin.position.set(0, -0.20, 0);
    shin.castShadow = !opts.longSkirt; shin.receiveShadow = true;
    knee.add(shin);

    const foot = makeSculptedShoe(shoes, sole, false, skin);
    foot.scale.set(0.86, 0.86, 0.86);
    foot.position.set(0, -0.405, 0.02);
    knee.add(foot);
    return { hip, knee };
  }
  const legL = makePedLeg(-1);
  const legR = makePedLeg(1);

  return { group: g, rig, hips, torso, head, armL, armR, legL, legR, accessory: opts.accessory || 'none' };
}

function makeCuteDog(opts = {}) {
  const dog = new THREE.Group();
  const isStray = !!opts.stray;
  const furPalette = isStray
    ? [0xc98a4b, 0xded3be, 0x7a5136, 0xd8a86a, 0x3b3835, 0x9c8f80]
    : [0xc98a4b, 0xded3be, 0x7a5136, 0xd8a86a];
  const furHex = pick(furPalette);
  const fur = stdMat(furHex, { tex: 'hair', rough: 0.72 });
  const earHex = furHex === 0x3b3835 ? 0x22201e : 0x5a3924;
  const earM = stdMat(earHex, { tex: 'hair', rough: 0.76 });
  const collarM = stdMat(0xd9303e, { tex: 'leather', rough: 0.36 });
  const noseM = stdMat(0x16161a, { tex: 'gloss', rough: 0.10 });
  const dogEyeM = makeEyeMat('#3a2314');

  // Shadow
  const sh = new THREE.Mesh(
    new THREE.CircleGeometry(0.26, 18),
    new THREE.MeshBasicMaterial({ color: 0x111520, transparent: true, opacity: 0.22, depthWrite: false })
  );
  sh.rotation.x = -Math.PI / 2; sh.position.y = 0.013;
  dog.add(sh);

  const body = new THREE.Group();
  body.position.set(0, 0.30, 0);
  dog.add(body);
  part(body, SPHERE18, fur, 0.25, 0.23, 0.49, 0, 0, 0);
  part(body, SPHERE18, fur, 0.22, 0.22, 0.24, 0, 0.03, 0.15); // fuller chest
  if (!isStray) {
    part(body, TORUS14, collarM, 0.145, 0.145, 0.055, 0, 0.08, 0.19).rotation.x = 0.45;
    part(body, SPHERE18, stdMat(0xf5c842, { rough: 0.20, metal: 0.88 }), 0.036, 0.036, 0.018, 0, 0.02, 0.255, false, false); // gold ID tag
  }

  // Head, sculpted snout, glossy textured eyes, wet nose & floppy ears
  const dHead = new THREE.Group();
  dHead.position.set(0, 0.14, 0.24);
  body.add(dHead);
  part(dHead, SPHERE18, fur, 0.21, 0.195, 0.23, 0, 0.04, 0.02);
  part(dHead, SPHERE18, fur, 0.115, 0.092, 0.15, 0, 0.01, 0.135);
  part(dHead, SPHERE18, noseM, 0.048, 0.038, 0.038, 0, 0.032, 0.208, false, false);
  for (const s of [-1, 1]) {
    const de = new THREE.Mesh(SPHERE18, dogEyeM);
    de.scale.set(0.036, 0.036, 0.036);
    de.position.set(s * 0.056, 0.072, 0.112);
    de.rotation.y = -Math.PI / 2;
    dHead.add(de);
    part(dHead, SPHERE18, earM, 0.058, 0.145, 0.078, s * 0.105, 0.015, -0.01);
  }
  // Iconic yellow Tbilisi friendly street-dog ear tag!
  if (isStray) {
    part(dHead, BOX1, stdMat(0xf7d02c, { rough: 0.35 }), 0.026, 0.036, 0.016, 0.128, 0.015, 0.005, false, false);
  }
  // Happy wagging fluffy tail!
  const tail = new THREE.Group();
  tail.position.set(0, 0.06, -0.22);
  body.add(tail);
  const tMesh = part(tail, CYL16, fur, 0.048, 0.23, 0.048, 0, 0.09, -0.05, false, false);
  tMesh.rotation.x = -0.65;
  part(tail, SPHERE18, fur, 0.06, 0.07, 0.06, 0, 0.18, -0.12, false, false);
  // 4 lively paws with rounded feet
  const legs = [];
  for (const [lx, lz] of [[-0.08, 0.14], [0.08, 0.14], [-0.08, -0.14], [0.08, -0.14]]) {
    const lg = new THREE.Group();
    lg.position.set(lx, -0.05, lz);
    body.add(lg);
    part(lg, CYL16, fur, 0.060, 0.23, 0.060, 0, -0.115, 0);
    part(lg, SPHERE18, earM, 0.068, 0.045, 0.082, 0, -0.23, 0.018);
    legs.push(lg);
  }
  if (isStray) {
    const sc = 1.05 + Math.random() * 0.24;
    dog.scale.setScalar(sc);
  }
  return { group: dog, body, head: dHead, tail, legs, baseY: 0.30, isCat: false };
}

function makeCuteCat() {
  const cat = new THREE.Group();
  const coat = pick([
    { fur: 0xd97b34, belly: 0xf4e4cf, paw: 0xf5efe6, eye: '#57b846' }, // ginger tabby
    { fur: 0x22242a, belly: 0x2d3038, paw: 0x22242a, eye: '#e8c438' }, // sleek black cat
    { fur: 0x7e8794, belly: 0xd5dbe2, paw: 0xe6eaef, eye: '#4fb888' }, // smoky grey
    { fur: 0xe8dfd1, belly: 0xfaf6f0, paw: 0xfaf6f0, eye: '#4a98d4' }, // cream/white
    { fur: 0x8a6d56, belly: 0xdfd3c3, paw: 0xf2ebe1, eye: '#72b844' }  // brown street tabby
  ]);
  const fur = stdMat(coat.fur, { tex: 'hair', rough: 0.68 });
  const bellyM = stdMat(coat.belly, { tex: 'hair', rough: 0.72 });
  const pawM = stdMat(coat.paw, { tex: 'hair', rough: 0.70 });
  const innerEarM = stdMat(0xea9aa8, { rough: 0.65 });
  const noseM = stdMat(0xe88d9c, { tex: 'gloss', rough: 0.22 });
  const whiskerM = stdMat(0xf5f5f5, { rough: 0.4 });
  const catEyeM = makeEyeMat(coat.eye);

  // Soft ground shadow
  const sh = new THREE.Mesh(
    new THREE.CircleGeometry(0.20, 16),
    new THREE.MeshBasicMaterial({ color: 0x111520, transparent: true, opacity: 0.20, depthWrite: false })
  );
  sh.rotation.x = -Math.PI / 2; sh.position.y = 0.013;
  cat.add(sh);

  const body = new THREE.Group();
  body.position.set(0, 0.23, 0);
  cat.add(body);
  // Sleek lithe feline torso & light chest
  part(body, SPHERE18, fur, 0.175, 0.165, 0.42, 0, 0, 0);
  part(body, SPHERE18, bellyM, 0.135, 0.125, 0.28, 0, -0.025, 0.04, false, false);

  // Rounded feline head, pointed triangular ears, bright eyes, pink nose & whiskers
  const cHead = new THREE.Group();
  cHead.position.set(0, 0.115, 0.21);
  body.add(cHead);
  part(cHead, SPHERE18, fur, 0.175, 0.158, 0.172, 0, 0.02, 0.01);
  part(cHead, SPHERE18, bellyM, 0.088, 0.062, 0.075, 0, -0.005, 0.082, false, false); // muzzle
  part(cHead, SPHERE18, noseM, 0.028, 0.020, 0.020, 0, 0.006, 0.118, false, false);
  for (const s of [-1, 1]) {
    // Glossy cat eyes
    const ce = new THREE.Mesh(SPHERE18, catEyeM);
    ce.scale.set(0.032, 0.034, 0.030);
    ce.position.set(s * 0.046, 0.038, 0.078);
    ce.rotation.y = -Math.PI / 2;
    cHead.add(ce);
    // Pointed triangular cat ears + pink inner ear
    const ear = part(cHead, CONE12, fur, 0.062, 0.095, 0.052, s * 0.056, 0.105, -0.005, true, false);
    ear.rotation.z = -s * 0.24;
    ear.rotation.x = 0.08;
    const earIn = part(cHead, CONE12, innerEarM, 0.036, 0.062, 0.024, s * 0.056, 0.100, 0.016, false, false);
    earIn.rotation.z = -s * 0.24;
    earIn.rotation.x = 0.08;
    // Whiskers
    for (const wy of [-0.010, 0.004]) {
      const w = part(cHead, CYL16, whiskerM, 0.005, 0.095, 0.005, s * 0.072, wy, 0.088, false, false);
      w.rotation.z = Math.PI / 2 + s * (wy < 0 ? 0.14 : -0.08);
    }
  }

  // Tall curving feline tail!
  const tail = new THREE.Group();
  tail.position.set(0, 0.045, -0.19);
  body.add(tail);
  const t1 = part(tail, CYL16, fur, 0.034, 0.22, 0.034, 0, 0.10, -0.04, false, false);
  t1.rotation.x = -0.32;
  const t2 = part(tail, CYL16, fur, 0.028, 0.15, 0.028, 0, 0.24, -0.06, false, false);
  t2.rotation.x = 0.22;
  part(tail, SPHERE18, pawM, 0.032, 0.032, 0.032, 0, 0.305, -0.045, false, false);

  // 4 slender nimble legs with little paws
  const legs = [];
  for (const [lx, lz] of [[-0.058, 0.125], [0.058, 0.125], [-0.058, -0.125], [0.058, -0.125]]) {
    const lg = new THREE.Group();
    lg.position.set(lx, -0.035, lz);
    body.add(lg);
    part(lg, CYL16, fur, 0.040, 0.19, 0.040, 0, -0.095, 0);
    part(lg, SPHERE18, pawM, 0.048, 0.034, 0.060, 0, -0.19, 0.014);
    legs.push(lg);
  }
  const sc = 0.92 + Math.random() * 0.18;
  cat.scale.setScalar(sc);
  return { group: cat, body, head: cHead, tail, legs, baseY: 0.23, isCat: true };
}

function createPasserby(type, xStart, dir, laneSign) {
  const root = new THREE.Group();
  const baseZ = laneSign < 0
    ? (-1.22 - Math.random() * 0.24) // behind the fight, cleanly in front of the bottom stair riser
    : ( 1.80 + Math.random() * 0.20); // along front promenade edge
  root.position.set(xStart, 0, baseZ);
  root.rotation.y = dir > 0 ? Math.PI / 2 : -Math.PI / 2;

  const pb = {
    type, root, x: xStart, z: baseZ, baseZ, dir, laneSign,
    speed: 1.5, anim: Math.random() * 6,
    tiltNode: root, heads: [], walkers: [], wheels: [], dog: null,
    soundPlayed: false
  };

  if (type === 'scooter_kid') {
    // Паренёк на ярко-жёлтом электросамокате!
    pb.speed = 3.85 + Math.random() * 0.65;
    const tilt = new THREE.Group();
    root.add(tilt);
    pb.tiltNode = tilt;

    const yellow = stdMat(0xfacc15, { tex: 'gloss', rough: 0.22, metal: 0.24 });
    const dark = stdMat(0x1e2028, { rough: 0.48 });
    const tire = stdMat(0x14151a, { rough: 0.85 });

    // Yellow e-scooter chassis
    part(tilt, BOX1, yellow, 0.22, 0.07, 1.05, 0, 0.13, 0, true, false);
    part(tilt, BOX1, dark, 0.18, 0.02, 0.78, 0, 0.17, -0.04, false, false); // grip tape
    const stem = part(tilt, CYL16, yellow, 0.06, 1.06, 0.06, 0, 0.64, 0.42, true, false);
    stem.rotation.x = -0.14;
    part(tilt, CYL16, dark, 0.04, 0.48, 0.04, 0, 1.14, 0.35, false, false).rotation.z = Math.PI / 2; // handlebar
    part(tilt, SPHERE18, lambert(0xffffff, { emissive: 0xfff3c4, emissiveIntensity: 1.6 }), 0.08, 0.07, 0.06, 0, 1.06, 0.40, false, false); // headlight
    part(tilt, BOX1, lambert(0xff2b38, { emissive: 0xff202b, emissiveIntensity: 1.4 }), 0.08, 0.04, 0.04, 0, 0.16, -0.53, false, false); // taillight

    for (const wz of [0.48, -0.45]) {
      const wh = new THREE.Group();
      wh.position.set(0, 0.11, wz);
      part(wh, CYL16, tire, 0.22, 0.07, 0.22, 0, 0, 0, false, false).rotation.z = Math.PI / 2;
      part(wh, CYL16, yellow, 0.11, 0.08, 0.11, 0, 0, 0, false, false).rotation.z = Math.PI / 2;
      tilt.add(wh);
      pb.wheels.push(wh);
    }

    // Rider standing dynamically on the yellow scooter
    const rider = makePedestrianHuman({
      scaleY: 0.94, scaleXZ: 0.88,
      top: pick([0x2d6cdf, 0xe84855, 0x268b67, 0x7c3aed]),
      pants: pick([0x222631, 0x3b4d6b]),
      hairStyle: 'cap', capColor: pick([0x181a22, 0xfacc15, 0xd62839]), capBack: Math.random() < 0.5,
      noShadow: true
    });
    rider.group.position.set(0, 0.16, -0.10);
    rider.torso.rotation.x = 0.20;
    rider.armL.sh.rotation.set(-1.05, 0.16, -0.08);
    rider.armR.sh.rotation.set(-1.05, -0.16, 0.08);
    rider.armL.elbow.rotation.x = -0.26;
    rider.armR.elbow.rotation.x = -0.26;
    rider.legL.hip.rotation.x = -0.28;
    rider.legL.knee.rotation.x = 0.28;
    rider.legR.hip.rotation.x = 0.22;
    rider.legR.knee.rotation.x = 0.14;
    tilt.add(rider.group);
    pb.heads.push(rider.head);
  } else if (type === 'wolt_courier') {
    // Курьер на скутере с фирменным голубым термокоробом WOLT!
    pb.speed = 4.35 + Math.random() * 0.65;
    const tilt = new THREE.Group();
    root.add(tilt);
    pb.tiltNode = tilt;

    const woltBlue = stdMat(0x009de0, { tex: 'gloss', rough: 0.24, metal: 0.16 });
    const scooterBody = stdMat(0x283244, { tex: 'gloss', rough: 0.28, metal: 0.22 });
    const seatM = stdMat(0x18191f, { tex: 'leather', rough: 0.42 });
    const chrome = stdMat(0xd5dae2, { rough: 0.18, metal: 0.85 });
    const tire = stdMat(0x14151a, { rough: 0.88 });

    // Scooter shadow
    const sh = new THREE.Mesh(
      new THREE.CircleGeometry(0.75, 20),
      new THREE.MeshBasicMaterial({ color: 0x111520, transparent: true, opacity: 0.26, depthWrite: false })
    );
    sh.rotation.x = -Math.PI / 2; sh.position.y = 0.013; sh.scale.set(0.68, 1.35, 1);
    root.add(sh);

    // Moped body, front apron, headlight, seat & rear deck
    part(tilt, BOX1, scooterBody, 0.44, 0.18, 1.15, 0, 0.28, -0.02, true, true);
    part(tilt, BOX1, woltBlue, 0.46, 0.56, 0.26, 0, 0.64, 0.50, true, false).rotation.x = -0.18; // front shield
    part(tilt, SPHERE18, lambert(0xfff5d1, { emissive: 0xffe494, emissiveIntensity: 1.8 }), 0.18, 0.16, 0.10, 0, 0.88, 0.60, false, false); // headlight
    part(tilt, BOX1, seatM, 0.36, 0.16, 0.62, 0, 0.64, -0.12, true, false); // seat
    part(tilt, BOX1, woltBlue, 0.46, 0.34, 0.68, 0, 0.44, -0.24, true, false); // side panels
    part(tilt, BOX1, lambert(0xff202b, { emissive: 0xff1a24, emissiveIntensity: 1.5 }), 0.18, 0.08, 0.05, 0, 0.58, -0.68, false, false); // rear brake light
    part(tilt, CYL16, chrome, 0.04, 0.56, 0.04, 0, 0.96, 0.40, false, false).rotation.z = Math.PI / 2; // handlebars

    for (const wz of [0.58, -0.52]) {
      const wh = new THREE.Group();
      wh.position.set(0, 0.21, wz);
      part(wh, CYL16, tire, 0.42, 0.14, 0.42, 0, 0, 0, true, false).rotation.z = Math.PI / 2;
      part(wh, CYL16, chrome, 0.20, 0.155, 0.20, 0, 0, 0, false, false).rotation.z = Math.PI / 2;
      tilt.add(wh);
      pb.wheels.push(wh);
    }

    // Iconic Blue WOLT Thermal Delivery Box on the back rack!
    const woltBox = new THREE.Mesh(new THREE.BoxGeometry(0.52, 0.52, 0.52), WOLT_BOX_MAT);
    woltBox.position.set(0, 1.00, -0.62);
    woltBox.castShadow = true;
    tilt.add(woltBox);

    // Courier seated naturally with bent knees in Wolt blue jacket & clearcoat helmet!
    const courier = makePedestrianHuman({
      scaleY: 0.94, scaleXZ: 0.92,
      top: 0x009de0, pants: 0x1e222b,
      hairStyle: 'helmet', helmetColor: 0xf4f7fa,
      noShadow: true
    });
    courier.group.position.set(0, 0.18, -0.06);
    courier.hips.position.y = 0.54;
    courier.torso.rotation.x = 0.24;
    courier.armL.sh.rotation.set(-0.98, 0.12, -0.14);
    courier.armR.sh.rotation.set(-0.98, -0.12, 0.14);
    courier.armL.elbow.rotation.x = -0.32;
    courier.armR.elbow.rotation.x = -0.32;
    courier.legL.hip.rotation.set(-1.14, 0, -0.22);
    courier.legR.hip.rotation.set(-1.14, 0,  0.22);
    courier.legL.knee.rotation.x = 1.22;
    courier.legR.knee.rotation.x = 1.22;
    tilt.add(courier.group);
    pb.heads.push(courier.head);
  } else if (type === 'grandma') {
    // Бабушка, которая медленно идёт мимо с палочкой и авоськой!
    pb.speed = 0.85 + Math.random() * 0.22;
    const gma = makePedestrianHuman({
      scaleY: 0.83, scaleXZ: 0.96, fem: true,
      skin: 0xefd0ba, hair: 0xd9dce2,
      top: pick([0x7b3347, 0x5c4b7a, 0x3f6152, 0x8c563a]),
      pants: pick([0x2d2b36, 0x3e3545, 0x363b36]),
      longSkirt: true,
      hairStyle: 'kerchief', scarfColor: pick([0xb83244, 0xd48c32, 0x3b6e8c, 0x7c3e66]),
      accessory: 'cane', bag: true, groceries: true, bagColor: 0xcba15d
    });
    gma.torso.rotation.x = 0.20;
    root.add(gma.group);
    pb.walkers.push({ human: gma, stride: 0.36, pace: 4.0, hunched: 0.20, cane: true });
    pb.heads.push(gma.head);
  } else if (type === 'couple' || type === 'couple_dog') {
    // Парочка: парень с девушкой держатся за руки (и опционально с собачкой на поводке!)
    const withDog = type === 'couple_dog';
    pb.speed = 1.48 + Math.random() * 0.28;
    const guy = makePedestrianHuman({
      scaleY: 1.00, scaleXZ: 0.94,
      top: pick([0x3b5978, 0x456b4e, 0x8a4738, 0x333742, 0x5c4a72, 0x2d6a6a]),
      pants: pick([0x2b3648, 0x47566e, 0x262830]),
      hairStyle: pick(['short', 'cap']),
      capColor: pick([0x1d2028, 0x2b5d8a, 0x4a3b2c])
    });
    guy.group.position.set(-0.27, 0, 0);
    root.add(guy.group);

    const girl = makePedestrianHuman({
      scaleY: 0.91, scaleXZ: 0.84, fem: true,
      top: pick([0xd96b7e, 0xd9a148, 0x5a8c82, 0x9b6bb5, 0xe07a5f, 0xebe4d4]),
      pants: pick([0x2a2d38, 0x445a78, 0x1e2028]),
      skirt: Math.random() < 0.55,
      hairStyle: pick(['long', 'bun']),
      bag: true, bagColor: pick([0x3a2a24, 0x9e5a38, 0x222024])
    });
    girl.group.position.set(0.27, 0, -0.04);
    root.add(girl.group);

    if (withDog) {
      // Cute dog trotting slightly ahead on a leash!
      const dog = makeCuteDog();
      dog.group.position.set(0.76, 0, 0.38);
      root.add(dog.group);
      // Leash connecting girl's right hand to dog's collar
      const leash = part(root, CYL16, stdMat(0xc9303e, { tex: 'leather', rough: 0.45 }), 0.016, 0.72, 0.016, 0.62, 0.66, 0.20, false, false);
      leash.rotation.z = 0.52;
      leash.rotation.x = 0.48;
      pb.dog = dog;
    }

    pb.walkers.push({ human: guy, stride: 0.55, pace: 5.8, holdRight: true });
    pb.walkers.push({ human: girl, stride: 0.55, pace: 5.8, holdLeft: true, holdLeashRight: withDog });
    pb.heads.push(guy.head, girl.head);
  } else if (type === 'elder_man') {
    // Пожилой тбилисский джентльмен в кепке-аэродроме / твидовом пиджаке
    pb.speed = 1.10 + Math.random() * 0.25;
    const oldMan = makePedestrianHuman({
      scaleY: 0.93, scaleXZ: 0.96,
      skin: 0xeac4a6, hair: 0xd8dce3, mustache: true,
      top: pick([0x5a5248, 0x3d4854, 0x6b5643]),
      pants: pick([0x2d3038, 0x423d38]),
      hairStyle: 'flatcap', capColor: pick([0x3b3f47, 0x5c4f42]),
      accessory: Math.random() < 0.6 ? 'cane' : 'none'
    });
    root.add(oldMan.group);
    pb.walkers.push({ human: oldMan, stride: 0.44, pace: 4.6, hunched: 0.12, cane: oldMan.accessory === 'cane' });
    pb.heads.push(oldMan.head);
  } else if (type === 'casual_girl') {
    // Обычная прохожая девушка с кофе / сумочкой / телефоном
    pb.speed = 1.68 + Math.random() * 0.42;
    const girl = makePedestrianHuman({
      scaleY: 0.91 + Math.random() * 0.06, scaleXZ: 0.84, fem: true,
      top: pick([0xe07a5f, 0x3d8b85, 0xc85a82, 0xd4a942, 0x6a5ca8, 0xebe4d4]),
      pants: pick([0x283244, 0x3e5575, 0x1e2028]),
      skirt: Math.random() < 0.45,
      hairStyle: pick(['long', 'bun']),
      bag: true, bagColor: pick([0x262122, 0x9e5a38, 0xd9c2a3]),
      accessory: pick(['coffee', 'phone', 'none'])
    });
    root.add(girl.group);
    pb.walkers.push({ human: girl, stride: 0.58, pace: 6.2 });
    pb.heads.push(girl.head);
  } else if (type === 'stray_dog') {
    // Одинокая пробегающая тбилисская дворовая собака (с жёлтой биркой на ушке!)
    pb.speed = 2.65 + Math.random() * 0.95;
    const dog = makeCuteDog({ stray: true });
    root.add(dog.group);
    pb.dog = dog;
    pb.heads.push(dog.head);
  } else if (type === 'stray_cat') {
    // Одинокий пробегающий дворовый кот / кошка
    pb.speed = 2.85 + Math.random() * 1.15;
    const cat = makeCuteCat();
    root.add(cat.group);
    pb.dog = cat;
    pb.heads.push(cat.head);
  } else {
    // Обычный парень-прохожий
    pb.speed = 1.75 + Math.random() * 0.48;
    const guy = makePedestrianHuman({
      scaleY: 0.97 + Math.random() * 0.08, scaleXZ: 0.93,
      top: pick([0x2f5d8a, 0x2d7a5b, 0xb84a39, 0x454a57, 0xd48e35, 0x634b8a]),
      pants: pick([0x242a36, 0x445873, 0x3a3733]),
      hairStyle: pick(['short', 'cap']),
      capColor: pick([0x1d2028, 0x2b5d8a, 0x8c2f39]),
      accessory: pick(['phone', 'coffee', 'none'])
    });
    root.add(guy.group);
    pb.walkers.push({ human: guy, stride: 0.62, pace: 6.4 });
    pb.heads.push(guy.head);
  }

  crowdGroup.add(root);
  return pb;
}

const LOCATION_PASSER_CFG = {
  // Birja ² — всё как было: самокатчик, курьер Wolt, бабушка, парочка с собакой, прохожие
  birja: {
    pool: ['scooter_kid', 'wolt_courier', 'grandma', 'couple_dog', 'casual_guy', 'casual_girl', 'elder_man'],
    max: 4,
    spawnMin: 1.9,
    spawnSpan: 2.2
  },
  // BURO — без скутера Wolt и самокатчика, прохожие в 2 раза реже
  buro: {
    pool: ['grandma', 'couple_dog', 'casual_guy', 'casual_girl', 'elder_man'],
    max: 2,
    spawnMin: 3.8,
    spawnSpan: 4.4
  },
  // PODDON — только пробегающие одинокие собаки и коты
  poddon: {
    pool: ['stray_dog', 'stray_cat'],
    max: 3,
    spawnMin: 2.0,
    spawnSpan: 2.3
  },
  // SODA — в основном парочки людей и пробегающие собаки с котами
  soda: {
    pool: ['couple', 'couple', 'couple_dog', 'stray_dog', 'stray_cat', 'stray_dog', 'stray_cat'],
    max: 4,
    spawnMin: 1.9,
    spawnSpan: 2.2
  }
};

function getPasserCfg() {
  return LOCATION_PASSER_CFG[selectedLocation] || LOCATION_PASSER_CFG.birja;
}

function clearPassersby() {
  for (const pb of passersby) crowdGroup.remove(pb.root);
  passersby = [];
  lastPasserType = '';
}

function spawnPasserby(forcedType = null, forcedX = null, forcedLane = null, forcedDir = null) {
  const cfg = getPasserCfg();
  let type = forcedType;
  if (!type) {
    if (cfg.pool.length > 2) {
      do { type = pick(cfg.pool); } while (type === lastPasserType);
    } else if (cfg.pool.length === 2) {
      type = (Math.random() < 0.72 && lastPasserType)
        ? cfg.pool.find(t => t !== lastPasserType) || pick(cfg.pool)
        : pick(cfg.pool);
    } else {
      type = cfg.pool[0];
    }
  }
  lastPasserType = type;
  const dir = forcedDir !== null ? forcedDir : (Math.random() < 0.5 ? 1 : -1);
  // ~74% walk/run behind the fighters (super clear & never blocks combat), ~26% pass along front curb
  const laneSign = forcedLane !== null ? forcedLane : (Math.random() < 0.74 ? -1 : 1);
  const startX = forcedX !== null ? forcedX : (dir > 0 ? -11.4 : 11.4);
  const pb = createPasserby(type, startX, dir, laneSign);
  passersby.push(pb);
}

function resetPassersbyForLocation() {
  clearPassersby();
  if (selectedLocation === 'poddon') {
    spawnPasserby('stray_dog', -7.2, -1, 1);
    spawnPasserby('stray_cat',  6.4, -1, -1);
    passerSpawnT = 2.0;
  } else if (selectedLocation === 'soda') {
    spawnPasserby('couple', -6.8, -1, 1);
    spawnPasserby(Math.random() < 0.5 ? 'stray_dog' : 'stray_cat', 6.2, -1, -1);
    passerSpawnT = 1.9;
  } else if (selectedLocation === 'buro') {
    spawnPasserby(pick(LOCATION_PASSER_CFG.buro.pool), 5.6, -1, -1);
    passerSpawnT = 3.6;
  } else {
    // Birja ²: Populate the street right away so Tbilisi feels alive on load!
    spawnPasserby('wolt_courier', -8.4, -1, 1);
    spawnPasserby('couple_dog', 5.2, -1, -1);
    passerSpawnT = 1.6;
  }
}

function initPassersby() {
  resetPassersbyForLocation();
}

function updatePassersby(dt) {
  const cfg = getPasserCfg();
  passerSpawnT -= dt;
  if (passerSpawnT <= 0 && passersby.length < cfg.max) {
    spawnPasserby();
    passerSpawnT = cfg.spawnMin + Math.random() * cfg.spawnSpan;
  }

  const fightMidX = (p1.x + p2.x) * 0.5;

  for (const pb of passersby) {
    const prevZ = pb.z;
    pb.x += pb.dir * pb.speed * dt;
    pb.anim += dt;

    // Smoothly curve AROUND the fight zone so passersby clearly steer clear of the brawlers!
    const d1 = Math.abs(pb.x - p1.x);
    const d2 = Math.abs(pb.x - p2.x);
    const minD = Math.min(d1, d2);
    const avoid = Math.exp(-Math.pow(minD / 2.15, 2));
    const curveOffset = pb.laneSign < 0 ? -0.45 : 0.44;
    const targetZ = THREE.MathUtils.clamp(pb.baseZ + avoid * curveOffset, -1.86, 2.38);
    pb.z += (targetZ - pb.z) * (1 - Math.exp(-dt * 4.5));

    const vz = (pb.z - prevZ) / Math.max(0.001, dt);
    const vx = pb.dir * pb.speed;
    pb.root.position.set(pb.x, 0, pb.z);

    // Orient passerby along their curved avoidance path
    const moveYaw = Math.atan2(vx, vz);
    pb.root.rotation.y = moveYaw;

    // Lean scooters smoothly into the avoidance turn + subtle engine/pavement vibration
    if (pb.wheels.length > 0) {
      const lean = THREE.MathUtils.clamp(vz * 0.14 * pb.dir, -0.22, 0.22);
      pb.tiltNode.rotation.z = lean;
      pb.tiltNode.position.y = Math.abs(Math.sin(pb.anim * 22)) * (pb.type === 'wolt_courier' ? 0.014 : 0.008);
      for (const w of pb.wheels) w.rotation.x += pb.speed * dt * 4.8;
    }

    // Animate 2-segment walking limbs (natural hip, knee, shoulder & elbow articulation!)
    for (const w of pb.walkers) {
      const s = Math.sin(pb.anim * w.pace);
      const h = w.human;
      h.hips.position.y = 0.91 + Math.abs(s) * 0.035;
      h.torso.rotation.x = (w.hunched || 0.06) + Math.abs(s) * 0.03;
      h.torso.rotation.z = s * 0.04;
      h.legL.hip.rotation.x = s * w.stride;
      h.legR.hip.rotation.x = -s * w.stride;
      h.legL.knee.rotation.x = Math.max(0, -s) * w.stride * 0.92 + 0.08;
      h.legR.knee.rotation.x = Math.max(0,  s) * w.stride * 0.92 + 0.08;
      const holdingItem = h.accessory === 'coffee' || h.accessory === 'phone';
      if (w.holdRight) {
        h.armR.sh.rotation.set(-0.22, 0, 0.34);
        h.armR.elbow.rotation.x = -0.25;
        h.armL.sh.rotation.x = -s * w.stride * 0.65;
        h.armL.elbow.rotation.x = -0.22 - Math.max(0, s) * 0.24;
      } else if (w.holdLeft) {
        h.armL.sh.rotation.set(-0.22, 0, -0.34);
        h.armL.elbow.rotation.x = -0.25;
        h.armR.sh.rotation.set(w.holdLeashRight ? -0.52 : -s * w.stride * 0.65, 0, w.holdLeashRight ? 0.28 : 0);
        h.armR.elbow.rotation.x = w.holdLeashRight ? -0.28 : (-0.22 - Math.max(0, -s) * 0.24);
      } else {
        h.armL.sh.rotation.x = -s * w.stride * 0.65;
        h.armL.elbow.rotation.x = -0.22 - Math.max(0, s) * 0.22;
        if (w.cane) {
          h.armR.sh.rotation.x = -0.26 + Math.max(0, s) * 0.28;
          h.armR.elbow.rotation.x = -0.18;
        } else if (holdingItem) {
          h.armR.sh.rotation.x = -0.32 + s * 0.06;
          h.armR.elbow.rotation.x = -0.82;
        } else {
          h.armR.sh.rotation.x = s * w.stride * 0.65;
          h.armR.elbow.rotation.x = -0.22 - Math.max(0, -s) * 0.22;
        }
      }
    }

    // Animate trotting / running dog or cat!
    if (pb.dog) {
      const isStrayAnimal = pb.type === 'stray_dog' || pb.type === 'stray_cat';
      const pace = isStrayAnimal ? (pb.dog.isCat ? 18 : 16) : 13;
      const ds = Math.sin(pb.anim * pace);
      const baseY = pb.dog.baseY || 0.30;
      const bounce = isStrayAnimal ? (pb.dog.isCat ? 0.065 : 0.060) : 0.045;
      pb.dog.body.position.y = baseY + Math.abs(ds) * bounce;
      pb.dog.body.rotation.x = isStrayAnimal ? Math.cos(pb.anim * pace) * 0.14 : 0;
      pb.dog.tail.rotation.z = Math.sin(pb.anim * (pb.dog.isCat ? 10 : 20)) * (pb.dog.isCat ? 0.34 : 0.55);
      const stride = isStrayAnimal ? 0.92 : 0.70;
      if (pb.dog.isCat) {
        // Lithe bounding feline gallop: front legs paired, back legs paired!
        pb.dog.legs[0].rotation.x =  ds * stride;
        pb.dog.legs[1].rotation.x =  ds * stride * 0.92;
        pb.dog.legs[2].rotation.x = -ds * stride;
        pb.dog.legs[3].rotation.x = -ds * stride * 0.92;
      } else {
        pb.dog.legs[0].rotation.x =  ds * stride;
        pb.dog.legs[1].rotation.x = -ds * stride;
        pb.dog.legs[2].rotation.x = -ds * stride;
        pb.dog.legs[3].rotation.x =  ds * stride;
      }
    }

    // Curious glance toward the drunken brawl as they pass by!
    const nearFight = Math.abs(pb.x - fightMidX) < 4.5;
    for (const head of pb.heads) {
      const lookYaw = nearFight ? (pb.laneSign < 0 ? -0.75 * pb.dir : 0.75 * pb.dir) : 0;
      head.rotation.y += (lookYaw - head.rotation.y) * (1 - Math.exp(-dt * 5));
      if (pb.type === 'grandma' && nearFight) {
        // Grandma disapprovingly shakes her head at the drunken fighters!
        head.rotation.z = Math.sin(pb.anim * 5.5) * 0.14;
      }
    }

    // Occasional charming ambient cue when passing right near the fight
    if (!pb.soundPlayed && gameMode === 'fight' && Math.abs(pb.x - fightMidX) < 2.4) {
      pb.soundPlayed = true;
      if (pb.type === 'scooter_kid' && Math.random() < 0.75) sfx.scooterBell();
      else if (pb.type === 'wolt_courier' && Math.random() < 0.65) sfx.woltHorn();
      else if ((pb.type === 'couple_dog' || pb.type === 'stray_dog') && Math.random() < 0.80) sfx.dogBark();
      else if (pb.type === 'stray_cat' && Math.random() < 0.75) sfx.catMeow();
    }
  }

  // Despawn passersby once they exit far off-screen
  for (const pb of passersby) {
    if (pb.x < -15.5 || pb.x > 15.5) crowdGroup.remove(pb.root);
  }
  passersby = passersby.filter(pb => pb.x >= -15.5 && pb.x <= 15.5);
}

let gameMode = 'title'; // 'title'|'intro'|'fight'|'roundEnd'|'matchEnd'|'pause'
let roundNum = 1;
let roundTimer = ROUND_TIME;
let phaseT = 0;
let hitstopT = 0;
let timeScale = 1;
let slowMoT = 0;
let shakeT = 0, shakeAmt = 0;
let flashAlpha = 0;
let clock = 0;
let isTouchDevice = window.matchMedia('(pointer: coarse)').matches;

// ---------- 2-Player Online Multiplayer via Shareable Link (WebRTC P2P / PeerJS) ----------
let netRole = 'offline'; // 'offline' | 'host' | 'guest'
let netConnected = false;
let netRoomCode = '';
let netStatusMsg = '';
let netStatusKind = 'wait'; // 'wait' | 'ok' | 'err'
let peer = null;
let netConn = null;
let netSendAcc = 0;
let netInputAcc = 0;
let netLastSentBtns = '';
const remoteP2 = { left: false, right: false, up: false, down: false, punchQueued: false, kickQueued: false, headQueued: false, drinkQueued: false };
let remoteP2PrevUp = false;

const NET_PEER_PREFIX = 'pobaram-2p-';
const NET_PEER_OPTS = {
  debug: 0,
  config: {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ]
  }
};

function genRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 5; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

function getInviteUrl(code) {
  if (hasTelegramDeepLink()) return telegramInviteUrl(code); // opens the game right inside Telegram
  return `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(code)}`;
}

function netSend(msg) {
  if (!netConn || !netConn.open) return;
  try { netConn.send(msg); } catch (e) {}
}

function netEmit(ev, d = {}) {
  if (netRole !== 'host' || !netConnected) return;
  netSend({ t: 'ev', ev, d });
}

function broadcastLobbyConfig() {
  if (netRole !== 'host' || !netConnected) return;
  netSend({ t: 'cfg', p1: selectedP1, p2: selectedP2, loc: selectedLocation });
}

function spawnCryptoBellyFx(bx) {
  spawnFatalityRing(bx, 0.08, 0, 0xffca3a, 4.4, true, 0.48);
  spawnFatalityRing(bx, 1.05, 0.1, 0xffe680, 3.2, false, 0.36);
  spawnDustPuff(bx, 0, 12, 2.8);
  shakeAmt = Math.max(shakeAmt, 0.55);
  shakeT = Math.max(shakeT, 0.48);
  for (let c = 0; c < 14; c++) {
    const m = new THREE.Mesh(CYL16, stdMat(0xffd24c, { rough: 0.22, metal: 0.5, emissive: 0xc28a12, emissiveIntensity: 0.65 }));
    m.scale.set(0.14, 0.03, 0.14);
    m.position.set(bx, 1.15, 0);
    fxGroup.add(m);
    const a = Math.random() * Math.PI * 2;
    particles.push({
      kind: 'bone', mesh: m,
      vx: Math.cos(a) * (2.5 + Math.random() * 5.0),
      vy: 4.5 + Math.random() * 5.0,
      vz: Math.sin(a) * (2.0 + Math.random() * 3.5),
      grav: 18, t: 1.05, maxT: 1.05, baseScale: 1.0, bounces: 0
    });
  }
}

function packF(f) {
  return {
    x: +f.x.toFixed(3), y: +f.y.toFixed(3),
    vx: +f.vx.toFixed(2), vy: +f.vy.toFixed(2),
    fc: f.facing, hp: f.hp, mhp: f.maxHp, w: f.wins,
    st: f.state, mv: f.move, mt: +f.moveT.toFixed(3),
    cr: f.crouching ? 1 : 0, gr: f.grounded ? 1 : 0, bl: f.blocking ? 1 : 0,
    sl: f.shotsLeft, dt: +f.drinkT.toFixed(3), ct: +f.courageT.toFixed(2),
    tt: +f.talkT.toFixed(2), sn: +f.stunT.toFixed(2), hz: f.hitZone,
    ck: f.comboTaken, cd: +f.comboDisplayT.toFixed(2),
    jp: +f.jumpPrepT.toFixed(3), lt: +f.landT.toFixed(3), as: +f.airSpin.toFixed(2),
    wa: +f.walkAnim.toFixed(3), la: +f.leanAngle.toFixed(3), ta: +f.tieAngle.toFixed(3),
    lb: f.stateLabel,
    gd: Math.round(f.guard), cn: f.comboNameT > 0 ? f.comboName : '', cnt: +f.comboNameT.toFixed(2)
  };
}

function unpackF(f, s) {
  if (!f || !s) return;
  const prevShots = f.shotsLeft;
  const prevState = f.state;
  f._netX = s.x;
  f._netY = s.y;
  f._hasNet = true;
  if (Math.abs(f.x - s.x) > 1.8 || Math.abs(f.y - s.y) > 1.5) {
    f.x = s.x;
    f.y = s.y;
  }
  f.vx = s.vx; f.vy = s.vy; f.facing = s.fc;
  f.hp = s.hp; f.maxHp = s.mhp; f.wins = s.w;
  f.state = s.st; f.move = s.mv; f.moveT = s.mt;
  f.crouching = !!s.cr; f.grounded = !!s.gr; f.blocking = !!s.bl;
  f.shotsLeft = s.sl; f.drinkT = s.dt; f.courageT = s.ct;
  f.talkT = s.tt; f.stunT = s.sn; f.hitZone = s.hz;
  f.comboTaken = s.ck; f.comboDisplayT = s.cd;
  f.jumpPrepT = s.jp; f.landT = s.lt; f.airSpin = s.as;
  f.walkAnim = s.wa; f.leanAngle = s.la; f.tieAngle = s.ta;
  f.stateLabel = s.lb || '';
  f.guard = s.gd != null ? s.gd : GUARD_MAX;
  f.comboName = s.cn || ''; f.comboNameT = s.cnt || 0;
  if (f.mesh && f.mesh.userData) {
    if (f.mesh.userData.stars) f.mesh.userData.stars.visible = (f.state === 'ko');
    if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = (f.state === 'drink');
    if (prevState === 'attack' && f.state !== 'attack') {
      if (f.mesh.userData.glasses) f.mesh.userData.glasses.visible = true;
      if (f.mesh.userData.bouquet) f.mesh.userData.bouquet.visible = true;
      if (f.mesh.userData.belly) f.mesh.userData.belly.scale.set(0.52, 0.42, 0.38);
    }
  }
  if (prevShots !== f.shotsLeft) updateShotButtons();
}

function sendNetState() {
  if (netRole !== 'host' || !netConnected) return;
  netSend({
    t: 'st', gm: gameMode, rn: roundNum, rt: +roundTimer.toFixed(2),
    ts: +timeScale.toFixed(2), sm: +slowMoT.toFixed(2),
    p1: netEnc.encode('p1', packF(p1)), p2: netEnc.encode('p2', packF(p2))
  });
  netEnc.tick();
}

function sendGuestInput(force = false) {
  if (netRole !== 'guest' || !netConnected) return;
  const pkt = {
    t: 'inp',
    l: input.left ? 1 : 0,
    r: input.right ? 1 : 0,
    u: input.up ? 1 : 0,
    d: input.down ? 1 : 0,
    pq: input.punchQueued ? 1 : 0,
    kq: input.kickQueued ? 1 : 0,
    hq: input.headQueued ? 1 : 0,
    dq: input.drinkQueued ? 1 : 0
  };
  const sig = `${pkt.l}${pkt.r}${pkt.u}${pkt.d}`;
  if (!force && !pkt.pq && !pkt.kq && !pkt.hq && !pkt.dq && sig === netLastSentBtns && netInputAcc < 0.08) return;
  netLastSentBtns = sig;
  netInputAcc = 0;
  input.punchQueued = false;
  input.kickQueued = false;
  input.headQueued = false;
  input.drinkQueued = false;
  netSend(pkt);
}

function consumeRemoteP2Ctrl() {
  const jumpEdge = remoteP2.up && !remoteP2PrevUp;
  remoteP2PrevUp = remoteP2.up;
  const ctrl = {
    left: remoteP2.left,
    right: remoteP2.right,
    up: jumpEdge,
    upHeld: remoteP2.up,
    down: remoteP2.down,
    punch: remoteP2.punchQueued,
    kick: remoteP2.kickQueued,
    head: remoteP2.headQueued,
    drink: remoteP2.drinkQueued
  };
  remoteP2.punchQueued = false;
  remoteP2.kickQueued = false;
  remoteP2.headQueued = false;
  remoteP2.drinkQueued = false;
  return ctrl;
}


// ---------- Voice chat UI (logic lives in ./net/voice.js) ----------
let lastVoiceError = '';
let voiceCallFailed = false;

function updateVoiceUi(vs = getVoiceState()) {
  const btn = $('btnVoice');
  const nb = $('btnNetVoice');
  if (!btn || !nb) return;
  const show = netRole !== 'offline' && netConnected;
  setChatEnabled(show);
  $('mxVoiceRows').classList.toggle('hidden', !show);
  btn.classList.toggle('hidden', !show);
  nb.classList.toggle('hidden', !show);
  let label, title;
  if (vs.requesting) { label = '🎙 ДОСТУП К МИКРОФОНУ...'; title = 'Ждём разрешение на микрофон'; }
  else if (vs.error && !vs.hasMic) { label = '⚠️ НЕТ МИКРОФОНА'; title = vs.error; }
  else if (!vs.hasMic) { label = '🎙 ВКЛЮЧИТЬ ГОЛОС'; title = 'Включить микрофон (T)'; }
  else if (vs.micOn) { label = '🎙 МИКРОФОН ВКЛ'; title = 'Выключить микрофон (T)'; }
  else { label = '🔇 МИКРОФОН ВЫКЛ'; title = 'Включить микрофон (T)'; }
  if (voiceCallFailed && !vs.requesting) { label = '⚠️ ГОЛОС НЕ СОЕДИНИЛСЯ'; title = '⚠️ ГОЛОС НЕ СОЕДИНИЛСЯ — проверь сеть или переподключитесь'; }
  if (vs.remoteSpeaking) title += ' · друг говорит';
  btn.textContent = vs.hasMic && !vs.micOn ? '🔇' : '🎙';
  btn.title = title;
  btn.classList.toggle('active', vs.hasMic && vs.micOn);
  btn.classList.toggle('muted-btn', !vs.hasMic || !vs.micOn);
  btn.classList.toggle('speaking', vs.remoteSpeaking);
  nb.textContent = label;
  nb.title = title;
  nb.classList.toggle('speaking', vs.remoteSpeaking);
  if (vs.error && vs.error !== lastVoiceError && gameMode !== 'title') showBanner('НЕТ МИКРОФОНА', vs.error, 2.0);
  lastVoiceError = vs.error;
}

// Netplay state compression (see ./net/statecodec.js)
const netEnc = createStateEncoder();
const netDec = createStateDecoder();

setupChat({
  send: text => {
    if (netRole === 'offline' || !netConnected) return false;
    netSend({ t: 'chat', m: text });
    return true;
  },
  onOpenChange: isOpen => {
    if (!isOpen) return;
    // keys pressed before opening would otherwise stay "held" while typing
    input.left = input.right = input.up = input.down = false;
    if (netRole === 'guest') sendGuestInput(true);
  },
  onIncoming: () => { try { sfx.uiClick(); } catch (e) {} }
});

setupVoice({
  getRole: () => netRole,
  isConnected: () => netConnected,
  getRemoteId: () => (netConn && netConn.peer) || null,
  onChange: vs => updateVoiceUi(vs),
  onRemoteSpeaking: talking => { voiceChatTalking = talking; syncAudioGains(); },
  onLocalSpeaking: talking => { localTalking = talking; syncAudioGains(); }
});

function updateNetUi() {
  updateVoiceUi();
  const bar = $('netBar');
  const dot = $('netDot');
  const st = $('netStatus');
  const linkWrap = $('netLinkWrap');
  const linkInp = $('netLinkInput');
  const coopBtn = $('btnCoop');
  const tabP1 = $('tabP1');
  const tabP2 = $('tabP2');
  const btnRand = $('btnRand');
  const startBtn = $('btnStartFight');
  const netTag = $('hNetTag');
  const locBtns = [$('locBirja'), $('locBuro'), $('locPoddon'), $('locSoda')];

  if (netRole === 'offline') {
    bar.classList.add('hidden');
    coopBtn.classList.remove('active-coop');
    coopBtn.textContent = '👥 С ДРУГОМ';
    tabP1.textContent = 'ТВОЙ БОЕЦ (P1)';
    tabP2.textContent = 'СОПЕРНИК (P2)';
    tabP1.disabled = false;
    tabP2.disabled = false;
    btnRand.disabled = false;
    locBtns.forEach(b => { b.disabled = false; });
    startBtn.disabled = false;
    startBtn.textContent = 'В БОЙ!';
    netTag.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  dot.className = netStatusKind === 'ok' ? 'ok' : (netStatusKind === 'err' ? 'err' : '');
  st.textContent = netStatusMsg;
  coopBtn.classList.add('active-coop');

  if (netRole === 'host') {
    coopBtn.textContent = netConnected ? '🟢 ДРУГ В КОМНАТЕ' : '⏳ КОМНАТА ' + netRoomCode;
    linkWrap.classList.toggle('hidden', !netRoomCode);
    if (netRoomCode && linkInp) linkInp.value = getInviteUrl(netRoomCode);
    tabP1.textContent = 'ТЫ (P1)';
    tabP2.textContent = netConnected ? 'ДРУГ (P2)' : 'СОПЕРНИК (P2)';
    tabP1.disabled = false;
    tabP2.disabled = netConnected;
    if (netConnected && pickingSlot === 2) pickingSlot = 1;
    btnRand.disabled = false;
    locBtns.forEach(b => { b.disabled = false; });
    startBtn.disabled = !netConnected;
    startBtn.textContent = netConnected ? 'В БОЙ С ДРУГОМ!' : '⏳ ЖДЁМ ДРУГА...';
    netTag.classList.toggle('hidden', !netConnected);
    netTag.textContent = '🟢 2P · ТЫ P1';
  } else {
    coopBtn.textContent = netConnected ? '🟢 ТЫ: ИГРОК P2' : (netStatusKind === 'err' ? '🔴 НЕТ СВЯЗИ' : '⏳ ПОДКЛЮЧЕНИЕ...');
    linkWrap.classList.add('hidden');
    pickingSlot = 2;
    tabP1.textContent = 'ХОСТ (P1)';
    tabP2.textContent = 'ТВОЙ БОЕЦ (P2)';
    tabP1.disabled = true;
    tabP2.disabled = false;
    btnRand.disabled = true;
    locBtns.forEach(b => { b.disabled = true; });
    startBtn.disabled = true;
    startBtn.textContent = netConnected ? '⏳ ЖДЁМ СТАРТ ХОСТА...' : (netStatusKind === 'err' ? '❌ НЕТ СВЯЗИ' : '⏳ ПОДКЛЮЧЕНИЕ...');
    netTag.classList.toggle('hidden', !netConnected);
    netTag.textContent = '🟢 2P · ТЫ P2';
  }
}

function destroyNet() {
  if (netConn) {
    try { netConn.close(); } catch (e) {}
    netConn = null;
  }
  if (peer) {
    try { peer.destroy(); } catch (e) {}
    peer = null;
  }
  netConnected = false;
  remoteP2.left = remoteP2.right = remoteP2.up = remoteP2.down = false;
  remoteP2.punchQueued = remoteP2.kickQueued = remoteP2.headQueued = remoteP2.drinkQueued = false;
  remoteP2PrevUp = false;
}

function leaveOnlineRoom(cleanUrl = true) {
  const wasPlaying = gameMode !== 'title';
  stopVoiceChat();
  destroyNet();
  netRole = 'offline';
  netRoomCode = '';
  netStatusMsg = '';
  netStatusKind = 'wait';
  pickingSlot = 1;
  if (cleanUrl && window.location.search.includes('room=')) {
    try {
      const u = new URL(window.location.href);
      u.searchParams.delete('room');
      window.history.replaceState({}, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  updateNetUi();
  if (wasPlaying) openCharacterSelect(true);
  else renderRoster();
}

function onNetDisconnect() {
  if (!netConnected && !netConn) return;
  netConnected = false;
  netConn = null;
  voiceOnDisconnected();
  remoteP2.left = remoteP2.right = remoteP2.up = remoteP2.down = false;
  remoteP2.punchQueued = remoteP2.kickQueued = remoteP2.headQueued = remoteP2.drinkQueued = false;
  remoteP2PrevUp = false;
  if (netRole === 'host') {
    netStatusKind = 'wait';
    netStatusMsg = 'Друг отключился. Отправь ссылку снова или выйди в соло:';
    if (gameMode !== 'title') {
      openCharacterSelect(true);
      showBanner('ДРУГ ОТКЛЮЧИЛСЯ', 'Комната ещё открыта', 2.0);
    }
  } else if (netRole === 'guest') {
    netStatusKind = 'err';
    netStatusMsg = 'Связь с хостом прервалась. Нажми «Выйти» или обнови ссылку.';
    if (gameMode !== 'title') {
      openCharacterSelect(true);
      showBanner('СВЯЗЬ ПОТЕРЯНА', 'Хост вышел из комнаты', 2.0);
    }
  }
  updateNetUi();
  renderRoster();
}

function handleNetEvent(ev, d = {}) {
  if (ev === 'startMatch') {
    if (d.p1 && d.p1 !== selectedP1) { selectedP1 = d.p1; setFighterChar(p1, selectedP1); }
    if (d.p2 && d.p2 !== selectedP2) { selectedP2 = d.p2; setFighterChar(p2, selectedP2); }
    if (d.loc && d.loc !== selectedLocation) setLocation(d.loc);
    startMatchFromSelect(true);
  } else if (ev === 'openSelect') {
    openCharacterSelect(true);
  } else if (ev === 'resetRound') {
    if (d.full) {
      roundNum = 1; p1.wins = 0; p2.wins = 0;
      p1.shotsLeft = 2; p2.shotsLeft = 2;
    } else if (d.rn) {
      roundNum = d.rn;
    }
    clearBloodDecals();
    clearSpecialFx();
    stopVoice();
    lastKOByFatality = false;
    for (const [f, sx, face] of [[p1, -2.2, 1], [p2, 2.2, -1]]) {
      f.x = sx; f.y = 0; f._netX = sx; f._netY = 0; f.facing = face;
      f.hp = f.maxHp; f.state = 'idle'; f.move = null; f.moveT = 0;
      f.crouching = false; f.grounded = true; f.blocking = false;
      f.courageT = 0; f.talkT = 0; f.comboTaken = 0; f.comboDisplayT = 0;
      f.mesh.userData.stars.visible = false;
      if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = false;
    }
    roundTimer = ROUND_TIME;
    timeScale = 1; slowMoT = 0; hitstopT = 0;
    gameMode = 'intro';
    setOverlay('play');
    if (d.full) setMusicMode('fight', true);
    showBanner(d.main || `РАУНД ${roundNum}`, d.sub || '', 1.15);
    sfx.round();
    updateShotButtons();
    updateFightHud(true);
  } else if (ev === 'banner') {
    showBanner(d.main || '', d.sub || '', d.hold ?? 1.4);
  } else if (ev === 'hideBanner') {
    hideBanner();
  } else if (ev === 'bell') {
    sfx.bell();
  } else if (ev === 'overlay') {
    if (typeof d.p1w === 'number') p1.wins = d.p1w;
    if (typeof d.p2w === 'number') p2.wins = d.p2w;
    gameMode = d.mode === 'play' ? 'fight' : d.mode;
    if (d.mode === 'matchEnd') hideBanner();
    setOverlay(d.mode);
    updateFightHud(true);
  } else if (ev === 'whoosh') {
    sfx.whoosh(!!d.kick, d.charId || '');
    if (d.effort) sfx.attackEffort(d.pitch || 130, !!d.heavyEffort);
  } else if (ev === 'headMiss') {
    sfx.painGrunt(d.pitch || 130, false, 'head', false);
  } else if (ev === 'block') {
    spawnHitEffects({ x: d.x, y: d.y, dir: d.dir, blocked: true, guardBreak: !!d.gb });
    if (d.parry) sfx.parry(); else sfx.block(!!d.gb);
    if (!d.gb) {
      hitstopT = 0.04;
      shakeAmt = Math.max(shakeAmt, 0.08);
      shakeT = Math.max(shakeT, 0.10);
    }
  } else if (ev === 'hitFx') {
    if (d.fx) spawnHitEffects(d.fx);
    if (d.ko) {
      timeScale = d.fat ? 0.20 : 0.22;
      slowMoT = d.fat ? 1.55 : 1.35;
      flashAlpha = d.fat ? 0.55 : 0.48;
      shakeAmt = d.fat ? 0.55 : 0.45;
      shakeT = d.fat ? 0.60 : 0.52;
      sfx.ko(d.defPitch || 130);
    } else {
      hitstopT = d.hitstop || 0.05;
      shakeAmt = Math.max(shakeAmt, d.shake || 0.15);
      shakeT = Math.max(shakeT, d.shakeT || 0.18);
      sfx.hit(!!d.heavy, d.atkId || '', !!d.crunch);
      if (d.head) sfx.headCrack();
      sfx.painGrunt(d.defPitch || 130, !!(d.heavy || d.crunch), d.zone || 'head', false);
    }
  } else if (ev === 'speak') {
    const f = d.who === 1 ? p1 : p2;
    speakPhrase(f, d.text, { priority: d.prio || 2, urgent: !!d.urgent, fromNet: true });
  } else if (ev === 'jump') {
    const f = d.who === 1 ? p1 : p2;
    spawnDustPuff(d.x, 0, 5, 1.4);
    sfx.jump(f.def.voicePitch);
  } else if (ev === 'land') {
    const f = d.who === 1 ? p1 : p2;
    spawnDustPuff(d.x, 0, d.heavy ? 7 : 4, d.heavy ? 1.8 : 1.2);
    if (d.thud) sfx.bodyThud(f.def.voicePitch);
    else sfx.land(f.def.voicePitch, !!d.heavy);
  } else if (ev === 'koBounce') {
    const f = d.who === 1 ? p1 : p2;
    sfx.bodyThud(f.def.voicePitch);
    spawnDustPuff(d.x, 0, 9, 2.2);
    spawnBloodDecal(d.x, 0, 1.05);
    shakeAmt = Math.max(shakeAmt, 0.22);
    shakeT = Math.max(shakeT, 0.22);
  } else if (ev === 'drink') {
    const f = d.who === 1 ? p1 : p2;
    if (d.stage === 'start') {
      if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = true;
      sfx.gulp();
    } else if (d.stage === 'heal') {
      sfx.healChime();
      spawnFatalityRing(f.x, 0.10, 0, 0x3dff9e, 2.9, true, 0.44);
      spawnSparkBurst(f.x, 1.25 * f.def.scaleY, 0, 0x5effb2, 16, 4.8, -3.5);
    } else if (d.stage === 'burp') {
      sfx.burp(f.def ? f.def.voicePitch : 130);
      spawnDustPuff(f.x + f.facing * 0.48, 0.12, 7, 1.8);
      shakeAmt = Math.max(shakeAmt, 0.16);
      shakeT = Math.max(shakeT, 0.25);
    } else if (d.stage === 'end') {
      if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = false;
    }
  } else if (ev === 'fatStart') {
    const f = d.who === 1 ? p1 : p2;
    const fat = (d.move && FATALITY_BY_MOVE[d.move]) || FATALITIES[f.def.id] || FATALITIES.itguy;
    const mv = MOVES[fat.move];
    fatalityDur = mv.startup + mv.active + mv.recovery + 0.25;
    fatalityT = fatalityDur;
    fatalityElapsed = 0;
    fatalityActor = f;
    fatalityMove = fat.move;
    const vig = $('fatalityVignette');
    if (vig) vig.classList.add('show');
    hitstopT = 0.08;
    flashAlpha = 0.36;
    shakeAmt = Math.max(shakeAmt, 0.22);
    shakeT = Math.max(shakeT, 0.25);
    spawnFatalityRing(f.x, 0.06, 0, fat.color, 3.0, true, 0.45);
    spawnSparkBurst(f.x, 1.35 * f.def.scaleY, 0, fat.color, 14, 5.2, 6);
    sfx.fatalityStart();
    if (fat.move === 'fat_glamour') sfx.fatalityShriek(f.def.voicePitch);
    else if (fat.move === 'fat_barista') { spawnBaristaRune(f); sfx.fatalitySpirits(); }
  } else if (ev === 'fatFx') {
    const atk = d.who === 1 ? p1 : p2;
    const opp = d.who === 1 ? p2 : p1;
    if (d.kind === 'glamour') {
      spawnFatalityRing(atk.x, 1.25 * atk.def.scaleY, 0, d.st === 2 ? 0xffd23f : 0xff2e7a, 2.4 + d.st * 0.4, true, 0.30);
      spawnSparkBurst(atk.x + atk.facing * 0.7, 1.25, 0, 0xff5c9d, 8, 5.2, 7);
    } else if (d.kind === 'glasses') {
      spawnFatalityGlasses(atk, opp);
    } else if (d.kind === 'bellyLaunch') {
      sfx.fatalityBelly();
      spawnDustPuff(atk.x, 0, 8, 2.2);
    } else if (d.kind === 'bellySmash') {
      spawnCryptoBellyFx(d.x);
    } else if (d.kind === 'spirit') {
      spawnFatalitySpirit(atk, opp, d.st || 0);
    } else if (d.kind === 'bouquet') {
      spawnFatalityBouquet(atk, opp);
    } else if (d.kind === 'fart') {
      spawnFatalityFart(atk, opp);
    } else if (d.kind === 'quake') {
      spawnEarthquake(atk);
    } else if (d.kind === 'quakeWave') {
      spawnQuakeWave(d.x);
    } else if (d.kind === 'cinema' && d.move) {
      spawnCinemaFatality(d.move, atk, opp);
    }
  }
}

function onNetData(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'chat') { chatReceive(msg.m); return; }
  if (netRole === 'host') {
    if (msg.t === 'inp') {
      remoteP2.left = !!msg.l;
      remoteP2.right = !!msg.r;
      remoteP2.up = !!msg.u;
      remoteP2.down = !!msg.d;
      if (msg.pq) remoteP2.punchQueued = true;
      if (msg.kq) remoteP2.kickQueued = true;
      if (msg.hq) remoteP2.headQueued = true;
      if (msg.dq) remoteP2.drinkQueued = true;
    } else if (msg.t === 'pick' || msg.t === 'hello') {
      if (msg.char && ROSTER.some(c => c.id === msg.char) && gameMode === 'title') {
        selectedP2 = msg.char;
        setFighterChar(p2, selectedP2);
        sfx.charPick(p2.def);
        renderRoster();
      }
      broadcastLobbyConfig();
    }
  } else if (netRole === 'guest') {
    if (msg.t === 'cfg') {
      if (msg.p1 && msg.p1 !== selectedP1 && ROSTER.some(c => c.id === msg.p1)) {
        selectedP1 = msg.p1;
        setFighterChar(p1, selectedP1);
      }
      if (msg.p2 && msg.p2 !== selectedP2 && ROSTER.some(c => c.id === msg.p2)) {
        selectedP2 = msg.p2;
        setFighterChar(p2, selectedP2);
      }
      if (msg.loc && msg.loc !== selectedLocation) setLocation(msg.loc);
      renderRoster();
    } else if (msg.t === 'st') {
      if (msg.gm && gameMode !== 'title') gameMode = msg.gm;
      if (typeof msg.rn === 'number') roundNum = msg.rn;
      if (typeof msg.rt === 'number') roundTimer = msg.rt;
      if (typeof msg.ts === 'number') timeScale = msg.ts;
      if (typeof msg.sm === 'number') slowMoT = msg.sm;
      unpackF(p1, netDec.decode('p1', msg.p1));
      unpackF(p2, netDec.decode('p2', msg.p2));
    } else if (msg.t === 'ev') {
      handleNetEvent(msg.ev, msg.d);
    }
  }
}

function createOnlineRoom(retry = 0) {
  destroyNet();
  netRole = 'host';
  netConnected = false;
  pickingSlot = 1;
  if (typeof window.Peer !== 'function') {
    netRoomCode = '';
    netStatusKind = 'err';
    netStatusMsg = 'Не удалось загрузить P2P-библиотеку (PeerJS). Проверьте интернет.';
    updateNetUi();
    return;
  }
  netRoomCode = genRoomCode();
  netStatusKind = 'wait';
  netStatusMsg = 'Создаём комнату...';
  updateNetUi();
  renderRoster();

  const p = new window.Peer(NET_PEER_PREFIX + netRoomCode, NET_PEER_OPTS);
  peer = p;
  attachVoicePeer(p);
  p.on('open', () => {
    if (peer !== p) return;
    netStatusKind = 'wait';
    netStatusMsg = 'Отправь ссылку другу — он будет играть за P2:';
    updateNetUi();
  });
  p.on('connection', conn => {
    if (peer !== p) { try { conn.close(); } catch (e) {} return; }
    if (netConn && netConn.open) { try { conn.close(); } catch (e) {} return; }
    netConn = conn;
    conn.on('open', () => {
      if (netConn !== conn) return;
      netConnected = true;
      netStatusKind = 'ok';
      netStatusMsg = 'Друг (P2) подключился! Выбирайте бойцов и жмите «В БОЙ С ДРУГОМ!»';
      netEnc.reset();
      voiceOnConnected();
      sfx.bell();
      broadcastLobbyConfig();
      updateNetUi();
      renderRoster();
    });
    conn.on('data', onNetData);
    conn.on('close', onNetDisconnect);
    conn.on('error', onNetDisconnect);
  });
  p.on('error', err => {
    if (peer !== p) return;
    if (err && err.type === 'unavailable-id' && retry < 2) {
      createOnlineRoom(retry + 1);
      return;
    }
    netStatusKind = 'err';
    netStatusMsg = 'Ошибка P2P-соединения. Попробуй снова или играй против бота.';
    updateNetUi();
  });
}

function joinOnlineRoom(rawCode) {
  const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (!code) return;
  destroyNet();
  netRole = 'guest';
  netConnected = false;
  netRoomCode = code;
  pickingSlot = 2;
  if (typeof window.Peer !== 'function') {
    netStatusKind = 'err';
    netStatusMsg = 'Не удалось загрузить P2P-библиотеку (PeerJS). Проверьте интернет.';
    updateNetUi();
    return;
  }
  netStatusKind = 'wait';
  netStatusMsg = `Подключаемся к комнате ${code}...`;
  updateNetUi();
  renderRoster();

  const p = new window.Peer(NET_PEER_OPTS);
  peer = p;
  attachVoicePeer(p);
  p.on('open', () => {
    if (peer !== p) return;
    const conn = p.connect(NET_PEER_PREFIX + code, { reliable: true });
    netConn = conn;
    conn.on('open', () => {
      if (netConn !== conn) return;
      netConnected = true;
      netStatusKind = 'ok';
      netStatusMsg = 'Подключено! Ты играешь за P2 — выбери бойца и жди старт хоста.';
      sfx.bell();
      netSend({ t: 'hello', char: selectedP2 });
      netDec.reset();
      voiceOnConnected();
      updateNetUi();
      renderRoster();
    });
    conn.on('data', onNetData);
    conn.on('close', onNetDisconnect);
    conn.on('error', onNetDisconnect);
  });
  p.on('error', err => {
    if (peer !== p) return;
    netStatusKind = 'err';
    netStatusMsg = (err && err.type === 'peer-unavailable')
      ? `Комната ${code} не найдена или хост уже закрыл её.`
      : 'Не удалось подключиться к комнате. Проверь ссылку или сеть.';
    updateNetUi();
  });
}

async function copyInviteLink() {
  const inp = $('netLinkInput');
  const btn = $('btnCopyLink');
  if (!inp || !inp.value) return;
  // Inside Telegram: open the native "send to chat" sheet instead of the clipboard
  if (isTelegram && shareToTelegram(inp.value, `Го драться в «По барам»! Комната ${netRoomCode}`)) { sfx.uiClick(); return; }
  let ok = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await Promise.race([
        navigator.clipboard.writeText(inp.value).then(() => { ok = true; }),
        new Promise(res => setTimeout(res, 350))
      ]);
    }
  } catch (e) {}
  if (!ok) {
    try {
      inp.focus();
      inp.select();
      ok = document.execCommand('copy');
    } catch (e) {}
  }
  sfx.uiClick();
  btn.textContent = ok ? '✅ СКОПИРОВАНО!' : '📋 ВЫДЕЛЕНО';
  clearTimeout(copyInviteLink._t);
  copyInviteLink._t = setTimeout(() => { btn.textContent = '📋 КОПИРОВАТЬ'; }, 1800);
}

const input = { left: false, right: false, up: false, down: false, punchQueued: false, kickQueued: false, headQueued: false, drinkQueued: false };
let prevUp = false;

function updateShotButtons() {
  const myFighter = netRole === 'guest' ? p2 : p1;
  const left = myFighter ? myFighter.shotsLeft : 0;
  const hudBtn = $('hudShotBtn');
  const touchBtn = $('bShot');
  const hudCnt = $('hudShotCnt');
  const touchCnt = $('bShotCnt');
  if (hudCnt) hudCnt.textContent = `×${left}`;
  if (touchCnt) touchCnt.textContent = `×${left}`;
  const gone = left <= 0;
  if (hudBtn) {
    hudBtn.classList.toggle('gone', gone);
    hudBtn.classList.toggle('hidden-hud', gameMode === 'title');
  }
  if (touchBtn) {
    touchBtn.classList.toggle('gone', gone);
  }
}

function showBanner(main, sub = '', hold = 1.4) {
  $('bannerMain').textContent = main;
  $('bannerSub').textContent = sub;
  $('banner').classList.add('show');
  if (hold > 0) {
    clearTimeout(showBanner._t);
    showBanner._t = setTimeout(() => $('banner').classList.remove('show'), hold * 1000);
  }
}
function hideBanner() {
  clearTimeout(showBanner._t);
  $('banner').classList.remove('show');
}

function setFighterTag(f, text, dur = 1.0) {
  f.stateLabel = text;
  f.labelT = dur;
}

function resetRound(fullMatch = false) {
  if (fullMatch) {
    roundNum = 1; p1.wins = 0; p2.wins = 0;
    p1.shotsLeft = 2; p2.shotsLeft = (netRole !== 'offline') ? 2 : 0;
  }
  clearBloodDecals();
  clearSpecialFx();
  lastKOByFatality = false;
  for (const [f, sx, face] of [[p1, -2.2, 1], [p2, 2.2, -1]]) {
    f.x = sx; f.y = 0; f.vx = 0; f.vy = 0; f.prevVx = 0; f.facing = face;
    f._netX = sx; f._netY = 0;
    f.maxHp = f.def.maxHp; f.hp = f.def.maxHp;
    f.crouching = false; f.grounded = true; f.blocking = false;
    f.state = 'idle'; f.move = null; f.moveT = 0; f.moveHit = false;
    f.handCombo = 0; f.kickCombo = 0; f.comboWindow = 0; f.queuedAction = null;
    f.dirKickChain = 0; f.dirKickTimer = 0; f.superCooldown = 0; f.fatStage = 0;
    f.drinkT = 0; f.drinkHealed = false; f.drinkBurped = false; f.talkT = 0; f.courageT = 0;
    f.stunT = 0; f.hitZone = 'head'; f.comboTaken = 0; f.comboDisplayT = 0;
    f.jumpPrepT = 0; f.jumpDir = 0; f.landT = 0; f.airSpin = 0; f.koBounced = false;
    f.leanAngle = 0; f.leanVel = 0; f.tieAngle = 0; f.tieVel = 0;
    f.stateLabel = ''; f.labelT = 0;
    f.guard = GUARD_MAX; f.guardRegenT = 0; f.blockHeldT = 0; f.blockStunT = 0; f.recoveryBonus = 0;
    f.chain = []; f.comboMult = 1; f.comboName = ''; f.comboNameT = 0;
    f.airHits = 0; f.juggleOut = false; f.downAgo = 9;
    f.mesh.userData.stars.visible = false;
    if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = false;
  }
  stopVoice();
  roundTimer = ROUND_TIME;
  timeScale = 1; slowMoT = 0; hitstopT = 0;
  gameMode = 'intro';
  phaseT = 1.55;
  const locObj = LOCATIONS.find(l => l.id === selectedLocation) || LOCATIONS[0];
  const rMain = `РАУНД ${roundNum} · ${locObj.name}`;
  const rSub = `${p1.def.name} VS ${p2.def.name}`;
  showBanner(rMain, rSub, 1.15);
  sfx.round();
  updateShotButtons();
  updateFightHud(true);
  netEmit('resetRound', { full: !!fullMatch, rn: roundNum, main: rMain, sub: rSub });
  sendNetState();
}

function startDrink(f, opp) {
  if (f.shotsLeft <= 0) return;
  if (f.state === 'hit' || f.state === 'ko' || f.state === 'drink' || f.state === 'attack') return;
  f.shotsLeft--;
  updateShotButtons();
  f.state = 'drink';
  f.drinkT = 0;
  f.drinkHealed = false;
  f.drinkBurped = false;
  f.crouching = false;
  f.jumpPrepT = 0;
  f.handCombo = 0;
  f.kickCombo = 0;
  f.dirKickChain = 0;
  f.queuedAction = null;
  if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = true;
  setFighterTag(f, '🥃 ПЬЁТ ВОДКУ...', 1.1);
  sfx.gulp();
  netEmit('drink', { stage: 'start', who: f.id });
}

function startFatality(f, opp, forcedMove = null) {
  const fat = (forcedMove && FATALITY_BY_MOVE[forcedMove]) || pickNextFatality(f);
  const mv = MOVES[fat.move];
  f.facing = opp.x >= f.x ? 1 : -1;
  f.state = 'attack';
  f.move = fat.move;
  f.moveT = 0;
  f.moveHit = false;
  f.fatStage = 0;
  f.queuedAction = null;
  f.handCombo = 0;
  f.kickCombo = 0;
  f.dirKickChain = 0;
  f.dirKickTimer = 0;
  f.superCooldown = 4.2;
  f.crouching = false;
  f.jumpPrepT = 0;

  // Dramatic Mortal Kombat / Tekken multi-angle cinema camera, spotlight & vignette!
  fatalityDur = mv.startup + mv.active + mv.recovery + 0.25;
  fatalityT = fatalityDur;
  fatalityElapsed = 0;
  fatalityActor = f;
  fatalityMove = fat.move;
  const vig = $('fatalityVignette');
  if (vig) vig.classList.add('show');
  hitstopT = 0.08;
  flashAlpha = 0.36;
  shakeAmt = Math.max(shakeAmt, 0.24);
  shakeT = Math.max(shakeT, 0.28);

  setFighterTag(f, `💀 ${fat.title}`, 2.0);
  speakPhrase(f, pickCharLine(f, f.def.yells, DRUNK_YELLS), { priority: 3, urgent: true });
  spawnFatalityRing(f.x, 0.06, 0, fat.color, 3.0, true, 0.45);
  spawnSparkBurst(f.x, 1.35 * f.def.scaleY, 0, fat.color, 14, 5.2, 6);
  sfx.fatalityStart();

  if (fat.move === 'fat_glamour') {
    sfx.fatalityShriek(f.def.voicePitch);
  } else if (fat.move === 'fat_barista') {
    spawnBaristaRune(f);
    sfx.fatalitySpirits();
  }
  netEmit('fatStart', { who: f.id, move: fat.move });
}

function startAttack(f, opp, kind, ctrl) {
  if (f.state === 'hit' || f.state === 'ko' || f.state === 'drink') return;
  if (f.blockStunT > 0) return; // still recoiling from a blocked hit

  const dist = Math.abs(f.x - opp.x);
  const moveX = (ctrl.right ? 1 : 0) - (ctrl.left ? 1 : 0);
  const fwdHeld = moveX !== 0 && Math.sign(moveX) === f.facing;
  const downHeld = !!ctrl.down;

  if (f.state === 'attack') {
    if (f.move && MOVES[f.move].fatality) return;
    if (f.grounded && f.moveT > MOVES[f.move].startup * 0.72) {
      f.queuedAction = kind;
    }
    return;
  }

  // MK-style Fatality: quarter-circle motion — tap ↓, release, then → + W within the window.
  if (kind === 'kick' && f.grounded && fwdHeld && !downHeld && f.downAgo > 0 &&
      f.downAgo < FATALITY_MOTION_WINDOW && f.superCooldown <= 0) {
    f.chain = [];
    startFatality(f, opp);
    return;
  }

  if (f.comboWindow <= 0) f.chain = [];
  // "Back" is reserved for blocking: holding it only gives the neutral move, never a special one.
  const neutral = !fwdHeld && !downHeld && !f.crouching;
  const combo = (f.grounded && neutral) ? matchCombo(pushChain(f.chain, kind)) : null;

  let moveKey = 'jab';
  if (combo) {
    moveKey = combo.move;
    f.handCombo = 0;
    f.kickCombo = 0;
  } else if (kind === 'hand') {
    f.kickCombo = 0;
    if (!f.grounded) moveKey = 'airpunch';
    else if (downHeld && fwdHeld) { moveKey = 'uppercut'; f.handCombo = 0; }
    else if (downHeld || f.crouching) { moveKey = 'lowpunch'; f.handCombo = 0; }
    else if (fwdHeld) { moveKey = 'hook'; f.handCombo = 0; }
    else if (f.comboWindow > 0 && f.handCombo === 1) { moveKey = 'backfist'; f.handCombo = 2; }
    else if (f.comboWindow > 0 && f.handCombo === 2) { moveKey = 'haymaker'; f.handCombo = 0; }
    else if (dist < 1.24) { moveKey = 'elbow'; f.handCombo = 1; }
    else { moveKey = 'jab'; f.handCombo = 1; }
  } else if (kind === 'kick') {
    f.handCombo = 0;
    if (!f.grounded) moveKey = 'airkick';
    else if (downHeld && fwdHeld) { moveKey = 'sweep'; f.kickCombo = 0; }
    else if (downHeld || f.crouching) { moveKey = 'lowkick'; f.kickCombo = 0; }
    else if (fwdHeld) { moveKey = 'axekick'; f.kickCombo = 0; }
    else if (f.comboWindow > 0 && f.kickCombo === 1) { moveKey = 'roundkick'; f.kickCombo = 2; }
    else if (f.comboWindow > 0 && f.kickCombo === 2) { moveKey = 'spinkick'; f.kickCombo = 0; }
    else if (dist < 1.28) { moveKey = 'knee'; f.kickCombo = 1; }
    else { moveKey = 'frontkick'; f.kickCombo = 1; }
  } else {
    // Head (A): close skull smash, or a running ram with → held
    f.handCombo = 0;
    f.kickCombo = 0;
    moveKey = fwdHeld ? 'headram' : 'headbutt';
  }

  f.chain = combo ? [] : (f.grounded ? pushChain(f.chain, kind) : []);
  f.comboMult = combo ? combo.dmgMult : 1;
  if (combo) {
    f.comboName = combo.name;
    f.comboNameT = 1.6;
    setFighterTag(f, `🔥 ${combo.name}!`, 1.2);
  }

  f.state = 'attack';
  f.move = moveKey;
  f.moveT = 0;
  f.moveHit = false;
  f.queuedAction = null;
  f.recoveryBonus = 0;
  f.atkSeq = (f.atkSeq || 0) + 1;
  f.comboWindow = COMBO_WINDOW;
  const mv = MOVES[moveKey];
  if (f.grounded) f.vx = f.facing * mv.lunge * 2.15 * f.def.speedMult;
  else if (moveKey === 'airkick') f.vx = f.facing * 4.4 * f.def.speedMult;
  f.leanVel += (kind === 'kick' ? -3.4 : (kind === 'head' ? 4.2 : 2.8));
  f.tieVel += (Math.random() - 0.5) * 8 + 4.5;
  const effort = mv.dmg >= 14 || mv.guardBreak || kind === 'head';
  sfx.whoosh(kind === 'kick', f.def ? f.def.id : '');
  if (effort) sfx.attackEffort(f.def.voicePitch, mv.dmg >= 16);
  maybeAttackShout(f, effort);
  netEmit('whoosh', { kick: kind === 'kick', charId: f.def ? f.def.id : '', effort, pitch: f.def.voicePitch, heavyEffort: mv.dmg >= 16 });
}

// A head attack that hits nothing costs HP and leaves the attacker dizzy.
function applyHeadMiss(f, mv) {
  const self = Math.max(1, Math.round((mv.missSelfDmg || 6) * DAMAGE_SCALE));
  f.hp = Math.max(1, f.hp - self);
  f.state = 'hit';
  f.move = null;
  f.queuedAction = null;
  f.stunT = mv.missStun || 0.5;
  f.hitZone = 'head';
  f.chain = [];
  f.handCombo = 0;
  f.kickCombo = 0;
  f.leanVel -= 6;
  f.tieVel += 8;
  setFighterTag(f, `😵 ПРОМАХ ЛБОМ! −${self}`, 1.2);
  sfx.painGrunt(f.def.voicePitch, false, 'head', false);
  updateFightHud(true);
  netEmit('headMiss', { who: f.id, pitch: f.def.voicePitch });
}

function getMoveLabel(atk, mv) {
  if (atk.def.id === 'glamour' && (atk.move === 'backfist' || atk.move === 'haymaker')) return 'ХЛЁСТ СУМОЧКОЙ!';
  if (atk.def.id === 'romantic' && (atk.move === 'backfist' || atk.move === 'haymaker')) return 'БУКЕТОМ ПО ЩАМ!';
  return mv.name.toUpperCase();
}

function resolveHit(atk, def, moveKey) {
  if (def.state === 'drink') return;
  const mv = MOVES[moveKey];
  const dist = Math.abs(atk.x - def.x);
  if (dist > mv.range * atk.def.rangeMult) return;
  if (mv.height === 'high' && !mv.guardBreak && def.crouching && def.grounded) {
    return;
  }
  if (mv.height === 'low' && !def.grounded && def.y > 0.35) return;
  if (mv.height === 'air' && def.y > atk.y + 1.15) return;

  // Juggle limit: once knocked out of a combo the victim can't be hit again until landing
  if (def.juggleOut && !def.grounded) return;

  atk.moveHit = true;

  const isBlocking = (def.blocking || def.blockStunT > 0) && def.grounded &&
    def.state !== 'attack' && def.state !== 'hit' && def.state !== 'drink' && (
    (mv.height === 'low' && def.crouching) ||
    (mv.height !== 'low' && !def.crouching)
  );
  const parried = isBlocking && !mv.fatality && def.blockHeldT > 0 && def.blockHeldT <= PARRY_WINDOW;
  const blocked = isBlocking && !mv.guardBreak;

  const hitX = (atk.x + def.x) * 0.5 + atk.facing * 0.16;
  const zoneY = mv.hitZone === 'low' ? 0.35 : (mv.hitZone === 'body' ? 1.05 : 1.48);
  const hitY = (def.crouching ? zoneY * 0.65 : zoneY * def.def.scaleY) + def.y * 0.65;
  const boosted = atk.courageT > 0;
  const baseDmg = mv.dmg * atk.def.dmgMult;
  const rawDmg = boosted ? baseDmg * 1.25 : baseDmg;
  // Combo damage scaling (−10% per hit already taken, floor 40%) × mixed-string finisher bonus
  const scale = def.state === 'hit' ? comboDamageScale(def.comboTaken) : 1;
  const dmg = Math.max(1, Math.round(rawDmg * scale * (atk.comboMult || 1) * DAMAGE_SCALE));
  const heavy = rawDmg >= 14 || boosted;
  const crunch = !!mv.crunch || boosted;
  const floral = atk.def.id === 'romantic' && mv.kind === 'hand';
  const gold = atk.def.id === 'crypto' && heavy;

  if (parried) {
    // Perfect-timed block: no chip, no guard loss, the attacker is left wide open
    atk.state = 'hit';
    atk.move = null;
    atk.queuedAction = null;
    atk.stunT = PARRY_STUN;
    atk.vx = -atk.facing * 2.6;
    atk.chain = [];
    atk.handCombo = 0;
    atk.kickCombo = 0;
    def.guard = Math.min(GUARD_MAX, def.guard + 12);
    def.blockStunT = 0;
    spawnHitEffects({ x: hitX, y: hitY, dir: atk.facing, blocked: true });
    sfx.parry();
    setFighterTag(def, '✨ ПАРИРОВАНИЕ!', 1.1);
    hitstopT = 0.10;
    shakeAmt = Math.max(shakeAmt, 0.12);
    shakeT = Math.max(shakeT, 0.14);
    netEmit('block', { x: hitX, y: hitY, dir: atk.facing, gb: false, parry: true });
    return;
  }

  if (blocked) {
    const chip = Math.max(1, Math.round(dmg * 0.22));
    def.hp = Math.max(1, def.hp - chip);
    def.vx = atk.facing * mv.kb * 0.65;
    def.guard = Math.max(0, def.guard - guardDamage(mv));
    def.guardRegenT = GUARD_REGEN_DELAY;
    atk.recoveryBonus = blockRecovery(mv);
    if (def.guard <= 0) {
      // Guard crush: the meter is empty, the defender is stunned and open
      def.state = 'hit';
      def.stunT = GUARD_CRUSH_STUN;
      def.guardRegenT = 0; // meter starts refilling during the crush stun
      def.blocking = false;
      def.blockStunT = 0;
      def.vx = atk.facing * mv.kb;
      def.move = null;
      def.queuedAction = null;
      setFighterTag(def, '💥 ЗАЩИТА ПРОБИТА!', 1.4);
      spawnHitEffects({ x: hitX, y: hitY + 0.1, dir: atk.facing, blocked: true, guardBreak: true });
      sfx.block(true);
      hitstopT = 0.09;
      shakeAmt = Math.max(shakeAmt, 0.22);
      shakeT = Math.max(shakeT, 0.24);
      netEmit('block', { x: hitX, y: hitY + 0.1, dir: atk.facing, gb: true });
      updateFightHud(true);
      return;
    }
    def.blockStunT = blockStun(mv);
    spawnHitEffects({ x: hitX, y: hitY, dir: atk.facing, blocked: true });
    sfx.block(false);
    hitstopT = 0.04;
    shakeAmt = Math.max(shakeAmt, 0.08);
    shakeT = Math.max(shakeT, 0.10);
    netEmit('block', { x: hitX, y: hitY, dir: atk.facing, gb: false });
    return;
  }

  if (isBlocking && mv.guardBreak) {
    def.guard = Math.max(0, def.guard - Math.round(guardDamage(mv) * 0.5));
    def.guardRegenT = GUARD_REGEN_DELAY;
    sfx.block(true);
    spawnHitEffects({ x: hitX, y: hitY + 0.1, dir: atk.facing, blocked: true, guardBreak: true });
    netEmit('block', { x: hitX, y: hitY + 0.1, dir: atk.facing, gb: true });
  }

  if (boosted) atk.courageT = 0;

  def.hp = Math.max(0, def.hp - dmg);
  def.vx = atk.facing * mv.kb;
  def.hitZone = mv.hitZone || 'head';
  def.leanVel -= (mv.hitZone === 'body' ? -8.5 : 8.2);
  def.tieVel += 12;
  if (!def.grounded) def.airHits = (def.airHits || 0) + 1;
  if (!def.grounded && def.airHits >= JUGGLE_MAX_AIR_HITS) {
    // Juggle limit reached: the victim is knocked down and out of the combo
    def.juggleOut = true;
    def.vy = Math.min(def.vy, -5.5);
    def.vx = atk.facing * mv.kb * 1.35;
  } else if (mv.launch) {
    def.vy = Math.max(def.vy, mv.launch);
    def.grounded = false;
    def.airSpin = (mv.launch >= 4.5 ? 1 : 0.45) * -atk.facing;
  } else if (mv.slam && !def.grounded) {
    def.vy = -8.5;
  }
  def.chain = [];
  def.blockStunT = 0;
  def.move = null;
  def.queuedAction = null;
  def.handCombo = 0;
  def.kickCombo = 0;
  def.jumpPrepT = 0;

  if (def.state === 'hit') def.comboTaken++;
  else def.comboTaken = 1;
  def.comboDisplayT = 1.15;

  const isKO = def.hp <= 0;
  const fxOpts = {
    x: hitX, y: hitY, dir: atk.facing,
    blocked: false, heavy, crunch,
    bloodLevel: mv.blood || 1,
    floral, gold, ko: isKO, zone: def.hitZone
  };
  spawnHitEffects(fxOpts);

  if (isKO) {
    def.state = 'ko';
    def.stunT = 99;
    def.vy = 5.4;
    def.vx = atk.facing * 6.8;
    def.grounded = false;
    def.koBounced = false;
    def.airSpin = -atk.facing * 1.4;
    def.mesh.userData.stars.visible = true;
    timeScale = 0.22;
    slowMoT = 1.35;
    flashAlpha = 0.48;
    shakeAmt = 0.45;
    shakeT = 0.52;
    sfx.ko(def.def.voicePitch);
    netEmit('hitFx', { fx: fxOpts, ko: true, fat: false, defPitch: def.def.voicePitch });
    endRound(atk);
  } else {
    def.state = 'hit';
    def.stunT = mv.stun;
    hitstopT = heavy ? 0.095 : 0.05;
    shakeAmt = Math.max(shakeAmt, mv.shake);
    shakeT = Math.max(shakeT, heavy ? 0.28 : 0.15);
    sfx.hit(heavy, atk.def ? atk.def.id : '', crunch);
    if (mv.kind === 'head') sfx.headCrack();
    sfx.painGrunt(def.def.voicePitch, heavy || crunch, def.hitZone, false);
    maybePainShout(def, heavy || crunch);
    netEmit('hitFx', {
      fx: fxOpts, ko: false, heavy, crunch, head: mv.kind === 'head',
      atkId: atk.def ? atk.def.id : '', defPitch: def.def.voicePitch, zone: def.hitZone,
      hitstop: hitstopT, shake: mv.shake, shakeT: heavy ? 0.28 : 0.15
    });
  }
}

function endRound(winner) {
  gameMode = 'roundEnd';
  phaseT = 2.6;
  if (winner) {
    winner.wins++;
    if (lastKOByFatality) {
      const fat = (winner.lastFatMove && FATALITY_BY_MOVE[winner.lastFatMove]) || FATALITIES[winner.def.id];
      setFighterTag(winner, `💀 ФАТАЛИТИ!${fat ? ' ' + fat.title : ''}`, 2.4);
      speakPhrase(winner, pickCharLine(winner, winner.def.yells, DRUNK_YELLS), { priority: 4, urgent: true });
    } else {
      const title = netRole !== 'offline'
        ? 'НОКАУТ!'
        : (winner === p1 ? 'НОКАУТ!' : 'УСТАЛ...');
      const sub = winner === p1 ? `${p1.def.name} ЗАБИРАЕТ РАУНД!` : `${p2.def.name} ЗАБИРАЕТ РАУНД!`;
      showBanner(title, sub, 2.4);
      netEmit('banner', { main: title, sub, hold: 2.4 });
    }
  } else {
    const p1Ratio = p1.hp / p1.maxHp;
    const p2Ratio = p2.hp / p2.maxHp;
    if (p1Ratio >= p2Ratio) {
      p1.wins++;
      showBanner('ВРЕМЯ!', `ПОБЕДА ПО ОЧКАМ — ${p1.def.name}`, 2.3);
      netEmit('banner', { main: 'ВРЕМЯ!', sub: `ПОБЕДА ПО ОЧКАМ — ${p1.def.name}`, hold: 2.3 });
    } else {
      p2.wins++;
      showBanner('ВРЕМЯ!', `ПОБЕДА ПО ОЧКАМ — ${p2.def.name}`, 2.3);
      netEmit('banner', { main: 'ВРЕМЯ!', sub: `ПОБЕДА ПО ОЧКАМ — ${p2.def.name}`, hold: 2.3 });
    }
  }
  updateFightHud(true);
  sendNetState();
}

// ---------- Tipsy Bar-Regular AI (uses Full 15-Move Arsenal, Dynamic Jumps, Drunken Yells & Rare Fatalities!) ----------
const ai = { thinkT: 0.35, action: 'approach', actionT: 0.5, wantPunch: false, wantKick: false, wantHead: false, wantYell: false, wantJump: false, wantCrouch: false, wantDir: 0, seenAtk: -1 };

function updateAI(dt) {
  const dist = Math.abs(p2.x - p1.x);
  ai.thinkT -= dt;
  ai.actionT -= dt;
  ai.wantPunch = false;
  ai.wantKick = false;
  ai.wantHead = false;
  ai.wantYell = false;
  ai.wantJump = false;

  const aggro = 0.40 + (roundNum - 1) * 0.11;
  const blockChance = Math.min(0.75, 0.32 + (roundNum - 1) * 0.12);

  // React once to every new attack of the player: block it (low block vs low moves) with some probability
  if (p1.state === 'attack' && p1.atkSeq !== ai.seenAtk) {
    ai.seenAtk = p1.atkSeq;
    const pm = MOVES[p1.move];
    if (pm && !pm.fatality && dist < 2.6 && p2.grounded && p2.state !== 'attack' && Math.random() < blockChance) {
      ai.action = 'block';
      ai.actionT = 0.5;
      ai.thinkT = 0.5;
      ai.wantDir = 0;
      ai.wantCrouch = pm.height === 'low';
    }
  }

  if (ai.thinkT <= 0) {
    ai.thinkT = 0.19 + Math.random() * 0.25;
    ai.wantCrouch = false;
    ai.wantDir = 0;

    // Rare dramatic AI Fatality attempt when opponent or AI is low HP!
    if (p2.grounded && p2.state !== 'attack' && p2.state !== 'hit' && p2.superCooldown <= 0 &&
        (p1.hp < p1.maxHp * 0.45 || p2.hp < p2.maxHp * 0.40) && dist < 4.5 && Math.random() < 0.06) {
      startFatality(p2, p1);
      return { left: false, right: false, up: false, upHeld: false, down: false, punch: false, kick: false, yell: false };
    }

    if (ai.action === 'block' && ai.actionT > 0 && p1.state === 'attack') {
      // keep guarding until the player's move is over
      ai.thinkT = 0.12;
      ai.wantCrouch = !!(MOVES[p1.move] && MOVES[p1.move].height === 'low');
    } else if (p1.state === 'attack' && dist < 2.25 && Math.random() < 0.38) {
      ai.action = 'retreat';
      ai.actionT = 0.34;
      if (p1.move === 'sweep') ai.wantCrouch = true;
    } else if (dist > 2.15) {
      ai.action = Math.random() < 0.84 ? 'approach' : 'sway';
      ai.actionT = 0.4 + Math.random() * 0.4;
      if (dist < 3.6 && Math.random() < 0.13) ai.wantJump = true;
    } else {
      const r = Math.random();
      if (r < aggro) {
        ai.action = 'attack';
        const style = Math.random();
        if (style < 0.24) ai.wantDir = p2.facing;
        else if (style < 0.42) ai.wantDir = -p2.facing;
        const headRoll = Math.random();
        if (dist < 1.45 && headRoll < 0.16) {
          ai.wantHead = true; // close skull smash
        } else if (dist > 1.5 && headRoll < 0.07) {
          ai.wantHead = true; // running head ram
          ai.wantDir = p2.facing;
        } else if (Math.random() < 0.54) {
          ai.wantPunch = true;
          if (Math.random() < 0.18) ai.wantCrouch = true;
        } else {
          ai.wantKick = true;
          if (Math.random() < 0.26) ai.wantCrouch = true;
        }
      } else if (r < aggro + 0.24) {
        ai.action = 'retreat';
        ai.actionT = 0.35;
      } else {
        ai.action = 'sway';
        ai.actionT = 0.45;
      }
    }
  }

  let moveDir = ai.wantDir;
  if (moveDir === 0) {
    if (ai.action === 'approach') moveDir = p2.facing;
    else if (ai.action === 'retreat' || (ai.action === 'block' && ai.actionT > 0)) moveDir = -p2.facing;
    else if (ai.action === 'attack' && dist > 1.55) moveDir = p2.facing;
  }

  // Mid-air attack follow-up!
  if (!p2.grounded && dist < 2.2 && p2.vy < 3 && Math.random() < 0.14) {
    if (Math.random() < 0.55) ai.wantKick = true; else ai.wantPunch = true;
  }
  if (p2.state === 'attack' && dist < 1.9 && Math.random() < 0.05) {
    if (p2.move === 'jab' || p2.move === 'backfist' || p2.move === 'elbow') ai.wantPunch = true;
    else if (p2.move === 'frontkick' || p2.move === 'knee') ai.wantKick = true;
  }

  return {
    left: moveDir < 0,
    right: moveDir > 0,
    up: ai.wantJump,
    upHeld: ai.wantJump,
    down: ai.wantCrouch,
    punch: ai.action === 'block' && ai.actionT > 0 ? false : ai.wantPunch,
    kick: ai.action === 'block' && ai.actionT > 0 ? false : ai.wantKick,
    head: ai.action === 'block' && ai.actionT > 0 ? false : ai.wantHead,
    drink: false
  };
}

// ---------- Fighter Physics, Dynamic Jumps, Vodka Heal, Fatalities & Secondary Drunken Inertia ----------
function stepFighter(f, opp, ctrl, dt) {
  if (f.labelT > 0) { f.labelT -= dt; if (f.labelT <= 0) f.stateLabel = ''; }
  if (f.comboWindow > 0) f.comboWindow -= dt;
  if (f.comboDisplayT > 0) f.comboDisplayT -= dt;
  if (f.talkT > 0) f.talkT = Math.max(0, f.talkT - dt);
  if (f.courageT > 0) f.courageT = Math.max(0, f.courageT - dt);
  if (f.landT > 0) f.landT = Math.max(0, f.landT - dt);
  if (f.superCooldown > 0) f.superCooldown = Math.max(0, f.superCooldown - dt);
  if (f.blockStunT > 0) f.blockStunT = Math.max(0, f.blockStunT - dt);
  if (f.comboNameT > 0) f.comboNameT = Math.max(0, f.comboNameT - dt);
  if (f.guardRegenT > 0) f.guardRegenT = Math.max(0, f.guardRegenT - dt);
  if (f.state !== 'ko') f.guard = regenGuard(f.guard, f.guardRegenT, dt);
  // Motion input for the fatality (↓ then →+W): time since ↓ was released
  f.downAgo = ctrl.down ? 0 : Math.min(9, f.downAgo + dt);

  if (f.grounded && f.state !== 'attack' && f.state !== 'ko' && f.state !== 'drink') {
    f.facing = opp.x >= f.x ? 1 : -1;
  }

  const moveX = (ctrl.right ? 1 : 0) - (ctrl.left ? 1 : 0);
  const holdingBack = moveX !== 0 && Math.sign(moveX) === -f.facing;
  const holdingFwd = moveX !== 0 && Math.sign(moveX) === f.facing;
  f.blocking = gameMode === 'fight' && (holdingBack || f.blockStunT > 0) && f.grounded && f.jumpPrepT <= 0 && f.state !== 'attack' && f.state !== 'hit' && f.state !== 'ko' && f.state !== 'drink';
  // How long "back" has been held: a block that starts just before the hit is a parry
  f.blockHeldT = (holdingBack && f.grounded) ? f.blockHeldT + dt : 0;

  if (gameMode === 'fight') {
    if (ctrl.drink) startDrink(f, opp);
    else if (ctrl.punch) startAttack(f, opp, 'hand', ctrl);
    else if (ctrl.kick) startAttack(f, opp, 'kick', ctrl);
    else if (ctrl.head) startAttack(f, opp, 'head', ctrl);

    if (f.state === 'hit') {
      f.stunT -= dt;
      if (f.stunT <= 0 && f.grounded) { f.state = 'idle'; f.comboTaken = 0; f.airSpin = 0; }
    } else if (f.state === 'drink') {
      f.drinkT += dt;
      f.vx *= Math.exp(-dt * 10);
      if (f.drinkT >= 0.66 && !f.drinkHealed) {
        f.drinkHealed = true;
        f.hp = f.maxHp;
        f.courageT = 1.4; // brief emerald floor glow while healing!
        sfx.healChime();
        spawnFatalityRing(f.x, 0.10, 0, 0x3dff9e, 2.9, true, 0.44);
        spawnSparkBurst(f.x, 1.25 * f.def.scaleY, 0, 0x5effb2, 16, 4.8, -3.5);
        setFighterTag(f, '💚 +100% ЗДОРОВЬЕ!', 1.5);
        updateFightHud(true);
        netEmit('drink', { stage: 'heal', who: f.id });
      }
      if (f.drinkT >= 0.86 && !f.drinkBurped) {
        f.drinkBurped = true;
        sfx.burp(f.def ? f.def.voicePitch : 130);
        spawnDustPuff(f.x + f.facing * 0.48, 0.12, 7, 1.8);
        shakeAmt = Math.max(shakeAmt, 0.16);
        shakeT = Math.max(shakeT, 0.25);
        if (Math.abs(f.x - opp.x) < 1.85 && opp.state !== 'ko' && opp.state !== 'attack') {
          opp.vx = f.facing * 2.8;
        }
        netEmit('drink', { stage: 'burp', who: f.id });
      }
      if (f.drinkT >= 1.55) {
        if (f.mesh.userData.vodka) f.mesh.userData.vodka.visible = false;
        f.state = 'idle';
        netEmit('drink', { stage: 'end', who: f.id });
      }
    } else if (f.state === 'attack') {
      const mv = MOVES[f.move];
      f.moveT += dt;

      if (mv.fatality) {
        // ---------- Character-Specific MK Fatality Execution Stages ----------
        if (f.move === 'fat_glamour') {
          // ЭСКОРТНИЦА: Screaming 1440° Handbag Tornado (3 rapid whipping hits!)
          if (f.moveT >= mv.startup && f.moveT <= mv.startup + mv.active) {
            f.vx = f.facing * 3.6;
            const hitTimes = [0.28, 0.56, 0.86];
            if (f.fatStage < hitTimes.length && f.moveT >= hitTimes[f.fatStage]) {
              const st = f.fatStage++;
              spawnFatalityRing(f.x, 1.25 * f.def.scaleY, 0, st === 2 ? 0xffd23f : 0xff2e7a, 2.4 + st * 0.4, true, 0.30);
              spawnSparkBurst(f.x + f.facing * 0.7, 1.25, 0, 0xff5c9d, 8, 5.2, 7);
              netEmit('fatFx', { kind: 'glamour', who: f.id, st });
              if (Math.abs(f.x - opp.x) < mv.range * f.def.rangeMult) {
                triggerFatalityImpact(f, opp, {
                  dmg: st === 2 ? 15 : 9, dir: f.facing,
                  kb: st === 2 ? 8.2 : 2.6, launch: st === 2 ? 5.8 : 2.1,
                  stun: st === 2 ? 0.68 : 0.44, shake: st === 2 ? 0.46 : 0.24,
                  popup: st === 2 ? 'СУМОЧКОЙ В УЛЁТ!!' : 'ХЛЁСТ-ВЕРТУШКА!!'
                });
              }
            }
          }
        } else if (f.move === 'fat_itguy') {
          // АЙТИШНИК: Removes glasses and hurls them as a 2-hit spinning boomerang!
          if (f.fatStage === 0 && f.moveT >= mv.startup) {
            f.fatStage = 1;
            spawnFatalityGlasses(f, opp);
            netEmit('fatFx', { kind: 'glasses', who: f.id });
          }
        } else if (f.move === 'fat_crypto') {
          // КРИПТАН: Inflates belly -> leaps forward into seismic belly-ram smash!
          if (f.fatStage === 0 && f.moveT >= mv.startup) {
            f.fatStage = 1;
            f.vx = f.facing * 8.8;
            f.vy = 3.8;
            f.grounded = false;
            sfx.fatalityBelly();
            spawnDustPuff(f.x, 0, 8, 2.2);
            netEmit('fatFx', { kind: 'bellyLaunch', who: f.id });
          }
          if (f.fatStage === 1 && !f.moveHit && f.moveT >= mv.startup + 0.05 && f.moveT <= mv.startup + mv.active) {
            if (Math.abs(f.x - opp.x) < mv.range || f.moveT >= mv.startup + 0.22) {
              f.moveHit = true;
              const bx = f.x + f.facing * 0.55;
              spawnCryptoBellyFx(bx);
              netEmit('fatFx', { kind: 'bellySmash', who: f.id, x: bx });
              if (Math.abs(f.x - opp.x) < mv.range + 0.45) {
                triggerFatalityImpact(f, opp, {
                  dmg: 32, dir: f.facing, zone: 'body',
                  kb: 9.2, launch: 6.4, stun: 0.72, shake: 0.56, gold: true,
                  popup: 'КРИПТО-ПУЗООО!!'
                });
              }
            }
          }
        } else if (f.move === 'fat_barista') {
          // БАРИСТА: Summons 3 homing Japanese matcha/sakura spirits sequentially!
          const spiritTimes = [0.34, 0.58, 0.82];
          if (f.fatStage < spiritTimes.length && f.moveT >= spiritTimes[f.fatStage]) {
            const st = f.fatStage++;
            spawnFatalitySpirit(f, opp, st);
            netEmit('fatFx', { kind: 'spirit', who: f.id, st });
          }
        } else if (f.move === 'fat_romantic') {
          // ПРОШМАНДОВЕЦ: Kisses bouquet and hurls it as an explosive floral grenade!
          if (f.fatStage === 0 && f.moveT >= mv.startup) {
            f.fatStage = 1;
            spawnFatalityBouquet(f, opp);
            netEmit('fatFx', { kind: 'bouquet', who: f.id });
          }
        } else if (f.move === 'fat_dj') {
          // ДИДЖЕЙ: Turns around, squats, and drops a thunderous sub-bass fart blast!
          if (f.fatStage === 0 && f.moveT >= mv.startup) {
            f.fatStage = 1;
            f.vx = -f.facing * 2.6; // jet recoil forward!
            spawnFatalityFart(f, opp);
            netEmit('fatFx', { kind: 'fart', who: f.id });
          }
        } else if (f.move === 'fat_broker') {
          // МАКЛЕР: Stomps ground & unleashes a 2.3-second full-arena earthquake (3 seismic shockwaves!)
          const waveTimes = [0.30, 1.05, 1.82];
          if (f.fatStage < waveTimes.length && f.moveT >= waveTimes[f.fatStage]) {
            const st = f.fatStage++;
            if (st === 0) {
              spawnEarthquake(f);
              netEmit('fatFx', { kind: 'quake', who: f.id });
            } else {
              spawnQuakeWave(opp.x);
              netEmit('fatFx', { kind: 'quakeWave', who: f.id, x: opp.x });
            }
            if (opp.y < 1.35) {
              triggerFatalityImpact(f, opp, {
                dmg: st === 2 ? 16 : 11,
                dir: Math.sign(opp.x - f.x) || f.facing,
                zone: 'body',
                kb: st === 2 ? 7.8 : 2.8,
                launch: st === 2 ? 6.4 : 4.2,
                stun: 0.62, shake: 0.85
              });
            }
          }
        } else {
          // ---------- All 21 New Arena-Shaking Cinema Fatalities ----------
          const CINEMA_HITS = {
            fat_it_laser:     [0.52, 1.05, 1.62],
            fat_it_bsod:      [0.78, 1.35],
            fat_it_tornado:   [0.56, 1.10, 1.65],
            fat_cr_rocket:    [0.45, 1.68],
            fat_cr_candle:    [0.75, 1.32],
            fat_cr_bullion:   [0.58, 1.05, 1.56],
            fat_ba_geyser:    [0.55, 1.08, 1.62],
            fat_ba_tsunami:   [0.72, 1.35],
            fat_ba_slashes:   [0.52, 0.96, 1.68],
            fat_gl_kiss:      [1.36],
            fat_gl_meteor:    [1.02, 1.52],
            fat_gl_paparazzi: [0.58, 1.06, 1.62],
            fat_ro_thorns:    [0.54, 1.06, 1.60],
            fat_ro_champagne: [0.62, 1.15, 1.64],
            fat_ro_serenade:  [0.64, 1.14, 1.64],
            fat_dj_drop:      [0.72, 1.12, 1.68],
            fat_dj_vinyl:     [0.62, 1.12, 1.82],
            fat_dj_lasers:    [0.72, 1.24, 1.76],
            fat_br_wreck:     [0.88, 1.44],
            fat_br_cage:      [0.68, 1.74],
            fat_br_slab:      [0.80, 1.40]
          };
          if (f.fatStage === 0 && f.moveT >= mv.startup) {
            f.fatStage = 1;
            spawnCinemaFatality(f.move, f, opp);
            netEmit('fatFx', { kind: 'cinema', who: f.id, move: f.move });
          }
          const times = CINEMA_HITS[f.move] || [0.75, 1.45];
          const hitIdx = f.fatStage - 1;
          if (f.fatStage >= 1 && hitIdx < times.length && f.moveT >= times[hitIdx]) {
            f.fatStage++;
            const isLast = hitIdx === times.length - 1;
            const hitDmg = times.length === 1 ? 34 : (times.length === 2 ? (isLast ? 20 : 14) : (isLast ? 15 : 10));
            const dir = Math.sign(opp.x - f.x) || f.facing;
            const isRocketLift = f.move === 'fat_cr_rocket' && hitIdx === 0;
            triggerFatalityImpact(f, opp, {
              dmg: hitDmg,
              dir,
              zone: mv.hitZone || 'body',
              kb: isRocketLift ? 0.8 : (isLast ? mv.kb : 2.6),
              launch: isRocketLift ? 10.2 : (isLast ? mv.launch : 3.6),
              stun: isLast ? mv.stun : 0.56,
              shake: isLast ? mv.shake : 0.48,
              gold: f.def.id === 'crypto'
            });
            if (isLast && slowMoT <= 0) slowMoT = 0.22;
          }
        }
      } else if (!f.moveHit && f.moveT >= mv.startup && f.moveT <= mv.startup + mv.active) {
        resolveHit(f, opp, f.move);
      }

      if (mv.kind === 'head' && !f.moveHit && f.state === 'attack' && f.moveT > mv.startup + mv.active) {
        applyHeadMiss(f, mv);
      } else if (f.state === 'attack' && f.moveT >= mv.startup + mv.active + mv.recovery + (f.recoveryBonus || 0)) {
        // Restore any temporarily hidden fatality props cleanly on completion
        if (f.mesh.userData.glasses) f.mesh.userData.glasses.visible = true;
        if (f.mesh.userData.bouquet) f.mesh.userData.bouquet.visible = true;
        if (f.mesh.userData.belly) f.mesh.userData.belly.scale.set(0.52, 0.42, 0.38);
        const queued = f.queuedAction;
        f.state = 'idle';
        f.move = null;
        f.queuedAction = null;
        f.fatStage = 0;
        f.recoveryBonus = 0;
        f.comboWindow = Math.max(f.comboWindow, COMBO_LINK);
        if (queued && gameMode === 'fight') startAttack(f, opp, queued, ctrl);
      }
    } else if (f.state !== 'ko') {
      // Dynamic spring-loaded jump anticipation (quick 65ms crouch-coil -> explosive takeoff!)
      if (f.jumpPrepT > 0) {
        f.jumpPrepT -= dt;
        f.vx *= Math.exp(-dt * 10);
        if (f.jumpPrepT <= 0) {
          f.vy = JUMP_VEL * f.def.jumpMult;
          f.grounded = false;
          f.crouching = false;
          f.vx = f.jumpDir * 4.5 * f.def.speedMult;
          f.leanVel += f.jumpDir * f.facing >= 0 ? 3.2 : -2.6;
          spawnDustPuff(f.x, 0, 5, 1.4);
          sfx.jump(f.def.voicePitch);
          netEmit('jump', { who: f.id, x: f.x });
        }
      } else {
        f.crouching = ctrl.down && f.grounded;
        if (ctrl.up && f.grounded) {
          f.jumpPrepT = 0.065;
          f.jumpDir = moveX;
          f.crouching = false;
          f.landT = 0;
        } else if (f.grounded) {
          if (!f.crouching && moveX !== 0) {
            const sp = (holdingFwd ? 4.0 : 3.1) * f.def.speedMult;
            f.vx = moveX * sp;
            f.state = 'walk';
            const prevPhase = Math.floor(f.walkAnim / Math.PI);
            f.walkAnim += dt * 7.2 * f.def.speedMult * Math.sign(moveX * f.facing);
            if (Math.floor(f.walkAnim / Math.PI) !== prevPhase) sfx.step(f.def.id);
          } else {
            f.vx *= Math.exp(-dt * 11);
            f.state = 'idle';
          }
        } else {
          // Subtle realistic mid-air steering & variable jump height (short hop vs full jump!)
          if (moveX !== 0) {
            f.vx = THREE.MathUtils.clamp(f.vx + moveX * 6.5 * dt, -5.2 * f.def.speedMult, 5.2 * f.def.speedMult);
          }
          if (!ctrl.upHeld && f.vy > 4.6) {
            f.vy -= 18 * dt;
          }
        }
      }
    }
  } else if (f.state !== 'ko') {
    f.vx *= Math.exp(-dt * 10);
    f.crouching = false;
    f.jumpPrepT = 0;
  }

  // Physics integration + springy drunken balance inertia
  if (f.grounded && (f.state === 'hit' || f.state === 'attack' || f.state === 'ko')) {
    f.vx *= Math.exp(-dt * 8.0);
  }
  const accel = (f.vx - f.prevVx) * f.facing;
  f.prevVx = f.vx;
  f.leanVel += (-accel * 0.35 - f.leanAngle * 24 - f.leanVel * 5.2) * dt;
  f.leanAngle = THREE.MathUtils.clamp(f.leanAngle + f.leanVel * dt, -0.58, 0.58);
  f.tieVel += (-accel * 0.7 - f.tieAngle * 20 - f.tieVel * 3.2) * dt;
  f.tieAngle = THREE.MathUtils.clamp(f.tieAngle + f.tieVel * dt, -0.78, 0.78);

  f.x += f.vx * dt;
  if (!f.grounded) {
    const prevVy = f.vy;
    f.vy += GRAVITY * dt;
    f.y += f.vy * dt;
    if (f.y <= 0) {
      f.y = 0;
      if (f.state === 'ko' && !f.koBounced && Math.abs(prevVy) > 3.2) {
        // Realistic heavy body slam + bounce on stone tiles!
        f.koBounced = true;
        f.vy = Math.min(3.4, Math.abs(prevVy) * 0.34);
        f.vx *= 0.55;
        sfx.bodyThud(f.def.voicePitch);
        spawnDustPuff(f.x, 0, 9, 2.2);
        spawnBloodDecal(f.x, (Math.random() - 0.5) * 0.35, 1.05);
        shakeAmt = Math.max(shakeAmt, 0.22);
        shakeT = Math.max(shakeT, 0.22);
        netEmit('koBounce', { who: f.id, x: f.x });
      } else {
        const heavyFall = Math.abs(prevVy) > 9.5 || f.state === 'hit';
        f.vy = 0;
        f.grounded = true;
        f.airSpin = 0;
        f.airHits = 0;
        f.juggleOut = false;
        f.landT = heavyFall ? 0.20 : 0.14;
        f.leanVel += heavyFall ? 3.2 : 2.1;
        spawnDustPuff(f.x, 0, heavyFall ? 7 : 4, heavyFall ? 1.8 : 1.2);
        if (f.state === 'hit') sfx.bodyThud(f.def.voicePitch);
        else if (f.state !== 'ko') sfx.land(f.def.voicePitch, heavyFall);
        if (f.state !== 'ko') netEmit('land', { who: f.id, x: f.x, heavy: heavyFall, thud: f.state === 'hit' });
        if (f.state === 'attack' && (f.move === 'airkick' || f.move === 'airpunch')) { f.state = 'idle'; f.move = null; }
      }
    }
  }
  f.x = THREE.MathUtils.clamp(f.x, STAGE_MIN_X, STAGE_MAX_X);
}

// Smooth ease helper for sloppy plastic motion
function smoothstep(x) {
  const c = THREE.MathUtils.clamp(x, 0, 1);
  return c * c * (3 - 2 * c);
}

function animateFighter(f, t) {
  const u = f.mesh.userData;
  f.mesh.position.set(f.x, 0, 0);
  u.rig.position.y = f.y;
  u.rig.rotation.y = gameMode === 'title'
    ? (f.facing > 0 ? 0.56 : -0.56)
    : (f.facing > 0 ? Math.PI / 2 : -Math.PI / 2);
  u.shadow.scale.setScalar(Math.max(0.38, 1 - f.y * 0.15));

  // Courage floor ring glow
  if (f.courageT > 0 && f.state !== 'ko') {
    u.courageRing.material.opacity = 0.35 + 0.25 * Math.sin(t * 10);
    u.courageRing.scale.setScalar(0.96 + 0.08 * Math.sin(t * 8));
  } else {
    u.courageRing.material.opacity = 0;
  }

  // Animated mouth: open when drinking/burping, speaking phrases, taking pain, executing fatalities, or exerting on heavy moves!
  const isFatMove = f.state === 'attack' && f.move && MOVES[f.move] && MOVES[f.move].fatality;
  const isTalking = f.talkT > 0;
  const isDrinking = f.state === 'drink';
  const mouthWide = isDrinking || isTalking || f.state === 'hit' || f.state === 'ko' || isFatMove ||
    (f.state === 'attack' && (f.move === 'haymaker' || f.move === 'roundkick' || f.move === 'uppercut' || f.move === 'headbutt' || f.move === 'headram' || f.move === 'axekick' || f.move === 'spinkick'));
  u.mouthClosed.visible = !mouthWide;
  u.mouthOpen.visible = mouthWide;
  if (mouthWide) {
    const chatter = (isDrinking && f.drinkT >= 0.84)
      ? 1.15 + Math.abs(Math.sin(t * 36)) * 0.55
      : ((isTalking || f.move === 'fat_glamour')
        ? 0.72 + Math.abs(Math.sin(t * 26 + f.swaySeed)) * 0.88
        : (f.state === 'hit' || isFatMove ? 1.20 : 0.95));
    u.mouthOpen.scale.set(1, chatter, 1);
  }
  if (u.belly) u.belly.scale.set(0.52, 0.42, 0.38);

  // Reset joints cleanly
  u.rig.rotation.x = 0;
  u.rig.rotation.z = 0;
  u.hips.position.set(0, 0.96, 0);
  u.hips.rotation.set(0, 0, 0);
  u.torso.rotation.set(0, 0, 0);
  u.head.rotation.set(0, 0, 0);
  u.armL.sh.rotation.set(0, 0, 0);
  u.armL.elbow.rotation.set(0, 0, 0);
  u.armR.sh.rotation.set(0, 0, 0);
  u.armR.elbow.rotation.set(0, 0, 0);
  u.legL.hip.rotation.set(0, 0, 0);
  u.legL.knee.rotation.set(0, 0, 0);
  u.legR.hip.rotation.set(0, 0, 0);
  u.legR.knee.rotation.set(0, 0, 0);

  // Expressive figure-8 drunken sway + occasional hiccup hop
  const sway = Math.sin(t * 2.1 + f.swaySeed);
  const sway2 = Math.cos(t * 1.45 + f.swaySeed * 1.3);
  const hic = Math.pow(Math.max(0, Math.sin(t * 0.95 + f.swaySeed * 2)), 24) * 0.055;
  const bob = Math.sin(t * 4.2 + f.swaySeed) * 0.032 + hic;

  if (u.tie) {
    u.tie.rotation.z = -0.24 + sway * 0.14 + f.tieAngle * 0.65;
    u.tie.rotation.x = 0.08 + Math.abs(f.leanAngle) * 0.45;
  }
  if (u.shirtTail) {
    u.shirtTail.rotation.z = sway * 0.12 - f.tieAngle * 0.35;
  }

  if (f.state === 'ko') {
    const airK = Math.min(1, f.y / 1.2);
    u.rig.position.y = Math.max(0.24, f.y + 0.24);
    u.rig.rotation.x = -Math.PI / 2 + 0.10 - airK * 0.45;
    u.rig.rotation.z = 0.26 + Math.sin(t * 9) * 0.12 * airK;
    u.armL.sh.rotation.set(-0.4, 0, -1.15);
    u.armL.elbow.rotation.x = -0.45;
    u.armR.sh.rotation.set(0.35, 0, 1.35);
    u.armR.elbow.rotation.x = -0.35;
    u.legL.hip.rotation.set(0.22, 0, -0.32);
    u.legL.knee.rotation.x = 0.35;
    u.legR.hip.rotation.set(-0.18, 0, 0.38);
    u.stars.rotation.y = t * 5.5;
    return;
  }

  // Fluid, off-balance tipsy idle posture
  u.hips.position.set(sway * 0.045, 0.95 + bob, sway2 * 0.03);
  u.hips.rotation.z = sway * 0.07;
  u.torso.rotation.z = -sway * 0.16;
  u.torso.rotation.x = 0.11 + sway2 * 0.08 + f.leanAngle * 0.45;
  u.torso.rotation.y = sway * 0.10;
  u.head.rotation.z = sway * 0.22;
  u.head.rotation.x = -0.08 - sway2 * 0.08 - hic * 2.2;
  u.armL.sh.rotation.set(-0.78 + sway * 0.22, 0.22, -0.22 - sway2 * 0.10);
  u.armL.elbow.rotation.x = -1.22 + sway2 * 0.18;
  u.armR.sh.rotation.set(-0.56 - sway * 0.24, -0.24, 0.26 + sway * 0.12);
  u.armR.elbow.rotation.x = -1.05 - sway * 0.20;
  u.legL.hip.rotation.set(-0.18 - sway2 * 0.06, 0, -0.14);
  u.legL.knee.rotation.x = 0.24 + Math.max(0, sway) * 0.08;
  u.legR.hip.rotation.set(0.18 + sway2 * 0.06, 0, 0.14);
  u.legR.knee.rotation.x = 0.24 + Math.max(0, -sway) * 0.08;

  if (f.blocking) {
    u.torso.rotation.x = -0.16;
    u.torso.rotation.z = sway * 0.08;
    u.head.rotation.x = 0.18;
    u.armL.sh.rotation.set(-1.42, 0.42, -0.12);
    u.armL.elbow.rotation.x = -1.62;
    u.armR.sh.rotation.set(-1.42, -0.42, 0.12);
    u.armR.elbow.rotation.x = -1.62;
  }

  // Spring-loaded jump coil anticipation OR shock-absorbing landing crouch!
  if (f.jumpPrepT > 0) {
    const p = smoothstep(1 - f.jumpPrepT / 0.065);
    u.hips.position.y = 0.95 - p * 0.26;
    u.torso.rotation.x = 0.38 * p;
    u.legL.hip.rotation.x = -0.95 * p; u.legL.knee.rotation.x = 1.45 * p;
    u.legR.hip.rotation.x = -0.95 * p; u.legR.knee.rotation.x = 1.45 * p;
    u.armL.sh.rotation.set(0.45 * p, 0, -0.35);
    u.armR.sh.rotation.set(0.45 * p, 0,  0.35);
  } else if (f.crouching) {
    u.hips.position.y = 0.56;
    u.torso.rotation.x = 0.36;
    u.legL.hip.rotation.x = -1.22;
    u.legL.knee.rotation.x = 1.72;
    u.legR.hip.rotation.x = -1.08;
    u.legR.knee.rotation.x = 1.62;
  } else if (!f.grounded) {
    // Dynamic 3-phase realistic jump arc: rising drive -> apex tuck -> descending reach!
    const rise = THREE.MathUtils.clamp(f.vy / 10, -1, 1);
    const fwdMom = THREE.MathUtils.clamp(f.vx * f.facing / 5, -1, 1);
    u.torso.rotation.x = 0.24 * fwdMom - rise * 0.16;
    u.torso.rotation.z = Math.sin(t * 9 + f.swaySeed) * 0.08;
    u.head.rotation.x = -rise * 0.18;
    if (rise > 0.2) {
      // Explosive upward drive: front knee drives high, trail leg extends, arms swing up!
      u.legL.hip.rotation.x = -1.18; u.legL.knee.rotation.x = 1.55;
      u.legR.hip.rotation.x = 0.22;  u.legR.knee.rotation.x = 0.38;
      u.armL.sh.rotation.set(-2.05, 0.15, -0.45); u.armL.elbow.rotation.x = -0.65;
      u.armR.sh.rotation.set(-1.75, -0.15, 0.45); u.armR.elbow.rotation.x = -0.75;
    } else if (rise < -0.25) {
      // Descending preparation: legs extend toward tiles, arms flare for balance!
      u.legL.hip.rotation.x = -0.42; u.legL.knee.rotation.x = 0.55;
      u.legR.hip.rotation.x = -0.18; u.legR.knee.rotation.x = 0.36;
      u.armL.sh.rotation.set(-0.95, 0, -1.05); u.armL.elbow.rotation.x = -0.45;
      u.armR.sh.rotation.set(-0.95, 0,  1.05); u.armR.elbow.rotation.x = -0.45;
    } else {
      // Apex mid-air hang tuck
      u.legL.hip.rotation.x = -1.02; u.legL.knee.rotation.x = 1.48;
      u.legR.hip.rotation.x = -0.72; u.legR.knee.rotation.x = 1.25;
      u.armL.sh.rotation.set(-1.45, 0, -0.78);
      u.armR.sh.rotation.set(-1.25, 0,  0.78);
    }
  } else if (f.state === 'walk') {
    const s = Math.sin(f.walkAnim);
    const c = Math.cos(f.walkAnim);
    u.hips.position.y = 0.94 + Math.abs(s) * 0.07;
    u.hips.rotation.z = s * 0.11;
    u.torso.rotation.z = -s * 0.19;
    u.torso.rotation.x = 0.16 + c * 0.09 + f.leanAngle * 0.35;
    u.head.rotation.z = s * 0.18;
    u.armL.sh.rotation.x = -0.65 - s * 0.42;
    u.armR.sh.rotation.x = -0.65 + s * 0.42;
    u.legL.hip.rotation.x = s * 0.72;
    u.legL.knee.rotation.x = Math.max(0, -s * 0.85) + 0.18;
    u.legR.hip.rotation.x = -s * 0.72;
    u.legR.knee.rotation.x = Math.max(0, s * 0.85) + 0.18;
  }

  // Smooth elastic knee-bend absorption right after landing!
  if (f.landT > 0 && f.grounded && !f.crouching && f.state !== 'attack') {
    const lp = Math.sin((f.landT / 0.20) * Math.PI);
    u.hips.position.y -= lp * 0.22;
    u.torso.rotation.x += lp * 0.24;
    u.legL.hip.rotation.x -= lp * 0.65; u.legL.knee.rotation.x += lp * 1.15;
    u.legR.hip.rotation.x -= lp * 0.65; u.legR.knee.rotation.x += lp * 1.15;
  }

  if (f.state === 'drink') {
    const dtT = f.drinkT;
    if (dtT < 0.24) {
      // Stage 1: Raise vodka bottle up toward mouth & tilt head back
      const p = smoothstep(dtT / 0.24);
      u.hips.position.y = 0.96 + p * 0.03;
      u.torso.rotation.x = -0.24 * p;
      u.head.rotation.x = -0.52 * p;
      u.armL.sh.rotation.set(-1.95 * p - 0.5 * (1 - p), 0.35 * p, -0.18 * p);
      u.armL.elbow.rotation.x = -1.78 * p - 0.6 * (1 - p);
      u.armR.sh.rotation.set(-0.35, -0.2, 0.45);
      u.armR.elbow.rotation.x = -1.25;
      if (u.vodka) u.vodka.rotation.x = Math.PI / 2 - p * 0.65;
    } else if (dtT < 0.84) {
      // Stage 2: Chugging straight from the bottle ("glug-glug-glug!")
      const glug = Math.sin((dtT - 0.24) * 26) * 0.10;
      u.hips.position.y = 0.99 + glug * 0.12;
      u.torso.rotation.x = -0.32 + glug * 0.25;
      u.head.rotation.x = -0.68 + glug * 0.45;
      u.armL.sh.rotation.set(-2.22 + glug * 0.35, 0.42, -0.14);
      u.armL.elbow.rotation.x = -1.88 + glug * 0.22;
      u.armR.sh.rotation.set(-0.25, -0.3, 0.55);
      u.armR.elbow.rotation.x = -1.35;
      if (u.vodka) u.vodka.rotation.x = Math.PI / 2 - 0.82 + glug * 0.35;
    } else {
      // Stage 3: Lower bottle and let out a LOUD, gut-shaking burp!
      const p = smoothstep(Math.min(1, (dtT - 0.84) / 0.24));
      const rattle = Math.sin(dtT * 46) * 0.08 * Math.max(0, 1 - (dtT - 0.84) / 0.70);
      u.hips.position.y = 0.97 - p * 0.04;
      u.torso.rotation.x = -0.32 * (1 - p) + 0.26 * p + rattle;
      u.head.rotation.x = -0.68 * (1 - p) + 0.22 * p + rattle * 1.4;
      u.head.rotation.z = rattle * 1.2;
      u.armL.sh.rotation.set(-2.22 * (1 - p) - 0.45 * p, 0.42 * (1 - p), -0.45 * p);
      u.armL.elbow.rotation.x = -1.88 * (1 - p) - 0.55 * p;
      u.armR.sh.rotation.set(-0.35 - 0.35 * p, -0.2, 0.55 + 0.35 * p);
      u.armR.elbow.rotation.x = -1.15;
      if (u.vodka) u.vodka.rotation.x = Math.PI / 2;
    }
    return;
  }

  if (f.state === 'hit') {
    const flail = Math.sin(t * 30) * 0.20;
    if (!f.grounded && Math.abs(f.airSpin) > 0.1) {
      // Launched tumbling in mid-air from uppercut / spinkick / haymaker!
      u.rig.rotation.x = -0.65 - Math.min(0.65, f.y * 0.35);
      u.torso.rotation.x = -0.35;
      u.armL.sh.rotation.set(-1.3, 0, -1.25 + flail);
      u.armR.sh.rotation.set(-1.3, 0,  1.25 - flail);
      u.legL.hip.rotation.x = -0.6; u.legL.knee.rotation.x = 0.9;
      u.legR.hip.rotation.x = -0.2; u.legR.knee.rotation.x = 0.5;
    } else if (f.hitZone === 'body') {
      // Doubled over in pain clutching liver/stomach ("УУФФ!")
      u.hips.position.y = 0.78;
      u.torso.rotation.x = 0.62;
      u.torso.rotation.z = flail * 0.6;
      u.head.rotation.x = 0.38;
      u.armL.sh.rotation.set(-0.95, 0.55, 0.25); u.armL.elbow.rotation.x = -1.65;
      u.armR.sh.rotation.set(-0.95, -0.55, -0.25); u.armR.elbow.rotation.x = -1.65;
      u.legL.hip.rotation.x = -0.55; u.legL.knee.rotation.x = 0.95;
      u.legR.hip.rotation.x = -0.45; u.legR.knee.rotation.x = 0.85;
    } else if (f.hitZone === 'low') {
      // Legs swept out — staggering backward off balance!
      u.hips.position.y = 0.74;
      u.torso.rotation.x = -0.58;
      u.armL.sh.rotation.set(-0.3, 0, -1.45);
      u.armR.sh.rotation.set(-0.3, 0,  1.45);
      u.legL.hip.rotation.x = -0.95; u.legR.hip.rotation.x = 0.45;
    } else {
      // Head snapped back violently from jaw/nose strike!
      u.torso.rotation.x = -0.48;
      u.torso.rotation.z = 0.20 + flail;
      u.head.rotation.x = -0.68;
      u.head.rotation.z = -0.28 + flail * 0.5;
      u.armL.sh.rotation.set(-0.55, 0, -1.12 + flail);
      u.armR.sh.rotation.set(-0.55, 0,  1.12 - flail);
      u.legL.knee.rotation.x = 0.45;
    }
    return;
  }

  if (f.state === 'attack' && f.move) {
    const mv = MOVES[f.move];
    const inWind = f.moveT < mv.startup;
    const inAct = !inWind && f.moveT < mv.startup + mv.active;
    const windP = inWind ? smoothstep(f.moveT / mv.startup) : 1;
    const actP = inWind ? 0 : (inAct ? smoothstep((f.moveT - mv.startup) / mv.active) : 1);
    const recP = (!inWind && !inAct) ? smoothstep((f.moveT - mv.startup - mv.active) / mv.recovery) : 0;
    const punch = inWind ? -windP * 0.55 : (inAct ? 1.0 : 1.0 - recP);
    const stumble = recP * Math.sin(recP * Math.PI);

    if (f.move === 'jab') {
      u.hips.position.y = 0.94 - Math.abs(punch) * 0.05;
      u.torso.rotation.y = -punch * 0.68;
      u.torso.rotation.x = 0.24 * Math.max(0, punch) + stumble * 0.22;
      u.torso.rotation.z = -punch * 0.18 + stumble * 0.2;
      u.head.rotation.z = punch * 0.25;
      u.armL.sh.rotation.set(-1.62 * Math.max(0, punch) - 0.55 * (1 - Math.max(0, punch)), 0.12, -0.22);
      u.armL.elbow.rotation.x = -0.10 * Math.max(0, punch) - 1.2 * (1 - Math.max(0, punch));
      u.armR.sh.rotation.set(0.35 * Math.max(0, punch) - 0.5, -0.3, 0.55);
      u.legL.hip.rotation.x = 0.35 * Math.max(0, punch);
    } else if (f.move === 'backfist') {
      // Whipping spinning backfist (or handbag/bouquet whip!)
      const spin = inWind ? -windP * 1.4 : (inAct ? -1.4 + actP * 3.1 : 1.7 * (1 - recP));
      u.hips.rotation.y = spin * 0.55;
      u.torso.rotation.y = spin * 0.72;
      u.torso.rotation.z = -punch * 0.24 + stumble * 0.24;
      u.armR.sh.rotation.set(-1.45, 0.65 * Math.max(0, punch), 1.05 * Math.max(0, punch) + 0.35);
      u.armR.elbow.rotation.x = -0.15;
      u.armL.sh.rotation.set(-0.5, 0.3, -0.85);
    } else if (f.move === 'hook') {
      u.hips.position.y = 0.92;
      u.hips.rotation.y = punch * 0.35;
      u.torso.rotation.y = punch * 1.05;
      u.torso.rotation.z = -punch * 0.32 + stumble * 0.25;
      u.torso.rotation.x = 0.18 * Math.max(0, punch) + stumble * 0.18;
      u.head.rotation.y = -punch * 0.45;
      u.head.rotation.z = punch * 0.30;
      u.armR.sh.rotation.set(-1.32, -0.95 + (punch + 0.55) * 1.35, 0.78);
      u.armR.elbow.rotation.x = -0.55;
      u.armL.sh.rotation.set(-0.2, 0.4, -0.95);
    } else if (f.move === 'uppercut') {
      // Deep crouching dip -> explosive rising jaw uppercut!
      u.hips.position.y = inWind ? (0.94 - windP * 0.28) : (0.96 + Math.max(0, punch) * 0.14);
      u.torso.rotation.x = inWind ? 0.42 * windP : -0.28 * Math.max(0, punch);
      u.torso.rotation.y = punch * 0.85;
      u.torso.rotation.z = -punch * 0.22;
      u.armR.sh.rotation.set(inWind ? 0.45 * windP : -2.35 * Math.max(0, punch) - 0.3, -0.15, 0.25);
      u.armR.elbow.rotation.x = inWind ? -1.45 : -0.85;
      u.armL.sh.rotation.set(-0.4, 0.2, -0.75);
      u.legL.knee.rotation.x = inWind ? 0.95 * windP : 0.15;
      u.legR.knee.rotation.x = inWind ? 0.95 * windP : 0.15;
    } else if (f.move === 'elbow') {
      // Nasty close-range barroom elbow smash!
      u.hips.position.y = 0.92;
      u.torso.rotation.y = punch * 1.15;
      u.torso.rotation.x = 0.22 * Math.max(0, punch);
      u.armR.sh.rotation.set(-1.55, -0.6 + Math.max(0, punch) * 1.35, 0.45);
      u.armR.elbow.rotation.x = -2.15;
      u.armL.sh.rotation.set(-0.6, 0.4, -0.55);
    } else if (f.move === 'headbutt') {
      // Classic brutal pub headbutt: pull head far back -> violent skull slam forward!
      u.hips.position.y = 0.90;
      u.torso.rotation.x = inWind ? -0.45 * windP : (0.72 * Math.max(0, punch) + stumble * 0.22);
      u.head.rotation.x = inWind ? -0.45 * windP : 0.42 * Math.max(0, punch);
      u.armL.sh.rotation.set(0.45 * Math.max(0, punch), 0, -0.85);
      u.armR.sh.rotation.set(0.45 * Math.max(0, punch), 0,  0.85);
      u.legL.hip.rotation.x = -0.35 * Math.max(0, punch);
      u.legR.hip.rotation.x =  0.45 * Math.max(0, punch);
    } else if (f.move === 'headram') {
      // Head-down running ram: torso pitched far forward, arms swept back
      const p = Math.max(0, punch);
      u.hips.position.y = 0.88 - p * 0.06;
      u.torso.rotation.x = inWind ? 0.25 * windP : 0.95 * p + stumble * 0.25;
      u.head.rotation.x = inWind ? -0.30 * windP : 0.55 * p;
      u.armL.sh.rotation.set(0.85 * p, 0, -0.55);
      u.armR.sh.rotation.set(0.85 * p, 0, 0.55);
      u.armL.elbow.rotation.x = -0.40;
      u.armR.elbow.rotation.x = -0.40;
      u.legL.hip.rotation.x = -0.55 * p; u.legL.knee.rotation.x = 0.70 * p;
      u.legR.hip.rotation.x = 0.65 * p; u.legR.knee.rotation.x = 0.35;
    } else if (f.move === 'haymaker') {
      u.hips.position.y = 0.95 - Math.max(0, punch) * 0.12 - stumble * 0.10;
      u.hips.rotation.y = punch * 0.45;
      u.torso.rotation.y = punch * 1.32;
      u.torso.rotation.x = inWind ? -0.38 * windP : (0.42 * punch + stumble * 0.40);
      u.torso.rotation.z = -punch * 0.35 + stumble * 0.32;
      u.head.rotation.z = punch * 0.32;
      u.armR.sh.rotation.set(inWind ? -2.45 * windP : (-1.65 * punch - 0.25), -0.9 + (punch + 0.55) * 1.45, 0.85);
      u.armR.elbow.rotation.x = -0.22;
      u.armL.sh.rotation.set(0.45 * Math.max(0, punch), 0.3, -1.15);
      u.legL.hip.rotation.x = -0.45 * Math.max(0, punch);
      u.legR.hip.rotation.x = 0.55 * Math.max(0, punch);
      u.legR.knee.rotation.x = 0.65 * Math.max(0, punch);
    } else if (f.move === 'lowpunch') {
      u.hips.position.y = 0.64;
      u.torso.rotation.x = 0.48;
      u.torso.rotation.y = -punch * 0.85;
      u.armL.sh.rotation.set(-1.32 * Math.max(0, punch) - 0.4, 0.25, -0.3);
      u.armL.elbow.rotation.x = -0.65;
      u.legL.hip.rotation.x = -1.05; u.legL.knee.rotation.x = 1.5;
      u.legR.hip.rotation.x = -0.85; u.legR.knee.rotation.x = 1.35;
    } else if (f.move === 'airpunch') {
      // Double-fisted overhead hammer smash in mid-air!
      u.torso.rotation.x = inWind ? -0.28 * windP : 0.48 * Math.max(0, punch);
      u.armL.sh.rotation.set(-2.4 + actP * 1.85, 0.18, -0.22);
      u.armR.sh.rotation.set(-2.4 + actP * 1.85, -0.18, 0.22);
      u.armL.elbow.rotation.x = -0.35;
      u.armR.elbow.rotation.x = -0.35;
    } else if (f.move === 'lowkick') {
      // Quick chopping low kick to the shin
      const p = Math.max(0, punch);
      u.hips.position.y = 0.90;
      u.hips.rotation.y = p * 0.40;
      u.torso.rotation.y = p * 0.35;
      u.torso.rotation.x = -0.18 * p;
      u.torso.rotation.z = -0.22 * p + stumble * 0.20;
      u.armL.sh.rotation.set(-0.9, 0.2, -0.6);
      u.armR.sh.rotation.set(-0.5, 0, 0.9);
      u.legR.hip.rotation.set(-0.55 * p - 0.15 * windP, 0.30 * p, 0.55 * p);
      u.legR.knee.rotation.x = inWind ? 0.9 * windP : 0.10;
      u.legL.knee.rotation.x = 0.40;
    } else if (f.move === 'frontkick') {
      u.hips.position.y = 0.94;
      u.torso.rotation.x = -0.46 * Math.max(0, punch) - stumble * 0.22;
      u.torso.rotation.z = -0.22 * Math.max(0, punch) + stumble * 0.28;
      u.head.rotation.x = 0.32 * Math.max(0, punch);
      u.armL.sh.rotation.set(-0.55, 0, -1.35 * Math.max(0, punch) - 0.35);
      u.armR.sh.rotation.set(-0.55, 0,  1.35 * Math.max(0, punch) + 0.35);
      u.legR.hip.rotation.set(-1.62 * Math.max(0, punch) - 0.35 * windP, 0, 0.18);
      u.legR.knee.rotation.x = inWind ? 1.45 * windP : 0.12;
      u.legL.knee.rotation.x = 0.35;
    } else if (f.move === 'knee') {
      // Clinch-style violent rising knee into ribs/gut!
      u.hips.position.y = 0.98 + Math.max(0, punch) * 0.09;
      u.torso.rotation.x = -0.28 * Math.max(0, punch);
      u.armL.sh.rotation.set(-1.45 * Math.max(0, punch), 0.2, -0.2); u.armL.elbow.rotation.x = -0.9;
      u.armR.sh.rotation.set(-1.45 * Math.max(0, punch), -0.2, 0.2); u.armR.elbow.rotation.x = -0.9;
      u.legR.hip.rotation.set(-1.82 * Math.max(0, punch), 0, 0.08);
      u.legR.knee.rotation.x = 2.05 * Math.max(0, punch);
      u.legL.knee.rotation.x = 0.25;
    } else if (f.move === 'roundkick') {
      u.hips.position.y = 0.98 + (inAct ? 0.08 : 0);
      u.hips.rotation.y = punch * 0.72;
      u.torso.rotation.y = punch * 0.65;
      u.torso.rotation.x = -0.42 * Math.max(0, punch);
      u.torso.rotation.z = -0.44 * Math.max(0, punch) + stumble * 0.35;
      u.armL.sh.rotation.set(-0.35, 0, -1.45);
      u.armR.sh.rotation.set(-0.95, 0,  1.15);
      u.legR.hip.rotation.set(-1.55 * Math.max(0, punch), 0.35, 0.65 * Math.max(0, punch));
      u.legR.knee.rotation.x = inWind ? 1.55 * windP : 0.14;
      u.legL.hip.rotation.x = 0.15;
    } else if (f.move === 'axekick') {
      // High rising heel wind-up -> crushing downward axe-kick slam!
      const legPitch = inWind ? -2.45 * windP : (inAct ? -2.45 + actP * 1.35 : -1.1 * (1 - recP));
      u.hips.position.y = 0.96 - (inAct ? actP * 0.08 : 0);
      u.torso.rotation.x = inWind ? -0.42 * windP : 0.38 * actP;
      u.torso.rotation.z = -0.18 + stumble * 0.25;
      u.armL.sh.rotation.set(-0.6, 0, -1.35);
      u.armR.sh.rotation.set(-0.6, 0,  1.35);
      u.legR.hip.rotation.set(legPitch, 0, 0.14);
      u.legR.knee.rotation.x = 0.08;
      u.legL.knee.rotation.x = 0.32;
    } else if (f.move === 'spinkick') {
      // Full 360-degree drunken tornado spinning heel kick!
      const fullTurn = smoothstep(f.moveT / (mv.startup + mv.active + mv.recovery * 0.7)) * Math.PI * 2;
      u.rig.rotation.y += fullTurn;
      u.hips.position.y = 1.02 + (inAct ? 0.12 : 0);
      u.torso.rotation.x = -0.35 * Math.max(0, punch);
      u.torso.rotation.z = -0.38 * Math.max(0, punch);
      u.armL.sh.rotation.set(-0.5, 0, -1.55);
      u.armR.sh.rotation.set(-0.5, 0,  1.55);
      u.legR.hip.rotation.set(-1.68 * Math.max(0, punch), 0.25, 0.55 * Math.max(0, punch));
      u.legR.knee.rotation.x = 0.10;
    } else if (f.move === 'sweep') {
      u.hips.position.y = 0.50;
      u.torso.rotation.x = -0.34;
      u.torso.rotation.y = punch * 0.95;
      u.torso.rotation.z = -0.30 * Math.max(0, punch);
      u.armL.sh.rotation.set(0.35, 0, -1.1);
      u.armR.sh.rotation.set(-0.8, 0, 0.85);
      u.legR.hip.rotation.set(-1.50 * Math.max(0, punch) - 0.35, 0, 0.38);
      u.legR.knee.rotation.x = 0.10;
      u.legL.hip.rotation.x = -1.18;
      u.legL.knee.rotation.x = 1.68;
    } else if (f.move === 'airkick') {
      // Dynamic flying double-foot dropkick!
      u.torso.rotation.x = -0.68;
      u.torso.rotation.z = -0.15;
      u.legR.hip.rotation.set(-1.55, 0, 0.16); u.legR.knee.rotation.x = 0.08;
      u.legL.hip.rotation.set(-1.42, 0, -0.16); u.legL.knee.rotation.x = 0.14;
      u.armL.sh.rotation.set(-0.45, 0, -1.35);
      u.armR.sh.rotation.set(-0.45, 0,  1.35);
    } else if (f.move === 'fat_glamour') {
      // ЭСКОРТНИЦА: Wild screaming 1440° handbag helicopter tornado!
      if (inWind) {
        u.hips.position.y = 0.90 - windP * 0.12;
        u.torso.rotation.y = -1.1 * windP;
        u.head.rotation.x = -0.32 * windP;
        u.armR.sh.rotation.set(-1.2 * windP, -0.8 * windP, 1.2 * windP);
        u.armL.sh.rotation.set(-1.5 * windP, 0.2, -0.9 * windP);
      } else if (inAct) {
        u.rig.rotation.y += actP * Math.PI * 8; // blistering 4 full whirlwind revolutions!
        u.hips.position.y = 1.02 + Math.sin(actP * Math.PI * 6) * 0.08;
        u.torso.rotation.x = 0.16;
        u.torso.rotation.z = -0.22;
        u.head.rotation.x = -0.38; // head thrown back screaming wildly!
        u.armR.sh.rotation.set(-0.10, 0, 1.58); // right arm fully extended swinging luxury handbag!
        u.armR.elbow.rotation.x = -0.05;
        u.armL.sh.rotation.set(-2.35, 0, -0.65); // left arm raised high!
        u.legL.hip.rotation.x = -0.35; u.legL.knee.rotation.x = 0.65;
        u.legR.hip.rotation.x =  0.25; u.legR.knee.rotation.x = 0.45;
      } else {
        // Dizzy dramatic diva hair-flip recovery!
        u.torso.rotation.z = Math.sin(recP * Math.PI * 2) * 0.25;
        u.armR.sh.rotation.set(-0.8 * (1 - recP), 0, 0.9 * (1 - recP));
      }
    } else if (f.move === 'fat_itguy') {
      // АЙТИШНИК: Reaches up to remove glasses -> snapping frisbee boomerang throw -> cool catch!
      if (inWind) {
        u.torso.rotation.y = -0.55 * windP;
        u.head.rotation.x = -0.14 * windP;
        u.armR.sh.rotation.set(-1.85 * windP, -0.35 * windP, 0.25 * windP);
        u.armR.elbow.rotation.x = -1.75 * windP; // hand grabs glasses right off face!
        u.armL.sh.rotation.set(-0.6, 0.3, -0.55);
      } else if (inAct) {
        const throwP = smoothstep(Math.min(1, actP * 3.5));
        u.torso.rotation.y = -0.55 + throwP * 1.45;
        u.torso.rotation.x = 0.22 * throwP;
        u.armR.sh.rotation.set(-1.45, -0.95 + throwP * 1.85, 0.85 * throwP);
        u.armR.elbow.rotation.x = -1.2 * (1 - throwP) - 0.12;
        u.armL.sh.rotation.set(0.35 * throwP, 0.2, -0.95);
        u.legL.hip.rotation.x = -0.32 * throwP;
        u.legR.hip.rotation.x =  0.42 * throwP;
      } else {
        // Cool coder adjusts glasses back onto nose!
        const adj = Math.sin(recP * Math.PI);
        u.armR.sh.rotation.set(-1.75 * adj, -0.35 * adj, 0.22 * adj);
        u.armR.elbow.rotation.x = -1.68 * adj;
      }
    } else if (f.move === 'fat_crypto') {
      // КРИПТАН: Inflates belly hugely -> leaps belly-first in a seismic gut-ram smash!
      if (inWind) {
        if (u.belly) u.belly.scale.set(0.52 * (1 + windP * 0.45), 0.42 * (1 + windP * 0.38), 0.38 * (1 + windP * 0.65));
        u.hips.position.y = 0.90 - windP * 0.16;
        u.torso.rotation.x = -0.52 * windP; // arch far back puffing out belly!
        u.head.rotation.x = -0.35 * windP;
        u.armL.sh.rotation.set(0.45 * windP, 0, -1.35 * windP);
        u.armR.sh.rotation.set(0.45 * windP, 0,  1.35 * windP);
        u.legL.knee.rotation.x = 0.85 * windP;
        u.legR.knee.rotation.x = 0.85 * windP;
      } else if (inAct) {
        if (u.belly) u.belly.scale.set(0.76, 0.58, 0.64);
        u.hips.position.y = 1.02;
        u.torso.rotation.x = -0.62; // thrust belly powerfully forward!
        u.hips.rotation.x = -0.25;
        u.head.rotation.x = 0.22;
        u.armL.sh.rotation.set(0.75, 0, -1.45);
        u.armR.sh.rotation.set(0.75, 0,  1.45);
        u.legL.hip.rotation.x = 0.55; u.legL.knee.rotation.x = 0.65;
        u.legR.hip.rotation.x = 0.55; u.legR.knee.rotation.x = 0.65;
      } else {
        if (u.belly) u.belly.scale.set(0.52 + (1 - recP) * 0.22, 0.42 + (1 - recP) * 0.14, 0.38 + (1 - recP) * 0.24);
        u.torso.rotation.x = -0.35 * (1 - recP) + stumble * 0.22;
      }
    } else if (f.move === 'fat_barista') {
      // БАРИСТА: Mystical Japanese shrine stance -> raises arms & commands 3 spirits!
      if (inWind) {
        u.hips.position.y = 0.88 - windP * 0.10;
        u.torso.rotation.x = 0.14 * windP;
        u.head.rotation.x = -0.22 * windP;
        // Kuji-in summoning prayer hands at chest
        u.armL.sh.rotation.set(-1.35 * windP, 0.55 * windP, -0.25 * windP);
        u.armL.elbow.rotation.x = -1.45 * windP;
        u.armR.sh.rotation.set(-1.35 * windP, -0.55 * windP, 0.25 * windP);
        u.armR.elbow.rotation.x = -1.45 * windP;
        u.legL.hip.rotation.set(-0.45 * windP, 0, -0.32 * windP); u.legL.knee.rotation.x = 0.75 * windP;
        u.legR.hip.rotation.set(-0.45 * windP, 0,  0.32 * windP); u.legR.knee.rotation.x = 0.75 * windP;
      } else if (inAct) {
        const pulse = Math.sin(actP * Math.PI * 6) * 0.15;
        u.hips.position.y = 0.96 + Math.sin(actP * Math.PI) * 0.24; // slight mystical levitation!
        u.torso.rotation.x = -0.18;
        u.head.rotation.x = -0.26;
        // Double palm spirit-release thrust forward!
        u.armL.sh.rotation.set(-1.62 + pulse, 0.18, -0.45);
        u.armL.elbow.rotation.x = -0.18;
        u.armR.sh.rotation.set(-1.62 - pulse, -0.18, 0.45);
        u.armR.elbow.rotation.x = -0.18;
        u.legL.hip.rotation.x = -0.22; u.legL.knee.rotation.x = 0.48;
        u.legR.hip.rotation.x =  0.22; u.legR.knee.rotation.x = 0.48;
      } else {
        // Respectful Japanese bow finish
        const bow = Math.sin(recP * Math.PI) * 0.35;
        u.torso.rotation.x = bow;
        u.head.rotation.x = bow * 0.7;
      }
    } else if (f.move === 'fat_romantic') {
      // ПРОШМАНДОВЕЦ: Dramatic farewell kiss to bouquet -> heroic baseball-grenade hurl!
      if (inWind) {
        u.torso.rotation.y = -0.85 * windP;
        u.torso.rotation.x = -0.26 * windP;
        u.armR.sh.rotation.set(-2.55 * windP, -0.45 * windP, 0.55 * windP);
        u.armR.elbow.rotation.x = -0.65 * windP;
        u.armL.sh.rotation.set(-1.25 * windP, 0.3, -0.45);
      } else if (inAct) {
        const hurl = smoothstep(Math.min(1, actP * 3.2));
        u.torso.rotation.y = -0.85 + hurl * 1.65;
        u.torso.rotation.x = -0.26 + hurl * 0.58;
        u.armR.sh.rotation.set(-2.55 + hurl * 2.25, -0.3 + hurl * 0.5, 0.35);
        u.armR.elbow.rotation.x = -0.25;
        u.armL.sh.rotation.set(0.45 * hurl, 0.2, -1.15);
        u.legL.hip.rotation.x = -0.38 * hurl;
        u.legR.hip.rotation.x =  0.48 * hurl;
      } else {
        // Cool romantic shrug after explosion!
        u.torso.rotation.x = -0.10 * (1 - recP);
        u.armL.sh.rotation.set(-0.55, 0, -0.85 * (1 - recP));
        u.armR.sh.rotation.set(-0.55, 0,  0.85 * (1 - recP));
      }
    } else if (f.move === 'fat_dj') {
      // ДИДЖЕЙ: Spins rear-end toward opponent -> deep strained squat -> thunderous sub-bass fart blast -> adjusts headphones!
      if (inWind) {
        u.rig.rotation.y += smoothstep(windP) * Math.PI;
        u.hips.position.y = 0.94 - windP * 0.28;
        u.torso.rotation.x = 0.68 * windP;
        u.head.rotation.x = -0.25 * windP;
        // Grips knees/headphones while straining!
        u.armL.sh.rotation.set(-1.35 * windP, 0.25 * windP, -0.55 * windP);
        u.armL.elbow.rotation.x = -1.45 * windP;
        u.armR.sh.rotation.set(-1.35 * windP, -0.25 * windP, 0.55 * windP);
        u.armR.elbow.rotation.x = -1.45 * windP;
        u.legL.hip.rotation.x = -0.95 * windP; u.legL.knee.rotation.x = 1.45 * windP;
        u.legR.hip.rotation.x = -0.95 * windP; u.legR.knee.rotation.x = 1.45 * windP;
      } else if (inAct) {
        const vib = Math.sin(actP * Math.PI * 18) * 0.10;
        u.rig.rotation.y += Math.PI;
        u.hips.position.y = 0.68 + Math.abs(vib) * 0.35;
        u.torso.rotation.x = 0.82 + vib * 0.6;
        u.torso.rotation.z = vib * 0.8;
        u.head.rotation.x = -0.35;
        // Both hands pressed to DJ headphones feeling the bass drop!
        u.armL.sh.rotation.set(-1.95, 0.15, -0.65); u.armL.elbow.rotation.x = -1.85;
        u.armR.sh.rotation.set(-1.95, -0.15, 0.65); u.armR.elbow.rotation.x = -1.85;
        u.legL.hip.rotation.x = -1.05; u.legL.knee.rotation.x = 1.55;
        u.legR.hip.rotation.x = -1.05; u.legR.knee.rotation.x = 1.55;
      } else {
        // Spins back around smugly tapping his headphones!
        u.rig.rotation.y += (1 - recP) * Math.PI;
        u.hips.position.y = 0.68 + recP * 0.28;
        u.torso.rotation.x = 0.65 * (1 - recP);
        const tap = Math.sin(recP * Math.PI);
        u.armR.sh.rotation.set(-1.85 * tap, -0.15, 0.55 * tap);
        u.armR.elbow.rotation.x = -1.80 * tap;
      }
    } else if (f.move === 'fat_broker') {
      // МАКЛЕР: Raises arms high -> stomps ground hard -> channels 2-second violent earthquake!
      if (inWind) {
        u.hips.position.y = 0.96 + Math.sin(windP * Math.PI) * 0.24;
        u.torso.rotation.x = -0.24 * windP;
        u.head.rotation.x = -0.28 * windP;
        u.armL.sh.rotation.set(-2.55 * windP, 0.25, -0.55 * windP);
        u.armR.sh.rotation.set(-2.55 * windP, -0.25, 0.55 * windP);
        u.legR.hip.rotation.x = -1.25 * windP; u.legR.knee.rotation.x = 1.65 * windP;
      } else if (inAct) {
        const stomp = actP < 0.14 ? smoothstep(actP / 0.14) : 1;
        const tremor = Math.sin(actP * Math.PI * 34) * 0.12;
        u.hips.position.y = 0.80 + Math.abs(tremor) * 0.35;
        u.torso.rotation.x = 0.22 * stomp + tremor * 0.4;
        u.torso.rotation.z = tremor * 0.7;
        u.head.rotation.x = -0.26;
        u.head.rotation.z = -tremor * 1.1; // lush hair shaking wildly!
        u.armL.sh.rotation.set(-1.15 + tremor, 0.35, -1.25); u.armL.elbow.rotation.x = -0.35;
        u.armR.sh.rotation.set(-1.15 - tremor, -0.35, 1.25); u.armR.elbow.rotation.x = -0.35;
        u.legL.hip.rotation.set(-0.52, 0, -0.36); u.legL.knee.rotation.x = 0.85;
        u.legR.hip.rotation.set(-0.52, 0,  0.36); u.legR.knee.rotation.x = 0.85;
      } else {
        // Confident broker hair-toss recovery!
        const toss = Math.sin(recP * Math.PI);
        u.head.rotation.z = toss * 0.38;
        u.torso.rotation.x = -0.10 * toss;
      }
    } else if (mv.fatality) {
      // ---------- Expressive Cinema Poses for All 21 New Fatalities ----------
      const fMeta = FATALITY_BY_MOVE[f.move];
      const pose = fMeta ? fMeta.pose : 'summon';
      const vib = Math.sin(actP * Math.PI * 24) * 0.10;
      if (pose === 'hacker') {
        // Frantically typing DDOS command on floating laptop -> heroic Enter slam!
        u.hips.position.y = 0.90;
        u.torso.rotation.x = 0.22;
        u.head.rotation.x = 0.18;
        const typeL = Math.sin(actP * Math.PI * 36) * 0.22;
        u.armL.sh.rotation.set(-1.15 + typeL, 0.25, -0.18); u.armL.elbow.rotation.x = -1.25;
        u.armR.sh.rotation.set(-1.15 - typeL, -0.25, 0.18); u.armR.elbow.rotation.x = -1.25;
      } else if (pose === 'spin') {
        // Whirling gadget tornado / vinyl disc throw spin!
        u.rig.rotation.y += (inAct ? actP : windP * 0.25) * Math.PI * 6;
        u.hips.position.y = 0.96 + (inAct ? Math.sin(actP * Math.PI) * 0.18 : 0);
        u.armL.sh.rotation.set(-1.2, 0, -1.45); u.armR.sh.rotation.set(-1.2, 0, 1.45);
      } else if (pose === 'snap') {
        // Arrogant crypto boss finger-snap summoning the -99% crash candle!
        u.torso.rotation.x = inWind ? -0.22 * windP : 0.12;
        u.head.rotation.x = -0.18;
        u.armR.sh.rotation.set(-2.35, -0.15, 0.32); u.armR.elbow.rotation.x = inAct ? -0.2 : -1.1;
        u.armL.sh.rotation.set(-0.25, 0, -0.55); u.armL.elbow.rotation.x = -0.95;
      } else if (pose === 'stomp') {
        // Barista slams coffee tamper into stone -> espresso geyser erupts!
        u.hips.position.y = inWind ? 1.08 : 0.78 + Math.abs(vib) * 0.3;
        u.torso.rotation.x = inWind ? -0.28 * windP : 0.38;
        u.armR.sh.rotation.set(inWind ? -2.6 * windP : -0.45, 0, 0.22);
        u.armL.sh.rotation.set(-0.85, 0.2, -0.95);
        u.legL.hip.rotation.x = -0.65; u.legL.knee.rotation.x = 1.05;
      } else if (pose === 'slash') {
        // Anime katana-barista rapid dashing slash stance in the dark!
        u.hips.position.y = 0.84;
        u.torso.rotation.x = 0.32;
        u.torso.rotation.y = Math.sin(actP * Math.PI * 10) * 1.1;
        u.armR.sh.rotation.set(-1.55 + Math.cos(actP * Math.PI * 10) * 1.1, -0.3, 0.85);
        u.armL.sh.rotation.set(-0.7, 0.35, -0.85);
      } else if (pose === 'kiss') {
        // Blowing dramatic air kiss -> leaning back as mega-lips fly!
        u.torso.rotation.x = inWind ? 0.14 * windP : -0.20;
        u.armR.sh.rotation.set(inWind ? -1.65 : -1.35, -0.2, 0.22);
        u.armR.elbow.rotation.x = inWind ? -1.75 : -0.25;
        u.armL.sh.rotation.set(-0.35, 0, -0.75);
      } else if (pose === 'meteor') {
        // Эскортница rockets high into the night sky and dives heel-first!
        const fly = inWind ? windP * 0.4 : (inAct && actP < 0.36 ? Math.sin((actP / 0.36) * Math.PI) : 0);
        u.hips.position.y = 0.96 + fly * 5.8;
        u.torso.rotation.x = fly > 0.2 ? 0.55 : 0.24;
        u.legR.hip.rotation.x = -1.45; u.legR.knee.rotation.x = 0.15;
        u.armL.sh.rotation.set(-2.2, 0, -0.8); u.armR.sh.rotation.set(-2.2, 0, 0.8);
      } else if (pose === 'model') {
        // High-fashion runway model poses snapping on every paparazzi flash!
        const snapIdx = Math.floor(actP * 5);
        u.hips.rotation.y = (snapIdx % 2 ? 0.45 : -0.45);
        u.torso.rotation.z = (snapIdx % 2 ? -0.18 : 0.18);
        u.armL.sh.rotation.set(snapIdx % 2 ? -2.2 : -0.4, 0, -0.95); u.armL.elbow.rotation.x = -1.1;
        u.armR.sh.rotation.set(snapIdx % 2 ? -0.4 : -2.2, 0, 0.95); u.armR.elbow.rotation.x = -1.1;
      } else if (pose === 'kneel') {
        // Dramatic proposal kneel summoning underworld thorny roses!
        u.hips.position.y = 0.62;
        u.torso.rotation.x = -0.16 + vib * 0.4;
        u.head.rotation.x = -0.25;
        u.armL.sh.rotation.set(-1.85, 0.3, -0.65); u.armR.sh.rotation.set(-1.85, -0.3, 0.65);
        u.legL.hip.rotation.x = -1.25; u.legL.knee.rotation.x = 1.85;
        u.legR.hip.rotation.x = -0.85; u.legR.knee.rotation.x = 1.45;
      } else if (pose === 'cannon') {
        // Shaking giant champagne bottle -> leaning back from bubbly recoil!
        const shakeB = inWind ? Math.sin(windP * Math.PI * 12) * 0.25 : 0;
        u.torso.rotation.x = inWind ? 0.16 : -0.26 + vib * 0.5;
        u.armL.sh.rotation.set(-1.25 + shakeB, 0.35, -0.15); u.armL.elbow.rotation.x = -0.85;
        u.armR.sh.rotation.set(-1.25 - shakeB, -0.35, 0.15); u.armR.elbow.rotation.x = -0.85;
      } else if (pose === 'guitar') {
        // Wild rockstar power-chord windmill strum!
        u.torso.rotation.x = -0.22;
        u.torso.rotation.z = Math.sin(actP * Math.PI * 14) * 0.18;
        u.head.rotation.x = Math.sin(actP * Math.PI * 18) * 0.28;
        u.armL.sh.rotation.set(-1.2, 0.45, -0.2); u.armL.elbow.rotation.x = -0.9;
        u.armR.sh.rotation.set(-1.4 + Math.sin(actP * Math.PI * 24) * 0.75, -0.2, 0.35);
      } else if (pose === 'rave') {
        // DJ bouncing hands in the air on 1000kW rave drop / Berghain lasers!
        const bounce = Math.abs(Math.sin(actP * Math.PI * 16));
        u.hips.position.y = 0.88 + bounce * 0.18;
        u.head.rotation.x = bounce * 0.28;
        u.armL.sh.rotation.set(-2.45 + bounce * 0.45, 0.2, -0.55);
        u.armR.sh.rotation.set(-2.45 + bounce * 0.45, -0.2, 0.55);
      } else if (pose === 'phone') {
        // Broker angrily yelling eviction order into phone!
        u.torso.rotation.x = -0.12;
        u.head.rotation.z = 0.18;
        u.armR.sh.rotation.set(-1.85, -0.15, 0.35); u.armR.elbow.rotation.x = -1.95;
        u.armL.sh.rotation.set(-1.35 + vib * 2, 0.25, -0.45);
      } else {
        // Dramatic arms-to-sky summoning pose (BSOD, Rocket, Bullion, Tsunami, Cage, Slab)
        u.hips.position.y = 0.94 + Math.abs(vib) * 0.25;
        u.torso.rotation.x = inWind ? -0.24 * windP : -0.18 + vib * 0.5;
        u.head.rotation.x = -0.32;
        u.armL.sh.rotation.set(-2.45 + vib, 0.25, -0.55); u.armL.elbow.rotation.x = -0.25;
        u.armR.sh.rotation.set(-2.45 - vib, -0.25, 0.55); u.armR.elbow.rotation.x = -0.25;
      }
    }
  }
}

// ---------- Dynamic Tekken Camera + Multi-Angle Fatality Cinema Director + Mouse 3D Orbit ----------
const PITCH_MIN = -0.02, PITCH_MAX = 0.95;
const ZOOM_MIN = 0.55, ZOOM_MAX = 1.65;
const DEF_PITCH = 0.08;
let orbitYaw = 0, orbitPitch = DEF_PITCH, orbitZoom = 1;
let camYaw = 0, camPitch = DEF_PITCH, camZoom = 1;
const camTarget = new THREE.Vector3(0, 1.65, 0);
const desiredPos = new THREE.Vector3(0, 2.3, 8.6);
const desiredLook = new THREE.Vector3(0, 1.65, 0);
let camRoll = 0;

function updateResetBtn() {
  const custom = Math.abs(orbitYaw) > 0.02 || Math.abs(orbitPitch - DEF_PITCH) > 0.02 || Math.abs(orbitZoom - 1) > 0.02;
  $('btnResetCam').classList.toggle('hidden', !custom);
}

function resetCameraView() {
  camYaw = ((camYaw + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
  orbitYaw = 0;
  orbitPitch = DEF_PITCH;
  orbitZoom = 1;
  updateResetBtn();
}

function updateCamera(rawDt) {
  const k = 1 - Math.exp(-rawDt * 10);
  camYaw += (orbitYaw - camYaw) * k;
  camPitch += (orbitPitch - camPitch) * k;
  camZoom += (orbitZoom - camZoom) * k;

  const midX = (p1.x + p2.x) * 0.5;
  const sep = Math.abs(p1.x - p2.x);
  const portraitBoost = camera.aspect < 0.85 ? (0.92 / Math.max(0.45, camera.aspect)) : 1.0;
  let desiredRoll = 0;
  let camSpeed = 7.5;

  if (gameMode === 'title') {
    const isPortrait = camera.aspect < 0.85;
    const a = Math.sin(clock * 0.28) * 0.16 + camYaw;
    const dist = (isPortrait ? 7.4 : 6.1) * portraitBoost * camZoom;
    desiredLook.set(0, isPortrait ? 0.12 : 1.05, 0);
    desiredPos.set(Math.sin(a) * dist, (isPortrait ? 1.48 : 1.75) + camPitch * 2.2, Math.cos(a) * dist);
  } else if (fatalityT > 0 && fatalityActor) {
    // Tekken / Mortal Kombat Multi-Angle Cinematic Camera Director!
    const atk = fatalityActor;
    const opp = atk === p1 ? p2 : p1;
    const fat = (fatalityMove && FATALITY_BY_MOVE[fatalityMove]) || FATALITIES[atk.def.id];
    const style = (fat && fat.cam) || 'orbit_low';
    const fp = THREE.MathUtils.clamp(fatalityElapsed / Math.max(0.8, fatalityDur), 0, 1);
    const dir = atk.facing || 1;
    let cYaw = 0, cPitch = 0.06, cDist = 6.2, lookX = midX, lookY = 1.65;

    if (fp < 0.20) {
      // Cut 1: Dramatic hero close-up on the attacker launching the fatality!
      lookX = THREE.MathUtils.lerp(atk.x, midX, 0.25);
      lookY = 1.55;
      cYaw = dir * 0.52;
      cPitch = -0.02;
      cDist = 4.35 * portraitBoost;
      desiredRoll = -dir * 0.065;
      camSpeed = 13.5;
    } else if (style === 'hero_sky') {
      // Cut 2 (Skyward low-angle for Rocket, Heel-Meteor, Gadget Tornado, Rent Slab!)
      const u = (fp - 0.20) / 0.65;
      lookX = THREE.MathUtils.lerp(midX, opp.x, 0.65);
      lookY = fp < 0.58 ? 2.85 : 1.45;
      cYaw = dir * (0.42 - u * 0.92);
      cPitch = fp < 0.58 ? -0.10 : 0.14;
      cDist = (fp < 0.58 ? 6.8 : 5.6) * portraitBoost;
      desiredRoll = Math.sin(u * Math.PI) * 0.085 * dir;
      camSpeed = 9.5;
    } else if (style === 'zoom_cuts' || style === 'blackout_slash' || style === 'rave_strobe') {
      // Cut 2 (Rapid 3-angle cinema snap-cuts for Paparazzi, Slashes, Berghain Lasers, Rave Drop, Vinyl!)
      const cutIdx = Math.min(2, Math.floor(((fp - 0.20) / 0.66) * 3));
      const presets = [
        { yaw: -0.68, pitch: 0.02, dist: 5.1, lx: opp.x, ly: 1.55, roll:  0.075 },
        { yaw:  0.72, pitch: 0.22, dist: 4.9, lx: midX,  ly: 1.75, roll: -0.080 },
        { yaw: -0.12, pitch: 0.04, dist: 6.8, lx: opp.x, ly: 1.50, roll:  0.045 }
      ];
      const pr = presets[cutIdx];
      lookX = pr.lx; lookY = pr.ly;
      cYaw = pr.yaw * dir; cPitch = pr.pitch; cDist = pr.dist * portraitBoost;
      desiredRoll = pr.roll * dir;
      camSpeed = 16.0;
    } else if (style === 'side_sweep') {
      // Cut 2 (Dynamic sweeping dolly tracking the projectile / tsunami / wrecking ball!)
      const u = THREE.MathUtils.clamp((fp - 0.20) / 0.68, 0, 1);
      lookX = THREE.MathUtils.lerp(atk.x, opp.x, smoothstep(u));
      lookY = 1.62;
      cYaw = THREE.MathUtils.lerp(dir * 0.62, -dir * 0.56, smoothstep(u));
      cPitch = 0.06 + Math.sin(u * Math.PI) * 0.14;
      cDist = (5.4 + Math.sin(u * Math.PI) * 1.4) * portraitBoost;
      desiredRoll = Math.sin(u * Math.PI * 2) * 0.055;
      camSpeed = 10.5;
    } else if (style === 'crash_drop') {
      // Cut 2 (Low intense upward tilt -> heavy shockwave pullback on impact!)
      const u = THREE.MathUtils.clamp((fp - 0.20) / 0.68, 0, 1);
      lookX = THREE.MathUtils.lerp(midX, opp.x, 0.55);
      lookY = u < 0.35 ? 2.15 : 1.45;
      cYaw = (u < 0.35 ? -0.45 : 0.42) * dir;
      cPitch = u < 0.35 ? -0.04 : 0.18;
      cDist = (u < 0.35 ? 5.2 : 7.0) * portraitBoost;
      desiredRoll = (u < 0.35 ? 0.07 : -0.06) * dir;
      camSpeed = 11.5;
    } else {
      // Cut 2 (orbit_low: dramatic sweeping low orbit around the target!)
      const u = THREE.MathUtils.clamp((fp - 0.20) / 0.68, 0, 1);
      lookX = THREE.MathUtils.lerp(midX, opp.x, 0.60);
      lookY = 1.60;
      cYaw = THREE.MathUtils.lerp(-0.72, 0.72, smoothstep(u)) * dir;
      cPitch = 0.02 + Math.sin(u * Math.PI) * 0.16;
      cDist = (5.2 + Math.sin(u * Math.PI) * 1.2) * portraitBoost;
      desiredRoll = Math.cos(u * Math.PI) * 0.065 * dir;
      camSpeed = 10.0;
    }

    if (fp > 0.86) {
      // Smooth blend back to standard fighting view during recovery
      const back = smoothstep((fp - 0.86) / 0.14);
      const normDist = Math.max(7.2, sep * 1.12 + 5.3) * portraitBoost * camZoom;
      cDist = THREE.MathUtils.lerp(cDist, normDist, back);
      cYaw = THREE.MathUtils.lerp(cYaw, camYaw, back);
      cPitch = THREE.MathUtils.lerp(cPitch, camPitch, back);
      lookX = THREE.MathUtils.lerp(lookX, midX, back);
      lookY = THREE.MathUtils.lerp(lookY, 1.65, back);
      desiredRoll *= (1 - back);
    }

    const cp = Math.cos(cPitch), sp = Math.sin(cPitch);
    desiredLook.set(lookX, lookY, 0);
    desiredPos.set(
      lookX + Math.sin(cYaw) * cp * cDist,
      Math.max(0.72, lookY + sp * cDist),
      Math.max(2.6, Math.cos(cYaw) * cp * cDist)
    );
  } else {
    const koZoom = slowMoT > 0 ? 0.72 : 1.0;
    const baseDist = Math.max(7.2, sep * 1.12 + 5.3) * portraitBoost * camZoom * koZoom;
    const cp = Math.cos(camPitch), sp = Math.sin(camPitch);
    desiredLook.set(midX, 1.65 + (p1.y + p2.y) * 0.25, 0);
    desiredPos.set(
      desiredLook.x + Math.sin(camYaw) * cp * baseDist,
      Math.max(0.95, desiredLook.y + sp * baseDist),
      desiredLook.z + Math.cos(camYaw) * cp * baseDist
    );
  }

  const ck = 1 - Math.exp(-rawDt * camSpeed);
  camera.position.lerp(desiredPos, ck);
  camTarget.lerp(desiredLook, ck);
  camRoll += (desiredRoll - camRoll) * ck;

  if (shakeT > 0 && shakeAmt > 0) {
    camera.position.x += (Math.random() - 0.5) * shakeAmt;
    camera.position.y += (Math.random() - 0.5) * shakeAmt * 0.75;
  }
  if (quakeT > 0) {
    const qPower = Math.min(1, quakeT / 0.45) * quakePower;
    const qx = (Math.sin(clock * 56) * 0.55 + (Math.random() - 0.5) * 0.95) * 0.52 * qPower;
    const qy = (Math.cos(clock * 71) * 0.55 + (Math.random() - 0.5) * 0.95) * 0.44 * qPower;
    camera.position.x += qx;
    camera.position.y += qy;
    camera.lookAt(camTarget.x + qx * 0.38, camTarget.y + qy * 0.38, camTarget.z);
    camera.rotation.z += camRoll + Math.sin(clock * 44) * 0.068 * qPower;
  } else {
    camera.lookAt(camTarget);
    if (Math.abs(camRoll) > 0.001) camera.rotation.z += camRoll;
  }
}

// ---------- HUD & Character Select UI ----------
function updateFightHud(force = false) {
  const p1Pct = `${Math.max(0, (p1.hp / p1.maxHp) * 100).toFixed(1)}%`;
  const p2Pct = `${Math.max(0, (p2.hp / p2.maxHp) * 100).toFixed(1)}%`;
  const p1Suffix = (netRole === 'host' && netConnected) ? ' · ТЫ' : ((netRole === 'guest' && netConnected) ? ' · ДРУГ' : '');
  const p2Suffix = (netRole === 'guest' && netConnected) ? ' · ТЫ' : ((netRole === 'host' && netConnected) ? ' · ДРУГ' : '');
  $('p1Name').textContent = p1.def.name + p1Suffix;
  $('p2Name').textContent = p2.def.name + p2Suffix;
  $('p1Hp').style.width = p1Pct;
  $('p1Trail').style.width = p1Pct;
  $('p2Hp').style.width = p2Pct;
  $('p2Trail').style.width = p2Pct;
  $('p1Hp').classList.toggle('low', p1.hp / p1.maxHp <= 0.28);
  $('p2Hp').classList.toggle('low', p2.hp / p2.maxHp <= 0.28);

  $('p1r1').classList.toggle('won', p1.wins >= 1);
  $('p1r2').classList.toggle('won', p1.wins >= 2);
  $('p2r1').classList.toggle('won', p2.wins >= 1);
  $('p2r2').classList.toggle('won', p2.wins >= 2);

  $('hRound').textContent = `РАУНД ${roundNum}`;
  $('hTimer').textContent = String(Math.ceil(roundTimer)).padStart(2, '0');
  $('p1State').textContent = p1.stateLabel;
  $('p2State').textContent = p2.stateLabel;

  for (const [f, id] of [[p1, 'p1Guard'], [p2, 'p2Guard']]) {
    const g = $(id);
    if (!g) continue;
    const pct = Math.max(0, Math.min(1, (f.guard != null ? f.guard : GUARD_MAX) / GUARD_MAX));
    g.style.width = `${(pct * 100).toFixed(1)}%`;
    g.classList.toggle('low', pct > 0.02 && pct <= 0.3);
    g.classList.toggle('broken', pct <= 0.02);
  }

  // Combo callout on the attacker's side: hit counter + name of the mixed string
  const comboText = (atk, def) => {
    const lines = [];
    if (def.comboTaken >= 2 && def.comboDisplayT > 0) lines.push(`КОМБО ×${def.comboTaken}!`);
    if (atk.comboNameT > 0 && atk.comboName) lines.push(atk.comboName);
    return lines.join('\n');
  };
  const c1 = $('comboP1'), c2 = $('comboP2');
  const t1 = comboText(p1, p2), t2 = comboText(p2, p1);
  if (t1) { c1.textContent = t1; c1.classList.add('show'); } else c1.classList.remove('show');
  if (t2) { c2.textContent = t2; c2.classList.add('show'); } else c2.classList.remove('show');
}

function renderRoster() {
  const grid = $('rosterGrid');
  grid.innerHTML = '';
  for (const ch of ROSTER) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'char-card';
    btn.dataset.char = ch.id;
    if (ch.id === selectedP1) btn.classList.add('sel-p1');
    if (ch.id === selectedP2) btn.classList.add('sel-p2');

    let badges = '';
    if (ch.id === selectedP1) badges += '<span class="cbadge p1">P1</span>';
    if (ch.id === selectedP2) badges += '<span class="cbadge p2">P2</span>';

    btn.innerHTML = `
      <div class="char-badges">${badges}</div>
      <div class="char-ico">${ch.icon}</div>
      <div class="char-name">${ch.name}</div>
      <div class="char-trait">${ch.trait}</div>
    `;
    btn.addEventListener('click', () => {
      unlockAudio();
      const slot = netRole === 'guest' ? 2 : ((netRole === 'host' && netConnected) ? 1 : pickingSlot);
      const target = slot === 1 ? p1 : p2;
      if (slot === 1) {
        selectedP1 = ch.id;
        setFighterChar(p1, selectedP1);
      } else {
        selectedP2 = ch.id;
        setFighterChar(p2, selectedP2);
      }
      sfx.charPick(target.def);
      const pool = (target.def && target.def.yells && target.def.yells.length) ? target.def.yells : DRUNK_YELLS;
      speakPhrase(target, pool[Math.floor(Math.random() * pool.length)], { priority: 2 });
      if (netRole === 'host' && netConnected) broadcastLobbyConfig();
      else if (netRole === 'guest' && netConnected) netSend({ t: 'pick', char: selectedP2 });
      renderRoster();
    });
    grid.appendChild(btn);
  }

  $('vsP1Name').textContent = getCharDef(selectedP1).name;
  $('vsP2Name').textContent = getCharDef(selectedP2).name;
  const locObj = LOCATIONS.find(l => l.id === selectedLocation) || LOCATIONS[0];
  $('vsLocName').textContent = `${locObj.icon} ${locObj.name}`;
  $('locBirja').classList.toggle('active', selectedLocation === 'birja');
  $('locBuro').classList.toggle('active', selectedLocation === 'buro');
  $('locPoddon').classList.toggle('active', selectedLocation === 'poddon');
  $('locSoda').classList.toggle('active', selectedLocation === 'soda');
  $('tabP1').className = 'sel-tab' + (pickingSlot === 1 ? ' active-p1' : '');
  $('tabP2').className = 'sel-tab' + (pickingSlot === 2 ? ' active-p2' : '');

  const activeDef = getCharDef(pickingSlot === 1 ? selectedP1 : selectedP2);
  const activePool = FATALITY_POOL[activeDef.id] || [];
  const fatListText = activePool.map(f => f.title.replace(/!$/, '')).join(' · ');
  $('charBio').textContent = `${activeDef.icon} ${activeDef.name} — ${activeDef.bio}`;
  $('charStats').innerHTML = `
    <span>HP <b>${activeDef.statsText.hp}</b></span>
    <span>СИЛА <b>${activeDef.statsText.pow}</b></span>
    <span>СКОРОСТЬ <b>${activeDef.statsText.spd}</b></span>
    <span>ДАЛЬНОСТЬ <b>${activeDef.statsText.rng}</b></span>
    ${fatListText ? `<span>💀 4 ФАТАЛИТИ (↓ затем →+W): <b>${fatListText}</b></span>` : ''}
  `;
}

function openCharacterSelect(fromNet = false) {
  gameMode = 'title';
  hideBanner();
  clearBloodDecals();
  clearSpecialFx();
  stopVoice();
  $('overlay').classList.add('hidden');
  $('selectOverlay').classList.remove('hidden');
  $('fightHud').classList.add('hidden-hud');
  updateShotButtons();
  p1.x = -1.65; p1.y = 0; p1._netX = -1.65; p1._netY = 0; p1.facing = 1; p1.state = 'idle'; p1.crouching = false; p1.courageT = 0; p1.jumpPrepT = 0; p1.landT = 0; p1.talkT = 0;
  p2.x =  1.65; p2.y = 0; p2._netX =  1.65; p2._netY = 0; p2.facing = -1; p2.state = 'idle'; p2.crouching = false; p2.courageT = 0; p2.jumpPrepT = 0; p2.landT = 0; p2.talkT = 0;
  setFighterChar(p1, selectedP1);
  setFighterChar(p2, selectedP2);
  resetCameraView();
  updateNetUi();
  renderRoster();
  setMusicMode('metal');
  if (!fromNet && netRole === 'host' && netConnected) {
    netEmit('openSelect');
    broadcastLobbyConfig();
  }
}

function startMatchFromSelect(fromNet = false) {
  if (netRole === 'guest' && !fromNet) return;
  if (netRole === 'host' && !netConnected) return;
  unlockAudio();
  sfx.fightStart();
  $('selectOverlay').classList.add('hidden');
  $('fightHud').classList.remove('hidden-hud');
  $('overlay').classList.add('hidden');
  setFighterChar(p1, selectedP1);
  setFighterChar(p2, selectedP2);
  resetCameraView();
  setMusicMode('fight', true);
  if (netRole === 'host' && netConnected) {
    netEmit('startMatch', { p1: selectedP1, p2: selectedP2, loc: selectedLocation });
  }
  if (netRole !== 'guest') {
    resetRound(true);
  } else {
    p1.shotsLeft = 2; p2.shotsLeft = 2;
    gameMode = 'intro';
    updateShotButtons();
    updateFightHud(true);
  }
  window.focus();
}

function setOverlay(mode) {
  const ov = $('overlay');
  ov.classList.toggle('hidden', mode !== 'pause' && mode !== 'matchEnd');
  $('oMoves').style.display = mode === 'pause' ? '' : 'none';
  const oBtn = $('oBtn');
  const oSel = $('oSelectBtn');
  if (mode === 'pause') {
    setMusicDucked(true);
    $('oTitle').textContent = 'ПЕРЕКУР (ПАУЗА)';
    $('oText').textContent = `Раунд ${roundNum} · ${p1.def.name} ${p1.wins} : ${p2.wins} ${p2.def.name}`;
    $('oHint').textContent = netRole === 'guest'
      ? 'Хост поставил бой на паузу. Ждём продолжения...'
      : 'Нажми P / Esc или кнопку ниже, чтобы продолжить разборку.';
    oBtn.textContent = netRole === 'guest' ? '⏳ ПАУЗА ХОСТА' : 'ПРОДОЛЖИТЬ';
    oBtn.disabled = netRole === 'guest';
    oSel.textContent = netRole === 'guest' ? 'ВЫЙТИ ИЗ КОМНАТЫ' : 'БОЙЦЫ И ЛОКАЦИЯ';
  } else if (mode === 'matchEnd') {
    setMusicDucked(true);
    const won = netRole === 'guest' ? (p2.wins > p1.wins) : (p1.wins > p2.wins);
    const winnerF = p1.wins > p2.wins ? p1 : p2;
    if (won) sfx.victory(); else sfx.defeat();
    $('oTitle').textContent = won ? 'ПОБЕДА!' : 'ПОРА ДОМОЙ...';
    $('oText').textContent = won
      ? `${winnerF.def.name} победил со счётом ${Math.max(p1.wins, p2.wins)}:${Math.min(p1.wins, p2.wins)}! Уважение восстановлено.`
      : `${winnerF.def.name} оказался крепче (${Math.max(p1.wins, p2.wins)}:${Math.min(p1.wins, p2.wins)}). Но реванш никто не отменял!`;
    $('oHint').textContent = 'Совет: ↓, затем →+W — фирменное ФАТАЛИТИ бойца. A — удар головой (промах бьёт по тебе). E — шот водки (×2)!';
    oBtn.textContent = netRole === 'guest' ? '⏳ ЖДЁМ РЕВАНШ ХОСТА...' : 'РЕВАНШ';
    oBtn.disabled = netRole === 'guest';
    oSel.textContent = netRole === 'guest' ? 'ВЫЙТИ ИЗ КОМНАТЫ' : 'БОЙЦЫ И ЛОКАЦИЯ';
  } else {
    oBtn.disabled = false;
    setMusicDucked(false);
  }
}

// ---------- Main Update Loop ----------
const _velDir = new THREE.Vector3();
function update(rawDt) {
  clock += rawDt;

  // Subtle slow night sky rotation
  skyDome.rotation.y += rawDt * 0.003;

  if (flashAlpha > 0) {
    flashAlpha = Math.max(0, flashAlpha - rawDt * 1.8);
    $('flash').style.opacity = flashAlpha.toFixed(2);
  }
  if (shakeT > 0) {
    shakeT = Math.max(0, shakeT - rawDt);
    if (shakeT === 0) shakeAmt = 0;
  }

  if (gameMode === 'pause') return;

  // Update visceral particles: blood droplets (staining floor!), bouncing bones/teeth, petals, dust & sparks
  for (const s of particles) {
    s.t -= rawDt;
    s.vy -= s.grav * rawDt;
    s.mesh.position.x += s.vx * rawDt;
    s.mesh.position.y += s.vy * rawDt;
    s.mesh.position.z += s.vz * rawDt;

    if (s.kind === 'blood') {
      // Orient elongated blood droplet along flight vector
      _velDir.set(s.mesh.position.x + s.vx, s.mesh.position.y + s.vy, s.mesh.position.z + s.vz);
      s.mesh.lookAt(_velDir);
      if (s.mesh.position.y <= 0.02) {
        if (s.canStain) spawnBloodDecal(s.mesh.position.x, s.mesh.position.z, 0.30 + Math.random() * 0.42);
        s.t = 0;
      }
    } else if (s.kind === 'bone') {
      s.mesh.rotation.x += rawDt * 14;
      s.mesh.rotation.y += rawDt * 11;
      if (s.mesh.position.y <= 0.04 && s.vy < 0) {
        s.mesh.position.y = 0.04;
        s.vy = -s.vy * 0.42;
        s.vx *= 0.65;
        s.vz *= 0.65;
        s.bounces = (s.bounces || 0) + 1;
        if (s.bounces === 1) playNoise(0.02, 0.04, 3400, 'bandpass'); // tiny bone/tooth clink on stone!
      }
    } else if (s.kind === 'petal') {
      s.vx *= Math.exp(-rawDt * 2.2);
      s.vz *= Math.exp(-rawDt * 2.2);
      s.mesh.rotation.x += rawDt * 6;
      s.mesh.rotation.z += rawDt * 5;
      if (s.mesh.position.y < 0.02) { s.mesh.position.y = 0.02; s.vy = 0; s.vx *= 0.5; }
    } else if (s.kind === 'dust') {
      const p = 1 - Math.max(0, s.t / s.maxT);
      const sc = s.baseScale * (1 + p * 1.6);
      s.mesh.scale.set(sc * 1.3, sc * 0.55 * (1 - p * 0.5), sc * 1.3);
      s.vx *= Math.exp(-rawDt * 3.5);
      s.vz *= Math.exp(-rawDt * 3.5);
    } else {
      s.mesh.rotation.x += rawDt * 14;
      s.mesh.rotation.y += rawDt * 12;
      s.mesh.scale.setScalar(Math.max(0.01, (s.t / s.maxT) * s.baseScale));
    }

    if (s.t <= 0) {
      fxGroup.remove(s.mesh);
      if (s.kind === 'petal') s.mesh.material.dispose();
    }
  }
  particles = particles.filter(s => s.t > 0);

  // Update expanding shockwave rings & impact slashes
  for (const w of shockwaves) {
    w.t -= rawDt;
    const prog = 1 - Math.max(0, w.t / w.maxT);
    w.mesh.scale.setScalar(0.35 + prog * w.maxScale);
    w.mesh.material.opacity = Math.max(0, (1 - prog) * 0.92);
    if (w.t <= 0) {
      fxGroup.remove(w.mesh);
      w.mesh.material.dispose();
    }
  }
  shockwaves = shockwaves.filter(w => w.t > 0);

  updateSpecialFx(rawDt, rawDt * timeScale);
  updatePassersby(rawDt * (slowMoT > 0 ? timeScale : 1));

  if (gameMode === 'title') {
    if (p1.talkT > 0) p1.talkT = Math.max(0, p1.talkT - rawDt);
    if (p2.talkT > 0) p2.talkT = Math.max(0, p2.talkT - rawDt);
    animateFighter(p1, clock);
    animateFighter(p2, clock);
    return;
  }

  if (slowMoT > 0) {
    slowMoT -= rawDt;
    if (slowMoT <= 0) timeScale = 1;
  }
  if (hitstopT > 0) {
    hitstopT -= rawDt;
    return;
  }

  const dt = rawDt * timeScale;

  // Guest (P2) runs smooth 60 FPS interpolation + local FX while Host owns authoritative physics
  if (netRole === 'guest') {
    netInputAcc += rawDt;
    if (gameMode === 'fight') sendGuestInput(false);
    const lk = 1 - Math.exp(-rawDt * 22);
    for (const f of [p1, p2]) {
      if (f._hasNet) {
        f.x = THREE.MathUtils.lerp(f.x, f._netX, lk);
        f.y = THREE.MathUtils.lerp(f.y, f._netY, lk);
      }
      if (f.state === 'attack' && f.move && MOVES[f.move]) {
        const mv = MOVES[f.move];
        f.moveT = Math.min(mv.startup + mv.active + mv.recovery, f.moveT + dt);
      } else if (f.state === 'drink') {
        f.drinkT = Math.min(1.55, f.drinkT + dt);
      } else if (f.state === 'walk') {
        f.walkAnim += dt * 7.2 * f.def.speedMult * Math.sign((f.vx || f.facing) * f.facing);
      }
      if (f.talkT > 0) f.talkT = Math.max(0, f.talkT - dt);
    }
    animateFighter(p1, clock);
    animateFighter(p2, clock);
    updateFightHud();
    return;
  }

  if (gameMode === 'intro') {
    phaseT -= rawDt;
    animateFighter(p1, clock);
    animateFighter(p2, clock);
    if (phaseT <= 0) {
      gameMode = 'fight';
      showBanner('ПОШЛИ!', '', 0.75);
      sfx.bell();
      netEmit('banner', { main: 'ПОШЛИ!', sub: '', hold: 0.75 });
      netEmit('bell');
      sendNetState();
    } else if (netRole === 'host' && netConnected) {
      netSendAcc += rawDt;
      if (netSendAcc >= 0.05) { netSendAcc = 0; sendNetState(); }
    }
    return;
  }

  if (gameMode === 'roundEnd') {
    phaseT -= rawDt;
    const idleCtrl = { left: false, right: false, up: false, upHeld: false, down: false, punch: false, kick: false, drink: false };
    stepFighter(p1, p2, idleCtrl, dt);
    stepFighter(p2, p1, idleCtrl, dt);
    animateFighter(p1, clock);
    animateFighter(p2, clock);
    if (netRole === 'host' && netConnected) {
      netSendAcc += rawDt;
      if (netSendAcc >= 0.033) { netSendAcc = 0; sendNetState(); }
    }
    if (phaseT <= 0) {
      if (p1.wins >= 2 || p2.wins >= 2) {
        gameMode = 'matchEnd';
        hideBanner();
        setOverlay('matchEnd');
        netEmit('overlay', { mode: 'matchEnd', p1w: p1.wins, p2w: p2.wins });
      } else {
        roundNum++;
        resetRound(false);
      }
    }
    return;
  }

  if (gameMode === 'matchEnd') {
    animateFighter(p1, clock);
    animateFighter(p2, clock);
    return;
  }

  // Active fight step
  const jumpEdge = input.up && !prevUp;
  prevUp = input.up;
  const p1Ctrl = {
    left: input.left, right: input.right, up: jumpEdge, upHeld: input.up, down: input.down,
    punch: input.punchQueued, kick: input.kickQueued, head: input.headQueued, drink: input.drinkQueued
  };
  input.punchQueued = false;
  input.kickQueued = false;
  input.headQueued = false;
  input.drinkQueued = false;

  const p2Ctrl = (netRole === 'host' && netConnected) ? consumeRemoteP2Ctrl() : updateAI(dt);

  stepFighter(p1, p2, p1Ctrl, dt);
  stepFighter(p2, p1, p2Ctrl, dt);

  const minSep = 0.92;
  const dx = p2.x - p1.x;
  if (Math.abs(dx) < minSep && Math.abs(p1.y - p2.y) < 1.1) {
    const push = (minSep - Math.abs(dx)) * 0.5;
    const dir = dx >= 0 ? 1 : -1;
    p1.x = THREE.MathUtils.clamp(p1.x - dir * push, STAGE_MIN_X, STAGE_MAX_X);
    p2.x = THREE.MathUtils.clamp(p2.x + dir * push, STAGE_MIN_X, STAGE_MAX_X);
  }

  roundTimer = Math.max(0, roundTimer - dt);
  if (roundTimer <= 0 && gameMode === 'fight') {
    endRound(null);
  }

  animateFighter(p1, clock);
  animateFighter(p2, clock);
  updateFightHud();

  if (netRole === 'host' && netConnected) {
    netSendAcc += rawDt;
    if (netSendAcc >= 0.033) {
      netSendAcc = 0;
      sendNetState();
    }
  }
}

// ---------- Controls (Arrows + Q Hand + W Kick + E Vodka Shot + Character Select + Mouse 3D Orbit + Touch) ----------
const KEYMAP = {
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down'
};

// Auto-unlock audio & YouTube menu music on the very first user gesture anywhere
function onFirstGesture() {
  unlockAudio();
  if (actx && actx.state === 'running' && (ytPlaying || ytFailed || muted || musicMuted)) {
    removeEventListener('pointerdown', onFirstGesture, true);
    removeEventListener('keydown', onFirstGesture, true);
    removeEventListener('touchstart', onFirstGesture, true);
  }
}
addEventListener('pointerdown', onFirstGesture, true);
addEventListener('keydown', onFirstGesture, true);
addEventListener('touchstart', onFirstGesture, true);

function toggleMusic() {
  unlockAudio();
  if (muted) {
    muted = false;
    musicMuted = false;
    $('btnSnd').textContent = '🔊';
  } else {
    musicMuted = !musicMuted;
  }
  if (!musicMuted) {
    if (musicMode === 'metal' || musicMode === 'fight') setMusicMode(musicMode, false);
  } else {
    stopMetalLoop();
    stopNightFallback();
    if (ytPlayer && ytReady) { try { ytPlayer.pauseVideo(); } catch (e) {} }
    ytPlaying = false;
  }
  syncAudioGains();
}

$('tabP1').addEventListener('click', () => {
  if (netRole === 'guest') return;
  unlockAudio(); sfx.uiClick(); pickingSlot = 1; renderRoster();
});
$('tabP2').addEventListener('click', () => {
  if (netRole === 'host' && netConnected) return;
  unlockAudio(); sfx.uiClick(); pickingSlot = 2; renderRoster();
});
for (const locBtn of [$('locBirja'), $('locBuro'), $('locPoddon'), $('locSoda')]) {
  locBtn.addEventListener('click', () => {
    if (netRole === 'guest') return;
    unlockAudio();
    sfx.uiClick();
    setLocation(locBtn.dataset.loc);
    if (netRole === 'host' && netConnected) broadcastLobbyConfig();
    renderRoster();
  });
}
$('btnRand').addEventListener('click', () => {
  if (netRole === 'guest') return;
  unlockAudio();
  const i1 = Math.floor(Math.random() * ROSTER.length);
  let i2 = Math.floor(Math.random() * ROSTER.length);
  if (i2 === i1) i2 = (i1 + 1) % ROSTER.length;
  selectedP1 = ROSTER[i1].id;
  setFighterChar(p1, selectedP1);
  if (!(netRole === 'host' && netConnected)) {
    selectedP2 = ROSTER[i2].id;
    setFighterChar(p2, selectedP2);
  }
  setLocation(pick(LOCATIONS).id);
  sfx.bell();
  if (netRole === 'host' && netConnected) broadcastLobbyConfig();
  renderRoster();
});
$('btnCoop').addEventListener('click', () => {
  unlockAudio();
  sfx.uiClick();
  if (netRole === 'offline') createOnlineRoom();
  else leaveOnlineRoom(true);
});
$('btnCopyLink').addEventListener('click', copyInviteLink);

// ---------- Mixer panel ----------
const MIXER_SLIDERS = [['mxMusic', 'music', 100], ['mxSfx', 'sfx', 100], ['mxVoice', 'voice', 100], ['mxMic', 'mic', 100], ['mxGate', 'gate', 1000]];
const GATE_MAX = 0.15;
let mixerMeterRaf = 0;

function renderMixer() {
  const m = getMixer();
  MIXER_SLIDERS.forEach(([id, k, sc]) => {
    $(id).value = String(Math.round(m[k] * sc));
    $(id + 'V').textContent = k === 'gate' ? String(Math.round(m[k] / GATE_MAX * 100)) : Math.round(m[k] * 100) + '%';
  });
  $('mxYt').checked = m.ytMusic >= 0.5;
  $('mxGateMark').style.left = Math.min(100, m.gate / GATE_MAX * 100) + '%';
}

function applyMixer(m, key) {
  setVoiceVolume(m.voice);
  setMicGain(m.mic);
  setGateThreshold(m.gate);
  if (key === 'ytMusic') {
    if (ytEnabled()) {
      stopNightFallback();
      loadYouTubeAPI();
    } else {
      if (ytWatchdog) { clearTimeout(ytWatchdog); ytWatchdog = null; }
      if (ytPlayer && ytReady) { try { ytPlayer.pauseVideo(); } catch (e) {} }
      ytPlaying = false;
    }
    if (musicMode === 'metal' || musicMode === 'fight') setMusicMode(musicMode, false);
  }
  syncAudioGains();
}

function mixerMeterLoop() {
  if ($('mixerPanel').classList.contains('hidden')) { mixerMeterRaf = 0; return; }
  $('mxLevel').style.width = Math.min(100, getMicLevel() / GATE_MAX * 100) + '%';
  mixerMeterRaf = requestAnimationFrame(mixerMeterLoop);
}

const CALL_STATE_RU = { none: 'звонка нет', connecting: 'соединяется', connected: 'соединено', failed: 'не соединилось' };
let mixerLinkTimer = 0;

function setLinkCell(el, text, cls) {
  el.textContent = text;
  el.className = cls;
}

async function refreshVoiceLink() {
  const box = $('mxLink');
  const fn = getVoiceLinkStats;
  const online = netRole !== 'offline' && netConnected;
  if (typeof fn !== 'function' || !online) { box.classList.add('hidden'); return; }
  let st;
  try { st = await fn(); } catch (e) { st = null; }
  if (!st) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const linked = st.callState === 'connected';
  const send = Math.round(st.sendKbps || 0);
  const recv = Math.round(st.recvKbps || 0);
  if (!st.micOn) setLinkCell($('mxLinkSend'), 'микрофон выключен', 'idle');
  else if (!linked && !st.sending) setLinkCell($('mxLinkSend'), 'нет связи', 'bad');
  else if (send > 3) setLinkCell($('mxLinkSend'), `идёт · ${send} кбит/с`, 'ok');
  else setLinkCell($('mxLinkSend'), 'тишина', 'idle');
  if (!linked && recv <= 3) setLinkCell($('mxLinkRecv'), 'нет связи', 'bad');
  else if (recv > 3) setLinkCell($('mxLinkRecv'), `идёт · ${recv} кбит/с`, 'ok');
  else setLinkCell($('mxLinkRecv'), 'молчит', 'idle');
  $('mxLinkState').textContent = `звонок: ${CALL_STATE_RU[st.callState] || st.callState || '—'} · ICE: ${st.ice || '—'}`;
  const failed = st.callState === 'failed';
  if (failed !== voiceCallFailed) { voiceCallFailed = failed; updateVoiceUi(); }
}

function startMixerLink() {
  if (mixerLinkTimer) return;
  refreshVoiceLink();
  mixerLinkTimer = setInterval(() => {
    if ($('mixerPanel').classList.contains('hidden')) { clearInterval(mixerLinkTimer); mixerLinkTimer = 0; return; }
    refreshVoiceLink();
  }, 1000);
}

// The failed-call warning on the 🎙 buttons must show even with the panel closed.
setInterval(async () => {
  const fn = getVoiceLinkStats;
  if (typeof fn !== 'function' || netRole === 'offline' || !netConnected) {
    if (voiceCallFailed) { voiceCallFailed = false; updateVoiceUi(); }
    return;
  }
  if (!$('mixerPanel').classList.contains('hidden')) return; // panel loop already polls
  try {
    const st = await fn();
    const failed = !!st && st.callState === 'failed';
    if (failed !== voiceCallFailed) { voiceCallFailed = failed; updateVoiceUi(); }
  } catch (e) {}
}, 2000);

function toggleMixer(force) {
  const panel = $('mixerPanel');
  const show = typeof force === 'boolean' ? force : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !show);
  $('btnMixer').classList.toggle('active', show);
  if (show) { renderMixer(); if (!mixerMeterRaf) mixerMeterLoop(); startMixerLink(); }
}

MIXER_SLIDERS.forEach(([id, k, sc]) => {
  $(id).addEventListener('input', e => setMixer(k, Number(e.target.value) / sc));
  // give the keyboard back to the game after dragging, or arrows would keep moving the slider
  $(id).addEventListener('change', e => e.target.blur());
});
$('mxYt').addEventListener('change', e => { unlockAudio(); setMixer('ytMusic', e.target.checked ? 1 : 0); e.target.blur(); });
$('mxReset').addEventListener('click', () => resetMixer());
$('mxClose').addEventListener('click', () => toggleMixer(false));
$('btnMixer').addEventListener('click', () => { unlockAudio(); toggleMixer(); });
addEventListener('pointerdown', e => {
  const panel = $('mixerPanel');
  if (panel.classList.contains('hidden')) return;
  if (panel.contains(e.target) || $('btnMixer').contains(e.target)) return;
  toggleMixer(false);
}, true);
onMixerChange((m, key) => { applyMixer(m, key); renderMixer(); });
applyMixer(getMixer(), null);
$('btnVoice').addEventListener('click', () => { unlockAudio(); toggleMic(); });
$('btnNetVoice').addEventListener('click', () => { unlockAudio(); toggleMic(); });
$('netLinkInput').addEventListener('click', e => { e.target.select(); });
$('btnNetLeave').addEventListener('click', () => {
  unlockAudio();
  sfx.uiClick();
  leaveOnlineRoom(true);
});
$('btnStartFight').addEventListener('click', () => startMatchFromSelect(false));
$('oSelectBtn').addEventListener('click', () => {
  unlockAudio();
  sfx.uiClick();
  if (netRole === 'guest') leaveOnlineRoom(true);
  else openCharacterSelect(false);
});

$('oBtn').addEventListener('click', () => {
  if (netRole === 'guest') return;
  unlockAudio();
  sfx.uiClick();
  if (gameMode === 'pause') {
    gameMode = 'fight';
    setOverlay('play');
    netEmit('overlay', { mode: 'play', p1w: p1.wins, p2w: p2.wins });
  } else {
    setOverlay('play');
    setMusicMode('fight', true);
    resetRound(true);
  }
  window.focus();
});

$('btnResetCam').addEventListener('click', () => { unlockAudio(); sfx.uiClick(); resetCameraView(); });
$('btnMusic').addEventListener('click', toggleMusic);
$('musicPill').addEventListener('click', () => {
  // If music hasn't started playing yet on load, first click unlocks and starts YouTube instead of muting!
  if (!muted && !musicMuted && !ytPlaying && !ytFailed) {
    unlockAudio();
    playYtTrack(musicMode, false);
    return;
  }
  toggleMusic();
});
$('btnSnd').addEventListener('click', () => {
  unlockAudio();
  muted = !muted;
  setVoiceOutputMuted(muted);
  $('btnSnd').textContent = muted ? '🔇' : '🔊';
  $('btnSnd').classList.toggle('muted-btn', muted);
  if (muted) {
    stopVoice();
    stopMetalLoop();
    stopNightFallback();
    if (ytPlayer && ytReady) { try { ytPlayer.pauseVideo(); } catch (e) {} }
    ytPlaying = false;
  } else if (!musicMuted) {
    if (musicMode === 'metal' || musicMode === 'fight') setMusicMode(musicMode, false);
  }
  syncAudioGains();
});
$('btnQual').addEventListener('click', () => {
  highQuality = !highQuality;
  const pr = Math.min(window.devicePixelRatio || 1, isSoftGL ? 1 : (highQuality ? 1.5 : 1.0));
  renderer.setPixelRatio(pr);
  $('btnQual').textContent = highQuality ? 'HD' : 'ЭКО';
  $('btnQual').classList.toggle('active', !highQuality);
});
$('btnPause').addEventListener('click', () => {
  if (netRole === 'guest') return;
  unlockAudio();
  sfx.uiClick();
  if (gameMode === 'fight') {
    gameMode = 'pause';
    setOverlay('pause');
    netEmit('overlay', { mode: 'pause', p1w: p1.wins, p2w: p2.wins });
  } else if (gameMode === 'pause') {
    gameMode = 'fight';
    setOverlay('play');
    netEmit('overlay', { mode: 'play', p1w: p1.wins, p2w: p2.wins });
  }
});

addEventListener('keydown', e => {
  if (e.target && e.target.tagName === 'INPUT') return;
  if (e.code === 'Enter' && !e.repeat && netRole !== 'offline' && netConnected && !isChatOpen()) {
    e.preventDefault();
    openChat();
    return;
  }
  unlockAudio();
  if (e.code === 'KeyM' && !e.repeat) { toggleMusic(); return; }
  if (e.code === 'KeyV' && !e.repeat) { $('btnSnd').click(); return; }
  if (e.code === 'KeyT') { if (!e.repeat && netRole !== 'offline' && netConnected) { unlockAudio(); toggleMic(); } return; }

  if (gameMode === 'title') {
    if ((e.code === 'ArrowLeft' || e.code === 'ArrowRight') && !e.repeat) {
      e.preventDefault();
      const slot = netRole === 'guest' ? 2 : ((netRole === 'host' && netConnected) ? 1 : pickingSlot);
      const curId = slot === 1 ? selectedP1 : selectedP2;
      const idx = ROSTER.findIndex(c => c.id === curId);
      const next = ROSTER[(idx + (e.code === 'ArrowRight' ? 1 : -1) + ROSTER.length) % ROSTER.length];
      if (slot === 1) { selectedP1 = next.id; setFighterChar(p1, selectedP1); sfx.charPick(p1.def); }
      else { selectedP2 = next.id; setFighterChar(p2, selectedP2); sfx.charPick(p2.def); }
      if (netRole === 'host' && netConnected) broadcastLobbyConfig();
      else if (netRole === 'guest' && netConnected) netSend({ t: 'pick', char: selectedP2 });
      renderRoster();
    } else if ((e.code === 'Enter' || e.code === 'Space') && !e.repeat) {
      e.preventDefault();
      startMatchFromSelect(false);
    }
    return;
  }

  const k = KEYMAP[e.code];
  if (k) {
    input[k] = true;
    e.preventDefault();
    if (netRole === 'guest' && gameMode === 'fight') sendGuestInput(true);
  }
  else if (e.code === 'KeyQ') {
    e.preventDefault();
    if (gameMode === 'fight' && !e.repeat) {
      input.punchQueued = true;
      if (netRole === 'guest') sendGuestInput(true);
    }
  }
  else if (e.code === 'KeyW') {
    e.preventDefault();
    if (gameMode === 'fight' && !e.repeat) {
      input.kickQueued = true;
      if (netRole === 'guest') sendGuestInput(true);
    }
  }
  else if (e.code === 'KeyA') {
    e.preventDefault();
    if (gameMode === 'fight' && !e.repeat) {
      input.headQueued = true;
      if (netRole === 'guest') sendGuestInput(true);
    }
  }
  else if (e.code === 'KeyE') {
    e.preventDefault();
    if (gameMode === 'fight' && !e.repeat) {
      input.drinkQueued = true;
      if (netRole === 'guest') sendGuestInput(true);
    }
  }
  else if (e.code === 'Space' || e.code === 'Enter') {
    if ((gameMode === 'matchEnd' || gameMode === 'pause') && !e.repeat && netRole !== 'guest') {
      e.preventDefault();
      $('oBtn').click();
    }
  }
  else if (e.code === 'KeyR' && !e.repeat) resetCameraView();
  else if ((e.code === 'KeyP' || e.code === 'Escape') && !e.repeat && netRole !== 'guest') {
    if (gameMode === 'fight') {
      gameMode = 'pause';
      setOverlay('pause');
      netEmit('overlay', { mode: 'pause', p1w: p1.wins, p2w: p2.wins });
    } else if (gameMode === 'pause') {
      gameMode = 'fight';
      setOverlay('play');
      netEmit('overlay', { mode: 'play', p1w: p1.wins, p2w: p2.wins });
    }
  }
});
addEventListener('keyup', e => {
  const k = KEYMAP[e.code];
  if (k) {
    input[k] = false;
    if (netRole === 'guest' && gameMode === 'fight') sendGuestInput(true);
  }
});
addEventListener('blur', () => {
  input.left = input.right = input.up = input.down = false;
  if (netRole === 'guest' && gameMode === 'fight') sendGuestInput(true);
  camPointers.clear();
  canvas.classList.remove('dragging');
  if (gameMode === 'fight' && netRole === 'offline') { gameMode = 'pause'; setOverlay('pause'); }
});
addEventListener('beforeunload', () => { destroyNet(); });
addEventListener('contextmenu', e => e.preventDefault());

// Mouse & Canvas Touch 3D Perspective Controls (also works on Character Select!)
const camPointers = new Map();
let prevPinchDist = 0;
function pinchDist() {
  const pts = [...camPointers.values()];
  return Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
}

canvas.addEventListener('pointerdown', e => {
  unlockAudio();
  camPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
  canvas.classList.add('dragging');
  if (camPointers.size === 2) prevPinchDist = pinchDist();
});
canvas.addEventListener('pointermove', e => {
  if (!camPointers.has(e.pointerId)) return;
  const prev = camPointers.get(e.pointerId);
  const dx = e.clientX - prev.x;
  const dy = e.clientY - prev.y;
  prev.x = e.clientX;
  prev.y = e.clientY;
  if (camPointers.size === 1) {
    orbitYaw = THREE.MathUtils.clamp(orbitYaw - dx * 0.0065, -1.25, 1.25);
    orbitPitch = THREE.MathUtils.clamp(orbitPitch + dy * 0.0055, PITCH_MIN, PITCH_MAX);
    updateResetBtn();
  } else if (camPointers.size === 2) {
    const d = pinchDist();
    if (prevPinchDist > 0 && d > 0) {
      orbitZoom = THREE.MathUtils.clamp(orbitZoom * (prevPinchDist / d), ZOOM_MIN, ZOOM_MAX);
      updateResetBtn();
    }
    prevPinchDist = d;
  }
});
function endCamPointer(e) {
  if (!camPointers.has(e.pointerId)) return;
  camPointers.delete(e.pointerId);
  if (camPointers.size < 2) prevPinchDist = 0;
  if (camPointers.size === 0) canvas.classList.remove('dragging');
}
canvas.addEventListener('pointerup', endCamPointer);
canvas.addEventListener('pointercancel', endCamPointer);
canvas.addEventListener('wheel', e => {
  e.preventDefault();
  orbitZoom = THREE.MathUtils.clamp(orbitZoom * Math.exp(e.deltaY * 0.0011), ZOOM_MIN, ZOOM_MAX);
  updateResetBtn();
}, { passive: false });
canvas.addEventListener('dblclick', e => {
  e.preventDefault();
  resetCameraView();
});

// Touch Controls
addEventListener('touchstart', () => {
  if (!isTouchDevice) {
    isTouchDevice = true;
    document.body.classList.add('touch-on');
  }
  unlockAudio();
}, { passive: true });
if (isTouchDevice) document.body.classList.add('touch-on');

document.querySelectorAll('.pad-btn').forEach(btn => {
  const k = btn.dataset.k;
  btn.addEventListener('pointerdown', e => {
    e.preventDefault();
    unlockAudio();
    input[k] = true;
    btn.classList.add('pressed');
    if (netRole === 'guest' && gameMode === 'fight') sendGuestInput(true);
  });
  const off = () => {
    input[k] = false;
    btn.classList.remove('pressed');
    if (netRole === 'guest' && gameMode === 'fight') sendGuestInput(true);
  };
  btn.addEventListener('pointerup', off);
  btn.addEventListener('pointercancel', off);
  btn.addEventListener('pointerleave', off);
});

function bindActBtn(el, keyName) {
  el.addEventListener('pointerdown', e => {
    e.preventDefault();
    unlockAudio();
    el.classList.add('pressed');
    if (gameMode === 'fight') {
      input[keyName] = true;
      if (netRole === 'guest') sendGuestInput(true);
    }
  });
  const off = () => el.classList.remove('pressed');
  el.addEventListener('pointerup', off);
  el.addEventListener('pointercancel', off);
  el.addEventListener('pointerleave', off);
}
bindActBtn($('bPunch'), 'punchQueued');
bindActBtn($('bKick'), 'kickQueued');
bindActBtn($('bHead'), 'headQueued');
bindActBtn($('bShot'), 'drinkQueued');
$('hudShotBtn').addEventListener('pointerdown', e => {
  e.preventDefault();
  e.stopPropagation();
  unlockAudio();
  if (gameMode === 'fight') {
    input.drinkQueued = true;
    if (netRole === 'guest') sendGuestInput(true);
  }
});

// ---------- Resize & Main Loop ----------
function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  const pr = Math.min(window.devicePixelRatio || 1, isSoftGL ? 1 : (highQuality ? 1.5 : 1.0));
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pr);
  renderer.setSize(w, h, false);
}
addEventListener('resize', resize);

let last = 0;
function frame(t) {
  const dt = Math.min(0.05, (t - last) / 1000 || 0.016);
  last = t;
  update(dt);
  updateCamera(dt);
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

window.__poBaramLoaded = true;
$('btnQual').textContent = highQuality ? 'HD' : 'ЭКО';
resize();
openCharacterSelect(true);
initPassersby();
updateFightHud(true);

// ---------- Telegram Mini App shell ----------
initTelegram({ onResize: () => resize() });
if (isTelegram) {
  $('btnCopyLink').textContent = '📨 ОТПРАВИТЬ ДРУГУ';
  $('btnTgShare').classList.add('hidden'); // the main button already opens Telegram's chat picker
}
$('btnTgShare').addEventListener('click', () => {
  const url = $('netLinkInput').value;
  if (!url) return;
  sfx.uiClick();
  shareToTelegramFromWeb(url, `Го драться в «По барам»! Комната ${netRoomCode}`);
});

let tgChromeKey = '';
function syncTelegramChrome() {
  if (!isTelegram) return;
  const inMatch = gameMode !== 'title';
  const key = `${inMatch}|${netRole}|${netConnected}`;
  if (key === tgChromeKey) return;
  tgChromeKey = key;
  // Native back button: pause the fight (or leave, for the guest), or leave an online lobby
  if (inMatch) setTelegramBack(() => { if (netRole === 'guest') leaveOnlineRoom(); else $('btnPause').click(); });
  else if (netRole !== 'offline') setTelegramBack(() => leaveOnlineRoom());
  else setTelegramBack(null);
  setTelegramCloseConfirm(inMatch || netConnected);
}
if (isTelegram) setInterval(syncTelegramChrome, 400);

const initRoomCode = new URLSearchParams(window.location.search).get('room') || getTelegramStartRoom();
if (initRoomCode) joinOnlineRoom(initRoomCode);

requestAnimationFrame(frame);
