const test = require('node:test');
const assert = require('node:assert/strict');
const FFSync = require('../web/sync.js');
const { AuthError, DriveError } = require('../web/drive.js');

const ADMIN = 'admin@filmflowtv.com';
const doc = (id, name, updatedAt, extra) => ({ id, name, version: '', sections: [], updatedAt, ...(extra || {}) });

// native falso en memoria: biblioteca, kv y plantilla base
function fakeNative({ docs = [], kv = {}, base = null } = {}) {
  const lib = new Map();
  const store = new Map(Object.entries(kv));
  let baseJson = base;
  const calls = [];
  const put = (p) => lib.set(p.id, { json: JSON.stringify(p), meta: { id: p.id, name: p.name, modified: p.updatedAt } });
  docs.forEach(put);
  async function native(cmd, data = {}) {
    calls.push(cmd);
    switch (cmd) {
      case 'libList': return [...lib.values()].map((x) => ({ ...x.meta }));
      case 'libLoad': return lib.has(data.id) ? lib.get(data.id).json : null;
      case 'libSave': lib.set(data.id, { json: data.json, meta: JSON.parse(data.meta) }); return true;
      case 'libDelete': lib.delete(data.id); return true;
      case 'kvGet': return store.has(data.key) ? store.get(data.key) : null;
      case 'kvSet': if (data.value == null) store.delete(data.key); else store.set(data.key, data.value); return true;
      case 'loadBaseTemplate': return baseJson;
      case 'saveBaseTemplate': baseJson = data.json; return true;
      case 'resetBaseTemplate': baseJson = null; return true;
      default: throw new Error('unexpected native ' + cmd);
    }
  }
  return { native, lib, kv: store, calls, base: () => baseJson };
}

// drive falso en memoria
function fakeDrive(files = []) {
  let clock = 100;
  const tick = () => 'T' + (clock++);
  const byId = new Map(files.map((f) => [f.driveId, { kind: 'doc', ...f }]));
  let n = 0;
  const calls = { ensureReader: [], uploadDoc: [], trash: [], listDocs: 0, downloadDoc: [] };
  const d = {
    files: byId,
    calls,
    async findOrCreateFolder() { return 'FOLDER'; },
    async ensureReader(folderId, email) { calls.ensureReader.push([folderId, email]); return false; },
    async listDocs() {
      calls.listDocs++;
      return [...byId.values()].map((f) => ({
        driveId: f.driveId, name: f.name, ffId: f.ffId, ffModified: f.ffModified, driveTime: f.driveTime, meta: null, kind: f.kind,
      }));
    },
    async uploadDoc(o) {
      calls.uploadDoc.push(o);
      const driveId = o.driveId || 'D' + (++n);
      const f = { driveId, name: o.name, ffId: o.ffId, ffModified: o.ffModified, driveTime: tick(), json: o.json, kind: o.kind || 'doc', meta: o.meta };
      byId.set(driveId, f);
      return { driveId, driveTime: f.driveTime };
    },
    async downloadDoc(driveId) { calls.downloadDoc.push(driveId); return byId.get(driveId).json; },
    async trash(driveId) { calls.trash.push(driveId); byId.delete(driveId); },
  };
  return d;
}

function make(nat, drive, extra) {
  const statuses = [];
  const updates = [];
  const sync = FFSync.create({
    native: nat.native, drive, identity: 'user@filmflowtv.com', adminEmail: ADMIN,
    onStatus: (s) => statuses.push(s), onRemoteUpdate: (id) => updates.push(id), ...(extra || {}),
  });
  return { sync, statuses, updates, last: () => statuses[statuses.length - 1] };
}
const stateOf = (nat) => JSON.parse(nat.kv.get('sync.state') || '{}');

