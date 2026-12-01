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
