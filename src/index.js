// DrivePool: several Google Drive accounts behind one password-protected web app.
//
// The Worker keeps each account's refresh token in KV and does all metadata work
// (listing, folders, rename, move, trash). File bytes do not pass through it on
// upload: the browser sends them straight to Google with a short-lived token.
// Downloads are streamed through so they work as plain links on any device.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

const FOLDER = 'application/vnd.google-apps.folder';
// Uploads stop when an account reaches 95% full, so there is always room left for its email.
const GMAIL_RESERVE = 0.05;
// Pieces of split files live in this folder at the top of each account; DrivePool hides it.
const PARTS_FOLDER = '.drivepool-parts';
// On devices set up with Face ID (or another passkey), DrivePool locks after this long unused.
// LOCK_AFTER_SECONDS can override it (used by tests).
const lockAfterMs = (env) => (Number(env.LOCK_AFTER_SECONDS) || 300) * 1000;
const SCOPE = 'https://www.googleapis.com/auth/drive';
const PHOTOS_SCOPE = 'https://www.googleapis.com/auth/photospicker.mediaitems.readonly';
const FILE_FIELDS = 'id,name,mimeType,size,modifiedTime,thumbnailLink,webViewLink';
const COOKIE = 'dp_session';
const SESSION_SECONDS = 30 * 24 * 3600;
const UPLOAD_TOKEN_MIN_MS = 40 * 60 * 1000;
const MAX_PAGES = 5;
// Only these types are ever served inline; everything else is forced to download
// so a stored HTML/SVG file can never run script on this origin.
const INLINE_OK = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/|audio\/|application\/pdf)/i;
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

const enc = new TextEncoder();
const tokenCache = new Map();

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/s/')) {
      try {
        return await shareRoute(req, env, url);
      } catch (e) {
        if (!(e instanceof HttpError)) console.error(e);
        return sharePage('Link unavailable', `<p class="muted">${esc(e instanceof HttpError ? e.message : 'Something went wrong. Try again later.')}</p>`, e.status || 500);
      }
    }
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const ctx = {};
    try {
      const res = await route(req, env, url, ctx);
      if (!ctx.cookie) return res;
      // Keep a lockable session unlocked while it is being used.
      const out = new Response(res.body, res);
      out.headers.append('Set-Cookie', ctx.cookie);
      return out;
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...(e.locked ? { locked: true } : {}) }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong on the server' }, 500);
    }
  },
};

// ---------------------------------------------------------------- routing

const POST_ROUTES = {
  '/list': list,
  '/mkdir': mkdir,
  '/rename': rename,
  '/trash': trash,
  '/move': move,
  '/upload/target': uploadTarget,
  '/upload/token': uploadToken,
  '/accounts/remove': removeAccount,
  '/accounts/empty-trash': emptyTrash,
  '/accounts/uploads': setUploads,
  '/accounts/hide': setHidden,
  '/devicekeys/create': deviceKeyCreate,
  '/devicekeys/remove': deviceKeyRemove,
  '/restore': restore,
  '/delete-forever': deleteForever,
  '/shares/create': shareCreate,
  '/transfer': transfer,
  '/split/plan': splitPlan,
  '/split/part-target': splitPartTarget,
  '/split/commit': splitCommit,
  '/split/abort': splitAbort,
  '/transfer/list': transferList,
  '/shares/remove': shareRemove,
  '/photos/session': photosSession,
  '/photos/poll': photosPoll,
  '/client-log': clientLog,
};

async function route(req, env, url, ctx) {
  const path = url.pathname.slice(4);
  const method = req.method;
  const isGet = method === 'GET' || method === 'HEAD';

  if (!isGet) {
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin) throw new HttpError(403, 'Cross-origin request blocked');
  }

  const missing = ['APP_PASSWORD', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'].filter((k) => !env[k]);
  if (!env.KV) missing.push('KV');
  const session = missing.length ? null : await sessionOf(req, env);
  const locked = !!session && session.lock && session.idle < Date.now();
  const authed = !!session && !locked;

  if (path === '/me') {
    const passkeys = missing.length ? false : (await loadPasskeys(env)).length > 0;
    return json({ configured: !missing.length, missing, authed, locked, passkeys });
  }
  if (missing.length) throw new HttpError(503, `Server is not configured yet (missing: ${missing.join(', ')})`);

  if (path === '/login' && method === 'POST') return login(req, env, url);
  if (path === '/phone-upload' && method === 'POST') return phoneUpload(req, env, url);
  if (path === '/phone-since' && isGet) return phoneSince(req, env);
  if (path === '/passkey/login-options' && method === 'POST') return json(await passkeyLoginOptions(env, url));
  if (path === '/passkey/login' && method === 'POST') return passkeyLogin(req, env, url);
  if (path === '/logout' && method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, url) });
  }
  if (!authed) throw new HttpError(401, locked ? 'DrivePool is locked' : 'Not signed in', { locked });
  if (session.lock) ctx.cookie = await sessionCookieFor(env, url, true, session.exp);

  // Locks this device's session now (the app does this each time it is started fresh on a Face ID device).
  if (path === '/lock' && method === 'POST') {
    ctx.cookie = await sessionCookieFor(env, url, true, session.exp, 1);
    return json({ ok: true });
  }
  if (path === '/passkeys' && isGet) return json({ passkeys: await passkeyList(env) });
  if (path === '/passkey/register-options' && method === 'POST') return json(await passkeyRegisterOptions(env, url));
  if (path === '/passkey/register' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    const result = await passkeyRegister(env, url, body || {});
    ctx.cookie = await sessionCookieFor(env, url, true, session.exp); // this device now locks too
    return json(result);
  }
  if (path === '/passkey/remove' && method === 'POST') {
    const body = await req.json().catch(() => ({}));
    return json(await passkeyRemove(env, body || {}));
  }

  if (method === 'POST' && POST_ROUTES[path]) {
    const body = await req.json().catch(() => ({}));
    return json(await POST_ROUTES[path](env, body || {}));
  }
  if (isGet) {
    if (path === '/accounts') return json(await accountsOverview(env));
    if (path === '/search') return json(await search(env, url.searchParams.get('q') || '', url.searchParams.get('include')));
    if (path === '/trash') return json(await trashList(env, url.searchParams.get('include')));
    if (path === '/duplicates') return json(await duplicates(env));
    if (path === '/devicekeys') return json({ keys: await deviceKeyList(env) });
    if (path === '/shares') return json({ shares: await loadShares(env, true) });
    if (path === '/oauth/start') return oauthStart(env, url);
    if (path === '/oauth/callback') return oauthCallback(env, url);
    const sp = path.match(/^\/split\/([^/]+)$/);
    if (sp) return splitDownload(req, env, url, checkId(sp[1]));
    const g = path.match(/^\/gp\/([^/]+)$/);
    if (g) return gphoto(req, env, url, await getAccount(env, g[1]));
    const m = path.match(/^\/(dl|thumb)\/([^/]+)\/([^/]+)$/);
    if (m) {
      const acct = await getAccount(env, m[2]);
      const id = checkId(m[3]);
      return m[1] === 'dl' ? download(req, env, url, acct, id) : thumbnail(env, url, acct, id);
    }
  }
  throw new HttpError(404, 'Not found');
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function endpoints(env) {
  // The overrides exist so the app can be pointed at a fake Google in tests.
  return {
    api: env.GOOGLE_API_BASE || 'https://www.googleapis.com',
    oauth: env.GOOGLE_OAUTH_BASE || 'https://oauth2.googleapis.com',
    auth: env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
    photos: env.GOOGLE_PHOTOS_BASE || 'https://photospicker.googleapis.com',
  };
}

// ---------------------------------------------------------------- session

function b64url(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Signing key is derived from the password and client secret, so changing the
// password signs every device out.
async function signingKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', enc.encode(`${env.APP_PASSWORD}|${env.GOOGLE_CLIENT_SECRET}`));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function sign(env, payload) {
  const sig = await crypto.subtle.sign('HMAC', await signingKey(env), enc.encode(payload));
  return `${payload}.${b64url(sig)}`;
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Returns the payload if the signature is valid and it has not expired.
// Payload format: "<kind>:<expiryMs>[:nonce]".
async function unsign(env, token, kind) {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  if (!sameString(await sign(env, payload), token)) return null;
  const [k, exp] = payload.split(':');
  if (k !== kind || !(Number(exp) > Date.now())) return null;
  return payload;
}

function sessionCookie(value, maxAge, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

// Session payload: "s:<expiry>" for a password-only device, or
// "s:<expiry>:L:<unlocked until>" for a device that locks (one set up with Face ID).
async function sessionOf(req, env) {
  const m = (req.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  const payload = m && (await unsign(env, m[1], 's'));
  if (!payload) return null;
  const [, exp, flag, idle] = payload.split(':');
  return { exp: Number(exp), lock: flag === 'L', idle: Number(idle) || 0 };
}

async function sessionCookieFor(env, url, lock, exp = Date.now() + SESSION_SECONDS * 1000, unlockedUntil = Date.now() + lockAfterMs(env)) {
  const payload = lock ? `s:${exp}:L:${unlockedUntil}` : `s:${exp}`;
  const maxAge = Math.max(0, Math.floor((exp - Date.now()) / 1000));
  return sessionCookie(await sign(env, payload), maxAge, url);
}

async function limitAttempts(req, env) {
  // Slows guessing: at most 10 sign-in attempts a minute from one address.
  if (env.LOGIN_LIMITER) {
    const { success } = await env.LOGIN_LIMITER.limit({ key: req.headers.get('CF-Connecting-IP') || 'local' });
    if (!success) throw new HttpError(429, 'Too many attempts. Wait a minute and try again.');
  }
}

async function login(req, env, url) {
  await limitAttempts(req, env);
  const { password, lock } = await req.json().catch(() => ({}));
  const digest = async (s) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(String(s ?? ''))));
  if (!sameString(await digest(password), await digest(env.APP_PASSWORD))) {
    await new Promise((r) => setTimeout(r, 800));
    throw new HttpError(403, 'Wrong password');
  }
  // `lock` is sent by a device that has Face ID set up, so it keeps locking after a password sign-in.
  return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookieFor(env, url, !!lock) });
}