test('first run uploads local docs and records state', async () => {
  const nat = fakeNative({ docs: [doc('a', 'X', '2026-01-01T00:00:00.000Z')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'ok');
  assert.equal(drive.calls.uploadDoc.length, 1);
  const up = drive.calls.uploadDoc[0];
  assert.equal(up.name, 'X.ffworkflow');
  assert.equal(up.ffId, 'a');
  assert.equal(up.ffModified, '2026-01-01T00:00:00.000Z');
  assert.equal(up.folderId, 'FOLDER');
  assert.equal(up.driveId, null);
  assert.equal(JSON.parse(up.json).id, 'a');
  assert.deepEqual(stateOf(nat), { a: { driveId: 'D1', syncedModified: '2026-01-01T00:00:00.000Z', syncedDriveTime: 'T100' } });
  assert.deepEqual(drive.calls.ensureReader, [['FOLDER', ADMIN]]);
  assert.equal(nat.kv.get('sync.folderId'), 'FOLDER');
  // segunda pasada: nada que hacer
  await t.sync.runOnce();
  assert.equal(drive.calls.uploadDoc.length, 1);
  assert.equal(t.last().state, 'ok');
});

test('conflict keeps both', async () => {
  const local = doc('a', 'X', '2026-01-02T00:00:00.000Z', { note: 'local' });
  const remote = doc('a', 'X', '2026-01-03T00:00:00.000Z', { note: 'remote' });
  const nat = fakeNative({
    docs: [local],
    kv: { 'sync.state': JSON.stringify({ a: { driveId: 'D9', syncedModified: '2026-01-01T00:00:00.000Z', syncedDriveTime: 'T1' } }) },
  });
  const drive = fakeDrive([{ driveId: 'D9', name: 'X.ffworkflow', ffId: 'a', ffModified: remote.updatedAt, driveTime: 'T2', json: JSON.stringify(remote) }]);
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'ok');
  const list = await nat.native('libList');
  assert.equal(list.length, 2);
  const loser = list.find((m) => m.id !== 'a');
  assert.match(loser.name, /^X \(conflicto \d{4}-\d{2}-\d{2} \d{2}:\d{2}\)$/);
  assert.equal(JSON.parse(nat.lib.get(loser.id).json).note, 'local');
  assert.notEqual(loser.modified, local.updatedAt);
  // el ganador (remoto, más reciente) queda igual en ambos lados
  assert.equal(JSON.parse(nat.lib.get('a').json).note, 'remote');
  assert.deepEqual(stateOf(nat).a, { driveId: 'D9', syncedModified: remote.updatedAt, syncedDriveTime: 'T2' });
  assert.deepEqual(t.updates, ['a']);
  // la copia perdedora sube en el siguiente ciclo
  await t.sync.runOnce();
  assert.equal(drive.calls.uploadDoc.length, 1);
  assert.equal(drive.calls.uploadDoc[0].ffId, loser.id);
});

test('conflict with local winner uploads local and keeps remote as copy', async () => {
  const local = doc('a', 'X', '2026-01-05T00:00:00.000Z', { note: 'local' });
  const remote = doc('a', 'X', '2026-01-03T00:00:00.000Z', { note: 'remote' });
  const nat = fakeNative({
    docs: [local],
    kv: { 'sync.state': JSON.stringify({ a: { driveId: 'D9', syncedModified: '2026-01-01T00:00:00.000Z', syncedDriveTime: 'T1' } }) },
  });
  const drive = fakeDrive([{ driveId: 'D9', name: 'X.ffworkflow', ffId: 'a', ffModified: remote.updatedAt, driveTime: 'T2', json: JSON.stringify(remote) }]);
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(JSON.parse(drive.files.get('D9').json).note, 'local');
  assert.equal(JSON.parse(nat.lib.get('a').json).note, 'local');
  const loser = [...nat.lib.keys()].find((k) => k !== 'a');
  assert.equal(JSON.parse(nat.lib.get(loser).json).note, 'remote');
  assert.deepEqual(stateOf(nat).a, { driveId: 'D9', syncedModified: local.updatedAt, syncedDriveTime: drive.files.get('D9').driveTime });
});

test('auth error stops cycle', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1'), doc('b', 'B', '2')] });
  const drive = fakeDrive();
  const up = drive.uploadDoc;
  let n = 0;
  drive.uploadDoc = async (o) => { if (++n === 2) throw new AuthError('expired'); return up(o); };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'auth');
  const st = stateOf(nat);
  const first = drive.calls.uploadDoc[0].ffId;
  assert.deepEqual(Object.keys(st), [first]);
  assert.equal(drive.files.size, 1);
});

