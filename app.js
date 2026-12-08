/* Priority Deck – offline PWA
 * Data model (IndexedDB "priority-deck"):
 *   items   : { id, text, priority }   priority > 0 = enabled, priority < 0 = disabled (-original)
 *   backups : { id(auto), createdAt, reason, items[] }
 *   meta    : key/value  (mode, currentId, lastIndex)
 */
'use strict';

const APP_VERSION = '1.0.0';
const DB_NAME = 'priority-deck';
const DB_VERSION = 1;

const state = { items: [], mode: 'slides', currentId: null, lastIndex: 0, backups: [] };
let db = null;

/* =========================================================
   1. IndexedDB helpers
   ========================================================= */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('items')) d.createObjectStore('items', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('backups')) d.createObjectStore('backups', { keyPath: 'id', autoIncrement: true });
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database blocked – close other copies of the app.'));
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

/** Run fn inside one transaction; resolves only after the data is committed. */
function tx(stores, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    try { out = fn(t); } catch (e) { t.abort(); reject(e); return; }
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
  });
}
const getAll = (store) => reqP(db.transaction(store).objectStore(store).getAll());
const getMeta = (key) => reqP(db.transaction('meta').objectStore('meta').get(key));
const setMeta = (key, value) => tx(['meta'], 'readwrite', (t) => t.objectStore('meta').put(value, key)).catch(console.error);

const cloneItems = (arr) => arr.map((i) => ({ id: i.id, text: i.text, priority: i.priority }));

/* Saves are queued so they are written in order, each as one atomic transaction. */
let saveChain = Promise.resolve();
function persist() {
  const snapshot = cloneItems(state.items);
  saveChain = saveChain
    .then(() => tx(['items'], 'readwrite', (t) => {
      const s = t.objectStore('items');
      s.clear();
      snapshot.forEach((i) => s.put(i));
    }))
    .then(() => showSaved())
    .catch((err) => { console.error(err); showSaveError(err); });
  return saveChain;
}

/* =========================================================
   2. Ordering rules
   ========================================================= */
const enabledItems = () => state.items.filter((i) => i.priority > 0).sort((a, b) => a.priority - b.priority);
const disabledItems = () => state.items.filter((i) => i.priority < 0).sort((a, b) => Math.abs(a.priority) - Math.abs(b.priority));
const findItem = (id) => state.items.find((i) => i.id === id);

/** Renumber enabled items 1..n in the given order (used after drag-drop / priority edit). */
function renumber(ordered) { ordered.forEach((it, idx) => { it.priority = idx + 1; }); }

function disableItem(id) {
  const it = findItem(id);
  if (!it || it.priority < 0) return;
  it.priority = -Math.abs(it.priority);          // e.g. 5 -> -5
}

function enableItem(id) {
  const it = findItem(id);
  if (!it || it.priority > 0) return;
  const p = Math.abs(it.priority);               // back to original value
  const enabled = enabledItems();
  if (enabled.some((e) => e.priority === p)) {   // slot taken -> shift others down to make room
    enabled.forEach((e) => { if (e.priority >= p) e.priority += 1; });
  }
  it.priority = p;
}

/** Move an enabled item to position n (1-based). Disabled items just get -n. */
function setPriority(id, n) {
  const it = findItem(id);
  if (!it) return;
  if (it.priority < 0) { it.priority = -Math.abs(n); return Math.abs(n); }
  const list = enabledItems().filter((e) => e.id !== id);
  const idx = Math.min(Math.max(n - 1, 0), list.length);
  list.splice(idx, 0, it);
  renumber(list);
  return it.priority;
}

/* =========================================================
   3. Text file parsing + "Initiate data"
   ========================================================= */
