// Vista "Equipo" (solo administrador): documentos de los demás en su Drive, solo lectura.
// Todo texto que viene de Drive entra con textContent / nodos de texto, nunca como HTML.
(function () {
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
    return e;
  }
  const fmtDate = (d) => {
    try { return new Date(d).toLocaleString('es-CO', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; }
  };
  function errMsg(e) {
    if (e && e.name === 'AuthError') return 'Tu sesión de Google caducó. Vuelve a iniciar sesión e inténtalo de nuevo.';
    if (e && e.status === 403) return 'Google no dio permiso para leer los documentos del equipo.';
    return 'No se pudo cargar el equipo. Revisa tu conexión e inténtalo de nuevo.';
  }

  // open({ drive, onOpen(projectJson, owner), notify(msg) }) -> { close }
  function open({ drive, onOpen, notify }) {
    const say = notify || (() => { });
    const ov = h('div', { class: 'lib-ov team-ov' });
    const close = () => ov.remove();
    const search = h('input', { type: 'text', placeholder: 'Buscar por persona, correo, proyecto o documento…' });
    const grid = h('div', { class: 'lib-grid team-grid' });
    const reloadBtn = h('button', { class: 'tb-btn' }, 'Actualizar');
    let team = [], loading = false, opening = false;

    const docTitle = (d) => (d.meta && (d.meta.docTitle || '').trim()) || 'Workflow';
    const docName = (d) => (d.meta && (d.meta.name || '').trim()) || d.name || 'Sin nombre';
    const docVer = (d) => (d.meta && d.meta.version) || '';
    const docDate = (d) => (d.meta && d.meta.modified) || d.driveTime || '';
    const ownerName = (o) => (o.owner && (o.owner.name || o.owner.email)) || 'Sin nombre';

    async function view(owner, d, btn) {
      if (opening) return;
      opening = true; btn.disabled = true;
      try {
        const body = await drive.downloadDoc(d.driveId);
        let project;
        try { project = JSON.parse(body); } catch (e) { project = null; }
        if (!project || !Array.isArray(project.sections)) { say('El documento no tiene un formato válido de FilmFlow Workflow.'); return; }
        close();
        onOpen(body, owner.owner);
      } catch (e) { say(errMsg(e)); }
      finally { opening = false; btn.disabled = false; }
    }

    function draw(errText) {
      const q = search.value.trim().toLowerCase();
      grid.replaceChildren();
      if (errText) {
        grid.append(h('div', { class: 'lib-empty' }, errText));
        return;
      }
      let shown = 0;
      team.forEach((o) => {
        const all = o.docs.filter((d) => d.kind === 'doc');
        const ownerHit = [o.owner.name, o.owner.email].join(' ').toLowerCase().includes(q);
        const docs = (q && !ownerHit
          ? all.filter((d) => [docName(d), docTitle(d), docVer(d), d.meta && d.meta.code, d.meta && d.meta.client].join(' ').toLowerCase().includes(q))
          : all).sort((a, b) => String(docDate(b)).localeCompare(String(docDate(a))));
        if (q && !docs.length) return;
        shown++;
        grid.append(group(o, all, docs));
      });
      if (!shown) grid.append(h('div', { class: 'lib-empty' }, q ? 'Nada coincide con la búsqueda.' : 'Todavía nadie del equipo ha compartido documentos contigo.'));
    }

    function group(o, all, docs) {
      const box = h('div', { class: 'team-group' },
        h('div', { class: 'lib-doc-h' }, h('b', {}, ownerName(o)),
          h('span', {}, [o.owner.email, `${all.length} ${all.length === 1 ? 'documento' : 'documentos'}`].filter(Boolean).join(' · '))));
      if (!docs.length) box.append(h('div', { class: 'hint' }, 'Sin documentos.'));
      docs.forEach((d) => {
        const btn = h('button', { class: 'icon-btn' }, 'Ver');
        btn.addEventListener('click', () => view(o, d, btn));
        box.append(h('div', { class: 'team-row' },
          h('div', { class: 'tr-n' }, docName(d)),
          h('div', { class: 'tr-d' }, docTitle(d)),
          h('div', { class: 'tr-v' }, docVer(d) || 'Sin versión'),
          h('div', { class: 'tr-t' }, fmtDate(docDate(d))),
          btn));
      });
      return box;
    }

    async function load() {
      if (loading) return;
      loading = true; reloadBtn.disabled = true;
      grid.replaceChildren(h('div', { class: 'lib-empty' }, 'Cargando equipo…'));
      try {
        team = (await drive.listTeam()).slice().sort((a, b) => ownerName(a).localeCompare(ownerName(b)));
        draw();
      } catch (e) {
        const m = errMsg(e);
        say(m); draw(m);
      } finally { loading = false; reloadBtn.disabled = false; }
    }

    reloadBtn.addEventListener('click', load);
    search.addEventListener('input', () => draw());
    ov.append(h('div', { class: 'lib' },
      h('div', { class: 'lib-h' },
        h('div', {}, h('h2', {}, 'Equipo'), h('div', { class: 'hint' }, 'Documentos de tus colaboradores, en solo lectura. Para editar uno, duplícalo en tus proyectos.')),
        h('button', { class: 'icon-btn', title: 'Cerrar', onclick: close }, '✕')),
      h('div', { class: 'lib-bar' }, search, reloadBtn),
      grid));
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
    document.body.append(ov);
    search.focus();
    load();
    return { close };
  }

  window.FFTeam = { open };
})();
