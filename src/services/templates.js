// src/services/templates.js
// A company's templates: the wording of documents it sends for signature and
// of the emails Metivo sends for it. Serves /api/templates in src/app.js,
// the Templates screen under Settings and the template picker in a job's
// Documents card (public/app.js). Reads/writes: templates, audit_log.
// Schema and access rules: db/migrations/0019_templates.sql.
//
// Fields are written {{Like this}} in the text.
//   * Document templates are filled in by the screen when one is picked on a
//     job (public/app.js, fillTemplate), because the person then reads and
//     edits the text before sending. DOCUMENT_FIELDS is the list offered.
//   * Message templates are filled in here (fillMessage) at the moment the
//     email is sent. The signing link and privacy line are added by
//     src/services/email.js and are not fields, so they cannot be left out.

import { HttpError } from '../errors.js';
import { recordAudit } from './audit.js';

export const DOCUMENT_FIELDS = ['Client', 'Client PM', 'Job name', 'Job number', 'Job address', 'Company', 'Company address', 'Today', 'Contract total', 'Amount', 'New contract total', 'Description'];
// Which fields each email occasion can use. Mirrored by MESSAGE_FIELDS in public/app.js.
export const MESSAGE_FIELDS = {
  signature_request: ['Client', 'Company', 'Document'],
  invoice: ['Client', 'Company', 'Job name', 'Invoice number', 'Payment', 'Amount', 'Due date'],
  milestone_reminder: ['Client', 'Company', 'Job name', 'Step', 'Date', 'Payment', 'Amount'],
  // Drafted six weeks before a job's construction date (src/services/schedulemail.js). "Start +N" is N days after that date, any N.
  construction_schedule: ['Job name', 'Job number', 'Client', 'Coordinator', 'Company', 'Start', 'Start date', 'Start +1', 'Start +7', 'Floor delivery', 'Fixture delivery'],
};
const DOC_KINDS = ['contract', 'change_order', 'other'];

const COLUMNS = `id, kind, name, doc_kind AS "docKind", slot, subject, body, is_starter AS "isStarter"`;
const invalid = (message) => new HttpError(400, 'invalid_template', message);

function clean(input, kind) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 80) throw invalid('Enter a name of 1 to 80 characters.');
  const body = typeof input.body === 'string' ? input.body.trim() : '';
  if (body.length < 1 || body.length > 8000) throw invalid('The text must be 1 to 8,000 characters.');
  // One line: a subject with a line break would be refused by mail servers.
  const subject = kind === 'message' ? (typeof input.subject === 'string' ? input.subject.replace(/\s+/g, ' ').trim() : '') : '';
  if (kind === 'message' && (subject.length < 1 || subject.length > 150)) throw invalid('Enter a subject of 1 to 150 characters.');
  const docKind = kind === 'document' ? input.docKind : null;
  if (kind === 'document' && !DOC_KINDS.includes(docKind)) throw invalid('Choose what kind of document this makes.');
  return { name, body, subject, docKind };
}

/** Documents first, then messages, each oldest first. */
export async function listTemplates(tx) {
  return (await tx.query(`SELECT ${COLUMNS} FROM templates ORDER BY kind, seq`)).rows;
}

/** A new document template. Messages are fixed occasions and cannot be added. */
export async function createTemplate(tx, ctx, input) {
  const t = clean(input, 'document');
  const { rows } = await tx.query(
    `INSERT INTO templates (company_id, kind, name, doc_kind, body) VALUES ($1, 'document', $2, $3, $4) RETURNING ${COLUMNS}`,
    [ctx.companyId, t.name, t.docKind, t.body],
  );
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'template.created', target: t.name });
  return rows[0];
}

export async function updateTemplate(tx, ctx, id, input) {
  const current = (await tx.query('SELECT kind FROM templates WHERE id = $1', [id])).rows[0];
  if (!current) throw new HttpError(404, 'template_not_found');
  const t = clean(input, current.kind);
  const { rows } = await tx.query(
    `UPDATE templates SET name = $1, doc_kind = $2, subject = $3, body = $4 WHERE id = $5 RETURNING ${COLUMNS}`,
    [t.name, t.docKind, t.subject, t.body, id],
  );
  if (rows.length === 0) throw new HttpError(404, 'template_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'template.updated', target: t.name });
  return rows[0];
}

/** Removes a document template. Documents already sent keep their own text. */
export async function deleteTemplate(tx, ctx, id) {
  const { rows } = await tx.query("DELETE FROM templates WHERE id = $1 AND kind = 'document' RETURNING name", [id]);
  if (rows.length === 0) throw new HttpError(404, 'template_not_found');
  await recordAudit(tx, { companyId: ctx.companyId, actorUserId: ctx.userId, action: 'template.deleted', target: rows[0].name });
}

/** The company's wording for one email occasion, or null to use the built-in one. */
export async function messageFor(tx, slot) {
  return (await tx.query('SELECT subject, body FROM templates WHERE slot = $1', [slot])).rows[0] ?? null;
}

/**
 * Fills a message template. Unknown fields are left as typed so a mistake is
 * visible rather than silently blank; an empty value tidies up after itself
 * ("Hello ," becomes "Hello,").
 * @param {{subject: string, body: string}} template
 * @param {Record<string, string>} values keyed by field name
 * @returns {{ subject: string, paragraphs: string[] }}
 */
export function fillMessage(template, values) {
  const lookup = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), String(v ?? '').replace(/\s+/g, ' ').trim()]));
  const fill = (text) => text
    .replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, name) => (lookup.has(name.toLowerCase()) ? lookup.get(name.toLowerCase()) : whole))
    .replace(/[ \t]+([,.!?])/g, '$1');
  return {
    subject: fill(template.subject).replace(/\s+/g, ' ').trim(),
    paragraphs: fill(template.body).split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean),
  };
}