// ---------------------------------------------------------------- Face ID and other passkeys

// Passkeys are stored as { id, publicKey (base64url), counter, transports, name, createdAt, lastUsed }.
// The challenge for each attempt is handed to the browser in a signed, short-lived token,
// so nothing has to be stored between the two steps.

const PASSKEY_USER_ID = enc.encode('drivepool-owner');

async function loadPasskeys(env) {
  return (await env.KV.get('passkeys', 'json')) || [];
}

const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

async function challengeToken(env, kind, challenge) {
  return sign(env, `${kind}:${Date.now() + 5 * 60 * 1000}:${challenge}`);
}

// Checks the signed token and returns the challenge it was issued for.
async function challengeFrom(env, kind, token) {
  const payload = await unsign(env, token, kind);
  if (!payload) throw new HttpError(400, 'This Face ID request expired. Try again.');
  return payload.split(':')[2];
}

function deviceName(req) {
  const ua = req.headers.get('User-Agent') || '';
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  return 'Device';
}

async function passkeyList(env) {
  return (await loadPasskeys(env)).map(({ id, name, createdAt, lastUsed }) => ({ id, name, createdAt, lastUsed }));
}

async function passkeyRegisterOptions(env, url) {
  const existing = await loadPasskeys(env);
  const options = await generateRegistrationOptions({
    rpName: 'DrivePool',
    rpID: url.hostname,
    userName: 'DrivePool',
    userDisplayName: 'DrivePool owner',
    userID: PASSKEY_USER_ID,
    attestationType: 'none',
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
  });
  return { options, token: await challengeToken(env, 'r', options.challenge) };
}

async function passkeyRegister(env, url, body) {
  const expectedChallenge = await challengeFrom(env, 'r', body.token);
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: url.origin,
      expectedRPID: url.hostname,
      requireUserVerification: true,
    });
  } catch (e) {
    throw new HttpError(400, `Face ID setup failed: ${e.message}`);
  }
  if (!result.verified) throw new HttpError(400, 'Face ID setup could not be verified');
  const { credential } = result.registrationInfo;
  const passkeys = (await loadPasskeys(env)).filter((p) => p.id !== credential.id);
  passkeys.push({
    id: credential.id,
    publicKey: b64url(credential.publicKey),
    counter: credential.counter,
    transports: credential.transports || [],
    name: String(body.name || 'Device').slice(0, 40),
    createdAt: Date.now(),
    lastUsed: null,
  });
  await env.KV.put('passkeys', JSON.stringify(passkeys));
  return { ok: true };
}

async function passkeyLoginOptions(env, url) {
  const passkeys = await loadPasskeys(env);
  if (!passkeys.length) throw new HttpError(404, 'Face ID is not set up yet. Sign in with your password first.');
  const options = await generateAuthenticationOptions({
    rpID: url.hostname,
    allowCredentials: passkeys.map((p) => ({ id: p.id, transports: p.transports })),
    userVerification: 'required',
  });
  return { options, token: await challengeToken(env, 'a', options.challenge) };
}

async function passkeyLogin(req, env, url) {
  await limitAttempts(req, env);
  const body = await req.json().catch(() => ({}));
  const expectedChallenge = await challengeFrom(env, 'a', body.token);
  const passkeys = await loadPasskeys(env);
  const pk = passkeys.find((p) => p.id === body.response?.id);
  if (!pk) throw new HttpError(403, 'This Face ID passkey is not registered with DrivePool (it may have been removed)');
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: url.origin,
      expectedRPID: url.hostname,
      credential: { id: pk.id, publicKey: fromB64url(pk.publicKey), counter: pk.counter, transports: pk.transports },
      requireUserVerification: true,
    });
  } catch (e) {
    throw new HttpError(403, `Face ID could not be verified: ${e.message}`);
  }
  if (!result.verified) throw new HttpError(403, 'Face ID could not be verified');
  pk.counter = result.authenticationInfo.newCounter;
  pk.lastUsed = Date.now();
  await env.KV.put('passkeys', JSON.stringify(passkeys));
  return json({ ok: true }, 200, { 'Set-Cookie': await sessionCookieFor(env, url, true) });
}

async function passkeyRemove(env, body) {
  const passkeys = await loadPasskeys(env);
  const left = passkeys.filter((p) => p.id !== body.id);
  if (left.length === passkeys.length) throw new HttpError(404, 'That passkey was already removed');
  await env.KV.put('passkeys', JSON.stringify(left));
  return { ok: true };
}

// ---------------------------------------------------------------- accounts and tokens

// Accounts whose files appear in file views. Hidden accounts are left out, unless one is
// asked for explicitly (when the user opens that account on its own).
async function visibleAccounts(env, include = null) {
  return (await loadAccounts(env)).filter((a) => !a.hidden || a.id === include);
}

async function loadAccounts(env) {
  return (await env.KV.get('accounts', 'json')) || [];
}

async function getAccount(env, id) {
  const acct = (await loadAccounts(env)).find((a) => a.id === id);
  if (!acct) throw new HttpError(404, 'That account is not connected');
  return acct;
}

async function accessToken(env, acct, minMs = 60_000) {
  const fresh = (c) => c && c.exp > Date.now() + minMs;
  let c = tokenCache.get(acct.id);
  if (fresh(c)) return c.t;
  c = await env.KV.get(`tok:${acct.id}`, 'json');
  if (fresh(c)) {
    tokenCache.set(acct.id, c);
    return c.t;
  }
  const res = await fetch(`${endpoints(env).oauth}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: acct.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    if (body.error === 'invalid_grant') {
      throw new HttpError(502, `${acct.email} needs to be reconnected (its Google sign-in expired or was revoked)`, {
        reconnect: true,
      });
    }
    throw new HttpError(502, `Google refused a token for ${acct.email}: ${body.error_description || body.error || res.status}`);
  }
  return cacheToken(env, acct.id, body);
}

async function cacheToken(env, id, body) {
  const expiresIn = Number(body.expires_in) || 3600;
  const c = { t: body.access_token, exp: Date.now() + expiresIn * 1000 };
  tokenCache.set(id, c);
  // Best effort: if the write fails the token is simply fetched again next time.
  await env.KV.put(`tok:${id}`, JSON.stringify(c), { expirationTtl: Math.max(60, expiresIn - 120) }).catch(() => {});
  return c.t;
}

async function gfetch(env, acct, path, init = {}) {
  const token = await accessToken(env, acct);
  return fetch(endpoints(env).api + path, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` },
  });
}

async function googleError(res, acct) {
  const body = await res.json().catch(() => null);
  const msg = body?.error?.message || `Google returned ${res.status}`;
  // Never forward Google's 401 as ours: the client treats 401 as "signed out of DrivePool".
  const status = res.status === 404 ? 404 : res.status === 403 ? 403 : 502;
  return new HttpError(status, `${msg} (${acct.email})`);
}

async function gjson(env, acct, path, init = {}) {
  if (init.json !== undefined) {
    init = { ...init, body: JSON.stringify(init.json), headers: { ...(init.headers || {}), 'Content-Type': 'application/json' } };
    delete init.json;
  }
  const res = await gfetch(env, acct, path, init);
  if (!res.ok) throw await googleError(res, acct);
  return res.status === 204 ? null : res.json();
}

async function quota(env, acct) {
  const q = (await gjson(env, acct, '/drive/v3/about?fields=storageQuota')).storageQuota || {};
  const limit = q.limit ? Number(q.limit) : null; // absent means unlimited
  const usage = Number(q.usage || 0);
  return {
    limit,
    usage,
    drive: Number(q.usageInDrive || 0),
    trash: Number(q.usageInDriveTrash || 0),
    free: limit == null ? null : Math.max(0, limit - usage),
    // Space new uploads may use: the last 5% is kept free so the account's Gmail keeps receiving mail.
    room: limit == null ? null : Math.max(0, Math.floor(limit * (1 - GMAIL_RESERVE)) - usage),
  };
}