function parseTxt(text) {
  return text.replace(/^\uFEFF/, '')            // strip BOM
    .split(/[\r\n,]+/)                           // new lines and/or commas
    .map((s) => s.trim())
    .filter(Boolean);
}

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/** Back up the current dataset and replace it with newItems – all in ONE transaction. */
async function replaceDataset(newItems, reason) {
  await saveChain;                                // make sure pending saves are done
  const current = cloneItems(state.items);
  const first = newItems.slice().sort((a, b) => a.priority - b.priority).find((i) => i.priority > 0);
  await tx(['items', 'backups', 'meta'], 'readwrite', (t) => {
    if (current.length) {
      t.objectStore('backups').add({ createdAt: new Date().toISOString(), reason, items: current });
    }
    const s = t.objectStore('items');
    s.clear();
    newItems.forEach((i) => s.put(i));
    t.objectStore('meta').put(first ? first.id : null, 'currentId');
    t.objectStore('meta').put(0, 'lastIndex');
  });
  state.items = newItems;
  state.currentId = first ? first.id : null;
  state.lastIndex = 0;
  await loadBackups();
  return current.length;
}

async function initiateFromFile(file) {
  let text;
  try { text = await file.text(); } catch (e) { toast('Could not read the file.'); return; }
  const texts = parseTxt(text);
  if (!texts.length) { toast('No items found in that file.'); return; }

  const preview = texts.slice(0, 8).map((t) => `<li>${esc(t)}</li>`).join('') + (texts.length > 8 ? '<li>…</li>' : '');
  const ok = await ask('Initiate data?',
    `<p>Found <b>${texts.length}</b> items in “${esc(file.name)}”.</p>
     <p>${state.items.length
        ? `The current <b>${state.items.length}</b> items will be <b>backed up</b>, then the dataset will be <b>completely replaced</b>.`
        : 'This will become the new dataset.'}</p>
     <ol class="preview">${preview}</ol>`, 'Replace data');
  if (!ok) return;

  const newItems = texts.map((t, i) => ({ id: newId(), text: t, priority: i + 1 }));
  try {
    const backedUp = await replaceDataset(newItems, `Before initiating from "${file.name}"`);
    requestPersistence();
    render();
    if (backedUp) {
      const save = await ask('Data loaded',
        `<p>${newItems.length} items loaded. The previous ${backedUp} items were backed up inside the app.</p>
         <p>Also save a copy of that backup to the <b>Files</b> app? (Recommended)</p>`, 'Save copy', 'Not now');
      if (save && state.backups[0]) exportBackup(state.backups[0]);
    } else {
      toast(`${newItems.length} items loaded.`);
    }
  } catch (e) {
    console.error(e);
    toast('Failed – nothing was changed. ' + (e.message || ''));
  }
}

/* =========================================================
   4. Backups / export / import
   ========================================================= */
async function loadBackups() {
  state.backups = (await getAll('backups')).sort((a, b) => b.id - a.id);
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Save JSON to the device. Uses the iOS Share sheet ("Save to Files") when available. */
async function downloadJSON(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const file = new File([blob], filename, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e.name === 'AbortError') return; /* fall through to download */ }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const exportPayload = (items, extra = {}) => ({ app: 'priority-deck', format: 1, exportedAt: new Date().toISOString(), ...extra, items: cloneItems(items) });
function exportCurrent() { downloadJSON(exportPayload(state.items), `priority-deck-data-${stamp()}.json`); }
function exportBackup(b) {
  downloadJSON(exportPayload(b.items, { backupCreatedAt: b.createdAt, reason: b.reason }),
    `priority-deck-backup-${stamp(new Date(b.createdAt))}.json`);
}

function validateItems(arr) {
  if (!Array.isArray(arr)) throw new Error('File has no "items" list.');
  return arr.map((i) => {
    const pr = Number(i.priority);
    if (typeof i.text !== 'string' || !Number.isInteger(pr) || pr === 0) throw new Error('Invalid item in file.');
    return { id: String(i.id || newId()), text: i.text, priority: pr };
  });
}

async function restoreItems(items, label) {
  const ok = await ask('Restore this data?',
    `<p>Restore <b>${items.length}</b> items from ${esc(label)}.</p><p>The current ${state.items.length} items will be backed up first.</p>`, 'Restore');
  if (!ok) return;
  await replaceDataset(cloneItems(items), `Before restoring ${label}`);
  render(); renderPanel();
  toast('Data restored.');
}

async function importBackupFile(file) {
  try {
    const obj = JSON.parse(await file.text());
    const items = validateItems(obj.items);
    await restoreItems(items, `file "${file.name}"`);
  } catch (e) { toast('Could not restore: ' + e.message); }
}

/* =========================================================
   5. Storage persistence
   ========================================================= */
async function requestPersistence() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return false; }
}
const isStandalone = () => window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* =========================================================
   6. UI helpers
   ========================================================= */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}
