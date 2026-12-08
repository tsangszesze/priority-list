/* Minimal, dependency-free .xlsx reader (first worksheet only).
 * Uses the browser's built-in DecompressionStream('deflate-raw')
 * (Safari / iOS 16.4+, Chrome, Edge, Firefox) – works fully offline.
 * Returns: array of rows, each row an array of cell strings.
 */
'use strict';

const XlsxReader = (() => {
  const td = new TextDecoder('utf-8');

  /* ---------- ZIP ---------- */
  function readZipDirectory(buf) {
    const dv = new DataView(buf);
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('This is not a valid .xlsx file.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const entries = {};
    for (let n = 0; n < count; n++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nameLen = dv.getUint16(p + 28, true);
      const extraLen = dv.getUint16(p + 30, true);
      const commentLen = dv.getUint16(p + 32, true);
      const localOffset = dv.getUint32(p + 42, true);
      const name = td.decode(new Uint8Array(buf, p + 46, nameLen)).replace(/\\/g, '/').replace(/^\//, '');
      entries[name.toLowerCase()] = { method, csize, localOffset };
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readEntry(buf, entries, name) {
    const e = entries[String(name).replace(/^\//, '').toLowerCase()];
    if (!e) return null;
    const dv = new DataView(buf);
    const nameLen = dv.getUint16(e.localOffset + 26, true);
    const extraLen = dv.getUint16(e.localOffset + 28, true);
    const start = e.localOffset + 30 + nameLen + extraLen;
    const data = new Uint8Array(buf, start, e.csize);
    if (e.method === 0) return td.decode(data);
    if (e.method !== 8) throw new Error('Unsupported compression in .xlsx file.');
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('This device is too old to read Excel files (needs iOS 16.4 or later).');
    }
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return td.decode(await new Response(stream).arrayBuffer());
  }

  /* ---------- XML helpers ---------- */
  const parseXml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const byTag = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
  const textOf = (node) => byTag(node, 't')
    .filter((t) => !(t.parentNode && t.parentNode.localName === 'rPh'))
    .map((t) => t.textContent).join('');

  function colIndex(ref) {
    const m = /^\$?([A-Za-z]+)/.exec(ref || '');
    if (!m) return -1;
    let n = 0;
    for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
  }

  function formatNumber(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return v;
    return String(Number.isInteger(n) ? n : parseFloat(n.toPrecision(12)));
  }

  /* ---------- Workbook ---------- */
  async function relsTarget(buf, entries, relsPath, base, predicate) {
    const xml = await readEntry(buf, entries, relsPath);
    if (!xml) return null;
    const rel = byTag(parseXml(xml), 'Relationship').find(predicate);
    if (!rel) return null;
    const t = rel.getAttribute('Target');
    return t.startsWith('/') ? t.slice(1) : base + t;
  }

  async function firstSheetPath(buf, entries) {
    try {
      const wb = parseXml(await readEntry(buf, entries, 'xl/workbook.xml'));
      const sheet = byTag(wb, 'sheet')[0];
      const rid = sheet && (sheet.getAttribute('r:id') ||
        sheet.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id'));
      const target = await relsTarget(buf, entries, 'xl/_rels/workbook.xml.rels', 'xl/', (r) => r.getAttribute('Id') === rid);
      if (target && entries[target.toLowerCase()]) return target;
    } catch { /* fall through */ }
    if (entries['xl/worksheets/sheet1.xml']) return 'xl/worksheets/sheet1.xml';
    const any = Object.keys(entries).find((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k));
    if (!any) throw new Error('No worksheet found in the Excel file.');
    return any;
  }

  async function sharedStringsPath(buf, entries) {
    const t = await relsTarget(buf, entries, 'xl/_rels/workbook.xml.rels', 'xl/',
      (r) => /sharedStrings$/i.test(r.getAttribute('Type') || ''));
    return t || 'xl/sharedStrings.xml';
  }

  async function read(arrayBuffer) {
    const entries = readZipDirectory(arrayBuffer);
    if (!entries['xl/workbook.xml']) throw new Error('This is not an Excel .xlsx workbook. (Old .xls files are not supported – save as .xlsx.)');

    const sstXml = await readEntry(arrayBuffer, entries, await sharedStringsPath(arrayBuffer, entries));
    const shared = sstXml ? byTag(parseXml(sstXml), 'si').map(textOf) : [];

    const sheetXml = await readEntry(arrayBuffer, entries, await firstSheetPath(arrayBuffer, entries));
    const doc = parseXml(sheetXml);
    const rows = [];
    byTag(doc, 'row').forEach((rowEl, i) => {
      const rAttr = parseInt(rowEl.getAttribute('r'), 10);
      const rowIdx = Number.isInteger(rAttr) ? rAttr - 1 : i;
      const row = [];
      let next = 0;
      byTag(rowEl, 'c').forEach((c) => {
        let ci = colIndex(c.getAttribute('r'));
        if (ci < 0) ci = next;
        next = ci + 1;
        const type = c.getAttribute('t');
        const vEl = byTag(c, 'v')[0];
        const v = vEl ? vEl.textContent : '';
        let val;
        if (type === 's') val = shared[parseInt(v, 10)] ?? '';
        else if (type === 'inlineStr') val = textOf(c);
        else if (type === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
        else if (type === 'str' || type === 'e') val = v;
        else val = v === '' ? '' : formatNumber(v);
        row[ci] = String(val).replace(/\u00a0/g, ' ').trim();
      });
      for (let k = 0; k < row.length; k++) if (row[k] === undefined) row[k] = '';
      rows[rowIdx] = row;
    });
    for (let k = 0; k < rows.length; k++) if (!rows[k]) rows[k] = [];
    return rows;
  }

  return { read };
})();
