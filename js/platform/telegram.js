// ---------- Telegram Mini App integration ----------
// The same GitHub Pages site runs as a Mini App: Telegram opens it in its WebView and injects
// window.Telegram.WebApp (from telegram-web-app.js). Outside Telegram everything here is a no-op.

// Fill these after creating the bot in @BotFather (see README): invites then open the game right
// inside Telegram via https://t.me/<bot>/<app>?startapp=<ROOM>. Empty = plain website links.
// Public names only. Never put the bot token here: this repository and the site are public.
export const TG_BOT_USERNAME = 'GameGodBot';
export const TG_APP_SHORT_NAME = 'fight';

const tg = (typeof window !== 'undefined' && window.Telegram && window.Telegram.WebApp) || null;
// telegram-web-app.js also loads in a normal browser; initData is only filled inside Telegram.
export const isTelegram = !!(tg && tg.initData);

function atLeast(v) {
  try { return tg.isVersionAtLeast(v); } catch (e) { return false; }
}

function call(fn) {
  try { fn(); } catch (e) {}
}

// Map Telegram's safe areas onto the CSS variables the game already uses for notches.
function applySafeArea() {
  if (!isTelegram) return;
  const s = tg.safeAreaInset || {};
  const c = tg.contentSafeAreaInset || {};
  const root = document.documentElement.style;
  // contentSafeAreaInset covers Telegram's own overlay (close / menu buttons) in fullscreen mode
  root.setProperty('--safe-top', `${(s.top || 0) + (c.top || 0)}px`);
  root.setProperty('--safe-bottom', `${(s.bottom || 0) + (c.bottom || 0)}px`);
  root.setProperty('--safe-left', `${(s.left || 0) + (c.left || 0)}px`);
  root.setProperty('--safe-right', `${(s.right || 0) + (c.right || 0)}px`);
}

export function initTelegram({ onResize } = {}) {
  if (!isTelegram) return;
  document.body.classList.add('tg-app');
  call(() => tg.ready());
  call(() => tg.expand());
  if (atLeast('7.7')) call(() => tg.disableVerticalSwipes()); // a swipe on the D-pad must not close the app
  if (atLeast('6.1')) {
    call(() => tg.setHeaderColor('#171920'));
    call(() => tg.setBackgroundColor('#171920'));
  }
  if (atLeast('7.10')) call(() => tg.setBottomBarColor('#171920'));
  // Fullscreen on phones only: on desktop Telegram it would cover the whole monitor
  const mobile = ['android', 'ios'].includes(tg.platform);
  if (mobile && atLeast('8.0')) call(() => tg.requestFullscreen());

  applySafeArea();
  const relayout = () => { applySafeArea(); if (onResize) call(onResize); };
  ['safeAreaChanged', 'contentSafeAreaChanged', 'fullscreenChanged', 'viewportChanged'].forEach(ev => {
    call(() => tg.onEvent(ev, relayout));
  });
}

// Room code from a t.me/<bot>/<app>?startapp=CODE link.
export function getTelegramStartRoom() {
  if (!isTelegram) return '';
  const p = (tg.initDataUnsafe && tg.initDataUnsafe.start_param) || '';
  return String(p).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export function hasTelegramDeepLink() {
  return !!(TG_BOT_USERNAME && TG_APP_SHORT_NAME);
}

export function telegramInviteUrl(code) {
  return `https://t.me/${TG_BOT_USERNAME}/${TG_APP_SHORT_NAME}?startapp=${encodeURIComponent(code)}`;
}

function shareUrl(url, text) {
  return `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}`;
}

// Opens Telegram's "share to chat" sheet. Returns false outside Telegram.
export function shareToTelegram(url, text) {
  if (!isTelegram) return false;
  try { tg.openTelegramLink(shareUrl(url, text)); return true; } catch (e) { return false; }
}

// From the website: opens Telegram (app or web) with the chat picker and the invite ready to send.
export function shareToTelegramFromWeb(url, text) {
  const w = window.open(shareUrl(url, text), '_blank', 'noopener');
  if (!w) window.location.href = shareUrl(url, text);
}

let lastHaptic = 0;
// kind: 'light' | 'medium' | 'heavy' | 'rigid' | 'soft' | 'success' | 'error' | 'warning'
export function haptic(kind = 'light') {
  if (!isTelegram || !tg.HapticFeedback || !atLeast('6.1')) return;
  const now = performance.now();
  if (now - lastHaptic < 60) return; // rapid combos would otherwise buzz non-stop
  lastHaptic = now;
  try {
    if (kind === 'success' || kind === 'error' || kind === 'warning') tg.HapticFeedback.notificationOccurred(kind);
    else tg.HapticFeedback.impactOccurred(kind);
  } catch (e) {}
}

let backHandler = null;
// Shows Telegram's native back button with a handler, or hides it with null.
export function setTelegramBack(handler) {
  if (!isTelegram || !tg.BackButton || !atLeast('6.1')) return;
  if (backHandler) call(() => tg.BackButton.offClick(backHandler));
  backHandler = handler || null;
  if (backHandler) {
    call(() => tg.BackButton.onClick(backHandler));
    call(() => tg.BackButton.show());
  } else {
    call(() => tg.BackButton.hide());
  }
}

// Ask before closing the app mid-fight or while a friend is in the room.
export function setTelegramCloseConfirm(on) {
  if (!isTelegram || !atLeast('6.2')) return;
  call(() => (on ? tg.enableClosingConfirmation() : tg.disableClosingConfirmation()));
}