let savedTimer;
function showSaved() {
  const el = $('#saveStatus');
  el.className = 'save-status show'; el.textContent = 'Saved on device ✓';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { el.className = 'save-status'; }, 1200);
}
function showSaveError(err) {
  const el = $('#saveStatus');
  el.className = 'save-status error'; el.textContent = 'Save failed: ' + (err && err.message ? err.message : err);
}

/** Promise-based confirm dialog. Resolves true/false. */
function ask(title, html, okText = 'OK', cancelText = 'Cancel') {
  return new Promise((resolve) => {
    const dlg = $('#askDialog');
    $('#askTitle').textContent = title;
    $('#askBody').innerHTML = html;
    $('#askOk').textContent = okText;
    $('#askCancel').textContent = cancelText;
    dlg.returnValue = '';
    const done = () => { dlg.removeEventListener('close', done); resolve(dlg.returnValue === 'ok'); };
    dlg.addEventListener('close', done);
    dlg.showModal();
  });
}

/* =========================================================
   7. Rendering
   ========================================================= */
function setMode(mode) {
  state.mode = mode;
  setMeta('mode', mode);
  render();
}

function render() {
  const has = state.items.length > 0;
  $('#emptyView').hidden = has;
  $('#slidesView').hidden = !has || state.mode !== 'slides';
  $('#listView').hidden = !has || state.mode !== 'list';
  $('#modeSlides').setAttribute('aria-selected', state.mode === 'slides');
  $('#modeList').setAttribute('aria-selected', state.mode === 'list');
  if (!has) return;
  if (state.mode === 'slides') renderSlides(); else renderList();
}

/* ---------- Slide mode ---------- */
function currentIndex(list) {
  let idx = list.findIndex((i) => i.id === state.currentId);
  if (idx === -1) {                               // current item gone (e.g. disabled) -> same position = next item
    idx = Math.min(state.lastIndex, list.length - 1);
    if (idx >= 0) { state.currentId = list[idx].id; setMeta('currentId', state.currentId); }
  }
  return idx;
}

function fillSlide(el, item) {
  el.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'slide-card' + (item ? '' : ' slide-empty');
  if (item) {
    const badge = document.createElement('div');
    badge.className = 'slide-badge'; badge.textContent = 'Priority ' + item.priority;
    const txt = document.createElement('div');
    txt.className = 'slide-text'; txt.textContent = item.text;
    card.append(badge, txt);
  }
  el.appendChild(card);
}

function renderSlides() {
  const list = enabledItems();
  const idx = currentIndex(list);
  const slides = $('#slideTrack').children;
  const none = list.length === 0;
  $('#slidesAllDisabled').hidden = !none;
  $('#slideViewport').style.visibility = none ? 'hidden' : 'visible';
  fillSlide(slides[0], list[idx - 1]);
  fillSlide(slides[1], list[idx]);
  fillSlide(slides[2], list[idx + 1]);
  if (idx >= 0) state.lastIndex = idx;
  $('#slideCounter').textContent = none ? '0 / 0' : `${idx + 1} / ${list.length}`;
  $('#prevBtn').disabled = idx <= 0;
  $('#nextBtn').disabled = idx >= list.length - 1;
  $('#disableCurrentBtn').disabled = none;
  setTrack(0, false);
}

function setTrack(dx, animate) {
  const track = $('#slideTrack');
  const w = $('#slideViewport').clientWidth;
  track.style.transition = animate ? 'transform .28s cubic-bezier(.2,.8,.2,1)' : 'none';
  track.style.transform = `translate3d(${-w + dx}px,0,0)`;
}

let animating = false;
function go(dir) {                                // dir = +1 next, -1 previous
  if (animating) return;
  const list = enabledItems();
  const idx = currentIndex(list);
  const target = list[idx + dir];
  if (!target) { setTrack(0, true); return; }
  animating = true;
  const w = $('#slideViewport').clientWidth;
  setTrack(-dir * w, true);
  const finish = () => {
    if (!animating) return;
    animating = false;
    state.currentId = target.id;
    state.lastIndex = idx + dir;
    setMeta('currentId', state.currentId); setMeta('lastIndex', state.lastIndex);
    renderSlides();
  };
  $('#slideTrack').addEventListener('transitionend', finish, { once: true });
  setTimeout(finish, 400);                        // fallback if transitionend doesn't fire
}

