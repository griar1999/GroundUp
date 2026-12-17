// src/services/plan-sheets.js
// The plan viewer's saved work: for each page (sheet) of a job's PDF file, its scale and the marks drawn on it.
// Serves the plan viewer (public/plan-viewer.js) through GET /api/files/:id/sheets, PUT /api/files/:id/sheets/:page
// and POST /api/files/:id/ask (questions to the reader about the plans; src/app.js). Reads files (0026) and reads/writes plan_sheets (0061).
//
// Rules:
//   * Points are PDF points (1/72 inch of paper) on the page, so marks stay where they were drawn at any zoom and
//     on any screen. The scale is points per real foot: a drawing at 1/4" = 1'-0" is 18 points per foot.
//   * Lengths and areas are worked out in the viewer from these; only the points are stored, so changing a
//     sheet's scale re-measures everything on it.
//   * At most 500 marks a sheet and 200 points a mark.
//   * Besides the measuring marks (line, run, area, count) there are markup marks (owner, 2026-12-17: "added all the
//     editing tools, pencil, circle, square"): pen and highlight (freehand), box, ellipse, arrow and cloud (two
//     corner points each) and text (one point; its words in label, up to 200 characters). A markup mark may carry a
//     colour, one of COLORS only, so nothing but a known colour reaches the page.
//   * Stamps (owner, 2026-12-17: "pull the stamps from the key page"): a stampdef is a box drawn round a symbol on a
//     sheet (usually the key/legend), named in label; together they are the plan set's stamp list. A stamp is one
//     placed on a sheet: its box (two corners) plus src, the page and box of the symbol it copies. Only these
//     numbers are stored; the viewer draws the picture from the PDF itself, so no image is ever uploaded or kept.
//
// Security: reading follows the file (row-level security on files decides who sees it, crew included); saving
// needs projects.edit, checked by the route and again by row-level security.

import { HttpError } from '../errors.js';

const KINDS = ['line', 'run', 'area', 'count', 'pen', 'highlight', 'box', 'ellipse', 'arrow', 'cloud', 'text', 'stamp', 'stampdef'];
// The viewer's markup colours: red, orange, yellow, green, blue, black.
export const COLORS = ['#e5484d', '#f47722', '#f5c518', '#2f9e44', '#2b7de9', '#1f2328'];
const invalid = (message) => new HttpError(400, 'invalid_sheet', message);

async function needPdf(tx, fileId) {
  const f = (await tx.query("SELECT id FROM files WHERE id = $1 AND mime = 'application/pdf' AND project_id IS NOT NULL", [fileId])).rows[0];
  if (!f) throw new HttpError(404, 'file_not_found');
  return f;
}

/** The saved scale and marks of each sheet of a PDF, by page number. */
export async function listSheets(tx, fileId) {
  await needPdf(tx, fileId);
  return (await tx.query(
    'SELECT page, points_per_foot AS "pointsPerFoot", scale_label AS "scaleLabel", marks, updated_at AS "updatedAt" FROM plan_sheets WHERE file_id = $1 ORDER BY page',
    [fileId],
  )).rows;
}

function readMarks(input) {
  if (!Array.isArray(input) || input.length > 500) throw invalid('A sheet can hold up to 500 marks.');
  return input.map((m) => {
    if (!KINDS.includes(m?.kind)) throw invalid('Draw the mark again.');
    const points = Array.isArray(m.points) ? m.points : [];
    const min = m.kind === 'count' || m.kind === 'text' ? 1 : m.kind === 'area' ? 3 : 2;
    if (points.length < min || points.length > 200) throw invalid('Draw the mark again.');
    const clean = points.map((p) => {
      if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)) throw invalid('Draw the mark again.');
      return [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
    });
    const label = typeof m.label === 'string' ? m.label.replace(/\s+/g, ' ').trim().slice(0, m.kind === 'text' ? 200 : 60) : '';
    if (m.kind === 'text' && !label) throw invalid('Type the note again.');
    if (m.kind === 'stampdef' && !label) throw invalid('Name the stamp.');
    if ((m.kind === 'stamp' || m.kind === 'stampdef') && clean.length !== 2) throw invalid('Draw the stamp again.');
    const out = { kind: m.kind, points: clean, label };
    if (m.kind === 'stamp') out.src = readSource(m.src);
    if (COLORS.includes(m.color)) out.color = m.color;
    return out;
  });
}

