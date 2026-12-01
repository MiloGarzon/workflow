// Pantalla de acceso, menú de usuario e indicador de sincronización.
(function () {
  const hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);
  const cfg = () => window.FFConfig || {};
  const clientId = () => hasNative ? cfg().MAC_CLIENT_ID : cfg().WEB_CLIENT_ID;
  const pending = () => !clientId() || clientId() === 'PENDIENTE';

  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') n.className = v; else if (k.startsWith('on')) n[k] = v; else n.setAttribute(k, v);
    }
    kids.forEach(k => n.append(k));
    return n;
  }

  function showLogin() {
    return new Promise((resolve) => {
      const err = el('div', { class: 'login-err' });
      const btn = el('button', { class: 'tb-btn primary', type: 'button' }, 'Iniciar sesión con Google');
      const offline = !navigator.onLine;
      if (pending()) btn.textContent = 'Falta configurar Google: ver docs/google-cloud-setup.md';
      if (offline) err.textContent = 'Necesitas conexión para iniciar sesión la primera vez';
      btn.onclick = async () => {
        err.textContent = '';
        if (pending()) { err.textContent = 'Falta configurar Google: ver docs/google-cloud-setup.md'; return; }
        if (!navigator.onLine) { err.textContent = 'Necesitas conexión para iniciar sesión la primera vez'; return; }
        btn.disabled = true;
        try {
          const id = await window.FFAuth.signIn();
          screen.remove();
          resolve(id);
        } catch (e) {
          err.textContent = e && e.cancelled ? '' : (e && e.message ? e.message : 'No se pudo iniciar sesión');
          btn.disabled = false;
        }
      };
      window.addEventListener('online', () => { if (err.textContent.startsWith('Necesitas')) err.textContent = ''; });
      const logo = el('img', { src: 'brand-icon.png', alt: 'FilmFlow' });
      const screen = el('div', { class: 'login' },
        el('div', { class: 'login-card' },
          logo,
          el('h1', {}, 'FilmFlow Workflow'),
          el('p', {}, 'Inicia sesión con tu cuenta @' + (cfg().DOMAIN || 'filmflowtv.com') + ' para continuar.'),
          btn, err,
          el('p', { class: 'login-priv' }, 'Tus documentos se guardan en tu Google Drive y se comparten en modo lectura con la administración de FilmFlow.')));
      document.body.append(screen);
    });
  }

  function initials(id) {
    return ((id.name || id.email || '?').trim().split(/\s+/).map(w => w[0]).slice(0, 2).join('') || '?').toUpperCase();
  }

  function say(msg) {
    const t = document.querySelector('#toast');
    if (t) { t.textContent = msg; t.classList.add('show'); setTimeout(() => t.classList.remove('show'), 6000); }
    else alert(msg);
  }

  // Cierra sesión sin perder trabajo que no llegó a Drive.
  async function signOut(btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    signingOut = true; disarmGesture();
    const app = window.FFApp;
    let wiped = false;
    try {
      // el trabajo en pantalla aún sin guardar entra a la biblioteca antes de contar lo pendiente
      if (app) { try { await app.flush(); } catch (e) { } }
      let n = 0;
      if (syncEngine) {
        try { await syncEngine.runOnce(); } catch (e) { /* sin conexión o sin sesión: se cuenta lo pendiente igual */ }
        try { n = await syncEngine.pending(); } catch (e) { n = 1; }
      }
      if (n > 0 && !confirm('Hay ' + n + ' cambios sin subir a Drive. Si cierras sesión se perderán. ¿Cerrar sesión igual?')) {
        signingOut = false; btn.disabled = false; return;
      }
      if (app) { try { await app.flush(); } catch (e) { } app.lock(true); }
      if (syncEngine) await syncEngine.stop();
      try {
        if (hasNative) await window.webkit.messageHandlers.native.postMessage({ cmd: 'libWipe' });
        else await window.FFWeb.call('libWipe', {});
        wiped = true;
      } catch (e) {
        if (app) app.lock(false);
        say('No se pudo borrar los datos locales; la sesión sigue abierta: ' + ((e && e.message) || e));
        if (syncEngine) syncEngine.start();
        signingOut = false; btn.disabled = false; return;
      }
    } catch (e) {
      say('No se pudo cerrar sesión: ' + ((e && e.message) || e));
      if (!wiped) { if (app) app.lock(false); signingOut = false; btn.disabled = false; return; }
    }
    if (wiped) {
      // biblioteca ya vacía: pase lo que pase, recargar para no dejar una sesión a medias
      try { await window.FFAuth.signOut(); } catch (e) { }
      location.reload();
    }
  }

  function mountMenu(id) {
    const bar = document.querySelector('.toolbar');
    if (!bar || bar.querySelector('.acct')) return;
    const btn = el('button', { class: 'acct-btn', type: 'button', title: id.email });
    if (id.picture) { const im = el('img', { alt: '', referrerpolicy: 'no-referrer' }); im.src = id.picture; im.onerror = () => { btn.textContent = initials(id); }; btn.append(im); }
    else btn.textContent = initials(id);
    const name = el('div', { class: 'an' }); name.textContent = id.name;
    const email = el('div', { class: 'ae' }); email.textContent = id.email;
    const out = el('button', { class: 'tb-btn', type: 'button' }, 'Cerrar sesión');
    out.onclick = () => signOut(out);
    const menu = el('div', { class: 'acct-menu', hidden: '' }, name, email, out);
    btn.onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; };
    document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.hidden = true; });
    bar.append(el('div', { class: 'acct' }, btn, menu));
  }

  // Indicador de sincronización (chip en la barra). Recibe el status de sync.js.
  const SYNC_TEXT = {
    ok: 'Sincronizado',
    syncing: 'Sincronizando…',
    offline: 'Sin conexión: los cambios se subirán al reconectar',
    auth: 'Reconectar con Google',
    gesture: 'Toca para sincronizar',
  };
  const SYNC_ICON = { ok: '✓', syncing: '↻', offline: '⚠', auth: '⟳', error: '!' };
  let syncEngine = null;
  let chip = null;
  let signingOut = false;

  // Sin token válido tras recargar: Google solo abre su ventana dentro de un gesto del usuario.
  // Se escucha UN gesto cualquiera (captura) y ahí mismo se pide el token; si falla queda el chip explícito.
  let gestureArmed = false;
  let gestureTried = false; // ya se intentó en este estado 'auth': no insistir con más popups
  const MOD_KEYS = ['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'FnLock', 'AltGraph', 'Hyper', 'Super', 'OS', 'NumLock', 'ScrollLock'];
  function onGesture(e) {
    if (e.type === 'keydown' && (MOD_KEYS.includes(e.key) || e.isComposing)) return;
    // el chip y el menú de cuenta tienen su propio clic (reconectar / cerrar sesión)
    const t = e.target;
    if (t && t.closest && t.closest('.sync-chip, .acct')) return;
    disarmGesture();
    if (signingOut || hasNative || !syncEngine) return;
    gestureTried = true;
    let p;
    // síncrono, sin await antes: el popup de Google debe abrirse dentro de este gesto
    try { p = window.FFAuth.reconnect(); } catch (err) { p = Promise.reject(err); }
    p.then(() => { if (!signingOut) syncEngine.runOnce(); }, (err) => {
      if (!chip || chip.dataset.state !== 'auth') return;
      chip.querySelector('.sc-t').textContent = SYNC_TEXT.auth;
      chip.setAttribute('aria-label', SYNC_TEXT.auth);
      chip.title = 'No se pudo reconectar: ' + ((err && err.message) || err);
    });
  }
  function armGesture() {
    if (gestureArmed || gestureTried || signingOut || hasNative) return false;
    gestureArmed = true;
    document.addEventListener('pointerup', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
    return true;
  }
  function disarmGesture() {
    if (!gestureArmed) return;
    gestureArmed = false;
    document.removeEventListener('pointerup', onGesture, true);
    document.removeEventListener('keydown', onGesture, true);
  }

  function ensureChip() {
    if (chip && chip.isConnected) return chip;
    const acct = document.querySelector('.toolbar .acct');
    if (!acct) return null;
    chip = el('button', { class: 'sync-chip', type: 'button', hidden: '' }, el('span', { class: 'sc-i' }), el('em', { class: 'sc-t' }));
    chip.onclick = async () => {
      if (!syncEngine) return;
      if (chip.dataset.state === 'auth') {
        // dentro del gesto del clic: el popup de Google puede abrirse
        disarmGesture(); gestureTried = true;
        try { await window.FFAuth.reconnect(); }
        catch (e) {
          chip.querySelector('.sc-t').textContent = SYNC_TEXT.auth;
          chip.setAttribute('aria-label', SYNC_TEXT.auth);
          chip.title = 'No se pudo reconectar: ' + ((e && e.message) || e);
          return;
        }
      }
      syncEngine.runOnce();
    };
    acct.before(chip);
    return chip;
  }

  function setSyncState(s) {
    const c = ensureChip();
    if (!c || !s) return;
    const state = s.state || 'idle';
    if (state !== 'auth') { disarmGesture(); gestureTried = false; }
    if (state === 'idle') { c.hidden = true; return; }
    let text = state === 'error' ? 'Error: ' + (s.detail || 'no se pudo sincronizar') : SYNC_TEXT[state];
    if (state === 'auth') {
      const renew = !hasNative && !signingOut && window.FFAuth.needsGesture && window.FFAuth.needsGesture();
      if (renew && (gestureArmed || armGesture())) text = SYNC_TEXT.gesture;
      else if (!renew) disarmGesture();
    }
    c.hidden = false;
    c.dataset.state = state;
    c.querySelector('.sc-i').textContent = SYNC_ICON[state] || '';
    c.querySelector('.sc-t').textContent = text;
    let tip = text;
    if (state === 'ok' && s.at) { try { tip += ' · ' + new Date(s.at).toLocaleTimeString('es-CO', { hour: '2-digit', minute: '2-digit' }); } catch (e) { } }
    if (state === 'ok' || state === 'error' || state === 'offline') tip += ' (clic para sincronizar ahora)';
    c.title = tip;
    c.setAttribute('aria-label', text);
  }

  function attachSync(engine) { syncEngine = engine; ensureChip(); }

  async function gate() {
    let id = await window.FFAuth.restore();
    if (!id) id = await showLogin();
    mountMenu(id);
    return id;
  }

  window.FFAccount = { gate, setSyncState, attachSync };
})();