async function disableCurrent() {
  const list = enabledItems();
  const idx = currentIndex(list);
  const item = list[idx];
  if (!item) return;
  const card = $('#slideTrack').children[1].firstChild;
  card.classList.add('leaving');
  await new Promise((r) => setTimeout(r, 180));
  disableItem(item.id);
  state.lastIndex = idx;                          // keep the position → next item slides in
  state.currentId = null;
  persist();
  renderSlides();
  setMeta('lastIndex', state.lastIndex);
  toast(`Disabled “${item.text.length > 40 ? item.text.slice(0, 40) + '…' : item.text}”`);
}

function setupSwipe() {
  const vp = $('#slideViewport');
  let s = null;
  vp.addEventListener('pointerdown', (e) => {
    if (animating || (e.pointerType === 'mouse' && e.button !== 0)) return;
    s = { x: e.clientX, y: e.clientY, t: Date.now(), dx: 0, axis: null, id: e.pointerId };
  });
  vp.addEventListener('pointermove', (e) => {
    if (!s || e.pointerId !== s.id) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (!s.axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
      s.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (s.axis === 'x') vp.setPointerCapture(e.pointerId);
    }
    if (s.axis !== 'x') return;
    e.preventDefault();
    const list = enabledItems(); const idx = currentIndex(list);
    const blocked = (dx > 0 && idx <= 0) || (dx < 0 && idx >= list.length - 1);
    s.dx = blocked ? dx / 3 : dx;                 // rubber band at the ends
    setTrack(s.dx, false);
  });
  const end = (e) => {
    if (!s || e.pointerId !== s.id) return;
    const { dx, axis, t } = s; s = null;
    if (axis !== 'x') return;
    const w = vp.clientWidth;
    const fast = Math.abs(dx) / Math.max(Date.now() - t, 1) > 0.5;
    if (Math.abs(dx) > w * 0.2 || (fast && Math.abs(dx) > 30)) go(dx < 0 ? 1 : -1);
    else setTrack(0, true);
  };
  vp.addEventListener('pointerup', end);
  vp.addEventListener('pointercancel', end);
  window.addEventListener('resize', () => { if (state.mode === 'slides') setTrack(0, false); });
  document.addEventListener('keydown', (e) => {
    if (state.mode !== 'slides' || document.querySelector('dialog[open]')) return;
    if (e.key === 'ArrowRight') go(1);
    if (e.key === 'ArrowLeft') go(-1);
  });
}

/* ---------- List mode ---------- */
function makeRow(item, enabled) {
  const li = document.createElement('li');
  li.className = 'row'; li.dataset.id = item.id;

  const handle = document.createElement('button');
  handle.className = 'handle'; handle.textContent = '≡';
  handle.setAttribute('aria-label', 'Drag to reorder'); handle.tabIndex = -1;

  const prio = document.createElement('input');
  prio.className = 'prio'; prio.type = 'text'; prio.inputMode = 'numeric';
  prio.value = item.priority; prio.setAttribute('aria-label', 'Priority');
  prio.addEventListener('focus', () => prio.select());
  prio.addEventListener('keydown', (e) => { if (e.key === 'Enter') prio.blur(); });
  prio.addEventListener('change', () => {
    const n = Math.abs(parseInt(prio.value, 10));
    if (!Number.isInteger(n) || n < 1) { toast('Priority must be a whole number of 1 or more.'); prio.value = item.priority; return; }
    const finalP = setPriority(item.id, n);
    persist(); renderList();
    if (enabled && finalP !== n) toast(`Moved to the last position (${finalP}).`);
  });

  const text = document.createElement('div');
  text.className = 'row-text'; text.textContent = item.text;

  const sw = document.createElement('label');
  sw.className = 'switch'; sw.title = enabled ? 'Disable' : 'Enable';
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = enabled; cb.setAttribute('aria-label', 'Enabled');
  cb.addEventListener('change', () => {
    if (cb.checked) enableItem(item.id); else disableItem(item.id);
    persist();
    setTimeout(renderList, 180);                  // let the switch animate first
  });
  sw.append(cb, document.createElement('span'));

  li.append(handle, prio, text, sw);
  if (enabled) handle.addEventListener('pointerdown', (e) => startDrag(e, li));
  return li;
}

