// Aegis & Ash: Fortress Siege — season leaderboard (ES module).
// Real-time Top 50 (Firestore listener), the player's exact global rank (myRank callable) and the season countdown.
// XSS-safe by construction: every element is made with createElement, every text goes through textContent, the only
// attributes set are fixed class names and dir/role values, and colours are checked against a strict hex pattern.
// Player names come from the server (already allowlist-validated) and are still treated as untrusted text.

const HEX = /^#[0-9a-f]{6}$/i;
const FRAMES = new Set(['gold', 'silver']);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

// mountLeaderboard(container, { fb, T, season: { id, end }, me: uid, myRank(), ranks: [{ name, color }], colors: Set of
//   name-colour ids, titleName(id) → localized title text, onError(e) })
// Returns { close() }: stops the listener and the countdown and removes the panel.
export function mountLeaderboard(root, o) {
  const T = typeof o.T === 'function' ? o.T : (ar, en) => en;
  // A sentence with {name} placeholders (word order differs between languages); values are plain text.
  const TV = (ar, en, v) => T(ar, en).replace(/\{(\w+)\}/g, (m, k) => (v && v[k] !== undefined ? String(v[k]) : m));
  const lang = document.documentElement.lang || 'en';
  const nf = new Intl.NumberFormat(lang);
  const ranks = Array.isArray(o.ranks) ? o.ranks : [];
  const colors = o.colors instanceof Set ? o.colors : new Set(['steel']);
  const titleName = typeof o.titleName === 'function' ? o.titleName : () => '';
  const season = o.season && typeof o.season.id === 'string' ? o.season : null;
  let closed = false, unsub = null, tick = 0, rankT = 0, rankBusy = false;

  const box = el('section', 'lb');
  const head = el('header', 'lb-head');
  head.append(el('h2', 'h2 lb-title', T('لوحة صدارة الموسم', 'Season leaderboard')));
  const clock = el('div', 'lb-clock');
  clock.setAttribute('role', 'timer');
  head.append(clock);
  const mine = el('div', 'lb-me plate');
  mine.setAttribute('aria-live', 'polite');
  const list = el('ol', 'lb-list');
  const empty = el('p', 'lb-empty small mute', T('لا معارك تنافسية في هذا الموسم بعد. كن أول من يتصدر.', 'No ranked battles this season yet. Be the first on the board.'));
  empty.hidden = true;
  const note = el('p', 'lb-note small mute', T('أفضل 50 في نهاية الموسم يحصلون على مكافآت، ثم تُخفّض الكؤوس إلى منتصف المسافة نحو 1000.', 'The top 50 at the end of the season earn rewards, then trophies move halfway back to 1000.'));
  box.append(head, mine, list, empty, note);
  root.append(box);

  if (!season || !o.fb) {
    mine.textContent = T('تعذّر تحميل اللوحة.', 'Could not load the board.');
    return { close() { box.remove(); } };
  }

  // Season countdown
  const two = (n) => String(n).padStart(2, '0');
  const renderClock = () => {
    const left = Math.max(0, (+season.end || 0) - Date.now());
    if (!left) { clock.textContent = T('الموسم ينتهي الآن…', 'The season is ending…'); return; }
    const s = Math.floor(left / 1000), d = Math.floor(s / 86400), hh = Math.floor((s % 86400) / 3600), mm = Math.floor((s % 3600) / 60);
    const hms = two(hh) + ':' + two(mm) + ':' + two(s % 60);
    clock.textContent = TV('ينتهي الموسم بعد {t}', 'Season ends in {t}', { t: d ? TV('{d} ي {hms}', '{d}d {hms}', { d: nf.format(d), hms }) : hms });
  };
  renderClock();
  tick = setInterval(renderClock, 1000);

  // The player's exact rank (server-side count; throttled because it is a rate-limited call)
  const renderMine = (r) => {
    mine.textContent = '';
    if (!r || r.rank === null) { mine.append(el('span', '', T('لم تخض معركة تنافسية في هذا الموسم بعد.', 'You have not fought a ranked battle this season yet.'))); return; }
    mine.append(el('span', 'lb-me-l', T('ترتيبك العالمي', 'Your global rank')), el('b', 'lb-me-n', '#' + nf.format(r.rank)),
      el('span', 'lb-me-of', TV('من {n}', 'of {n}', { n: nf.format(r.total) })), el('span', 'lb-me-t', TV('{n} كأساً', '{n} trophies', { n: nf.format(r.trophies) })));
  };
  const refreshRank = () => {
    const now = Date.now();
    if (closed || rankBusy || now - rankT < 15000 || typeof o.myRank !== 'function') return;
    rankBusy = true; rankT = now;
    o.myRank().then((r) => { if (!closed) renderMine(r); }, (e) => { if (!closed) { mine.textContent = T('تعذّر حساب ترتيبك الآن.', 'Your rank could not be loaded right now.'); if (o.onError) o.onError(e); } })
      .finally(() => { rankBusy = false; });
  };
  mine.textContent = T('جارٍ حساب ترتيبك…', 'Finding your rank…');
  refreshRank();

  // Top 50, live
  const row = (p, i) => {
    const li = el('li', 'lb-row' + (p.uid === o.me ? ' me' : '') + (i === 0 ? ' top1' : i < 10 ? ' top10' : ''));
    const n = el('span', 'lb-n', nf.format(i + 1));
    const who = el('span', 'lb-who');
    // Colour and title are ids from the server, mapped to fixed classes and the game's own texts. A lapsed VIP's
    // colour and title stop showing even before the server clears them.
    const vip = (+p.vipUntil || 0) > Date.now();
    const color = colors.has(p.nameColor) && (p.nameColor !== 'fire' || vip) ? p.nameColor : 'steel';
    const name = el('span', 'lb-name nc-' + color + (FRAMES.has(p.frame) ? ' fr-' + p.frame : ''), typeof p.username === 'string' ? p.username.slice(0, 24) : '?');
    name.setAttribute('dir', 'auto');
    who.append(name);
    const tl = typeof p.title === 'string' && /^[a-z]{1,12}$/.test(p.title) && (p.title !== 'marshal' || vip) ? titleName(p.title) : '';
    if (tl) who.append(el('span', 'lb-tl idttl ttl-' + p.title, tl));
    const ti = Math.min(ranks.length - 1, Math.max(0, p.rankTier | 0)), rk = ranks[ti];
    const tier = el('span', 'lb-tier', rk ? rk.name : '');
    if (rk && HEX.test(rk.color)) tier.style.setProperty('--tier', rk.color);
    const wl = el('span', 'lb-wl', TV('{w}ف · {l}خ', '{w}W · {l}L', { w: nf.format(p.wins | 0), l: nf.format(p.losses | 0) }));
    const t = el('b', 'lb-t', nf.format(Math.max(0, p.trophies | 0)));
    li.append(n, who, tier, wl, t);
    return li;
  };
  unsub = o.fb.watchTop(season.id, 50, (rows) => {
    if (closed) return;
    list.replaceChildren(...rows.map(row));
    empty.hidden = rows.length > 0;
    refreshRank();
  }, (e) => { if (!closed) { empty.hidden = false; empty.textContent = T('تعذّر تحميل اللوحة.', 'Could not load the board.'); if (o.onError) o.onError(e); } });

  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(tick);
      if (unsub) unsub();
      box.remove();
    }
  };
}
