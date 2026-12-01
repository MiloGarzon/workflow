const test = require('node:test');
const assert = require('node:assert/strict');
const { planSync } = require('../web/sync-plan.js');

const st = (driveId, m, t) => ({ driveId, syncedModified: m, syncedDriveTime: t });
const rem = (driveId, ffId, ffModified, driveTime) => ({ driveId, ffId, ffModified, driveTime });
const run = (o) => planSync({ local: [], remote: [], state: {}, tombstones: [], ...o });

test('upload when only local changed', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '2' }],
    remote: [rem('d1', 'a', '1', 't1')],
  }), [{ type: 'upload', id: 'a', driveId: 'd1' }]);
});

test('download when only remote changed', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '1' }],
    remote: [rem('d1', 'a', '2', 't2')],
  }), [{ type: 'download', id: 'a', driveId: 'd1' }]);
});

test('conflict picks newer updatedAt', () => {
  const state = { a: st('d1', '1', 't1') };
  assert.deepEqual(run({
    state,
    local: [{ id: 'a', modified: '2025-01-02' }],
    remote: [rem('d1', 'a', '2025-01-03', 't2')],
  }), [{ type: 'conflict', id: 'a', driveId: 'd1', winner: 'remote' }]);
  assert.deepEqual(run({
    state,
    local: [{ id: 'a', modified: '2025-01-04' }],
    remote: [rem('d1', 'a', '2025-01-03', 't2')],
  }), [{ type: 'conflict', id: 'a', driveId: 'd1', winner: 'local' }]);
});

test('conflict tie goes to local', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '5' }],
    remote: [rem('d1', 'a', '5', 't2')],
  })[0].winner, 'local');
});

test('new local uploads with null driveId', () => {
  assert.deepEqual(run({ local: [{ id: 'a', modified: '1' }] }),
    [{ type: 'upload', id: 'a', driveId: null }]);
});

test('new remote downloads', () => {
  assert.deepEqual(run({ remote: [rem('d1', 'a', '1', 't1')] }),
    [{ type: 'download', id: 'a', driveId: 'd1' }]);
});

test('same ffId on both without state: equal modified links', () => {
  assert.deepEqual(run({
    local: [{ id: 'a', modified: '1' }],
    remote: [rem('d1', 'a', '1', 't1')],
  }), [{ type: 'link', id: 'a', driveId: 'd1' }]);
});

test('same ffId on both without state: different modified conflicts', () => {
  assert.deepEqual(run({
    local: [{ id: 'a', modified: '2' }],
    remote: [rem('d1', 'a', '1', 't1')],
  }), [{ type: 'conflict', id: 'a', driveId: 'd1', winner: 'local' }]);
});

test('tombstone with remote trashes remote', () => {
  assert.deepEqual(run({
    tombstones: ['a'],
    state: { a: st('d1', '1', 't1') },
    remote: [rem('d1', 'a', '1', 't1')],
  }), [{ type: 'trashRemote', id: 'a', driveId: 'd1' }]);
});

test('tombstone without remote forgets', () => {
  assert.deepEqual(run({ tombstones: ['a'], state: { a: st('d1', '1', 't1') } }),
    [{ type: 'forget', id: 'a' }]);
});

test('remote gone, local unchanged deletes local', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '1' }],
  }), [{ type: 'deleteLocal', id: 'a' }]);
});

test('remote gone, local changed uploads as new', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '2' }],
  }), [{ type: 'upload', id: 'a', driveId: null }]);
});

test('unchanged produces no actions', () => {
  assert.deepEqual(run({
    state: { a: st('d1', '1', 't1') },
    local: [{ id: 'a', modified: '1' }],
    remote: [rem('d1', 'a', '1', 't1')],
  }), []);
});

test('duplicate remote ffId uses newest driveTime', () => {
  assert.deepEqual(run({
    remote: [rem('d1', 'a', '1', 't1'), rem('d2', 'a', '1', 't3')],
  }), [{ type: 'download', id: 'a', driveId: 'd2' }]);
});

test('__base__ is treated like any other id', () => {
  assert.deepEqual(run({ local: [{ id: '__base__', modified: '1' }] }),
    [{ type: 'upload', id: '__base__', driveId: null }]);
});
