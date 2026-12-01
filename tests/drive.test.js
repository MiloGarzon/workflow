const test = require('node:test');
const assert = require('node:assert/strict');
const FFDrive = require('../web/drive.js');

function fake(responses) {
  const calls = [];
  const queue = [...responses];
  const transport = async (req) => {
    calls.push(req);
    const r = queue.shift();
    if (!r) throw new Error('unexpected request ' + req.method + ' ' + req.url);
    return { status: 200, body: '', ...r };
  };
  return { transport, calls };
}
const j = (o) => JSON.stringify(o);

test('uploadDoc new: resumable POST then PUT', async () => {
  const { transport, calls } = fake([
    { location: 'https://upload.example/session1' },
    { body: j({ id: 'D1', modifiedTime: 'T1' }) },
  ]);
  const meta = j({ title: 'X' });
  const out = await FFDrive.create(transport).uploadDoc({
    driveId: null, folderId: 'F', name: 'x.json', json: '{"a":1}', ffId: 'a', ffModified: '5', meta,
  });
  assert.deepEqual(out, { driveId: 'D1', driveTime: 'T1' });
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,modifiedTime');
  assert.deepEqual(JSON.parse(calls[0].body), {
    name: 'x.json', parents: ['F'], mimeType: 'application/json', description: meta,
    appProperties: { ffId: 'a', ffModified: '5', ffKind: 'doc' },
  });
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].url, 'https://upload.example/session1');
  assert.equal(calls[1].body, '{"a":1}');
});

test('uploadDoc existing: PATCH without parents, kind base', async () => {
  const { transport, calls } = fake([
    { location: 'https://upload.example/s2' },
    { body: j({ id: 'D9', modifiedTime: 'T2' }) },
  ]);
  const out = await FFDrive.create(transport).uploadDoc({
    driveId: 'D9', folderId: 'F', name: 'x.json', json: '{}', ffId: 'a', ffModified: '6', meta: '{}', kind: 'base',
  });
  assert.deepEqual(out, { driveId: 'D9', driveTime: 'T2' });
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, 'https://www.googleapis.com/upload/drive/v3/files/D9?uploadType=resumable&fields=id,modifiedTime');
  const b = JSON.parse(calls[0].body);
  assert.equal('parents' in b, false);
  assert.equal(b.appProperties.ffKind, 'base');
});

test('listDocs follows nextPageToken and maps fields', async () => {
  const { transport, calls } = fake([
    { body: j({ nextPageToken: 'P2', files: [
      { id: 'd1', name: 'n1', modifiedTime: 't1', description: '{"k":1}', appProperties: { ffId: 'a', ffModified: '1' } },
    ] }) },
    { body: j({ files: [
      { id: 'd2', name: 'n2', modifiedTime: 't2', description: 'not json', appProperties: { ffId: 'b', ffModified: '2', ffKind: 'base' } },
    ] }) },
  ]);
  const docs = await FFDrive.create(transport).listDocs('F');
  assert.deepEqual(docs, [
    { driveId: 'd1', name: 'n1', ffId: 'a', ffModified: '1', driveTime: 't1', meta: { k: 1 }, kind: 'doc' },
    { driveId: 'd2', name: 'n2', ffId: 'b', ffModified: '2', driveTime: 't2', meta: null, kind: 'base' },
  ]);
  assert.equal(calls[0].method, 'GET');
  assert.ok(calls[0].url.includes('q=' + encodeURIComponent("'F' in parents and trashed=false")));
  assert.ok(!calls[0].url.includes('pageToken'));
  assert.ok(calls[1].url.includes('pageToken=P2'));
});

test('ensureReader: already present -> no POST, false', async () => {
  const { transport, calls } = fake([
    { body: j({ permissions: [{ id: 'p', emailAddress: 'Ana@FilmFlowTV.com', role: 'reader' }] }) },
  ]);
  assert.equal(await FFDrive.create(transport).ensureReader('F', 'ana@filmflowtv.com'), false);
  assert.equal(calls.length, 1);
});

