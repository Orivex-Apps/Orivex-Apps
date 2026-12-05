// Aegis & Ash: Fortress Siege — online play client (ES module).
//
// Everything lives in this module's closure: the Firebase services, the profile, the matchmaking state and the match
// sessions. Nothing is put on window. The game (a classic script, itself wrapped in a closure) and this module meet
// through one DOM event: the module announces its frozen API with "aegis:online", the game answers with attach(kit),
// a frozen set of the game's own network functions (packet codec, command validation, translations).
//
// Trust model: the browser is never believed. A battle is lockstep — both players run the same deterministic
// simulation and only exchange commands — and the server replays the whole battle from the seed and every packet to
// decide the result. The state hashes exchanged here only detect tampering or desync early; they decide nothing.
import { connect, isConfigured, EMULATOR } from './firebase-config.js';
import { mountLeaderboard } from './leaderboard-ui.js';

const CUTS = [['القسم 0:', 'القسم 1ب:'], ['القسم 3-أ:', 'القسم 5:']];   // the simulation sections (tools/online/sim-extract.js)
const MATCH_RE = /^[A-Za-z0-9]{20}$/, CODE_RE = /^[A-HJ-NP-Z2-9]{4}$/, SUPPORT_RE = /^ORX-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
const SAVE_RE = /^AAS[12]\.[A-Za-z0-9_-]+\.[0-9a-z]{1,8}$/;
const FRAMES = new Set(['gold', 'silver']);
const COLORS = new Set(['steel', 'bronze', 'olive', 'gold', 'fire', 'emblue']);
const TITLES = new Set(['recruit', 'seas', 'skies', 'arena', 'supporter', 'marshal', 'duelist', 'overlord']);
const VIP_PRODUCT = 'orivex_aegis_vip_monthly';

let KIT = null, FB = null, SIM = null;
let state = { profile: null, season: null, config: null, account: 'guest', outdated: false };
let priv = null, privUnsub = null, profUnsub = null;
const privWatch = new Set(), profWatch = new Set();
let active = null;

const T = (ar, en) => (KIT ? KIT.T(ar, en) : en);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const err = (code, reason) => Object.assign(new Error(reason || code), { code, reason: reason || code });

// ---------- Simulation fingerprint (must equal the server's SIM_HASH) ----------
function fnv(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(16).padStart(8, '0');
}
function computeSimHash() {
  const el = Array.from(document.scripts).find((s) => !s.src && !s.type && s.text.indexOf(CUTS[0][0]) >= 0);
  if (!el) return null;
  const s = el.text, banner = (label) => { const i = s.indexOf(label); return i < 0 ? -1 : s.lastIndexOf('/* ====', i); };
  const parts = [];
  for (const [a, b] of CUTS) {
    const i = banner(a), j = banner(b);
    if (i < 0 || j < 0) return null;
    parts.push(s.slice(i, j));
  }
  return fnv(parts.join('\n'));
}

