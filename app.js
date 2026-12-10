/* Priority List – offline PWA  (v2.5)
 * Data model (IndexedDB "priority-list"):
 *   items   : { id, label, location, block, floor, unit, note, priority, flagged }
 *             flagged = true/false, independent of priority (disable / enable never change it)
 *             priority > 0 = enabled, priority < 0 = disabled (-original)
 *   backups : { id(auto), createdAt, reason, items[] }
 *   meta    : key/value  (mode, currentId, lastIndex, filters, grid)
 *             mode = 'slides' | 'list' | 'grid';  grid = { location, block, zoom } used by Grid mode
 *             filters = { status?: 'active'|'disabled', location?, block?, floor?, unit? }
 * Day/Night choice is kept in localStorage('theme') so it applies before first paint.
 */
'use strict';

const APP_VERSION = '2.7.0';
const DB_NAME = 'priority-list';
const DB_VERSION = 1;
const ATTRS = ['location', 'block', 'floor', 'unit'];
const COLUMNS = ['label', ...ATTRS, 'note', 'priority'];           // Excel columns (note + priority optional)
const ATTR_LABEL = { label: 'Label', location: '屋苑', block: '座', floor: '樓層', unit: '單位', note: '詳情', priority: 'Priority' };
const HEADER_ALIASES = {
  label: ['label', 'name', 'item', 'title'],
  location: ['location', 'site'],
  block: ['block', 'building'],
  floor: ['floor', 'level1', 'layeri', 'layerone'],
  unit: ['unit', 'level2', 'layerii', 'layertwo'],
  note: ['note', 'notes', 'remark', 'remarks', 'description', 'comment', 'comments'],
  priority: ['priority', 'prio', 'order', 'rank', 'sequence', 'sortorder']
};
const THEME_BAR = { light: '#ffffff', dark: '#1c2128' };

const MODES = ['slides', 'list', 'grid'];
const state = { items: [], mode: 'slides', currentId: null, lastIndex: 0, backups: [], filters: {}, grid: { location: null, block: null, zoom: 1 } };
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

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const str = (v) => (v === undefined || v === null ? '' : String(v));
const clean = (v) => str(v).replace(/\u00a0/g, ' ').trim();

function normalizeItem(i) {
  return {
    id: str(i.id) || newId(),
    label: clean(i.label !== undefined ? i.label : i.text),
    location: clean(i.location), block: clean(i.block), floor: clean(i.floor), unit: clean(i.unit),
    note: str(i.note).trim(),
    priority: Number(i.priority),
    flagged: i.flagged === true || i.flagged === 'true' || i.flagged === 1
  };
}
const cloneItems = (arr) => arr.map(normalizeItem);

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

function renumber(ordered) { ordered.forEach((it, idx) => { it.priority = idx + 1; }); }

function reorderSubset(newVisibleIds) {
  const full = enabledItems();
  const visible = new Set(newVisibleIds);
  const slots = [];
  full.forEach((it, idx) => { if (visible.has(it.id)) slots.push(idx); });
  newVisibleIds.forEach((id, k) => { full[slots[k]] = findItem(id); });
  renumber(full);
}

function disableItem(id) {
  const it = findItem(id);
  if (!it || it.priority < 0) return;
  it.priority = -Math.abs(it.priority);
}

function enableItem(id) {
  const it = findItem(id);
  if (!it || it.priority > 0) return;
  const p = Math.abs(it.priority);
  const enabled = enabledItems();
  if (enabled.some((e) => e.priority === p)) {
    enabled.forEach((e) => { if (e.priority >= p) e.priority += 1; });
  }
  it.priority = p;
}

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
   3. Excel parsing + "Initiate data"
   ========================================================= */
const normHeader = (h) => clean(h).toLowerCase().replace(/[\s_\-.:#()]/g, '');
const colLetter = (i) => { let s = ''; i += 1; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

function mapHeader(row) {
  const norm = (row || []).map(normHeader);
  const map = {};
  const used = new Set();
  // pass 1: exact alias
  COLUMNS.forEach((c) => {
    const idx = norm.findIndex((h, i) => !used.has(i) && HEADER_ALIASES[c].includes(h));
    if (idx >= 0) { map[c] = idx; used.add(idx); }
  });
  // pass 2: starts with column name, e.g. "Location (Building)", "Priority No."
  COLUMNS.forEach((c) => {
    if (map[c] !== undefined) return;
    const idx = norm.findIndex((h, i) => !used.has(i) && h && h.startsWith(c));
    if (idx >= 0) { map[c] = idx; used.add(idx); }
  });
  // pass 3: contains the name, e.g. "Item Label", "Display Order"
  COLUMNS.forEach((c) => {
    if (map[c] !== undefined) return;
    const idx = norm.findIndex((h, i) => !used.has(i) && h && HEADER_ALIASES[c].some((a) => a.length >= 4 && h.includes(a)));
    if (idx >= 0) { map[c] = idx; used.add(idx); }
  });
  return map;
}

function rowsToRecords(rows) {
  let headerIdx = -1, colMap = null, headerNames = [];
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const m = mapHeader(rows[r]);
    const found = Object.keys(m).length;
    if (m.label !== undefined || found >= 3) {
      if (m.label === undefined) {
        const usedIdx = new Set(Object.values(m));
        const first = (rows[r] || []).findIndex((v, i) => !usedIdx.has(i) && clean(v));
        if (first < 0) continue;
        m.label = first;
      }
      headerIdx = r; colMap = m; headerNames = rows[r] || []; break;
    }
  }
  let positional = false;
  if (headerIdx < 0) {
    // No header row: columns A–G = label, location, block, floor, unit, note, priority
    positional = true;
    colMap = {}; COLUMNS.forEach((c, i) => { colMap[c] = i; });
    const firstNonEmpty = rows.findIndex((r) => r && r.some((v) => clean(v)));
    headerIdx = firstNonEmpty - 1;
  }
  const missing = COLUMNS.filter((c) => colMap[c] === undefined);
  const records = [];
  let skipped = 0;
  for (let r = headerIdx + 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const get = (c) => (colMap[c] !== undefined ? clean(row[colMap[c]]) : '');
    const rec = {};
    COLUMNS.forEach((c) => { rec[c] = get(c); });
    if (!rec.label) { if (row.some((v) => clean(v))) skipped++; continue; }
    records.push(rec);
  }
  const blankCols = ATTRS.filter((c) => colMap[c] !== undefined && records.length && records.every((r) => !r[c]));
  const hasPriorityCol = colMap.priority !== undefined && records.some((r) => r.priority !== '');
  const mapping = COLUMNS.map((c) => ({
    field: c,
    source: colMap[c] === undefined ? null : `${colLetter(colMap[c])}${positional ? '' : ` “${clean(headerNames[colMap[c]])}”`}`
  }));
  return { records, missing, skipped, positional, blankCols, mapping, hasPriorityCol };
}

/** Read a priority cell: number, null (blank) or NaN (not usable: text or 0). */
function parsePriorityCell(raw) {
  const s = clean(raw).replace(/,/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) && n !== 0 ? n : NaN;
}

/**
 * Turn Excel records into items with final priorities.
 *  - positive number : enabled; sorted by the number (ties keep row order), then renumbered 1..n
 *  - negative number : disabled; keeps its value as -original (rounded to a whole number)
 *  - blank / invalid : enabled, placed after the numbered items in row order
 *  - no priority column at all : row order (same as before)
 */
function assignPriorities(records) {
  const rows = records.map((r, row) => ({ r, row, p: parsePriorityCell(r.priority) }));
  const numbered = rows.filter((x) => typeof x.p === 'number' && x.p > 0).sort((a, b) => a.p - b.p || a.row - b.row);
  const unnumbered = rows.filter((x) => x.p === null || Number.isNaN(x.p));
  const disabled = rows.filter((x) => typeof x.p === 'number' && x.p < 0);

  const stats = {
    numbered: numbered.length,
    blank: rows.filter((x) => x.p === null).length,
    invalid: rows.filter((x) => Number.isNaN(x.p)).map((x) => x.r.priority),
    disabled: disabled.length,
    renumbered: false
  };

  const make = (x, priority) => ({
    id: newId(),
    label: x.r.label, location: x.r.location, block: x.r.block, floor: x.r.floor, unit: x.r.unit,
    note: x.r.note, priority, flagged: false,
    sourcePriority: x.r.priority                     // only used for the preview; not stored
  });

  const items = [];
  [...numbered, ...unnumbered].forEach((x, i) => {
    if (typeof x.p === 'number' && x.p !== i + 1) stats.renumbered = true;
    items.push(make(x, i + 1));
  });
  disabled.forEach((x) => items.push(make(x, -Math.max(1, Math.round(Math.abs(x.p))))));
  return { items, stats };
}

async function replaceDataset(newItems, reason) {
  await saveChain;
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
    t.objectStore('meta').put({}, 'filters');
  });
  state.items = newItems;
  state.currentId = first ? first.id : null;
  state.lastIndex = 0;
  state.filters = {};
  await loadBackups();
  return current.length;
}