function renderList() {
  const act = enabledItems(), dis = disabledItems();
  const al = $('#activeList'), dl = $('#disabledList');
  al.innerHTML = ''; dl.innerHTML = '';
  act.forEach((i) => al.appendChild(makeRow(i, true)));
  dis.forEach((i) => dl.appendChild(makeRow(i, false)));
  if (!act.length) al.innerHTML = '<li class="empty-row">No active items.</li>';
  if (!dis.length) dl.innerHTML = '<li class="empty-row">Nothing disabled.</li>';
  $('#activeCount').textContent = act.length;
  $('#disabledCount').textContent = dis.length;
}

/* Touch-friendly drag & drop (no library needed) */
function startDrag(e, row) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  const list = $('#activeList'), scroller = $('#listView');
  const handle = e.currentTarget;
  const rect = row.getBoundingClientRect();
  const offsetY = e.clientY - rect.top;
  const before = [...list.children].map((r) => r.dataset.id).join();

  const ph = document.createElement('li');
  ph.className = 'row-placeholder'; ph.style.height = rect.height + 'px';
  row.after(ph);
  Object.assign(row.style, { top: rect.top + 'px', left: rect.left + 'px', width: rect.width + 'px' });
  row.classList.add('dragging');
  handle.setPointerCapture(e.pointerId);

  let lastY = e.clientY, raf = null;
  const place = () => {
    row.style.top = (lastY - offsetY) + 'px';
    const others = [...list.children].filter((r) => r !== row && r !== ph);
    const target = others.find((r) => { const b = r.getBoundingClientRect(); return lastY < b.top + b.height / 2; });
    if (target) list.insertBefore(ph, target); else list.appendChild(ph);
  };
  const autoScroll = () => {
    const b = scroller.getBoundingClientRect();
    const edge = 70;
    let v = 0;
    if (lastY < b.top + edge) v = -Math.ceil((b.top + edge - lastY) / 6);
    else if (lastY > b.bottom - edge) v = Math.ceil((lastY - (b.bottom - edge)) / 6);
    if (v) { scroller.scrollTop += v; place(); }
    raf = requestAnimationFrame(autoScroll);
  };
  raf = requestAnimationFrame(autoScroll);

  const move = (ev) => { if (ev.pointerId !== e.pointerId) return; ev.preventDefault(); lastY = ev.clientY; place(); };
  const up = (ev) => {
    if (ev.pointerId !== e.pointerId) return;
    cancelAnimationFrame(raf);
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', up);
    handle.removeEventListener('pointercancel', up);
    ph.replaceWith(row);
    row.classList.remove('dragging');
    row.removeAttribute('style');
    const ids = [...list.children].map((r) => r.dataset.id);
    if (ids.join() !== before) {
      renumber(ids.map(findItem));
      persist();
    }
    renderList();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

/* ---------- Data panel ---------- */
async function renderPanel() {
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  let usage = '–';
  if (navigator.storage && navigator.storage.estimate) {
    try { const est = await navigator.storage.estimate(); usage = (est.usage / 1024).toFixed(0) + ' KB used'; } catch { /* ignore */ }
  }
  const rows = [
    ['Items', `${enabledItems().length} active · ${disabledItems().length} disabled`],
    ['Installed app', isStandalone() ? 'Yes' : 'No (running in browser)'],
    ['Persistent storage', persisted ? 'Granted ✓' : 'Not granted'],
    ['Offline ready', navigator.serviceWorker && navigator.serviceWorker.controller ? 'Yes ✓' : 'Not yet (reopen app once online)'],
    ['Storage', usage]
  ];
  $('#statusList').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');

  await loadBackups();
  const ul = $('#backupList');
  ul.innerHTML = '';
  if (!state.backups.length) ul.innerHTML = '<li class="muted">No backups yet. One is created automatically each time you initiate or restore data.</li>';
  state.backups.forEach((b) => {
    const li = document.createElement('li');
    const when = new Date(b.createdAt).toLocaleString();
    li.innerHTML = `<div><b>${esc(when)}</b> · ${b.items.length} items</div><div class="muted small">${esc(b.reason || '')}</div>`;
    const acts = document.createElement('div'); acts.className = 'b-actions';
    const mk = (label, fn, cls) => { const btn = document.createElement('button'); btn.textContent = label; if (cls) btn.className = cls; btn.onclick = fn; acts.appendChild(btn); };
    mk('Restore', () => restoreItems(b.items, `backup of ${when}`));
    mk('Save to Files', () => exportBackup(b));
    mk('Delete', async () => {
      if (!(await ask('Delete backup?', `<p>Delete the backup from ${esc(when)}? This cannot be undone.</p>`, 'Delete'))) return;
      await tx(['backups'], 'readwrite', (t) => t.objectStore('backups').delete(b.id));
      renderPanel();
    }, 'del');
    li.appendChild(acts);
    ul.appendChild(li);
  });

  let swVer = '';
  if (navigator.serviceWorker && navigator.serviceWorker.controller) {
    swVer = await new Promise((res) => {
      const onMsg = (ev) => { if (ev.data && ev.data.version) { navigator.serviceWorker.removeEventListener('message', onMsg); res(ev.data.version); } };
      navigator.serviceWorker.addEventListener('message', onMsg);
      navigator.serviceWorker.controller.postMessage('GET_VERSION');
      setTimeout(() => res(''), 800);
    });
  }
  $('#versionInfo').textContent = `App ${APP_VERSION}${swVer ? ' · cache ' + swVer : ''}`;
}

/* =========================================================
   8. Service worker (offline + updates)
   ========================================================= */
let updateRequested = false;
function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const showUpdate = (w) => {
      $('#updateBanner').hidden = false;
      $('#updateBtn').onclick = () => { updateRequested = true; w.postMessage('SKIP_WAITING'); };
    };
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdate(nw);
      });
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch((e) => console.warn('SW registration failed', e));

  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !updateRequested) return;   // only reload when the user tapped "Reload"
    reloaded = true; location.reload();
  });
}