// ---------- Values from the server, re-checked before the game sees them ----------
function cleanCard(c) {
  c = c && typeof c === 'object' ? c : {};
  const house = Number.isInteger(c.house) && c.house >= 0 && c.house < 64 ? c.house : null;
  return Object.freeze({
    uid: typeof c.uid === 'string' ? c.uid : null,
    name: typeof c.name === 'string' ? c.name.slice(0, 24) : '',
    trophies: Math.max(0, c.trophies | 0), tier: Math.min(7, Math.max(0, c.tier | 0)),
    frame: FRAMES.has(c.frame) ? c.frame : null, title: TITLES.has(c.title) ? c.title : null,
    color: COLORS.has(c.color) ? c.color : 'steel', house
  });
}
const idList = (a, set) => (Array.isArray(a) ? a.filter((x) => set.has(x)) : []);
const num = (v) => Math.max(0, Math.min(1e9, v | 0));
function cleanProfile(p) {
  if (!p || typeof p !== 'object') return null;
  const o = p.owned && typeof p.owned === 'object' ? p.owned : {}, g = p.progress && typeof p.progress === 'object' ? p.progress : null;
  const need = g && g.need && typeof g.need === 'object' ? g.need : {};
  return {
    uid: String(p.uid || ''), username: typeof p.username === 'string' ? p.username.slice(0, 24) : '', nameSet: !!p.nameSet,
    trophies: Math.max(0, p.trophies | 0), rankTier: Math.min(7, Math.max(0, p.rankTier | 0)), peak: p.peak | 0,
    wins: p.wins | 0, losses: p.losses | 0, draws: p.draws | 0, streak: p.streak | 0, seasonId: String(p.seasonId || ''), active: !!p.active,
    unlockedRewards: Array.isArray(p.unlockedRewards) ? p.unlockedRewards.filter((x) => typeof x === 'string' && /^[a-z]+(:[a-z]+){1,2}$/.test(x)) : [],
    frame: FRAMES.has(p.frame) ? p.frame : null, title: TITLES.has(p.title) ? p.title : null,
    nameColor: COLORS.has(p.nameColor) ? p.nameColor : 'steel',
    // Only ensureProfile sends what the player owns; a live profile update keeps the last known lists.
    owned: p.owned ? { colors: idList(o.colors, COLORS), titles: idList(o.titles, TITLES) } : null,
    progress: g ? { peak: num(g.peak), naval: num(g.naval), air: num(g.air), land: num(g.land), duels: num(g.duels),
      need: { goldPeak: num(need.goldPeak), legendPeak: num(need.legendPeak), thWins: num(need.thWins), duels: num(need.duels) } } : null,
    supporter: !!p.supporter, vipUntil: Math.max(0, +p.vipUntil || 0)
  };
}
function parseLo(text, th, rules) {
  if (typeof text !== 'string' || text.length > 20000) return null;
  try { const r = KIT.cleanLoadout(JSON.parse(text), th, rules); return r && r.lo ? r.lo : null; } catch (e) { return null; }
}
// A settled match from this player's side.
function outcome(m, side) {
  const r = (m && m.result) || {}, other = side === 'a' ? 'b' : 'a';
  const d = r.delta || {}, t = r.trophies || {};
  return Object.freeze({
    status: m.status === 'void' ? 'void' : 'done', won: !!r.winner && r.winner === side, lost: !!r.winner && r.winner === other,
    draw: m.status !== 'void' && !r.winner, how: String(r.how || ''), reason: String(r.reason || ''), ranked: !!r.ranked,
    delta: d[side] | 0, trophies: t[side] | 0, time: +r.time || 0
  });
}

// ---------- Profile and account ----------
function watchPrivate(cb) { privWatch.add(cb); if (priv) cb(priv); return () => privWatch.delete(cb); }
// Signs in (a guest account the first time) and loads the profile. The game calls this in the background after the
// main menu, so the profile, cloud save and identity are ready before the player opens anything online. A page whose
// simulation differs from the server's (an old cached copy) still gets its profile and cloud save, but no matches.
let starting = null;
function start() {
  if (!starting) starting = doStart().finally(() => { starting = null; });
  return starting;
}
async function doStart() {
  if (!KIT) throw err('not-ready');
  if (!isConfigured()) throw err('not-configured');
  if (!SIM) SIM = computeSimHash();
  FB = await connect();
  const r = await FB.call('ensureProfile', {});
  state = {
    profile: cleanProfile(r.profile), season: copy(r.season), config: copy(r.config), account: r.account === 'linked' ? 'linked' : 'guest',
    outdated: !SIM || r.simHash !== SIM
  };
  const uid = FB.uid();
  if (privUnsub) privUnsub();
  priv = null;
  const first = new Promise((res) => {
    const t = setTimeout(res, 4000);
    const off = watchPrivate(() => { clearTimeout(t); off(); res(); });
  });
  privUnsub = FB.watchDoc('private/' + uid, (d) => { priv = d || {}; for (const cb of Array.from(privWatch)) cb(priv); });
  await first;
  if (profUnsub) profUnsub();
  profUnsub = FB.watchDoc('players/' + uid, (d) => {
    const p = cleanProfile(d);
    if (!p) return;
    const old = state.profile;
    if (old) { p.owned = p.owned || old.owned; p.progress = p.progress || old.progress; }
    state.profile = p;
    for (const cb of profWatch) cb(copy(p));
  });
  for (const cb of Array.from(userWatch)) cb(snapshot());
  return snapshot();
}
const userWatch = new Set();
const needLive = () => { if (!FB || !state.profile) throw err('not-ready'); if (state.outdated) throw err('outdated'); };
// The match this player is still in (after a reload), if any.
const pendingMatch = () => (priv && typeof priv.match === 'string' && MATCH_RE.test(priv.match) ? priv.match : null);
const snapshot = () => copy({ profile: state.profile, season: state.season, config: state.config, account: state.account, outdated: state.outdated, pending: pendingMatch() });