async function accountsWithQuota(env) {
  const accounts = await loadAccounts(env);
  return Promise.all(
    accounts.map(async (acct) => {
      const info = { id: acct.id, email: acct.email, name: acct.name, photos: !!acct.photos, noUpload: !!acct.noUpload, hidden: !!acct.hidden };
      try {
        Object.assign(info, await quota(env, acct));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        Object.assign(info, { error: e.message, reconnect: !!e.reconnect });
      }
      return { acct, info };
    }),
  );
}

async function accountsOverview(env) {
  return { accounts: (await accountsWithQuota(env)).map((x) => x.info) };
}

function fmtBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

// The account with the most free space that can hold `size` more bytes.
// `pending` is bytes the client has just uploaded per account, because Google's
// reported quota can lag behind for a few minutes.
// `only` limits the choice to one account (when the user is viewing just that account).
async function pickAccount(env, size, pending = {}, only = null, exclude = null) {
  let all = await accountsWithQuota(env);
  if (!all.length) throw new HttpError(409, 'Connect a Google account first');
  if (only) {
    all = all.filter((x) => x.info.id === only);
    if (!all.length) throw new HttpError(404, 'That account is not connected');
    if (all[0].acct.noUpload) {
      throw new HttpError(403, `Uploads to ${all[0].acct.email} are turned off. Turn them back on from that account's menu, or choose "Show all accounts".`);
    }
  }
  // Accounts with uploads turned off are never chosen for new files or folders.
  all = all.filter((x) => !x.acct.noUpload && x.info.id !== exclude && (!x.acct.hidden || x.info.id === only));
  if (!all.length) throw new HttpError(409, 'No account can take new uploads: each one has uploads turned off or is hidden. Change this for at least one account in the storage panel.');
  let best = null;
  let bestFree = -1;
  for (const x of all) {
    if (x.info.error) continue;
    const free = x.info.room == null ? Infinity : x.info.room - (Number(pending[x.info.id]) || 0);
    if (free > bestFree) {
      best = x;
      bestFree = free;
    }
  }
  if (!best) throw new HttpError(502, all[0].info.error);
  if (bestFree < size) {
    throw new HttpError(
      507,
      only
        ? `Not enough room: this file is ${fmtBytes(size)}, and ${best.info.email} has ${fmtBytes(Math.max(0, bestFree))} available for uploads (the last 5% is kept free for its Gmail). Choose another account.`
        : `Not enough room: this file is ${fmtBytes(size)}, and the emptiest account (${best.info.email}) has ${fmtBytes(Math.max(0, bestFree))} available for uploads (the last 5% of each account is kept free for its Gmail).`,
    );
  }
  return best.acct;
}

async function removeAccount(env, body) {
  const accounts = await loadAccounts(env);
  const acct = accounts.find((a) => a.id === body.id);
  if (!acct) throw new HttpError(404, 'That account is not connected');
  await fetch(`${endpoints(env).oauth}/revoke`, {
    method: 'POST',
    body: new URLSearchParams({ token: acct.refresh_token }),
  }).catch(() => {});
  await env.KV.put('accounts', JSON.stringify(accounts.filter((a) => a.id !== acct.id)));
  await env.KV.delete(`tok:${acct.id}`);
  tokenCache.delete(acct.id);
  return { ok: true };
}

// Turns uploads to one account on or off. Its files stay visible and usable either way.
async function setUploads(env, body) {
  const accounts = await loadAccounts(env);
  const acct = accounts.find((a) => a.id === body.id);
  if (!acct) throw new HttpError(404, 'That account is not connected');
  if (body.allow) delete acct.noUpload;
  else acct.noUpload = true;
  await env.KV.put('accounts', JSON.stringify(accounts));
  return { ok: true, noUpload: !!acct.noUpload };
}

// Hides an account's files from file views (or shows them again). Nothing in the account changes.
async function setHidden(env, body) {
  const accounts = await loadAccounts(env);
  const acct = accounts.find((a) => a.id === body.id);
  if (!acct) throw new HttpError(404, 'That account is not connected');
  if (body.hidden) acct.hidden = true;
  else delete acct.hidden;
  await env.KV.put('accounts', JSON.stringify(accounts));
  return { ok: true, hidden: !!acct.hidden };
}

async function emptyTrash(env, body) {
  const acct = await getAccount(env, body.id);
  await gjson(env, acct, '/drive/v3/files/trash', { method: 'DELETE' });
  return { ok: true };
}

// ---------------------------------------------------------------- Google sign-in for an account

async function oauthStart(env, url) {
  const state = await sign(env, `o:${Date.now() + 10 * 60 * 1000}:${crypto.randomUUID()}`);
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/api/oauth/callback`,
    response_type: 'code',
    scope: `${SCOPE} ${PHOTOS_SCOPE}`,
    include_granted_scopes: 'true',
    access_type: 'offline',
    prompt: 'consent select_account',
    state,
  });
  return Response.redirect(`${endpoints(env).auth}?${params}`, 302);
}

async function oauthCallback(env, url) {
  const back = (key, value) => Response.redirect(new URL(`/?${key}=${encodeURIComponent(value)}`, url).href, 302);
  const q = url.searchParams;
  if (q.get('error')) return back('error', q.get('error') === 'access_denied' ? 'Google sign-in was cancelled' : q.get('error'));
  if (!q.get('code') || !(await unsign(env, q.get('state'), 'o'))) return back('error', 'Sign-in link expired, please try again');

  const res = await fetch(`${endpoints(env).oauth}/token`, {
    method: 'POST',
    body: new URLSearchParams({
      code: q.get('code'),
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/api/oauth/callback`,
      grant_type: 'authorization_code',
    }),
  });
  const tok = await res.json().catch(() => ({}));
  if (!res.ok || !tok.access_token) return back('error', `Google sign-in failed: ${tok.error_description || tok.error || res.status}`);
  if (!tok.refresh_token) return back('error', 'Google did not grant long-term access. Tick the Drive permission box and try again.');
  if (tok.scope && !tok.scope.split(' ').includes(SCOPE)) {
    return back('error', 'Drive access was not ticked on the Google screen. Try again and allow it.');
  }

  const about = await fetch(`${endpoints(env).api}/drive/v3/about?fields=user(displayName,emailAddress,permissionId)`, {
    headers: { Authorization: `Bearer ${tok.access_token}` },
  });
  const user = (await about.json().catch(() => ({}))).user;
  if (!about.ok || !user?.permissionId) return back('error', 'Could not read the Google account details');

  const accounts = await loadAccounts(env);
  const entry = {
    id: user.permissionId,
    email: user.emailAddress,
    name: user.displayName || '',
    refresh_token: tok.refresh_token,
    photos: (tok.scope || '').split(' ').includes(PHOTOS_SCOPE),
  };
  const i = accounts.findIndex((a) => a.id === entry.id);
  if (i >= 0) accounts[i] = { ...accounts[i], ...entry };
  else accounts.push({ ...entry, addedAt: Date.now() });
  await env.KV.put('accounts', JSON.stringify(accounts));
  await cacheToken(env, entry.id, tok);
  // Scope names only (no tokens), so a missing permission can be diagnosed with `wrangler tail`.
  console.log('connected', entry.email, 'granted:', (tok.scope || '(none listed)').split(' ').map((s) => s.split('/').pop()).join(', '));
  if (!entry.photos) {
    return back(
      'error',
      `Connected ${entry.email}, but Google Photos was not allowed. To view photos, choose View here again and tick the Google Photos box on Google's screen.`,
    );
  }
  return back('connected', entry.email);
}

// ---------------------------------------------------------------- folders

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new HttpError(400, 'Bad file id');
  return id;
}

function checkName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 255) throw new HttpError(400, 'Enter a name (up to 255 characters)');
  return name.trim();
}

// A "chain" is the path from the top level down to a folder. The same folder can
// exist in several accounts under different ids, so each level carries the ids
// the client already knows: [{ name, ids: { accountId: folderId } }, ...].
function cleanChain(chain) {
  if (chain == null) return [];
  if (!Array.isArray(chain) || chain.length > 40) throw new HttpError(400, 'Bad folder path');
  return chain.map((level) => {
    const ids = {};
    for (const [acct, id] of Object.entries(level?.ids || {})) ids[acct] = checkId(id);
    return { name: checkName(level?.name), ids };
  });
}

const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

async function findFolder(env, acct, parent, name) {
  const params = new URLSearchParams({
    q: `name = ${quote(name)} and ${quote(parent)} in parents and mimeType = '${FOLDER}' and trashed = false`,
    fields: 'files(id)',
    pageSize: '1',
  });
  return (await gjson(env, acct, `/drive/v3/files?${params}`)).files?.[0]?.id || null;
}

function createFolder(env, acct, parent, name) {
  return gjson(env, acct, `/drive/v3/files?fields=${FILE_FIELDS}`, {
    method: 'POST',
    json: { name, mimeType: FOLDER, parents: [parent] },
  });
}

