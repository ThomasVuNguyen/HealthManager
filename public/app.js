/* ============================================
   healthmanager — app.js
   vanilla JS, no framework, no build step
   ============================================ */

(() => {
  'use strict';

  const ACCENTS = ['rgb(255,199,0)', 'rgb(0,255,26)', 'rgb(0,119,255)'];
  const VENDOR = '/vendor';

  // ---- state ----
  let currentUser = null;
  let people = [];
  let allFiles = [];
  let selectedPersonId = null;
  let searchQuery = '';
  let sortMode = 'date';
  try { sortMode = localStorage.getItem('hm.sort') || 'date'; } catch {}
  let authMode = 'login';
  let editingPersonId = null;

  const $ = (id) => document.getElementById(id);
  const el = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? node.style.setProperty(sk, sv) : (node.style[sk] = sv);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined) node.append(c);
    return node;
  };

  // ---- helpers ----
  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' b';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' kb';
    return (bytes / (1024 * 1024)).toFixed(1) + ' mb';
  }
  function parseDate(s) {
    // D1 stores "YYYY-MM-DD HH:MM:SS" in UTC.
    return new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
  }
  /** Formats a record date (YYYY-MM-DD) without timezone shifts. */
  function formatDay(d, opts = { month: 'short', day: 'numeric', year: 'numeric' }) {
    const [y, m, day] = d.split('-').map(Number);
    return new Date(y, m - 1, day).toLocaleDateString('en-US', opts).toLowerCase();
  }
  function formatDate(s) {
    return parseDate(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).toLowerCase();
  }
  function extOf(name) {
    const i = name.lastIndexOf('.');
    return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
  }
  function fileUrl(f, download) {
    return `/api/files/${f.id}/download${download ? '?download=1' : ''}`;
  }
  function accentFor(personId) {
    const i = people.findIndex((p) => p.id === personId);
    return ACCENTS[(i < 0 ? 0 : i) % ACCENTS.length];
  }

  const KIND_COLORS = {
    pdf: 'rgb(255,99,71)', image: 'rgb(0,119,255)', table: 'rgb(0,255,26)', docx: 'rgb(110,160,255)',
    markdown: 'rgb(255,199,0)', json: 'rgb(255,199,0)', text: 'rgba(255,255,255,0.6)', audio: 'rgb(200,120,255)', video: 'rgb(200,120,255)',
  };

  /** Which viewer renders a file. */
  function kindOf(f) {
    const ct = (f.content_type || '').toLowerCase();
    const ext = extOf(f.filename);
    if (ct === 'application/pdf' || ext === 'pdf') return 'pdf';
    if (['xlsx', 'xls', 'xlsm', 'ods'].includes(ext) || ct.includes('spreadsheetml') || ct === 'application/vnd.ms-excel' || ct.includes('opendocument.spreadsheet')) return 'sheet';
    if (['csv', 'tsv'].includes(ext) || ct === 'text/csv' || ct === 'text/tab-separated-values') return 'table';
    if (ext === 'docx' || ct.includes('wordprocessingml')) return 'docx';
    if (ct.startsWith('image/') && ext !== 'svg' && ct !== 'image/svg+xml') return 'image';
    if (ct.startsWith('video/')) return 'video';
    if (ct.startsWith('audio/')) return 'audio';
    if (['md', 'markdown'].includes(ext) || ct === 'text/markdown') return 'markdown';
    if (ext === 'json' || ct === 'application/json') return 'json';
    if (ct.startsWith('text/') || ['txt', 'log', 'xml', 'html', 'htm', 'ics', 'yaml', 'yml', 'svg', 'rtf'].includes(ext) || ct === 'application/xml') return 'text';
    return 'other';
  }
  function badgeColor(f) {
    const k = kindOf(f);
    return KIND_COLORS[k === 'sheet' ? 'table' : k] || 'rgba(255,255,255,0.45)';
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    if (res.status === 401) { showAuth(); throw new Error('not authenticated'); }
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((data && data.error) || `http ${res.status}`);
    return data;
  }
  const jsonOpts = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const scriptCache = new Map();
  function loadScript(src) {
    if (!scriptCache.has(src)) {
      scriptCache.set(src, new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = () => { scriptCache.delete(src); reject(new Error('failed to load ' + src)); };
        document.head.appendChild(s);
      }));
    }
    return scriptCache.get(src);
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      if (btn) { const t = btn.textContent; btn.textContent = 'copied'; setTimeout(() => (btn.textContent = t), 1200); }
    } catch { prompt('copy:', text); }
  }

  // ============================================
  // auth
  // ============================================
  function showAuth() {
    closeViewer(true);
    $('authScreen').style.display = '';
    $('appHeader').style.display = 'none';
    $('appMain').style.display = 'none';
  }
  function showApp() {
    $('authScreen').style.display = 'none';
    $('appHeader').style.display = '';
    $('appMain').style.display = '';
    $('userEmail').textContent = currentUser.email;
  }
  function setAuthMode(mode) {
    authMode = mode;
    $('authSubmit').textContent = mode;
    $('authError').textContent = '';
    $('loginTab').classList.toggle('active', mode === 'login');
    $('registerTab').classList.toggle('active', mode === 'register');
    $('authPassword').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  }
  $('loginTab').addEventListener('click', () => setAuthMode('login'));
  $('registerTab').addEventListener('click', () => setAuthMode('register'));

  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('authError').textContent = '';
    $('authSubmit').disabled = true;
    $('authSubmit').textContent = '...';
    try {
      const res = await fetch(`/api/auth/${authMode}`, jsonOpts('POST', { email: $('authEmail').value.trim(), password: $('authPassword').value }));
      const data = await res.json();
      if (!res.ok) { $('authError').textContent = data.error || 'something went wrong.'; return; }
      currentUser = data.user;
      showApp();
      await refresh();
      openFromUrl();
    } catch {
      $('authError').textContent = 'network error. try again.';
    } finally {
      $('authSubmit').disabled = false;
      $('authSubmit').textContent = authMode;
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await fetch('/api/auth/logout', { method: 'POST' });
    currentUser = null; people = []; allFiles = []; selectedPersonId = null;
    showAuth();
  });

  // ============================================
  // data
  // ============================================
  async function refresh() {
    const [p, f] = await Promise.all([api('/api/people'), api('/api/files?limit=1000')]);
    people = p;
    allFiles = f.files;
    if (selectedPersonId && !people.some((x) => x.id === selectedPersonId)) selectedPersonId = null;
    render();
  }

  function visibleFiles() {
    const q = searchQuery.trim().toLowerCase();
    const files = allFiles.filter((f) =>
      (!selectedPersonId || f.person_id === selectedPersonId) &&
      (!q || f.filename.toLowerCase().includes(q) || (f.notes || '').toLowerCase().includes(q) || (f.person_name || '').toLowerCase().includes(q))
    );
    const byName = (a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true });
    if (sortMode === 'date' || sortMode === 'date_oldest') {
      // Dated files by test date; files without one go last.
      const dir = sortMode === 'date' ? -1 : 1;
      files.sort((a, b) => {
        if (!a.record_date || !b.record_date) return (a.record_date ? 0 : 1) - (b.record_date ? 0 : 1) || b.created_at.localeCompare(a.created_at);
        return dir * a.record_date.localeCompare(b.record_date) || byName(a, b);
      });
    } else if (sortMode === 'name') files.sort(byName);
    else files.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return files;
  }

  // ============================================
  // rendering
  // ============================================
  function renderChips() {
    const chips = $('personChips');
    chips.replaceChildren();
    const chip = (label, id, n) => el('button', {
      class: 'chip' + (selectedPersonId === id ? ' active' : ''), type: 'button',
      onclick: () => { selectedPersonId = id; render(); },
    }, label, el('span', { class: 'n' }, String(n)));
    chips.append(chip('all', null, allFiles.length));
    people.forEach((p) => chips.append(chip(p.name.toLowerCase(), p.id, p.file_count ?? allFiles.filter((f) => f.person_id === p.id).length)));
  }

  function renderPersonBar() {
    const p = people.find((x) => x.id === selectedPersonId);
    $('personBar').classList.toggle('visible', !!p);
    $('uploadZone').classList.toggle('visible', !!p);
    $('uploadOpts').classList.toggle('visible', !!p);
    if (!p) return;
    $('personBarName').textContent = p.name.toLowerCase();
    $('personBarNotes').textContent = p.notes || '';
  }

  // ---- pdf thumbnails: first page, rendered in the browser when the card scrolls into view ----
  const pdfThumbCache = new Map(); // file id -> object URL of a rendered first page
  const pdfThumbQueue = [];
  let pdfThumbActive = 0;

  const pdfThumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      pdfThumbObserver.unobserve(entry.target);
      pdfThumbQueue.push(entry.target);
    }
    pumpPdfThumbs();
  }, { rootMargin: '400px 0px' });

  function pumpPdfThumbs() {
    while (pdfThumbActive < 2 && pdfThumbQueue.length) {
      const thumb = pdfThumbQueue.shift();
      if (!thumb.isConnected) continue;
      pdfThumbActive++;
      renderPdfThumb(thumb)
        .catch((err) => console.warn('pdf thumbnail failed', err))
        .finally(() => { pdfThumbActive--; pumpPdfThumbs(); });
    }
  }

  async function renderPdfThumb(thumb) {
    const id = thumb.dataset.pdfId;
    let src = pdfThumbCache.get(id);
    if (!src) {
      const [pdfjs, res] = await Promise.all([loadPdfjs(), fetch(`/api/files/${id}/download`)]);
      if (!res.ok) throw new Error(`http ${res.status}`);
      const doc = await pdfjs.getDocument({
        data: await res.arrayBuffer(),
        cMapUrl: `${VENDOR}/pdfjs/cmaps/`,
        cMapPacked: true,
        standardFontDataUrl: `${VENDOR}/pdfjs/standard_fonts/`,
        isEvalSupported: false,
      }).promise;
      try {
        const page = await doc.getPage(1);
        const base = page.getViewport({ scale: 1 });
        const targetWidth = Math.min(Math.max(thumb.clientWidth, 240), 600) * Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: targetWidth / base.width });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport }).promise;
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        src = URL.createObjectURL(blob);
        pdfThumbCache.set(id, src);
      } finally {
        doc.destroy();
      }
    }
    // The grid may have re-rendered meanwhile: fill every card showing this file.
    document.querySelectorAll(`.thumb[data-pdf-id="${CSS.escape(id)}"]`).forEach((t) => {
      t.replaceChildren(el('img', { src, alt: '' }));
      delete t.dataset.pdfId;
    });
  }

  function thumbFor(f) {
    const thumb = el('div', { class: 'thumb' });
    if (kindOf(f) === 'image') {
      thumb.append(el('img', { src: `/api/files/${f.id}/thumb?w=480`, alt: '', loading: 'lazy', decoding: 'async' }));
    } else if (kindOf(f) === 'pdf') {
      thumb.classList.add('pdf-thumb');
      if (pdfThumbCache.has(f.id)) {
        thumb.append(el('img', { src: pdfThumbCache.get(f.id), alt: '' }));
      } else {
        thumb.append(el('span', { class: 'ext-badge', style: { '--badge': badgeColor(f) } }, '.pdf'));
        thumb.dataset.pdfId = f.id;
        pdfThumbObserver.observe(thumb);
      }
    } else {
      thumb.append(el('span', { class: 'ext-badge', style: { '--badge': badgeColor(f) } }, '.' + (extOf(f.filename) || 'file')));
    }
    return thumb;
  }

  function renderFiles() {
    const files = visibleFiles();
    const grid = $('fileGrid');
    grid.replaceChildren();
    $('fileCount').textContent = files.length ? `${files.length} file${files.length === 1 ? '' : 's'}` : '';
    $('toolbar').style.display = allFiles.length ? '' : 'none';

    if (!files.length) {
      grid.style.display = 'none';
      $('emptyState').style.display = 'block';
      $('emptyState').textContent = searchQuery ? 'nothing matches that search.'
        : !people.length ? 'no files yet. add someone and start uploading.'
          : selectedPersonId ? 'no files for this person yet. drop some above.'
            : 'no files yet. select a person and start uploading.';
      return;
    }
    $('emptyState').style.display = 'none';
    grid.style.display = '';

    const grouped = sortMode === 'date' || sortMode === 'date_oldest';
    const groupKey = (f) => (f.record_date ? f.record_date.slice(0, 7) : 'none');
    const groupCounts = new Map();
    if (grouped) for (const f of files) groupCounts.set(groupKey(f), (groupCounts.get(groupKey(f)) || 0) + 1);
    let lastGroup = null;

    for (const f of files) {
      if (grouped && groupKey(f) !== lastGroup) {
        lastGroup = groupKey(f);
        const n = groupCounts.get(lastGroup);
        grid.append(el('div', { class: 'date-group' + (lastGroup === 'none' ? ' undated' : '') },
          el('h3', {}, lastGroup === 'none' ? 'no test date yet' : formatDay(lastGroup + '-01', { month: 'long', year: 'numeric' })),
          el('span', { class: 'n' }, `${n} file${n === 1 ? '' : 's'}`)));
      }
      const info = el('div', { class: 'info' },
        el('div', { class: 'filename', title: f.filename }, f.filename),
        f.record_date
          ? el('div', { class: 'test-date' }, formatDay(f.record_date))
          : el('div', { class: 'test-date missing' }, 'no test date'),
        el('div', { class: 'meta' }, `${formatSize(f.size)} · uploaded ${formatDate(f.created_at)}`),
        f.notes ? el('div', { class: 'note-line' }, f.notes) : null,
        !selectedPersonId ? el('span', { class: 'person-tag', style: { backgroundColor: accentFor(f.person_id) } }, (f.person_name || '').toLowerCase()) : null,
      );
      grid.append(el('button', { class: 'file-card', type: 'button', onclick: () => openViewer(f.id) }, thumbFor(f), info));
    }
  }

  function render() {
    renderChips();
    renderPersonBar();
    renderFiles();
  }

  $('searchInput').addEventListener('input', (e) => { searchQuery = e.target.value; renderFiles(); });
  $('sortSelect').value = sortMode;
  if (!$('sortSelect').value) { sortMode = 'date'; $('sortSelect').value = 'date'; }
  $('sortSelect').addEventListener('change', (e) => {
    sortMode = e.target.value;
    try { localStorage.setItem('hm.sort', sortMode); } catch {}
    renderFiles();
  });

  // ============================================
  // upload
  // ============================================
  async function uploadFiles(fileList) {
    if (!selectedPersonId || !fileList.length) return;
    const zone = $('uploadZone');
    const files = Array.from(fileList);
    zone.classList.add('busy');
    const failed = [];
    for (let i = 0; i < files.length; i++) {
      $('uploadText').textContent = `uploading ${i + 1} of ${files.length}…`;
      const form = new FormData();
      form.append('file', files[i]);
      if ($('uploadDateInput').value) form.append('record_date', $('uploadDateInput').value);
      try { await api(`/api/people/${selectedPersonId}/files`, { method: 'POST', body: form }); }
      catch (err) { failed.push(`${files[i].name}: ${err.message}`); }
    }
    zone.classList.remove('busy');
    $('uploadText').textContent = 'drag files here or click to upload.';
    if (failed.length) alert('some uploads failed:\n' + failed.join('\n'));
    await refresh();
  }

  const zone = $('uploadZone');
  zone.addEventListener('click', () => $('fileInput').click());
  zone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('fileInput').click(); } });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('dragover'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('dragover'); uploadFiles(e.dataTransfer.files); });
  $('fileInput').addEventListener('change', async () => { await uploadFiles($('fileInput').files); $('fileInput').value = ''; });

  // ============================================
  // person modal
  // ============================================
  function openPersonModal(person) {
    editingPersonId = person ? person.id : null;
    $('personModalTitle').textContent = person ? 'edit person' : 'add a person';
    $('personNameInput').value = person ? person.name : '';
    $('personNotesInput').value = person ? person.notes || '' : '';
    $('personModal').classList.add('open');
    setTimeout(() => $('personNameInput').focus(), 50);
  }
  const closePersonModal = () => $('personModal').classList.remove('open');

  $('personForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { name: $('personNameInput').value.trim(), notes: $('personNotesInput').value };
    if (!body.name) return;
    try {
      const p = editingPersonId
        ? await api(`/api/people/${editingPersonId}`, jsonOpts('PATCH', body))
        : await api('/api/people', jsonOpts('POST', body));
      closePersonModal();
      selectedPersonId = p.id;
      await refresh();
    } catch (err) { alert(err.message); }
  });
  $('addPersonBtn').addEventListener('click', () => openPersonModal(null));
  $('editPersonBtn').addEventListener('click', () => openPersonModal(people.find((p) => p.id === selectedPersonId)));
  $('deletePersonBtn').addEventListener('click', async () => {
    const p = people.find((x) => x.id === selectedPersonId);
    if (!p) return;
    const n = allFiles.filter((f) => f.person_id === p.id).length;
    if (!confirm(`delete ${p.name} and their ${n} file${n === 1 ? '' : 's'}? this can't be undone.`)) return;
    await api(`/api/people/${p.id}`, { method: 'DELETE' });
    selectedPersonId = null;
    await refresh();
  });
  $('personCancel').addEventListener('click', closePersonModal);
  $('personModal').addEventListener('click', (e) => { if (e.target === $('personModal')) closePersonModal(); });

  // ============================================
  // agents (mcp) modal
  // ============================================
  const mcpEndpoint = () => `${location.origin}/mcp`;

  async function renderKeys() {
    const list = $('keyList');
    let keys = [];
    try { keys = await api('/api/keys'); } catch (err) { list.replaceChildren(el('li', { class: 'empty' }, err.message)); return; }
    list.replaceChildren();
    if (!keys.length) list.append(el('li', { class: 'empty' }, 'no keys yet.'));
    for (const k of keys) {
      list.append(el('li', {},
        el('div', { class: 'grow' },
          el('div', { class: 'k-name' }, k.name),
          el('div', { class: 'k-meta' }, `${k.prefix}… · created ${formatDate(k.created_at)} · ${k.last_used_at ? 'last used ' + formatDate(k.last_used_at) : 'never used'}`)),
        el('button', {
          class: 'btn-danger btn-sm', type: 'button', onclick: async () => {
            if (!confirm(`revoke "${k.name}"? agents using it will lose access.`)) return;
            await api(`/api/keys/${k.id}`, { method: 'DELETE' });
            renderKeys();
          },
        }, 'revoke')));
    }
  }

  function snippet(title, text) {
    const code = el('div', { class: 'code' }, text);
    return [el('h3', {}, title), el('div', { class: 'code-row' }, code, el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: (e) => copyText(text, e.currentTarget) }, 'copy'))];
  }

  function showNewKey(key) {
    const url = mcpEndpoint();
    const json = JSON.stringify({ mcpServers: { healthmanager: { type: 'http', url, headers: { Authorization: `Bearer ${key}` } } } }, null, 2);
    $('keyReveal').replaceChildren(el('div', { class: 'key-reveal' },
      el('p', {}, 'copy this key now. it won\'t be shown again.'),
      ...snippet('api key', key),
      ...snippet('claude code', `claude mcp add --transport http healthmanager ${url} --header "Authorization: Bearer ${key}"`),
      ...snippet('cursor / vs code / other clients (json)', json),
      ...snippet('url-only connectors (claude.ai, chatgpt) — keep it private', `${url}?key=${key}`),
    ));
  }

  $('agentsBtn').addEventListener('click', () => {
    $('mcpUrl').textContent = mcpEndpoint();
    $('keyReveal').replaceChildren();
    $('agentsModal').classList.add('open');
    renderKeys();
  });
  $('createKeyForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const k = await api('/api/keys', jsonOpts('POST', { name: $('keyNameInput').value.trim() }));
      $('keyNameInput').value = '';
      showNewKey(k.key);
      renderKeys();
    } catch (err) { alert(err.message); }
  });
  const closeAgents = () => { $('agentsModal').classList.remove('open'); $('keyReveal').replaceChildren(); };
  $('agentsClose').addEventListener('click', closeAgents);
  $('agentsModal').addEventListener('click', (e) => { if (e.target === $('agentsModal')) closeAgents(); });
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy]');
    if (btn) copyText(document.querySelector(btn.dataset.copy).textContent, btn);
  });

  // ============================================
  // viewer
  // ============================================
  const viewer = $('viewer');
  const stage = $('viewerStage');
  const tools = $('viewerTools');
  let viewerList = [];
  let viewerIndex = -1;
  let viewerFile = null;
  let cleanup = null;
  let renderSeq = 0;

  function setStageMessage(...nodes) {
    stage.className = 'viewer-stage center';
    stage.replaceChildren(el('div', { class: 'stage-msg' }, ...nodes));
  }
  function showSpinner() { setStageMessage(el('div', { class: 'spinner' })); }
  function showFallback(f, reason) {
    setStageMessage(
      el('span', { class: 'ext-badge', style: { '--badge': badgeColor(f) } }, '.' + (extOf(f.filename) || 'file')),
      el('div', {}, reason || 'no preview for this file type.'),
      el('a', { class: 'btn-secondary', href: fileUrl(f, true) }, 'download'),
    );
  }

  async function fetchBytes(f) {
    const res = await fetch(fileUrl(f));
    if (!res.ok) throw new Error(`couldn't load the file (http ${res.status})`);
    return res.arrayBuffer();
  }
  async function fetchText(f) {
    const res = await fetch(fileUrl(f));
    if (!res.ok) throw new Error(`couldn't load the file (http ${res.status})`);
    return res.text();
  }

  function openViewer(fileId, opts = {}) {
    viewerList = visibleFiles();
    if (!viewerList.some((f) => f.id === fileId)) viewerList = allFiles;
    viewerIndex = viewerList.findIndex((f) => f.id === fileId);
    if (viewerIndex < 0) return false;
    viewer.classList.add('open');
    document.body.classList.add('no-scroll');
    if (opts.info) viewer.classList.add('show-info');
    showFile();
    return true;
  }

  function closeViewer(silent) {
    if (!viewer.classList.contains('open')) return;
    renderSeq++;
    if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
    viewer.classList.remove('open');
    document.body.classList.remove('no-scroll');
    stage.replaceChildren();
    tools.replaceChildren();
    viewerFile = null;
    if (!silent) history.replaceState(null, '', location.pathname);
  }

  function step(delta) {
    if (!viewerList.length) return;
    viewerIndex = (viewerIndex + delta + viewerList.length) % viewerList.length;
    showFile();
  }

  async function showFile() {
    const f = viewerList[viewerIndex];
    viewerFile = f;
    const seq = ++renderSeq;
    if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
    tools.replaceChildren();
    history.replaceState(null, '', `?file=${encodeURIComponent(f.id)}`);

    $('viewerName').textContent = f.filename;
    $('viewerSub').textContent = `${(f.person_name || '').toLowerCase()} · ${f.record_date ? 'test date ' + formatDay(f.record_date) : 'no test date'} · ${formatSize(f.size)}` +
      (viewerList.length > 1 ? ` · ${viewerIndex + 1} of ${viewerList.length}` : '');
    $('viewerOpen').href = fileUrl(f);
    $('viewerDownload').href = fileUrl(f, true);
    $('viewerPrev').disabled = $('viewerNext').disabled = viewerList.length < 2;
    fillSidePanel(f);

    showSpinner();
    const ctx = { f, isCurrent: () => seq === renderSeq };
    try {
      const kind = kindOf(f);
      const renderer = RENDERERS[kind];
      if (!renderer) { showFallback(f); return; }
      const c = await renderer(ctx);
      if (!ctx.isCurrent()) { if (typeof c === 'function') c(); return; }
      cleanup = typeof c === 'function' ? c : null;
    } catch (err) {
      if (ctx.isCurrent()) { console.error(err); showFallback(f, `couldn't preview this file: ${err.message}`); }
    }
  }

  // ---- renderers ----
  const RENDERERS = {
    image: renderImage,
    pdf: renderPdf,
    table: renderCsv,
    sheet: renderSheet,
    docx: renderDocx,
    markdown: renderMarkdown,
    json: renderJson,
    text: renderPlainText,
    video: renderMedia,
    audio: renderMedia,
  };

  function renderImage({ f, isCurrent }) {
    return new Promise((resolve, reject) => {
      let rotation = 0;
      const img = el('img', { class: 'img-view', alt: f.filename });
      const wrap = el('div', { class: 'img-wrap' }, img);
      img.onload = () => {
        if (!isCurrent()) return resolve();
        stage.className = 'viewer-stage';
        stage.replaceChildren(wrap);
        const label = el('span', { class: 'label' }, 'fit');
        const toggle = () => { wrap.classList.toggle('actual'); label.textContent = wrap.classList.contains('actual') ? '100%' : 'fit'; };
        img.addEventListener('click', toggle);
        tools.replaceChildren(
          el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: toggle }, 'fit / 100%'), label,
          el('span', { class: 'sep' }),
          el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => { rotation = (rotation + 90) % 360; img.style.transform = `rotate(${rotation}deg)`; } }, 'rotate'),
          el('span', { class: 'label' }, `${img.naturalWidth} × ${img.naturalHeight}`),
        );
        resolve();
      };
      img.onerror = () => reject(new Error('this browser can\'t display this image format'));
      img.src = fileUrl(f);
    });
  }

  function renderMedia({ f }) {
    const media = el(kindOf(f) === 'video' ? 'video' : 'audio', { class: 'media-view', controls: true, preload: 'metadata', src: fileUrl(f) });
    stage.className = 'viewer-stage center';
    stage.replaceChildren(media);
    return () => { media.pause(); media.removeAttribute('src'); media.load(); };
  }

  // ---- pdf ----
  let pdfjsPromise = null;
  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import(`${VENDOR}/pdfjs/pdf.min.mjs`).then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = `${VENDOR}/pdfjs/pdf.worker.min.mjs`;
        return lib;
      }).catch((e) => { pdfjsPromise = null; throw e; });
    }
    return pdfjsPromise;
  }

  async function renderPdf({ f, isCurrent }) {
    const [pdfjs, data] = await Promise.all([loadPdfjs(), fetchBytes(f)]);
    if (!isCurrent()) return;
    const task = pdfjs.getDocument({
      data,
      cMapUrl: `${VENDOR}/pdfjs/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${VENDOR}/pdfjs/standard_fonts/`,
      isEvalSupported: false,
    });
    const doc = await task.promise;
    if (!isCurrent()) { doc.destroy(); return; }

    const n = doc.numPages;
    const pages = [];
    for (let i = 1; i <= n; i++) pages.push(await doc.getPage(i));
    if (!isCurrent()) { doc.destroy(); return; }
    const base = pages.map((p) => p.getViewport({ scale: 1 }));

    const container = el('div', { class: 'pdf-pages' });
    stage.className = 'viewer-stage';
    stage.replaceChildren(container);

    const fitWidth = () => {
      const avail = Math.min(stage.clientWidth - 32, 1000);
      const widest = Math.max(...base.map((v) => v.width));
      return Math.max(0.25, Math.min(avail / widest, 2.5));
    };
    let scale = fitWidth();
    let fitMode = true;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const rendered = new Map(); // page index -> render scale
    const tasks = new Map();

    const pageEls = pages.map((_, i) => {
      const div = el('div', { class: 'pdf-page', 'data-i': String(i) }, el('span', { class: 'page-no' }, `${i + 1}`));
      container.append(div);
      return div;
    });

    function layout() {
      pageEls.forEach((div, i) => {
        div.style.width = `${Math.floor(base[i].width * scale)}px`;
        div.style.height = `${Math.floor(base[i].height * scale)}px`;
        div.style.setProperty('--scale-factor', String(scale));
      });
      zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    }

    async function renderPage(i) {
      if (rendered.get(i) === scale) return;
      rendered.set(i, scale);
      tasks.get(i)?.cancel();
      const page = pages[i];
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(viewport.width * dpr);
      canvas.height = Math.floor(viewport.height * dpr);
      const task = page.render({
        canvasContext: canvas.getContext('2d'),
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      });
      tasks.set(i, task);
      try {
        await task.promise;
      } catch (e) {
        if (e && e.name === 'RenderingCancelledException') return;
        throw e;
      }
      if (rendered.get(i) !== scale) return;
      const div = pageEls[i];
      div.querySelectorAll('canvas, .textLayer').forEach((n) => n.remove());
      div.prepend(canvas);
      try {
        const textDiv = el('div', { class: 'textLayer' });
        div.append(textDiv);
        const layer = new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: textDiv, viewport });
        await layer.render();
      } catch { /* text layer is optional */ }
    }

    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const i = Number(entry.target.dataset.i);
        if (entry.isIntersecting) renderPage(i).catch(console.error);
        if (entry.isIntersecting) currentPage = i;
      }
      updatePageLabel();
    }, { root: stage, rootMargin: '600px 0px' });

    let currentPage = 0;
    const pageLabel = el('span', { class: 'label' }, `1 / ${n}`);
    function updatePageLabel() {
      // The page nearest the top of the stage is the current one.
      const top = stage.scrollTop + 40;
      let idx = 0;
      for (let i = 0; i < pageEls.length; i++) { if (pageEls[i].offsetTop <= top) idx = i; else break; }
      currentPage = idx;
      pageLabel.textContent = `${idx + 1} / ${n}`;
    }
    const onScroll = () => updatePageLabel();
    stage.addEventListener('scroll', onScroll, { passive: true });

    function setScale(next, keepFit = false) {
      const anchor = currentPage;
      const offsetInPage = stage.scrollTop - pageEls[anchor].offsetTop;
      const ratio = next / scale;
      scale = Math.max(0.25, Math.min(next, 5));
      fitMode = keepFit;
      layout();
      stage.scrollTop = pageEls[anchor].offsetTop + offsetInPage * ratio;
      // re-render visible pages at the new scale
      pageEls.forEach((div, i) => {
        const r = div.getBoundingClientRect();
        const s = stage.getBoundingClientRect();
        if (r.bottom > s.top - 600 && r.top < s.bottom + 600) renderPage(i).catch(console.error);
      });
    }

    const zoomLabel = el('span', { class: 'label' });
    const goTo = (i) => { stage.scrollTop = pageEls[Math.max(0, Math.min(i, n - 1))].offsetTop - 16; };
    tools.replaceChildren(
      el('button', { class: 'btn-ghost btn-icon', type: 'button', title: 'previous page', onclick: () => goTo(currentPage - 1) }, '↑'),
      pageLabel,
      el('button', { class: 'btn-ghost btn-icon', type: 'button', title: 'next page', onclick: () => goTo(currentPage + 1) }, '↓'),
      el('span', { class: 'sep' }),
      el('button', { class: 'btn-ghost btn-icon', type: 'button', title: 'zoom out (-)', onclick: () => setScale(scale / 1.2) }, '−'),
      zoomLabel,
      el('button', { class: 'btn-ghost btn-icon', type: 'button', title: 'zoom in (+)', onclick: () => setScale(scale * 1.2) }, '+'),
      el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => setScale(fitWidth(), true) }, 'fit width'),
      el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => setScale(1) }, '100%'),
    );
    layout();
    pageEls.forEach((d) => io.observe(d));

    let resizeTimer;
    const onResize = () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { if (fitMode) setScale(fitWidth(), true); }, 150); };
    window.addEventListener('resize', onResize);
    pdfKeys = (e) => {
      if (e.key === '+' || e.key === '=') { setScale(scale * 1.2); return true; }
      if (e.key === '-') { setScale(scale / 1.2); return true; }
      return false;
    };

    return () => {
      io.disconnect();
      stage.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      tasks.forEach((t) => t.cancel());
      pdfKeys = null;
      doc.destroy();
    };
  }
  let pdfKeys = null;

  // ---- tables: csv / tsv / spreadsheets ----
  function detectDelimiter(text, f) {
    if (extOf(f.filename) === 'tsv' || f.content_type === 'text/tab-separated-values') return '\t';
    const sample = text.slice(0, 5000).split(/\r?\n/).slice(0, 5);
    const candidates = [',', '\t', ';', '|'];
    let best = ',', bestScore = 0;
    for (const d of candidates) {
      const counts = sample.map((l) => l.split(d).length - 1);
      const min = Math.min(...counts);
      if (min > bestScore) { best = d; bestScore = min; }
    }
    return best;
  }

  /** RFC 4180: quoted fields, escaped quotes, newlines inside quotes. */
  function parseDelimited(text, delim) {
    const rows = [];
    let row = [], field = '', i = 0, inQuotes = false;
    if (text.charCodeAt(0) === 0xfeff) i = 1;
    for (; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
        } else field += c;
      } else if (c === '"' && field === '') inQuotes = true;
      else if (c === delim) { row.push(field); field = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(field); field = '';
        rows.push(row); row = [];
      } else field += c;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.length > 1 || r[0] !== '');
  }

  const NUM_RE = /^[-+]?[$€£]?\s?\d{1,3}(,?\d{3})*(\.\d+)?%?$|^[-+]?\d*\.\d+%?$|^[-+]?\d+(\.\d+)?(e[-+]?\d+)?%?$/i;
  const toNum = (s) => Number(String(s).replace(/[$€£,%\s]/g, ''));

  /** Renders rows into a sortable, searchable table. Returns a cleanup fn. */
  function tableView(rows, extraTools = []) {
    let header = rows[0] || [];
    let body = rows.slice(1);
    const width = Math.max(header.length, ...body.slice(0, 2000).map((r) => r.length));
    header = Array.from({ length: width }, (_, i) => header[i] ?? `col ${i + 1}`);

    const numeric = header.map((_, c) => {
      let nums = 0, filled = 0;
      for (const r of body.slice(0, 500)) {
        const v = (r[c] ?? '').trim();
        if (!v) continue;
        filled++;
        if (NUM_RE.test(v)) nums++;
      }
      return filled > 0 && nums / filled >= 0.8;
    });

    let sortCol = -1, sortDir = 1, query = '', limit = 1000;
    const wrap = el('div', { class: 'table-wrap' });
    const count = el('span', { class: 'label', style: { minWidth: 'auto' } });
    const search = el('input', { class: 'input', type: 'search', placeholder: 'filter rows' });
    search.addEventListener('input', () => { query = search.value.toLowerCase(); limit = 1000; draw(); });

    function view() {
      let out = body.map((r, i) => ({ r, i }));
      if (query) out = out.filter(({ r }) => r.some((v) => String(v).toLowerCase().includes(query)));
      if (sortCol >= 0) {
        const c = sortCol;
        out.sort((a, b) => {
          const x = a.r[c] ?? '', y = b.r[c] ?? '';
          if (numeric[c]) {
            const nx = x === '' ? Infinity : toNum(x), ny = y === '' ? Infinity : toNum(y);
            return (nx - ny) * sortDir;
          }
          return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' }) * sortDir;
        });
      }
      return out;
    }

    function highlight(text) {
      if (!query) return text;
      const s = String(text);
      const idx = s.toLowerCase().indexOf(query);
      if (idx < 0) return s;
      return [s.slice(0, idx), el('mark', {}, s.slice(idx, idx + query.length)), s.slice(idx + query.length)];
    }

    function draw() {
      const rowsView = view();
      count.textContent = `${rowsView.length.toLocaleString()}${query ? ' of ' + body.length.toLocaleString() : ''} rows × ${width} cols`;
      const thead = el('thead', {}, el('tr', {},
        el('th', { class: 'rn' }, '#'),
        header.map((h, c) => el('th', {
          title: 'sort', onclick: () => { if (sortCol === c) sortDir = -sortDir; else { sortCol = c; sortDir = 1; } draw(); },
        }, String(h), sortCol === c ? el('span', { class: 'dir' }, sortDir > 0 ? '↑' : '↓') : null))));
      const tbody = el('tbody');
      const frag = document.createDocumentFragment();
      for (const { r, i } of rowsView.slice(0, limit)) {
        const tr = document.createElement('tr');
        tr.append(el('td', { class: 'rn' }, String(i + 1)));
        for (let c = 0; c < width; c++) {
          const v = r[c] ?? '';
          const td = el('td', { class: numeric[c] ? 'num' : (String(v).includes('\n') ? 'wrap' : null), title: String(v).length > 40 ? String(v) : null }, highlight(v));
          tr.append(td);
        }
        frag.append(tr);
      }
      tbody.append(frag);
      const table = el('table', { class: 'data-table' }, thead, tbody);
      const more = rowsView.length > limit
        ? el('div', { class: 'table-more' }, el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => { limit += 2000; draw(); } }, `show more (${(rowsView.length - limit).toLocaleString()} left)`))
        : null;
      wrap.replaceChildren(table, ...(more ? [more] : []));
    }

    stage.className = 'viewer-stage';
    stage.replaceChildren(wrap);
    tools.replaceChildren(...extraTools, search, count);
    if (!rows.length) { wrap.replaceChildren(el('div', { class: 'stage-msg' }, 'this file is empty.')); return; }
    draw();
  }

  async function renderCsv({ f, isCurrent }) {
    const text = await fetchText(f);
    if (!isCurrent()) return;
    const rows = parseDelimited(text, detectDelimiter(text, f));
    tableView(rows);
  }

  async function renderSheet({ f, isCurrent }) {
    const [, data] = await Promise.all([loadScript(`${VENDOR}/xlsx.full.min.js`), fetchBytes(f)]);
    if (!isCurrent()) return;
    const wb = window.XLSX.read(new Uint8Array(data), { type: 'array', cellDates: true });
    const names = wb.SheetNames;
    const show = (name) => {
      const rows = window.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false });
      const tabs = names.length > 1
        ? [el('div', { class: 'sheet-tabs' }, names.map((n) => el('button', { class: 'btn-ghost btn-sm' + (n === name ? ' active' : ''), type: 'button', style: { textTransform: 'none' }, onclick: () => show(n) }, n))), el('span', { class: 'sep' })]
        : [];
      tableView(rows, tabs);
    };
    show(names[0]);
  }

  // ---- documents & text ----
  async function renderDocx({ f, isCurrent }) {
    const [, , data] = await Promise.all([loadScript(`${VENDOR}/mammoth.browser.min.js`), loadScript(`${VENDOR}/purify.min.js`), fetchBytes(f)]);
    if (!isCurrent()) return;
    const result = await window.mammoth.convertToHtml({ arrayBuffer: data });
    const page = el('article', { class: 'doc-page' });
    page.innerHTML = window.DOMPurify.sanitize(result.value);
    page.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    stage.className = 'viewer-stage';
    stage.replaceChildren(page);
  }

  const MAX_TEXT = 5 * 1024 * 1024;

  function textTools(getWrap, setWrap) {
    return el('button', { class: 'btn-ghost btn-sm' + (getWrap() ? ' active' : ''), type: 'button', onclick: (e) => { setWrap(!getWrap()); e.currentTarget.classList.toggle('active', getWrap()); } }, 'wrap lines');
  }

  function showText(text, f) {
    let wrapLines = true;
    const truncated = text.length > MAX_TEXT;
    const pre = el('pre', { class: 'text-view wrap' }, truncated ? text.slice(0, MAX_TEXT) : text);
    stage.className = 'viewer-stage';
    stage.replaceChildren(pre);
    const lines = (text.match(/\n/g) || []).length + 1;
    return [
      textTools(() => wrapLines, (v) => { wrapLines = v; pre.classList.toggle('wrap', v); }),
      el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: (e) => copyText(text, e.currentTarget) }, 'copy'),
      el('span', { class: 'label', style: { minWidth: 'auto' } }, `${lines.toLocaleString()} lines${truncated ? ' · showing first 5 mb' : ''}`),
    ];
  }

  async function renderPlainText({ f, isCurrent }) {
    const text = await fetchText(f);
    if (!isCurrent()) return;
    tools.replaceChildren(...showText(text, f));
  }

  async function renderJson({ f, isCurrent }) {
    let text = await fetchText(f);
    if (!isCurrent()) return;
    try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as-is */ }
    tools.replaceChildren(...showText(text, f));
  }

  async function renderMarkdown({ f, isCurrent }) {
    const [, , text] = await Promise.all([loadScript(`${VENDOR}/marked.min.js`), loadScript(`${VENDOR}/purify.min.js`), fetchText(f)]);
    if (!isCurrent()) return;
    let raw = false;
    const renderView = () => {
      if (raw) { const t = showText(text, f); tools.replaceChildren(toggle, el('span', { class: 'sep' }), ...t); return; }
      const body = el('article', { class: 'md-body' });
      body.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text, { gfm: true, breaks: true }));
      body.querySelectorAll('a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
      stage.className = 'viewer-stage';
      stage.replaceChildren(body);
      tools.replaceChildren(toggle);
    };
    const toggle = el('button', { class: 'btn-ghost btn-sm', type: 'button', onclick: () => { raw = !raw; toggle.classList.toggle('active', raw); renderView(); } }, 'raw');
    renderView();
  }

  // ---- side panel (details & edit) ----
  function fillSidePanel(f) {
    $('fileNameInput').value = f.filename;
    $('fileNotesInput').value = f.notes || '';
    $('fileDateInput').value = f.record_date || '';
    const sel = $('filePersonInput');
    sel.replaceChildren(...people.map((p) => el('option', { value: p.id, selected: p.id === f.person_id }, p.name)));
    $('fileStatus').textContent = '';
    $('fileStatus').className = 'status';
    $('fileFacts').replaceChildren(
      el('dt', {}, 'type'), el('dd', {}, f.content_type),
      el('dt', {}, 'size'), el('dd', {}, `${formatSize(f.size)} (${f.size.toLocaleString()} bytes)`),
      el('dt', {}, 'uploaded'), el('dd', {}, parseDate(f.created_at).toLocaleString()),
      el('dt', {}, 'id'), el('dd', {}, f.id),
    );
  }

  $('fileForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = viewerFile;
    if (!f) return;
    const status = $('fileStatus');
    const body = {
      filename: $('fileNameInput').value.trim(),
      notes: $('fileNotesInput').value,
      person_id: $('filePersonInput').value,
      record_date: $('fileDateInput').value || null,
    };
    status.className = 'status'; status.textContent = 'saving…';
    try {
      const updated = await api(`/api/files/${f.id}`, jsonOpts('PATCH', body));
      const kindChanged = kindOf(updated) !== kindOf(f);
      Object.assign(f, updated);
      const inAll = allFiles.find((x) => x.id === f.id);
      if (inAll && inAll !== f) Object.assign(inAll, updated);
      status.textContent = 'saved.';
      $('viewerName').textContent = f.filename;
      $('viewerSub').textContent = `${(f.person_name || '').toLowerCase()} · ${f.record_date ? 'test date ' + formatDay(f.record_date) : 'no test date'} · ${formatSize(f.size)}` +
        (viewerList.length > 1 ? ` · ${viewerIndex + 1} of ${viewerList.length}` : '');
      refresh().catch(() => {});
      if (kindChanged) showFile();
    } catch (err) {
      status.className = 'status err'; status.textContent = err.message;
    }
  });

  $('deleteFileBtn').addEventListener('click', async () => {
    const f = viewerFile;
    if (!f || !confirm(`delete ${f.filename}? this can't be undone.`)) return;
    await api(`/api/files/${f.id}`, { method: 'DELETE' });
    viewerList.splice(viewerIndex, 1);
    allFiles = allFiles.filter((x) => x.id !== f.id);
    if (!viewerList.length) closeViewer();
    else { viewerIndex = viewerIndex % viewerList.length; showFile(); }
    refresh().catch(() => {});
  });

  $('copyLinkBtn').addEventListener('click', (e) => viewerFile && copyText(`${location.origin}/?file=${viewerFile.id}`, e.currentTarget));
  $('viewerInfo').addEventListener('click', () => viewer.classList.toggle('show-info'));
  $('viewerClose').addEventListener('click', () => closeViewer());
  $('viewerPrev').addEventListener('click', () => step(-1));
  $('viewerNext').addEventListener('click', () => step(1));

  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    if (e.key === 'Escape') {
      if ($('personModal').classList.contains('open')) return closePersonModal();
      if ($('agentsModal').classList.contains('open')) return closeAgents();
      if (viewer.classList.contains('open')) { if (typing) e.target.blur(); else closeViewer(); }
      return;
    }
    if (!viewer.classList.contains('open') || typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    else if (e.key === 'i') viewer.classList.toggle('show-info');
    else if (pdfKeys && pdfKeys(e)) e.preventDefault();
  });

  // ============================================
  // init
  // ============================================
  function openFromUrl() {
    const id = new URLSearchParams(location.search).get('file');
    if (id && !openViewer(id)) history.replaceState(null, '', location.pathname);
  }

  async function init() {
    try {
      const res = await fetch('/api/auth/me');
      if (res.ok) {
        currentUser = (await res.json()).user;
        showApp();
        await refresh();
        openFromUrl();
        return;
      }
    } catch {}
    showAuth();
  }

  init();
})();
