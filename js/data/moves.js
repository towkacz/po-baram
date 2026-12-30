// Drunken Tekken-style moveset: Hand Q, Kick W, Head A (+ directional & clinch moves).
// Inputs live in startAttack (js/main.js); mixed strings in js/combat/combos.js.
export const MOVES = {
  // Hand attacks (Q) — 8 moves
  jab: {
    name: 'Кривой тычок', kind: 'hand', startup: 0.11, active: 0.11, recovery: 0.19,
    dmg: 7, range: 1.58, height: 'high', hitZone: 'head', blood: 1, crunch: false,
    kb: 2.0, stun: 0.27, shake: 0.11, lunge: 0.72
  },
  backfist: {
    name: 'Хлёст с разворота!', kind: 'hand', startup: 0.15, active: 0.12, recovery: 0.24,
    dmg: 11, range: 1.78, height: 'high', hitZone: 'head', blood: 2, crunch: true,
    kb: 3.1, stun: 0.34, shake: 0.18, lunge: 1.05
  },
  hook: {
    name: 'Пьяная оплеуха', kind: 'hand', startup: 0.17, active: 0.13, recovery: 0.26,
    dmg: 12, range: 1.80, height: 'mid', hitZone: 'head', blood: 2, crunch: true,
    kb: 3.4, stun: 0.36, shake: 0.20, lunge: 1.15
  },
  uppercut: {
    name: 'Апперкот в челюсть!', kind: 'hand', startup: 0.18, active: 0.14, recovery: 0.33,
    dmg: 15, range: 1.66, height: 'mid', hitZone: 'head', blood: 2, crunch: true,
    kb: 3.2, stun: 0.48, shake: 0.29, lunge: 1.10, launch: 5.8
  },
  haymaker: {
    name: 'Мельница с перекосом!', kind: 'hand', startup: 0.26, active: 0.14, recovery: 0.39,
    dmg: 18, range: 1.98, height: 'mid', hitZone: 'head', blood: 3, crunch: true,
    kb: 6.2, stun: 0.52, shake: 0.36, lunge: 1.65, launch: 3.9
  },
  elbow: {
    name: 'Локоть в переносицу!', kind: 'hand', startup: 0.11, active: 0.12, recovery: 0.22,
    dmg: 13, range: 1.42, height: 'high', hitZone: 'head', blood: 3, crunch: true,
    kb: 2.9, stun: 0.40, shake: 0.24, lunge: 0.80
  },
  lowpunch: {
    name: 'Удар по печени!', kind: 'hand', startup: 0.13, active: 0.12, recovery: 0.22,
    dmg: 10, range: 1.56, height: 'mid', hitZone: 'body', blood: 1, crunch: true,
    kb: 2.2, stun: 0.36, shake: 0.17, lunge: 0.72
  },
  airpunch: {
    name: 'Молот в падении!', kind: 'hand', startup: 0.10, active: 0.24, recovery: 0.16,
    dmg: 13, range: 1.70, height: 'air', hitZone: 'head', blood: 2, crunch: true, slam: true,
    kb: 3.6, stun: 0.38, shake: 0.24, lunge: 0.95
  },
  // Kick attacks (W) — 8 moves
  lowkick: {
    name: 'Лоу-кик по голени', kind: 'kick', startup: 0.10, active: 0.11, recovery: 0.20,
    dmg: 8, range: 1.72, height: 'low', hitZone: 'low', blood: 1, crunch: false,
    kb: 1.6, stun: 0.30, shake: 0.12, lunge: 0.55
  },
  frontkick: {
    name: 'Спартанский пыр!', kind: 'kick', startup: 0.16, active: 0.13, recovery: 0.26,
    dmg: 11, range: 1.90, height: 'mid', hitZone: 'body', blood: 1, crunch: false,
    kb: 4.8, stun: 0.36, shake: 0.21, lunge: 0.85
  },
  knee: {
    name: 'Колено в корпус!', kind: 'kick', startup: 0.12, active: 0.12, recovery: 0.23,
    dmg: 13, range: 1.44, height: 'mid', hitZone: 'body', blood: 2, crunch: true,
    kb: 2.8, stun: 0.42, shake: 0.24, lunge: 0.90, launch: 3.4
  },
  roundkick: {
    name: 'Косой с разворота!', kind: 'kick', startup: 0.22, active: 0.14, recovery: 0.34,
    dmg: 16, range: 2.04, height: 'high', hitZone: 'head', blood: 2, crunch: true,
    kb: 5.4, stun: 0.46, shake: 0.30, lunge: 1.35, launch: 3.8
  },
  axekick: {
    name: 'Топор пяткой сверху!', kind: 'kick', startup: 0.25, active: 0.14, recovery: 0.36,
    dmg: 17, range: 1.92, height: 'high', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, slam: true,
    kb: 4.0, stun: 0.50, shake: 0.35, lunge: 1.25
  },
  spinkick: {
    name: 'Пьяная вертушка 360°!', kind: 'kick', startup: 0.23, active: 0.15, recovery: 0.38,
    dmg: 18, range: 2.12, height: 'high', hitZone: 'head', blood: 3, crunch: true,
    kb: 6.4, stun: 0.52, shake: 0.36, lunge: 1.55, launch: 4.8
  },
  sweep: {
    name: 'Подсечка с заносом', kind: 'kick', startup: 0.17, active: 0.14, recovery: 0.31,
    dmg: 11, range: 1.94, height: 'low', hitZone: 'low', blood: 1, crunch: false,
    kb: 3.4, stun: 0.46, shake: 0.22, lunge: 0.95, launch: 2.9
  },
  airkick: {
    name: 'Летящий дропкик!', kind: 'kick', startup: 0.10, active: 0.26, recovery: 0.16,
    dmg: 15, range: 1.96, height: 'air', hitZone: 'body', blood: 2, crunch: true,
    kb: 5.8, stun: 0.44, shake: 0.28, lunge: 1.45
  },
  // Head attacks (A) — risky: a whiff costs HP and leaves you dizzy
  headbutt: {
    name: 'Лбом в переносицу!', kind: 'head', startup: 0.20, active: 0.13, recovery: 0.34,
    dmg: 16, range: 1.48, height: 'high', hitZone: 'head', blood: 3, crunch: true, guardBreak: true,
    kb: 5.0, stun: 0.52, shake: 0.34, lunge: 1.45, launch: 3.2,
    missSelfDmg: 6, missStun: 0.50
  },
  headram: {
    name: 'Таран головой с разбега!', kind: 'head', startup: 0.22, active: 0.17, recovery: 0.36,
    dmg: 14, range: 1.80, height: 'mid', hitZone: 'body', blood: 2, crunch: true,
    kb: 6.6, stun: 0.48, shake: 0.30, lunge: 2.7,
    missSelfDmg: 8, missStun: 0.62
  },
  // ---------- MK-Style Signature Fatalities (Triggered by Directional Kick ←/→ + W × 3!) ----------
  fat_glamour: {
    name: 'ВЕРТУШКА СУМОЧКОЙ!', kind: 'fatality', fatality: true, startup: 0.24, active: 0.90, recovery: 0.34,
    dmg: 11, range: 2.55, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true,
    kb: 7.4, stun: 0.65, shake: 0.44, lunge: 2.1, launch: 5.2
  },
  fat_itguy: {
    name: 'ОЧКИ-БУМЕРАНГ!', kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 1.05, recovery: 0.28,
    dmg: 15, range: 6.2, height: 'high', hitZone: 'head', blood: 3, crunch: true, guardBreak: true,
    kb: 5.2, stun: 0.56, shake: 0.34, lunge: 0.25, launch: 3.6
  },
  fat_crypto: {
    name: 'КРИПТО-ПУЗО!', kind: 'fatality', fatality: true, startup: 0.34, active: 0.58, recovery: 0.42,
    dmg: 32, range: 2.75, height: 'mid', hitZone: 'body', blood: 3, crunch: true, guardBreak: true,
    kb: 9.2, stun: 0.72, shake: 0.56, lunge: 3.4, launch: 6.4
  },
  fat_barista: {
    name: 'ПРИЗЫВ ДУХОВ!', kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.12, recovery: 0.30,
    dmg: 11, range: 6.5, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true,
    kb: 4.8, stun: 0.60, shake: 0.36, lunge: 0.0, launch: 4.6
  },
  fat_romantic: {
    name: 'БУКЕТ-ГРАНАТА!', kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 0.96, recovery: 0.34,
    dmg: 33, range: 6.4, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true,
    kb: 8.6, stun: 0.72, shake: 0.56, lunge: 0.4, launch: 6.2
  },
  fat_dj: {
    name: 'БАС-ПУК!', kind: 'fatality', fatality: true, ranged: true, startup: 0.36, active: 0.64, recovery: 0.40,
    dmg: 34, range: 4.8, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true,
    kb: 9.8, stun: 0.78, shake: 0.64, lunge: 0.0, launch: 6.8
  },
  fat_broker: {
    name: 'ЗЕМЛЕТРЯСЕНИЕ!', kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 2.15, recovery: 0.36,
    dmg: 14, range: 12.0, height: 'low', hitZone: 'body', blood: 2, crunch: true, guardBreak: true,
    kb: 5.2, stun: 0.64, shake: 0.86, lunge: 0.0, launch: 5.6
  },
  // ---------- 21 Brand-New Cinematic Arena-Shaking Fatalities (3 New per Character -> 4 Total!) ----------
  // АЙТИШНИК (3 new)
  fat_it_laser:     { name: 'DDOS-ЛАЗЕР С ОРБИТЫ!',    kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.95, recovery: 0.36, dmg: 14, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 7.4, stun: 0.70, shake: 0.78, lunge: 0, launch: 5.8 },
  fat_it_bsod:      { name: 'СИНИЙ ЭКРАН СМЕРТИ!',     kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 1.85, recovery: 0.36, dmg: 16, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 8.6, stun: 0.74, shake: 0.88, lunge: 0, launch: 6.0 },
  fat_it_tornado:   { name: 'ВИХРЬ ГАДЖЕТОВ!',         kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 1.95, recovery: 0.34, dmg: 12, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 7.2, stun: 0.68, shake: 0.72, lunge: 0, launch: 6.8 },
  // КРИПТАН (3 new)
  fat_cr_rocket:    { name: 'ТУЗЕМУН-РАКЕТА!',         kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 2.15, recovery: 0.38, dmg: 16, range: 12, height: 'mid', hitZone: 'body', blood: 3, crunch: true, guardBreak: true, kb: 8.8, stun: 0.76, shake: 0.90, lunge: 0, launch: 7.6 },
  fat_cr_candle:    { name: 'КРАХ БИРЖИ -99%!',        kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.85, recovery: 0.36, dmg: 18, range: 12, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, kb: 8.4, stun: 0.72, shake: 0.88, lunge: 0, launch: 5.8 },
  fat_cr_bullion:   { name: 'ДОЖДЬ ЗОЛОТЫХ СЛИТКОВ!',  kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 2.05, recovery: 0.36, dmg: 12, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 7.8, stun: 0.70, shake: 0.84, lunge: 0, launch: 5.6 },
  // БАРИСТА (3 new)
  fat_ba_geyser:    { name: 'ЭСПРЕССО-ГЕЙЗЕР!',        kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 1.95, recovery: 0.36, dmg: 13, range: 12, height: 'low', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 6.8, stun: 0.68, shake: 0.82, lunge: 0, launch: 6.6 },
  fat_ba_tsunami:   { name: 'МАТЧА-ЦУНАМИ!',           kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.95, recovery: 0.36, dmg: 15, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 9.2, stun: 0.74, shake: 0.80, lunge: 0, launch: 5.8 },
  fat_ba_slashes:   { name: 'ТЫСЯЧА РАССЕЧЕНИЙ!',      kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 2.05, recovery: 0.38, dmg: 11, range: 12, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, kb: 8.4, stun: 0.76, shake: 0.86, lunge: 0, launch: 6.2 },
  // ЭСКОРТНИЦА (3 new)
  fat_gl_kiss:      { name: 'МЕГА-ПОЦЕЛУЙ!',           kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 1.90, recovery: 0.36, dmg: 18, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 9.0, stun: 0.76, shake: 0.84, lunge: 0, launch: 6.2 },
  fat_gl_meteor:    { name: 'КАБЛУК-МЕТЕОР!',          kind: 'fatality', fatality: true, ranged: true, startup: 0.36, active: 1.95, recovery: 0.36, dmg: 18, range: 12, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, kb: 8.8, stun: 0.76, shake: 0.92, lunge: 0, launch: 6.6 },
  fat_gl_paparazzi: { name: 'ОГЛУШЕНИЕ ПАПАРАЦЦИ!',    kind: 'fatality', fatality: true, ranged: true, startup: 0.28, active: 1.95, recovery: 0.34, dmg: 12, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 7.6, stun: 0.74, shake: 0.78, lunge: 0, launch: 5.4 },
  // ПРОШМАНДОВЕЦ (3 new)
  fat_ro_thorns:    { name: 'ШИПЫ ИЗ ПРЕИСПОДНЕЙ!',    kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 1.95, recovery: 0.36, dmg: 13, range: 12, height: 'low', hitZone: 'body', blood: 3, crunch: true, guardBreak: true, kb: 7.2, stun: 0.72, shake: 0.84, lunge: 0, launch: 6.4 },
  fat_ro_champagne: { name: 'ПУШКА ИЗ ШАМПАНСКОГО!',   kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.95, recovery: 0.36, dmg: 15, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 9.4, stun: 0.74, shake: 0.82, lunge: 0, launch: 6.0 },
  fat_ro_serenade:  { name: 'АККОРД РАЗБИТЫХ СЕРДЕЦ!', kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 1.95, recovery: 0.36, dmg: 13, range: 12, height: 'mid', hitZone: 'head', blood: 2, crunch: true, guardBreak: true, kb: 8.6, stun: 0.72, shake: 0.86, lunge: 0, launch: 5.8 },
  // ДИДЖЕЙ (3 new)
  fat_dj_drop:      { name: 'МЕГА-ДРОП 1000 КВТ!',     kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 2.05, recovery: 0.36, dmg: 15, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 9.6, stun: 0.76, shake: 0.92, lunge: 0, launch: 6.6 },
  fat_dj_vinyl:     { name: 'ВИНИЛОВАЯ ПИЛА!',         kind: 'fatality', fatality: true, ranged: true, startup: 0.30, active: 2.00, recovery: 0.34, dmg: 12, range: 12, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, kb: 8.2, stun: 0.72, shake: 0.80, lunge: 0, launch: 5.8 },
  fat_dj_lasers:    { name: 'ЛАЗЕРЫ БЕРГХАЙНА!',       kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 2.05, recovery: 0.36, dmg: 14, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 8.8, stun: 0.76, shake: 0.88, lunge: 0, launch: 6.2 },
  // МАКЛЕР (3 new)
  fat_br_wreck:     { name: 'СНОС ЗДАНИЯ!',            kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.95, recovery: 0.36, dmg: 18, range: 12, height: 'mid', hitZone: 'body', blood: 3, crunch: true, guardBreak: true, kb: 9.8, stun: 0.78, shake: 0.92, lunge: 0, launch: 6.6 },
  fat_br_cage:      { name: 'КЛЕТКА ИПОТЕКИ!',         kind: 'fatality', fatality: true, ranged: true, startup: 0.32, active: 2.05, recovery: 0.36, dmg: 15, range: 12, height: 'mid', hitZone: 'body', blood: 2, crunch: true, guardBreak: true, kb: 8.4, stun: 0.74, shake: 0.86, lunge: 0, launch: 6.0 },
  fat_br_slab:      { name: 'ПЛИТА $5000/МЕС!',        kind: 'fatality', fatality: true, ranged: true, startup: 0.34, active: 1.95, recovery: 0.36, dmg: 18, range: 12, height: 'mid', hitZone: 'head', blood: 3, crunch: true, guardBreak: true, kb: 8.6, stun: 0.76, shake: 0.94, lunge: 0, launch: 6.2 }
};

