// src/services/company-expense.js
// Which payment categories are the company's own running costs (payroll for the office, payroll tax, rent,
// utilities, accountant and lawyer fees, licences, software, taxes) rather than costs of a job.
//
// Why: a check filed under one of these has no job on purpose (owner, 2026-12-14: "they are company expenses not
// job expenses"), so it must not be flagged red "No job" on the Checks screen (public/app.js) or listed under
// "No job" in Money out's "To look at" (src/services/ledger.js). A job-cost category without a job (Labor,
// Material, Permit…) is still flagged, because there the missing job is a real mistake.
//
// The list comes from the categories the company's checks actually use (production, 2026-12-14): these were never
// put on a job, except Payroll Expense, which is on a job when a crew paycheck is job labor and has none when it
// is office or owner pay. Matching ignores case and extra spaces. Read by src/services/checks.js (companyExpense
// on each check) and src/services/ledger.js (the nojob flag).

const COMPANY_CATEGORIES = new Set([
  'payroll expense', 'payroll tax', 'rent', 'office rent', 'utilities', 'professional fee', 'professional fees',
  'license', 'licenses', 'software', 'tax', 'taxes', 'repayment', 'charitable contributions', 'insurance',
  'bank fee', 'bank fees', 'office expense', 'office supplies',
]);

/** True when a payment in this category belongs to the company itself, not to a job. */
export const isCompanyExpense = (category) => COMPANY_CATEGORIES.has(String(category ?? '').trim().replace(/\s+/g, ' ').toLowerCase());
