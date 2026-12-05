// Aegis & Ash: Fortress Siege — Firebase initialization and authentication (ES module, nothing on window).
//
// FIREBASE_CONFIG comes from Firebase console → Project settings → Your apps → Web app. These values are public
// identifiers, not secrets: what protects the game is firestore.rules, database.rules.json, App Check and the Cloud
// Functions, which are the only code allowed to write trophies, results, rewards and cloud saves.
// If FIREBASE_CONFIG is emptied, online play and cloud saves are simply unavailable and the rest of the game is unaffected.
//
// The Firebase SDK is loaded from Google's official CDN, pinned to one version, in the background after the main menu
// (never blocking the game). Offline, or if the CDN cannot be reached, the game keeps playing on its local save and
// tries again later. To self-host the SDK, copy the six firebase-*.js files of this version into a folder and set
// SDK_LOCAL to it (relative to this file); it is then tried whenever the CDN fails.

export const FIREBASE_CONFIG = Object.freeze({
  apiKey: 'AIzaSyDINvngmZGb4D2LyGwFu_bMYR6dO1ILxz4',
  authDomain: 'aegis-and-ash.firebaseapp.com',
  // Realtime Database (live match packets). This is the default URL of a database created in us-central1; a database
  // in another region has a ...firebasedatabase.app URL: copy it from Firebase console → Realtime Database.
  databaseURL: 'https://aegis-and-ash-default-rtdb.firebaseio.com',
  projectId: 'aegis-and-ash',
  storageBucket: 'aegis-and-ash.firebasestorage.app',
  messagingSenderId: '725117627554',
  appId: '1:725117627554:web:10256d8dc72f9ae271fbfb',
  measurementId: 'G-Z4Q7Y7EW5S'      // kept for completeness; Analytics is never loaded
});
// App Check (reCAPTCHA Enterprise site key). The functions reject calls without a valid App Check token unless
// APP_CHECK=off is set in functions/.env, so fill this in before deploying with App Check enforced.
export const APP_CHECK_SITE_KEY = '';
// Must match FUNCTIONS_REGION in functions/.env (default us-central1).
export const FUNCTIONS_REGION = 'us-central1';

const SDK = 'https://www.gstatic.com/firebasejs/11.0.1/';
const SDK_LOCAL = '';
const DB_URL_RE = /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(firebasedatabase\.app|firebaseio\.com)\/?$/;

// Local emulator suite (developer only): the dev build, on localhost, with ?emu=1 in the address. Uses the offline
// demo-aegis project, so nothing touches the real one.
export const EMULATOR = (() => {
  try {
    const m = document.querySelector('meta[name="orivex-build"]');
    return !!(m && m.getAttribute('content') === 'dev' && /^(localhost|127\.0\.0\.1)$/.test(location.hostname) &&
      new URLSearchParams(location.search).get('emu') === '1');
  } catch (e) { return false; }
})();
const CFG = EMULATOR
  ? Object.freeze({ apiKey: 'demo-key', authDomain: 'demo-aegis.firebaseapp.com', databaseURL: 'https://demo-aegis-default-rtdb.firebaseio.com', projectId: 'demo-aegis', appId: '1:1:web:1' })
  : FIREBASE_CONFIG;

export const isConfigured = () => !!(CFG.apiKey && CFG.projectId && CFG.appId && DB_URL_RE.test(CFG.databaseURL));

let booting = null;
// Loads the SDK, starts App Check and signs in (anonymously the first time; the session persists on this device).
export function connect() {
  if (!booting) booting = start().catch((e) => { booting = null; throw e; });
  return booting;
}