test('offline', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')], kv: { 'sync.tombstones': JSON.stringify(['z']) } });
  const before = new Map(nat.kv);
  const drive = fakeDrive();
  drive.listDocs = async () => { throw new TypeError('Failed to fetch'); };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'offline');
  assert.deepEqual(nat.kv, before);
});

test('admin share skipped for admin identity', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive, { identity: ADMIN.toUpperCase() });
  await t.sync.runOnce();
  assert.equal(t.last().state, 'ok');
  assert.deepEqual(drive.calls.ensureReader, []);
});

test('download new remote doc and notify editor', async () => {
  const remote = doc('r', 'R', '2026-02-01T00:00:00.000Z');
  const nat = fakeNative();
  const drive = fakeDrive([{ driveId: 'D5', name: 'R.ffworkflow', ffId: 'r', ffModified: remote.updatedAt, driveTime: 'T7', json: JSON.stringify(remote) }]);
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(JSON.parse(nat.lib.get('r').json).name, 'R');
  assert.equal(nat.lib.get('r').meta.modified, remote.updatedAt);
  assert.deepEqual(stateOf(nat).r, { driveId: 'D5', syncedModified: remote.updatedAt, syncedDriveTime: 'T7' });
  assert.deepEqual(t.updates, ['r']);
});

test('download into open dirty doc is skipped and retried later', async () => {
  const local = doc('a', 'A', '1');
  const remote = doc('a', 'A', '2', { note: 'remote' });
  const nat = fakeNative({ docs: [local], kv: { 'sync.state': JSON.stringify({ a: { driveId: 'D1', syncedModified: '1', syncedDriveTime: 'T1' } }) } });
  const drive = fakeDrive([{ driveId: 'D1', name: 'A.ffworkflow', ffId: 'a', ffModified: '2', driveTime: 'T2', json: JSON.stringify(remote) }]);
  let dirty = true;
  const t = make(nat, drive, { editing: () => ({ id: 'a', dirty }) });
  await t.sync.runOnce();
  assert.equal(JSON.parse(nat.lib.get('a').json).note, undefined);
  assert.equal(stateOf(nat).a.syncedDriveTime, 'T1');
  dirty = false;
  await t.sync.runOnce();
  assert.equal(JSON.parse(nat.lib.get('a').json).note, 'remote');
  assert.equal(stateOf(nat).a.syncedDriveTime, 'T2');
});

test('noteDeleted trashes remote and clears tombstone and state', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  await t.sync.runOnce();
  await nat.native('libDelete', { id: 'a' });
  await t.sync.noteDeleted('a');
  assert.deepEqual(JSON.parse(nat.kv.get('sync.tombstones')), ['a']);
  await t.sync.runOnce();
  assert.deepEqual(drive.calls.trash, ['D1']);
  assert.deepEqual(JSON.parse(nat.kv.get('sync.tombstones') || '[]'), []);
  assert.deepEqual(stateOf(nat), {});
});

test('remote deletion removes unchanged local doc', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1'), doc('b', 'B', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  await t.sync.runOnce();
  drive.files.delete('D1');
  await t.sync.runOnce();
  assert.equal(nat.lib.has(drive.calls.uploadDoc[0].ffId), false);
  assert.equal(nat.lib.size, 1);
});

test('empty remote folder with synced state never deletes local docs', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  await t.sync.runOnce();
  drive.files.clear(); // carpeta borrada o vaciada
  await t.sync.runOnce();
  assert.equal(nat.lib.has('a'), true);
  await t.sync.runOnce();
  assert.equal(nat.lib.has('a'), true);
  assert.equal([...drive.files.values()].filter((f) => f.ffId === 'a').length, 1);
});