/** Preview of the first items in their FINAL order (enabled by priority, then disabled). */
function previewTable(items, mapping, showSource) {
  const head = mapping.map((m) => `<th>${esc(ATTR_LABEL[m.field])}<small>${m.source ? 'from ' + esc(m.source) : (m.field === 'priority' ? 'from row order' : 'not found')}</small></th>`).join('');
  const ordered = [...items.filter((i) => i.priority > 0), ...items.filter((i) => i.priority < 0)];
  const cell = (it, c) => {
    if (c === 'priority') {
      const src = clean(it.sourcePriority);
      const changed = showSource && src !== String(it.priority);
      return `<td><b>${it.priority}</b>${it.priority < 0 ? ' (disabled)' : ''}${changed ? ` <span class="muted">← ${src === '' ? 'blank' : esc(src)}</span>` : ''}</td>`;
    }
    return it[c] ? `<td>${esc(it[c])}</td>` : '<td class="blank">blank</td>';
  };
  const body = ordered.slice(0, 6).map((it) => '<tr>' + COLUMNS.map((c) => cell(it, c)).join('') + '</tr>').join('');
  return `<div class="map-table-wrap"><table class="map-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>
          ${items.length > 6 ? `<p class="muted small">…and ${items.length - 6} more items (shown in final priority order).</p>` : ''}`;
}

