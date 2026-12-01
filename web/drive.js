// Cliente REST de Google Drive v3 sobre un transport inyectado.
// Sin red ni DOM propios: el transport hace el fetch (y añade el token).
(function () {
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const TEAM_FOLDER = 'FilmFlow Workflow';
  const DOC_FIELDS = 'nextPageToken,files(id,name,modifiedTime,description,appProperties)';

  class DriveError extends Error {
    constructor(status, body) {
      super('Drive ' + status);
      this.name = 'DriveError';
      this.status = status;
      this.body = body;
    }
  }
  class AuthError extends DriveError {
    constructor(body) {
      super(401, body);
      this.name = 'AuthError';
    }
  }

  // 403 por falta de permiso del token (p. ej. casilla de Drive desmarcada): se arregla reconectando.
  // Otros 403 (insufficientFilePermissions, cuotas...) siguen siendo DriveError.
  function scopeMissing(body) {
    let e;
    try { e = JSON.parse(body).error; } catch (x) { return false; }
    if (!e) return false;
    if ((e.errors || []).some((x) => x && x.reason === 'insufficientPermissions')) return true;
    return (e.details || []).some((x) => x && x.reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT');
  }

  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const qs = (o) => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');

  function create(transport) {
    async function call(req) {
      const res = await transport(req);
      if (res.status === 401) throw new AuthError(res.body);
      if (res.status === 403 && scopeMissing(res.body)) throw new AuthError(res.body);
      if (res.status >= 400) throw new DriveError(res.status, res.body);
      return res;
    }
    const json = async (req) => {
      const res = await call(req);
      return res.body ? JSON.parse(res.body) : {};
    };
    const JSON_H = { 'Content-Type': 'application/json; charset=UTF-8' };

    async function listAll(q, fields, extra) {
      const files = [];
      let pageToken = null;
      do {
        const params = { q, fields, pageSize: 1000, ...(extra || {}) };
        if (pageToken) params.pageToken = pageToken;
        const data = await json({ method: 'GET', url: API + '/files?' + qs(params) });
        files.push(...(data.files || []));
        pageToken = data.nextPageToken || null;
      } while (pageToken);
      return files;
    }

    function mapDoc(f) {
      const p = f.appProperties || {};
      let meta = null;
      try { meta = f.description ? JSON.parse(f.description) : null; } catch (e) { meta = null; }
      return {
        driveId: f.id, name: f.name, ffId: p.ffId, ffModified: p.ffModified,
        driveTime: f.modifiedTime, meta, kind: p.ffKind || 'doc',
      };
    }

    async function findOrCreateFolder(name) {
      const found = await listAll(
        "name='" + esc(name) + "' and mimeType='" + FOLDER_MIME + "' and 'root' in parents and trashed=false",
        'files(id)', { orderBy: 'createdTime' }); // todos los dispositivos eligen la carpeta más antigua
      if (found.length) return found[0].id;
      const made = await json({
        method: 'POST', url: API + '/files?' + qs({ fields: 'id' }), headers: JSON_H,
        body: JSON.stringify({ name, mimeType: FOLDER_MIME }),
      });
      return made.id;
    }

    async function listDocs(folderId) {
      const files = await listAll("'" + esc(folderId) + "' in parents and trashed=false", DOC_FIELDS);
      return files.map(mapDoc);
    }

    async function uploadDoc({ driveId, folderId, name, json: body, ffId, ffModified, meta, kind }) {
      const metadata = {
        name, mimeType: 'application/json', description: meta,
        appProperties: { ffId, ffModified, ffKind: kind || 'doc' },
      };
      if (!driveId) metadata.parents = [folderId];
      const url = UPLOAD + '/files' + (driveId ? '/' + encodeURIComponent(driveId) : '') +
        '?uploadType=resumable&fields=id,modifiedTime';
      const start = await call({
        method: driveId ? 'PATCH' : 'POST', url, headers: JSON_H, body: JSON.stringify(metadata),
      });
      if (!start.location) throw new DriveError(start.status, 'missing resumable location');
      const done = await call({
        method: 'PUT', url: start.location, headers: { 'Content-Type': 'application/json' }, body,
      });
      const out = JSON.parse(done.body);
      return { driveId: out.id, driveTime: out.modifiedTime };
    }

    async function downloadDoc(driveId) {
      const res = await call({ method: 'GET', url: API + '/files/' + encodeURIComponent(driveId) + '?alt=media' });
      return res.body;
    }

    async function trash(driveId) {
      await call({
        method: 'PATCH', url: API + '/files/' + encodeURIComponent(driveId), headers: JSON_H,
        body: JSON.stringify({ trashed: true }),
      });
    }

    async function ensureReader(fileId, email) {
      const base = API + '/files/' + encodeURIComponent(fileId) + '/permissions';
      const data = await json({ method: 'GET', url: base + '?' + qs({ fields: 'permissions(id,emailAddress,role)', pageSize: 100 }) });
      const want = String(email).toLowerCase();
      if ((data.permissions || []).some((p) => String(p.emailAddress || '').toLowerCase() === want)) return false;
      await call({
        method: 'POST', url: base + '?sendNotificationEmail=false', headers: JSON_H,
        body: JSON.stringify({ type: 'user', role: 'reader', emailAddress: email }),
      });
      return true;
    }

    async function listTeam() {
      const folders = await listAll(
        "sharedWithMe and name='" + TEAM_FOLDER + "' and mimeType='" + FOLDER_MIME + "' and trashed=false",
        'nextPageToken,files(id,owners(displayName,emailAddress))');
      const team = [];
      for (const f of folders) {
        const o = (f.owners || [])[0] || {};
        team.push({
          owner: { name: o.displayName, email: o.emailAddress },
          folderId: f.id,
          docs: await listDocs(f.id),
        });
      }
      return team;
    }

    return { findOrCreateFolder, listDocs, uploadDoc, downloadDoc, trash, ensureReader, listTeam };
  }

  const api = { create, AuthError, DriveError };
  if (typeof module === 'object') module.exports = api; else window.FFDrive = api;
})();