// Folder id at every level of the chain in one account. Starts from the deepest
// level whose id is already known and looks the rest up by name. With `create`,
// missing levels are made; without it, returns null if the path is not there.
async function resolveChain(env, acct, chain, create) {
  const out = chain.map((level) => level.ids[acct.id] || null);
  let start = 0;
  let parent = 'root';
  for (let i = chain.length - 1; i >= 0; i--) {
    if (out[i]) {
      parent = out[i];
      start = i + 1;
      break;
    }
  }
  let created = false;
  for (let i = start; i < chain.length; i++) {
    let id = created ? null : await findFolder(env, acct, parent, chain[i].name);
    if (!id) {
      if (!create) return null;
      id = (await createFolder(env, acct, parent, chain[i].name)).id;
      created = true;
    }
    out[i] = id;
    parent = id;
  }
  return out;
}

const leafOf = (ids) => (ids.length ? ids[ids.length - 1] : 'root');

async function listChildren(env, acct, parent) {
  const files = [];
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page++) {
    const params = new URLSearchParams({
      q: `${quote(parent)} in parents and trashed = false`,
      fields: `nextPageToken,files(${FILE_FIELDS})`,
      pageSize: '1000',
      orderBy: 'folder,name',
      spaces: 'drive',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await gjson(env, acct, `/drive/v3/files?${params}`);
    files.push(...(res.files || []).filter((x) => !(x.name === PARTS_FOLDER && x.mimeType === FOLDER)));
    pageToken = res.nextPageToken;
    if (!pageToken) return { files, truncated: false };
  }
  return { files, truncated: true };
}

const fileOut = (acct, f) => ({
  acct: acct.id,
  id: f.id,
  name: f.name,
  mimeType: f.mimeType,
  size: f.size != null ? Number(f.size) : null,
  modifiedTime: f.modifiedTime,
  thumb: !!f.thumbnailLink,
  link: f.webViewLink || null,
});

const accountError = (acct, e) => ({ acct: acct.id, email: acct.email, error: e.message, reconnect: !!e.reconnect });

// One folder across every account. Folders with the same name merge into a
// single entry that remembers its id in each account.
async function list(env, body) {
  const chain = cleanChain(body.chain);
  const accounts = await visibleAccounts(env, typeof body.include === 'string' ? body.include : null);
  const ids = {};
  const errors = [];
  const perAccount = [];
  let truncated = false;

  await Promise.all(
    accounts.map(async (acct, i) => {
      try {
        const resolved = await resolveChain(env, acct, chain, false);
        if (!resolved) return;
        const res = await listChildren(env, acct, leafOf(resolved));
        if (chain.length) ids[acct.id] = leafOf(resolved);
        perAccount[i] = res.files;
        truncated ||= res.truncated;
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        if (e.status !== 404) errors.push(accountError(acct, e)); // 404: folder was deleted elsewhere
      }
    }),
  );

  const folders = new Map();
  const files = [];
  accounts.forEach((acct, i) => {
    const seen = new Map();
    for (const f of perAccount[i] || []) {
      if (f.mimeType !== FOLDER) {
        files.push(fileOut(acct, f));
        continue;
      }
      // Drive allows two folders with one name in the same place; keep those apart.
      const n = seen.get(f.name) || 0;
      seen.set(f.name, n + 1);
      const key = `${f.name}\u0000${n}`;
      let merged = folders.get(key);
      if (!merged) folders.set(key, (merged = { name: f.name, ids: {}, modifiedTime: f.modifiedTime }));
      merged.ids[acct.id] = f.id;
      if (f.modifiedTime > merged.modifiedTime) merged.modifiedTime = f.modifiedTime;
    }
  });
  const here = chain.map((c) => c.name).join('/');
  for (const m of await loadSplits(env)) if (m.path.join('/') === here) files.push(splitOut(m));
  return { ids, folders: [...folders.values()], files, errors, truncated };
}

async function search(env, q, include = null) {
  q = q.trim().slice(0, 100);
  if (!q) return { folders: [], files: [], errors: [] };
  const accounts = await visibleAccounts(env, include);
  const errors = [];
  const files = [];
  await Promise.all(
    accounts.map(async (acct) => {
      try {
        const params = new URLSearchParams({
          q: `name contains ${quote(q)} and trashed = false and 'me' in owners and mimeType != '${FOLDER}'`,
          fields: `files(${FILE_FIELDS})`,
          pageSize: '100',
          spaces: 'drive',
        });
        const res = await gjson(env, acct, `/drive/v3/files?${params}`);
        for (const f of res.files || []) files.push(fileOut(acct, f));
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        errors.push(accountError(acct, e));
      }
    }),
  );
  const needle = q.toLowerCase();
  for (const m of await loadSplits(env)) if (m.name.toLowerCase().includes(needle)) files.push(splitOut(m));
  return { folders: [], files, errors };
}

async function mkdir(env, body) {
  const name = checkName(body.name);
  const chain = cleanChain(body.chain);
  const acct = await pickAccount(env, 0, {}, typeof body.acct === 'string' ? body.acct : null);
  const ids = await resolveChain(env, acct, chain, true);
  const parent = leafOf(ids);
  if (await findFolder(env, acct, parent, name)) throw new HttpError(409, `A folder named "${name}" already exists here`);
  const folder = await createFolder(env, acct, parent, name);
  return { acct: acct.id, chainIds: ids, folder: { name: folder.name, ids: { [acct.id]: folder.id }, modifiedTime: folder.modifiedTime } };
}

// ---------------------------------------------------------------- changing items

// items: [{ acct, id }]. A merged folder is sent as one item per account.
async function forEachItem(env, items, fn, onSplit) {
  if (!Array.isArray(items) || !items.length || items.length > 20) throw new HttpError(400, 'Send between 1 and 20 items');
  const accounts = await loadAccounts(env);
  const results = await Promise.allSettled(
    items.map(async (item) => {
      if (item?.acct === 'split') {
        if (!onSplit) throw new HttpError(400, 'That cannot be done with a split file');
        return onSplit(checkId(item.id));
      }
      const acct = accounts.find((a) => a.id === item?.acct);
      if (!acct) throw new HttpError(404, 'That account is not connected');
      return fn(acct, checkId(item.id));
    }),
  );
  const failed = results.filter((r) => r.status === 'rejected');
  for (const f of failed) if (!(f.reason instanceof HttpError)) throw f.reason;
  return { done: results.length - failed.length, failed: failed.map((f) => f.reason.message) };
}

function rename(env, body) {
  const name = checkName(body.name);
  return forEachItem(
    env,
    body.items,
    (acct, id) => gjson(env, acct, `/drive/v3/files/${id}?fields=id`, { method: 'PATCH', json: { name } }),
    (id) => updateSplit(env, id, (m) => (m.name = name)),
  );
}

function trash(env, body) {
  return forEachItem(
    env,
    body.items,
    (acct, id) => gjson(env, acct, `/drive/v3/files/${id}?fields=id`, { method: 'PATCH', json: { trashed: true } }),
    (id) => deleteSplit(env, id), // split files are deleted at once (their pieces would be confusing in the trash)
  );
}

// ---------------------------------------------------------------- duplicates

// Files that are byte-for-byte the same (same MD5 checksum and size, as reported by Google),
// across all accounts. Google Docs/Sheets have no checksum and use no space, so they are skipped.
async function duplicates(env) {
  const accounts = await visibleAccounts(env);
  // Cloudflare's free plan allows about 50 Google requests per call; share them out.
  const pagesEach = Math.max(1, Math.floor(40 / Math.max(1, accounts.length)));
  const groups = new Map();
  const errors = [];
  let truncated = false;
  await Promise.all(
    accounts.map(async (acct) => {
      try {
        const folderNames = new Map();
        const files = [];
        let pageToken;
        let page = 0;
        for (; page < pagesEach; page++) {
          const params = new URLSearchParams({
            q: "'me' in owners and trashed = false",
            fields: 'nextPageToken,files(id,name,mimeType,size,md5Checksum,modifiedTime,parents,thumbnailLink)',
            pageSize: '1000',
            spaces: 'drive',
          });
          if (pageToken) params.set('pageToken', pageToken);
          const res = await gjson(env, acct, `/drive/v3/files?${params}`);
          for (const x of res.files || []) {
            if (x.mimeType === FOLDER) folderNames.set(x.id, x.name);
            else if (x.md5Checksum && Number(x.size) > 0) files.push(x);
          }
          pageToken = res.nextPageToken;
          if (!pageToken) break;
        }
        if (pageToken) truncated = true;
        for (const x of files) {
          const parent = (x.parents || [])[0];
          if (folderNames.get(parent) === PARTS_FOLDER) continue; // pieces of split files
          const key = `${x.md5Checksum}:${x.size}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push({
            ...fileOut(acct, x),
            folder: folderNames.get(parent) || 'My Drive',
          });
        }
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        errors.push(accountError(acct, e));
      }
    }),
  );
  const list = [...groups.values()]
    .filter((g) => g.length > 1)
    .map((files) => {
      files.sort((a, b) => (a.modifiedTime || '').localeCompare(b.modifiedTime || ''));
      return { size: files[0].size, files, wasted: files[0].size * (files.length - 1) };
    })
    .sort((a, b) => b.wasted - a.wasted)
    .slice(0, 300);
  return { groups: list, wasted: list.reduce((sum, g) => sum + g.wasted, 0), errors, truncated };
}

// ---------------------------------------------------------------- split files

// A file too big for any one account is stored as pieces in several accounts. A manifest in KV
// ({ id, name, size, mimeType, path, parts: [{ acct, id, size }], modifiedTime }) ties them together,
// and DrivePool shows it as a single file in the folder named by `path`.

async function loadSplits(env) {
  return (await env.KV.get('splits', 'json')) || [];
}

const splitOut = (m) => ({
  acct: 'split',
  id: m.id,
  name: m.name,
  mimeType: m.mimeType,
  size: m.size,
  modifiedTime: m.modifiedTime,
  thumb: false,
  link: null,
  split: true,
  splitAccts: [...new Set(m.parts.map((p) => p.acct))],
});

async function updateSplit(env, id, change) {
  const all = await loadSplits(env);
  const m = all.find((x) => x.id === id);
  if (!m) throw new HttpError(404, 'That split file no longer exists');
  change(m);
  await env.KV.put('splits', JSON.stringify(all));
}

async function deleteSplit(env, id) {
  const all = await loadSplits(env);
  const m = all.find((x) => x.id === id);
  if (!m) throw new HttpError(404, 'That split file no longer exists');
  const accounts = await loadAccounts(env);
  for (const p of m.parts) {
    const acct = accounts.find((a) => a.id === p.acct);
    if (acct) await gjson(env, acct, `/drive/v3/files/${p.id}`, { method: 'DELETE' }).catch(() => {});
  }
  await env.KV.put('splits', JSON.stringify(all.filter((x) => x.id !== id)));
}

// Decides how many bytes go to which account, biggest room first.
async function splitPlan(env, body) {
  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) throw new HttpError(400, 'Bad file size');
  const name = checkName(body.name);
  const chain = cleanChain(body.chain);
  const usable = (await accountsWithQuota(env))
    .filter((x) => !x.info.error && !x.acct.noUpload)
    .map((x) => ({ acct: x.acct, room: x.info.room == null ? Number.MAX_SAFE_INTEGER : x.info.room }))
    .filter((x) => x.room > 0)
    .sort((a, b) => b.room - a.room);
  const total = usable.reduce((sum, x) => sum + x.room, 0);
  if (total < size) {
    throw new HttpError(507, `Not enough room even when split: the file is ${fmtBytes(size)}, and all accounts together have ${fmtBytes(total)} available for uploads.`);
  }
  const parts = [];
  let offset = 0;
  for (const x of usable) {
    if (offset >= size) break;
    const take = Math.min(x.room, size - offset);
    parts.push({ index: parts.length, acct: x.acct.id, email: x.acct.email, offset, size: take });
    offset += take;
  }
  const id = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const plan = { id, name, size, mimeType: String(body.mimeType || 'application/octet-stream').slice(0, 100), path: chain.map((c) => c.name), parts };
  await env.KV.put(`splitplan:${id}`, JSON.stringify(plan), { expirationTtl: 2 * 86400 });
  return plan;
}

async function loadPlan(env, id) {
  const plan = await env.KV.get(`splitplan:${checkId(String(id || ''))}`, 'json');
  if (!plan) throw new HttpError(404, 'This split upload expired. Start the upload again.');
  return plan;
}

async function splitPartTarget(env, body) {
  const plan = await loadPlan(env, body.id);
  const part = plan.parts[Number(body.index)];
  if (!part) throw new HttpError(400, 'Bad piece number');
  const acct = await getAccount(env, part.acct);
  const ids = await resolveChain(env, acct, [{ name: PARTS_FOLDER, ids: {} }], true);
  return {
    acct: acct.id,
    email: acct.email,
    folderId: leafOf(ids),
    name: `${plan.id}.part${part.index + 1}`,
    token: await accessToken(env, acct, UPLOAD_TOKEN_MIN_MS),
    uploadBase: endpoints(env).api,
  };
}

async function splitCommit(env, body) {
  const plan = await loadPlan(env, body.id);
  const ids = Array.isArray(body.partIds) ? body.partIds : [];
  if (ids.length !== plan.parts.length) throw new HttpError(400, 'Some pieces are missing');
  const accounts = await loadAccounts(env);
  const parts = [];
  for (const [i, part] of plan.parts.entries()) {
    const acct = accounts.find((a) => a.id === part.acct);
    if (!acct) throw new HttpError(404, 'An account used by this file was disconnected');
    const meta = await gjson(env, acct, `/drive/v3/files/${checkId(ids[i])}?fields=id,size`);
    if (Number(meta.size) !== part.size) throw new HttpError(502, `Piece ${i + 1} did not arrive complete. Try the upload again.`);
    parts.push({ acct: part.acct, id: meta.id, size: part.size });
  }
  const all = await loadSplits(env);
  all.push({ id: plan.id, name: plan.name, size: plan.size, mimeType: plan.mimeType, path: plan.path, parts, modifiedTime: new Date().toISOString() });
  await env.KV.put('splits', JSON.stringify(all));
  await env.KV.delete(`splitplan:${plan.id}`);
  return { ok: true, accounts: [...new Set(parts.map((p) => p.acct))].length };
}

// Removes pieces of an upload that was cancelled or failed, so they do not waste space.
async function splitAbort(env, body) {
  const plan = await loadPlan(env, body.id).catch(() => null);
  const accounts = await loadAccounts(env);
  for (const p of Array.isArray(body.parts) ? body.parts : []) {
    const acct = accounts.find((a) => a.id === p?.acct);
    if (acct && ID_RE.test(String(p.id))) await gjson(env, acct, `/drive/v3/files/${p.id}`, { method: 'DELETE' }).catch(() => {});
  }
  if (plan) await env.KV.delete(`splitplan:${plan.id}`);
  return { ok: true };
}

// Streams the pieces one after another as one file. Supports a single byte range (for video seeking).
async function splitDownload(req, env, url, id) {
  const m = (await loadSplits(env)).find((x) => x.id === id);
  if (!m) throw new HttpError(404, 'That split file no longer exists');
  const accounts = await loadAccounts(env);
  let start = 0;
  let end = m.size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('Range') || '');
  if (range && (range[1] || range[2])) {
    if (range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(Number(range[2]), m.size - 1);
    } else {
      start = Math.max(0, m.size - Number(range[2]));
    }
    if (start > end || start >= m.size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${m.size}` } });
    }
  }
  const segments = [];
  let offset = 0;
  for (const p of m.parts) {
    const from = Math.max(start, offset);
    const to = Math.min(end, offset + p.size - 1);
    if (from <= to) segments.push({ p, from: from - offset, to: to - offset });
    offset += p.size;
  }
  const { readable, writable } = new TransformStream();
  (async () => {
    try {
      for (const seg of segments) {
        const acct = accounts.find((a) => a.id === seg.p.acct);
        if (!acct) throw new Error('account missing');
        const res = await gfetch(env, acct, `/drive/v3/files/${seg.p.id}?alt=media`, { headers: { Range: `bytes=${seg.from}-${seg.to}` } });
        if (!res.ok) throw new Error(`piece ${seg.p.id}: ${res.status}`);
        await res.body.pipeTo(writable, { preventClose: true });
      }
      await writable.close();
    } catch (e) {
      console.error('split download', e);
      await writable.abort(e).catch(() => {});
    }
  })();
  const fake = new Response(readable, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': m.mimeType,
      'Content-Length': String(end - start + 1),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${m.size}` } : {}),
    },
  });
  return streamOut(fake, url.searchParams.has('inline'), m.name);
}

// ---------------------------------------------------------------- moving files between accounts

// Google cannot move a file to another account, so it is copied (streamed inside Google's and
// Cloudflare's networks, not through the user's device), checked, and only then is the original
// deleted for good so its space is really freed.
async function transfer(env, body) {
  const from = await getAccount(env, body.acct);
  const id = checkId(body.id);
  const chain = cleanChain(body.chain);
  const meta = await gjson(env, from, `/drive/v3/files/${id}?fields=id,name,mimeType,size,md5Checksum,modifiedTime,trashed`);
  if (meta.trashed) throw new HttpError(400, `${meta.name} is in the trash`);
  if (meta.mimeType === FOLDER) throw new HttpError(400, 'Folders are moved file by file');
  if (meta.mimeType.startsWith('application/vnd.google-apps.')) {
    throw new HttpError(400, `${meta.name} is a Google Docs/Sheets/Slides file. These cannot be moved between accounts, and they use no storage space.`);
  }
  const size = Number(meta.size || 0);
  let to;
  if (body.to) {
    to = await getAccount(env, body.to);
    if (to.noUpload) throw new HttpError(403, `Uploads to ${to.email} are turned off`);
    const q = await quota(env, to);
    if (q.room != null && q.room < size) {
      throw new HttpError(507, `${to.email} does not have room for ${meta.name} (${fmtBytes(size)}; it has ${fmtBytes(q.room)} available, keeping 5% free for its Gmail)`);
    }
  } else {
    to = await pickAccount(env, size, {}, null, from.id);
  }
  if (to.id === from.id) throw new HttpError(400, `${meta.name} is already in ${to.email}`);

  const parent = leafOf(await resolveChain(env, to, chain, true));
  // If an identical copy is already there (e.g. an earlier attempt), use it instead of copying again.
  const same = await gjson(env, to, `/drive/v3/files?${new URLSearchParams({
    q: `name = ${quote(meta.name)} and ${quote(parent)} in parents and trashed = false`,
    fields: 'files(id,size,md5Checksum)',
  })}`);
  let copy = (same.files || []).find(
    (f) => Number(f.size || 0) === size && (!meta.md5Checksum || !f.md5Checksum || f.md5Checksum === meta.md5Checksum),
  );
  if (!copy) {
    const fileMeta = { name: meta.name, modifiedTime: meta.modifiedTime };
    if (parent !== 'root') fileMeta.parents = [parent];
    const init = await gfetch(env, to, '/upload/drive/v3/files?uploadType=resumable&fields=id,size,md5Checksum', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': meta.mimeType || 'application/octet-stream',
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify(fileMeta),
    });
    if (!init.ok) throw await googleError(init, to);
    const session = init.headers.get('Location');
    if (!session) throw new HttpError(502, 'Google did not open an upload session');
    const source = await gfetch(env, from, `/drive/v3/files/${id}?alt=media`);
    if (!source.ok) throw await googleError(source, from);
    let stream = new Uint8Array(0);
    if (size > 0) {
      const { readable, writable } = new FixedLengthStream(size);
      source.body.pipeTo(writable).catch(() => {});
      stream = readable;
    } else {
      await source.arrayBuffer();
    }
    const put = await fetch(session, { method: 'PUT', body: stream, headers: { Authorization: `Bearer ${await accessToken(env, to)}` } });
    if (!put.ok) throw new HttpError(502, `Copying ${meta.name} failed (${put.status}). The original was kept.`);
    copy = await put.json();
  }
  const sizeOk = copy.size == null || Number(copy.size) === size;
  const md5Ok = !meta.md5Checksum || !copy.md5Checksum || copy.md5Checksum === meta.md5Checksum;
  if (!sizeOk || !md5Ok) {
    await gjson(env, to, `/drive/v3/files/${copy.id}`, { method: 'DELETE' }).catch(() => {});
    throw new HttpError(502, `The copy of ${meta.name} did not match the original, so the original was kept`);
  }
  await gjson(env, from, `/drive/v3/files/${id}`, { method: 'DELETE' });
  return { ok: true, to: to.id, email: to.email, id: copy.id };
}

// Every file inside a folder (one account's part of it), with its path below that folder.
async function transferList(env, body) {
  const acct = await getAccount(env, body.acct);
  const out = [];
  const walk = async (folderId, path) => {
    const { files } = await listChildren(env, acct, folderId);
    for (const f of files) {
      if (f.mimeType === FOLDER) {
        await walk(f.id, [...path, f.name]);
        continue;
      }
      out.push({ id: f.id, name: f.name, size: f.size != null ? Number(f.size) : null, mimeType: f.mimeType, path });
      if (out.length > 2000) throw new HttpError(413, 'This folder has more than 2000 files. Move its subfolders one at a time.');
    }
  };
  await walk(checkId(body.id), []);
  return { files: out };
}

// ---------------------------------------------------------------- trash

// Everything you deleted, across all accounts. Items inside a deleted folder are not listed
// separately; restoring the folder brings them back.
async function trashList(env, include = null) {
  const accounts = await visibleAccounts(env, include);
  const files = [];
  const errors = [];
  await Promise.all(
    accounts.map(async (acct) => {
      try {
        let pageToken;
        for (let page = 0; page < MAX_PAGES; page++) {
          const params = new URLSearchParams({
            q: "trashed = true and 'me' in owners",
            fields: `nextPageToken,files(${FILE_FIELDS},trashedTime,explicitlyTrashed)`,
            pageSize: '1000',
            spaces: 'drive',
          });
          if (pageToken) params.set('pageToken', pageToken);
          const res = await gjson(env, acct, `/drive/v3/files?${params}`);
          for (const f of res.files || []) {
            if (f.explicitlyTrashed === false) continue;
            files.push({ ...fileOut(acct, f), trashedTime: f.trashedTime || null });
          }
          pageToken = res.nextPageToken;
          if (!pageToken) break;
        }
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        errors.push(accountError(acct, e));
      }
    }),
  );
  return { files, errors };
}

function restore(env, body) {
  return forEachItem(env, body.items, (acct, id) =>
    gjson(env, acct, `/drive/v3/files/${id}?fields=id`, { method: 'PATCH', json: { trashed: false } }),
  );
}

// Permanently deletes items that are already in the trash (frees their space at once).
function deleteForever(env, body) {
  return forEachItem(env, body.items, async (acct, id) => {
    const meta = await gjson(env, acct, `/drive/v3/files/${id}?fields=trashed`);
    if (!meta.trashed) throw new HttpError(400, 'Only items in the trash can be deleted for good');
    await gjson(env, acct, `/drive/v3/files/${id}`, { method: 'DELETE' });
  });
}

async function move(env, body) {
  const chain = cleanChain(body.chain);
  const dest = new Map(); // account id -> promise of destination folder id
  const destFor = (acct) => {
    if (!dest.has(acct.id)) {
      dest.set(
        acct.id,
        chain.length
          ? resolveChain(env, acct, chain, true).then(leafOf)
          : gjson(env, acct, '/drive/v3/files/root?fields=id').then((r) => r.id),
      );
    }
    return dest.get(acct.id);
  };
  const path = chain.map((c) => c.name);
  return forEachItem(env, body.items, async (acct, id) => {
    const to = await destFor(acct);
    if (to === id) throw new HttpError(400, 'A folder cannot be moved into itself');
    const { parents = [] } = await gjson(env, acct, `/drive/v3/files/${id}?fields=parents`);
    if (parents.length === 1 && parents[0] === to) return;
    const params = new URLSearchParams({ addParents: to, fields: 'id' });
    if (parents.length) params.set('removeParents', parents.join(','));
    await gjson(env, acct, `/drive/v3/files/${id}?${params}`, { method: 'PATCH', json: {} });
  }, (id) => updateSplit(env, id, (m) => (m.path = path)));
}

// ---------------------------------------------------------------- upload and download

// A file with the same name and size already in this folder, in any account.
// Same name and size is treated as the same file, so it is not uploaded twice.
// ---------------------------------------------------------------- phone backup

// A device key lets one phone (via an iPhone Shortcut) upload into "Phone backup". It cannot list,
// download or delete anything. Only a SHA-256 hash of each key is stored.
const PHONE_FOLDER = 'Phone backup';
const PHONE_MAX_BYTES = 95 * 1024 * 1024; // Cloudflare's free plan accepts request bodies up to 100 MB

const sha256 = async (text) => b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)));

async function loadDeviceKeys(env) {
  return (await env.KV.get('devicekeys', 'json')) || [];
}

async function deviceKeyList(env) {
  return (await loadDeviceKeys(env)).map(({ id, name, created, lastUsed, uploads }) => ({ id, name, created, lastUsed, uploads: uploads || 0 }));
}

async function deviceKeyCreate(env, body) {
  const keys = await loadDeviceKeys(env);
  if (keys.length >= 10) throw new HttpError(400, 'Remove an old key first (up to 10)');
  const secret = `dp_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
  const entry = {
    id: b64url(crypto.getRandomValues(new Uint8Array(9))),
    name: String(body.name || 'iPhone').trim().slice(0, 40) || 'iPhone',
    hash: await sha256(secret),
    created: Date.now(),
    lastUsed: null,
    uploads: 0,
  };
  keys.push(entry);
  await env.KV.put('devicekeys', JSON.stringify(keys));
  return { id: entry.id, name: entry.name, key: secret }; // the key is shown once and never stored
}

async function deviceKeyRemove(env, body) {
  const keys = await loadDeviceKeys(env);
  const left = keys.filter((k) => k.id !== body.id);
  if (left.length === keys.length) throw new HttpError(404, 'That key was already removed');
  await env.KV.put('devicekeys', JSON.stringify(left));
  return { ok: true };
}

const EXT_FOR_TYPE = {
  'image/jpeg': 'jpg',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/quicktime': 'mov',
  'video/mp4': 'mp4',
};

// POST /api/phone-upload?name=IMG_1234&taken=2026-11-20T10:00:00Z  (Authorization: Bearer dp_..., body = the file)
async function phoneKey(req, env) {
  const auth = /^Bearer\s+(dp_[A-Za-z0-9_-]{20,})$/.exec(req.headers.get('Authorization') || '');
  const keys = await loadDeviceKeys(env);
  const hash = auth ? await sha256(auth[1]) : '';
  const key = keys.find((k) => sameString(k.hash, hash));
  if (!key) {
    await limitAttempts(req, env);
    throw new HttpError(401, 'This phone key is not valid (it may have been removed). Create a new one in DrivePool → Phone backup.');
  }
  return key;
}

// GET /api/phone-since -> { since }: the shortcut uploads only photos taken after this.
// It is the newest photo date this phone has backed up; the first time, 30 days before the key was made.
async function phoneSince(req, env) {
  const key = await phoneKey(req, env);
  const since = key.lastTaken || key.created - 30 * 86400000;
  return json({ since: new Date(since).toISOString() });
}

async function phoneUpload(req, env, url) {
  const key = await phoneKey(req, env);
  const size = Number(req.headers.get('Content-Length'));
  if (!Number.isFinite(size) || size <= 0) throw new HttpError(411, 'The file is empty or its size is unknown');
  if (size > PHONE_MAX_BYTES) {
    throw new HttpError(413, `This file is ${fmtBytes(size)}. Phone backup takes files up to ${fmtBytes(PHONE_MAX_BYTES)}; upload bigger videos in DrivePool instead.`);
  }
  const type = (req.headers.get('Content-Type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  let name = String(url.searchParams.get('name') || '').replace(/[\\/\r\n]/g, '_').trim().slice(0, 200) || `photo-${Date.now()}`;
  if (!/\.[A-Za-z0-9]{2,5}$/.test(name) && EXT_FOR_TYPE[type]) name += `.${EXT_FOR_TYPE[type]}`;

  // "Phone backup / 2026-11", by the month the photo was taken when the phone says so
  const taken = new Date(url.searchParams.get('taken') || Date.now());
  const takenMs = url.searchParams.get('taken') && !Number.isNaN(taken.getTime()) ? taken.getTime() : 0;
  const month = (Number.isNaN(taken.getTime()) ? new Date() : taken).toISOString().slice(0, 7);
  const chain = [{ name: PHONE_FOLDER, ids: {} }, { name: month, ids: {} }];

  const save = async (patch) => {
    const all = await loadDeviceKeys(env);
    const k = all.find((x) => x.id === key.id);
    if (k) Object.assign(k, patch(k));
    await env.KV.put('devicekeys', JSON.stringify(all));
  };

  const duplicate = await findDuplicate(env, chain, name, size);
  if (duplicate) {
    await req.body?.cancel().catch(() => {});
    await save((k) => ({ lastUsed: Date.now(), lastTaken: Math.max(k.lastTaken || 0, takenMs) || null }));
    return json({ ok: true, skipped: true, name, message: 'Already backed up' });
  }

  const acct = await pickAccount(env, size);
  const parent = leafOf(await resolveChain(env, acct, chain, true));
  const init = await gfetch(env, acct, '/upload/drive/v3/files?uploadType=resumable&fields=id,size', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': type,
      'X-Upload-Content-Length': String(size),
    },
    body: JSON.stringify({ name, parents: [parent] }),
  });
  if (!init.ok) throw await googleError(init, acct);
  const { readable, writable } = new FixedLengthStream(size);
  req.body.pipeTo(writable).catch(() => {});
  const put = await fetch(init.headers.get('Location'), {
    method: 'PUT',
    body: readable,
    headers: { Authorization: `Bearer ${await accessToken(env, acct)}` },
  });
  if (!put.ok) throw new HttpError(502, `Google did not accept ${name} (${put.status}). Try again later.`);
  const saved = await put.json();
  await save((k) => ({ lastUsed: Date.now(), uploads: (k.uploads || 0) + 1, lastTaken: Math.max(k.lastTaken || 0, takenMs) || null }));
  return json({ ok: true, name, account: acct.email, folder: `${PHONE_FOLDER}/${month}`, id: saved.id });
}

async function findDuplicate(env, chain, name, size) {
  const accounts = await loadAccounts(env);
  const found = await Promise.all(
    accounts.map(async (acct) => {
      try {
        const ids = await resolveChain(env, acct, chain, false);
        if (!ids) return null;
        const params = new URLSearchParams({
          q: `name = ${quote(name)} and ${quote(leafOf(ids))} in parents and trashed = false and mimeType != '${FOLDER}'`,
          fields: 'files(id,size)',
          pageSize: '20',
        });
        const res = await gjson(env, acct, `/drive/v3/files?${params}`);
        const f = (res.files || []).find((x) => Number(x.size) === size);
        return f ? { acct: acct.id, email: acct.email, id: f.id } : null;
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
        return null; // an unreachable account cannot block uploads
      }
    }),
  );
  return found.find(Boolean) || null;
}

// Chooses where a new file goes and hands the browser what it needs to send
// the bytes directly to Google.
async function uploadTarget(env, body) {
  const size = Number(body.size);
  if (!Number.isFinite(size) || size < 0) throw new HttpError(400, 'Bad file size');
  const chain = cleanChain(body.chain);
  if (body.name != null && !body.force) {
    const duplicate = await findDuplicate(env, chain, checkName(body.name), size);
    if (duplicate) return { duplicate };
  }
  const acct = await pickAccount(env, size, body.pending || {}, typeof body.acct === 'string' ? body.acct : null);
  const ids = await resolveChain(env, acct, chain, true);
  return {
    acct: acct.id,
    email: acct.email,
    folderId: leafOf(ids),
    chainIds: ids,
    token: await accessToken(env, acct, UPLOAD_TOKEN_MIN_MS),
    uploadBase: endpoints(env).api,
  };
}

async function uploadToken(env, body) {
  const acct = await getAccount(env, body.acct);
  return { token: await accessToken(env, acct, UPLOAD_TOKEN_MIN_MS) };
}

async function download(req, env, url, acct, id, name = url.searchParams.get('name'), inline = url.searchParams.has('inline')) {
  const headers = {};
  const range = req.headers.get('Range');
  if (range) headers.Range = range;
  const res = await gfetch(env, acct, `/drive/v3/files/${id}?alt=media`, { headers });
  if (!res.ok) throw await googleError(res, acct);
  return streamOut(res, inline, name);
}

// Passes a file from Google through to the browser. Only safe media types are
// ever shown inline; everything else is forced to download.
function streamOut(res, inlineWanted, rawName, cache = 'private, no-store') {
  const type = res.headers.get('Content-Type') || 'application/octet-stream';
  const inline = inlineWanted && INLINE_OK.test(type);
  const name = (rawName || 'download').replace(/[\r\n"\\/]/g, '_');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  const out = new Headers({
    'Content-Type': inline ? type : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cache,
    'X-Content-Type-Options': 'nosniff',
  });
  for (const h of ['Content-Length', 'Content-Range']) {
    if (res.headers.get(h)) out.set(h, res.headers.get(h));
  }
  return new Response(res.body, { status: res.status, headers: out });
}

// The token only ever goes to Google's own hosts (or the configured stand-in when testing).
function isGoogleHost(env, link) {
  const google = link.protocol === 'https:' && /(^|\.)(googleusercontent\.com|google\.com)$/.test(link.hostname);
  return google || link.origin === new URL(endpoints(env).api).origin;
}

// 2048 is used by the viewer for photos browsers cannot open themselves (HEIC from iPhones,
// camera RAW): Google converts them to JPEG at that size.
const THUMB_SIZES = [220, 400, 800, 2048];

async function thumbnail(env, url, acct, id) {
  const wanted = Number(url.searchParams.get('s'));
  const size = THUMB_SIZES.includes(wanted) ? wanted : THUMB_SIZES[0];
  const meta = await gjson(env, acct, `/drive/v3/files/${id}?fields=thumbnailLink`);
  let link;
  try {
    // Google's link ends in "=s220" (longest side in pixels); ask for the size the page needs.
    link = new URL(String(meta.thumbnailLink).replace(/=s\d+$/, `=s${size}`));
  } catch {
    throw new HttpError(404, 'No thumbnail');
  }
  if (!isGoogleHost(env, link)) throw new HttpError(404, 'No thumbnail');
  const res = await fetch(link, { headers: { Authorization: `Bearer ${await accessToken(env, acct)}` } });
  const type = res.headers.get('Content-Type') || '';
  if (!res.ok || !/^image\/(png|jpeg|gif|webp)/.test(type)) throw new HttpError(404, 'No thumbnail');
  return new Response(res.body, {
    headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' },
  });
}

// Notes the app sends about problems on a device; they appear in `wrangler tail`.
function clientLog(env, body) {
  const short = (v) => JSON.stringify(v ?? null).slice(0, 600);
  console.log('client', String(body.event || '?').slice(0, 40), short(body.data), String(body.ua || '').slice(0, 200));
  return { ok: true };
}

// ---------------------------------------------------------------- share links

// A share is { id, acct, fileId, folder: { name, ids } | null, name, size, mimeType, created, expires }.
// Anyone with the link can download; the link stops working when it expires or is removed.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function loadShares(env, liveOnly = false) {
  const all = (await env.KV.get('shares', 'json')) || [];
  return liveOnly ? all.filter((x) => !x.expires || x.expires > Date.now()) : all;
}

async function shareCreate(env, body) {
  const days = [0, 1, 7, 30].includes(Number(body.days)) ? Number(body.days) : 7;
  const shares = (await loadShares(env)).filter((x) => !x.expires || x.expires > Date.now()); // drop expired ones
  const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const share = { id, created: Date.now(), expires: days ? Date.now() + days * 86400000 : null };
  if (body.folder) {
    const ids = {};
    const accounts = await loadAccounts(env);
    for (const [acct, fid] of Object.entries(body.folder.ids || {})) {
      if (accounts.some((a) => a.id === acct)) ids[acct] = checkId(fid);
    }
    if (!Object.keys(ids).length) throw new HttpError(400, 'Nothing to share');
    Object.assign(share, { folder: { name: checkName(body.folder.name), ids }, name: checkName(body.folder.name) });
  } else {
    const acct = await getAccount(env, body.acct);
    const meta = await gjson(env, acct, `/drive/v3/files/${checkId(body.id)}?fields=id,name,size,mimeType,trashed`);
    if (meta.trashed) throw new HttpError(400, 'That file is in the trash');
    if (meta.mimeType.startsWith('application/vnd.google-apps.')) {
      throw new HttpError(400, 'Google Docs, Sheets and Slides cannot be shared as a download. Use "Open in Google Drive" and share from there.');
    }
    Object.assign(share, { acct: acct.id, fileId: meta.id, name: meta.name, size: meta.size ? Number(meta.size) : null, mimeType: meta.mimeType });
  }
  shares.push(share);
  await env.KV.put('shares', JSON.stringify(shares));
  return share;
}

async function shareRemove(env, body) {
  const shares = await loadShares(env);
  const left = shares.filter((x) => x.id !== body.id);
  if (left.length === shares.length) throw new HttpError(404, 'That link was already removed');
  await env.KV.put('shares', JSON.stringify(left));
  return { ok: true };
}

function sharePage(title, body, status = 200) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · DrivePool</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/share.css">
</head>
<body>
<main class="share">
<div class="share-brand"><img src="/icon.svg" alt="" width="28" height="28"><span>DrivePool</span></div>
${body}
</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    },
  });
}