const err = (code, extra) => Object.assign(new Error(code), { code }, extra || {});
// The player never waits more than SDK_WAIT for the SDK: past that the call gives up as 'offline' (the game falls back
// to its local modes), while the download itself goes on, so the next attempt picks it up as soon as it has arrived.
const SDK_WAIT = 3000;
let sdkLoad = null;
function loadSdk(names) {
  const from = (base) => Promise.all(names.map((n) => import(base + 'firebase-' + n + '.js')));
  if (!sdkLoad) {
    sdkLoad = from(SDK).catch((e) => {
      if (SDK_LOCAL) return from(new URL(SDK_LOCAL, import.meta.url).href);
      throw e;
    }).catch(() => { sdkLoad = null; throw err('offline'); });
  }
  let t = 0;
  return Promise.race([sdkLoad, new Promise((res, rej) => { t = setTimeout(() => rej(err('offline')), SDK_WAIT); })])
    .finally(() => clearTimeout(t));
}
// The native Google sign-in of the Android build (@capacitor-firebase/authentication), when present.
function nativeAuth() {
  try {
    const C = globalThis.Capacitor, N = 'FirebaseAuthentication';
    if (!(C && C.isNativePlatform && C.isNativePlatform())) return null;
    if (C.Plugins && C.Plugins[N]) return C.Plugins[N];
    return typeof C.isPluginAvailable === 'function' && C.isPluginAvailable(N) && typeof C.registerPlugin === 'function' ? C.registerPlugin(N) : null;
  } catch (e) { return null; }
}
const authCode = (e) => String((e && e.code) || 'auth/internal');
const EMAIL_RE = /^[^\s@<>"']{1,64}@[^\s@<>"']{1,190}\.[A-Za-z]{2,24}$/;

async function start() {
  if (!isConfigured()) throw err('not-configured');
  const names = ['app', 'auth', 'firestore', 'database', 'functions', 'app-check'];
  const [A, AU, FS, DB, FN, AC] = await loadSdk(names);
  const app = A.initializeApp(CFG, 'aegis-online');
  if (APP_CHECK_SITE_KEY && !EMULATOR) AC.initializeAppCheck(app, { provider: new AC.ReCaptchaEnterpriseProvider(APP_CHECK_SITE_KEY), isTokenAutoRefreshEnabled: true });
  const auth = AU.getAuth(app), fs = FS.getFirestore(app), fns = FN.getFunctions(app, FUNCTIONS_REGION);
  if (EMULATOR) {
    AU.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    FS.connectFirestoreEmulator(fs, '127.0.0.1', 8080);
    FN.connectFunctionsEmulator(fns, '127.0.0.1', 5001);
  }
  await auth.authStateReady();
  if (!auth.currentUser) await AU.signInAnonymously(auth);
  const dbs = new Map();
  const rtdb = (url) => {
    const u = !EMULATOR && url && DB_URL_RE.test(url) ? url : CFG.databaseURL;
    if (!dbs.has(u)) {
      const d = DB.getDatabase(app, u);
      if (EMULATOR) DB.connectDatabaseEmulator(d, '127.0.0.1', 9000);
      dbs.set(u, d);
    }
    return dbs.get(u);
  };

  // Callable Cloud Function. Errors come back as { code, reason, details } (reason is a short machine code).
  async function call(name, data, opt) {
    try {
      const fn = FN.httpsCallable(fns, name, { timeout: (opt && opt.timeout) || 70000, limitedUseAppCheckTokens: !!(opt && opt.limited) });
      return (await fn(data || {})).data;
    } catch (e) {
      // The SDK appends the HTTP status to the server's message ("support-code [404]"); the reason is the bare code.
      const reason = String((e && e.message) || '').replace(/\s*\[\d{3}\]\s*$/, '');
      throw Object.assign(new Error(reason || 'error'), { code: String((e && e.code) || 'internal').replace(/^functions\//, ''), reason, details: (e && e.details) || null });
    }
  }

  let pendingCred = null;
  // A credential that already belongs to another account: remembered so switchAccount() can sign in to it.
  function conflict(e, cred) {
    const c = authCode(e);
    if (c === 'auth/credential-already-in-use' || c === 'auth/email-already-in-use' || c === 'auth/provider-already-linked') {
      pendingCred = cred || (AU.GoogleAuthProvider.credentialFromError && AU.GoogleAuthProvider.credentialFromError(e)) || null;
      return { conflict: true, canSwitch: !!pendingCred };
    }
    return null;
  }
  async function googleCredential() {
    const FA = nativeAuth();
    if (!FA) return null;
    const r = await FA.signInWithGoogle({ skipNativeAuth: true });
    const c = r && r.credential;
    if (!c || !c.idToken) throw err('auth/cancelled');
    return AU.GoogleAuthProvider.credential(c.idToken, c.accessToken || null);
  }

  return Object.freeze({
    emulator: EMULATOR,
    uid: () => (auth.currentUser ? auth.currentUser.uid : null),
    isGuest: () => !auth.currentUser || auth.currentUser.isAnonymous,
    // The signed-in account as the player sees it in their own profile (their own e-mail, never shown to others).
    account: () => {
      const u = auth.currentUser;
      if (!u) return { guest: true, providers: [], email: null };
      return { guest: u.isAnonymous, providers: u.providerData.map((p) => p.providerId), email: u.email || null };
    },
    onUser: (cb) => AU.onAuthStateChanged(auth, (u) => cb(u ? u.uid : null)),
    call,
    // Firestore reads (writes are denied to clients by firestore.rules)
    watchDoc: (path, cb, onErr) => FS.onSnapshot(FS.doc(fs, path), (s) => cb(s.exists() ? s.data() : null), onErr || (() => {})),
    getDoc: async (path) => { const s = await FS.getDoc(FS.doc(fs, path)); return s.exists() ? s.data() : null; },
    watchTop: (seasonId, n, cb, onErr) => FS.onSnapshot(
      FS.query(FS.collection(fs, 'players'), FS.where('seasonId', '==', seasonId), FS.where('active', '==', true), FS.orderBy('trophies', 'desc'), FS.orderBy('tAt', 'asc'), FS.limit(n)),
      (s) => cb(s.docs.map((d) => d.data())), onErr || (() => {})),
    // Realtime Database (live match packets)
    live: (url, path) => DB.ref(rtdb(url), path),
    onChild: (r, cb) => DB.onChildAdded(r, (s) => cb(s.key, s.val())),
    onValue: (r, cb) => DB.onValue(r, (s) => cb(s.val())),
    getVal: async (r) => (await DB.get(r)).val(),
    setOnce: (r, v) => DB.set(r, v),
    stamp: () => DB.serverTimestamp(),
    // Once the offset is known the SDK calls back synchronously, inside onValue itself, so the listener is detached
    // with onlyOnce (never through its own return value). Without a connection the offset is simply 0.
    serverOffset: (url) => new Promise((res) => {
      const t = setTimeout(() => res(0), 5000);
      DB.onValue(DB.ref(rtdb(url), '.info/serverTimeOffset'), (s) => { clearTimeout(t); res(+s.val() || 0); }, { onlyOnce: true });
    }),

    // ---- Account linking: the guest account is upgraded in place (same uid, so trophies, titles and the cloud save
    // stay). If the Google account or e-mail already belongs to another player, { conflict } comes back and
    // switchAccount() signs in to that account instead (this device then follows that account's progress).
    async linkGoogle() {
      try {
        const cred = await googleCredential();
        if (cred) {
          try { await AU.linkWithCredential(auth.currentUser, cred); return { ok: true }; }
          catch (e) { const c = conflict(e, cred); if (c) return c; throw e; }
        }
        try { await AU.linkWithPopup(auth.currentUser, new AU.GoogleAuthProvider()); return { ok: true }; }
        catch (e) { const c = conflict(e); if (c) return c; throw e; }
      } catch (e) {
        const c = authCode(e);
        if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request' || c === 'auth/cancelled' || /cancel/i.test(String(e && e.message))) return { cancelled: true };
        throw err(c);
      }
    },
    async linkEmail(email, pass) {
      if (!EMAIL_RE.test(String(email || '')) || typeof pass !== 'string' || pass.length < 8 || pass.length > 128) throw err('auth/invalid-input');
      const cred = AU.EmailAuthProvider.credential(email, pass);
      try { await AU.linkWithCredential(auth.currentUser, cred); return { ok: true }; }
      catch (e) { const c = conflict(e, cred); if (c) return c; throw err(authCode(e)); }
    },
    // Signs in to an existing account (another device's progress). The current guest account is left behind.
    async signInEmail(email, pass) {
      if (!EMAIL_RE.test(String(email || '')) || typeof pass !== 'string' || !pass.length || pass.length > 128) throw err('auth/invalid-input');
      try { await AU.signInWithEmailAndPassword(auth, email, pass); return { ok: true }; }
      catch (e) { throw err(authCode(e)); }
    },
    async signInGoogle() {
      try {
        const cred = await googleCredential();
        if (cred) await AU.signInWithCredential(auth, cred);
        else await AU.signInWithPopup(auth, new AU.GoogleAuthProvider());
        return { ok: true };
      } catch (e) {
        const c = authCode(e);
        if (c === 'auth/popup-closed-by-user' || c === 'auth/cancelled-popup-request' || c === 'auth/cancelled') return { cancelled: true };
        throw err(c);
      }
    },
    async resetPassword(email) {
      if (!EMAIL_RE.test(String(email || ''))) throw err('auth/invalid-input');
      try { await AU.sendPasswordResetEmail(auth, email); return { ok: true }; }
      catch (e) { throw err(authCode(e)); }
    },
    async switchAccount() {
      if (!pendingCred) return { ok: false };
      const c = pendingCred;
      pendingCred = null;
      await AU.signInWithCredential(auth, c);
      return { ok: true };
    },
    async signOutToGuest() {
      const FA = nativeAuth();
      if (FA) { try { await FA.signOut(); } catch (e) { /* not signed in natively */ } }
      await AU.signOut(auth);
      await AU.signInAnonymously(auth);
    }
  });
}
