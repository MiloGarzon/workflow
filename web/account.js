// Pantalla de acceso, menú de usuario e indicador de sincronización.
(function () {
  const hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);
  const cfg = () => window.FFConfig || {};
  const pending = () => !cfg().WEB_CLIENT_ID || cfg().WEB_CLIENT_ID === 'PENDIENTE';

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
          err.textContent = e && e.message ? e.message : 'No se pudo iniciar sesión';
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
          el('p', { class: 'login-priv' }, 'Tus proyectos se guardan en tu propio Google Drive. Solo accedemos a los archivos que crea FilmFlow Workflow y a los que tú compartas con el equipo.')));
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
    const out = el('button', { class: 'tb-btn', type: 'button' }, 'Cerrar sesión');
    const menu = el('div', { class: 'acct-menu', hidden: '' }, name, email, out);
    btn.onclick = (e) => { e.stopPropagation(); menu.hidden = !menu.hidden; };
    document.addEventListener('click', (e) => { if (!menu.contains(e.target)) menu.hidden = true; });
    out.onclick = async () => {
      if (!confirm('Al cerrar sesión se borran los proyectos locales de este dispositivo. Los de Drive no se tocan. ¿Continuar?')) return;
      await window.FFAuth.signOut();
      try { await window.FFWeb.call('libWipe'); } catch (e) { }
      location.reload();
    };
    bar.append(el('div', { class: 'acct' }, btn, menu));
  }

  // Indicador de sincronización (lo usará sync.js): 'idle' | 'syncing' | 'error'
  function setSyncState(state, text) {
    const b = document.querySelector('.acct-btn');
    if (b) b.title = (text || '') || (state === 'syncing' ? 'Sincronizando…' : state === 'error' ? 'Error de sincronización' : '');
  }

  async function gate() {
    if (hasNative) return null; // Mac: el login nativo llega en otra tarea
    let id = await window.FFAuth.restore();
    if (!id) id = await showLogin();
    mountMenu(id);
    return id;
  }

  window.FFAccount = { gate, setSyncState };
})();
