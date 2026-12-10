// src/services/plan-sheets.js
// The plan viewer's saved work: for each page (sheet) of a job's PDF file, its scale and the marks drawn on it.
// Serves the plan viewer (public/plan-viewer.js) through GET /api/files/:id/sheets and PUT
// /api/files/:id/sheets/:page (src/app.js). Reads files (0026) and reads/writes plan_sheets (0061).
//
// Rules:
//   * Points are PDF points (1/72 inch of paper) on the page, so marks stay where they were drawn at any zoom and
//     on any screen. The scale is points per real foot: a drawing at 1/4" = 1'-0" is 18 points per foot.
//   * Lengths and areas are worked out in the viewer from these; only the points are stored, so changing a
//     sheet's scale re-measures everything on it.
//   * At most 500 marks a sheet and 200 points a mark.
//
// Security: reading follows the file (row-level security on files decides who sees it, crew included); saving
// needs projects.edit, checked by the route and again by row-level security.

import { HttpError } from '../errors.js';

const KINDS = ['line', 'run', 'area', 'count'];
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
    const min = m.kind === 'count' ? 1 : m.kind === 'area' ? 3 : 2;
    if (points.length < min || points.length > 200) throw invalid('Draw the mark again.');
    const clean = points.map((p) => {
      if (!Array.isArray(p) || p.length !== 2 || !p.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6)) throw invalid('Draw the mark again.');
      return [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
    });
    return { kind: m.kind, points: clean, label: typeof m.label === 'string' ? m.label.replace(/\s+/g, ' ').trim().slice(0, 60) : '' };
  });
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