async function initiateFromFile(file) {
  let parsed;
  try {
    const rows = await XlsxReader.read(await file.arrayBuffer());
    parsed = rowsToRecords(rows);
  } catch (e) {
    console.error(e);
    await ask('Cannot read this file', `<p>${esc(e.message || e)}</p>`, 'OK', 'Close');
    return;
  }
  const { records, missing, skipped, positional, blankCols, mapping, hasPriorityCol } = parsed;
  if (!records.length) { toast('No rows with a label were found.'); return; }

  const { items: newItems, stats } = hasPriorityCol
    ? assignPriorities(records)
    : assignPriorities(records.map((r) => ({ ...r, priority: '' })));   // no column → row order

  const warnings = [];
  const infos = [];
  if (positional) warnings.push('No header row was found, so columns A–G were read as label, location, block, floor, unit, note, priority.');
  const missingRequired = missing.filter((c) => c !== 'note' && c !== 'priority');
  if (missingRequired.length) warnings.push(`Column(s) not found: <b>${missingRequired.map((c) => esc(ATTR_LABEL[c])).join(', ')}</b> – they will be blank and can’t be used to filter.`);
  if (blankCols.length) warnings.push(`Column(s) with no values: <b>${blankCols.map((c) => esc(ATTR_LABEL[c])).join(', ')}</b>.`);
  if (skipped) warnings.push(`${skipped} row(s) without a label will be skipped.`);

  if (hasPriorityCol) {
    infos.push(`Order is taken from the <b>Priority</b> column.`);
    if (stats.renumbered) infos.push('Active items are renumbered <b>1, 2, 3…</b> in that order, so gaps, duplicates and decimals are removed. Duplicates keep their row order.');
    if (stats.blank) infos.push(`${stats.blank} item(s) with a blank priority are placed after the numbered items, in row order.`);
    if (stats.disabled) infos.push(`${stats.disabled} item(s) with a negative priority will be loaded as <b>disabled</b>.`);
    if (stats.invalid.length) {
      const ex = [...new Set(stats.invalid)].slice(0, 3).map((v) => `“${esc(v)}”`).join(', ');
      warnings.push(`${stats.invalid.length} priority value(s) aren’t usable numbers (e.g. ${ex}; 0 isn’t allowed). Those items are placed after the numbered items.`);
    }
  } else {
    infos.push('No priority values found, so <b>row order</b> sets the priority (first row = 1).');
  }
  const withNotes = records.filter((r) => r.note).length;

  const ok = await ask('Initiate data?',
    `<p>Found <b>${records.length}</b> items in “${esc(file.name)}”${withNotes ? `, ${withNotes} with notes` : ''}. Please check the columns below are read correctly.</p>
     ${warnings.map((w) => `<p class="warn">⚠︎ ${w}</p>`).join('')}
     ${infos.map((t) => `<p class="small">ℹ︎ ${t}</p>`).join('')}
     ${previewTable(newItems, mapping, hasPriorityCol)}
     <p>${state.items.length
        ? `The current <b>${state.items.length}</b> items (including their notes) will be <b>backed up</b>, then the dataset will be <b>completely replaced</b>.`
        : 'This will become the new dataset.'}</p>`, 'Replace data');
  if (!ok) return;

  newItems.forEach((i) => { delete i.sourcePriority; });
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

async function downloadJSON(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  const file = new File([blob], filename, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const exportPayload = (items, extra = {}) => ({ app: 'priority-list', format: 2, exportedAt: new Date().toISOString(), ...extra, items: cloneItems(items) });
function exportCurrent() { downloadJSON(exportPayload(state.items), `priority-list-data-${stamp()}.json`); }
function exportBackup(b) {
  downloadJSON(exportPayload(b.items, { backupCreatedAt: b.createdAt, reason: b.reason }),
    `priority-list-backup-${stamp(new Date(b.createdAt))}.json`);
}

function validateItems(arr) {
  if (!Array.isArray(arr)) throw new Error('File has no "items" list.');
  return arr.map((raw) => {
    const i = normalizeItem(raw);
    if (!i.label || !Number.isInteger(i.priority) || i.priority === 0) throw new Error('Invalid item in file.');
    return i;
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
   6. Day / Night theme
   ========================================================= */
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
function themeChoice() { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } }
const effectiveTheme = () => { const c = themeChoice(); return c === 'auto' ? (darkQuery.matches ? 'dark' : 'light') : c; };

function applyTheme(choice) {
  try { if (choice === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', choice); } catch { /* ignore */ }
  if (choice === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', choice);
  updateThemeUI();
}
function updateThemeUI() {
  const eff = effectiveTheme();
  const btn = $('#themeBtn');
  btn.textContent = eff === 'dark' ? '☀︎' : '☾';
  btn.setAttribute('aria-label', eff === 'dark' ? 'Switch to day mode' : 'Switch to night mode');
  btn.title = eff === 'dark' ? 'Day mode' : 'Night mode';
  document.querySelector('meta[name="theme-color"]').setAttribute('content', THEME_BAR[eff]);
  const choice = themeChoice();
  document.querySelectorAll('[data-theme-choice]').forEach((b) => b.setAttribute('aria-checked', b.dataset.themeChoice === choice));
}

/* =========================================================
   7. UI helpers
   ========================================================= */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 40) => (s.length > n ? s.slice(0, n) + '…' : s);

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

function makeEditButton(item) {
  const b = document.createElement('button');
  b.className = 'edit-btn';
  b.type = 'button';
  b.textContent = 'Edit';
  b.setAttribute('aria-label', `Edit note for ${item.label}`);
  return b;
}

/* ---------- Flag ----------
   A flag is a separate on/off mark. Disabling / enabling a record never changes it. */
const FLAG_SVG = '<svg class="flag-ico" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 21V4" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" fill="none"/><path d="M6 4.5h11.5l-2.6 4.2 2.6 4.3H6z" fill="currentColor"/></svg>';

function toggleFlag(id) {
  const it = findItem(id);
  if (!it) return;
  it.flagged = !it.flagged;
  persist();
  rerender();
  toast(`${it.flagged ? 'Flagged' : 'Unflagged'} “${short(it.label)}”`);
}

/** Round flag button used in List rows. */
function makeFlagButton(item) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'flag-btn' + (item.flagged ? ' on' : '');
  b.innerHTML = FLAG_SVG;
  b.setAttribute('aria-pressed', item.flagged);
  b.setAttribute('aria-label', `${item.flagged ? 'Remove flag from' : 'Flag'} ${item.label}`);
  b.title = item.flagged ? 'Remove flag' : 'Flag';
  b.addEventListener('click', () => toggleFlag(item.id));
  return b;
}

function editNote(id) {
  const it = findItem(id);
  if (!it) return;
  const dlg = $('#noteDialog');
  $('#noteFor').textContent = it.label;
  $('#noteInput').value = it.note;
  $('#noteClear').hidden = !it.note;
  dlg.returnValue = '';
  const done = () => {
    dlg.removeEventListener('close', done);
    let next = null;
    if (dlg.returnValue === 'save') next = $('#noteInput').value.trim();
    if (dlg.returnValue === 'clear') next = '';
    if (next === null || next === it.note) return;
    it.note = next;
    persist();
    rerender();
  };
  dlg.addEventListener('close', done);
  dlg.showModal();
  setTimeout(() => $('#noteInput').focus(), 50);
}

/* =========================================================
   8. Rendering
   ========================================================= */
function setMode(mode) {
  const from = state.mode;
  state.mode = mode;
  setMeta('mode', mode);
  if (mode === 'slides' && from !== 'slides') goToFirstSlide();   // always start at priority 1
  render();
}

/** Point Slide mode at the first active item (lowest priority number). */
function goToFirstSlide() {
  const first = enabledItems()[0];
  state.currentId = first ? first.id : null;
  state.lastIndex = 0;
  setMeta('currentId', state.currentId);
  setMeta('lastIndex', 0);
}

function render() {
  const has = state.items.length > 0;
  $('#emptyView').hidden = has;
  $('#slidesView').hidden = !has || state.mode !== 'slides';
  $('#listView').hidden = !has || state.mode !== 'list';
  $('#gridView').hidden = !has || state.mode !== 'grid';
  $('#modeSlides').setAttribute('aria-selected', state.mode === 'slides');
  $('#modeList').setAttribute('aria-selected', state.mode === 'list');
  $('#modeGrid').setAttribute('aria-selected', state.mode === 'grid');
  if (!has) return;
  rerender();
}

/** Redraw only the view of the current mode (and the grid detail popup if open). */
function rerender() {
  if (state.mode === 'slides') renderSlides();
  else if (state.mode === 'grid') { renderGrid(); if ($('#gridDetailDialog').open) renderGridDetail(); }
  else renderList();
}

/* ---------- Slide mode ---------- */
function currentIndex(list) {
  let idx = list.findIndex((i) => i.id === state.currentId);
  if (idx === -1) {
    idx = Math.min(state.lastIndex, list.length - 1);
    if (idx >= 0) { state.currentId = list[idx].id; setMeta('currentId', state.currentId); }
  }
  return idx;
}

let suppressClickUntil = 0;
function fillSlide(el, item) {
  el.innerHTML = '';
  const card = document.createElement('div');
  card.className = 'slide-card' + (item ? '' : ' slide-empty') + (item && item.flagged ? ' is-flagged' : '');
  if (item) {
    const badges = document.createElement('div');
    badges.className = 'slide-badges';
    const badge = document.createElement('div');
    badge.className = 'slide-badge'; badge.textContent = 'Priority ' + item.priority;
    badges.appendChild(badge);
    if (item.flagged) {
      const fb = document.createElement('div');
      fb.className = 'slide-badge slide-flag';
      fb.innerHTML = FLAG_SVG + '<span>Flagged</span>';
      badges.appendChild(fb);
    }
    const txt = document.createElement('div');
    txt.className = 'slide-text'; txt.textContent = item.label;
    card.append(badges, txt);
    if (item.note) {
      const note = document.createElement('div');
      note.className = 'slide-note'; note.textContent = item.note;
      card.appendChild(note);
    }
    const edit = makeEditButton(item);
    edit.addEventListener('click', () => { if (Date.now() > suppressClickUntil) editNote(item.id); });
    card.appendChild(edit);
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
function go(dir) {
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
  setTimeout(finish, 400);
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
  state.lastIndex = idx;
  state.currentId = null;
  persist();
  renderSlides();
  setMeta('lastIndex', state.lastIndex);
  toast(`Disabled “${short(item.label)}”`);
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
    s.dx = blocked ? dx / 3 : dx;
    setTrack(s.dx, false);
  });
  const end = (e) => {
    if (!s || e.pointerId !== s.id) return;
    const { dx, axis, t } = s; s = null;
    if (axis !== 'x') return;
    suppressClickUntil = Date.now() + 350;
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

/* ---------- Filtering (list mode) ---------- */
const hasKey = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const STATUS_LABEL = { active: 'Active', disabled: 'Disabled' };
const activeFilterKeys = (f = state.filters) => ATTRS.filter((k) => hasKey(f, k));
const hasStatus = (f = state.filters) => f.status === 'active' || f.status === 'disabled';
const statusOf = (item) => (item.priority > 0 ? 'active' : 'disabled');
function matches(item, filters = state.filters, except = null) {
  if (except !== 'status' && hasStatus(filters) && statusOf(item) !== filters.status) return false;
  return activeFilterKeys(filters).every((k) => k === except || clean(item[k]) === filters[k]);
}
const filterCount = (f = state.filters) => activeFilterKeys(f).length + (hasStatus(f) ? 1 : 0);
const isFiltered = () => filterCount() > 0;
const naturalSort = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

function distinctValues(field, filters) {
  const counts = new Map();
  state.items.forEach((it) => {
    if (!matches(it, filters, field)) return;
    const v = clean(it[field]);
    counts.set(v, (counts.get(v) || 0) + 1);
  });
  if (hasKey(filters, field) && !counts.has(filters[field])) counts.set(filters[field], 0);
  return [...counts.entries()].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : naturalSort(a[0], b[0])));
}
const columnIsEmpty = (field) => state.items.every((it) => !clean(it[field]));

let draftFilters = {};
function openFilter() {
  draftFilters = { ...state.filters };
  renderFilterFields();
  $('#filterDialog').showModal();
}
function renderFilterFields() {
  const box = $('#filterFields');
  box.innerHTML = '';
  const emptyCols = ATTRS.filter(columnIsEmpty);
  const note = $('#filterNoData');
  if (emptyCols.length === ATTRS.length) {
    note.hidden = false;
    note.innerHTML = 'Your current items have <b>no location, block, floor or unit values</b> (for example, data carried over from the older text version, or an Excel file whose column names weren’t recognised). Use <b>⋯ → Initiate data</b> with your Excel file to load these columns.';
  } else note.hidden = true;

  // Status (Active / Disabled)
  {
    const lab = document.createElement('label');
    lab.textContent = 'Status';
    const sel = document.createElement('select');
    sel.dataset.field = 'status';
    const pool = state.items.filter((it) => matches(it, draftFilters, 'status'));
    const nAct = pool.filter((it) => statusOf(it) === 'active').length;
    sel.appendChild(new Option(`All (${pool.length})`, 'all'));
    sel.appendChild(new Option(`Active (${nAct})`, 'active'));
    sel.appendChild(new Option(`Disabled (${pool.length - nAct})`, 'disabled'));
    sel.value = hasStatus(draftFilters) ? draftFilters.status : 'all';
    sel.classList.toggle('active', hasStatus(draftFilters));
    sel.addEventListener('change', () => {
      if (sel.value === 'all') delete draftFilters.status; else draftFilters.status = sel.value;
      renderFilterFields();
    });
    lab.appendChild(sel);
    box.appendChild(lab);
  }

  ATTRS.forEach((field) => {
    const lab = document.createElement('label');
    lab.textContent = ATTR_LABEL[field];
    const sel = document.createElement('select');
    sel.dataset.field = field;
    const values = distinctValues(field, draftFilters);
    sel.appendChild(new Option('All', 'all'));
    values.forEach(([val, n], i) => {
      const o = new Option(`${val === '' ? '(blank)' : val} (${n})`, 'v' + i);
      o.dataset.raw = val;
      sel.appendChild(o);
    });
    if (hasKey(draftFilters, field)) {
      const i = values.findIndex(([v]) => v === draftFilters[field]);
      sel.value = i >= 0 ? 'v' + i : 'all';
    } else sel.value = 'all';
    sel.classList.toggle('active', hasKey(draftFilters, field));
    sel.addEventListener('change', () => {
      const opt = sel.options[sel.selectedIndex];
      if (!opt || opt.value === 'all') delete draftFilters[field];
      else draftFilters[field] = opt.dataset.raw;
      renderFilterFields();
    });
    lab.appendChild(sel);
    if (columnIsEmpty(field) && emptyCols.length !== ATTRS.length) {
      const h = document.createElement('span');
      h.className = 'field-hint';
      h.textContent = 'No values in this column in your data.';
      lab.appendChild(h);
    }
    box.appendChild(lab);
  });
  const n = state.items.filter((i) => matches(i, draftFilters)).length;
  $('#filterPreview').textContent = `${n} of ${state.items.length} items match`;
}
function applyFilters(f) {
  state.filters = { ...f };
  setMeta('filters', state.filters);
  renderList();
}

function renderFilterBar() {
  const keys = activeFilterKeys();
  const total = filterCount();
  $('#filterCount').hidden = !total;
  $('#filterCount').textContent = total;
  const chips = $('#filterChips');
  chips.innerHTML = '';
  if (hasStatus()) {
    const c = document.createElement('button');
    c.className = 'chip';
    c.innerHTML = `Status: <b>${STATUS_LABEL[state.filters.status]}</b> ✕`;
    c.setAttribute('aria-label', 'Remove status filter');
    c.onclick = () => { const f = { ...state.filters }; delete f.status; applyFilters(f); };
    chips.appendChild(c);
  }
  keys.forEach((k) => {
    const c = document.createElement('button');
    c.className = 'chip';
    c.innerHTML = `${esc(ATTR_LABEL[k])}: <b>${esc(state.filters[k] === '' ? '(blank)' : state.filters[k])}</b> ✕`;
    c.setAttribute('aria-label', `Remove filter ${ATTR_LABEL[k]}`);
    c.onclick = () => { const f = { ...state.filters }; delete f[k]; applyFilters(f); };
    chips.appendChild(c);
  });
  if (total > 1) {
    const clr = document.createElement('button');
    clr.className = 'link-btn'; clr.textContent = 'Clear all';
    clr.onclick = () => applyFilters({});
    chips.appendChild(clr);
  }
  const shown = state.items.filter((i) => matches(i)).length;
  $('#filterSummary').hidden = !total;
  $('#filterSummary').textContent = `Showing ${shown} of ${state.items.length} items. Dragging reorders the shown items among themselves.`;
}

/* ---------- List mode ---------- */
function makeRow(item, enabled) {
  const li = document.createElement('li');
  li.className = 'row' + (item.flagged ? ' is-flagged' : ''); li.dataset.id = item.id;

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

  const main = document.createElement('div');
  main.className = 'row-main';
  const text = document.createElement('span');
  text.className = 'row-text'; text.textContent = item.label;
  main.appendChild(text);
  if (item.note) {
    const note = document.createElement('span');
    note.className = 'row-note'; note.textContent = item.note;
    main.appendChild(note);
  }

  const edit = makeEditButton(item);
  edit.addEventListener('click', () => editNote(item.id));

  const sw = document.createElement('label');
  sw.className = 'switch'; sw.title = enabled ? 'Disable' : 'Enable';
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = enabled; cb.setAttribute('aria-label', 'Enabled');
  cb.addEventListener('change', () => {
    if (cb.checked) enableItem(item.id); else disableItem(item.id);
    persist();
    setTimeout(renderList, 180);
  });
  sw.append(cb, document.createElement('span'));

  li.append(handle, prio, main, makeFlagButton(item), edit, sw);
  if (enabled) handle.addEventListener('pointerdown', (e) => startDrag(e, li));
  return li;
}

function renderList() {
  renderFilterBar();
  const act = enabledItems().filter((i) => matches(i));
  const dis = disabledItems().filter((i) => matches(i));
  const al = $('#activeList'), dl = $('#disabledList');
  al.innerHTML = ''; dl.innerHTML = '';
  act.forEach((i) => al.appendChild(makeRow(i, true)));
  dis.forEach((i) => dl.appendChild(makeRow(i, false)));
  const f = isFiltered();
  if (!act.length) al.innerHTML = `<li class="empty-row">${f ? 'No active items match the filter.' : 'No active items.'}</li>`;
  if (!dis.length) dl.innerHTML = `<li class="empty-row">${f ? 'No disabled items match the filter.' : 'Nothing disabled.'}</li>`;
  $('#activeCount').textContent = act.length;
  $('#disabledCount').textContent = dis.length;
  $('#activeSection').hidden = state.filters.status === 'disabled';
  $('#disabledSection').hidden = state.filters.status === 'active';
}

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
    const ids = [...list.children].map((r) => r.dataset.id).filter(Boolean);
    if (ids.join() !== before) {
      reorderSubset(ids);
      persist();
    }
    renderList();
  };
  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', up);
  handle.addEventListener('pointercancel', up);
}

/* ---------- Grid mode ----------
   One grid per (location, block): floors down the side (y axis), units across the top (x axis).
   Single tap = detail popup · double tap = disable / enable the record(s) in that cell.
   − / + zoom the grid; the middle button shows the zoom % and fits the whole grid on screen. */
const DOUBLE_TAP_MS = 280;
const GRID_HIGHEST_FLOOR_ON_TOP = true;          // set to false to list floors top-down in ascending order
const ZOOM_LEVELS = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.15, 1.3, 1.5];
const ZOOM_MIN = ZOOM_LEVELS[0], ZOOM_MAX = ZOOM_LEVELS[ZOOM_LEVELS.length - 1];
const NOTE_MIN_ZOOM = 0.75;                      // below this, cells are too small, so notes are hidden
const BLANK_LABEL = '(blank)';
const showVal = (v) => (v === '' ? BLANK_LABEL : v);
const blankLast = (cmp) => (a, b) => (a === b ? 0 : a === '' ? 1 : b === '' ? -1 : cmp(a, b));
const distinctOf = (items, field, cmp = naturalSort) => [...new Set(items.map((i) => clean(i[field])))].sort(blankLast(cmp));
const cellLabel = (floor, unit) => `${floor || '?'}-${unit || '?'}`;
const cellKey = (floor, unit) => JSON.stringify([floor, unit]);
const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : 1));
// active records first (by priority), then disabled ones
const cellOrder = (a, b) => ((a.priority > 0) !== (b.priority > 0) ? (a.priority > 0 ? -1 : 1) : Math.abs(a.priority) - Math.abs(b.priority));

/** Axis labels: floor "2" -> "2/F", "G" -> "G/F" (values already ending in /F, F or "floor" are kept);
    unit "3" -> "Unit 3" (values already starting with "Unit" are kept). */
function floorAxisLabel(f) {
  if (f === '') return BLANK_LABEL;
  if (/(\/\s*F|\bfloor|\bfl\.?)$/i.test(f) || /^(F|L|FL)\s*\d+$/i.test(f) || /^\d+F$/i.test(f)) return f;
  return `${f}樓`;
}
function unitAxisLabel(u) {
  if (u === '') return BLANK_LABEL;
  return /^unit\b/i.test(u) ? u : `${u}室`;
}

/** Numeric height of common floor codes (LG, G, UG, 1, 2/F, B1 …) so floors stack like a building; null if unknown. */
function floorRank(v) {
  const f = v.toUpperCase().replace(/\s+/g, '');
  let m;
  if (/^-?\d+(\.\d+)?$/.test(f)) return Number(f);
  if ((m = f.match(/^(\d+)(\/?F|FL|FLOOR)?$/)) || (m = f.match(/^(?:F|L|FL)(\d+)$/))) return Number(m[1]);
  if (/^(G|GF|G\/F|GROUND)$/.test(f)) return 0;
  if (/^UG(\/?F)?$/.test(f)) return 0.5;
  if ((m = f.match(/^LG(\d*)(\/?F)?$/))) return -Number(m[1] || 1);
  if ((m = f.match(/^B(\d+)(\/?F)?$/))) return -Number(m[1]) - 0.5;
  return null;
}
function floorCompare(a, b) {
  const ra = floorRank(a), rb = floorRank(b);
  if (ra !== null && rb !== null && ra !== rb) return ra - rb;
  if (ra !== null && rb === null) return -1;
  if (ra === null && rb !== null) return 1;
  return naturalSort(a, b);
}

let gridCells = new Map();       // cellKey -> { floor, unit, ids[] } for the grid on screen
let gridDetailKey = null;        // cell shown in the detail popup
let gridTap = { key: null, timer: null };
let gridFitMode = false;         // true after "fit": re-fit when the window size changes

function saveGrid() { setMeta('grid', { ...state.grid }); }

/** Make sure the saved location / block still exist; fall back to the first one. */
function resolveGridSelection() {
  const locations = distinctOf(state.items, 'location');
  let loc = state.grid.location;
  if (!locations.includes(loc)) loc = locations[0];
  const inLoc = state.items.filter((i) => clean(i.location) === loc);
  const blocks = distinctOf(inLoc, 'block');
  let blk = state.grid.block;
  if (!blocks.includes(blk)) blk = blocks[0];
  if (loc !== state.grid.location || blk !== state.grid.block) {
    state.grid = { ...state.grid, location: loc, block: blk };
    saveGrid();
  }
  return { locations, inLoc, blocks, items: inLoc.filter((i) => clean(i.block) === blk) };
}

function selectGrid(location, block) {
  state.grid = { ...state.grid, location, block };
  saveGrid();
  renderGrid();
  $('#gridWrap').scrollTo(0, 0);
  if (gridFitMode) fitGrid();
}

/* ----- Zoom ----- */
function applyZoom(z) {
  const t = $('#gridTable');
  t.style.setProperty('--gz', z);
  t.classList.toggle('no-notes', z < NOTE_MIN_ZOOM);
  $('#zoomFit').textContent = Math.round(z * 100) + '%';
  $('#zoomIn').disabled = z >= ZOOM_MAX - 0.001;
  $('#zoomOut').disabled = z <= ZOOM_MIN + 0.001;
}
function setZoom(z, keepCentre = true) {
  const wrap = $('#gridWrap');
  const old = state.grid.zoom;
  z = clampZoom(Math.round(z * 100) / 100);
  // keep the point in the middle of the view in the middle after zooming
  const cx = (wrap.scrollLeft + wrap.clientWidth / 2) / Math.max(wrap.scrollWidth, 1);
  const cy = (wrap.scrollTop + wrap.clientHeight / 2) / Math.max(wrap.scrollHeight, 1);
  state.grid.zoom = z;
  applyZoom(z);
  if (keepCentre && old !== z) {
    wrap.scrollLeft = cx * wrap.scrollWidth - wrap.clientWidth / 2;
    wrap.scrollTop = cy * wrap.scrollHeight - wrap.clientHeight / 2;
  }
  saveGrid();
}
function stepZoom(dir) {
  gridFitMode = false;
  const z = state.grid.zoom;
  const next = dir > 0 ? ZOOM_LEVELS.find((l) => l > z + 0.001) : [...ZOOM_LEVELS].reverse().find((l) => l < z - 0.001);
  if (next !== undefined) setZoom(next);
}
/** Zoom so the entire grid (with headers) fits inside the grid area (never above 100%). */
function fitGrid() {
  const wrap = $('#gridWrap'), t = $('#gridTable');
  if (wrap.hidden || !wrap.clientWidth) return;
  let z = 1;
  applyZoom(z);
  for (let k = 0; k < 8; k++) {
    const r = Math.min((wrap.clientWidth - 2) / t.offsetWidth, (wrap.clientHeight - 2) / t.offsetHeight);
    if (r >= 1 || z <= ZOOM_MIN) break;
    z = Math.max(ZOOM_MIN, Math.min(z - 0.01, z * r));
    applyZoom(z);
  }
  setZoom(Math.floor(z * 100) / 100, false);
  wrap.scrollTo(0, 0);
  gridFitMode = true;
}

function renderGrid() {
  const noAttrs = ATTRS.every(columnIsEmpty);
  $('#gridEmpty').hidden = !noAttrs;
  $('#gridWrap').hidden = noAttrs;
  $('.grid-toolbar').hidden = noAttrs;
  if (noAttrs) {
    $('#gridEmpty').innerHTML = 'Your items have <b>no location, block, floor or unit values</b>, so there is no grid to show. Use <b>⋯ → Initiate data</b> with your Excel file to load these columns.';
  }
  const { locations, inLoc, blocks, items } = resolveGridSelection();

  // Location buttons
  const locBox = $('#gridLocations');
  locBox.innerHTML = '';
  locations.forEach((loc) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'loc-btn';
    const n = state.items.filter((i) => clean(i.location) === loc).length;
    b.innerHTML = `${esc(showVal(loc))} <span class="loc-count">${n}</span>`;
    b.setAttribute('aria-pressed', loc === state.grid.location);
    b.onclick = () => { if (loc !== state.grid.location) selectGrid(loc, null); };
    locBox.appendChild(b);
  });

  // Block tabs
  const tabBox = $('#gridBlocks');
  tabBox.innerHTML = '';
  blocks.forEach((blk) => {
    const t = document.createElement('button');
    t.type = 'button'; t.className = 'block-tab'; t.setAttribute('role', 'tab');
    const n = inLoc.filter((i) => clean(i.block) === blk).length;
    t.innerHTML = `${esc(showVal(blk))} <span class="loc-count">${n}</span>`;
    t.setAttribute('aria-selected', blk === state.grid.block);
    t.onclick = () => { if (blk !== state.grid.block) selectGrid(state.grid.location, blk); };
    tabBox.appendChild(t);
  });
  const sel = tabBox.querySelector('[aria-selected="true"]');
  if (sel) sel.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  // Grid: floors (rows) × units (columns)
  const floors = distinctOf(items, 'floor', GRID_HIGHEST_FLOOR_ON_TOP ? (a, b) => floorCompare(b, a) : floorCompare);
  const units = distinctOf(items, 'unit');
  gridCells = new Map();
  items.forEach((it) => {
    const f = clean(it.floor), u = clean(it.unit), k = cellKey(f, u);
    if (!gridCells.has(k)) gridCells.set(k, { floor: f, unit: u, ids: [] });
    gridCells.get(k).ids.push(it.id);
  });

  const table = $('#gridTable');
  table.innerHTML = '';
  const thead = document.createElement('thead');
  const hr = document.createElement('tr');
  hr.innerHTML = '<th class="corner" scope="col">樓層 \\ 單位</th>' +
    units.map((u) => `<th scope="col" class="unit-head" title="${esc(unitAxisLabel(u))}">${esc(unitAxisLabel(u))}</th>`).join('');
  thead.appendChild(hr);
  const tbody = document.createElement('tbody');
  floors.forEach((f) => {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row'; th.className = 'floor-head';
    th.textContent = th.title = floorAxisLabel(f);
    tr.appendChild(th);
    units.forEach((u) => {
      const td = document.createElement('td');
      const cell = gridCells.get(cellKey(f, u));
      td.appendChild(cell ? makeGridCell(cell) : makeMissingCell(f, u));
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.append(thead, tbody);
  applyZoom(state.grid.zoom);
}

function makeMissingCell(f, u) {
  const d = document.createElement('div');
  d.className = 'gcell missing';
  d.textContent = '-';
  d.setAttribute('aria-label', `${cellLabel(f, u)}: no record`);
  return d;
}

function makeGridCell(cell) {
  const recs = cell.ids.map(findItem).filter(Boolean).sort(cellOrder);
  const main = recs[0];
  const active = recs.some((r) => r.priority > 0);
  const flagged = recs.some((r) => r.flagged);
  const label = cellLabel(cell.floor, cell.unit);
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'gcell ' + (active ? 'is-active' : 'is-disabled') + (flagged ? ' is-flagged' : '');
  b.dataset.key = cellKey(cell.floor, cell.unit);
  const lab = document.createElement('span');
  lab.className = 'gcell-label'; lab.textContent = label;
  b.appendChild(lab);
  const note = recs.map((r) => r.note).filter(Boolean).join(' · ');
  if (note) {
    const n = document.createElement('span');
    n.className = 'gcell-note'; n.textContent = note;
    b.appendChild(n);
  }
  if (flagged) {
    const f = document.createElement('span');
    f.className = 'gcell-flag';
    f.innerHTML = FLAG_SVG;
    b.appendChild(f);
  }
  if (recs.length > 1) {
    const m = document.createElement('span');
    m.className = 'gcell-multi'; m.textContent = '×' + recs.length;
    b.appendChild(m);
  }
  b.title = `${main.label}${note ? '\n' + note : ''}`;
  b.setAttribute('aria-label', `${label}, ${active ? 'active' : 'disabled'}${flagged ? ', flagged' : ''}${recs.length > 1 ? `, ${recs.length} records` : ''}${note ? ', note: ' + note : ''}`);
  return b;
}

/** Single tap opens the detail popup; a second tap on the same cell within DOUBLE_TAP_MS toggles it. */
function onGridClick(e) {
  const btn = e.target.closest('button.gcell');
  if (!btn) return;
  const key = btn.dataset.key;
  if (gridTap.timer && gridTap.key === key) {
    clearTimeout(gridTap.timer);
    gridTap = { key: null, timer: null };
    toggleGridCell(key);
    return;
  }
  clearTimeout(gridTap.timer);
  gridTap = { key, timer: setTimeout(() => { gridTap = { key: null, timer: null }; openGridDetail(key); }, DOUBLE_TAP_MS) };
}

const cellRecords = (key) => { const c = gridCells.get(key); return c ? c.ids.map(findItem).filter(Boolean).sort(cellOrder) : []; };

/** Double tap: if any record in the cell is active, disable them all; otherwise enable them all. */
function toggleGridCell(key) {
  const recs = cellRecords(key);
  if (!recs.length) return;
  const cell = gridCells.get(key);
  const disable = recs.some((r) => r.priority > 0);
  recs.forEach((r) => (disable ? disableItem(r.id) : enableItem(r.id)));
  persist();
  renderGrid();
  const btn = [...document.querySelectorAll('#gridTable button.gcell')].find((b) => b.dataset.key === key);
  if (btn) { btn.classList.add('flash'); btn.focus({ preventScroll: true }); }
  const what = recs.length > 1 ? `${recs.length} records at ${cellLabel(cell.floor, cell.unit)}` : `“${short(recs[0].label)}”`;
  toast(`${disable ? '已售' : '可選'} ${what}`);
}

function openGridDetail(key) {
  if (!cellRecords(key).length) return;
  gridDetailKey = key;
  renderGridDetail();
  const dlg = $('#gridDetailDialog');
  if (!dlg.open) dlg.showModal();
}

function renderGridDetail() {
  const cell = gridCells.get(gridDetailKey);
  const recs = cellRecords(gridDetailKey);
  const body = $('#gdBody');
  body.innerHTML = '';
  if (!cell || !recs.length) { $('#gridDetailDialog').close(); return; }
  $('#gdTitle').textContent = cellLabel(cell.floor, cell.unit) + (recs.length > 1 ? ` · ${recs.length} records` : '');
  recs.forEach((it) => {
    const on = it.priority > 0;
    const card = document.createElement('div');
    card.className = 'gd-card' + (on ? '' : ' is-disabled') + (it.flagged ? ' is-flagged' : '');
    const val = (v) => (v ? esc(v) : `<span class="muted">${BLANK_LABEL}</span>`);
    card.innerHTML = `
      <div class="gd-top">
        <span class="gd-label">${esc(it.label)}</span>
        <span class="gd-pills">
          ${it.flagged ? `<span class="pill pill-flag">${FLAG_SVG}Flagged</span>` : ''}
          <span class="pill ${on ? 'pill-accent' : 'pill-off'}">${on ? 'Priority ' + it.priority : 'Disabled'}</span>
        </span>
      </div>
      <dl class="status-list gd-fields">
        <dt>屋苑</dt><dd>${val(it.location)}</dd>
        <dt>座</dt><dd>${val(it.block)}</dd>
        <dt>樓層</dt><dd>${it.floor ? esc(floorAxisLabel(it.floor)) : val('')}</dd>
        <dt>單位</dt><dd>${it.unit ? esc(unitAxisLabel(it.unit)) : val('')}</dd>
        <dt>狀態</dt><dd>${on ? '可選' : '已售'}</dd>
        <dt class="gd-prio-dt">Priority</dt><dd class="gd-prio-dd"></dd>
        <dt>詳情</dt><dd class="gd-note">${it.note ? esc(it.note) : '<span class="muted">-</span>'}</dd>
      </dl>`;

    // Priority: editable, same rules as the List mode number box
    const prio = document.createElement('input');
    prio.className = 'prio gd-prio' + (on ? '' : ' is-off');
    prio.type = 'text'; prio.inputMode = 'numeric'; prio.enterKeyHint = 'done';
    prio.value = Math.abs(it.priority);
    prio.setAttribute('aria-label', `Priority for ${it.label}`);
    prio.addEventListener('focus', () => prio.select());
    prio.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); prio.blur(); } });
    prio.addEventListener('change', () => {
      const n = Math.abs(parseInt(prio.value, 10));
      if (!Number.isInteger(n) || n < 1) { toast('Priority must be a whole number of 1 or more.'); prio.value = Math.abs(it.priority); return; }
      if (n === Math.abs(it.priority)) { prio.value = n; return; }
      const finalP = setPriority(it.id, n);
      persist();
      renderGrid();
      renderGridDetail();
      if (on && finalP !== n) toast(`Moved to the last position (${finalP}).`);
      else toast(`Priority set to ${finalP}${on ? '' : ' (used when enabled again)'}`);
    });
    const pd = card.querySelector('.gd-prio-dd');
    pd.appendChild(prio);
    if (!on) {
      const h = document.createElement('span');
      h.className = 'muted small gd-prio-hint'; h.textContent = 'used when enabled again';
      pd.appendChild(h);
    }

    const acts = document.createElement('div');
    acts.className = 'gd-actions';
    const mk = (html, cls, aria, fn, pressed) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'gd-btn ' + cls; b.innerHTML = html;
      b.setAttribute('aria-label', aria);
      if (pressed !== undefined) b.setAttribute('aria-pressed', pressed);
      b.addEventListener('click', fn);
      acts.appendChild(b);
    };
    mk(FLAG_SVG + `<span>${it.flagged ? 'Unflag' : 'Flag'}</span>`, 'gd-btn-flag' + (it.flagged ? ' on' : ''),
      `${it.flagged ? 'Remove flag from' : 'Flag'} ${it.label}`, () => toggleFlag(it.id), it.flagged);
    mk(it.note ? 'Edit note' : 'Add note', 'gd-btn-edit', `Edit note for ${it.label}`, () => editNote(it.id));
    card.appendChild(acts);
    body.appendChild(card);
  });
}

