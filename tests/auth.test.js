const test = require('node:test');
const assert = require('node:assert/strict');
const FFAuth = require('../web/auth.js');

const D = 'filmflowtv.com';
test('checkIdentity acepta cuenta del dominio', () => {
  const id = FFAuth.checkIdentity({ hd: D, email_verified: true, email: 'a@filmflowtv.com', name: 'A', picture: 'p' }, D);
  assert.deepEqual(id, { email: 'a@filmflowtv.com', name: 'A', picture: 'p' });
});
test('checkIdentity rechaza sin hd', () => {
  assert.throws(() => FFAuth.checkIdentity({ email_verified: true, email: 'a@filmflowtv.com' }, D), /Solo cuentas @filmflowtv.com/);
});
test('checkIdentity rechaza otro hd', () => {
  assert.throws(() => FFAuth.checkIdentity({ hd: 'gmail.com', email_verified: true, email: 'a@gmail.com' }, D), /Solo cuentas/);
});
test('checkIdentity rechaza email no verificado', () => {
  assert.throws(() => FFAuth.checkIdentity({ hd: D, email_verified: false, email: 'a@filmflowtv.com' }, D), /Solo cuentas/);
});

// ===== navegador simulado: google (GIS), fetch (userinfo) y kv =====
const DRIVE = 'https://www.googleapis.com/auth/drive.file';
const tick = () => new Promise((r) => setImmediate(r));
async function until(fn) { for (let i = 0; i < 50 && !fn(); i++) await tick(); assert.ok(fn(), 'condición no alcanzada'); }

function browser({ identity, userEmail = 'a@filmflowtv.com' } = {}) {
  const env = { requests: [], revoked: [], kv: {}, userEmail, fetched: [] };
  if (identity) env.kv['auth.identity'] = JSON.stringify(identity);
  let cb, ecb;
  global.window = {
    FFConfig: { DOMAIN: D, WEB_CLIENT_ID: 'x' },
    FFDrive: require('../web/drive.js'),
    FFWeb: { call: async (cmd, d) => cmd === 'kvGet' ? (env.kv[d.key] || null) : cmd === 'kvSet' ? (env.kv[d.key] = d.value) : null },
    google: { accounts: { oauth2: {
      initTokenClient: (o) => { cb = o.callback; ecb = o.error_callback; return { requestAccessToken: (opts) => { env.requests.push(opts || {}); } }; },
      hasGrantedAllScopes: (r, ...sc) => sc.every((x) => String(r.scope || '').split(' ').includes(x)),
      revoke: (t) => { env.revoked.push(t); },
    } } },
  };
  global.google = global.window.google;
  env.prevFetch = global.fetch;
  global.fetch = async (url, o) => {
    const auth = (o && o.headers && o.headers.Authorization) || '';
    env.fetched.push({ url, auth });
    if (url.includes('userinfo')) {
      return { ok: true, json: async () => ({ hd: D, email_verified: true, email: env.userEmail, name: 'X' }) };
    }
    if (env.status401) { env.status401--; return { status: 401, text: async () => '', headers: { get: () => null } }; }
    return { status: 200, text: async () => 'ok', headers: { get: () => null } };
  };
  env.fail = (type = 'popup_failed_to_open') => ecb({ type });
  env.grant = (token, scope = 'openid email profile ' + DRIVE) => cb({ access_token: token, expires_in: 3600, scope });
  delete require.cache[require.resolve('../web/auth.js')];
  env.A = require('../web/auth.js');
  env.Drive = global.window.FFDrive;
  env.done = () => { delete global.window; delete global.google; global.fetch = env.prevFetch; };
  return env;
}
const ME = { email: 'a@filmflowtv.com', name: 'A', picture: '' };

test('peticiones de token concurrentes comparten una promesa y ambas resuelven', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const p1 = b.A.reconnect(), p2 = b.A.reconnect();
    assert.equal(b.requests.length, 1);
    b.grant('t');
    assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
    const p3 = b.A.ensureScope('s1');
    await until(() => b.requests.length === 2);
    b.grant('t2', 'openid ' + DRIVE + ' s1');
    assert.equal(await p3, true);
  } finally { b.done(); }
});

