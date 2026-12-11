// public/plan-viewer.js
// The plan viewer: a job's plan set opened full screen to read and measure, on a tablet, phone or computer. Opened from
// a job's Plans tab (public/app.js, plansCard) and loaded only then, with the PDF library (public/vendor/pdf.min.mjs,
// Mozilla's pdf.js, also used by public/statement-pdf.js). Reads the file from GET /api/files/:id/file and the saved
// scale and marks of each sheet from GET /api/files/:id/sheets; saves them with PUT /api/files/:id/sheets/:page
// (src/services/plan-sheets.js, table plan_sheets 0061).
//
// How it works:
//   * One sheet (page) is drawn at a time on a canvas; an SVG on top holds the marks. Both use the page's own units,
//     PDF points (1/72 inch of paper), so marks stay put at any zoom and are stored that way.
//   * The scale is points per real foot. A standard drawing scale gives it exactly from the paper size
//     (1/4" = 1'-0" is 18 points a foot) when the set is printed full size; for a half-size set, or to be sure, the
//     person taps both ends of a dimension they know and types its length.
//   * Tools: Line (one length), Run (lengths added up, e.g. a wall line), Area (square feet inside the shape),
//     Count (taps counted, e.g. outlets). One finger drags the sheet in any tool; a tap places a point. Two fingers
//     pinch to zoom; the mouse wheel zooms; Escape cancels the mark being drawn.
//   * Lengths show in feet and inches to the nearest inch; areas in whole square feet.
//   * Auto scale: a sheet with no saved scale is searched for its printed scale ("SCALE: 1/4" = 1'-0"") in the PDF's
//     text; the most common one is used and named "read from sheet". Other scales on the sheet are offered first in
//     the Scale menu. A scanned set has no text, so nothing is read and the person sets the scale as before.
//   * Marks menu: undo the last mark, delete every mark of one kind (lines, runs, areas, counts) or clear the sheet.
//   * Save copy (owner, 2026-12-10: "keep the original and save the snippet copy separately"): the part of the sheet
//     on screen, with its marks, is saved as a new picture in the job's files (Other). The plan PDF is never changed;
//     marks live beside it in plan_sheets.
//   * People who run jobs save automatically (a moment after each change); crew can measure, nothing is kept.
//   * Ask (people who run jobs): a question about the plans to the reader (POST /api/files/:id/ask). About this
//     sheet, the viewer sends a picture of the whole sheet and a sharper one of the part zoomed in on; about the whole
//     set, the server sends the PDF itself (slower, costs more, so it asks first). The sheet's scale and saved
//     measurements go with the question as text. The conversation stays in the viewer only; nothing is stored.
//
// Security and the app's rules: no inline styles or generated code (the content security policy forbids both), so
// sizes are set through element.style.setProperty and pdf.js runs with isEvalSupported off.

const SVG = 'http://www.w3.org/2000/svg';
// Paper inches per real foot for common scales; points per foot = inches x 72.
const ARCH = [['1/16" = 1\'-0"', 1 / 16], ['3/32" = 1\'-0"', 3 / 32], ['1/8" = 1\'-0"', 1 / 8], ['3/16" = 1\'-0"', 3 / 16], ['1/4" = 1\'-0"', 1 / 4], ['3/8" = 1\'-0"', 3 / 8], ['1/2" = 1\'-0"', 1 / 2], ['3/4" = 1\'-0"', 3 / 4], ['1" = 1\'-0"', 1], ['1 1/2" = 1\'-0"', 1.5], ['3" = 1\'-0"', 3]];
const ENG = [10, 20, 30, 40, 50, 60, 100].map((ft) => [`1" = ${ft}'`, 1 / ft]);
const TOOLS = [['pan', 'Move'], ['line', 'Line'], ['run', 'Run'], ['area', 'Area'], ['count', 'Count']];
// iPhones and iPads refuse a canvas over about 16.7 million pixels; stay under it.
const MAX_PIXELS = 16_000_000;

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) node.append(c);
  return node;
}
const s = (tag, attrs = {}) => { const n = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };

/** 12' 6" from feet; to the nearest inch. */
export function feetInches(feet) {
  const inches = Math.round(Math.abs(feet) * 12);
  return `${Math.floor(inches / 12)}' ${inches % 12}"`;
}