/* ---------- Data panel ---------- */
async function renderPanel() {
  updateThemeUI();
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  let usage = '–';
  if (navigator.storage && navigator.storage.estimate) {
    try { const est = await navigator.storage.estimate(); usage = (est.usage / 1024).toFixed(0) + ' KB used'; } catch { /* ignore */ }
  }
  const withNotes = state.items.filter((i) => i.note).length;
  const flaggedN = state.items.filter((i) => i.flagged).length;
  const filled = ATTRS.filter((c) => !columnIsEmpty(c)).map((c) => ATTR_LABEL[c]);
  const rows = [
    ['Items', `${enabledItems().length} active · ${disabledItems().length} disabled · ${withNotes} with notes · ${flaggedN} flagged`],
    ['Filter columns with data', filled.length ? filled.join(', ') : 'None – re-initiate from Excel'],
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
   9. Service worker (offline + updates)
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
    if (reloaded || !updateRequested) return;
    reloaded = true; location.reload();
  });
}

/* =========================================================
   10. Wire up
   ========================================================= */
async function init() {
  updateThemeUI();
  if (darkQuery.addEventListener) darkQuery.addEventListener('change', updateThemeUI);

  try {
    db = await openDB();
    const raw = await getAll('items');
    state.items = raw.map(normalizeItem);
    const needsUpgrade = raw.some((r) => r.label === undefined || r.note === undefined);
    const m = await getMeta('mode');
    state.mode = MODES.includes(m) ? m : 'slides';
    state.currentId = (await getMeta('currentId')) || null;
    state.lastIndex = (await getMeta('lastIndex')) || 0;
    const f = (await getMeta('filters')) || {};
    state.filters = {};
    ATTRS.forEach((k) => { if (hasKey(f, k) && typeof f[k] === 'string') state.filters[k] = f[k]; });
    if (hasStatus(f)) state.filters.status = f.status;
    const g = (await getMeta('grid')) || {};
    state.grid = {
      location: typeof g.location === 'string' ? g.location : null,
      block: typeof g.block === 'string' ? g.block : null,
      zoom: clampZoom(Number(g.zoom) || 1)
    };
    if (needsUpgrade && state.items.length) persist();
  } catch (e) {
    console.error(e);
    toast('Local storage is unavailable: ' + e.message);
  }

  $('#modeSlides').onclick = () => setMode('slides');
  $('#modeList').onclick = () => setMode('list');
  $('#modeGrid').onclick = () => setMode('grid');
  $('#gridTable').addEventListener('click', onGridClick);
  $('#zoomIn').onclick = () => stepZoom(1);
  $('#zoomOut').onclick = () => stepZoom(-1);
  $('#zoomFit').onclick = fitGrid;
  window.addEventListener('resize', () => { if (state.mode === 'grid' && gridFitMode) fitGrid(); });
  $('#prevBtn').onclick = () => go(-1);
  $('#nextBtn').onclick = () => go(1);
  $('#disableCurrentBtn').onclick = disableCurrent;
  setupSwipe();

  $('#themeBtn').onclick = () => applyTheme(effectiveTheme() === 'dark' ? 'light' : 'dark');
  document.querySelectorAll('[data-theme-choice]').forEach((b) => { b.onclick = () => applyTheme(b.dataset.themeChoice); });

  $('#filterBtn').onclick = openFilter;
  $('#filterApply').onclick = () => { applyFilters(draftFilters); $('#filterDialog').close(); };
  $('#filterClear').onclick = () => { draftFilters = {}; renderFilterFields(); };

  document.querySelectorAll('[data-action="initiate"]').forEach((b) => { b.onclick = () => { $('#xlsxInput').value = ''; $('#xlsxInput').click(); }; });
  $('#xlsxInput').onchange = (e) => { const f = e.target.files[0]; if (f) { $('#dataPanel').close(); initiateFromFile(f); } };
  $('#jsonInput').onchange = (e) => { const f = e.target.files[0]; if (f) { $('#dataPanel').close(); importBackupFile(f); } };
  $('#importBackupBtn').onclick = () => { $('#jsonInput').value = ''; $('#jsonInput').click(); };
  $('#exportCurrentBtn').onclick = exportCurrent;

  $('#menuBtn').onclick = () => { $('#dataPanel').showModal(); renderPanel(); };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog').close(); });
  ['#dataPanel', '#filterDialog', '#gridDetailDialog'].forEach((sel) => {
    $(sel).addEventListener('click', (e) => { if (e.target === $(sel)) $(sel).close(); });
  });

  render();
  requestPersistence();
  setupServiceWorker();
}

document.addEventListener('DOMContentLoaded', init);
