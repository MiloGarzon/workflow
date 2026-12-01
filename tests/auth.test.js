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

test('peticiones de token concurrentes comparten una promesa y ambas resuelven', async () => {
  let cb, calls = 0;
  global.window = {
    FFConfig: { DOMAIN: 'filmflowtv.com', WEB_CLIENT_ID: 'x' },
    google: { accounts: { oauth2: {
      initTokenClient: (o) => { cb = o.callback; return { requestAccessToken: () => { calls++; } }; },
      hasGrantedAllScopes: (r, ...sc) => sc.every(s => r.scope.split(' ').includes(s)),
    } } },
  };
  global.google = global.window.google;
  delete require.cache[require.resolve('../web/auth.js')];
  const A = require('../web/auth.js');
  const p1 = A.reconnect(), p2 = A.reconnect();
  assert.equal(calls, 1);
  cb({ access_token: 't', expires_in: 3600 });
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  const p3 = A.ensureScope('s1');
  cb({ access_token: 't', expires_in: 3600, scope: 'openid s1' });
  assert.equal(await p3, true);
  delete global.window; delete global.google;
});