test('reconnect con otra cuenta: AuthError, revoca el token nuevo y no lo usa', async () => {
  const b = browser({ identity: ME, userEmail: 'B@filmflowtv.com' });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    b.grant('ajeno');
    await assert.rejects(p, (e) => e instanceof b.Drive.AuthError && /Inicia sesión con a@filmflowtv.com/.test(e.message));
    assert.deepEqual(b.revoked, ['ajeno']);
    // el siguiente uso de Drive pide un token nuevo en silencio: el ajeno nunca se instaló
    b.userEmail = 'a@filmflowtv.com';
    const t = b.A.transport({ method: 'GET', url: 'https://www.googleapis.com/drive/v3/files' });
    await until(() => b.requests.length === 2);
    assert.equal(b.requests[1].prompt, 'none');
    b.grant('mio');
    await t;
    assert.equal(b.fetched.at(-1).auth, 'Bearer mio');
  } finally { b.done(); }
});

test('renovación silenciosa con otra cuenta: AuthError, revoca y no la usa (mayúsculas no cuentan)', async () => {
  const b = browser({ identity: ME, userEmail: 'A@FilmFlowTV.com' });
  try {
    await b.A.restore();
    let t = b.A.transport({ method: 'GET', url: 'https://x/files' });
    await until(() => b.requests.length === 1);
    assert.equal(b.requests[0].prompt, 'none');
    b.grant('mio');
    assert.equal((await t).status, 200);
    // Drive responde 401: renovación silenciosa, y Google devuelve otra cuenta
    b.status401 = 1;
    b.userEmail = 'otro@filmflowtv.com';
    t = b.A.transport({ method: 'GET', url: 'https://x/files' });
    await until(() => b.requests.length === 2);
    assert.equal(b.requests[1].prompt, 'none');
    b.grant('ajeno');
    await assert.rejects(t, (e) => e instanceof b.Drive.AuthError && /Inicia sesión con a@filmflowtv.com/.test(e.message));
    assert.deepEqual(b.revoked, ['ajeno']);
    assert.ok(!b.fetched.some((f) => f.url === 'https://x/files' && f.auth === 'Bearer ajeno'));
  } finally { b.done(); }
});

test('ensureScope no reutiliza una petición base en curso', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const base = b.A.reconnect();
    const extra = b.A.ensureScope('https://www.googleapis.com/auth/drive.readonly');
    await tick();
    assert.equal(b.requests.length, 1);
    b.grant('base'); // sin drive.readonly
    assert.equal(await base, true);
    await until(() => b.requests.length === 2);
    assert.match(b.requests[1].scope, /drive\.readonly/);
    b.grant('extra', 'openid ' + DRIVE + ' https://www.googleapis.com/auth/drive.readonly');
    assert.equal(await extra, true);
  } finally { b.done(); }
});

test('signIn sin la casilla de Drive: no completa el login y vuelve a pedir permisos', async () => {
  const b = browser();
  try {
    await b.A.restore();
    const p = b.A.signIn();
    b.grant('sin-drive', 'openid email profile');
    await assert.rejects(p, /Google Drive/);
    assert.deepEqual(b.revoked, ['sin-drive']);
    assert.equal(b.A.identity(), null);
    assert.equal(b.kv['auth.identity'], undefined);
    const p2 = b.A.signIn();
    assert.equal(b.requests[1].prompt, 'consent');
    await tick(); await tick(); // fetch de userinfo del intento anterior ya resuelto
    b.grant('ok');
    assert.equal((await p2).email, 'a@filmflowtv.com');
  } finally { b.done(); }
});

test('reconnect sin la casilla de Drive: AuthError y el siguiente intento pide consentimiento', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    b.grant('sin-drive', 'openid email profile');
    await assert.rejects(p, (e) => e.name === 'AuthError' && /Google Drive/.test(e.message));
    const p2 = b.A.reconnect();
    assert.equal(b.requests[1].prompt, 'consent');
    b.grant('ok');
    assert.equal(await p2, true);
  } finally { b.done(); }
});

// ===== token guardado por dispositivo (auth.token) =====
const stored = (b) => (b.kv['auth.token'] ? JSON.parse(b.kv['auth.token']) : null);

test('signIn guarda el token con su vencimiento y la cuenta', async () => {
  const b = browser();
  try {
    await b.A.restore();
    const p = b.A.signIn();
    b.grant('t1');
    await p;
    const s = stored(b);
    assert.equal(s.value, 't1');
    assert.equal(s.email, 'a@filmflowtv.com');
    assert.ok(s.exp > Date.now() + 50 * 60 * 1000);
  } finally { b.done(); }
});

test('reconnect guarda el token nuevo', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    b.grant('t2');
    await p;
    assert.equal(stored(b).value, 't2');
    assert.equal(b.A.needsGesture(), false);
  } finally { b.done(); }
});

