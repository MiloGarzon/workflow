// Planificador de sincronización puro: decide qué hacer con cada id.
// Sin red ni DOM; recibe el estado y devuelve una lista de acciones.
(function () {
  function dedupeRemote(remote) {
    const byId = new Map();
    for (const r of remote) {
      const cur = byId.get(r.ffId);
      if (!cur || r.driveTime > cur.driveTime) byId.set(r.ffId, r);
    }
    return byId;
  }

  function planSync({ local, remote, state, tombstones }) {
    const locals = new Map(local.map((l) => [l.id, l]));
    const remotes = dedupeRemote(remote);
    const dead = new Set(tombstones);
    const ids = new Set([...locals.keys(), ...remotes.keys(), ...Object.keys(state), ...dead]);
    const actions = [];

    for (const id of ids) {
      const L = locals.get(id);
      const R = remotes.get(id);
      const S = state[id];

      if (dead.has(id)) {
        actions.push(R ? { type: 'trashRemote', id, driveId: R.driveId } : { type: 'forget', id });
        continue;
      }

      if (!S) {
        if (L && R) {
          actions.push(L.modified === R.ffModified
            ? { type: 'link', id, driveId: R.driveId }
            : { type: 'conflict', id, driveId: R.driveId, winner: R.ffModified > L.modified ? 'remote' : 'local' });
        } else if (L) {
          actions.push({ type: 'upload', id, driveId: null });
        } else if (R) {
          actions.push({ type: 'download', id, driveId: R.driveId });
        }
        continue;
      }

      if (!R) {
        if (!L) actions.push({ type: 'forget', id });
        else if (L.modified !== S.syncedModified) actions.push({ type: 'upload', id, driveId: null });
        else actions.push({ type: 'deleteLocal', id });
        continue;
      }

      if (!L) { actions.push({ type: 'download', id, driveId: R.driveId }); continue; }

      const localChanged = L.modified !== S.syncedModified;
      const remoteChanged = R.driveTime !== S.syncedDriveTime;
      if (localChanged && remoteChanged) {
        actions.push({ type: 'conflict', id, driveId: R.driveId, winner: R.ffModified > L.modified ? 'remote' : 'local' });
      } else if (localChanged) {
        actions.push({ type: 'upload', id, driveId: R.driveId });
      } else if (remoteChanged) {
        actions.push({ type: 'download', id, driveId: R.driveId });
      }
    }
    return actions;
  }

  const api = { planSync };
  if (typeof module === 'object') module.exports = api; else window.FFSyncPlan = api;
})();
