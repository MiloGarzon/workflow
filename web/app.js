/* FilmFlow Workflow — editor app */
(function () {
  const { PRESETS, BLOCK_TYPES, defaultProject, uid } = window.FFDefaults;
  const $ = s => document.querySelector(s);
  const isExport = !!window.FF_EXPORT || new URLSearchParams(location.search).get('mode') === 'export';
  const hasNative = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.native);

  async function native(cmd, data = {}) {
    if (hasNative) return window.webkit.messageHandlers.native.postMessage({ cmd, ...data });
    return window.FFWeb.call(cmd, data);
  }
  const isWeb = !hasNative;
  // readable file name used for the Drive copy (same rule as the Mac app)
  const syncName = p => ([p.name || 'Proyecto', p.version || ''].join(' ').trim() || 'Proyecto').replace(/[\\/:*?"<>|]+/g, '-');

  // ================= export mode =================
  if (isExport) {
    document.body.classList.add('export');
    let pages = [];
    window.prepareExport = async (json) => {
      const project = normalize(JSON.parse(json));
      pages = await FFRender.render(project, $('#exportRoot'), { export: true });
      return pages.length;
    };
    window.showExportPage = async (i) => {
      pages.forEach(p => p.classList.remove('show'));
      pages[i].classList.add('show');
      // large photos must be fully decoded before WebKit snapshots the page, or they come out blank
      const imgs = [...pages[i].querySelectorAll('img')];
      await Promise.all(imgs.map(im => Promise.race([
        (im.complete ? Promise.resolve() : new Promise(r => { im.onload = im.onerror = r; })).then(() => im.decode ? im.decode().catch(() => { }) : null),
        new Promise(r => setTimeout(r, 8000)),
      ])));
      await new Promise(r => setTimeout(r, imgs.length ? 250 : 40));
      return { w: pages[i]._dims.w, h: pages[i]._dims.h, imgs: imgs.map(im => im.naturalWidth) };
    };
    return;
  }

  // ================= state =================
  const state = { project: null, sel: 'project', collapsed: new Set(), zoom: 'fit', fileName: null, dirty: false };

  function normalize(p) {
    if (!p || !Array.isArray(p.sections)) return defaultProject();
    p.sections.forEach(s => { s.id = s.id || uid(); (s.blocks || []).forEach(b => b.id = b.id || uid()); s.blocks = s.blocks || []; });
    // old "color pipeline" pages were a single empty image → switch them to the editable pipeline block
    p.sections.forEach(s => {
      if (/color pipeline/i.test(s.title || '') && s.blocks.length && s.blocks.every(b => b.type === 'image' && !b.src)) s.blocks = [FFDefaults.colorPipe()];
    });
    p.clientLogos = p.clientLogos || [];
    p.id = p.id || uid() + uid();
    return p;
  }
  const P = () => state.project;
  const secById = id => P().sections.find(s => s.id === id);
  const fileBase = () => {
    const p = P();
    const d = (p.date || '').replace(/-/g, '');
    return [p.code ? `${p.code} - ` : '', (p.docTitle || 'Workflow').toUpperCase(), d ? ` ${d}` : '', p.version ? ` ${p.version}` : ''].join('').trim();
  };

  // ================= helpers =================
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
      else if (k === 'html') e.innerHTML = v;
      else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(c));
    return e;
  }
  function toast(msg, actions = [], ms = 3200) {
    const t = $('#toast');
    t.innerHTML = '';
    t.append(h('span', {}, msg), ...actions.map(a => h('button', { onclick: () => { a.fn(); t.classList.remove('show'); } }, a.label)));
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), actions.length ? 8000 : ms);
  }
  function busy(msg) {
    const b = h('div', { class: 'busy' }, msg);
    document.body.append(b);
    return () => b.remove();
  }

  let renderTimer, saveTimer;
  function changed(structural) {
    if (state.readOnly) return; // documento del equipo: nunca se modifica ni se guarda
    state.dirty = true;
    updateFileLabel();
    if (structural) renderSidebar();
    clearTimeout(renderTimer); renderTimer = setTimeout(renderPreview, 350);
    clearTimeout(saveTimer); saveTimer = setTimeout(saveToLibrary, 1800);
  }

  function projectMeta(p) {
    return JSON.stringify({ id: p.id, name: p.name || 'Sin nombre', code: p.code || '', client: p.client || '', version: p.version || '', docTitle: p.docTitle || '', date: p.date || '', theme: p.theme || 'dark', accent: p.accent || '#37A14F', sections: p.sections.length, active: p.sections.filter(x => !x.hidden).length, modified: p.updatedAt || new Date().toISOString() });
  }
  let saving = null;
  let me = null; // identidad con sesión iniciada
  let sync = null; // motor de sincronización con Drive (solo con sesión iniciada)
  let locked = false; // cierre de sesión en curso: nada vuelve a escribir en la biblioteca
  async function saveToLibrary() {
    clearTimeout(saveTimer);
    if (locked || !P() || state.readOnly) return;
    if (saving) await saving;
    if (locked) return; // el cierre de sesión empezó mientras esperábamos
    const p = P();
    if (state.dirty || !p.updatedAt) p.updatedAt = new Date().toISOString();
    saving = native('libSave', { id: p.id, json: JSON.stringify(p), meta: projectMeta(p) }).catch(e => { toast('No se pudo guardar: ' + e); }).finally(() => { saving = null; });
    await saving;
    if (P() === p) { state.dirty = false; state.savedAt = new Date(); updateFileLabel(); }
    if (sync) sync.kick(5000);
  }

  function updateFileLabel() {
    const name = P()?.name || 'Proyecto';
    if (state.readOnly) { $('#fileName').textContent = `${name} · solo lectura`; return; }
    $('#fileName').textContent = state.dirty ? `${name} · guardando…` : `${name} · guardado`;
  }

  // ================= fields =================
  function field(label, input, hint) {
    return h('div', { class: 'f' }, label ? h('label', {}, label, hint ? h('em', {}, hint) : null) : null, input);
  }
  function fText(label, obj, key, o = {}) {
    const i = h('input', { type: o.type || 'text', placeholder: o.ph || '', step: o.step, list: o.list });
    i.value = obj[key] ?? '';
    i.addEventListener('input', () => { obj[key] = o.type === 'number' ? (i.value === '' ? '' : Number(i.value)) : i.value; o.after && o.after(); changed(o.structural); });
    if (o.fmt) { const f = field(label, h('div', { class: 'fmt-box inline' }, fmtBar(i, obj, o.fmt), i), o.hint); fmtKeys(i); return f; }
    return field(label, i, o.hint);
  }
  function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.min(520, t.scrollHeight + 2) + 'px'; }
  function fArea(label, obj, key, o = {}) {
    const t = h('textarea', { rows: o.rows || 4, placeholder: o.ph || '', class: o.mono ? 'mono' : '', spellcheck: 'true' });
    t.value = obj[key] ?? '';
    t.addEventListener('input', () => { obj[key] = t.value; autoGrow(t); o.after && o.after(); changed(); });
    requestAnimationFrame(() => autoGrow(t));
    if (o.fmt) { if (o.listBlock) t.dataset.list = '1'; fmtKeys(t); }
    const f = field(label, o.fmt ? h('div', { class: 'fmt-box' }, fmtBar(t, obj, o.fmt), t) : t, o.hint);
    if (o.help) f.append(h('div', { class: 'hint' }, o.help));
    return f;
  }
  // ================= formatting toolbar (bold, italic, lists, alignment, size) =================
  // Text is stored as light markup the renderer understands:
  //   **bold**  *italic*  ++underline++  ~~strike~~  ==highlight==   "- item"  "1. item"
  // Alignment and size are stored on the block as textAlign / textSize.
  const FMT = {
    FULL: { lists: true, align: true, size: true },   // paragraph, note
    TEXT: { align: true, size: true },                // bullet / numbered lists
    DATA: { size: true },                             // key: value, specs, tables
    LISTS: { lists: true },                           // divider text
    INLINE: {}                                        // only inline marks
  };
  const svgI = d => { const e = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); e.setAttribute('viewBox', '0 0 16 16'); e.innerHTML = d; return e; };
  const ln = (y, x1, x2) => `<path d="M${x1} ${y}H${x2}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`;
  const ICONS = {
    left: ln(3, 2, 14) + ln(6.3, 2, 10) + ln(9.6, 2, 14) + ln(12.9, 2, 9),
    center: ln(3, 2, 14) + ln(6.3, 4, 12) + ln(9.6, 2, 14) + ln(12.9, 5, 11),
    right: ln(3, 2, 14) + ln(6.3, 6, 14) + ln(9.6, 2, 14) + ln(12.9, 7, 14),
    justify: ln(3, 2, 14) + ln(6.3, 2, 14) + ln(9.6, 2, 14) + ln(12.9, 2, 14),
    ul: '<circle cx="3" cy="4" r="1.3" fill="currentColor"/><circle cx="3" cy="8" r="1.3" fill="currentColor"/><circle cx="3" cy="12" r="1.3" fill="currentColor"/>' + ln(4, 6.5, 14) + ln(8, 6.5, 14) + ln(12, 6.5, 14),
    ol: '<text x="0.5" y="6" font-size="5.6" font-weight="700" fill="currentColor" font-family="-apple-system,sans-serif">1</text><text x="0.5" y="13.4" font-size="5.6" font-weight="700" fill="currentColor" font-family="-apple-system,sans-serif">2</text>' + ln(4, 6.5, 14) + ln(11.4, 6.5, 14),
    indent: ln(3, 2, 14) + ln(13, 2, 14) + ln(6.6, 8, 14) + ln(9.4, 8, 14) + '<path d="M2 5.6l3 2.4-3 2.4z" fill="currentColor"/>',
    outdent: ln(3, 2, 14) + ln(13, 2, 14) + ln(6.6, 8, 14) + ln(9.4, 8, 14) + '<path d="M5 5.6L2 8l3 2.4z" fill="currentColor"/>',
    clear: '<path d="M4 3h9M8.5 3L6 13M3 14l10-11" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>'
  };
  // replace a range keeping native undo (⌘Z) when possible
  function putText(t, text, a, z, select) {
    t.focus(); t.setSelectionRange(a, z);
    const ok = text ? document.execCommand('insertText', false, text) : document.execCommand('delete');
    if (!ok || t.value.slice(a, a + text.length) !== text) { t.setRangeText(text, a, z, 'end'); t.dispatchEvent(new Event('input', { bubbles: true })); }
    if (select) t.setSelectionRange(a, a + text.length);
  }
  function fmtWrap(t, mark) {
    const v = t.value, L = mark.length;
    let a = t.selectionStart, z = t.selectionEnd;
    const inner = v.slice(a, z);
    const single = mark === '*';
    // already wrapped → remove the marks (selection includes them, or sits just inside them)
    if (inner.length >= 2 * L && inner.startsWith(mark) && inner.endsWith(mark) && !(single && inner.startsWith('**') && !inner.startsWith('***'))) {
      putText(t, inner.slice(L, -L), a, z, true); return;
    }
    if (v.slice(a - L, a) === mark && v.slice(z, z + L) === mark && !(single && (v[a - 2] === '*' && v[a - 3] !== '*' || v[z + 1] === '*' && v[z + 2] !== '*'))) {
      putText(t, inner, a - L, z + L, true); return;
    }
    if (a === z) { // nothing selected: insert empty marks and put the cursor in the middle
      putText(t, mark + mark, a, z); t.setSelectionRange(a + L, a + L); return;
    }
    while (a < z && /\s/.test(v[a])) a++;
    while (z > a && /\s/.test(v[z - 1])) z--;
    // marks can't cross line breaks: wrap each line, leaving list prefixes outside
    const out = v.slice(a, z).split('\n').map(l => l.trim() ? l.replace(/^(\s*(?:(?:[-•]|\d+[.)])\s+)?)(.*?)(\s*)$/, `$1${mark}$2${mark}$3`) : l).join('\n');
    putText(t, out, a, z, true);
  }
  function lineRange(t) {
    const v = t.value;
    let e = t.selectionEnd; if (e > t.selectionStart && v[e - 1] === '\n') e--;
    const a = v.lastIndexOf('\n', t.selectionStart - 1) + 1;
    let z = v.indexOf('\n', e); if (z < 0) z = v.length;
    return [a, z];
  }
  const LIST_RE = /^(\s*)(?:[-•]|\d+[.)])\s+/;
  function fmtList(t, kind) {
    const [a, z] = lineRange(t);
    const ls = t.value.slice(a, z).split('\n');
    const isK = l => kind === 'ul' ? /^\s*[-•]\s+/.test(l) : /^\s*\d+[.)]\s+/.test(l);
    const all = ls.some(l => l.trim()) && ls.filter(l => l.trim()).every(isK);
    let n = 0;
    const out = ls.map(l => {
      if (!l.trim()) return l;
      const base = l.replace(LIST_RE, '$1');
      if (all) return base;
      const ind = base.match(/^\s*/)[0];
      return ind + (kind === 'ul' ? '- ' : `${++n}. `) + base.slice(ind.length);
    }).join('\n');
    putText(t, out, a, z, true);
  }
  function fmtIndent(t, dir) {
    const [a, z] = lineRange(t);
    const out = t.value.slice(a, z).split('\n').map(l => !l.trim() ? l : dir > 0 ? '  ' + l : l.replace(/^ {1,2}|^\t/, '')).join('\n');
    putText(t, out, a, z, true);
  }
  function fmtClear(t) {
    let a = t.selectionStart, z = t.selectionEnd;
    if (a === z) { a = 0; z = t.value.length; }
    const out = t.value.slice(a, z).replace(/\*\*|\+\+|~~|==/g, '').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2');
    putText(t, out, a, z, true);
  }
  function fmtKeys(t) {
    t.addEventListener('keydown', e => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      const m = !e.shiftKey ? { b: '**', i: '*', u: '++' }[k] : { x: '~~', h: '==' }[k];
      if (m) { e.preventDefault(); fmtWrap(t, m); }
      else if (t.tagName === 'TEXTAREA' && e.shiftKey && (k === '8' || k === '*')) { e.preventDefault(); fmtList(t, 'ul'); }
      else if (t.tagName === 'TEXTAREA' && e.shiftKey && (k === '7' || k === '/')) { e.preventDefault(); fmtList(t, 'ol'); }
    });
    if (t.tagName === 'TEXTAREA') t.addEventListener('keydown', e => {
      // Tab / ⇧Tab on a list line = sub-item / back
      if (e.key !== 'Tab' || e.metaKey || e.ctrlKey || e.altKey) return;
      const [a] = lineRange(t);
      if (!t.dataset.list && !LIST_RE.test(t.value.slice(a, t.value.indexOf('\n', a) < 0 ? undefined : t.value.indexOf('\n', a)))) return;
      e.preventDefault(); fmtIndent(t, e.shiftKey ? -1 : 1);
    });
  }
  function fmtBar(t, obj, opts) {
    const bar = h('div', { class: 'fmt-bar' });
    const btn = (label, title, fn, cls) => {
      const b = h('button', { type: 'button', class: 'fb ' + (cls || ''), title, tabindex: '-1' }, typeof label === 'string' ? label : label);
      b.addEventListener('mousedown', e => e.preventDefault()); // keep the text selection
      b.addEventListener('click', e => { e.preventDefault(); fn(b); });
      return b;
    };
    const sep = () => h('span', { class: 'fb-sep' });
    bar.append(
      btn(h('b', {}, 'B'), 'Negrita (⌘B)', () => fmtWrap(t, '**')),
      btn(h('i', {}, 'I'), 'Cursiva (⌘I)', () => fmtWrap(t, '*')),
      btn(h('u', {}, 'U'), 'Subrayado (⌘U)', () => fmtWrap(t, '++')),
      btn(h('s', {}, 'S'), 'Tachado (⌘⇧X)', () => fmtWrap(t, '~~')),
      btn(h('span', { class: 'fb-hl' }, 'A'), 'Resaltar con el color de acento (⌘⇧H)', () => fmtWrap(t, '==')));
    if (opts.lists) bar.append(sep(),
      btn(svgI(ICONS.ul), 'Lista con viñetas (⌘⇧8)', () => fmtList(t, 'ul')),
      btn(svgI(ICONS.ol), 'Lista numerada (⌘⇧7)', () => fmtList(t, 'ol')),
      btn(svgI(ICONS.outdent), 'Quitar sangría (⇧Tab)', () => fmtIndent(t, -1)),
      btn(svgI(ICONS.indent), 'Sub-elemento / sangría (Tab)', () => fmtIndent(t, 1)));
    const group = (key, items) => {
      const bs = items.map(([v, label, title]) => btn(label, title, () => {
        obj[key] = obj[key] === v ? '' : v;
        bs.forEach((x, i) => x.classList.toggle('on', (obj[key] || '') === items[i][0]));
        changed();
      }));
      bs.forEach((x, i) => x.classList.toggle('on', (obj[key] || '') === items[i][0]));
      return bs;
    };
    if (opts.align) bar.append(sep(), ...group('textAlign', [
      ['left', svgI(ICONS.left), 'Alinear a la izquierda'], ['center', svgI(ICONS.center), 'Centrar'],
      ['right', svgI(ICONS.right), 'Alinear a la derecha'], ['justify', svgI(ICONS.justify), 'Justificar']]));
    if (opts.size) bar.append(sep(), ...group('textSize', [
      ['sm', h('span', { class: 'fb-a', style: 'font-size:9.5px' }, 'A'), 'Texto pequeño'],
      ['lg', h('span', { class: 'fb-a', style: 'font-size:14px' }, 'A'), 'Texto grande'],
      ['xl', h('span', { class: 'fb-a', style: 'font-size:17px' }, 'A'), 'Texto muy grande']]));
    bar.append(h('span', { class: 'fb-fill' }), btn(svgI(ICONS.clear), 'Quitar formato (de la selección o de todo el texto)', () => fmtClear(t)));
    return bar;
  }

  function fChips(label, obj, key, options, o = {}) {
    const wrap = h('div', { class: 'chips-sel' });
    const cur = () => obj[key] ?? o.def;
    options.forEach(([v, l]) => {
      const b = h('button', { class: String(cur()) === String(v) ? 'on' : '' }, l);
      b.onclick = () => { obj[key] = v; [...wrap.children].forEach(c => c.classList.remove('on')); b.classList.add('on'); o.after && o.after(); changed(o.structural); };
      wrap.append(b);
    });
    return field(label, wrap);
  }
  function fToggle(label, obj, key, o = {}) {
    const def = o.def ?? true;
    const c = h('input', { type: 'checkbox' });
    c.checked = obj[key] === undefined ? def : !!obj[key];
    c.onchange = () => { obj[key] = c.checked; o.after && o.after(); changed(o.structural); };
    return h('label', { class: 'toggle' }, c, label);
  }

  async function readImage(file) {
    const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
    if (/svg/.test(file.type)) return url;
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const MAX = 2800;
    const scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
    if (scale === 1 && file.size < 3.5e6) return url;
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return /png/.test(file.type) ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.9);
  }

  function fImage(label, obj, key, o = {}) {
    const thumb = h('div', { class: 'thumb' });
    const info = h('div', { class: 'hint' });
    const fileIn = h('input', { type: 'file', accept: 'image/*' });
    const paint = () => {
      const v = obj[key];
      thumb.style.backgroundImage = v ? `url("${v}")` : '';
      thumb.textContent = v ? '' : '▧';
      info.textContent = v ? `Imagen cargada · ${Math.round(v.length * 0.75 / 1024)} KB` : (o.empty || 'Arrastra, pega (⌘V) o elige una imagen');
      rm.style.display = v ? '' : 'none';
    };
    const set = async (file) => {
      if (!file || !/^image\//.test(file.type)) return;
      obj[key] = await readImage(file);
      paint(); o.after && o.after(); changed();
    };
    const pick = h('button', { class: 'icon-btn', onclick: () => fileIn.click() }, 'Elegir…');
    const rm = h('button', { class: 'icon-btn danger', onclick: () => { obj[key] = ''; paint(); o.after && o.after(); changed(); } }, 'Quitar');
    fileIn.onchange = () => set(fileIn.files[0]);
    const box = h('div', { class: 'imgf', tabindex: '0' }, thumb, h('div', { class: 'ib' }, info, h('div', { class: 'btns' }, pick, rm)), fileIn);
    box.addEventListener('dragover', e => { e.preventDefault(); box.classList.add('drag'); });
    box.addEventListener('dragleave', () => box.classList.remove('drag'));
    box.addEventListener('drop', e => { e.preventDefault(); box.classList.remove('drag'); set(e.dataTransfer.files[0]); });
    box.addEventListener('paste', e => { const it = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/')); if (it) { e.preventDefault(); set(it.getAsFile()); } });
    box.addEventListener('click', e => { if (e.target === box || e.target === thumb) box.focus(); });
    paint();
    return field(label, box, o.hint);
  }

  // ================= sidebar =================
  const KIND_ICON = { cover: '◼', divider: '▌', toc: '☰', content: '¶' };
  function sectionNumbers() {
    let n = 0; const map = {};
    P().sections.forEach(s => { if (s.kind === 'content' && !s.hidden && s.numbered !== false) map[s.id] = ++n; });
    return map;
  }
  function renderSidebar() {
    const list = $('#secList'); list.innerHTML = '';
    const nums = sectionNumbers();
    $('#projItem').classList.toggle('sel', state.sel === 'project');
    $('#secCount').textContent = P().sections.length;
    P().sections.forEach((s, i) => {
      const preset = PRESETS.find(p => p.make && s.kind !== 'content' && p.key === s.kind);
      const row = h('div', { class: `sec-row ${state.sel === s.id ? 'sel' : ''} ${s.hidden ? 'hid' : ''}`, draggable: state.readOnly ? false : 'true' },
        h('span', { class: 'n' }, nums[s.id] ? String(nums[s.id]).padStart(2, '0') : ''),
        h('span', { class: 'k' }, KIND_ICON[s.kind] || '¶'),
        h('span', { class: 't' }, s.kind === 'cover' ? 'Portada' : (s.title || 'Sin título')),
        s.orientation === 'landscape' ? h('span', { class: 'o', title: 'Horizontal' }, '▭') : null,
        FFRender.sectionIsEmpty(s) && !s.hidden ? h('span', { class: 'warn-b', title: 'Sin imagen: esta hoja no saldrá en el PDF' }, 'sin img') : null,
        sectionSwitch(s));
      row.onclick = () => select(s.id);
      row.addEventListener('dragstart', e => { e.dataTransfer.setData('text/plain', String(i)); e.dataTransfer.effectAllowed = 'move'; });
      row.addEventListener('dragover', e => { e.preventDefault(); row.classList.add('drag-over'); });
      row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
      row.addEventListener('drop', e => {
        e.preventDefault(); row.classList.remove('drag-over');
        if (state.readOnly) return;
        const from = Number(e.dataTransfer.getData('text/plain'));
        if (isNaN(from) || from === i) return;
        const [m] = P().sections.splice(from, 1);
        P().sections.splice(from < i ? i - 1 : i, 0, m);
        changed(true);
      });
      list.append(row);
    });
  }

  function sectionSwitch(s, big) {
    const c = h('input', { type: 'checkbox' });
    c.checked = !s.hidden;
    c.disabled = !!state.readOnly;
    c.onchange = () => { s.hidden = !c.checked; changed(true); if (state.sel === s.id) renderEditor(); };
    const l = h('label', { class: `sw ${big ? 'big' : ''}`, title: s.hidden ? 'Apagada: no sale en el PDF' : 'Encendida: sale en el PDF', onclick: e => e.stopPropagation() }, c, h('span'));
    return l;
  }

  const isNarrow = () => matchMedia('(max-width: 1000px)').matches;
  function setPane(p) {
    document.body.dataset.pane = p;
    document.querySelectorAll('#tabbar button').forEach(b => b.classList.toggle('on', b.dataset.pane === p));
    if (p === 'preview') { if (isNarrow()) state.zoom = 'fit'; requestAnimationFrame(() => { applyZoom(); highlightPreview(true); }); }
  }
  function select(id) {
    if (isNarrow() && document.body.dataset.pane === 'sections') setPane('editor');
    state.sel = id;
    renderSidebar();
    renderEditor();
    highlightPreview(true);
  }

  // ================= editor: project =================
  const ACCENTS = ['#37A14F', '#1FA39A', '#3E8EF0', '#8B6CF0', '#E85FB5', '#E5484D', '#E5A024', '#8A938D'];

  function renderProjectEditor(ed) {
    const p = P();
    ed.append(h('div', { class: 'ed-h' }, h('div', {}, h('h1', {}, 'Proyecto'), h('div', { class: 'sub' }, 'Información general, estilo del documento e imágenes de portada'))));

    ed.append(h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Información'),
      fText('Nombre del proyecto', p, 'name', { ph: 'Tierra de Ciegos', after: setTitle }),
      h('div', { class: 'row' }, fText('Código', p, 'code', { ph: 'TDC' }), fText('Versión', p, 'version', { ph: 'V1' })),
      fText('Productora / plataforma', p, 'client', { ph: 'Dynamo · Netflix' }),
      h('div', { class: 'row' }, fText('Tipo de documento', p, 'docTitle', { ph: 'Workflow' }), fText('Fecha', p, 'date', { type: 'date' })),
      fText('Preparado por', p, 'preparedBy'),
      fText('Texto de confidencialidad (portada)', p, 'confidential'),
      fText('Pie de página', p, 'footer')
    ));

    const themeCard = (v, label, bg, fg) => {
      const b = h('button', { class: `theme-card ${p.theme === v ? 'on' : ''}` },
        h('div', { class: 'tc-prev', style: `background:${bg}` }, h('i', { style: `width:28px;background:${p.accent}` }), h('i', { style: `width:70%;background:${fg}` }), h('i', { style: `width:50%;background:${fg};opacity:.45` })),
        h('div', { class: 'tc-l' }, label));
      b.onclick = () => { p.theme = v; syncTheme(); renderEditor(); changed(); };
      return b;
    };
    const sw = h('div', { class: 'swatches' });
    ACCENTS.forEach(c => { const s = h('span', { class: `swatch ${p.accent === c ? 'on' : ''}`, style: `background:${c}` }); s.onclick = () => { p.accent = c; renderEditor(); changed(); }; sw.append(s); });
    const ci = h('input', { type: 'color', value: p.accent || '#37A14F', title: 'Color personalizado' });
    ci.oninput = () => { p.accent = ci.value; [...sw.querySelectorAll('.swatch')].forEach(x => x.classList.remove('on')); changed(); };
    sw.append(ci);

    ed.append(h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Estilo del documento'),
      field('Modo', h('div', { class: 'theme-cards' }, themeCard('dark', 'Oscuro · letra blanca', '#0C0E0D', '#fff'), themeCard('light', 'Claro · letra negra', '#fff', '#111'))),
      field('Color de acento', sw),
      h('div', { class: 'row' },
        fChips('Tamaño de página', p, 'pageSize', [['letter', 'Carta'], ['a4', 'A4']], { def: 'letter' }),
        fChips('Gráfica de fondo', p, 'decoration', [['full', 'Completa'], ['subtle', 'Sutil'], ['none', 'Ninguna']], { def: 'full' })),
      fToggle('Numerar secciones (01, 02, 03…)', p, 'numberSections', { structural: true })
    ));

    const logos = h('div', { class: 'row' });
    for (let i = 0; i < 2; i++) logos.append(fImage(`Logo cliente ${i + 1}`, p.clientLogos, i, { empty: 'Opcional (PNG transparente)' }));
    ed.append(h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Logos e imágenes'),
      fImage('Logo principal', p, 'logo', { empty: 'Por defecto: logo FilmFlow', hint: 'vacío = FilmFlow' }),
      fImage('Imagen de fondo de portada', p, 'coverImage', { empty: 'Opcional: un still del proyecto' }),
      logos,
      h('div', { class: 'hint' }, 'Los logos de cliente (productora, plataforma) aparecen en la esquina superior derecha de la portada.')
    ));

    ed.append(h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Plantilla base'),
      h('div', { class: 'hint', style: 'margin-bottom:10px' }, '“Nuevo proyecto” parte de la plantilla base. Guarda este proyecto como base para que tus próximos workflows empiecen con estas secciones, textos y estilo.'),
      h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
        h('button', { class: 'icon-btn', onclick: async () => { if (state.readOnly) { toast('Documento de solo lectura: duplícalo en tus proyectos para usarlo como plantilla base'); return; } if (sync) await sync.baseSaved(); await native('saveBaseTemplate', { json: JSON.stringify(P()) }); toast('Plantilla base actualizada'); } }, 'Guardar como plantilla base'),
        h('button', { class: 'icon-btn', onclick: async () => { if (confirm('¿Restaurar la plantilla base original de FilmFlow?')) { await native('resetBaseTemplate'); if (sync) sync.baseReset(); toast('Plantilla original restaurada'); } } }, 'Restaurar original'))
    ));
  }

  // ================= editor: section =================
  function renderSectionEditor(ed, s) {
    const idx = P().sections.indexOf(s);
    const move = d => { const j = idx + d; if (j < 0 || j >= P().sections.length) return; P().sections.splice(idx, 1); P().sections.splice(j, 0, s); changed(true); renderEditor(); };
    const kindName = { cover: 'Portada', divider: 'Separador de capítulo', toc: 'Índice automático', content: 'Sección de contenido' }[s.kind];
    ed.append(h('div', { class: 'ed-h' },
      h('div', { style: 'min-width:0' }, h('h1', {}, s.kind === 'cover' ? 'Portada' : (s.title || 'Sin título')), h('div', { class: 'sub' }, kindName)),
      h('div', { class: 'ed-actions' },
        h('button', { class: 'icon-btn', title: 'Subir', onclick: () => move(-1) }, '↑'),
        h('button', { class: 'icon-btn', title: 'Bajar', onclick: () => move(1) }, '↓'),
        h('button', { class: 'icon-btn', title: 'Duplicar sección', onclick: () => { const c = JSON.parse(JSON.stringify(s)); c.id = uid(); c.blocks.forEach(b => b.id = uid()); c.title = (c.title || '') + ' (copia)'; P().sections.splice(idx + 1, 0, c); changed(true); select(c.id); } }, '⧉'),
        h('button', { class: 'icon-btn', title: 'Reemplazar con hoja de otro documento', onclick: () => pickSheetFrom('replace', s) }, '⇆'),
        h('button', { class: 'icon-btn danger', title: 'Eliminar sección', onclick: () => { if (!confirm(`¿Eliminar la sección “${s.title || kindName}”?`)) return; P().sections.splice(idx, 1); changed(true); select(P().sections[Math.max(0, idx - 1)]?.id || 'project'); } }, '✕'))));

    ed.append(h('div', { class: `include-bar ${s.hidden ? 'off' : ''}` }, sectionSwitch(s, true),
      h('div', {}, h('b', {}, s.hidden ? 'Hoja apagada' : 'Hoja encendida'), h('div', { class: 'hint' }, s.hidden ? 'Esta hoja no aparecerá en el PDF.' : (FFRender.sectionIsEmpty(s) ? 'Sin imagen cargada: no aparecerá en el PDF hasta que adjuntes una.' : 'Esta hoja aparecerá en el PDF.')))));

    const sp = h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Sección'));
    const retitle = () => { ed.querySelector('.ed-h h1').textContent = s.title || 'Sin título'; renderSidebar(); };
    if (s.kind === 'cover') {
      sp.append(fText('Texto superior', s, 'kicker', { ph: P().docTitle || 'Workflow' }),
        h('div', { class: 'hint' }, 'El título, productora, código, versión, fecha y logos de la portada se editan en “Proyecto”.'),
        h('div', { style: 'margin-top:10px' }, h('button', { class: 'icon-btn', onclick: () => select('project') }, 'Ir a Proyecto →')));
    } else if (s.kind === 'divider') {
      sp.append(fText('Título', s, 'title', { after: retitle }), h('div', { class: 'row' }, fText('Número / texto grande', s, 'bigText', { ph: '01' }), fText('Subtítulo', s, 'subtitle')),
        fArea('Texto (opcional)', s, 'text', { rows: 2, fmt: FMT.LISTS }));
    } else if (s.kind === 'toc') {
      sp.append(fText('Título', s, 'title', { after: retitle }), h('div', { class: 'hint' }, 'El índice se genera automáticamente con las secciones y números de página.'));
    } else {
      sp.append(fText('Título', s, 'title', { after: retitle }), fText('Etiqueta a la derecha del título (opcional)', s, 'subtitle'));
    }
    sp.append(fChips('Orientación', s, 'orientation', [['portrait', '▯ Vertical'], ['landscape', '▭ Horizontal']], { def: 'portrait', structural: true }));
    if (s.kind === 'content') {
      sp.append(fToggle('Empezar en una página nueva', s, 'newPage'), fToggle('Numerar esta sección', s, 'numbered', { structural: true }), fToggle('Mostrar título de sección', s, 'showTitle'),
        sheetMode(s),
        fToggle('Columnas libres: cada bloque elige columna izquierda, derecha o ancho completo', s, 'columns', { def: false, after: () => renderEditor() }));
    }
    ed.append(sp);

    if (s.kind !== 'content') return;
    ed.append(h('div', { class: 'panel-t', style: 'margin:18px 2px 8px' }, `Contenido · ${s.blocks.length} bloques`, h('span', {},
      h('button', { class: 'icon-btn', style: 'height:22px', onclick: () => { const all = s.blocks.every(b => state.collapsed.has(b.id)); s.blocks.forEach(b => all ? state.collapsed.delete(b.id) : state.collapsed.add(b.id)); renderEditor(); } }, 'Contraer / expandir'))));
    const cams = s.blocks.filter(b => b.type === 'camera');
    if (cams.length || /c[aá]mara/i.test(s.title || '')) {
      const addCam = () => {
        const last = cams[cams.length - 1];
        const letter = String.fromCharCode(65 + Math.min(25, cams.length));
        const nb = BLOCK_TYPES.find(t => t.type === 'camera').make();
        Object.assign(nb, { label: `Camera ${letter}`, width: last ? last.width : 'half', brand: last ? last.brand : nb.brand, model: last ? last.model : nb.model, chips: last ? last.chips : nb.chips, specs: last ? last.specs : nb.specs });
        const at = last ? s.blocks.indexOf(last) + 1 : s.blocks.length;
        s.blocks.splice(at, 0, nb);
        changed(); renderEditor();
        requestAnimationFrame(() => { const c = ed.querySelector(`[data-b="${nb.id}"]`); c && c.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
      };
      const perRow = cams.length && cams.every(c => c.width === 'third') ? 3 : cams.length && cams.every(c => c.width === 'full') ? 1 : 2;
      const lay = h('div', { class: 'chips-sel' }, ...[[1, '1 por fila'], [2, '2 por fila'], [3, '3 por fila']].map(([n, l]) => h('button', { class: perRow === n ? 'on' : '', onclick: () => { cams.forEach(c => c.width = n === 1 ? 'full' : n === 2 ? 'half' : 'third'); changed(); renderEditor(); } }, l)));
      ed.append(h('div', { class: 'panel cam-panel' },
        h('div', { class: 'panel-t' }, `Cámaras · ${cams.length}`),
        h('div', { class: 'cam-row' }, h('button', { class: 'tb-btn primary', onclick: addCam }, h('span', {}, '＋'), 'Añadir cámara'), cams.length ? lay : null),
        h('div', { class: 'hint', style: 'margin-top:8px' }, 'Cada cámara copia las especificaciones de la anterior para que solo cambies lo necesario. Elimina una cámara con ✕ en su tarjeta.')));
    }
    s.blocks.forEach((b, i) => ed.append(blockCard(s, b, i)));

    const grid = h('div', { class: 'add-blocks' });
    BLOCK_TYPES.forEach(t => grid.append(h('button', { onclick: () => { const nb = t.make(); s.blocks.push(nb); changed(); renderEditor(); requestAnimationFrame(() => { const c = ed.querySelector(`[data-b="${nb.id}"]`); c && c.scrollIntoView({ behavior: 'smooth', block: 'center' }); const f = c && c.querySelector('textarea, input[type=text]'); f && f.focus(); }); } }, h('b', {}, t.icon), t.name)));
    ed.append(h('div', { class: 'panel' }, h('div', { class: 'panel-t' }, 'Añadir bloque'), grid));
  }

  function blockSummary(b) {
    const first = s => String(s || '').split('\n').find(x => x.trim()) || '';
    switch (b.type) {
      case 'camera': return [b.label, b.model].filter(Boolean).join(' · ');
      case 'spec': case 'keyvalue': case 'naming': case 'storage': return b.title || first(b.text);
      case 'image': return b.src ? (b.caption || 'Imagen cargada') : 'Sin imagen';
      case 'contacts': return (b.items || []).map(c => c.name).join(', ');
      case 'stages': case 'colorpipe': return (b.columns || []).map(c => c.title).join(' › ');
      case 'heading': return b.text;
      default: return first(b.text);
    }
  }

  // how a section uses the sheet: flow over pages / one page (shrink) / fill the page (grow) / one page, spread out
  function sheetMode(s) {
    const proxy = {};
    Object.defineProperty(proxy, 'mode', {
      get: () => !s.fitPage ? '' : (s.fill || 'fit'),
      set: v => { s.fitPage = !!v; s.fill = v === 'grow' || v === 'spread' ? v : ''; }
    });
    const f = fChips('Uso de la hoja', proxy, 'mode', [['', 'Normal'], ['fit', 'Una sola hoja'], ['grow', 'Llenar la hoja'], ['spread', 'Repartir en la hoja']], { def: '', after: () => { hint.textContent = SHEET_HINT[proxy.mode]; } });
    const hint = h('div', { class: 'hint' }, SHEET_HINT[proxy.mode]);
    f.append(hint);
    return f;
  }
  const SHEET_HINT = {
    '': 'El contenido fluye y pasa a la hoja siguiente si no cabe.',
    fit: 'Todo en una sola hoja; si no cabe se reduce el tamaño.',
    grow: 'Todo en una sola hoja, agrandado para ocupar la hoja completa y repartido de arriba a abajo.',
    spread: 'Todo en una sola hoja, con el tamaño normal y los bloques repartidos de arriba a abajo.'
  };
  // per-block layout: scale and "al final de la hoja"
  function blockLook(b) {
    const wrap = h('div', { class: 'blk-look' });
    wrap.append(fChips('Escala del bloque', b, 'scale', [[0.8, '80%'], [1, '100%'], [1.25, '125%'], [1.5, '150%'], [1.75, '175%'], [2, '200%']], { def: 1 }),
      fToggle('Ubicar al final de la hoja (baja este bloque y los siguientes)', b, 'pushEnd', { def: false }));
    return wrap;
  }

  function blockCard(s, b, i) {
    const t = BLOCK_TYPES.find(x => x.type === b.type) || { name: b.type, icon: '?' };
    const collapsed = state.collapsed.has(b.id);
    const card = h('div', { class: `blk-card ${collapsed ? 'collapsed' : ''} ${b.hidden ? 'hid' : ''}`, 'data-b': b.id });
    const mv = d => { const j = i + d; if (j < 0 || j >= s.blocks.length) return; s.blocks.splice(i, 1); s.blocks.splice(j, 0, b); changed(); renderEditor(); };
    const stop = fn => e => { e.stopPropagation(); fn(); };
    const canWidth = !['pagebreak', 'spacer', 'stages', 'storage', 'colorpipe'].includes(b.type);
    const colMode = !!s.columns && b.type !== 'pagebreak';
    const COLS = ['left', 'right', 'full'];
    const curCol = () => FFRender.columnsOf(s)[b.id] || 'full';
    const wbtn = colMode
      ? h('button', { class: 'icon-btn wsel', title: 'Columna del bloque', onclick: stop(() => { b.col = COLS[(COLS.indexOf(curCol()) + 1) % 3]; changed(); renderEditor(); }) })
      : canWidth ? h('button', { class: 'icon-btn wsel', title: 'Ancho del bloque', onclick: stop(() => { b.width = b.width === 'full' || !b.width ? 'half' : b.width === 'half' ? 'third' : 'full'; wbtn.textContent = wl(); changed(); }) }) : null;
    const wl = () => colMode ? ({ left: '◧ Columna izq.', right: '◨ Columna der.' }[curCol()] || '▭ Ancho completo') : ({ half: '½ ancho', third: '⅓ ancho' }[b.width] || 'Completo');
    if (wbtn) wbtn.textContent = wl();
    const summary = h('span', { class: 'bp' }, blockSummary(b));
    const head = h('div', { class: 'blk-head', onclick: () => { collapsed ? state.collapsed.delete(b.id) : state.collapsed.add(b.id); renderEditor(); } },
      h('span', { class: 'bi' }, t.icon), h('span', { class: 'bt' }, t.name), summary, wbtn,
      h('button', { class: 'icon-btn', title: 'Subir', onclick: stop(() => mv(-1)) }, '↑'),
      h('button', { class: 'icon-btn', title: 'Bajar', onclick: stop(() => mv(1)) }, '↓'),
      h('button', { class: 'icon-btn', title: 'Duplicar', onclick: stop(() => { const c = JSON.parse(JSON.stringify(b)); c.id = uid(); s.blocks.splice(i + 1, 0, c); changed(); renderEditor(); }) }, '⧉'),
      h('button', { class: 'icon-btn', title: b.hidden ? 'Mostrar' : 'Ocultar del PDF', onclick: stop(() => { b.hidden = !b.hidden; changed(); renderEditor(); }) }, b.hidden ? '◌' : '◉'),
      h('button', { class: 'icon-btn danger', title: 'Eliminar', onclick: stop(() => { s.blocks.splice(i, 1); changed(); renderEditor(); }) }, '✕'));
    const body = h('div', { class: 'blk-body' });
    const after = () => { summary.textContent = blockSummary(b); };
    blockFields(b, body, after);
    if (!['pagebreak'].includes(b.type)) body.append(blockLook(b));
    card.append(head, body);
    return card;
  }

  const LIST_HELP = 'Un elemento por línea. Tab (o dos espacios al inicio) = sub-elemento.';
  function blockFields(b, body, after) {
    const o = { after };
    switch (b.type) {
      case 'heading':
        body.append(fText('', b, 'text', { ...o, fmt: FMT.INLINE }), fChips('Tamaño', b, 'size', [['', 'Normal (acento)'], ['lg', 'Grande']], { def: '' }));
        break;
      case 'paragraph':
        body.append(fArea('', b, 'text', { ...o, rows: 4, fmt: FMT.FULL, help: 'Separa párrafos con una línea vacía. Selecciona texto y usa la barra de formato (⌘B, ⌘I, ⌘U).' }), fChips('Estilo', b, 'style', [['', 'Normal'], ['lead', 'Introducción (grande)']], { def: '' }));
        break;
      case 'bullets': case 'numbered':
        body.append(fArea('', b, 'text', { ...o, rows: 5, fmt: FMT.TEXT, listBlock: true, help: LIST_HELP }));
        break;
      case 'keyvalue':
        body.append(fText('Título (opcional)', b, 'title', o), fArea('Datos', b, 'text', { ...o, mono: true, rows: 5, fmt: FMT.DATA, help: 'Un dato por línea con el formato  Clave: Valor' }), fChips('Columnas', b, 'columns', [[1, '1 columna'], [2, '2 columnas']], { def: 1 }));
        break;
      case 'spec':
        body.append(fText('Título de la tarjeta', b, 'title', o), fArea('Especificaciones', b, 'text', { ...o, mono: true, rows: 6, fmt: FMT.DATA, help: 'Un dato por línea:  Codec: H.264' }));
        break;
      case 'camera':
        body.append(h('div', { class: 'row3' }, fText('Etiqueta', b, 'label', { ...o, ph: 'Camera A - B' }), fText('Marca', b, 'brand', { ...o, ph: 'ARRI' }), fText('Modelo', b, 'model', { ...o, ph: 'Alexa 35' })),
          fText('Etiquetas destacadas', b, 'chips', { ...o, hint: 'separadas por coma', ph: 'ARRIRAW HDE, 4.6K OG, 24 fps' }),
          fArea('Especificaciones', b, 'specs', { ...o, mono: true, rows: 6, fmt: FMT.DATA, help: 'Un dato por línea:  Codec: ARRIRAW HDE' }),
          fImage('Foto de la cámara (opcional)', b, 'image', o));
        break;
      case 'image':
        body.append(fImage('', b, 'src', o), fText('Pie de imagen', b, 'caption', o),
          fChips('Tamaño', b, 'size', [['full', 'Completo'], ['large', 'Grande'], ['medium', 'Mediano'], ['small', 'Pequeño']], { def: 'full' }),
          fToggle('Ocupar el resto de la página', b, 'fill', { def: false }), fToggle('Borde redondeado', b, 'frame', { def: false }), fToggle('Alinear a la izquierda', b, 'align', { def: false }));
        // align uses truthy → 'left'
        body.lastChild.querySelector('input').onchange = e => { b.align = e.target.checked ? 'left' : ''; changed(); };
        body.lastChild.querySelector('input').checked = b.align === 'left';
        break;
      case 'note':
        body.append(fText('Título de la nota', b, 'label', { ...o, ph: 'Importante', fmt: FMT.INLINE }), fArea('Texto', b, 'text', { ...o, rows: 3, fmt: FMT.FULL }), fChips('Estilo', b, 'style', [['', 'Acento'], ['warn', 'Advertencia']], { def: '' }));
        break;
      case 'table':
        body.append(fArea('', b, 'text', { ...o, mono: true, rows: 5, fmt: FMT.DATA, help: 'Una fila por línea, columnas separadas con  |' }), fToggle('La primera fila es encabezado', b, 'header'));
        break;
      case 'naming':
        body.append(h('div', { class: 'row' }, fText('Título', b, 'title', o), fText('Separador', b, 'separator', o)),
          fArea('Partes', b, 'text', { ...o, mono: true, rows: 5, help: 'Una parte por línea:  Etiqueta = Ejemplo' }));
        break;
      case 'contacts':
        listEditor(body, b, 'items', c => [h('div', { class: 'row' }, fText('Cargo', c, 'role', o), fText('Nombre', c, 'name', o)), h('div', { class: 'row' }, fText('Teléfono', c, 'phone', o), fText('Correo', c, 'email', o))],
          () => ({ role: '', name: '', phone: '', email: '' }), '＋ Añadir contacto');
        break;
      case 'storage': {
        const ST = FFDefaults.STORAGE;
        body.append(fText('Título', b, 'title', o), fToggle('Mostrar fórmula del cálculo', b, 'showFormula'));
        const ref = h('div', { class: 'stor-ref' });
        const drawRef = () => {
          const rows = (b.cameras || []).map(c => {
            const r = ST.storageRate(c);
            return r ? h('div', {}, h('b', {}, `${c.label || 'Cámara'}${c.name ? ' · ' + c.name : ''}: `), `${r.label} ≈ `, h('strong', {}, `${r.tbph.toFixed(2)} TB/h`), r.estimated ? ' (estimado)' : '', ` · ${Math.round(r.mbps)} Mb/s${r.mbFrame ? ` · ${r.mbFrame.toFixed(1)} MB por cuadro` : ''}`)
              : h('div', {}, h('b', {}, `${c.label || 'Cámara'}: `), `${Number(c.tbph) || 0} TB/h escrito a mano`);
          });
          ref.replaceChildren(h('div', { class: 'stor-ref-t' }, 'Referencia de data rate'), ...rows,
            h('div', { class: 'hint' }, 'Valores estimados a partir del códec, la resolución y los fps. Verifica con la calculadora del fabricante (ARRI Formats & Data Rate Calculator, Sony, RED, Blackmagic).'));
        };
        const sel = (label, obj, key, groups, after) => {
          const opt = it => Array.isArray(it) ? h('option', { value: it[0] }, it[0] === 'custom' ? it[1] : `${it[1]} · ${it[2]}×${it[3]}`)
            : h('option', { value: it.key ?? it.id }, it.w ? `${it.name} · ${it.w}×${it.h}${it.maxfps ? ` · hasta ${it.maxfps} fps` : ''}` : it.name + (it.estimated ? ' (estimado)' : ''));
          const s = h('select', {}, ...groups.map(g => g.group ? h('optgroup', { label: g.group }, ...g.items.map(opt)) : g.items.map(opt)).flat());
          s.value = obj[key] || '';
          if (s.selectedIndex < 0 && s.options.length) { s.selectedIndex = 0; obj[key] = s.value; }
          s.onchange = () => { obj[key] = s.value; after(); changed(); };
          return field(label, s);
        };
        listEditor(body, b, 'cameras', c => {
          if (!c.fmt) c.fmt = 'manual'; // rows saved before the calculator keep their typed TB/h
          const res = h('div', { class: 'hint', style: 'margin-top:6px' });
          const calc = () => {
            const r = ST.storageRate(c);
            if (r) { c.tbph = Math.round(r.tbph * 1000) / 1000; c.codec = r.label; tb.querySelector('input').value = c.tbph; }
            const [hh, mm] = String(c.hours || '0').split(':'); const hrs = (+hh || 0) + (+mm || 0) / 60; const pd = hrs * (+c.tbph || 0);
            res.innerHTML = `Por día: <b>${pd.toFixed(2)} TB</b> · Total: <b>${(pd * (+c.days || 0)).toFixed(2)} TB</b>`;
            drawRef();
          };
          const oc = { after: calc };
          const extra = h('div');
          const fmtWrap = h('div');
          const camGroups = () => [{ group: '', items: [{ key: '', name: 'Genérica / otra cámara' }] }, ...((window.FFCameras && FFCameras.brands) || []).map(b => ({ group: b.name, items: b.cameras.map(x => ({ key: x.id, name: x.name })) }))];
          const fmtGroups = () => {
            const cam = ST.camById(c.cam);
            if (!cam) return ST.CODECS;
            return [{ group: cam.name, items: [...(cam.codecs || []).filter(x => x.bpp), ...(cam.fixed || []).filter(x => x.mbps)] }, ST.CODECS.find(g => g.group === 'Otros')];
          };
          const resGroups = () => {
            const cam = ST.camById(c.cam);
            if (!cam) return ST.RESOLUTIONS;
            const cd = (cam.codecs || []).find(x => x.key === c.fmt);
            const list = (cam.resolutions || []).filter(r => !cd || !cd.res || cd.res.includes(r.key));
            return [{ group: cam.name, items: list }, { group: 'Otra', items: [['custom', 'Personalizada…', 0, 0]] }];
          };
          const drawFmt = () => fmtWrap.replaceChildren(sel('Formato de grabación', c, 'fmt', fmtGroups(), () => { drawExtra(); calc(); }));
          const tb = fText('TB por hora', c, 'tbph', { ...oc, type: 'number', step: '0.01' });
          const drawExtra = () => {
            const cam = ST.camById(c.cam);
            const cd = (cam && ([...(cam.codecs || []), ...(cam.fixed || []).map(x => ({ ...x, fixed: true }))].find(x => x.key === c.fmt))) || ST.codecByKey(c.fmt) || {};
            const manual = !!cd.manual;
            tb.querySelector('input').readOnly = !manual;
            tb.classList.toggle('ro', !manual);
            // frame rates offered by this recording mode (camera library), limited to the selected resolution's max
            const r = cam && (cam.resolutions || []).find(x => x.key === c.res);
            const fpsAll = Array.isArray(cd.fps) ? cd.fps : [];
            const fpsOk = r && r.maxfps ? fpsAll.filter(x => x <= r.maxfps) : fpsAll;
            const fpsList = fpsOk.length ? fpsOk : fpsAll;
            const fpsId = fpsList.length ? 'fps-' + Math.random().toString(36).slice(2, 8) : undefined;
            const fpsDl = fpsId ? h('datalist', { id: fpsId }, fpsList.map(x => h('option', { value: x }))) : null;
            const fpsHint = fpsList.length ? h('div', { class: 'hint' }, `Frame rates comunes de este modo: ${fpsList.join(' · ')}${r && r.maxfps ? ` (máx. ${r.maxfps} fps en esta resolución)` : ''}`) : null;
            extra.replaceChildren(
              ...(cd.manual ? [fText('Códec (texto)', c, 'codec', { ...oc, ph: 'ARRIRAW HDE 4.6K 3:2 OG' })] : []),
              ...(!cd.manual && !cd.mbps && !cd.fixed ? [h('div', { class: 'row' }, sel('Resolución', c, 'res', resGroups(), () => { drawExtra(); calc(); }), fText('Frame rate (fps)', c, 'fps', { ...oc, type: 'number', step: 'any', list: fpsId })), fpsDl, fpsHint].filter(Boolean) : []),
              ...(cd.fixed ? [h('div', { class: 'hint' }, `Bitrate fijo de ${cd.mbps} Mb/s para este modo${fpsList.length ? ` · frame rates: ${fpsList.join(' · ')}` : ''}.`)] : []),
              ...(cd.mbps ? [h('div', { class: 'row3' }, fText('Nombre del códec', c, 'codecName', { ...oc, ph: 'X-OCN ST, H.265…' }), fText('Data rate (Mb/s)', c, 'mbps', { ...oc, type: 'number', step: 'any' }), fText('Frame rate (fps)', c, 'fps', { ...oc, type: 'number', step: 'any' }))] : []),
              ...(!cd.manual && !cd.mbps && !cd.fixed && c.res === 'custom' ? [h('div', { class: 'row' }, fText('Ancho (px)', c, 'w', { ...oc, type: 'number' }), fText('Alto (px)', c, 'h', { ...oc, type: 'number' }))] : []),
              ...(cd.raw ? [h('div', { class: 'row' }, fText('Profundidad de bits', c, 'bits', { ...oc, type: 'number', hint: 'ej. 16, 12' }), fText('Compresión (X:1)', c, 'ratio', { ...oc, type: 'number', step: 'any', hint: 'ej. 5 para 5:1' }))] : []));
          };
          if (c.fps == null) c.fps = 24;
          if (!c.res) c.res = 'uhd';
          drawFmt();
          drawExtra();
          requestAnimationFrame(calc);
          const nameF = fText('Nombre en el documento', c, 'name', oc);
          const camSel = sel('Modelo de cámara', c, 'cam', camGroups(), () => {
            const cam = ST.camById(c.cam);
            if (cam) {
              c.name = /iphone/i.test(cam.name) ? cam.name : `${cam.brand} ${cam.name}`; nameF.querySelector('input').value = c.name;
              const first = (cam.codecs || []).find(x => x.bpp) || (cam.fixed || [])[0];
              if (first) c.fmt = first.key;
              const r = (cam.resolutions || []).find(r => !first || !first.res || first.res.includes(r.key));
              if (r) c.res = r.key;
            }
            drawFmt(); drawExtra(); calc();
          });
          return [h('div', { class: 'row' }, fText('Etiqueta', c, 'label', oc), nameF),
            camSel,
            fmtWrap,
            extra,
            h('div', { class: 'row3' }, fText('Días de rodaje', c, 'days', { ...oc, type: 'number' }), fText('Rodado por día', c, 'hours', { ...oc, hint: 'h:mm' }), tb), res];
        }, () => ({ label: 'Cámara B', name: '', fmt: 'arrirawhde13', res: 'a35-46og', fps: 24, codec: '', days: 30, hours: '1:00', tbph: 0 }), '＋ Añadir cámara / unidad');
        body.append(ref);
        drawRef();
        break;
      }
      case 'colorpipe': {
        body.append(h('div', { class: 'row3' }, fText('Cámara', b, 'camera', { ...o, ph: 'ARRI Alexa 35' }), fText('Señal / log', b, 'signal', { ...o, ph: 'Arri Log-C4' }), fText('Monitoreo (línea superior)', b, 'monitoring', { ...o, ph: 'Rec 709 Dim 100 nits' })),
          fImage('Foto de la cámara (opcional)', b, 'cameraImage', o));
        listEditor(body, b, 'columns', c => {
          const wrap = h('div', { class: 'cp-col-ed' });
          wrap.append(fText('Columna', c, 'title', { ...o, ph: 'On set color · Data management · Dailies · Entrega' }));
          listEditor(wrap, c, 'boxes', x => [
            h('div', { class: 'row' }, fText('Herramienta', x, 'tool', { ...o, ph: 'Pomfort Livegrade', list: 'cpTools' }), fText('Pie de la caja', x, 'caption', { ...o, ph: 'Live Color Tools' })),
            fArea('Datos de color', x, 'specs', { ...o, mono: true, rows: 3, fmt: FMT.INLINE, help: 'Uno por línea:  IDT: ARRI LogC4/AWG4 · Intermediate: ACES 1.3 · ODT: Rec 709 100 dim · Node: CDL + LUT · Grading Mode · Output Colorspace' }),
            h('div', { class: 'row' }, fText('Método', x, 'method', { ...o, ph: 'Color Trace · .PFLA Match · ACES CDL Advanced', list: 'cpMethods' }), fText('Etiqueta superior (opcional)', x, 'tag', { ...o, ph: 'HDR Monitoring' })),
            fArea('Notas / entregables', x, 'notes', { ...o, rows: 2, fmt: FMT.INLINE, help: 'Ej.: Offload + QC + Metadata. Empieza con  -  para lista (- DRP, - AMF, - EDL).' }),
            fImage('Logo de la herramienta (opcional)', x, 'logo', o)],
            () => ({ tag: '', tool: '', logo: '', specs: '', notes: '', method: '', caption: '' }), '＋ Añadir caja en esta columna');
          return [wrap];
        }, () => ({ title: 'Nueva columna', boxes: [{ tag: '', tool: '', logo: '', specs: '', notes: '', method: '', caption: '' }] }), '＋ Añadir columna');
        body.append(fText('Crédito (opcional, abajo a la derecha)', b, 'credit', { ...o, ph: 'Created by: Nombre DIT' }));
        if (!document.getElementById('cpTools')) document.body.append(
          h('datalist', { id: 'cpTools' }, ...['Pomfort Livegrade', 'Pomfort Silverstack', 'Pomfort Silverstack Lab', 'DaVinci Resolve', 'Colorfront', 'Lockit Script', 'FilmBox Pro', 'Netflix', 'Netflix Footage Ingest', 'Content HUB', 'Frame.io', 'Avid Media Composer'].map(v => h('option', { value: v }))),
          h('datalist', { id: 'cpMethods' }, ...['ACES CDL Advanced', 'CDL and LUT', '.PFLA Match', 'Color Trace', 'AMF Trace', 'Lockit Script', 'Footage Ingest'].map(v => h('option', { value: v }))));
        break;
      }
      case 'stages':
        listEditor(body, b, 'columns', c => [fText('Etapa', c, 'title', o), fArea('Elementos', c, 'items', { ...o, rows: 4, fmt: FMT.INLINE, help: 'Uno por línea:  Equipo | detalle' })],
          () => ({ title: 'Nueva etapa', items: '' }), '＋ Añadir etapa');
        body.append(h('div', { class: 'hint' }, 'Consejo: usa este bloque en una sección horizontal. Para diagramas complejos puedes subir una imagen.'));
        break;
      case 'spacer':
        body.append(fText('Altura (pt)', b, 'size', { type: 'number' }));
        break;
      case 'pagebreak':
        body.append(h('div', { class: 'hint' }, 'El contenido siguiente empezará en una página nueva.'));
        break;
    }
  }

  function listEditor(body, obj, key, fields, make, addLabel) {
    obj[key] = obj[key] || [];
    const wrap = h('div');
    const draw = () => {
      wrap.innerHTML = '';
      obj[key].forEach((item, i) => {
        wrap.append(h('div', { class: 'sub-card' }, h('button', { class: 'icon-btn danger rm', title: 'Quitar', onclick: () => { obj[key].splice(i, 1); draw(); changed(); } }, '✕'), ...fields(item)));
      });
      wrap.append(h('button', { class: 'icon-btn', style: 'margin-bottom:8px', onclick: () => { obj[key].push(make()); draw(); changed(); } }, addLabel));
    };
    draw();
    body.append(wrap);
  }

  function renderEditor() {
    const ed = $('#editor');
    const st = ed.scrollTop;
    const keepScroll = renderEditor._last === state.sel;
    renderEditor._last = state.sel;
    ed.innerHTML = '';
    ed.append(mobileNav());
    if (state.sel === 'project') renderProjectEditor(ed);
    else { const s = secById(state.sel); if (s) renderSectionEditor(ed, s); else { state.sel = 'project'; renderProjectEditor(ed); } }
    if (keepScroll) ed.scrollTop = st; else ed.scrollTop = 0;
    if (state.readOnly) [...ed.children].slice(1).forEach(c => { c.inert = true; }); // solo lectura: sin edición (queda la navegación)
  }

  // phone / iPad: previous–next sheet and a shortcut to the preview
  function mobileNav() {
    const ids = ['project', ...P().sections.map(s => s.id)];
    const i = Math.max(0, ids.indexOf(state.sel));
    const s = secById(state.sel);
    const go = d => { const n = ids[i + d]; if (n) select(n); };
    return h('div', { class: 'm-nav' },
      h('button', { title: 'Hoja anterior', disabled: i === 0 ? '' : null, onclick: () => go(-1) }, '‹'),
      h('div', { class: 'm-mid' },
        h('b', {}, s ? (s.title || 'Sin título') : 'Proyecto'),
        h('small', {}, s ? `Hoja ${i} de ${ids.length - 1}${s.hidden ? ' · apagada' : ''}` : 'Datos generales')),
      h('button', { title: 'Hoja siguiente', disabled: i === ids.length - 1 ? '' : null, onclick: () => go(1) }, '›'),
      h('button', { class: 'm-pv', onclick: () => setPane('preview') }, 'Ver PDF'));
  }

  // ================= preview =================
  let renderSeq = 0;
  const staging = h('div', { style: 'position:absolute;left:-99999px;top:0' });
  document.body.append(staging);

  async function renderPreview() {
    const seq = ++renderSeq;
    let pages;
    try { pages = await FFRender.render(P(), staging, { export: false }); }
    catch (e) { if (seq === renderSeq) toast('Vista previa: ' + e.message); return; }
    if (seq !== renderSeq) return;
    const pv = $('#pvPages');
    pv.className = 'pv-pages ' + staging.className;
    pv.style.setProperty('--accent', P().accent || '#37A14F');
    pv.replaceChildren(...pages);
    pages.forEach(pg => pg.addEventListener('click', () => {
      const s = P().sections[Number(pg.dataset.section)];
      if (s && state.sel !== s.id) { state.sel = s.id; renderSidebar(); renderEditor(); highlightPreview(false); }
      if (isNarrow()) setPane('editor');
    }));
    $('#pvInfo').textContent = `${pages.length} páginas · ${P().pageSize === 'a4' ? 'A4' : 'Carta'} · Modo ${P().theme === 'light' ? 'claro' : 'oscuro'}`;
    applyZoom();
    highlightPreview(false);
  }

  function highlightPreview(scroll) {
    const pv = $('#pvPages');
    const idx = P().sections.findIndex(s => s.id === state.sel);
    let first = null;
    [...pv.children].forEach(pg => { const on = Number(pg.dataset.section) === idx; pg.classList.toggle('active', on); if (on && !first) first = pg; });
    if (scroll && first) {
      const sc = $('#pvScroll');
      sc.scrollTo({ top: sc.scrollTop + first.getBoundingClientRect().top - sc.getBoundingClientRect().top - 16, behavior: 'smooth' });
    }
  }

  function applyZoom() {
    const pv = $('#pvPages');
    const maxW = Math.max(612, ...[...pv.children].map(p => p._dims ? p._dims.w : 612));
    let z = state.zoom;
    if (z === 'fit') z = Math.min(1.4, Math.max(0.3, ($('#pvScroll').clientWidth - (isNarrow() ? 28 : 56)) / maxW));
    pv.style.zoom = z;
    $('#zoomVal').textContent = Math.round(z * 100) + '%';
  }

  // ================= commands =================
  function setTitle() {
    native('setTitle', { name: `${P().name || 'Proyecto'} — FilmFlow Workflow` });
  }
  function syncTheme() {
    document.querySelectorAll('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.theme === (P().theme || 'dark')));
  }
  // opts.readOnly: documento del equipo (owner = { name, email }); no se guarda, no entra a la biblioteca
  function loadProject(p, opts = {}) {
    clearTimeout(saveTimer);
    state.readOnly = opts.readOnly ? { owner: opts.owner || {} } : null;
    document.body.classList.toggle('readonly', !!state.readOnly);
    state.project = normalize(p);
    state.dirty = false;
    state.sel = 'project';
    state.collapsed.clear();
    syncTheme(); renderSidebar(); renderEditor(); updateFileLabel(); setTitle();
    renderPreview(); renderRoBanner();
  }
  function renderRoBanner() {
    document.querySelectorAll('.ro-banner').forEach(e => e.remove());
    if (!state.readOnly) return;
    const o = state.readOnly.owner;
    document.body.append(h('div', { class: 'ro-banner' },
      h('span', {}, `Documento de ${o.name || o.email || 'otra persona'} · solo lectura`),
      h('button', { class: 'tb-btn primary', onclick: duplicateReadOnly }, 'Duplicar en mis proyectos'),
      h('button', { class: 'tb-btn', onclick: closeReadOnly }, 'Cerrar')));
  }
  // abre el último proyecto propio (o uno nuevo si no hay ninguno)
  async function openLastOwn() {
    let list = [];
    try { list = await native('libList') || []; } catch (e) { }
    // biblioteca vacía: proyecto nuevo en pantalla, sin guardar (se guarda con la primera edición)
    if (!list.length) { loadProject(await newFromBase()); return; }
    let last = null;
    try { last = await native('libLast'); } catch (e) { }
    const id = list.some(m => m.id === last) ? last : [...list].sort((a, b) => String(b.modified).localeCompare(String(a.modified)))[0].id;
    if (!(await openFromLibrary(id))) loadProject(await newFromBase());
  }
  async function closeReadOnly() { if (state.readOnly) await openLastOwn(); }
  async function duplicateReadOnly() {
    if (!state.readOnly) return;
    try {
      const c = JSON.parse(JSON.stringify(P()));
      c.id = uid() + uid();
      c.updatedAt = new Date().toISOString();
      await native('libSave', { id: c.id, json: JSON.stringify(c), meta: projectMeta(c) });
      loadProject(c);
      native('libSetLast', { id: c.id });
      if (sync) sync.kick(5000);
      toast('Copia guardada en Mis proyectos');
    } catch (e) { toast('No se pudo duplicar: ' + e); }
  }
  async function openFromLibrary(id) {
    if (state.dirty) await saveToLibrary();
    const json = await native('libLoad', { id });
    if (!json) { toast('No se encontró el proyecto'); return false; }
    loadProject(JSON.parse(json));
    // marks as last opened; only touches the pointer so it never rewrites content a sync just replaced
    native('libSetLast', { id: P().id });
    return true;
  }
  async function newFromBase() {
    const base = await native('loadBaseTemplate');
    let p = null;
    try { p = base ? JSON.parse(base) : null; } catch (e) { }
    p = p || defaultProject();
    p.id = uid() + uid();
    p.date = new Date().toISOString().slice(0, 10);
    return p;
  }
  async function importJSON(json) {
    let p;
    try { p = normalize(JSON.parse(json)); } catch (e) { alert('El archivo no es un proyecto válido de FilmFlow Workflow.'); return; }
    const list = await native('libList') || [];
    const existing = list.find(m => m.id === p.id);
    if (existing && !(isWeb || confirm(`“${existing.name}” ya está en Mis proyectos.\n\nAceptar: reemplazarlo con este archivo.\nCancelar: importarlo como copia.`))) p.id = uid() + uid();
    if (!p.updatedAt) p.updatedAt = new Date().toISOString();
    if (state.dirty) await saveToLibrary();
    loadProject(p);
    await saveToLibrary();
    toast(`Importado a Mis proyectos: ${p.name || 'Proyecto'}`);
  }

  // ================= traer hoja de otro documento =================
  function cloneSection(s) {
    const c = JSON.parse(JSON.stringify(s));
    c.id = uid();
    (c.blocks || []).forEach(b => b.id = uid());
    return c;
  }

  // mode 'replace' swaps `target` for a copy; mode 'add' inserts the copy after the selected section
  async function pickSheetFrom(mode, target) {
    if (state.readOnly) { toast('Documento de solo lectura: duplícalo en tus proyectos para editarlo'); return; }
    const replace = mode === 'replace';
    const ov = h('div', { class: 'lib-ov' });
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    const search = h('input', { type: 'text', placeholder: 'Buscar documento por nombre, código, productora o versión…' });
    const docsCol = h('div', { class: 'sp-col sp-docs' });
    const sheetsCol = h('div', { class: 'sp-col sp-sheets' }, h('div', { class: 'lib-empty' }, 'Elige un documento.'));
    const go = h('button', { class: 'tb-btn primary', disabled: true }, replace ? 'Reemplazar hoja' : 'Añadir hoja');
    const label = m => [m.name || 'Sin nombre', m.docTitle || 'Workflow', m.version].filter(Boolean).join(' · ');
    const pid = P().id; // the project this overlay was opened for
    let docs = [], curDoc = null, src = null, srcProject = null, loadSeq = 0;

    const sheetName = s => s.kind === 'cover' ? 'Portada' : (s.title || 'Sin título');
    function drawDocs() {
      const q = search.value.trim().toLowerCase();
      docsCol.innerHTML = '';
      const items = docs.filter(m => [m.name, m.code, m.client, m.version, m.docTitle].join(' ').toLowerCase().includes(q));
      if (!docs.length) { docsCol.append(h('div', { class: 'lib-empty' }, 'No hay otros documentos en Mis proyectos.')); return; }
      if (!items.length) { docsCol.append(h('div', { class: 'lib-empty' }, 'Ningún documento coincide con la búsqueda.')); return; }
      items.forEach(m => docsCol.append(h('button', { class: `sp-row ${curDoc === m.id ? 'on' : ''}`, onclick: () => openDoc(m) },
        h('b', {}, label(m)), h('span', {}, m.client || 'Sin productora'))));
    }
    async function openDoc(m) {
      curDoc = m.id; src = null; srcProject = null; go.disabled = true; drawDocs();
      const seq = ++loadSeq;
      sheetsCol.innerHTML = ''; sheetsCol.append(h('div', { class: 'lib-empty' }, 'Cargando…'));
      let p = null;
      try { const raw = await native('libLoad', { id: m.id }); const o = raw ? JSON.parse(raw) : null; p = o && Array.isArray(o.sections) ? normalize(o) : null; } catch (e) { p = null; }
      if (seq !== loadSeq) return;
      sheetsCol.innerHTML = '';
      if (!p || !p.sections.length) { toast('No se pudo leer ese documento'); sheetsCol.append(h('div', { class: 'lib-empty' }, 'No se pudo leer ese documento.')); return; }
      srcProject = p;
      let n = 0;
      p.sections.forEach(s => {
        const num = s.kind === 'content' && !s.hidden && s.numbered !== false ? String(++n).padStart(2, '0') : '';
        const row = h('button', { class: `sp-row sp-sheet ${s.hidden ? 'hid' : ''}` },
          h('span', { class: 'n' }, num), h('span', { class: 'k' }, KIND_ICON[s.kind] || '¶'), h('span', { class: 't' }, sheetName(s)),
          s.orientation === 'landscape' ? h('span', { class: 'o', title: 'Horizontal' }, '▭') : null);
        row.onclick = () => { src = s; sheetsCol.querySelectorAll('.sp-row').forEach(r => r.classList.remove('on')); row.classList.add('on'); go.disabled = false; };
        row.ondblclick = () => apply();
        sheetsCol.append(row);
      });
    }
    function apply() {
      if (!src) return;
      const from = [srcProject.name, srcProject.version].filter(Boolean).join(' ') || 'otro documento';
      if (P().id !== pid) { close(); toast('El proyecto cambió mientras elegías la hoja; no se copió nada.'); return; }
      const copy = cloneSection(src);
      if (replace) {
        const idx = P().sections.findIndex(x => x.id === target.id);
        if (idx < 0) { close(); toast(`“${sheetName(target)}” ya no está en el proyecto; no se copió nada.`); return; }
        if (!confirm(`¿Reemplazar “${sheetName(target)}” con “${sheetName(src)}” de ${from}?\n\nLa hoja actual se perderá.`)) return;
        P().sections.splice(idx, 1, copy);
      } else {
        const i = P().sections.findIndex(x => x.id === state.sel);
        P().sections.splice(i >= 0 ? i + 1 : P().sections.length, 0, copy);
      }
      close();
      changed(true); select(copy.id);
      toast(`Hoja copiada de ${from}`);
    }
    go.onclick = apply;
    search.oninput = drawDocs;
    ov.onclick = e => { if (e.target === ov) close(); };
    document.addEventListener('keydown', onKey);
    ov.append(h('div', { class: 'lib sheet-pick' },
      h('div', { class: 'lib-h' },
        h('div', {}, h('h2', {}, replace ? 'Reemplazar con hoja de otro documento' : 'Añadir hoja de otro documento'),
          h('div', { class: 'hint' }, replace ? `“${sheetName(target)}” quedará igual a la hoja que elijas (copia exacta).` : 'Se añade una copia exacta después de la hoja seleccionada.')),
        h('button', { class: 'icon-btn', title: 'Cerrar', onclick: close }, '✕')),
      h('div', { class: 'lib-bar' }, search),
      h('div', { class: 'sp-body' }, docsCol, sheetsCol),
      h('div', { class: 'sp-foot' }, h('button', { class: 'icon-btn', onclick: close }, 'Cancelar'), go)));
    document.body.append(ov);
    search.focus();
    try { docs = (await native('libList') || []).filter(m => m.id !== pid).sort((a, b) => String(b.modified).localeCompare(String(a.modified))); } catch (e) { docs = []; }
    drawDocs();
  }

  // ================= library (Mis proyectos) =================
  // folders: productora › proyecto › documento (each document lists its versions)
  const libPath = [];
  const keyOf = v => (v || '').trim().toLowerCase();
  const verNum = v => { const m = String(v || '').match(/\d+(\.\d+)?/); return m ? parseFloat(m[0]) : 0; };
  function nextVersion(v) {
    const m = String(v || '').match(/^(.*?)(\d+)(\D*)$/);
    return m ? m[1] + (Number(m[2]) + 1) + m[3] : (v ? v + ' 2' : 'V2');
  }
  function groupBy(items, key, label) {
    const g = new Map();
    items.forEach(m => { const k = keyOf(key(m)); if (!g.has(k)) g.set(k, { key: k, label: label(m), items: [] }); g.get(k).items.push(m); });
    return [...g.values()].map(x => ({ ...x, modified: x.items.reduce((a, m) => String(m.modified) > a ? String(m.modified) : a, '') }))
      .sort((a, b) => b.modified.localeCompare(a.modified));
  }

  const isAdmin = () => !!(me && me.email && window.FFConfig && String(me.email).toLowerCase() === String(FFConfig.ADMIN_EMAIL || '').toLowerCase());
  async function openTeam() {
    if (!isAdmin() || !window.FFTeam || !window.FFDrive || !window.FFAuth) return;
    let ok = false;
    try { ok = await FFAuth.ensureScope('https://www.googleapis.com/auth/drive.readonly'); } catch (e) { ok = false; }
    if (!ok) { toast('Sin el permiso de lectura de Drive no se puede ver al equipo.'); return; }
    document.querySelector('.lib-ov:not(.team-ov)')?.remove();
    FFTeam.open({
      drive: FFDrive.create(FFAuth.transport),
      notify: m => toast(m),
      onOpen: (json, owner) => {
        let p; try { p = JSON.parse(json); } catch (e) { toast('El documento no es válido.'); return; }
        loadProject(p, { readOnly: true, owner });
      },
    });
  }

  async function openLibrary() {
    if (state.dirty) await saveToLibrary();
    const ov = h('div', { class: 'lib-ov' });
    const close = () => ov.remove();
    const search = h('input', { type: 'text', placeholder: 'Buscar por nombre, código, productora o versión…' });
    const crumbs = h('div', { class: 'lib-crumbs' });
    const grid = h('div', { class: 'lib-grid' });
    const fmtDate = d => { try { return new Date(d).toLocaleString('es-CO', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }); } catch (e) { return ''; } };
    const fmtDay = d => { try { return new Date(d).toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: 'numeric' }); } catch (e) { return ''; } };
    let list = [];
    const reload = async () => { list = await native('libList') || []; draw(); };
    const client = m => (m.client || '').trim() || 'Sin productora';
    const projName = m => (m.name || '').trim() || 'Sin nombre';
    const docName = m => (m.docTitle || '').trim() || 'Workflow';

    function card(m) {
      const cur = P() && !state.readOnly && P().id === m.id;
      return h('div', { class: `lib-card ${cur ? 'cur' : ''}` },
        h('div', { class: `lib-cover ${m.theme === 'light' ? 'light' : 'dark'}`, style: `--acc:${m.accent}`, onclick: async () => { if (await openFromLibrary(m.id)) close(); } },
          h('div', { class: 'lc-ver' }, m.version || 'Sin versión'),
          h('div', { class: 'lc-k' }, docName(m)), h('div', { class: 'lc-n' }, projName(m)), h('div', { class: 'lc-c' }, m.client || ''), h('div', { class: 'lc-code' }, m.code || '')),
        h('div', { class: 'lib-info' },
          h('div', { class: 'li-t' }, `${docName(m)} ${m.version || ''}`.trim(), cur ? h('span', { class: 'li-cur' }, 'Abierto') : null),
          h('div', { class: 'li-s' }, `${m.date ? 'Fecha ' + fmtDay(m.date + 'T12:00') + ' · ' : ''}${m.active ?? m.sections}/${m.sections} hojas`),
          h('div', { class: 'li-s' }, `Editado ${fmtDate(m.modified)}`),
          h('div', { class: 'li-a' },
            h('button', { class: 'icon-btn', onclick: async () => { if (await openFromLibrary(m.id)) close(); } }, 'Abrir'),
            h('button', { class: 'icon-btn', title: 'Crear la siguiente versión de este documento (copia con la versión aumentada)', onclick: async () => {
              const json = await native('libLoad', { id: m.id }); if (!json) return;
              const c = JSON.parse(json); c.id = uid() + uid();
              const siblings = list.filter(x => keyOf(client(x)) === keyOf(client(m)) && keyOf(projName(x)) === keyOf(projName(m)) && keyOf(docName(x)) === keyOf(docName(m)));
              const top = siblings.reduce((a, x) => verNum(x.version) > verNum(a.version) ? x : a, m);
              c.version = nextVersion(top.version || m.version);
              c.date = new Date().toISOString().slice(0, 10);
              c.updatedAt = new Date().toISOString();
              await native('libSave', { id: c.id, json: JSON.stringify(c), meta: projectMeta(c) });
              if (P() && !state.readOnly) await native('libSave', { id: P().id, json: JSON.stringify(P()), meta: projectMeta(P()) });
              await reload(); toast(`Versión ${c.version} creada`);
            } }, 'Nueva versión'),
            h('button', { class: 'icon-btn', title: 'Crear una copia como proyecto aparte', onclick: async () => {
              const json = await native('libLoad', { id: m.id }); if (!json) return;
              const c = JSON.parse(json); c.id = uid() + uid(); c.name = (c.name || 'Proyecto') + ' (copia)'; c.updatedAt = new Date().toISOString();
              await native('libSave', { id: c.id, json: JSON.stringify(c), meta: projectMeta(c) });
              if (P() && !state.readOnly) await native('libSave', { id: P().id, json: JSON.stringify(P()), meta: projectMeta(P()) });
              await reload(); toast('Copia creada');
            } }, 'Duplicar'),
            h('button', { class: 'icon-btn', title: 'Guardar una copia como archivo .ffworkflow', onclick: async () => {
              const json = await native('libLoad', { id: m.id }); if (!json) return;
              const r = await native('exportFile', { json, name: syncName(JSON.parse(json)) }); if (r) toast(`Archivo listo: ${r}`);
            } }, 'Exportar archivo'),
            h('button', { class: 'icon-btn danger', onclick: async () => {
              if (!confirm(`¿Eliminar “${projName(m)} ${m.version || ''}” de Mis proyectos? Se moverá a la Papelera.`)) return;
              await native('libDelete', { id: m.id });
              if (sync) sync.noteDeleted(m.id);
              list = list.filter(x => x.id !== m.id); draw();
              if (cur) { const next = [...list].sort((a, b) => String(b.modified).localeCompare(String(a.modified)))[0]; if (next) await openFromLibrary(next.id); else loadProject(await newFromBase()); }
            } }, 'Eliminar'))));
    }

    function folder(g, kind, sub, onOpen) {
      const hasCur = P() && !state.readOnly && g.items.some(m => m.id === P().id);
      return h('div', { class: `lib-folder ${kind} ${hasCur ? 'cur' : ''}`, onclick: onOpen },
        h('div', { class: 'lf-ic' }, h('i'), h('b', {}, g.items.length)),
        h('div', { class: 'lf-t' }, g.label, hasCur ? h('span', { class: 'li-cur' }, 'Abierto') : null),
        h('div', { class: 'lf-s' }, sub),
        h('div', { class: 'lf-s' }, `Editado ${fmtDay(g.modified)}`));
    }

    function draw() {
      const q = search.value.trim().toLowerCase();
      grid.innerHTML = ''; crumbs.innerHTML = '';
      grid.classList.remove('docs');
      if (!list.length) { grid.append(h('div', { class: 'lib-empty' }, 'Aún no hay proyectos guardados.')); return; }

      if (q) {
        crumbs.append(h('span', {}, 'Resultados de búsqueda'));
        const items = list.filter(m => [m.name, m.code, m.client, m.version, m.docTitle].join(' ').toLowerCase().includes(q))
          .sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
        if (!items.length) grid.append(h('div', { class: 'lib-empty' }, 'Ningún documento coincide con la búsqueda.'));
        items.forEach(m => grid.append(card(m)));
        return;
      }

      // walk the saved path; drop levels that no longer exist
      const prods = groupBy(list, client, client);
      const prod = libPath[0] != null && prods.find(g => g.key === libPath[0]);
      if (!prod) libPath.length = 0;
      const projs = prod ? groupBy(prod.items, projName, projName) : [];
      const proj = prod && libPath[1] != null && projs.find(g => g.key === libPath[1]);
      if (prod && !proj) libPath.length = 1;

      const crumb = (label, depth) => h('button', { class: 'lc-crumb', onclick: () => { libPath.length = depth; draw(); } }, label);
      crumbs.append(prod ? crumb('Productoras', 0) : h('span', {}, 'Productoras'));
      if (prod) crumbs.append(h('i', {}, '›'), proj ? crumb(prod.label, 1) : h('span', {}, prod.label));
      if (proj) crumbs.append(h('i', {}, '›'), h('span', {}, proj.label));

      if (!prod) {
        prods.forEach(g => {
          const n = new Set(g.items.map(m => keyOf(projName(m)))).size;
          grid.append(folder(g, 'prod', `${n} ${n === 1 ? 'proyecto' : 'proyectos'} · ${g.items.length} ${g.items.length === 1 ? 'documento' : 'documentos'}`, () => { libPath[0] = g.key; draw(); }));
        });
      } else if (!proj) {
        projs.forEach(g => {
          const docs = groupBy(g.items, docName, docName);
          const code = g.items.find(m => m.code)?.code;
          grid.append(folder(g, 'proj', `${code ? code + ' · ' : ''}${docs.map(d => d.label).join(', ')} · ${g.items.length} ${g.items.length === 1 ? 'versión' : 'versiones'}`, () => { libPath[1] = g.key; draw(); }));
        });
      } else {
        grid.classList.add('docs');
        groupBy(proj.items, docName, docName).forEach(d => {
          const vers = [...d.items].sort((a, b) => verNum(b.version) - verNum(a.version) || String(b.modified).localeCompare(String(a.modified)));
          grid.append(h('div', { class: 'lib-doc-h' }, h('b', {}, d.label), h('span', {}, `${vers.length} ${vers.length === 1 ? 'versión' : 'versiones'}`)));
          const row = h('div', { class: 'lib-doc-row' });
          vers.forEach(m => row.append(card(m)));
          grid.append(row);
        });
      }
    }

    search.oninput = draw;
    ov.append(h('div', { class: 'lib' },
      h('div', { class: 'lib-h' }, h('div', {}, h('h2', {}, 'Mis proyectos'), h('div', { class: 'hint' }, isWeb ? 'Se guardan en este dispositivo y se sincronizan con tu Google Drive (carpeta FilmFlow Workflow).' : 'Organizados por productora › proyecto › documento. Se ordenan solos según los datos de cada proyecto (Productora, Nombre, Tipo de documento y Versión).')),
        h('button', { class: 'icon-btn', onclick: close, title: 'Cerrar' }, '✕')),
      h('div', { class: 'lib-bar' }, search,
        isAdmin() ? h('button', { class: 'tb-btn', title: 'Documentos de tu equipo (solo lectura)', onclick: openTeam }, h('span', {}, '☰'), 'Equipo') : null,
        h('button', { class: 'tb-btn', onclick: async () => { close(); await commands.open(); } }, h('span', {}, '⇪'), 'Importar archivo…'),
        h('button', { class: 'tb-btn primary', onclick: async () => { close(); await commands.new(); } }, h('span', {}, '＋'), 'Nuevo proyecto')),
      crumbs,
      grid));
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
    document.body.append(ov);
    await reload();
    search.focus();
  }

  // ================= migración única desde iCloud Drive (solo Mac) =================
  async function migrateFromICloud() {
    if (!hasNative) return;
    try {
      if (await native('kvGet', { key: 'migration.icloud' })) return;
      const r = await native('icloudImportList') || {};
      const list = r.items || [], pending = r.pending || 0;
      if (pending) toast(`${pending} ${pending === 1 ? 'proyecto' : 'proyectos'} de iCloud todavía se ${pending === 1 ? 'está' : 'están'} descargando; se ofrecerán la próxima vez que abras la app`);
      if (!list.length) return;
      const n = list.length;
      let done = true;
      if (confirm(`¿Traer ${n} ${n === 1 ? 'proyecto' : 'proyectos'} de tu copia en iCloud Drive?`)) {
        const got = await native('icloudImport', { ids: list.map(m => m.id) });
        if (got) toast(`${got} ${got === 1 ? 'proyecto traído' : 'proyectos traídos'} desde iCloud`);
        if (got < n) done = false;
      }
      if (pending) done = false;
      if (done) await native('kvSet', { key: 'migration.icloud', value: 'done' });
    } catch (e) { }
  }

  const commands = {
    library: openLibrary,
    async new() {
      if (state.dirty) await saveToLibrary();
      loadProject(await newFromBase());
      await saveToLibrary();
      toast('Nuevo proyecto creado en Mis proyectos');
    },
    async open() {
      const r = await native('open');
      if (r) await importJSON(r.json);
    },
    async save() {
      if (state.readOnly) { toast('Documento de solo lectura: duplícalo en tus proyectos para guardarlo'); return; }
      await saveToLibrary();
      toast('Guardado en Mis proyectos');
    },
    async saveAs() {
      if (state.dirty) P().updatedAt = new Date().toISOString();
      const r = await native('exportFile', { json: JSON.stringify(P()), name: isWeb ? syncName(P()) : fileBase() });
      if (r) toast(`Archivo guardado: ${r}`);
      if (isWeb && state.dirty) saveToLibrary();
    },
    async export() {
      const done = busy('Generando PDF…');
      try {
        const path = await native('exportPDF', { json: JSON.stringify(P()), name: fileBase() });
        done();
        if (path === 'print') return;
        if (path) toast('PDF exportado', [{ label: 'Abrir', fn: () => native('openPath', { path }) }, { label: 'Mostrar en Finder', fn: () => native('revealPath', { path }) }]);
      } catch (e) { done(); alert('Error al exportar: ' + e); }
    }
  };
  window.menuCommand = c => commands[c] && commands[c]();
  window.loadProjectFromNative = (json) => importJSON(json);
  // llegó una versión más nueva del proyecto (sincronización)
  window.onExternalUpdate = async (id) => {
    if (!P() || state.readOnly || P().id !== id || state.dirty) return;
    const json = await native('libLoad', { id });
    if (!json) return;
    const sel = state.sel;
    loadProject(JSON.parse(json));
    if (secById(sel)) select(sel);
    toast('Proyecto actualizado con cambios de otro dispositivo');
  };
  window.addEventListener('beforeunload', () => { if (!locked && state.dirty) saveToLibrary(); });
  // Gancho para el cierre de sesión (account.js): vaciar el guardado pendiente y bloquear nuevos guardados.
  window.FFApp = {
    flush: async () => { clearTimeout(saveTimer); if (saving) await saving; if (state.dirty) await saveToLibrary(); },
    lock: (on) => { locked = !!on; if (locked) { clearTimeout(saveTimer); clearTimeout(renderTimer); state.dirty = false; } },
  };

  // ================= wire up =================
  if (isWeb) document.body.classList.add('is-web');

  function startSync(who) {
    if (!(window.FFSync && window.FFDrive && window.FFAuth && window.FFConfig)) return;
    sync = FFSync.create({
      native, drive: FFDrive.create(FFAuth.transport),
      identity: who.email, adminEmail: FFConfig.ADMIN_EMAIL, folderName: FFConfig.FOLDER,
      nameOf: syncName, metaOf: projectMeta, uid: () => uid() + uid(),
      editing: () => ({ id: P() && !state.readOnly ? P().id : null, dirty: state.dirty }),
      onStatus: s => window.FFAccount && FFAccount.setSyncState(s),
      onRemoteUpdate: id => window.onExternalUpdate(id),
    });
    if (window.FFAccount) FFAccount.attachSync(sync);
    sync.start();
  }
  document.querySelectorAll('[data-cmd]').forEach(b => b.onclick = () => commands[b.dataset.cmd]());
  document.querySelectorAll('#themeSeg button').forEach(b => b.onclick = () => { if (state.readOnly) return; P().theme = b.dataset.theme; syncTheme(); if (state.sel === 'project') renderEditor(); changed(); });
  $('#projItem').onclick = () => select('project');
  document.querySelectorAll('#tabbar button').forEach(b => b.onclick = () => setPane(b.dataset.pane));
  setPane('editor');
  document.querySelectorAll('.pv-zoom button').forEach(b => b.onclick = () => {
    const cur = parseFloat($('#pvPages').style.zoom) || 1;
    state.zoom = b.dataset.z === 'fit' ? 'fit' : Math.min(2, Math.max(0.25, cur + (b.dataset.z === '+' ? 0.1 : -0.1)));
    applyZoom();
  });
  window.addEventListener('resize', () => state.zoom === 'fit' && applyZoom());

  // add-section popover
  const pop = $('#pop');
  $('#addSecBtn').onclick = (e) => {
    e.stopPropagation();
    if (state.readOnly) return;
    pop.innerHTML = '';
    const groups = [...new Set(PRESETS.map(p => p.group))];
    groups.forEach(g => {
      pop.append(h('div', { class: 'pg' }, g));
      PRESETS.filter(p => p.group === g).forEach(p => pop.append(h('button', {
        onclick: () => {
          const s = p.make();
          const i = P().sections.findIndex(x => x.id === state.sel);
          P().sections.splice(i >= 0 ? i + 1 : P().sections.length, 0, s);
          pop.classList.remove('open');
          changed(true); select(s.id);
        }
      }, h('i', {}, p.icon), p.name)));
    });
    pop.append(h('div', { class: 'pg' }, 'Otro documento'),
      h('button', { onclick: () => { pop.classList.remove('open'); pickSheetFrom('add'); } }, h('i', {}, '⇆'), 'Desde otro documento…'));
    const r = e.currentTarget.getBoundingClientRect();
    pop.style.left = r.left + 'px';
    pop.style.bottom = (window.innerHeight - r.top + 8) + 'px';
    pop.style.top = 'auto';
    pop.classList.add('open');
  };
  document.addEventListener('click', e => { if (!pop.contains(e.target)) pop.classList.remove('open'); });

  // brand mark in toolbar
  document.querySelector('.tb-logo').innerHTML = '<img src="brand-icon.png" alt="FilmFlow">';

  // boot
  (async () => {
    // login with Google (web: Google Identity Services; Mac: native sheet)
    const who = window.FFAccount ? await window.FFAccount.gate() : null;
    me = who;
    if (who) await migrateFromICloud(); // antes de leer la biblioteca; lo importado sube a Drive en la primera sincronización
    let list = [];
    try { list = await native('libList') || []; } catch (e) { }
    if (!list.length) {
      // first run with the library: bring over the previous autosave (datos reales: se guardan)
      let p = null;
      try { const a = await native('loadAutosave'); p = a ? JSON.parse(a) : null; } catch (e) { }
      if (p) { loadProject(p); await saveToLibrary(); }
      else loadProject(await newFromBase()); // en blanco: no se guarda ni se sube hasta la primera edición
    } else await openLastOwn();
    if (who) startSync(who);
  })();
})();