test('restore instala un token guardado vigente: Drive no le pide nada a Google', async () => {
  const b = browser({ identity: ME });
  b.kv['auth.token'] = JSON.stringify({ value: 'guardado', exp: Date.now() + 30 * 60 * 1000, email: 'A@FilmFlowTV.com' });
  try {
    await b.A.restore();
    const r = await b.A.transport({ method: 'GET', url: 'https://x/files' });
    assert.equal(r.status, 200);
    assert.equal(b.requests.length, 0);
    assert.equal(b.fetched.at(-1).auth, 'Bearer guardado');
  } finally { b.done(); }
});

for (const [name, tok] of [
  ['vencido', { value: 'viejo', exp: Date.now() - 1000, email: 'a@filmflowtv.com' }],
  ['de otra cuenta', { value: 'ajeno', exp: Date.now() + 30 * 60 * 1000, email: 'b@filmflowtv.com' }],
]) {
  test('restore descarta un token guardado ' + name, async () => {
    const b = browser({ identity: ME });
    b.kv['auth.token'] = JSON.stringify(tok);
    try {
      await b.A.restore();
      assert.equal(b.kv['auth.token'], null);
      const t = b.A.transport({ method: 'GET', url: 'https://x/files' });
      await until(() => b.requests.length === 1);
      assert.equal(b.requests[0].prompt, 'none');
      b.grant('nuevo');
      await t;
      assert.equal(b.fetched.at(-1).auth, 'Bearer nuevo');
      assert.ok(!b.fetched.some((f) => f.auth === 'Bearer ' + tok.value));
    } finally { b.done(); }
  });
}

test('restore sin sesión descarta el token guardado', async () => {
  const b = browser();
  b.kv['auth.token'] = JSON.stringify({ value: 'x', exp: Date.now() + 60000, email: 'a@filmflowtv.com' });
  try {
    assert.equal(await b.A.restore(), null);
    assert.equal(b.kv['auth.token'], null);
  } finally { b.done(); }
});

test('signOut borra el token guardado', async () => {
  const b = browser({ identity: ME });
  b.kv['auth.token'] = JSON.stringify({ value: 'guardado', exp: Date.now() + 30 * 60 * 1000, email: 'a@filmflowtv.com' });
  try {
    await b.A.restore();
    await b.A.signOut();
    assert.equal(b.kv['auth.token'], null);
    assert.equal(b.kv['auth.identity'], null);
    assert.deepEqual(b.revoked, ['guardado']);
  } finally { b.done(); }
});

test('un 401 forzado borra el token guardado antes de pedir otro', async () => {
  const b = browser({ identity: ME });
  b.kv['auth.token'] = JSON.stringify({ value: 'guardado', exp: Date.now() + 30 * 60 * 1000, email: 'a@filmflowtv.com' });
  try {
    await b.A.restore();
    b.status401 = 1;
    const t = b.A.transport({ method: 'GET', url: 'https://x/files' });
    await until(() => b.requests.length === 1);
    assert.equal(b.kv['auth.token'], null);
    // la renovación silenciosa falla (popup bloqueado): AuthError, sin token guardado, y basta un gesto
    b.fail();
    await assert.rejects(t, (e) => e instanceof b.Drive.AuthError);
    assert.equal(b.kv['auth.token'], null);
    assert.equal(b.A.needsGesture(), true);
  } finally { b.done(); }
});

test('otra cuenta no se resuelve con un gesto: needsGesture es false y el token guardado no cambia', async () => {
  const b = browser({ identity: ME, userEmail: 'otro@filmflowtv.com' });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    b.grant('ajeno');
    await assert.rejects(p, /Inicia sesión con/);
    assert.equal(b.A.needsGesture(), false);
    assert.equal(b.kv['auth.token'], undefined);
  } finally { b.done(); }
});

test('reconnect abre la petición de Google de forma síncrona (dentro del gesto)', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    assert.equal(b.requests.length, 1); // sin ningún await de por medio
    b.grant('t');
    await p;
  } finally { b.done(); }
});

test('cerrar sesión mientras Google responde: el token nuevo no se instala ni se guarda', async () => {
  const b = browser({ identity: ME });
  try {
    await b.A.restore();
    const p = b.A.reconnect();
    await b.A.signOut();
    b.grant('tarde');
    await assert.rejects(p, (e) => e instanceof b.Drive.AuthError);
    assert.equal(b.kv['auth.token'], null);
    assert.deepEqual(b.revoked, ['tarde']);
  } finally { b.done(); }
});
