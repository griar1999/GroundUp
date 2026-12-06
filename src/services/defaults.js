// src/services/defaults.js
// Starter board labels and templates copied into every new company at signup
// (src/services/companies.js -> status_options and templates tables). They are a starting
// point for a tenant-improvement contractor; each company edits its own copy
// under Settings, and nothing in the code depends on these exact labels.

export const DEFAULT_STATUS_OPTIONS = [
  // Board groups: where a job sits on the board. Keep in step with the seed
  // for existing companies in db/migrations/0009_board_groups_and_job_fields.sql.
  // Bidding comes first: a job starts life as a bid (see db/migrations/0028_estimates.sql).
  { kind: 'group', label: 'Bidding', color: '#579bfc' },
  { kind: 'group', label: 'Awarded / In Progress', color: '#ff642e' },
  { kind: 'group', label: 'Almost Done', color: '#fdab3d' },
  { kind: 'group', label: 'Completed', color: '#00c875', isClosed: true },

  { kind: 'type', label: 'New Build', color: '#00c875' },
  { kind: 'type', label: 'Remodel', color: '#fdab3d' },

  // Starter schedule: copied onto each new job (src/services/projects.js).
  // One step only, so a new company starts clean and adds its own under
  // Settings. Companies that already existed keep the longer list they were
  // given by db/migrations/0010_schedule_payments_costs.sql.
  { kind: 'step', label: 'Construction start', color: '#9aa0a6' },

  { kind: 'phase', label: 'Permits w/ City', color: '#c4a484' },
  { kind: 'phase', label: 'Permits Approved', color: '#9acd32' },
  { kind: 'phase', label: 'In Construction', color: '#fdab3d' },
  { kind: 'phase', label: 'Punch List', color: '#ff642e' },
  { kind: 'phase', label: 'Completed', color: '#00c875', isClosed: true },

  { kind: 'payment', label: 'Not Billed', color: '#c4c4c4' },
  { kind: 'payment', label: 'Not Received', color: '#e2445c' },
  { kind: 'payment', label: '15% Received', color: '#cab641' },
  { kind: 'payment', label: '50% Received', color: '#66ccff' },
  { kind: 'payment', label: '90% Received', color: '#333333' },
  { kind: 'payment', label: '100% Received', color: '#037f4c', isClosed: true },

  { kind: 'signature', label: 'CA Sent', color: '#ff642e' },
  { kind: 'signature', label: 'CA - Pending', color: '#cab641' },
  { kind: 'signature', label: 'Signed', color: '#00c875', isClosed: true },

  { kind: 'delivery', label: 'Scheduled', color: '#0086c0' },
  { kind: 'delivery', label: 'Delivered', color: '#00c875', isClosed: true },
];

// Starter templates (templates table, db/migrations/0019_templates.sql, which
// holds the same wording for companies that existed before). {{Fields}} are
// filled in when a template is used; see src/services/templates.js for the
// list. The contract is a plain starting point for the company to rewrite.
export const STARTER_TEMPLATES = [
  { kind: 'document', name: 'Contract', docKind: 'contract', slot: null, subject: '', body: "Construction Agreement\n\n{{Company}} (Contractor) and {{Client}} (Client) agree as follows.\n\nProject: {{Job name}}, {{Job address}}\n\nScope of work: {{Description}}\n\nContract price: {{Contract total}}, paid according to the payment schedule provided by Contractor.\n\nChanges to the work or the price must be agreed in a signed change order.\n\nDated {{Today}}" },
  { kind: 'document', name: 'Change order', docKind: 'change_order', slot: null, subject: '', body: "Change Order\n\n{{Company}} and {{Client}} agree to the following change to the work at {{Job address}}:\n\n{{Description}}\n\nThis change adds {{Amount}} to the contract, for a new total of {{New contract total}}.\n\nDated {{Today}}" },
  { kind: 'message', name: 'Signature request', docKind: null, slot: 'signature_request', subject: "{{Company}} sent you “{{Document}}” to sign", body: "Hello {{Client}},\n\n{{Company}} sent you “{{Document}}” to review and sign." },
  // Invoicing (db/migrations/0022_invoicing.sql holds the same wording).
  { kind: 'message', name: 'Invoice', docKind: null, slot: 'invoice', subject: 'Invoice {{Invoice number}} for {{Job name}}: {{Amount}}', body: "Hello {{Client}},\n\n{{Company}} sent you invoice {{Invoice number}} for {{Job name}}: {{Payment}}, {{Amount}}." },
  { kind: 'message', name: 'Milestone reminder', docKind: null, slot: 'milestone_reminder', subject: '{{Step}} for {{Job name}} is scheduled for {{Date}}', body: "Hello,\n\n{{Step}} for {{Job name}} is scheduled for {{Date}}. The {{Payment}} payment of {{Amount}} will be invoiced when it is complete.\n\nThis is only a reminder. Nothing is due yet." },
  // The schedule e-mail drafted six weeks before construction (db/migrations/0047_construction_schedule_mail.sql holds the same wording).
  { kind: 'message', name: 'Construction schedule', docKind: null, slot: 'construction_schedule', subject: '{{Job number}} - Construction Schedule - Date {{Start date}}', body: 'Hello Team,\n\nConstruction at {{Job name}} is scheduled to begin {{Start}}.\n\nDeliveries:\nFlooring: {{Floor delivery}}\nFixtures: {{Fixture delivery}}\n\nPlease acknowledge receipt of this email.\n\nThank you,\n{{Company}}' },
];
