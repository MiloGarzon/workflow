// Motor de sincronización con Google Drive.
// Lee la biblioteca local (native), lista la carpeta en Drive, pide el plan a
// planSync y ejecuta las acciones una por una. Sin DOM: la UI llega por onStatus.
(function () {
  const planSync = typeof module === 'object' ? require('./sync-plan.js').planSync : window.FFSyncPlan.planSync;
  const AuthError = typeof module === 'object' ? require('./drive.js').AuthError : window.FFDrive.AuthError;

  const BASE_ID = '__base__';
  const BASE_NAME = 'plantilla-base.ffworkflow';
  const K_STATE = 'sync.state';
  const K_TOMB = 'sync.tombstones';
  const K_FOLDER = 'sync.folderId';
  const K_BASE = 'sync.baseModified';
  const INTERVAL = 60000;

  // mismas reglas que app.js (nombre legible y metadatos de la biblioteca)
  const defaultName = (p) => ([p.name || 'Proyecto', p.version || ''].join(' ').trim() || 'Proyecto').replace(/[\\/:*?"<>|]+/g, '-');
  const defaultMeta = (p) => JSON.stringify({ id: p.id, name: p.name || 'Sin nombre', code: p.code || '', client: p.client || '', version: p.version || '', docTitle: p.docTitle || '', date: p.date || '', theme: p.theme || 'dark', accent: p.accent || '#37A14F', sections: (p.sections || []).length, active: (p.sections || []).filter((x) => !x.hidden).length, modified: p.updatedAt || new Date().toISOString() });
  const localUid = () => Math.random().toString(36).slice(2, 10);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

  function isOffline(e) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
    return e instanceof TypeError && /fetch|network|load failed/i.test(String(e.message));
  }

  function create(opts) {
    const { native, drive } = opts;
    const identity = String(opts.identity || '').toLowerCase();
    const adminEmail = String(opts.adminEmail || '').toLowerCase();
    const folderName = opts.folderName || 'FilmFlow Workflow';
    const onStatus = opts.onStatus || (() => { });
    const onRemoteUpdate = opts.onRemoteUpdate || (() => { });
    const editing = opts.editing || (() => ({ id: null, dirty: false }));
    const nameOf = opts.nameOf || defaultName;
    const metaOf = opts.metaOf || defaultMeta;
    const now = opts.now || (() => new Date());
    const newId = opts.uid || (() => {
      const u = typeof window !== 'undefined' && window.FFDefaults && window.FFDefaults.uid;
      return u ? u() + u() : localUid() + localUid();
    });

    let status = { state: 'idle' };
    const setStatus = (s) => { status = s; try { onStatus(s); } catch (e) { } };

    // ---------- kv ----------
    async function kvJson(key, fallback) {
      try { const s = await native('kvGet', { key }); return s ? JSON.parse(s) : fallback; } catch (e) { return fallback; }
    }
    const kvPut = (key, value) => native('kvSet', { key, value: value == null ? null : (typeof value === 'string' ? value : JSON.stringify(value)) });

    // las lápidas se escriben desde la app y desde el ciclo: se serializan
    let tombChain = Promise.resolve();
    function tombOp(fn) {
      const p = tombChain.then(async () => {
        const list = await kvJson(K_TOMB, []);
        const next = fn(list);
        if (next) await kvPut(K_TOMB, next.length ? next : null);
      });
      tombChain = p.catch(() => { });
      return p;
    }
    const isDead = async (id) => { await tombChain; return (await kvJson(K_TOMB, [])).includes(id); };

    // ---------- local ----------
    async function readLocal() {
      const list = (await native('libList')) || [];
      const local = list.map((m) => ({ id: m.id, modified: m.modified }));
      const baseJson = await native('loadBaseTemplate');
      let baseModified = null;
      if (baseJson) {
        baseModified = await native('kvGet', { key: K_BASE });
        if (!baseModified) baseModified = now().toISOString();
        local.push({ id: BASE_ID, modified: baseModified });
      }
      return { local, baseModified };
    }

    // `fallback` es el `modified` de la biblioteca (documentos viejos sin updatedAt)
    async function loadLocal(id, baseModified, fallback) {
      if (id === BASE_ID) {
        const json = await native('loadBaseTemplate');
        return json ? { p: JSON.parse(json), mod: baseModified } : null;
      }
      const json = await native('libLoad', { id });
      if (!json) return null;
      const p = JSON.parse(json);
      return { p, mod: p.updatedAt || fallback || null };
    }

    // guarda un documento descargado en la biblioteca (o como plantilla base)
    async function writeLocal(id, p, mod) {
      if (id === BASE_ID) {
        await native('saveBaseTemplate', { json: JSON.stringify(p) });
        await kvPut(K_BASE, mod);
        return;
      }
      p.id = id;
      p.updatedAt = mod;
      await native('libSave', { id, json: JSON.stringify(p), meta: metaOf(p), keepLast: true });
    }

    async function saveLoserCopy(p) {
      const c = JSON.parse(JSON.stringify(p));
      c.id = newId();
      c.name = (c.name || 'Proyecto') + ' (conflicto ' + stamp(now()) + ')';
      c.updatedAt = now().toISOString();
      await native('libSave', { id: c.id, json: JSON.stringify(c), meta: metaOf(c), keepLast: true });
    }

    // `modified` local actual (null si no existe). Se compara con el del plan
    // justo antes de escribir: si cambió, el usuario guardó durante el ciclo.
    async function currentModified(id) {
      if (id === BASE_ID) {
        if (!(await native('loadBaseTemplate'))) return null;
        return (await native('kvGet', { key: K_BASE })) || null;
      }
      const m = ((await native('libList')) || []).find((x) => x.id === id);
      return m ? m.modified : null;
    }

    const busyLocally = (id) => { const e = editing() || {}; return id !== BASE_ID && e.id === id && e.dirty; };
    const isOpen = (id) => { const e = editing() || {}; return id !== BASE_ID && e.id === id; };

    async function upload(id, driveId, folderId, loc) {
      const p = loc.p;
      const mod = loc.mod || new Date(0).toISOString();
      if (id !== BASE_ID && !p.updatedAt) p.updatedAt = mod;
      const out = await drive.uploadDoc({
        driveId: driveId || null, folderId,
        name: id === BASE_ID ? BASE_NAME : nameOf(p) + '.ffworkflow',
        json: JSON.stringify(p), ffId: id, ffModified: mod, meta: metaOf(p),
        kind: id === BASE_ID ? 'base' : 'doc',
      });
      return { driveId: out.driveId, syncedModified: mod, syncedDriveTime: out.driveTime };
    }

    async function fetchRemote(R) {
      const p = JSON.parse(await drive.downloadDoc(R.driveId));
      const mod = R.ffModified || p.updatedAt || R.driveTime;
      return { p, mod };
    }

    // ---------- un ciclo ----------
    async function cycle() {
      setStatus({ state: 'syncing' });
      let firstError = null;
      try {
        let state, remote, folderId;
        for (let attempt = 0; ; attempt++) {
          folderId = attempt === 0 ? await native('kvGet', { key: K_FOLDER }) : null;
          if (!folderId) folderId = await drive.findOrCreateFolder(folderName);
          try {
            if (identity !== adminEmail && adminEmail) {
              try { await drive.ensureReader(folderId, opts.adminEmail); }
              catch (e) { if (e instanceof AuthError || isOffline(e) || (e && e.status === 404)) throw e; firstError = firstError || 'No se pudo compartir la carpeta con la administración'; }
            }
            remote = await drive.listDocs(folderId);
          } catch (e) {
            // la carpeta guardada ya no existe: se busca o se crea otra vez
            if (attempt === 0 && !(e instanceof AuthError) && e && e.status === 404) { await kvPut(K_FOLDER, null); continue; }
            throw e;
          }
          state = await kvJson(K_STATE, {});
          // carpeta vacía con documentos ya sincronizados: la carpeta se borró o
          // se cambió. Nunca se borra nada en local por eso: se vuelve a subir todo.
          if (!remote.length && Object.values(state).some((s) => s && s.driveId)) {
            state = {};
            await kvPut(K_STATE, null);
            await kvPut(K_FOLDER, null);
            if (attempt === 0) continue;
          }
          break;
        }
        await kvPut(K_FOLDER, folderId);

        const { local, baseModified } = await readLocal();
        if (baseModified) await kvPut(K_BASE, baseModified);
        const tombstones = await kvJson(K_TOMB, []);
        const actions = planSync({
          local,
          remote: remote.filter((r) => r.ffId).map((r) => ({ ...r, ffId: r.kind === 'base' ? BASE_ID : r.ffId })),
          state, tombstones,
        });
        const remoteById = new Map();
        for (const r of remote) {
          const id = r.kind === 'base' ? BASE_ID : r.ffId;
          if (!id) continue;
          const cur = remoteById.get(id);
          if (!cur || r.driveTime > cur.driveTime) remoteById.set(id, r);
        }
        const localById = new Map(local.map((l) => [l.id, l]));
        const plannedMod = (id) => (localById.get(id) || {}).modified || null;
        const unchanged = async (id) => (await currentModified(id)) === plannedMod(id);
        const commit = async (id, entry) => {
          if (entry) state[id] = entry; else delete state[id];
          await kvPut(K_STATE, state);
        };

        for (const a of actions) {
          const id = a.id;
          const R = remoteById.get(id);
          try {
            switch (a.type) {
              case 'upload': {
                const loc = await loadLocal(id, baseModified, (localById.get(id) || {}).modified);
                if (!loc) break;
                await commit(id, await upload(id, a.driveId, folderId, loc));
                break;
              }
              case 'download': {
                if (busyLocally(id)) break;
                const rem = await fetchRemote(R);
                if (busyLocally(id) || await isDead(id) || !(await unchanged(id))) break;
                await writeLocal(id, rem.p, rem.mod);
                await commit(id, { driveId: R.driveId, syncedModified: rem.mod, syncedDriveTime: R.driveTime });
                onRemoteUpdate(id);
                break;
              }
              case 'link':
                await commit(id, { driveId: R.driveId, syncedModified: localById.get(id).modified, syncedDriveTime: R.driveTime });
                break;
              case 'conflict': {
                if (busyLocally(id)) break;
                const loc = await loadLocal(id, baseModified, (localById.get(id) || {}).modified);
                const rem = await fetchRemote(R);
                if (!loc) break;
                if (busyLocally(id) || await isDead(id)) break;
                if (a.winner === 'local') {
                  await saveLoserCopy(rem.p);
                  await commit(id, await upload(id, R.driveId, folderId, loc));
                } else {
                  if (!(await unchanged(id))) break;
                  await saveLoserCopy(loc.p);
                  if (!(await unchanged(id))) break;
                  await writeLocal(id, rem.p, rem.mod);
                  await commit(id, { driveId: R.driveId, syncedModified: rem.mod, syncedDriveTime: R.driveTime });
                  onRemoteUpdate(id);
                }
                break;
              }
              case 'trashRemote':
                try { await drive.trash(a.driveId); }
                catch (e) { if (!(e && e.status === 404)) throw e; }
                await commit(id, null);
                await tombOp((l) => l.filter((x) => x !== id));
                break;
              case 'forget':
                await commit(id, null);
                await tombOp((l) => l.includes(id) ? l.filter((x) => x !== id) : null);
                break;
              case 'deleteLocal':
                if (isOpen(id)) break; // el documento abierto no se borra debajo del editor
                if (id === BASE_ID) {
                  await native('resetBaseTemplate');
                  await kvPut(K_BASE, null);
                } else {
                  await native('libDelete', { id });
                }
                await commit(id, null);
                break;
            }
          } catch (e) {
            if (e instanceof AuthError || isOffline(e)) throw e;
            firstError = firstError || (e && e.message) || String(e);
          }
        }
        setStatus(firstError ? { state: 'error', detail: firstError } : { state: 'ok', at: now().toISOString() });
      } catch (e) {
        if (isOffline(e)) setStatus({ state: 'offline' });
        else if (e instanceof AuthError) setStatus({ state: 'auth' });
        else setStatus({ state: 'error', detail: (e && e.message) || String(e) });
      }
    }

    // ---------- control ----------
    let running = null;
    let again = false;
    function runOnce() {
      if (stopped) return Promise.resolve();
      if (running) { again = true; return running; }
      running = (async () => {
        do { again = false; await cycle(); } while (again);
      })().finally(() => { running = null; });
      return running;
    }

    // disparadores automáticos: no insisten si hace falta reconectar (eso pide un clic)
    let timer = null;
    let stopped = false;
    function kick(ms) {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(() => { timer = null; if (status.state !== 'auth') runOnce(); }, ms || 0);
    }

    function noteDeleted(id) {
      const p = tombOp((l) => l.includes(id) ? null : [...l, id]);
      p.then(() => kick(5000), () => { });
      return p;
    }

    async function baseSaved() {
      await kvPut(K_BASE, now().toISOString());
      kick(5000);
    }
    async function baseReset() {
      await kvPut(K_BASE, null);
      await noteDeleted(BASE_ID);
    }

    async function pending() {
      const state = await kvJson(K_STATE, {});
      const tomb = await kvJson(K_TOMB, []);
      const { local } = await readLocal();
      return local.filter((l) => !state[l.id] || state[l.id].syncedModified !== l.modified).length + tomb.length;
    }

    let started = false;
    function start() {
      if (started) return;
      started = true; stopped = false;
      runOnce();
      if (typeof window === 'undefined') return;
      const onVis = () => { if (!document.hidden) kick(0); };
      const onOffline = () => setStatus({ state: 'offline' });
      const onKick = () => kick(0);
      const iv = setInterval(onVis, INTERVAL);
      window.addEventListener('online', onKick);
      window.addEventListener('offline', onOffline);
      window.addEventListener('focus', onKick);
      document.addEventListener('visibilitychange', onVis);
      unbind = () => {
        clearInterval(iv);
        window.removeEventListener('online', onKick);
        window.removeEventListener('offline', onOffline);
        window.removeEventListener('focus', onKick);
        document.removeEventListener('visibilitychange', onVis);
      };
    }

    // Detiene todo disparador y espera al ciclo en curso (p. ej. antes de borrar la biblioteca al cerrar sesión).
    let unbind = null;
    async function stop() {
      stopped = true; started = false; again = false;
      clearTimeout(timer); timer = null;
      if (unbind) { unbind(); unbind = null; }
      if (running) { try { await running; } catch (e) { } }
    }

    return { runOnce, kick, noteDeleted, start, stop, pending, baseSaved, baseReset, status: () => status };
  }

  const api = { create, BASE_ID };
  if (typeof module === 'object') module.exports = api; else window.FFSync = api;
})();
