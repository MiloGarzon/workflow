// Login con Google (web): Google Identity Services + token en memoria.
// checkIdentity es puro y testeable en Node; el resto necesita navegador.
(function () {
  const root = typeof window !== 'undefined' ? window : {};
  const BASE_SCOPE = 'openid email profile https://www.googleapis.com/auth/drive.file';
  const USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';

  function checkIdentity(u, domain) {
    domain = domain || (root.FFConfig && root.FFConfig.DOMAIN);
    const ok = u && u.hd === domain && u.email_verified === true &&
      typeof u.email === 'string' && u.email.toLowerCase().endsWith('@' + domain);
    if (!ok) throw new Error('Solo cuentas @' + domain);
    return { email: u.email, name: u.name || u.email, picture: u.picture || '' };
  }

  const api = { checkIdentity };

  if (typeof window !== 'undefined') {
    const hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);
    const call = (cmd, data = {}) => hasNative
      ? window.webkit.messageHandlers.native.postMessage({ cmd, ...data })
      : window.FFWeb.call(cmd, data);
    const cfg = () => window.FFConfig;

    let identity = null;
    let token = null;      // { value, exp }
    let client = null;
    let pending = null;    // { resolve, reject }
    let inflight = null;   // promesa compartida de la petición de token en curso
    let extraScope = '';

    async function loadKvIdentity() {
      try { const s = await call('kvGet', { key: 'auth.identity' }); return s ? JSON.parse(s) : null; }
      catch (e) { return null; }
    }
    const saveIdentity = (id) => call('kvSet', { key: 'auth.identity', value: id ? JSON.stringify(id) : null });

    function gis() {
      if (!(window.google && google.accounts && google.accounts.oauth2)) throw new Error('No se pudo cargar Google. Revisa tu conexión.');
      if (!client) {
        client = google.accounts.oauth2.initTokenClient({
          client_id: cfg().WEB_CLIENT_ID,
          scope: BASE_SCOPE,
          hd: cfg().DOMAIN,
          callback: (r) => {
            const p = pending; pending = null;
            if (!p) return;
            if (r.error) p.reject(new Error(r.error_description || r.error));
            else p.resolve(r);
          },
          error_callback: (e) => {
            const p = pending; pending = null;
            if (p) p.reject(new Error((e && e.type) || 'popup_error'));
          }
        });
      }
      return client;
    }

    // Pide un token. `opts` se pasa a requestAccessToken (prompt, hint, scope...).
    function requestToken(opts) {
      if (inflight) return inflight;
      inflight = new Promise((resolve, reject) => {
        try {
          const c = gis();
          pending = { resolve, reject };
          c.requestAccessToken(opts);
        } catch (e) { pending = null; reject(e); }
      }).then((r) => {
        token = { value: r.access_token, exp: Date.now() + (Number(r.expires_in || 3600) - 60) * 1000 };
        return r;
      }).finally(() => { inflight = null; });
      return inflight;
    }

    async function fetchUserinfo() {
      const res = await fetch(USERINFO, { headers: { Authorization: 'Bearer ' + token.value } });
      if (!res.ok) throw new Error('No se pudo verificar la cuenta');
      return res.json();
    }

    api.restore = async function () {
      identity = await loadKvIdentity();
      return identity;
    };
    api.identity = () => identity;

    api.signIn = async function () {
      const opts = { prompt: identity ? '' : 'select_account' };
      if (identity && identity.email) opts.hint = identity.email;
      await requestToken(opts);
      let id;
      try { id = checkIdentity(await fetchUserinfo()); }
      catch (e) {
        const t = token && token.value; token = null;
        if (t && google.accounts.oauth2.revoke) google.accounts.oauth2.revoke(t, () => { });
        throw e;
      }
      identity = id;
      await saveIdentity(id);
      return id;
    };

    async function silent() {
      const opts = { prompt: 'none' };
      if (identity && identity.email) opts.hint = identity.email;
      await requestToken(opts);
    }

    async function validToken() {
      if (!token || Date.now() >= token.exp) await silent();
      return token.value;
    }

    api.transport = async function (req) {
      const run = async (force) => {
        if (force) token = null;
        const t = await validToken();
        const res = await fetch(req.url, {
          method: req.method,
          headers: { ...(req.headers || {}), Authorization: 'Bearer ' + t },
          body: req.body
        });
        return res;
      };
      const AuthError = window.FFDrive.AuthError;
      let res;
      try { res = await run(false); } catch (e) { if (e instanceof TypeError) throw e; throw new AuthError(String(e && e.message || e)); }
      if (res.status === 401) {
        try { res = await run(true); } catch (e) { if (e instanceof TypeError) throw e; throw new AuthError(String(e && e.message || e)); }
        if (res.status === 401) throw new AuthError(await res.text());
      }
      return { status: res.status, body: await res.text(), location: res.headers.get('Location') || undefined };
    };

    // Requiere gesto del usuario (abre el popup de Google).
    api.reconnect = async function () {
      const opts = { prompt: '' };
      if (identity && identity.email) opts.hint = identity.email;
      await requestToken(opts);
      return true;
    };

    api.ensureScope = async function (scope) {
      try {
        const r = await requestToken({ scope: BASE_SCOPE + ' ' + scope, include_granted_scopes: true, prompt: '' });
        return google.accounts.oauth2.hasGrantedAllScopes(r, ...scope.split(' '));
      } catch (e) { return false; }
    };

    api.signOut = async function () {
      const t = token && token.value;
      token = null; identity = null; client = null;
      if (t && window.google && google.accounts && google.accounts.oauth2.revoke) google.accounts.oauth2.revoke(t, () => { });
      await saveIdentity(null);
    };

    // ===== Mac: login nativo (ASWebAuthenticationSession) y proxy de Drive. Los tokens no llegan a JS.
    if (hasNative) {
      const SCOPES = BASE_SCOPE.split(' ');
      // errores del puente: "auth:..." → AuthError, "network:..." → TypeError (sync.js lo trata como sin conexión)
      const mapError = (e) => {
        const m = String((e && e.message) || e || '');
        if (m.startsWith('auth:')) return new window.FFDrive.AuthError(m.slice(5));
        if (m.startsWith('network:')) return new TypeError('network error: ' + m.slice(8));
        if (m.startsWith('cancel:')) { const c = new Error(m.slice(7)); c.cancelled = true; return c; }
        return e instanceof Error ? e : new Error(m);
      };
      const nat = async (cmd, data) => { try { return await call(cmd, data); } catch (e) { throw mapError(e); } };

      async function accept(info) {
        let id;
        try { id = checkIdentity(info); }
        catch (e) { await call('authSignOut').catch(() => { }); throw e; }
        identity = id;
        await saveIdentity(id);
        return id;
      }

      api.restore = async function () {
        let info = null;
        try { info = await call('authRestore'); } catch (e) { info = null; }
        if (!info) { identity = null; await saveIdentity(null).catch(() => { }); return null; }
        try { return await accept(info); } catch (e) { identity = null; await saveIdentity(null).catch(() => { }); return null; }
      };
      api.signIn = async function () {
        const prev = identity || await loadKvIdentity();
        const info = await nat('authSignIn', { clientId: cfg().MAC_CLIENT_ID, scopes: SCOPES, hint: (prev && prev.email) || '' });
        return accept(info);
      };
      api.transport = (req) => nat('driveRequest', {
        method: req.method || 'GET', url: req.url, headers: req.headers || {}, body: req.body == null ? null : String(req.body)
      });
      // Requiere gesto del usuario: vuelve a abrir la hoja de Google con la misma cuenta.
      api.reconnect = async function () {
        const want = identity && identity.email;
        const info = await nat('authSignIn', { clientId: cfg().MAC_CLIENT_ID, scopes: SCOPES, hint: want || '' });
        const id = checkIdentity(info);
        if (want && id.email.toLowerCase() !== want.toLowerCase()) {
          await call('authSignOut').catch(() => { });
          identity = null; await saveIdentity(null);
          throw new Error('Inicia sesión con ' + want);
        }
        identity = id;
        await saveIdentity(id);
        return true;
      };
      api.ensureScope = async function (scope) {
        try { return !!(await nat('authAddScope', { scope })); } catch (e) { return false; }
      };
      api.signOut = async function () {
        identity = null;
        await call('authSignOut').catch(() => { });
        await saveIdentity(null);
      };
    }
  }

  if (typeof module === 'object') module.exports = api; else window.FFAuth = api;
})();
