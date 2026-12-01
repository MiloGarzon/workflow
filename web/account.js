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

  function mountMenu(id) {
    const bar = document.querySelector('.toolbar');
    if (!bar || bar.querySelector('.acct')) return;
    const btn = el('button', { class: 'acct-btn', type: 'button', title: id.email });
    if (id.picture) { const im = el('img', { alt: '', referrerpolicy: 'no-referrer' }); im.src = id.picture; im.onerror = () => { btn.textContent = initials(id); }; btn.append(im); }
    else btn.textContent = initials(id);
    const name = el('div', { class: 'an' }); name.textContent = id.name;
    const email = el('div', { class: 'ae' }); email.textContent = id.email;
    const menu = el('div', { class: 'acct-menu', hidden: '' }, name, email);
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
  };
  const SYNC_ICON = { ok: '✓', syncing: '↻', offline: '⚠', auth: '⟳', error: '!' };
  let syncEngine = null;
  let chip = null;

  function ensureChip() {
    if (chip && chip.isConnected) return chip;
    const acct = document.querySelector('.toolbar .acct');
    if (!acct) return null;
    chip = el('button', { class: 'sync-chip', type: 'button', hidden: '' }, el('span', { class: 'sc-i' }), el('em', { class: 'sc-t' }));
    chip.onclick = async () => {
      if (!syncEngine) return;
      if (chip.dataset.state === 'auth') {
        // dentro del gesto del clic: el popup de Google puede abrirse
        try { await window.FFAuth.reconnect(); }
        catch (e) { chip.title = 'No se pudo reconectar: ' + ((e && e.message) || e); return; }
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
    if (state === 'idle') { c.hidden = true; return; }
    const text = state === 'error' ? 'Error: ' + (s.detail || 'no se pudo sincronizar') : SYNC_TEXT[state];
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
