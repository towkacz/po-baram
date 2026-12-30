// ---------- Text chat with the friend over the existing data channel ----------
const MAX_LEN = 160;
const MAX_LINES = 40;
const FADE_MS = 9000;
const MIN_GAP_MS = 350;

const $ = id => document.getElementById(id);
let hooks = { send: () => false, onOpenChange: () => {}, onIncoming: () => {} };
let enabled = false;
let open = false;
let unread = 0;
let lastSentAt = 0;

export function setupChat(h) {
  hooks = { ...hooks, ...h };
  const inp = $('chatInput');
  const form = $('chatForm');
  form.addEventListener('submit', e => {
    e.preventDefault();
    sendCurrent();
  });
  inp.addEventListener('keydown', e => {
    e.stopPropagation(); // typing must never move the fighter
    if (e.key === 'Escape') { e.preventDefault(); closeChat(); }
  });
  inp.addEventListener('keyup', e => e.stopPropagation());
  $('btnChat').addEventListener('click', () => (open ? closeChat() : openChat()));
  $('chatClose').addEventListener('click', () => closeChat());
}

export function isChatOpen() {
  return open;
}

export function setChatEnabled(on) {
  enabled = !!on;
  $('btnChat').classList.toggle('hidden', !enabled);
  $('chatBox').classList.toggle('hidden', !enabled);
  if (!enabled && open) closeChat();
}

export function openChat() {
  if (!enabled) return;
  open = true;
  unread = 0;
  updateBadge();
  $('chatBox').classList.add('open');
  const inp = $('chatInput');
  inp.focus();
  hooks.onOpenChange(true);
}

export function closeChat() {
  open = false;
  const inp = $('chatInput');
  inp.blur();
  $('chatBox').classList.remove('open');
  hooks.onOpenChange(false);
}

function sendCurrent() {
  const inp = $('chatInput');
  const text = clean(inp.value);
  if (!text) { closeChat(); return; }
  const now = performance.now();
  if (now - lastSentAt < MIN_GAP_MS) return;
  if (!hooks.send(text)) { addLine('sys', 'Не отправлено: нет связи с другом'); return; }
  lastSentAt = now;
  inp.value = '';
  addLine('me', text);
  closeChat(); // hand the keyboard straight back to the fight
}

function clean(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
}

export function chatReceive(raw) {
  const text = clean(raw);
  if (!text) return;
  addLine('them', text);
  if (!open) { unread++; updateBadge(); }
  hooks.onIncoming(text);
}

export function chatSystem(text) {
  addLine('sys', text);
}

function addLine(who, text) {
  const log = $('chatLog');
  const row = document.createElement('div');
  row.className = 'chat-line ' + who;
  if (who !== 'sys') {
    const name = document.createElement('b');
    name.textContent = who === 'me' ? 'Ты: ' : 'Друг: ';
    row.appendChild(name);
  }
  row.appendChild(document.createTextNode(text)); // text node: never parsed as HTML
  log.appendChild(row);
  while (log.children.length > MAX_LINES) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
  setTimeout(() => row.classList.add('old'), FADE_MS);
}

function updateBadge() {
  const b = $('btnChat');
  b.dataset.unread = unread > 0 ? String(Math.min(unread, 9)) : '';
  b.classList.toggle('has-unread', unread > 0);
}