async function setName(name) {
  if (typeof name !== 'string') throw err('invalid-argument', 'name');
  const r = await FB.call('setUsername', { name: name.normalize('NFKC').trim().slice(0, 32) });
  return { username: String(r.username || '') };
}
async function setIdentity(color, title) {
  if (!COLORS.has(color) || (title !== null && !TITLES.has(title))) throw err('invalid-argument', 'color');
  const r = await FB.call('setIdentity', { color, title });
  return { color: COLORS.has(r.color) ? r.color : 'steel', title: TITLES.has(r.title) ? r.title : null };
}
// ---------- Accounts: link the guest to Google or e-mail, or sign in to an existing account ----------
const account = () => (FB ? FB.account() : { guest: true, providers: [], email: null });
async function after(r) { if (r && r.ok) await start(); return r; }
const linkGoogle = async () => after(await FB.linkGoogle());
const linkEmail = async (email, pass) => after(await FB.linkEmail(String(email || '').trim(), pass));
const signInEmail = async (email, pass) => after(await FB.signInEmail(String(email || '').trim(), pass));
const signInGoogle = async () => after(await FB.signInGoogle());
const resetPassword = (email) => FB.resetPassword(String(email || '').trim());
const switchAccount = async () => after(await FB.switchAccount());
async function signOut() { await FB.signOutToGuest(); return after({ ok: true }); }

// ---------- Cloud save (the single-player progress; written only through the cloudSave function) ----------
async function cloudLoad() {
  const d = await FB.getDoc('saves/' + FB.uid());
  if (!d || typeof d.code !== 'string' || !SAVE_RE.test(d.code)) return null;
  return { code: d.code, at: Math.max(0, +d.at || 0), level: num(d.level), stages: num(d.stages), savedAt: Math.max(0, +d.savedAt || 0) };
}
async function cloudSave(code, base, force) {
  if (typeof code !== 'string' || !SAVE_RE.test(code)) throw err('invalid-argument', 'save');
  const r = await FB.call('cloudSave', { code, base: Math.max(0, +base || 0), force: force === true }, { timeout: 30000 });
  if (r && r.conflict) return { conflict: { at: Math.max(0, +r.conflict.at || 0), level: num(r.conflict.level), stages: num(r.conflict.stages), savedAt: Math.max(0, +r.conflict.savedAt || 0) } };
  return { at: Math.max(0, +(r && r.at) || 0) };
}
// ---------- Supporter codes and the Google Play subscription ----------
async function redeemCode(raw) {
  // "orx bh5e rwq9", "ORXBH5ERWQ9" and "BH5E-RWQ9" all mean ORX-BH5E-RWQ9.
  const t = String(raw || '').slice(0, 40).toUpperCase().replace(/[^A-Z0-9]/g, ''), m = /^(?:ORX)?([A-Z0-9]{4})([A-Z0-9]{4})$/.exec(t);
  const code = m ? 'ORX-' + m[1] + '-' + m[2] : t;
  if (!SUPPORT_RE.test(code)) throw err('invalid-argument', 'support-code');
  const r = await FB.call('redeemCode', { code });
  await start();
  return { supporter: !!(r && r.supporter), items: idList((r && r.items) || [], new Set(Array.from(COLORS, (c) => 'color:' + c).concat(Array.from(TITLES, (t) => 'title:' + t)))) };
}
async function verifyPlay(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._:-]{20,800}$/.test(token)) throw err('invalid-argument', 'purchase');
  const r = await FB.call('verifyPlay', { token, product: VIP_PRODUCT });
  if (r && r.active) await start();
  return { active: !!(r && r.active), until: Math.max(0, +(r && r.until) || 0) };
}

async function rankedDesigns() {
  const d = await FB.getDoc('loadouts/' + FB.uid());
  if (!d || !d.ok) return null;
  const out = {};
  for (const th of ['land', 'naval', 'air']) out[th] = parseLo(d[th], th, 'ranked');
  return out;
}
async function saveRankedDesigns(los) { needLive(); return FB.call('saveRankedLoadouts', { los, simHash: SIM }); }
async function myRank() { const r = await FB.call('myRank', {}); return { rank: r.rank == null ? null : r.rank | 0, total: r.total | 0, trophies: r.trophies | 0 }; }
async function claimGrants() {
  const r = await FB.call('claimGrants', {});
  return (Array.isArray(r.grants) ? r.grants : []).map((g) => ({
    season: String(g.season || ''), rank: g.rank | 0, coins: Math.max(0, Math.min(5000, g.coins | 0)),
    items: (Array.isArray(g.items) ? g.items : []).filter((x) => typeof x === 'string' && /^[a-z]+(:[a-z]+){1,2}$/.test(x))
  }));
}