// Where a placed stamp's picture comes from: a page of the same file and a box on it, in page points.
function readSource(src) {
  const box = Array.isArray(src?.box) ? src.box : [];
  if (!Number.isInteger(src?.page) || src.page < 1 || src.page > 2000 || box.length !== 4 || !box.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6) || !(box[2] > box[0] && box[3] > box[1])) throw invalid('Place the stamp again.');
  return { page: src.page, box: box.map((v) => Math.round(v * 100) / 100) };
}

/** Saves a sheet's scale and marks (the whole set, as the viewer holds it). */
export async function saveSheet(tx, ctx, fileId, page, input) {
  await needPdf(tx, fileId);
  if (!Number.isInteger(page) || page < 1 || page > 2000) throw invalid('That page is not in the file.');
  const ppf = input?.pointsPerFoot ?? null;
  if (ppf !== null && !(Number.isFinite(ppf) && ppf > 0.001 && ppf < 100000)) throw invalid('Set the scale again.');
  const label = typeof input?.scaleLabel === 'string' ? input.scaleLabel.trim().slice(0, 60) : '';
  const marks = readMarks(input?.marks ?? []);
  return (await tx.query(
    `INSERT INTO plan_sheets (company_id, file_id, page, points_per_foot, scale_label, marks, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (file_id, page) DO UPDATE SET points_per_foot = $4, scale_label = $5, marks = $6, updated_by = $7, updated_at = now()
     RETURNING page, points_per_foot AS "pointsPerFoot", scale_label AS "scaleLabel", marks, updated_at AS "updatedAt"`,
    [ctx.companyId, fileId, page, ppf, label, JSON.stringify(marks), ctx.userId],
  )).rows[0];
}

/** The whole PDF, for asking the reader about the full plan set (the route checks projects.edit first). */
export async function pdfBytes(tx, fileId, store) {
  const f = (await tx.query("SELECT storage_key FROM files WHERE id = $1 AND mime = 'application/pdf' AND project_id IS NOT NULL", [fileId])).rows[0];
  const bytes = f && await store.get(f.storage_key);
  if (!bytes) throw new HttpError(404, 'file_not_found');
  return bytes;
}

// A picture of a sheet sent by the viewer for a question: JPEG or PNG (told by its first bytes), at most 5 MB.
const IMAGE_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function readPicture(base64) {
  if (typeof base64 !== 'string' || !base64 || base64.length > 7_000_000 || !IMAGE_BASE64.test(base64)) return null;
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { mime: 'image/jpeg', bytes };
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { mime: 'image/png', bytes };
  return null;
}

/**
 * Reads and bounds a question from the viewer: the question itself, what the viewer knows of the sheet (scale and
 * saved measurements, as text it composed), and up to 6 earlier questions and answers of the conversation.
 */
export function readQuestion(input) {
  const question = typeof input?.question === 'string' ? input.question.trim().slice(0, 1000) : '';
  if (!question) throw new HttpError(400, 'invalid_question', 'Type your question.');
  const context = typeof input?.context === 'string' ? input.context.trim().slice(0, 3000) : '';
  const history = (Array.isArray(input?.history) ? input.history : []).slice(-6)
    .map((x) => ({ q: String(x?.q ?? '').trim().slice(0, 1000), a: String(x?.a ?? '').trim().slice(0, 2000) }))
    .filter((x) => x.q && x.a);
  return { question, context, history, scope: input?.scope === 'set' ? 'set' : 'sheet' };
}