test('base template syncs as kind base', async () => {
  const base = JSON.stringify(doc('base-x', 'Plantilla', 'whatever'));
  const nat = fakeNative({ base, kv: { 'sync.baseModified': '2026-03-01T00:00:00.000Z' } });
  const drive = fakeDrive();
  const t = make(nat, drive);
  await t.sync.runOnce();
  const up = drive.calls.uploadDoc[0];
  assert.equal(up.name, 'plantilla-base.ffworkflow');
  assert.equal(up.kind, 'base');
  assert.equal(up.ffId, '__base__');
  assert.equal(up.ffModified, '2026-03-01T00:00:00.000Z');
  assert.equal(stateOf(nat).__base__.syncedModified, '2026-03-01T00:00:00.000Z');

  // otro dispositivo recibe la plantilla
  const nat2 = fakeNative();
  const t2 = make(nat2, drive);
  await t2.sync.runOnce();
  assert.equal(nat2.base(), base);
  assert.equal(nat2.kv.get('sync.baseModified'), '2026-03-01T00:00:00.000Z');
  assert.equal(nat2.lib.size, 0);
});

test('generic drive error on one doc does not block the others', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1'), doc('b', 'B', '2')] });
  const drive = fakeDrive();
  const up = drive.uploadDoc;
  let n = 0;
  drive.uploadDoc = async (o) => { if (++n === 1) throw new DriveError(403, 'quota'); return up(o); };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'error');
  assert.equal(Object.keys(stateOf(nat)).length, 1);
});

test('kick during a run schedules exactly one follow-up run', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')] });
  const drive = fakeDrive();
  const list = drive.listDocs;
  let release;
  const gate = new Promise((r) => { release = r; });
  let active = 0, maxActive = 0;
  drive.listDocs = async (f) => {
    active++; maxActive = Math.max(maxActive, active);
    if (drive.calls.listDocs === 0) await gate;
    try { return await list(f); } finally { active--; }
  };
  const t = make(nat, drive);
  const p1 = t.sync.runOnce();
  const p2 = t.sync.runOnce();
  const p3 = t.sync.runOnce();
  release();
  await Promise.all([p1, p2, p3]);
  assert.equal(maxActive, 1);
  assert.equal(drive.calls.listDocs, 2);
  assert.equal(drive.calls.uploadDoc.length, 1);
});

test('pending counts unsynced docs and tombstones', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1'), doc('b', 'B', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  assert.equal(await t.sync.pending(), 2);
  await t.sync.runOnce();
  assert.equal(await t.sync.pending(), 0);
  await t.sync.noteDeleted('a');
  assert.equal(await t.sync.pending(), 1);
});

test('download skipped when the doc was saved locally during the cycle', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')], kv: { 'sync.state': JSON.stringify({ a: { driveId: 'D1', syncedModified: '1', syncedDriveTime: 'T1' } }) } });
  const drive = fakeDrive([{ driveId: 'D1', name: 'A.ffworkflow', ffId: 'a', ffModified: '2', driveTime: 'T2', json: JSON.stringify(doc('a', 'A', '2', { note: 'remote' })) }]);
  const dl = drive.downloadDoc;
  let once = true;
  drive.downloadDoc = async (id) => {
    // el usuario guarda (saveToLibrary) mientras se descarga
    if (once) { once = false; await nat.native('libSave', { id: 'a', json: JSON.stringify(doc('a', 'A', '3', { note: 'mine' })), meta: JSON.stringify({ id: 'a', name: 'A', modified: '3' }) }); }
    return dl(id);
  };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(JSON.parse(nat.lib.get('a').json).note, 'mine');
  assert.equal(stateOf(nat).a.syncedDriveTime, 'T1');
  assert.deepEqual(t.updates, []);
  // siguiente ciclo: conflicto, se conservan ambos
  await t.sync.runOnce();
  const notes = [...nat.lib.values()].map((x) => JSON.parse(x.json).note).sort();
  assert.deepEqual(notes, ['mine', 'remote']);
});