// ---------- Matchmaking ----------
// onState({ state: 'waiting', wait } | { state: 'matched', match } | { state: 'idle' } | { state: 'error', error })
// Matchmaking needs a signed-in, up-to-date page; otherwise the error is reported through onState.
function refused(onState) {
  try { needLive(); return null; } catch (e) { setTimeout(() => onState({ state: 'error', error: e }), 0); return { cancel: async () => {} }; }
}
function findMatch(mode, los, onState) {
  const no = refused(onState);
  if (no) return no;
  let stopped = false, timer = 0;
  const t0 = Date.now();
  const stop = () => { stopped = true; clearTimeout(timer); unwatch(); };
  const matched = (mid) => { if (stopped || !MATCH_RE.test(mid)) return; stop(); onState({ state: 'matched', match: mid }); };
  const unwatch = watchPrivate((p) => { if (p && p.match) matched(p.match); });
  const fail = (e) => {
    if (stopped) return;
    if (e && e.code === 'resource-exhausted') { schedule(4000); return; }
    stop(); onState({ state: 'error', error: e });
  };
  const handle = (r) => {
    if (stopped) return;
    if (r && r.state === 'matched') matched(r.match);
    else if (r && r.state === 'idle') { stop(); onState({ state: 'idle' }); }
    else { onState({ state: 'waiting', wait: Date.now() - t0 }); schedule(3000); }
  };
  const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(() => { if (!stopped) FB.call('pollQueue', {}).then(handle, fail); }, ms); };
  FB.call('joinQueue', { mode, los: mode === 'casual' ? los : null, simHash: SIM }).then(handle, fail);
  return {
    async cancel() {
      if (stopped) return;
      stop();
      try { const r = await FB.call('leaveQueue', {}); if (r && r.state === 'matched' && MATCH_RE.test(r.match)) onState({ state: 'matched', match: r.match, late: true }); } catch (e) { /* the sweep drops it */ }
    }
  };
}
// onState({ state: 'room', code, expiresAt } | { state: 'matched', match } | { state: 'error', error })
function createRoom(theater, lo, onState) {
  const no = refused(onState);
  if (no) return no;
  let stopped = false, unwatch = () => {};
  FB.call('createRoom', { theater, lo, simHash: SIM }).then((r) => {
    if (stopped) { FB.call('cancelRoom', {}).catch(() => {}); return; }
    if (!r || !CODE_RE.test(r.code)) { onState({ state: 'error', error: err('internal') }); return; }
    onState({ state: 'room', code: r.code, expiresAt: +r.expiresAt || 0 });
    unwatch = watchPrivate((p) => { if (!stopped && p && p.match && MATCH_RE.test(p.match)) { stopped = true; unwatch(); onState({ state: 'matched', match: p.match }); } });
  }, (e) => { if (!stopped) onState({ state: 'error', error: e }); });
  return {
    async cancel() {
      if (stopped) return;
      stopped = true; unwatch();
      try { const r = await FB.call('cancelRoom', {}); if (r && r.state === 'matched' && MATCH_RE.test(r.match)) onState({ state: 'matched', match: r.match, late: true }); } catch (e) { /* expires on its own */ }
    }
  };
}
// Room codes are typed (or pasted) by people as "ORX-K7Q2", "orx k7q2", "K7Q2" or a whole invite link: take the
// room= value of a link, drop the ORX prefix (O is not in the code alphabet, but R and X are), upper-case, drop
// anything outside the alphabet, then require exactly 4.
function cleanCode(s) {
  let t = String(s || '').slice(0, 300).toUpperCase();
  const m = /[?&]ROOM=([A-Z0-9-]{1,16})/.exec(t);
  if (m) t = m[1];
  t = t.replace(/^[^A-Z0-9]*ORX(?=[^A-Z0-9]|[A-HJ-NP-Z2-9]{4}$)/, '');
  return t.replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 4);
}
async function joinRoom(code, los) {
  needLive();
  code = cleanCode(code);
  if (!CODE_RE.test(code)) throw err('invalid-argument', 'code');
  const r = await FB.call('joinRoom', { code, los, simHash: SIM });
  if (!r || !MATCH_RE.test(r.match)) throw err('internal');
  return { match: r.match };
}