const sizeText = (n) => (n == null ? '' : fmtBytes(Number(n)));

async function shareRoute(req, env, url) {
  const [, , id, sub, acctId, fileId] = url.pathname.split('/');
  const share = (await loadShares(env)).find((x) => x.id === id);
  if (!share || (share.expires && share.expires < Date.now())) {
    throw new HttpError(404, 'This link has expired or was removed by its owner.');
  }
  const expiry = share.expires ? `Link works until ${new Date(share.expires).toUTCString().slice(5, 16)}` : '';

  if (!share.folder) {
    const acct = await getAccount(env, share.acct);
    if (sub === 'dl') return download(req, env, url, acct, share.fileId, share.name, false);
    if (sub === 'view') {
      if (!/^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(share.mimeType)) throw new HttpError(404, 'No preview');
      return download(req, env, url, acct, share.fileId, share.name, true);
    }
    if (sub) throw new HttpError(404, 'Not found');
    const isImage = /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(share.mimeType || '');
    return sharePage(
      share.name,
      `<h1>${esc(share.name)}</h1>
<p class="muted">${esc(sizeText(share.size))}</p>
${isImage ? `<img class="share-preview" src="/s/${esc(id)}/view" alt="">` : ''}
<a class="share-btn" href="/s/${esc(id)}/dl">Download</a>
<p class="muted small">${esc(expiry)}</p>`,
    );
  }

  // a shared folder: its files, from every account the folder lives in
  if (sub === 'f') {
    const fid = checkId(fileId || '');
    const folderId = share.folder.ids[acctId];
    if (!folderId) throw new HttpError(404, 'Not found');
    const acct = await getAccount(env, acctId);
    const meta = await gjson(env, acct, `/drive/v3/files/${fid}?fields=name,parents,trashed,mimeType`);
    if (meta.trashed || !(meta.parents || []).includes(folderId) || meta.mimeType === FOLDER) throw new HttpError(404, 'This file is no longer in the shared folder.');
    return download(req, env, url, acct, fid, meta.name, false);
  }
  if (sub) throw new HttpError(404, 'Not found');
  const accounts = await loadAccounts(env);
  const rows = [];
  for (const [aid, folderId] of Object.entries(share.folder.ids)) {
    const acct = accounts.find((a) => a.id === aid);
    if (!acct) continue;
    try {
      const { files } = await listChildren(env, acct, folderId);
      for (const x of files) {
        if (x.mimeType === FOLDER || x.mimeType.startsWith('application/vnd.google-apps.')) continue;
        rows.push({ name: x.name, size: x.size, href: `/s/${id}/f/${aid}/${x.id}` });
      }
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
    }
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const list = rows.length
    ? `<ul class="share-list">${rows.map((r) => `<li><a href="${esc(r.href)}"><span class="name">${esc(r.name)}</span><span class="muted">${esc(sizeText(r.size))}</span></a></li>`).join('')}</ul>`
    : '<p class="muted">This folder is empty.</p>';
  return sharePage(
    share.folder.name,
    `<h1>${esc(share.folder.name)}</h1>
<p class="muted">${rows.length} file${rows.length === 1 ? '' : 's'} · tap a file to download it</p>
${list}
<p class="muted small">${esc(expiry)}</p>`,
  );
}

// ---------------------------------------------------------------- Google Photos (photos you pick)

// Google lets outside apps see only the photos the user picks in Google's own
// picker, and only for about an hour. Nothing is copied or stored.

function needsPhotos(acct) {
  if (!acct.photos) {
    throw new HttpError(409, `Reconnect ${acct.email} and tick the Google Photos box to view its photos here`, { reconnect: true });
  }
}

async function pjson(env, acct, path, init = {}) {
  const res = await fetch(endpoints(env).photos + path, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${await accessToken(env, acct)}` },
  });
  if (res.status === 401 || res.status === 403) {
    const msg = (await res.json().catch(() => null))?.error?.message || '';
    if (/not been used|disabled/i.test(msg)) {
      throw new HttpError(503, 'The Google Photos Picker API is not turned on in Google Cloud Console yet (see README)');
    }
    throw new HttpError(409, `Google Photos access was refused for ${acct.email}. Reconnect it and tick the Google Photos box.`, { reconnect: true });
  }
  if (!res.ok) throw await googleError(res, acct);
  return res.json();
}

const durationMs = (d, fallback) => {
  const n = parseFloat(d);
  return Number.isFinite(n) && n > 0 ? n * 1000 : fallback;
};

async function photosSession(env, body) {
  const acct = await getAccount(env, body.acct);
  needsPhotos(acct);
  const s = await pjson(env, acct, '/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pickingConfig: { maxItemCount: '500' } }),
  });
  if (!s.id || !s.pickerUri) throw new HttpError(502, 'Google Photos did not start a picking session');
  return {
    id: s.id,
    pickerUri: s.pickerUri,
    pollMs: durationMs(s.pollingConfig?.pollInterval, 3000),
    timeoutMs: durationMs(s.pollingConfig?.timeoutIn, 15 * 60 * 1000),
  };
}

async function photosPoll(env, body) {
  const acct = await getAccount(env, body.acct);
  needsPhotos(acct);
  const id = checkId(body.id);
  const s = await pjson(env, acct, `/v1/sessions/${id}`);
  if (!s.mediaItemsSet) return { ready: false, pollMs: durationMs(s.pollingConfig?.pollInterval, 3000) };
  const items = [];
  let pageToken;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ sessionId: id, pageSize: '100' });
    if (pageToken) params.set('pageToken', pageToken);
    const res = await pjson(env, acct, `/v1/mediaItems?${params}`);
    for (const m of res.mediaItems || []) {
      const f = m.mediaFile || {};
      if (!f.baseUrl) continue;
      const video = m.type === 'VIDEO' || /^video\//.test(f.mimeType || '');
      items.push({
        id: m.id,
        baseUrl: f.baseUrl,
        mimeType: f.mimeType || (video ? 'video/mp4' : 'image/jpeg'),
        filename: f.filename || (video ? 'video.mp4' : 'photo.jpg'),
        createTime: m.createTime || null,
      });
    }
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return { ready: true, items };
}

// Shows a picked photo or video. Google requires the account's token on these links.
async function gphoto(req, env, url, acct) {
  const raw = url.searchParams.get('u') || '';
  let link;
  try {
    link = new URL(raw);
  } catch {
    throw new HttpError(400, 'Bad photo link');
  }
  if (!isGoogleHost(env, link) || link.search || link.hash) throw new HttpError(400, 'Bad photo link');
  const s = url.searchParams.get('s');
  const n = THUMB_SIZES.includes(Number(s)) ? Number(s) : null;
  const suffix = s === 'video' ? '=dv' : s === 'download' ? '=d' : s === 'full' ? '=w2560-h2560' : `=w${n || 220}-h${n || 220}`;
  const headers = { Authorization: `Bearer ${await accessToken(env, acct)}` };
  const range = req.headers.get('Range');
  if (range) headers.Range = range;
  const res = await fetch(raw + suffix, { headers });
  if (!res.ok) throw new HttpError(410, 'This Google Photos link has expired. Pick the photos again.');
  return streamOut(res, !url.searchParams.has('dl'), url.searchParams.get('name') || 'photo', n ? 'private, max-age=3000' : 'private, no-store');
}
