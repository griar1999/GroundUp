# Working on GroundUp

GroundUp is a multi-company construction management app (now named Tectura; live at app.tecturainc.com). Each customer company is a tenant. The first customer is a tenant-improvement contractor.

## Rules that do not bend
- Keep this repository private. Never commit credentials, database dumps, uploads, customer documents or backup archives.
- Company separation is enforced in the database. Every table holding company data has a `company_id` column and row-level security policies, and every new such table gets a test proving another company cannot read or write it.
- All request handling goes through `withTenant` (src/db/tenant.js). `withSystem` bypasses company separation and is only for signup, session lookup and accepting invitations. Adding a new `withSystem` call needs a comment saying why.
- Identity, company and role come from the verified login session and our own database, never from request headers or bodies.
- Two-factor sign-in is required for every user, crew included. Do not add an opt-out.
- Login is handled by an external login provider. Do not store passwords or second factors here.
- Never store card numbers or bank logins. Connection tokens (Plaid, QuickBooks, Gmail, Dropbox) are encrypted at rest and never sent to the browser.
- Record changes to money, access and settings in the audit log. The log is append-only.
- Do not deploy, change DNS, or run destructive data operations without the owner's authorization for that action.
- Nothing about one customer's workflow is hardcoded. Labels, phases and milestones are per-company settings.

## Build and test
- Install: `npm ci`. Tests: `npm test` (runs against PGlite, an in-process Postgres; no database server needed).
- Migrations are forward-only SQL files in db/migrations. Never edit one that has run against a real database.

## Roles
owner: everything, and the only role that sees company money by default. office: settings. pm: projects. crew: plans and schedules only. An owner can grant individual permissions (such as seeing financials) and a job title to a specific member; managing members and billing can never be granted. The list is src/permissions.js.

## UI standard
Minimize clicks and steps. Do not add unnecessary expand steps or intermediate dropdowns. Date and period labels open their picker directly; keep frequently used filters visible. Use compact cards: white surface, subtle border, 12px radius, 14px 16px padding, 10px gaps. Controls are at least 40px tall, with readable text and visible keyboard focus, and no horizontal overflow at 320px. On phones, wide tables become cards that keep every action, filter and essential field. Use small icons for actions (pencil to edit, plus to add, trash to remove, arrows to move); only Save and Cancel are word buttons. Every icon carries an aria-label and tooltip and keeps a 40px touch area. Crew use this on phones at job sites, so every crew screen must work one-handed on a small screen.

Editing in place (applies to every page, existing and new): text a person may change is edited where it stands by tapping the words themselves. Only the written words are the tap target, never the whole row or field, so a tap on the blank space beside them does what the card or row does (opens the record) or nothing; use `onWords` / `editOnHold` in public/app.js, and keep an editable name or amount only as wide as its text. The box that appears has no frame: same place, same size of type, a line under the words (class `inplace` in public/styles.css), and it is only as wide as what is typed. Enter or leaving the box saves, Escape cancels. Forms with their own Save and Cancel keep ordinary framed boxes.

Look and clarity (owner's standard, approved 2026-12-06; applies to every page, existing and new): the app must be user friendly, easy to understand and modern. Colours are midnight blue (`--accent`, headers and headings) with orange (`--action`) for the one main action and what is active; orange carries midnight text (`--action-text`), and orange as text or a thin icon on white uses `--action-ink`. Green stays for money received, red for late. Cards are soft: no outline, 16px radius, a light shadow. Every figure carries a label ("Starts", "Contract", "Schedule · 1 of 3 steps", "Paid · $x of $y"); a chip says what it is ("Phase: not set"), never a bare placeholder. Nothing used every day is reachable only by a gesture or an unlabeled icon: where an icon alone is not obvious it gets a short label (the job screen's quick actions). Section headings are plain words with their count. Controls still keep a 40px touch area.

Detail cards (applies to every page, existing and new; see the Job tab's details card, `fact` in public/app.js and `.js-fact` in public/styles.css): each detail is a small uppercase heading over its value, with its icons (call, mail, map) on the right of the row. No loose unlabelled chips. An address is two lines: street, then city, state and ZIP, never repeating the city. A person shows the name in bold with phone and e-mail in small type under it; a client's name opens the client's profile. Short facts (job number, type, signature, end date) sit side by side, two to a row on a phone.

## Code comments standard
Write code a new developer can follow without asking. Every new file, and every file you substantially change, starts with a short header comment: what it does, which screen or feature it serves, the data it reads or writes (tables, API routes), and how it connects to other files. Comment the why, not the what: business rules and their reasons (units such as cents vs dollars, day boundaries and time zones, who may see or change what), non-obvious workarounds, and security decisions. Keep comments accurate when you change the code next to them; delete comments that no longer apply. Never place comments inside strings or template literals that are sent to the browser or parsed by the build.