/* =========================================================
   9. Wire up
   ========================================================= */
async function init() {
  try {
    db = await openDB();
    state.items = await getAll('items');
    state.mode = (await getMeta('mode')) || 'slides';
    state.currentId = (await getMeta('currentId')) || null;
    state.lastIndex = (await getMeta('lastIndex')) || 0;
  } catch (e) {
    console.error(e);
    toast('Local storage is unavailable: ' + e.message);
  }

  $('#modeSlides').onclick = () => setMode('slides');
  $('#modeList').onclick = () => setMode('list');
  $('#prevBtn').onclick = () => go(-1);
  $('#nextBtn').onclick = () => go(1);
  $('#disableCurrentBtn').onclick = disableCurrent;
  setupSwipe();

  document.querySelectorAll('[data-action="initiate"]').forEach((b) => { b.onclick = () => { $('#txtInput').value = ''; $('#txtInput').click(); }; });
  $('#txtInput').onchange = (e) => { const f = e.target.files[0]; if (f) { $('#dataPanel').close(); initiateFromFile(f); } };
  $('#jsonInput').onchange = (e) => { const f = e.target.files[0]; if (f) { $('#dataPanel').close(); importBackupFile(f); } };
  $('#importBackupBtn').onclick = () => { $('#jsonInput').value = ''; $('#jsonInput').click(); };
  $('#exportCurrentBtn').onclick = exportCurrent;

  $('#menuBtn').onclick = () => { $('#dataPanel').showModal(); renderPanel(); };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  $('#dataPanel').addEventListener('click', (e) => { if (e.target === $('#dataPanel')) $('#dataPanel').close(); });

  if (isIOS() && !isStandalone() && !localStorage.getItem('installHintDismissed')) $('#installBanner').hidden = false;
  $('#installDismiss').onclick = () => { $('#installBanner').hidden = true; localStorage.setItem('installHintDismissed', '1'); };

  render();
  requestPersistence();
  setupServiceWorker();
}

document.addEventListener('DOMContentLoaded', init);