/** "24'", "24' 6\"", "24'-6\"", "24 6", "7.5", "90\"" as feet; null when it is not a length. */
export function parseLength(text) {
  const t = String(text ?? '').trim().replace(/[′’]/g, "'").replace(/[″”]/g, '"');
  let m = /^(\d+(?:\.\d+)?)\s*'\s*-?\s*(?:(\d+(?:\.\d+)?)\s*"?)?$/.exec(t);
  if (m) return Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0);
  m = /^(\d+(?:\.\d+)?)\s*"$/.exec(t);
  if (m) return Number(m[1]) / 12;
  m = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)$/.exec(t);
  if (m) return Number(m[1]) + Number(m[2]) / 12;
  m = /^(\d+(?:\.\d+)?)$/.exec(t);
  return m ? Number(m[1]) : null;
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pathLength = (pts) => pts.slice(1).reduce((n, p, i) => n + dist(pts[i], p), 0);
const polygonArea = (pts) => Math.abs(pts.reduce((n, p, i) => { const q = pts[(i + 1) % pts.length]; return n + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

/** What a mark measures, in words, with the sheet's scale (points per foot), or a hint when there is no scale. */
export function measure(mark, ppf) {
  if (mark.kind === 'count') return `× ${mark.points.length}`;
  if (!ppf) return 'Set the scale';
  if (mark.kind === 'area') return `${Math.round(polygonArea(mark.points) / ppf / ppf).toLocaleString('en-US')} SF`;
  return feetInches(pathLength(mark.points) / ppf);
}

/**
 * Drawing scales printed on a sheet, from its text: [{ label, pointsPerFoot, count }], most common first.
 * Reads architectural scales (1/4" = 1'-0", 1 1/2" = 1'-0") and engineering ones (1" = 20').
 */
export function scalesInText(text) {
  const t = String(text ?? '').replace(/[″”“]/g, '"').replace(/[′’‘]/g, "'").replace(/\s+/g, ' ');
  const found = new Map();
  const re = /(\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?)\s*"\s*=\s*(\d+(?:\.\d+)?)\s*'(?:\s*-?\s*(\d+(?:\.\d+)?)\s*")?/g;
  for (const m of t.matchAll(re)) {
    const inches = m[1].split(' ').reduce((n, part) => { const [a, b] = part.split('/'); return n + (b ? Number(a) / Number(b) : Number(a)); }, 0);
    const feet = Number(m[2]) + (m[3] ? Number(m[3]) / 12 : 0);
    if (!(inches > 0) || !(feet > 0) || inches > 6) continue;
    const label = m[3] !== undefined ? `${m[1]}" = ${m[2]}'-${m[3]}"` : `${m[1]}" = ${m[2]}'`;
    const at = found.get(label) ?? { label, pointsPerFoot: (inches / feet) * 72, count: 0 };
    at.count += 1;
    found.set(label, at);
  }
  return [...found.values()].sort((a, b) => b.count - a.count);
}

export async function openPlanViewer({ fileId, fileName, canSave, saveCopy = null }) {
  const headers = {};
  const companyId = localStorage.getItem('gu_company');
  if (companyId) headers['x-company-id'] = companyId;
  const request = (method, path, body) => fetch(path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });

  const status = h('span', { class: 'pv-status', role: 'status' }, 'Opening…');
  const title = h('span', { class: 'pv-sheet' }, '');
  const prev = h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Previous sheet', onclick: () => go(pageNo - 1) }, '‹');
  const next = h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Next sheet', onclick: () => go(pageNo + 1) }, '›');
  const scaleBtn = h('button', { type: 'button', class: 'pv-btn pv-scale', onclick: () => scaleMenu() }, 'Scale');
  const askBtn = canSave && h('button', { type: 'button', class: 'pv-btn pv-ask-btn', 'aria-expanded': 'false', onclick: () => toggleAsk() }, 'Ask');
  const canvas = h('canvas', { class: 'pv-canvas' });
  const svg = s('svg', { class: 'pv-marks', preserveAspectRatio: 'none' });
  const sheet = h('div', { class: 'pv-page' }, canvas, svg);
  const stage = h('div', { class: 'pv-stage', tabindex: '0', 'aria-label': 'Plan sheet. Drag to move, pinch or scroll to zoom.' }, sheet);
  const info = h('div', { class: 'pv-info', 'aria-live': 'polite' });
  const done = h('button', { type: 'button', class: 'pv-btn primary', hidden: true, onclick: () => finish() }, 'Done');
  const toolBtns = TOOLS.map(([key, words]) => h('button', { type: 'button', class: 'pv-tool', 'aria-pressed': String(key === 'pan'), onclick: () => setTool(key) }, words));
  const bar = h('div', { class: 'pv-tools', role: 'toolbar', 'aria-label': 'Measuring tools' }, toolBtns,
    h('button', { type: 'button', class: 'pv-tool', 'aria-label': 'Zoom out', onclick: () => zoomBy(1 / 1.4) }, '−'),
    h('button', { type: 'button', class: 'pv-tool', 'aria-label': 'Zoom in', onclick: () => zoomBy(1.4) }, '+'),
    h('button', { type: 'button', class: 'pv-tool', onclick: () => fit() }, 'Fit'),
    h('button', { type: 'button', class: 'pv-tool', 'aria-haspopup': 'dialog', onclick: () => marksMenu() }, 'Marks'),
    saveCopy && h('button', { type: 'button', class: 'pv-tool', onclick: () => copyOut() }, 'Save copy'),
    done);
  const shell = h('div', { class: 'pv', role: 'dialog', 'aria-modal': 'true', 'aria-label': `Plan viewer: ${fileName}` },
    h('div', { class: 'pv-top' },
      h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Close the plan viewer', onclick: () => close() }, '✕'),
      h('div', { class: 'pv-title' }, h('b', {}, fileName), h('span', {}, title, ' · ', status)),
      prev, next, scaleBtn, askBtn),
    stage, info, bar);
  document.body.append(shell);
  document.body.classList.add('pv-open');
  const before = document.activeElement;
  stage.focus();

  let doc = null;
  let pageNo = 1;
  let page = null;
  let W = 0;
  let H = 0;
  let zoom = 1;
  let tx = 0;
  let ty = 0;
  let renderTask = null;
  let renderTimer = 0;
  let saveTimer = 0;
  let tool = 'pan';
  let drawing = null; // the mark being drawn
  let selected = -1;
  let calib = null; // the two points of a known length
  const sheets = new Map(); // page -> { pointsPerFoot, scaleLabel, marks }
  const printed = new Map(); // page -> scales read from the sheet's text (scalesInText)
  const here = () => { if (!sheets.has(pageNo)) sheets.set(pageNo, { pointsPerFoot: null, scaleLabel: '', marks: [] }); return sheets.get(pageNo); };

  function close() {
    clearTimeout(renderTimer);
    if (saveTimer) { clearTimeout(saveTimer); save(); }
    renderTask?.cancel();
    doc?.destroy();
    shell.remove();
    document.body.classList.remove('pv-open');
    document.removeEventListener('keydown', onKey);
    before?.focus?.();
  }

  // --- Drawing the sheet --------------------------------------------------------------------------------------------
  function place() {
    sheet.style.setProperty('width', `${W * zoom}px`);
    sheet.style.setProperty('height', `${H * zoom}px`);
    sheet.style.setProperty('transform', `translate(${tx}px, ${ty}px)`);
    drawMarks();
    clearTimeout(renderTimer);
    renderTimer = setTimeout(render, 160);
  }

  async function render() {
    if (!page) return;
    renderTask?.cancel();
    let scale = zoom * (window.devicePixelRatio || 1);
    if (W * H * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (W * H));
    const viewport = page.getViewport({ scale });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    renderTask = page.render({ canvasContext: canvas.getContext('2d'), viewport });
    try { await renderTask.promise; } catch { /* a newer drawing replaced this one */ }
  }

  function fit() {
    const r = stage.getBoundingClientRect();
    zoom = Math.min(r.width / W, r.height / H) * 0.98;
    tx = (r.width - W * zoom) / 2;
    ty = (r.height - H * zoom) / 2;
    place();
  }

  function zoomAt(factor, cx, cy) {
    const z = Math.min(40, Math.max(0.05, zoom * factor));
    const k = z / zoom;
    tx = cx - (cx - tx) * k;
    ty = cy - (cy - ty) * k;
    zoom = z;
    place();
  }
  function zoomBy(factor) { const r = stage.getBoundingClientRect(); zoomAt(factor, r.width / 2, r.height / 2); }

  async function go(n) {
    if (!doc || n < 1 || n > doc.numPages) return;
    if (saveTimer) { clearTimeout(saveTimer); await save(); }
    pageNo = n;
    drawing = null; selected = -1; calib = null;
    page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    W = vp.width; H = vp.height;
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    title.textContent = `Sheet ${n} of ${doc.numPages}`;
    prev.disabled = n <= 1;
    next.disabled = n >= doc.numPages;
    fit();
    await readScale(n);
    showInfo();
  }

  // The printed scale, read once per sheet from the PDF's text; used only when the sheet has no scale yet.
  async function readScale(n) {
    if (!printed.has(n)) {
      try {
        const content = await page.getTextContent();
        printed.set(n, scalesInText(content.items.map((i) => i.str).join(' ')));
      } catch { printed.set(n, []); }
    }
    const sh = here();
    const best = printed.get(n)[0];
    if (!sh.pointsPerFoot && best && n === pageNo) {
      sh.pointsPerFoot = best.pointsPerFoot;
      sh.scaleLabel = `${best.label} (read from sheet)`;
      drawMarks();
      changed();
    }
  }

  // --- Marks ----------------------------------------------------------------------------------------------------------
  // A length's label sits at the middle of its middle segment; an area's or count's at the centre of its points.
  const middle = (pts) => { const i = Math.max(0, Math.floor((pts.length - 2) / 2)); const a = pts[i]; const b = pts[Math.min(pts.length - 1, i + 1)]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; };
  const centre = (pts) => [pts.reduce((n, p) => n + p[0], 0) / pts.length, pts.reduce((n, p) => n + p[1], 0) / pts.length];
  function drawMarks() {
    const sh = here();
    const px = 1 / zoom; // one screen pixel in page units
    svg.replaceChildren();
    const one = (m, i, live) => {
      const g = s('g', { class: `pv-mark ${m.kind}${i === selected ? ' sel' : ''}${live ? ' live' : ''}` });
      const pts = m.points.map((p) => p.join(',')).join(' ');
      if (m.kind === 'area' && m.points.length >= 3 && !live) g.append(s('polygon', { points: pts, 'vector-effect': 'non-scaling-stroke' }));
      else if (m.kind !== 'count' && m.points.length >= 2) g.append(s('polyline', { points: pts, 'vector-effect': 'non-scaling-stroke' }));
      for (const p of m.points) g.append(s('circle', { cx: p[0], cy: p[1], r: (m.kind === 'count' ? 7 : 4) * px }));
      const words = m.kind === 'count' ? measure(m, sh.pointsPerFoot) : m.points.length >= (m.kind === 'area' ? 3 : 2) ? measure(m, sh.pointsPerFoot) : '';
      if (words) {
        const at = m.kind === 'line' || m.kind === 'run' ? middle(m.points) : centre(m.points);
        const label = `${m.label ? `${m.label}: ` : ''}${words}`;
        const t = s('text', { x: at[0], y: at[1] - 8 * px, 'font-size': 14 * px, 'text-anchor': 'middle' });
        t.textContent = label;
        g.append(t);
      }
      svg.append(g);
    };
    sh.marks.forEach((m, i) => one(m, i, false));
    if (drawing) one(drawing, -1, true);
    if (calib) one({ kind: 'line', points: calib }, -1, true);
  }

  function totals() {
    const sh = here();
    const sum = (kind) => sh.marks.filter((m) => m.kind === kind);
    const parts = [];
    const lens = [...sum('line'), ...sum('run')];
    if (lens.length) parts.push(sh.pointsPerFoot ? `Lengths ${feetInches(lens.reduce((n, m) => n + pathLength(m.points), 0) / sh.pointsPerFoot)}` : `${lens.length} lengths`);
    const areas = sum('area');
    if (areas.length) parts.push(sh.pointsPerFoot ? `Area ${Math.round(areas.reduce((n, m) => n + polygonArea(m.points), 0) / sh.pointsPerFoot ** 2).toLocaleString('en-US')} SF` : `${areas.length} areas`);
    const counts = sum('count');
    if (counts.length) parts.push(`Count ${counts.reduce((n, m) => n + m.points.length, 0)}`);
    return parts.join(' · ');
  }

  function showInfo(text) {
    const sh = here();
    scaleBtn.textContent = sh.pointsPerFoot ? sh.scaleLabel || 'Scale set' : 'Set scale';
    scaleBtn.classList.toggle('need', !sh.pointsPerFoot);
    if (text) { info.replaceChildren(text); return; }
    if (selected >= 0) {
      const m = sh.marks[selected];
      const name = h('input', { class: 'pv-name', maxlength: '60', value: m.label, placeholder: 'Name (e.g. North wall)', 'aria-label': 'Name of this mark', oninput: (e) => { m.label = e.target.value; drawMarks(); changed(); } });
      info.replaceChildren(h('b', {}, measure(m, sh.pointsPerFoot)), name, h('button', { type: 'button', class: 'pv-btn danger', onclick: () => { sh.marks.splice(selected, 1); selected = -1; drawMarks(); changed(); showInfo(); } }, 'Delete'));
      return;
    }
    const hint = { pan: 'Tap a mark to name or delete it.', line: 'Tap both ends of the length.', run: 'Tap each corner, then Done.', area: 'Tap each corner of the area, then Done.', count: 'Tap each one to count it, then Done.' }[tool];
    info.replaceChildren(h('span', {}, totals() || (sh.pointsPerFoot ? '' : 'Set the scale first to measure lengths and areas. ')), ' ', h('span', { class: 'pv-hint' }, hint));
  }

  function setTool(key) {
    if (drawing) finish();
    tool = key; calib = null; selected = -1;
    toolBtns.forEach((b, i) => b.setAttribute('aria-pressed', String(TOOLS[i][0] === key)));
    done.hidden = true;
    drawMarks();
    showInfo();
  }

  function finish() {
    if (!drawing) return;
    const need = drawing.kind === 'area' ? 3 : drawing.kind === 'count' ? 1 : 2;
    if (drawing.points.length >= need) { here().marks.push(drawing); changed(); }
    drawing = null;
    done.hidden = true;
    drawMarks();
    showInfo();
  }

  function tap(pt, screenPt) {
    const sh = here();
    if (calib) {
      calib.push(pt);
      drawMarks();
      if (calib.length === 2) askLength();
      return;
    }
    if (tool === 'pan') {
      // The nearest mark within 12 screen pixels of the tap is selected.
      const near = 12 / zoom;
      let best = -1; let bestD = near;
      sh.marks.forEach((m, i) => {
        const pts = m.points;
        const d = m.kind === 'count' || pts.length === 1 ? Math.min(...pts.map((p) => dist(p, pt)))
          : Math.min(...pts.slice(1).map((p, k) => segDist(pt, pts[k], p)), ...(m.kind === 'area' ? [segDist(pt, pts[pts.length - 1], pts[0])] : []));
        if (d < bestD) { bestD = d; best = i; }
      });
      selected = best;
      drawMarks(); showInfo();
      void screenPt;
      return;
    }
    if (!drawing) drawing = { kind: tool, points: [], label: '' };
    // Tapping the first corner again closes an area.
    if (tool === 'area' && drawing.points.length >= 3 && dist(pt, drawing.points[0]) < 12 / zoom) { finish(); return; }
    drawing.points.push(pt);
    if (tool === 'line' && drawing.points.length === 2) { finish(); return; }
    done.hidden = !(tool === 'run' || tool === 'area' || tool === 'count');
    drawMarks();
    showInfo(h('span', {}, drawing.points.length >= 2 || tool === 'count' ? `${measure(drawing, sh.pointsPerFoot)} so far` : 'Tap the next point.'));
  }

  function segDist(p, a, b) {
    const l2 = (b[0] - a[0]) ** 2 + (b[1] - a[1]) ** 2;
    if (!l2) return dist(p, a);
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1])) / l2));
    return dist(p, [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
  }

  // --- Scale ----------------------------------------------------------------------------------------------------------
  function scaleMenu() {
    const sh = here();
    const pick = (label, ppf) => { sh.pointsPerFoot = ppf; sh.scaleLabel = label; menu.remove(); drawMarks(); changed(); showInfo(); };
    const opt = ([label, inPerFt]) => h('button', { type: 'button', class: 'pv-opt', 'aria-pressed': String(sh.scaleLabel === label), onclick: () => pick(label, inPerFt * 72) }, label);
    const menu = h('div', { class: 'pv-menu', role: 'dialog', 'aria-label': 'Scale' },
      h('b', {}, 'Scale of this sheet'),
      h('button', { type: 'button', class: 'pv-opt primary', onclick: () => { menu.remove(); setTool('pan'); calib = []; showInfo(h('span', {}, 'Tap both ends of a dimension you know.')); } }, 'Measure a known length'),
      h('p', { class: 'pv-hint' }, 'A drawing scale is exact only if the set is printed full size. For a half-size set, measure a known length.'),
      (printed.get(pageNo) ?? []).length > 0 && h('b', {}, 'Printed on this sheet'),
      (printed.get(pageNo) ?? []).length > 0 && h('div', { class: 'pv-opts' }, printed.get(pageNo).map((f) => h('button', { type: 'button', class: 'pv-opt', 'aria-pressed': String(sh.scaleLabel.startsWith(f.label)), onclick: () => pick(`${f.label} (read from sheet)`, f.pointsPerFoot) }, f.label))),
      h('b', {}, 'Other scales'),
      h('div', { class: 'pv-opts' }, ARCH.map(opt)),
      h('div', { class: 'pv-opts' }, ENG.map(opt)),
      h('button', { type: 'button', class: 'pv-opt', onclick: () => menu.remove() }, 'Cancel'));
    shell.append(menu);
    menu.querySelector('button')?.focus();
  }

  function askLength() {
    const sh = here();
    const pts = calib;
    const box = h('input', { class: 'pv-name', inputmode: 'text', placeholder: "24' 6\"", 'aria-label': 'Real length between the two points' });
    const ok = () => {
      const ft = parseLength(box.value);
      if (!ft) { box.setAttribute('aria-invalid', 'true'); box.focus(); return; }
      sh.pointsPerFoot = dist(pts[0], pts[1]) / ft;
      sh.scaleLabel = `Set from ${feetInches(ft)}`;
      calib = null; drawMarks(); changed(); showInfo();
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); });
    info.replaceChildren(h('span', {}, 'Real length:'), box, h('button', { type: 'button', class: 'pv-btn primary', onclick: ok }, 'Set scale'), h('button', { type: 'button', class: 'pv-btn', onclick: () => { calib = null; drawMarks(); showInfo(); } }, 'Cancel'));
    box.focus();
  }

  // --- Marks menu: undo, delete by kind, clear ------------------------------------------------------------------------
  function marksMenu() {
    if (drawing) finish();
    const sh = here();
    const kinds = [['line', 'lines'], ['run', 'runs'], ['area', 'areas'], ['count', 'counts']];
    const remove = (keep, words) => {
      const n = sh.marks.filter((m) => !keep(m)).length;
      if (n > 1 && !confirm(`Delete ${words} on this sheet (${n})?`)) return;
      sh.marks = sh.marks.filter(keep);
      selected = -1; menu.remove(); drawMarks(); changed(); showInfo();
    };
    const menu = h('div', { class: 'pv-menu', role: 'dialog', 'aria-label': 'Marks' },
      h('b', {}, `Marks on this sheet (${sh.marks.length})`),
      h('button', { type: 'button', class: 'pv-opt', disabled: sh.marks.length === 0, onclick: () => { sh.marks.pop(); selected = -1; menu.remove(); drawMarks(); changed(); showInfo(); } }, 'Undo the last mark'),
      h('div', { class: 'pv-opts' }, kinds.map(([kind, words]) => {
        const n = sh.marks.filter((m) => m.kind === kind).length;
        return h('button', { type: 'button', class: 'pv-opt', disabled: n === 0, onclick: () => remove((m) => m.kind !== kind, `all ${words}`) }, `Delete ${words} (${n})`);
      })),
      h('button', { type: 'button', class: 'pv-opt danger', disabled: sh.marks.length === 0, onclick: () => remove(() => false, 'every mark') }, 'Clear all marks'),
      h('button', { type: 'button', class: 'pv-opt', onclick: () => menu.remove() }, 'Close'));
    shell.append(menu);
    menu.querySelector('button:not([disabled])')?.focus();
  }

  // --- Save copy: the part on screen, with its marks, as a new picture in the job's files ------------------------------
  async function copyOut() {
    if (drawing) finish();
    const r = stage.getBoundingClientRect();
    const x0 = Math.max(0, -tx / zoom); const y0 = Math.max(0, -ty / zoom);
    const x1 = Math.min(W, (r.width - tx) / zoom); const y1 = Math.min(H, (r.height - ty) / zoom);
    if (!(x1 > x0 && y1 > y0)) return;
    const w = x1 - x0; const hgt = y1 - y0;
    const k = Math.min(3000 / Math.max(w, hgt), 6);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(hgt * k));
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    status.textContent = 'Saving copy…';
    try {
      await page.render({ canvasContext: g, viewport: page.getViewport({ scale: k, offsetX: -x0 * k, offsetY: -y0 * k }) }).promise;
      // The marks, drawn the way the screen shows them, in the copy's pixels.
      const sh = here();
      g.save(); g.scale(k, k); g.translate(-x0, -y0);
      const px = 1 / k;
      for (const m of sh.marks) {
        const color = { line: '#d92d20', run: '#d92d20', area: '#d92d20', count: '#1d6fd8' }[m.kind];
        g.strokeStyle = color; g.fillStyle = color; g.lineWidth = 3 * px;
        if (m.kind !== 'count' && m.points.length >= 2) {
          g.beginPath(); m.points.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
          if (m.kind === 'area' && m.points.length >= 3) { g.closePath(); g.globalAlpha = 0.15; g.fill(); g.globalAlpha = 1; }
          g.stroke();
        }
        for (const p of m.points) { g.beginPath(); g.arc(p[0], p[1], (m.kind === 'count' ? 7 : 4) * px * 1.5, 0, Math.PI * 2); g.fill(); }
        const words = measure(m, sh.pointsPerFoot);
        if (words && m.points.length >= (m.kind === 'area' ? 3 : m.kind === 'count' ? 1 : 2)) {
          const at = m.kind === 'line' || m.kind === 'run' ? middle(m.points) : centre(m.points);
          g.font = `bold ${18 * px}px sans-serif`; g.textAlign = 'center';
          g.lineWidth = 4 * px; g.strokeStyle = '#fff'; g.strokeText(`${m.label ? `${m.label}: ` : ''}${words}`, at[0], at[1] - 10 * px);
          g.fillText(`${m.label ? `${m.label}: ` : ''}${words}`, at[0], at[1] - 10 * px);
        }
      }
      g.restore();
      const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
      const base = fileName.replace(/\.pdf$/i, '');
      const name = `${base} - sheet ${pageNo} markup ${new Date().toISOString().slice(0, 10)}.jpg`;
      await saveCopy(blob, name);
      status.textContent = 'Copy saved to Files';
    } catch (err) {
      status.textContent = `Copy not saved: ${err.message || 'try again'}`;
    }
  }

  // --- Ask ------------------------------------------------------------------------------------------------------------
  const conversation = []; // [{ q, a, answer }], kept while the viewer is open
  let askPanel = null;
  function toggleAsk() {
    if (askPanel) { askPanel.remove(); askPanel = null; askBtn.setAttribute('aria-expanded', 'false'); return; }
    askBtn.setAttribute('aria-expanded', 'true');
    const log = h('div', { class: 'pv-log', 'aria-live': 'polite' });
    const drawLog = () => log.replaceChildren(...(conversation.length ? conversation.map((x) => h('div', { class: 'pv-qa' },
      h('p', { class: 'pv-q' }, x.q),
      h('div', { class: 'pv-a' },
        h('p', {}, x.answer.answer),
        x.answer.sheets.length > 0 && h('p', { class: 'pv-hint' }, `Sheets: ${x.answer.sheets.join(', ')}`),
        x.answer.assumptions.length > 0 && h('ul', { class: 'pv-assume' }, x.answer.assumptions.map((a) => h('li', {}, a))),
        h('p', { class: 'pv-hint' }, `${{ high: 'Shown on the plans', medium: 'Worked out from the plans', low: 'Not clear on the plans' }[x.answer.confidence]} · AI answer, check it against the plans`)))) : [h('p', { class: 'pv-hint' }, 'Ask about these plans: a dimension, a note, a schedule, or a first count of materials. Zoom in on the area you mean for a sharper look.')]));
    drawLog();
    const scope = h('select', { class: 'pv-scope', 'aria-label': 'Ask about' }, h('option', { value: 'sheet' }, 'This sheet'), h('option', { value: 'set' }, 'Whole plan set'));
    const box = h('textarea', { class: 'pv-askbox', rows: '2', maxlength: '1000', placeholder: 'What is the ceiling height in the break room?', 'aria-label': 'Your question' });
    const send = h('button', { type: 'submit', class: 'pv-btn primary' }, 'Ask');
    const form = h('form', { class: 'pv-askform' }, scope, box, send);
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const question = box.value.trim();
      if (!question) { box.focus(); return; }
      if (scope.value === 'set' && !confirm('Read the whole plan set to answer? It takes longer (up to 3 minutes) and costs more than asking about this sheet.')) return;
      send.disabled = true; send.textContent = 'Reading…';
      try {
        const body = { question, scope: scope.value, context: sheetContext(), history: conversation.map((x) => ({ q: x.q, a: x.a })) };
        if (scope.value === 'sheet') Object.assign(body, await sheetPictures());
        const res = await request('POST', `/api/files/${fileId}/ask`, body);
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error(data?.message || 'The question could not be answered. Try again.');
        conversation.push({ q: question, a: data.answer, answer: data });
        box.value = '';
        drawLog();
        log.lastElementChild?.scrollIntoView({ block: 'nearest' });
      } catch (err) {
        log.append(h('p', { class: 'pv-err', role: 'alert' }, err.message));
      } finally { send.disabled = false; send.textContent = 'Ask'; }
    });
    askPanel = h('div', { class: 'pv-askpanel', role: 'dialog', 'aria-label': 'Ask about the plans' },
      h('div', { class: 'pv-askhead' }, h('b', {}, 'Ask about the plans'), h('button', { type: 'button', class: 'pv-btn', 'aria-label': 'Close questions', onclick: () => toggleAsk() }, '✕')),
      log, form);
    shell.append(askPanel);
    box.focus();
  }

  // What the viewer knows of this sheet, for the reader: where it is, its scale, and the measurements saved on it.
  function sheetContext() {
    const sh = here();
    const lines = [`File ${fileName}, sheet ${pageNo} of ${doc?.numPages ?? 1}.`, sh.pointsPerFoot ? `Scale: ${sh.scaleLabel || 'set'} (measured on this sheet).` : 'No scale set on this sheet.'];
    for (const m of sh.marks.slice(0, 60)) lines.push(`${{ line: 'Length', run: 'Run', area: 'Area', count: 'Count' }[m.kind]}${m.label ? ` "${m.label}"` : ''}: ${measure(m, sh.pointsPerFoot)}`);
    return lines.join('\n');
  }

  // Pictures of this sheet: the whole sheet about 2000 pixels across, and, when zoomed in, the part on screen
  // about 1600 pixels across. JPEG keeps each well under the 5 MB limit.
  async function sheetPictures() {
    const shot = async (x, y, w, hgt, longSide) => {
      const k = longSide / Math.max(w, hgt);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(hgt * k));
      const ctx2 = c.getContext('2d');
      ctx2.fillStyle = '#fff'; ctx2.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx2, viewport: page.getViewport({ scale: k, offsetX: -x * k, offsetY: -y * k }) }).promise;
      return c.toDataURL('image/jpeg', 0.85).split(',')[1];
    };
    const out = { imageBase64: await shot(0, 0, W, H, 2000) };
    const r = stage.getBoundingClientRect();
    const x0 = Math.max(0, -tx / zoom); const y0 = Math.max(0, -ty / zoom);
    const x1 = Math.min(W, (r.width - tx) / zoom); const y1 = Math.min(H, (r.height - ty) / zoom);
    if (x1 > x0 && y1 > y0 && (x1 - x0) * (y1 - y0) < W * H * 0.6) out.zoomBase64 = await shot(x0, y0, x1 - x0, y1 - y0, 1600);
    return out;
  }

  // --- Saving ---------------------------------------------------------------------------------------------------------
  function changed() {
    if (!canSave) { status.textContent = 'Not saved (view only)'; return; }
    status.textContent = 'Saving…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 700);
  }
  async function save() {
    saveTimer = 0;
    if (!canSave) return;
    const n = pageNo;
    const sh = sheets.get(n);
    if (!sh) return;
    try {
      const res = await request('PUT', `/api/files/${fileId}/sheets/${n}`, sh);
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.message || 'Not saved');
      status.textContent = 'Saved';
    } catch (err) { status.textContent = `Not saved: ${err.message}`; }
  }

  // --- Gestures -------------------------------------------------------------------------------------------------------
  const pointers = new Map();
  let gesture = null;
  const local = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 1) gesture = { kind: 'one', start: local(e), last: local(e), moved: false };
    else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      gesture = { kind: 'two', d: dist(a, b), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pointers.has(e.pointerId)) return;
    const p = local(e);
    pointers.set(e.pointerId, p);
    if (gesture?.kind === 'one') {
      if (!gesture.moved && dist(p, gesture.start) > 8) gesture.moved = true;
      if (gesture.moved) { tx += p[0] - gesture.last[0]; ty += p[1] - gesture.last[1]; gesture.last = p; place(); }
    } else if (gesture?.kind === 'two' && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = dist(a, b);
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      tx += mid[0] - gesture.mid[0]; ty += mid[1] - gesture.mid[1];
      zoomAt(d / gesture.d, mid[0], mid[1]);
      gesture.d = d; gesture.mid = mid;
    }
  });
  const end = (e) => {
    if (!pointers.has(e.pointerId)) return;
    pointers.delete(e.pointerId);
    if (gesture?.kind === 'one' && !gesture.moved && e.type === 'pointerup') {
      const [x, y] = gesture.start;
      tap([(x - tx) / zoom, (y - ty) / zoom], [x, y]);
    }
    gesture = pointers.size === 0 ? null : { kind: 'rest' };
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = local(e); zoomAt(Math.exp(-e.deltaY * 0.0015), x, y); }, { passive: false });
  function onKey(e) {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement) { if (e.key === 'Escape' && askPanel) toggleAsk(); return; }
    if (e.key === 'Escape' && askPanel) { toggleAsk(); return; }
    if (e.key === 'Escape') { if (shell.querySelector('.pv-menu')) shell.querySelector('.pv-menu').remove(); else if (drawing || calib) { drawing = null; calib = null; done.hidden = true; drawMarks(); showInfo(); } else close(); }
    else if (e.key === 'PageDown') go(pageNo + 1);
    else if (e.key === 'PageUp') go(pageNo - 1);
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected >= 0) { here().marks.splice(selected, 1); selected = -1; drawMarks(); changed(); showInfo(); }
    else if (e.key === '+' || e.key === '=') zoomBy(1.25);
    else if (e.key === '-') zoomBy(0.8);
  }
  document.addEventListener('keydown', onKey);
  window.addEventListener('resize', () => { if (page && document.body.contains(shell)) fit(); });

  // --- Open -----------------------------------------------------------------------------------------------------------
  try {
    const [fileRes, sheetsRes] = await Promise.all([request('GET', `/api/files/${fileId}/file`), request('GET', `/api/files/${fileId}/sheets`)]);
    if (!fileRes.ok) throw new Error('The file could not be opened.');
    if (sheetsRes.ok) for (const sh of await sheetsRes.json()) sheets.set(sh.page, { pointsPerFoot: sh.pointsPerFoot, scaleLabel: sh.scaleLabel, marks: sh.marks });
    const pdfjs = await import('/vendor/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.min.mjs';
    // isEvalSupported off: the app's security policy allows no generated code.
    doc = await pdfjs.getDocument({ data: new Uint8Array(await fileRes.arrayBuffer()), isEvalSupported: false }).promise;
    status.textContent = canSave ? 'Saved' : 'View only';
    await go(1);
  } catch (err) {
    status.textContent = '';
    info.replaceChildren(h('span', { role: 'alert' }, err.message || 'The file could not be opened.'));
  }
  return { close };
}
