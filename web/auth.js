// Login con Google (web): Google Identity Services; el token de acceso (1 h) se guarda en el kv del dispositivo.
// checkIdentity es puro y testeable en Node; el resto necesita navegador.
(function () {
  const root = typeof window !== 'undefined' ? window : {};
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const BASE_SCOPE = 'openid email profile ' + DRIVE_SCOPE;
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
    let needConsent = false; // la última respuesta no traía Drive: volver a mostrar la pantalla de permisos
    let lastFail = null;     // por qué falló la última petición de token: 'token' | 'account' | 'drive'

    async function loadKvIdentity() {
      try { const s = await call('kvGet', { key: 'auth.identity' }); return s ? JSON.parse(s) : null; }
      catch (e) { return null; }
    }
    const saveIdentity = (id) => call('kvSet', { key: 'auth.identity', value: id ? JSON.stringify(id) : null });

    // Token de acceso guardado por dispositivo: al recargar dentro de su hora no hace falta pedirle otro a Google.
    const TOKEN_KEY = 'auth.token';
    async function saveToken(t, email) {
      try { await call('kvSet', { key: TOKEN_KEY, value: t ? JSON.stringify({ value: t.value, exp: t.exp, email }) : null }); }
      catch (e) { }
    }
    async function loadToken(email) {
      let t = null;
      try { const s = await call('kvGet', { key: TOKEN_KEY }); t = s ? JSON.parse(s) : null; } catch (e) { t = null; }
      const ok = t && typeof t.value === 'string' && t.value && Number(t.exp) > Date.now() &&
        email && String(t.email || '').toLowerCase() === String(email).toLowerCase();
      if (ok) return { value: t.value, exp: Number(t.exp) };
      if (t) await saveToken(null);
      return null;
    }

    function gis() {
      // index.html solo carga GSI fuera de la app de Mac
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
    // Devuelve la respuesta de Google sin instalarla: quien llama la verifica antes de usarla.
    function requestToken(opts) {
      if (inflight) return inflight;
      inflight = new Promise((resolve, reject) => {
        try {
          const c = gis();
          pending = { resolve, reject };
          c.requestAccessToken(opts);
        } catch (e) { pending = null; reject(e); }
      }).finally(() => { inflight = null; });
      return inflight;
    }
    const asToken = (r) => ({ value: r.access_token, exp: Date.now() + (Number(r.expires_in || 3600) - 60) * 1000 });
    const revoke = (v) => { try { if (v && window.google && google.accounts && google.accounts.oauth2.revoke) google.accounts.oauth2.revoke(v, () => { }); } catch (e) { } };
    const hasDrive = (r) => {
      try { return !!google.accounts.oauth2.hasGrantedAllScopes(r, DRIVE_SCOPE); } catch (e) { return false; }
    };
    const NO_DRIVE = 'FilmFlow necesita permiso para sus archivos en Google Drive. Vuelve a intentarlo y marca la casilla de Google Drive.';

    async function fetchUserinfo(value) {
      const res = await fetch(USERINFO, { headers: { Authorization: 'Bearer ' + value } });
      if (!res.ok) throw new Error('No se pudo verificar la cuenta');
      return res.json();
    }

    // AuthError con el mensaje legible (el chip "Reconectar con Google" lo muestra)
    const authError = (msg) => { const e = new window.FFDrive.AuthError(msg); e.message = msg; return e; };

    // Token de renovación / reconexión / permiso extra: solo se acepta si es de la cuenta con sesión.
    async function acquire(opts) {
      const want = identity && identity.email;
      if (!want) throw authError('Sin sesión');
      if (needConsent && opts.prompt !== 'none') opts = { ...opts, prompt: 'consent' };
      // requestToken llega a requestAccessToken sin esperar nada: el popup se abre dentro del gesto de quien llama
      let r;
      try { r = await requestToken(opts); } catch (e) { lastFail = 'token'; throw e; }
      const t = asToken(r);
      let info;
      try { info = await fetchUserinfo(t.value); }
      catch (e) { lastFail = 'token'; if (e instanceof TypeError) throw e; throw authError(String((e && e.message) || e)); }
      if (String((info && info.email) || '').toLowerCase() !== String(want).toLowerCase()) {
        revoke(t.value); // el token nuevo nunca se instala; el de la sesión sigue igual
        lastFail = 'account';
        throw authError('Inicia sesión con ' + want);
      }
      // la sesión cambió mientras Google respondía (cerrar sesión, otra cuenta): no instalar ni guardar
      if (String((identity && identity.email) || '').toLowerCase() !== String(want).toLowerCase()) {
        revoke(t.value);
        lastFail = 'account';
        throw authError('La sesión cambió');
      }
      if (!hasDrive(r)) { needConsent = true; lastFail = 'drive'; throw authError(NO_DRIVE); }
      needConsent = false;
      lastFail = null;
      token = t;
      await saveToken(t, want);
      return r;
    }

    api.restore = async function () {
      identity = await loadKvIdentity();
      token = await loadToken(identity && identity.email);
      return identity;
    };
    api.identity = () => identity;
    // La sincronización se detuvo solo por falta de token válido: basta con pedirlo en el próximo gesto del usuario.
    // (otra cuenta o sin permiso de Drive no: esos casos muestran el chip con su mensaje)
    api.needsGesture = () => !!(identity && identity.email) && lastFail === 'token';

    api.signIn = async function () {
      const opts = { prompt: needConsent ? 'consent' : identity ? '' : 'select_account' };
      if (identity && identity.email) opts.hint = identity.email;
      const r = await requestToken(opts);
      const t = asToken(r);
      let id;
      try {
        id = checkIdentity(await fetchUserinfo(t.value));
        // casilla de Drive desmarcada en la pantalla de permisos: sin ella no hay sincronización
        if (!hasDrive(r)) { needConsent = true; throw new Error(NO_DRIVE); }
      } catch (e) {
        revoke(t.value);
        throw e;
      }
      needConsent = false;
      lastFail = null;
      token = t;
      identity = id;
      await saveIdentity(id);
      await saveToken(t, id.email);
      return id;
    };

    async function silent() {
      const opts = { prompt: 'none' };
      if (identity && identity.email) opts.hint = identity.email;
      await acquire(opts);
    }

    async function validToken() {
      if (!token || Date.now() >= token.exp) await silent();
      return token.value;
    }

    api.transport = async function (req) {
      const run = async (force) => {
        if (force) { token = null; await saveToken(null); }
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
      try { res = await run(false); } catch (e) { if (e instanceof TypeError || e instanceof AuthError) throw e; throw new AuthError(String(e && e.message || e)); }
      if (res.status === 401) {
        try { res = await run(true); } catch (e) { if (e instanceof TypeError || e instanceof AuthError) throw e; throw new AuthError(String(e && e.message || e)); }
        if (res.status === 401) throw new AuthError(await res.text());
      }
      return { status: res.status, body: await res.text(), location: res.headers.get('Location') || undefined };
    };

    // Requiere gesto del usuario (abre el popup de Google).
    api.reconnect = async function () {
      const opts = { prompt: '' };
      if (identity && identity.email) opts.hint = identity.email;
      await acquire(opts);
      return true;
    };

    api.ensureScope = async function (scope) {
      try {
        // no reutilizar una petición en curso: puede ser de los permisos base, sin `scope`
        while (inflight) await inflight.catch(() => { });
        const opts = { scope: BASE_SCOPE + ' ' + scope, include_granted_scopes: true, prompt: '' };
        if (identity && identity.email) opts.hint = identity.email;
        const r = await acquire(opts);
        return google.accounts.oauth2.hasGrantedAllScopes(r, ...scope.split(' '));
      } catch (e) { return false; }
    };

    api.signOut = async function () {
      const t = token && token.value;
      token = null; identity = null; client = null; lastFail = null;
      if (t && window.google && google.accounts && google.accounts.oauth2.revoke) google.accounts.oauth2.revoke(t, () => { });
      await saveToken(null);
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
        // expectedEmail: Swift rechaza otra cuenta antes de cambiar la sesión guardada
        const info = await nat('authSignIn', { clientId: cfg().MAC_CLIENT_ID, scopes: SCOPES, hint: want || '', expectedEmail: want || '' });
        const id = checkIdentity(info);
        identity = id;
        await saveIdentity(id);
        return true;
      };
      api.ensureScope = async function (scope) {
        try { return !!(await nat('authAddScope', { scope })); } catch (e) { return false; }
      };
      api.needsGesture = () => false;
      api.signOut = async function () {
        identity = null;
        await call('authSignOut').catch(() => { });
        await saveIdentity(null);
      };
    }
  }

  if (typeof module === 'object') module.exports = api; else window.FFAuth = api;
})();