export const FATALITY_POOL = {
  glamour: [
    { move: 'fat_glamour',      title: 'ВЕРТУШКА СУМОЧКОЙ!',   shout: 'Сука!',   color: 0xff2e7a, cam: 'orbit_low',      pose: 'orig',    hint: 'Сумочка-вертушка с диким криком' },
    { move: 'fat_gl_kiss',      title: 'МЕГА-ПОЦЕЛУЙ!',        shout: 'Ах!',     color: 0xff1f68, cam: 'side_sweep',     pose: 'kiss',    hint: 'Гигантский неоновый поцелуй-взрыв' },
    { move: 'fat_gl_meteor',    title: 'КАБЛУК-МЕТЕОР!',       shout: 'Сука!',   color: 0xe638ff, cam: 'hero_sky',       pose: 'meteor',  hint: 'Удар каблуком с неба до трещин' },
    { move: 'fat_gl_paparazzi', title: 'ОГЛУШЕНИЕ ПАПАРАЦЦИ!', shout: 'Блядь!',  color: 0xfff0f8, cam: 'zoom_cuts',      pose: 'model',   hint: 'Шквал ослепляющих фотовспышек' }
  ],
  itguy: [
    { move: 'fat_itguy',        title: 'ОЧКИ-БУМЕРАНГ!',       shout: 'Бля!',    color: 0x38f2ff, cam: 'side_sweep',     pose: 'orig',    hint: 'Запуск очков как бумеранг' },
    { move: 'fat_it_laser',     title: 'DDOS-ЛАЗЕР С ОРБИТЫ!', shout: 'Пиздец!', color: 0x18ff6a, cam: 'orbit_low',      pose: 'hacker',  hint: 'Орбитальный матричный лазер' },
    { move: 'fat_it_bsod',      title: 'СИНИЙ ЭКРАН СМЕРТИ!',  shout: 'Блядь!',  color: 0x1f6bff, cam: 'crash_drop',     pose: 'summon',  hint: 'Гигантский BSOD с молниями' },
    { move: 'fat_it_tornado',   title: 'ВИХРЬ ГАДЖЕТОВ!',      shout: 'Ёпт!',    color: 0x00f0ff, cam: 'hero_sky',       pose: 'spin',    hint: 'Кибер-торнадо из гаджетов' }
  ],
  crypto: [
    { move: 'fat_crypto',       title: 'КРИПТО-ПУЗО!',         shout: 'Сука!',   color: 0xffca3a, cam: 'crash_drop',     pose: 'orig',    hint: 'Сейсмический удар пузом' },
    { move: 'fat_cr_rocket',    title: 'ТУЗЕМУН-РАКЕТА!',      shout: 'Пиздец!', color: 0xffae19, cam: 'hero_sky',       pose: 'summon',  hint: 'Запуск в космос и падение метеором' },
    { move: 'fat_cr_candle',    title: 'КРАХ БИРЖИ -99%!',     shout: 'Блядь!',  color: 0xff2838, cam: 'crash_drop',     pose: 'snap',    hint: 'Гигантская красная свеча с неба' },
    { move: 'fat_cr_bullion',   title: 'ДОЖДЬ СЛИТКОВ!',       shout: 'Сука!',   color: 0xffd740, cam: 'orbit_low',      pose: 'summon',  hint: 'Метеоритный град золотых слитков' }
  ],
  barista: [
    { move: 'fat_barista',      title: 'ПРИЗЫВ ДУХОВ!',        shout: 'Ааа!',    color: 0x4bffc4, cam: 'orbit_low',      pose: 'orig',    hint: 'Призыв 3 японских духов' },
    { move: 'fat_ba_geyser',    title: 'ЭСПРЕССО-ГЕЙЗЕР!',     shout: 'Бля!',    color: 0xd47634, cam: 'crash_drop',     pose: 'stomp',   hint: 'Кипящие столбы кофе и пара' },
    { move: 'fat_ba_tsunami',   title: 'МАТЧА-ЦУНАМИ!',        shout: 'Ааа!',    color: 0x2ee87c, cam: 'side_sweep',     pose: 'summon',  hint: 'Изумрудная волна матча с сакурой' },
    { move: 'fat_ba_slashes',   title: 'ТЫСЯЧА РАССЕЧЕНИЙ!',   shout: 'Сука!',   color: 0xff7eb6, cam: 'blackout_slash', pose: 'slash',   hint: 'Темнота и 5 аниме-разрезов' }
  ],
  romantic: [
    { move: 'fat_romantic',     title: 'БУКЕТ-ГРАНАТА!',       shout: 'Пиздец!', color: 0xff5a2b, cam: 'side_sweep',     pose: 'orig',    hint: 'Взрывной бросок букета' },
    { move: 'fat_ro_thorns',    title: 'ШИПЫ ИЗ ПРЕИСПОДНЕЙ!', shout: 'Бля!',    color: 0xe62048, cam: 'orbit_low',      pose: 'kneel',   hint: 'Гигантские шипастые лианы из земли' },
    { move: 'fat_ro_champagne', title: 'ПУШКА ШАМПАНСКОГО!',   shout: 'Ёпт!',    color: 0xffd54f, cam: 'side_sweep',     pose: 'cannon',  hint: 'Реактивная пробка и золотой салют' },
    { move: 'fat_ro_serenade',  title: 'АККОРД СЕРДЕЦ!',       shout: 'Ааа!',    color: 0xff3da8, cam: 'zoom_cuts',      pose: 'guitar',  hint: 'Рок-аккорд, сотрясающий квартал' }
  ],
  dj: [
    { move: 'fat_dj',           title: 'БАС-ПУК!',             shout: 'Блядь!',  color: 0x7dff2e, cam: 'crash_drop',     pose: 'orig',    hint: 'Громкий убойный саб-бас пук' },
    { move: 'fat_dj_drop',      title: 'МЕГА-ДРОП 1000 КВТ!',  shout: 'Пиздец!', color: 0x4cff1a, cam: 'rave_strobe',    pose: 'rave',    hint: 'Гигантские сабвуферы и кислотный дроп' },
    { move: 'fat_dj_vinyl',     title: 'ВИНИЛОВАЯ ПИЛА!',      shout: 'Бля!',    color: 0xff3864, cam: 'zoom_cuts',      pose: 'spin',    hint: 'Три раскалённых виниловых диска' },
    { move: 'fat_dj_lasers',    title: 'ЛАЗЕРЫ БЕРГХАЙНА!',    shout: 'Сука!',   color: 0x00e5ff, cam: 'blackout_slash', pose: 'rave',    hint: 'Отключение фонарей и 8 клубных лазеров' }
  ],
  broker: [
    { move: 'fat_broker',       title: 'ЗЕМЛЕТРЯСЕНИЕ!',       shout: 'Пиздец!', color: 0xff8c24, cam: 'crash_drop',     pose: 'orig',    hint: 'Мощное землетрясение на пару секунд' },
    { move: 'fat_br_wreck',     title: 'СНОС ЗДАНИЯ!',         shout: 'Сука!',   color: 0xff6d1f, cam: 'side_sweep',     pose: 'phone',   hint: 'Гигантский чугунный шар-баба' },
    { move: 'fat_br_cage',      title: 'КЛЕТКА ИПОТЕКИ!',      shout: 'Блядь!',  color: 0xff2b38, cam: 'orbit_low',      pose: 'summon',  hint: 'Бетонная клетка и взрыв договоров' },
    { move: 'fat_br_slab',      title: 'ПЛИТА $5000/МЕС!',     shout: 'Пиздец!', color: 0xffb326, cam: 'hero_sky',       pose: 'summon',  hint: 'Бетонная плита ценника с неба' }
  ]
};
export const FATALITIES = Object.fromEntries(Object.entries(FATALITY_POOL).map(([k, list]) => [k, list[0]]));
export const FATALITY_BY_MOVE = Object.fromEntries(Object.values(FATALITY_POOL).flat().map(f => [f.move, f]));

export function pickNextFatality(f) {
  const pool = FATALITY_POOL[f.def.id] || FATALITY_POOL.itguy;
  if (!f.fatBag || f.fatBag.length === 0) {
    const idxs = pool.map((_, i) => i);
    for (let i = idxs.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
    }
    // Avoid playing the exact same fatality twice in a row across bag refills!
    if (f.lastFatMove && pool[idxs[idxs.length - 1]].move === f.lastFatMove && idxs.length > 1) {
      [idxs[0], idxs[idxs.length - 1]] = [idxs[idxs.length - 1], idxs[0]];
    }
    f.fatBag = idxs;
  }
  const chosen = pool[f.fatBag.pop()];
  f.lastFatMove = chosen.move;
  return chosen;
}