// ---------- Match sessions ----------
// Shared by live and async: command queue (validated exactly as the server will decode it) and packet building.
class Base {
  #q = [];
  constructor(info, nonce) { this.info = info; this.nonce = nonce; this.settled = null; this.onSettled = null; this.onTaunt = null; this.onStatus = null; this.hash = null; this.tauntId = null; this.tauntT = 0; }
  // A command from the HUD. It is encoded and decoded with the server's codec first, so the game applies exactly
  // what the server will replay; anything that does not survive the round trip is dropped.
  send(cmd) {
    if (!Array.isArray(cmd) || this.settled) return 0;
    const back = KIT.decodeCmd(KIT.encodeCmd(cmd));
    if (!back) return 0;
    if (this.#q.length < 64) this.#q.push(back);
    return 1;
  }
  // Up to NET.maxCmds commands that fit in one packet (with room for the hash and taunt suffixes).
  takeCmds() {
    const out = [];
    let len = 0;
    while (this.#q.length && out.length < KIT.NET.maxCmds) {
      const s = KIT.encodeCmd(this.#q[0]);
      if (len + s.length + 1 > KIT.NET.maxLen - 40) break;
      out.push(this.#q.shift());
      len += s.length + 1;
    }
    return out;
  }
  noteHash(turn, h) { this.hash = [turn, h]; }
  taunt(id) {
    const now = Date.now();
    if (!Number.isInteger(id) || id < 0 || id > 9 || now - this.tauntT < 4000) return false;
    this.tauntT = now; this.tauntId = id;
    return true;
  }
  packet(cmds) {
    const p = KIT.packTurn(cmds, this.hash, this.tauntId);
    this.hash = null; this.tauntId = null;
    return p;
  }
  settle(m) {
    if (this.settled) return;
    this.settled = outcome(m, this.info.side);
    this.close();
    if (this.onSettled) this.onSettled(this.settled);
  }
  // Submits the end of the battle; retries while the server is still waiting for packets.
  async finish(extra) {
    for (let i = 0; i < 40 && !this.settled; i++) {
      try {
        const r = await FB.call('submitResult', Object.assign({ match: this.info.id, nonce: this.nonce }, extra || {}), { limited: true, timeout: 120000 });
        if (r && r.status && r.status !== 'live') { this.settle(r); break; }
      } catch (e) {
        if (e && ['permission-denied', 'not-found', 'invalid-argument', 'failed-precondition'].includes(e.code)) throw e;
      }
      await sleep(i < 5 ? 2000 : 5000);
    }
    if (!this.settled) throw err('unavailable');
    return this.settled;
  }
  close() {}
}

// Live lockstep over the Realtime Database: live/{match}/s/{uid}/t<turn> holds one write-once packet per turn.
class LiveSession extends Base {
  #db; #base; #uid; #foe; #mine = new Map(); #theirs = new Map(); #sent; #ready = {}; #foeHb = 0; #offset = 0;
  #myH = new Map(); #foeH = new Map(); #desync = false; #stall = 0; #lastFoe = 0; #timer = 0; #unsubs = []; #claimT = 0; #closed = false;
  constructor(info, nonce, db) {
    super(info, nonce);
    this.#db = db; this.#base = 'live/' + info.id; this.#uid = FB.uid(); this.#foe = info.foe.uid;
    this.#sent = KIT.NET.delay - 1;
  }
  async open() {
    const L = (p) => FB.live(this.#db, this.#base + p);
    this.#offset = await FB.serverOffset(this.#db);
    // Packets this player already sent (a reload mid-match): restore them before sending anything new.
    const own = (await FB.getVal(L('/s/' + this.#uid))) || {};
    if (this.#closed) return this;     // gave up (openMatch's time limit) while waiting
    for (const k of Object.keys(own)) {
      const n = /^t(\d{1,4})$/.exec(k);
      if (!n) continue;
      const p = KIT.unpackTurn(own[k]);
      this.#mine.set(+n[1], p ? p.cmds : []);
      if (+n[1] > this.#sent) this.#sent = +n[1];
    }
    this.#unsubs.push(FB.onChild(L('/s/' + this.#foe), (k, v) => this.#onFoe(k, v)));
    this.#unsubs.push(FB.onValue(L('/r'), (v) => { this.#ready = v && typeof v === 'object' ? v : {}; }));
    this.#unsubs.push(FB.onValue(L('/hb/' + this.#foe), (v) => { this.#foeHb = +v || 0; }));
    this.#unsubs.push(FB.watchDoc('matches/' + this.info.id, (m) => { if (m && m.status && m.status !== 'live') this.settle(m); }));
    try { await FB.setOnce(L('/r/' + this.#uid), SIM); } catch (e) { /* already marked ready */ }
    const beat = () => { if (!this.#closed) FB.setOnce(L('/hb/' + this.#uid), FB.stamp()).catch(() => {}); };
    beat();
    this.#timer = setInterval(() => { beat(); this.#watchdog(); }, 4000);
    return this;
  }
  #onFoe(k, v) {
    const n = /^t(\d{1,4})$/.exec(k);
    if (!n) return;
    const p = KIT.unpackTurn(v);      // a malformed packet counts as empty, exactly as on the server
    this.#theirs.set(+n[1], p ? p.cmds : []);
    this.#lastFoe = Date.now();
    if (p && p.h) { this.#foeH.set(p.h[0], p.h[1]); this.#cmpHash(p.h[0]); }
    if (p && p.q !== null && this.onTaunt) this.onTaunt(p.q);
  }
  #cmpHash(turn) {
    const a = this.#myH.get(turn), b = this.#foeH.get(turn);
    if (a && b && a !== b && !this.#desync) { this.#desync = true; if (this.onStatus) this.onStatus(this.status()); }
  }
  noteHash(turn, h) { super.noteHash(turn, h); this.#myH.set(turn, h); this.#cmpHash(turn); }
  ready() { return !!(this.#ready[this.#uid] && this.#ready[this.#foe]); }
  // Called at the start of every turn: sends this player's packet for turn n + delay (once).
  advance(n) {
    const t = n + KIT.NET.delay;
    while (this.#sent < t && !this.#closed) {
      const turn = ++this.#sent, cmds = turn === t ? this.takeCmds() : [];
      this.#mine.set(turn, cmds);
      FB.setOnce(FB.live(this.#db, this.#base + '/s/' + this.#uid + '/t' + turn), this.packet(cmds)).catch(() => { /* RTDB retries while connected */ });
    }
  }
  // Both players' commands for turn n in board order [left, right], or null while the opponent's packet is missing.
  pair(n) {
    if (n < KIT.NET.delay) { this.#stall = 0; return [[], []]; }
    const m = this.#mine.get(n), f = this.#theirs.get(n);
    if (m === undefined || f === undefined) { if (!this.#stall) this.#stall = Date.now(); return null; }
    this.#stall = 0;
    return this.info.side === 'a' ? [m, f] : [f, m];
  }
  // How many turns are ready to simulate beyond n (a reload catches up quickly).
  ahead(n) { let k = 0; while (this.#theirs.has(n + k) && this.#mine.has(n + k)) k++; return k; }
  status() {
    const now = Date.now() + this.#offset;
    return { stalled: !!this.#stall && Date.now() - this.#stall > 600, foeAge: this.#foeHb ? Math.max(0, (now - this.#foeHb) / 1000) : null, desync: this.#desync, ready: this.ready() };
  }
  // A silent opponent loses by forfeit (the server checks the heartbeats itself).
  #watchdog() {
    if (this.settled || this.#closed) return;
    const st = this.status();
    if (this.onStatus) this.onStatus(st);
    const silent = st.foeAge === null ? Date.now() - this.info.created > 62000 : st.foeAge > 26;
    if (silent && (st.stalled || !st.ready) && Date.now() - this.#claimT > 9000) {
      this.#claimT = Date.now();
      FB.call('claimForfeit', { match: this.info.id, nonce: this.nonce }, { limited: true, timeout: 120000 })
        .then((r) => { if (r && r.status && r.status !== 'live') this.settle(r); }, () => {});
    }
  }
  surrender() { this.send(['Q']); }
  finish() { return super.finish(null); }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    for (const u of this.#unsubs) { try { u(); } catch (e) { /* already detached */ } }
    this.#unsubs = [];
  }
}

// Async ranked/casual battle against a saved fortress played by the AI: the whole command log is sent at the end.
class AsyncSession extends Base {
  #log = {}; #sent; #mine = new Map(); #unsub = null;
  constructor(info, nonce) { super(info, nonce); this.#sent = KIT.NET.delay - 1; }
  async open() {
    this.#unsub = FB.watchDoc('matches/' + this.info.id, (m) => { if (m && m.status && m.status !== 'live') this.settle(m); });
    return this;
  }
  ready() { return true; }
  advance(n) {
    const t = n + KIT.NET.delay;
    while (this.#sent < t) {
      const turn = ++this.#sent, cmds = turn === t ? this.takeCmds() : [];
      this.#mine.set(turn, cmds);
      const p = this.packet(cmds);
      if (p) this.#log['t' + turn] = p;
    }
  }
  pair(n) { return [n < KIT.NET.delay ? [] : this.#mine.get(n) || [], []]; }
  ahead() { return 0; }     // nothing to catch up: an async battle runs at real time, the server checks the pace
  status() { return { stalled: false, foeAge: 0, desync: false, ready: true }; }
  surrender() { this.send(['Q']); }
  finish() { return super.finish({ log: this.#log }); }
  close() { if (this.#unsub) { this.#unsub(); this.#unsub = null; } }
}

// Loads a match this player is in and opens its session. A match that is already settled returns { settled }.
async function openMatch(mid) {
  if (!MATCH_RE.test(mid)) throw err('invalid-argument', 'match');
  if (!FB) throw err('not-ready');
  const uid = FB.uid();
  const [m, k] = await Promise.all([FB.getDoc('matches/' + mid), FB.getDoc('matches/' + mid + '/keys/' + uid)]);
  if (!m || !k || typeof k.nonce !== 'string') throw err('not-found', 'match');
  const side = m.a && m.a.uid === uid ? 'a' : m.kind === 'live' && m.b && m.b.uid === uid ? 'b' : null;
  if (!side) throw err('permission-denied', 'match');
  if (m.status !== 'live') return { settled: outcome(m, side) };
  if (m.sim !== SIM) throw err('failed-precondition', 'outdated');
  const rules = m.rules === 'ranked' ? 'ranked' : 'friendly', th = ['land', 'naval', 'air'].includes(m.theater) ? m.theater : null;
  const a = th && parseLo(m.a.lo, th, rules), b = th && parseLo(m.b.lo, th, rules);
  if (!a || !b) throw err('failed-precondition', 'loadout');
  const ghost = m.kind === 'async' && m.ghost ? { tier: m.ghost.tier | 0, doctrine: String(m.ghost.doctrine || 'balanced') } : null;
  const info = Object.freeze({
    id: mid, kind: m.kind === 'async' ? 'async' : 'live', mode: ['ranked', 'casual', 'friendly'].includes(m.mode) ? m.mode : 'friendly', rules,
    side, created: +m.createdAt || Date.now(), me: cleanCard(m[side]), foe: cleanCard(m[side === 'a' ? 'b' : 'a']),
    sim: Object.freeze({ seed: m.seed >>> 0, mode: rules, theater: th, env: String(m.env || 'clear'), a, b, ghost })
  });
  if (active) active.close();
  const sess = active = info.kind === 'live' ? new LiveSession(info, k.nonce, m.db || null) : new AsyncSession(info, k.nonce);
  // Never leave the player on "Loading the match…": without a database connection this gives up after 20 s.
  let t = 0;
  try {
    return await Promise.race([sess.open(), new Promise((res, rej) => { t = setTimeout(() => rej(err('unavailable')), 20000); })]);
  } catch (e) {
    sess.close();
    if (active === sess) active = null;
    throw e;
  } finally { clearTimeout(t); }
}

// ---------- Errors in the player's language ----------
function errorText(e) {
  const r = (e && (e.reason || e.code)) || '';
  switch (r) {
    case 'not-configured': return T('اللعب عبر الإنترنت غير مُعدّ في هذه النسخة.', 'Online play is not set up in this version.');
    case 'outdated': return T('صدرت نسخة أحدث من اللعبة. أعد تحميل الصفحة لتلعب عبر الإنترنت.', 'A newer version of the game is out. Reload the page to play online.');
    case 'rate': case 'resource-exhausted': return T('طلبات كثيرة متتالية. انتظر قليلاً ثم حاول.', 'Too many requests. Wait a moment, then try again.');
    case 'name': return T('الاسم من 3 إلى 16 حرفاً أو رقماً أو _ بأبجدية واحدة.', 'Names have 3 to 16 letters, digits or _, in one alphabet.');
    case 'name-taken': return T('هذا الاسم محجوز للاعب آخر.', 'Another player already has this name.');
    case 'no-loadout': return T('احفظ تصميماتك التنافسية أولاً.', 'Save your ranked designs first.');
    case 'season-closing': return T('الموسم يوشك على الانتهاء. يعود التنافسي مع الموسم الجديد.', 'The season is ending. Ranked play returns with the new season.');
    case 'room': return T('لا توجد غرفة مفتوحة بهذا الرمز.', 'There is no open room with this code.');
    case 'own-room': return T('هذه غرفتك أنت.', 'This is your own room.');
    case 'in-match': return T('أنت في مباراة بالفعل.', 'You are already in a match.');
    case 'loadout': return T('هذا التصميم لا يصلح لهذه المعركة.', 'This design cannot be used in this battle.');
    case 'code': return T('رمز الغرفة مثل ORX-K7Q2: أربعة أحرف وأرقام بعد ORX.', 'Room codes look like ORX-K7Q2: four letters and digits after ORX.');
    case 'match': case 'not-found': return T('لم تعد هذه المباراة متاحة.', 'This match is no longer available.');
    case 'not-ready': return T('ما زال الاتصال بالخادم جارياً. انتظر لحظة ثم حاول.', 'Still connecting to the server. Wait a moment, then try again.');
    case 'offline': case 'auth/network-request-failed': case 'unavailable': case 'internal': case 'deadline-exceeded':
      return T('تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم حاول.', 'Could not reach the server. Check your connection and try again.');
    case 'color': case 'title': return T('هذا الاختيار غير صالح.', 'This choice is not valid.');
    case 'locked': return T('لم تفتح هذا بعد.', 'You have not unlocked this yet.');
    case 'save': return T('نسخة التقدم هذه غير مكتملة أو تالفة.', 'This progress copy is incomplete or damaged.');
    case 'support-code': return T('رمز الداعم غير صحيح أو استُخدم بالكامل.', 'This supporter code is wrong or fully used.');
    case 'support-used': return T('استخدمت هذا الرمز من قبل.', 'You already used this code.');
    case 'purchase': return T('لم يؤكد متجر Google Play هذا الاشتراك.', 'Google Play did not confirm this subscription.');
    case 'purchase-owned': return T('هذا الاشتراك مرتبط بحساب لاعب آخر.', 'This subscription belongs to another player\'s account.');
    case 'play-off': case 'play': return T('التحقق من المشتريات غير متاح الآن. حاول لاحقاً.', 'Purchase checks are not available right now. Try again later.');
    case 'auth/invalid-input': case 'auth/invalid-email': case 'auth/missing-password':
      return T('أدخل بريداً صحيحاً وكلمة مرور من 8 أحرف على الأقل.', 'Enter a valid e-mail and a password of at least 8 characters.');
    case 'auth/weak-password': return T('كلمة المرور ضعيفة. استخدم 8 أحرف على الأقل.', 'The password is too weak. Use at least 8 characters.');
    case 'auth/wrong-password': case 'auth/invalid-credential': case 'auth/user-not-found': case 'auth/invalid-login-credentials':
      return T('البريد أو كلمة المرور غير صحيحة.', 'Wrong e-mail or password.');
    case 'auth/too-many-requests': return T('محاولات كثيرة. انتظر قليلاً ثم حاول.', 'Too many attempts. Wait a while, then try again.');
    case 'auth/popup-blocked': return T('المتصفح منع نافذة تسجيل الدخول. اسمح بالنوافذ المنبثقة ثم حاول.', 'The browser blocked the sign-in window. Allow pop-ups, then try again.');
    case 'auth/operation-not-allowed': case 'auth/unauthorized-domain': case 'auth/admin-restricted-operation':
      return T('طريقة الدخول هذه غير مفعّلة على هذا الموقع.', 'This sign-in method is not enabled on this site.');
    case 'auth/requires-recent-login': return T('سجّل الدخول من جديد ثم حاول.', 'Sign in again, then try.');
    default: return T('حدث خطأ. حاول مرة أخرى.', 'Something went wrong. Please try again.');
  }
}

// ---------- The API handed to the game (functions only, frozen) ----------
const API = Object.freeze({
  attach(kit) {
    if (KIT || !kit || typeof kit.packTurn !== 'function') return false;
    KIT = kit;
    return true;
  },
  available: () => isConfigured(),
  emulator: () => EMULATOR,
  start,
  ready: () => !!(FB && state.profile),
  state: () => snapshot(),
  onProfile(cb) { profWatch.add(cb); return () => profWatch.delete(cb); },
  // Called after every sign-in (including the first guest sign-in and account switches).
  onUser(cb) { userWatch.add(cb); return () => userWatch.delete(cb); },
  setName, setIdentity, account, linkGoogle, linkEmail, signInEmail, signInGoogle, resetPassword, switchAccount, signOut,
  cloudLoad, cloudSave, redeemCode, verifyPlay,
  rankedDesigns, saveRankedDesigns, myRank, claimGrants,
  findMatch, createRoom, joinRoom, openMatch, cleanCode,
  isGuest: () => !FB || FB.isGuest(),
  leaderboard: (el, opt) => mountLeaderboard(el, Object.assign({}, opt || {}, {
    fb: FB, T, season: copy(state.season), me: state.profile ? state.profile.uid : null, myRank,
    titleName: (id) => (TITLES.has(id) && KIT && KIT.titleName ? KIT.titleName(id) : ''), colors: COLORS
  })),
  errorText
});

function announce() { document.dispatchEvent(new CustomEvent('aegis:online', { detail: API })); }
document.addEventListener('aegis:online-request', announce);
announce();