test('remote-winner conflict skipped when the doc was saved locally during the cycle', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '2')], kv: { 'sync.state': JSON.stringify({ a: { driveId: 'D1', syncedModified: '1', syncedDriveTime: 'T1' } }) } });
  const drive = fakeDrive([{ driveId: 'D1', name: 'A.ffworkflow', ffId: 'a', ffModified: '5', driveTime: 'T2', json: JSON.stringify(doc('a', 'A', '5', { note: 'remote' })) }]);
  const dl = drive.downloadDoc;
  let once = true;
  drive.downloadDoc = async (id) => {
    if (once) { once = false; await nat.native('libSave', { id: 'a', json: JSON.stringify(doc('a', 'A', '3', { note: 'mine' })), meta: JSON.stringify({ id: 'a', name: 'A', modified: '3' }) }); }
    return dl(id);
  };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(nat.lib.size, 1);
  assert.equal(JSON.parse(nat.lib.get('a').json).note, 'mine');
  assert.equal(stateOf(nat).a.syncedDriveTime, 'T1');
});

test('base download skipped when base was saved during the cycle', async () => {
  const nat = fakeNative({ base: JSON.stringify(doc('b', 'Mine', 'x')), kv: {
    'sync.baseModified': '2026-01-01T00:00:00.000Z',
    'sync.state': JSON.stringify({ __base__: { driveId: 'DB', syncedModified: '2026-01-01T00:00:00.000Z', syncedDriveTime: 'T1' } }),
  } });
  const drive = fakeDrive([{ driveId: 'DB', name: 'plantilla-base.ffworkflow', ffId: '__base__', kind: 'base', ffModified: '2026-02-01T00:00:00.000Z', driveTime: 'T2', json: JSON.stringify(doc('b', 'Remote', 'y')) }]);
  const dl = drive.downloadDoc;
  let once = true;
  const t = make(nat, drive);
  drive.downloadDoc = async (id) => {
    if (once) { once = false; await t.sync.baseSaved(); await nat.native('saveBaseTemplate', { json: JSON.stringify(doc('b', 'Newer', 'z')) }); }
    return dl(id);
  };
  await t.sync.runOnce();
  assert.equal(JSON.parse(nat.base()).name, 'Newer');
  assert.equal(stateOf(nat).__base__.syncedDriveTime, 'T1');
});

test('cached folder that no longer exists (404) is resolved again in the same cycle', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')], kv: {
    'sync.folderId': 'GONE',
    'sync.state': JSON.stringify({ a: { driveId: 'OLD', syncedModified: '1', syncedDriveTime: 'T1' } }),
  } });
  const drive = fakeDrive();
  const list = drive.listDocs;
  const er = drive.ensureReader;
  drive.ensureReader = async (f, e) => { if (f === 'GONE') throw new DriveError(404, 'notFound'); return er(f, e); };
  drive.listDocs = async (f) => { if (f === 'GONE') throw new DriveError(404, 'notFound'); return list(f); };
  const t = make(nat, drive);
  await t.sync.runOnce();
  assert.equal(t.last().state, 'ok');
  assert.equal(nat.kv.get('sync.folderId'), 'FOLDER');
  assert.equal(nat.lib.has('a'), true);
  assert.equal(drive.calls.uploadDoc.length, 1);
  assert.equal(drive.calls.uploadDoc[0].folderId, 'FOLDER');
  assert.equal(stateOf(nat).a.driveId, 'D1');
});

test('stop() halts kick/runOnce and waits for the running cycle; start() resumes', async () => {
  const nat = fakeNative({ docs: [doc('a', 'A', '1')] });
  const drive = fakeDrive();
  const t = make(nat, drive);
  const p = t.sync.runOnce();
  t.sync.kick(5);
  await t.sync.stop();
  assert.equal(t.last().state, 'ok'); // the in-flight cycle finished before stop resolved
  const ups = drive.calls.uploadDoc.length;
  await nat.native('libSave', { id: 'b', json: JSON.stringify(doc('b', 'B', '2')), meta: JSON.stringify({ id: 'b', name: 'B', modified: '2' }) });
  t.sync.kick(0);
  await t.sync.runOnce();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(drive.calls.uploadDoc.length, ups);
  await p;
  t.sync.start();
  await t.sync.runOnce();
  assert.equal(drive.calls.uploadDoc.length, ups + 1);
  await t.sync.runOnce();
  assert.equal(drive.calls.uploadDoc.length, ups + 1);
});