test('ensureReader: missing -> POST permission, true', async () => {
  const { transport, calls } = fake([
    { body: j({ permissions: [] }) },
    { body: j({ id: 'p' }) },
  ]);
  assert.equal(await FFDrive.create(transport).ensureReader('F', 'ana@filmflowtv.com'), true);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].url, 'https://www.googleapis.com/drive/v3/files/F/permissions?sendNotificationEmail=false');
  assert.deepEqual(JSON.parse(calls[1].body), { type: 'user', role: 'reader', emailAddress: 'ana@filmflowtv.com' });
});

test('401 -> AuthError, 500 -> DriveError with status', async () => {
  await assert.rejects(
    FFDrive.create(fake([{ status: 401 }]).transport).downloadDoc('x'),
    (e) => e instanceof FFDrive.AuthError);
  await assert.rejects(
    FFDrive.create(fake([{ status: 500 }]).transport).downloadDoc('x'),
    (e) => e instanceof FFDrive.DriveError && e.status === 500);
});

test('403 por permisos del token -> AuthError; otros 403 -> DriveError', async () => {
  const scope = j({ error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } });
  await assert.rejects(FFDrive.create(fake([{ status: 403, body: scope }]).transport).downloadDoc('x'),
    (e) => e instanceof FFDrive.AuthError);
  const scope2 = j({ error: { code: 403, details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
  await assert.rejects(FFDrive.create(fake([{ status: 403, body: scope2 }]).transport).downloadDoc('x'),
    (e) => e instanceof FFDrive.AuthError);
  const file = j({ error: { code: 403, errors: [{ reason: 'insufficientFilePermissions' }] } });
  await assert.rejects(FFDrive.create(fake([{ status: 403, body: file }]).transport).downloadDoc('x'),
    (e) => !(e instanceof FFDrive.AuthError) && e instanceof FFDrive.DriveError && e.status === 403);
  await assert.rejects(FFDrive.create(fake([{ status: 403, body: 'no json' }]).transport).downloadDoc('x'),
    (e) => !(e instanceof FFDrive.AuthError) && e.status === 403);
});

test('findOrCreateFolder: finds existing, escapes quotes, else creates', async () => {
  let f = fake([{ body: j({ files: [{ id: 'FOLD' }] }) }]);
  assert.equal(await FFDrive.create(f.transport).findOrCreateFolder("Bob's"), 'FOLD');
  assert.ok(f.calls[0].url.includes(encodeURIComponent("name='Bob\\'s'")));
  assert.ok(f.calls[0].url.includes('orderBy=createdTime'));
  f = fake([{ body: j({ files: [] }) }, { body: j({ id: 'NEW' }) }]);
  assert.equal(await FFDrive.create(f.transport).findOrCreateFolder('FilmFlow Workflow'), 'NEW');
  assert.equal(f.calls[1].method, 'POST');
  assert.deepEqual(JSON.parse(f.calls[1].body), { name: 'FilmFlow Workflow', mimeType: 'application/vnd.google-apps.folder' });
});

test('downloadDoc uses alt=media; trash PATCHes trashed', async () => {
  let f = fake([{ body: 'RAW' }]);
  assert.equal(await FFDrive.create(f.transport).downloadDoc('D'), 'RAW');
  assert.equal(f.calls[0].url, 'https://www.googleapis.com/drive/v3/files/D?alt=media');
  f = fake([{ body: '{}' }]);
  await FFDrive.create(f.transport).trash('D');
  assert.equal(f.calls[0].method, 'PATCH');
  assert.deepEqual(JSON.parse(f.calls[0].body), { trashed: true });
});

test('listTeam: shared folders with owner and docs', async () => {
  const { transport, calls } = fake([
    { body: j({ files: [{ id: 'F1', owners: [{ displayName: 'Ana', emailAddress: 'ana@x.com' }] }] }) },
    { body: j({ files: [{ id: 'd1', name: 'n', modifiedTime: 't', appProperties: { ffId: 'a', ffModified: '1' } }] }) },
  ]);
  const team = await FFDrive.create(transport).listTeam();
  assert.equal(team.length, 1);
  assert.deepEqual(team[0].owner, { name: 'Ana', email: 'ana@x.com' });
  assert.equal(team[0].folderId, 'F1');
  assert.equal(team[0].docs[0].driveId, 'd1');
  assert.ok(calls[0].url.includes(encodeURIComponent("sharedWithMe and name='FilmFlow Workflow' and mimeType='application/vnd.google-apps.folder' and trashed=false")));
  assert.ok(calls[0].url.includes('owners'));
});
