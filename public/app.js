// public/app.js
// All GroundUp screens so far, drawn in the browser from the API:
//   signed out            -> Welcome: Sign in / Create account (links to
//                            /auth/login and /auth/signup)
//   signed in, no company -> Set up, step 1: company details (POST /api/signup)
//   just created company  -> Set up, step 2: invite your team, or Skip
//                            (POST /api/invitations)
//   invitation link       -> /invite?token=...  (POST /api/invitations/accept)
//   signed in, #/jobs     -> Jobs: the board, divided into the company's groups
//                            (GET /api/projects, /api/settings/statuses)
//   #/jobs/new, #/jobs/id -> one job: summary and schedule (POST
//                            /api/projects, POST /api/projects/:id/tasks,
//                            PATCH/DELETE /api/tasks/:id)
//                            Owners also see Payments and Costs
//                            (/api/projects/:id/money, .../payments,
//                            .../costs, /api/payments/:id, /api/costs/:id,
//                            /api/project-money)
//   #/jobs/id/edit        -> change a job's details, archive it (PATCH
//                            /api/projects/:id)
//   #/team                -> Team: members, and for owners the invite form
//                            (GET /api/me, /api/members, /api/invitations;
//                            POST/DELETE /api/invitations)
//   #/settings            -> Settings: the company's lists (owner, office) and company
//                            details (owner) (/api/settings/statuses,
//                            /api/settings/milestones, GET/PATCH /api/company)
//   sign out              -> POST /auth/logout
//
// Loaded by public/index.html, styled by public/styles.css. Served as static
// files by Cloudflare (see "assets" in wrangler.jsonc); only /api and /auth
// reach the Worker.
//
// Security decisions:
//   * This file never decides what someone may see. It only hides controls the
//     API would refuse anyway; the API and the database enforce the rules.
//   * Everything from the server is written with textContent, never as HTML,
//     so a name or email containing markup cannot run as script.
//   * The sign-in cookie is HttpOnly, so nothing here can read it.
//   * An invitation token is taken out of the address bar at once and kept
//     only for this tab (sessionStorage), so it is not left in history or sent
//     to another site.

const root = document.getElementById('app');

// Which company's data to show when a person belongs to several. Only a
// preference: the server checks membership on every request.
const COMPANY_KEY = 'gu_company';
const INVITE_KEY = 'gu_invite';
// Holds the id of a company created in this tab until its owner finishes or
// skips the invite step, so a refresh returns to that step instead of losing
// it. Tab-only on purpose: the step is never forced on a later visit.
const SETUP_KEY = 'gu_setup';
// localStorage: '1' when this device chose "Remember me" on the welcome screen.
const REMEMBER_KEY = 'gu_remember';

const ROLE_LABELS = { owner: 'Owner', office: 'Office', pm: 'Project manager', crew: 'Crew' };

// Suggestions only. The trade field is free text, so a company whose work is
// not listed simply types it.
const TRADE_SUGGESTIONS = ['General contractor', 'Tenant improvement', 'Residential remodel', 'Electrical', 'Plumbing', 'HVAC', 'Concrete', 'Framing', 'Drywall', 'Painting', 'Roofing', 'Flooring', 'Landscaping'];

// Plain-language text for the error codes the API returns (src/errors.js).
const ERROR_TEXT = {
  invalid_company_name: 'Enter a company name of 1 to 120 characters.',
  invalid_email: 'Enter a valid email address.',
  invalid_role: 'Choose a role.',
  invitation_invalid: 'This invitation is not valid for the account you signed in with, or it has expired. Ask the person who invited you to send a new one.',
  already_member: 'You are already a member of this company.',
  forbidden: 'Your role does not allow this.',
  label_exists: 'That name is already used by another phase.',
  invalid_label: 'Enter a name of 1 to 60 characters.',
  project_not_found: 'That job could not be found. It may belong to another company.',
  task_not_found: 'That schedule step no longer exists.',
  payment_not_found: 'That payment no longer exists.',
  cost_not_found: 'That cost no longer exists.',
  milestone_not_found: 'That milestone no longer exists.',
  no_milestones: 'Your company has no payment milestones yet. Add them under Settings, or add payments by hand below.',
  two_factor_required: 'Two-factor sign-in is required. Sign out and sign in again with your passkey or authenticator app.',
};

/** Small DOM builder: el('p', { class: 'meta' }, 'text', childNode). */
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(ERROR_TEXT[code] ?? message ?? 'Something went wrong. Please try again.');
    this.status = status;
    this.code = code;
  }
}

async function api(method, path, body) {
  const headers = { accept: 'application/json' };
  const companyId = localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message);
  return data;
}

function show(...nodes) {
  root.replaceChildren(...nodes);
  window.scrollTo(0, 0);
}

function notice(text, kind = '') {
  return el('p', { class: `notice ${kind}`.trim(), role: kind === 'error' ? 'alert' : 'status' }, text);
}

/** Runs a form's work with its button disabled, and shows a failure under it. */
async function submitting(form, work) {
  const button = form.querySelector('button[type=submit]');
  form.querySelector('.notice.error')?.remove();
  button.disabled = true;
  try {
    await work();
  } catch (err) {
    form.append(notice(err.message, 'error'));
  } finally {
    button.disabled = false;
  }
}

async function signOut() {
  const res = await fetch('/auth/logout', { method: 'POST', headers: { accept: 'application/json' } });
  const data = await res.json().catch(() => null);
  localStorage.removeItem(COMPANY_KEY);
  sessionStorage.removeItem(INVITE_KEY);
  sessionStorage.removeItem(SETUP_KEY);
  // Only ever our own address or the login provider's sign-out address, both
  // chosen by our server.
  location.assign(data?.redirect ?? '/');
}

function brand() {
  return el('span', { class: 'brand' }, el('img', { src: '/logo-dark.svg', alt: 'GroundUp', width: 28, height: 28 }), el('span', { class: 'brand-name', 'aria-hidden': 'true' }, 'GroundUp'));
}

function header(pageName, me) {
  const many = me && me.memberships.length > 1;
  return el(
    'header',
    { class: 'header' },
    brand(),
    pageName && el('h1', { class: 'page-name' }, pageName),
    el('span', { class: 'spacer' }),
    // Several companies: the switcher is always visible, no extra menu.
    many &&
      el(
        'select',
        {
          'aria-label': 'Company',
          onchange: (e) => {
            localStorage.setItem(COMPANY_KEY, e.target.value);
            start();
          },
        },
        me.memberships.map((m) => el('option', { value: m.companyId, selected: m.companyId === me.current?.companyId }, m.companyName)),
      ),
    me && !many && me.current && el('span', { class: 'who', title: me.current.companyName }, me.current.companyName),
    me && el('button', { type: 'button', class: 'quiet', onclick: signOut }, 'Sign out'),
  );
}

// --- Welcome (signed out) ----------------------------------------------------

function welcomeScreen(hasInvite) {
  // The choice is remembered on this device (not on the server) so a crew
  // member on their own phone ticks it once. It is off until someone ticks it,
  // because a shared office computer should not stay signed in for a month.
  let remembered = false;
  try {
    remembered = localStorage.getItem(REMEMBER_KEY) === '1';
  } catch {
    // Storage can be blocked (private browsing); the box simply starts empty.
  }
  const setRemember = (on) => {
    try {
      localStorage.setItem(REMEMBER_KEY, on ? '1' : '0');
    } catch {
      // Not saved for next time; the links below still follow the box.
    }
    for (const link of document.querySelectorAll('.hero .actions a')) {
      const url = new URL(link.href);
      if (on) url.searchParams.set('remember', '1');
      else url.searchParams.delete('remember');
      link.href = url.pathname + url.search;
    }
  };
  show(
    el(
      'main',
      { class: 'main narrow welcome' },
      el(
        'section',
        { class: 'card hero' },
        el('img', { class: 'hero-mark', src: '/logo.svg', alt: '', width: 56, height: 56 }),
        el('h1', { class: 'hero-title' }, hasInvite ? 'You have been invited to GroundUp' : 'GroundUp'),
        el(
          'p',
          { class: 'hero-lead' },
          hasInvite
            ? 'Sign in, or create your account with the email address the invitation was sent to.'
            : 'Every job in one place, from the first bid to the last payment.',
        ),
        !hasInvite &&
          el(
            'ul',
            { class: 'points' },
            el('li', {}, 'Projects, schedules and plans your crew can open on their phones'),
            el('li', {}, 'Invoices, payments and job costs tied to each project'),
            el('li', {}, 'Owners decide exactly who sees what'),
          ),
        el(
          'div',
          { class: 'actions' },
          el('a', { class: 'button primary', href: '/auth/login' }, 'Sign in'),
          el('a', { class: 'button', href: '/auth/signup' }, 'Create account'),
        ),
        el(
          'label',
          { class: 'check' },
          el('input', { type: 'checkbox', id: 'remember', checked: remembered, onchange: (e) => setRemember(e.target.checked) }),
          'Remember me',
        ),
        el('p', { class: 'meta' }, 'Every account is protected by two-factor sign-in: a passkey, or a password plus an authenticator app.'),
      ),
    ),
  );
  if (remembered) setRemember(true);
}

// --- Set up -----------------------------------------------------------------

/** "1 Company  2 Team" with the current step marked for screen readers too. */
function steps(current) {
  return el(
    'ol',
    { class: 'steps', 'aria-label': 'Set-up steps' },
    ['Company', 'Team'].map((name, i) =>
      el('li', { class: i + 1 === current ? 'current' : i + 1 < current ? 'done' : '', 'aria-current': i + 1 === current ? 'step' : null }, el('span', { class: 'num' }, i + 1), name),
    ),
  );
}

function field(labelText, attrs, hint) {
  const input = el('input', attrs);
  return { input, node: el('label', {}, hint ? el('span', {}, labelText, ' ', el('span', { class: 'optional' }, hint)) : labelText, input) };
}

// Step 1. Only the name is required: a new customer can get in with one field
// and fill in the rest now or later.
/**
 * The company detail inputs, shared by set-up step 1 and Settings.
 * @returns {{ nodes: Node[], read: () => object, first: HTMLInputElement }}
 */
function companyFields(values = {}) {
  const name = field('Company name', { name: 'companyName', value: values.name ?? '', required: true, maxlength: 120, autocomplete: 'organization' });
  const trade = field('Type of work', { name: 'trade', value: values.trade ?? '', maxlength: 60, list: 'trade-list', autocomplete: 'off' }, 'optional');
  const phone = field('Phone', { name: 'phone', value: values.phone ?? '', type: 'tel', maxlength: 30, autocomplete: 'tel', inputmode: 'tel' }, 'optional');
  const address = field('Street address', { name: 'addressLine', value: values.addressLine ?? '', maxlength: 120, autocomplete: 'street-address' }, 'optional');
  const city = field('City', { name: 'city', value: values.city ?? '', maxlength: 80, autocomplete: 'address-level2' });
  const region = field('State', { name: 'region', value: values.region ?? '', maxlength: 40, autocomplete: 'address-level1' });
  const postal = field('ZIP', { name: 'postalCode', value: values.postalCode ?? '', maxlength: 12, autocomplete: 'postal-code', inputmode: 'numeric' });
  const license = field('Contractor license number', { name: 'licenseNumber', value: values.licenseNumber ?? '', maxlength: 40, autocomplete: 'off' }, 'optional');
  return {
    first: name.input,
    nodes: [
      name.node,
      trade.node,
      el('datalist', { id: 'trade-list' }, TRADE_SUGGESTIONS.map((t) => el('option', { value: t }))),
      phone.node,
      address.node,
      el('div', { class: 'grid-3' }, city.node, region.node, postal.node),
      license.node,
    ],
    read: () => ({
      companyName: name.input.value,
      trade: trade.input.value,
      phone: phone.input.value,
      addressLine: address.input.value,
      city: city.input.value,
      region: region.input.value,
      postalCode: postal.input.value,
      licenseNumber: license.input.value,
    }),
  };
}

function companyStep(me, message) {
  const fields = companyFields();

  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const result = await api('POST', '/api/signup', fields.read());
          localStorage.setItem(COMPANY_KEY, result.company.id);
          sessionStorage.setItem(SETUP_KEY, result.company.id);
          await start();
        });
      },
    },
    fields.nodes,
    el('button', { type: 'submit', class: 'primary' }, 'Continue'),
  );
  show(
    header('Set up', me),
    el(
      'main',
      { class: 'main narrow' },
      message,
      steps(1),
      el(
        'section',
        { class: 'card' },
        el('h2', {}, 'Your company'),
        el('p', { class: 'meta' }, `Signed in as ${me.signedInAs.email}. You will be the owner.`),
        form,
      ),
      el('p', { class: 'meta center' }, 'Joining a company that already uses GroundUp? Open the invitation link you were sent instead.'),
    ),
  );
  fields.first.focus();
}

// --- Invitations (shared by set-up step 2 and the Team screen) ---------------

/** Email + role + Invite. Calls onCreated(link, email) after each invitation. */
function inviteForm(onCreated) {
  const email = el('input', { type: 'email', name: 'email', required: true, autocomplete: 'off', inputmode: 'email' });
  // Crew is the default because most people a contractor invites are crew,
  // and it is the role that can see the least.
  const role = el('select', { name: 'role' }, ['crew', 'pm', 'office', 'owner'].map((r) => el('option', { value: r }, ROLE_LABELS[r])));
  const form = el(
    'form',
    {
      class: 'form inline',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const created = await api('POST', '/api/invitations', { email: email.value, role: role.value });
          await onCreated(`${location.origin}/invite?token=${created.token}`, created.email);
        });
      },
    },
    el('label', {}, 'Email', email),
    el('label', {}, 'Role', role),
    el('button', { type: 'submit', class: 'primary' }, 'Invite'),
  );
  return form;
}

/** The one-time link for an invitation just created, with a Copy button. */
function inviteLink(link, email) {
  const input = el('input', { class: 'link-box', readonly: true, value: link, 'aria-label': `Invitation link for ${email}`, onfocus: (e) => e.target.select() });
  const copied = el('span', { class: 'meta', role: 'status' });
  return el(
    'div',
    { class: 'form' },
    // The link is shown once: only a scrambled copy is stored, so it cannot be
    // shown again later.
    notice(`Send this link to ${email}. It works once, only for that email address, for 7 days. It will not be shown again.`),
    input,
    el(
      'div',
      { class: 'row' },
      el(
        'button',
        {
          type: 'button',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(link);
              copied.textContent = 'Copied';
            } catch {
              input.focus();
              copied.textContent = 'Press and hold the link to copy it.';
            }
          },
        },
        'Copy link',
      ),
      copied,
    ),
  );
}

// Step 2. Inviting is optional: a one-person company, or an owner who wants
// to look around first, skips straight to the app.
function inviteStep(me) {
  const links = el('div', { class: 'form' });
  const finish = (message) => {
    sessionStorage.removeItem(SETUP_KEY);
    // Set-up ends on the board, where the next thing to do is add a job.
    return go('#/jobs', notice(message));
  };
  const skip = el('button', { type: 'button', class: 'quiet small', onclick: () => finish(`${me.current.companyName} is set up. You can invite people any time from Team.`) }, 'Skip');
  const done = el('button', { type: 'button', class: 'primary', hidden: true, onclick: () => finish(`${me.current.companyName} is set up.`) }, 'Done');
  const form = inviteForm((link, email) => {
    links.prepend(inviteLink(link, email));
    form.reset();
    // Once someone has been invited the way forward is "Done", not "Skip".
    skip.hidden = true;
    done.hidden = false;
  });
  show(
    header('Set up', me),
    el(
      'main',
      { class: 'main narrow' },
      steps(2),
      el(
        'section',
        { class: 'card' },
        el('div', { class: 'row' }, el('h2', {}, 'Invite your team'), el('span', { class: 'spacer' }), skip),
        el('p', { class: 'meta' }, 'Add the people who work with you. Crew see plans and schedules only; you decide who sees money.'),
        form,
        links,
        done,
      ),
    ),
  );
}

// --- Sections and routing ---------------------------------------------------
// The part after # in the address chooses the screen, so the phone's back
// button and bookmarks work: #/jobs, #/jobs/new, #/jobs/<id>, #/team,
// #/settings.

/** The /api/me answer for the signed-in person; set by start(). */
let session = null;
/** A one-time message for the next screen (for example "Job archived."). */
let flash = null;
/** Board filters, kept while moving between screens so a search is not lost. */
const jobsView = { archived: false, query: '', filter: 'all' };

function nav(active) {
  const tab = (key, label) => el('a', { class: 'tab', href: `#/${key}`, 'aria-current': active === key ? 'page' : null }, label);
  // Settings is shown only to people who can use it (owner and office).
  const settings = session?.current?.permissions.includes('settings.manage');
  return el('nav', { class: 'tabs', 'aria-label': 'Sections' }, tab('jobs', 'Jobs'), tab('team', 'Team'), settings && tab('settings', 'Settings'));
}

/** Goes to a screen, optionally with a message to show there. */
function go(hash, message = null) {
  flash = message;
  if (location.hash === hash) route();
  else location.hash = hash;
}

async function route() {
  const me = session;
  if (!me?.current) return;
  const message = flash;
  flash = null;
  const [, section, id, action] = location.hash.split('/');
  try {
    if (section === 'team') return await teamScreen(me, message);
    if (section === 'settings') return await settingsScreen(me, message);
    if (section === 'jobs' && id === 'new') return await newJobScreen(me);
    if (section === 'jobs' && id && action === 'edit') return await editJobScreen(me, id);
    if (section === 'jobs' && id) return await jobScreen(me, id, message);
    return await jobsScreen(me, message);
  } catch (err) {
    // Signed out in the meantime (idle limit): start over at the welcome screen.
    if (err.status === 401) return start();
    show(header('', me), nav(''), el('main', { class: 'main narrow' }, notice(err.message, 'error'), el('a', { class: 'button', href: '#/jobs' }, 'Back to Jobs')));
  }
}

window.addEventListener('hashchange', () => route());

// --- Jobs -------------------------------------------------------------------

const PHASE_COLOR = /^#[0-9a-f]{6}$/i;

/** A colored dot for a phase. Set through the style object, not a style
    attribute, because the site's content security policy blocks inline styles. */
function dot(color) {
  const node = el('span', { class: 'dot', 'aria-hidden': 'true' });
  if (PHASE_COLOR.test(color ?? '')) node.style.background = color;
  return node;
}

/** "2026-03-03" -> "Mar 3". Built from the parts so the day never shifts with
    the reader's time zone; the year is shown only when it is not this year. */
function day(text) {
  const [y, m, d] = text.split('-').map(Number);
  const options = { month: 'short', day: 'numeric' };
  if (y !== new Date().getFullYear()) options.year = 'numeric';
  return new Date(y, m - 1, d).toLocaleDateString(undefined, options);
}

/** Today as "2026-03-03" where the reader is. Job dates are plain calendar
    days, so "late" means the day has passed on the reader's own calendar. */
function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Whole days from one calendar day to another. */
function daysBetween(from, to) {
  const utc = (text) => Date.UTC(...text.split('-').map((n, i) => (i === 1 ? Number(n) - 1 : Number(n))));
  return Math.round((utc(to) - utc(from)) / 86400000);
}

function dateRange(job) {
  if (job.startDate && job.endDate) return `${day(job.startDate)} – ${day(job.endDate)}`;
  if (job.startDate) return `Starts ${day(job.startDate)}`;
  if (job.endDate) return `Due ${day(job.endDate)}`;
  return '';
}

/** The company's labels of one kind (group, phase, type, signature, step), in order. */
const ofKind = (labels, kind) => labels.filter((l) => l.kind === kind);
const labelById = (labels, id) => labels.find((l) => l.id === id);

/** A label shown as a colored dot and its name. */
function labelChip(label) {
  return label && el('span', { class: 'chip with-dot' }, dot(label.color), label.label);
}

/** A thin bar: how much of something is done. Text beside it says the same,
    so the bar is decoration for a screen reader. */
function bar(value, max, kind = '') {
  return el('progress', { class: `bar ${kind}`.trim(), value: String(Math.min(value, max)), max: String(max || 1), 'aria-hidden': 'true' });
}

// A bill waited on for longer than this is flagged on the board. Net-30 is the
// usual term; this only decides what is highlighted, never what is owed.
const WAITING_DAYS = 30;

/** What needs a look on this job, as short lines. Empty when nothing does. */
function attention(job, money) {
  const lines = [];
  if (job.nextDue && job.nextDue < today()) lines.push(`Late: ${job.nextTitle} · was due ${day(job.nextDue)}`);
  // money is only ever present for people with financials.view.
  if (money?.waitingSince && daysBetween(money.waitingSince, today()) > WAITING_DAYS) {
    lines.push(`Payment billed ${day(money.waitingSince)} not received`);
  }
  return lines;
}

/** One job on the board. The whole card is a link, so a tap anywhere opens it. */
function jobCard(job, money, labels) {
  const type = labelById(labels, job.typeId);
  const flags = attention(job, money);
  const late = job.nextDue && job.nextDue < today();
  const contract = money?.contractAmountCents ?? null;
  return el(
    'a',
    { class: 'card job', href: `#/jobs/${job.id}` },
    el(
      'div',
      { class: 'row' },
      el('span', { class: 'name' }, job.name),
      job.jobNumber && el('span', { class: 'chip' }, `#${job.jobNumber}`),
      labelChip(labelById(labels, job.phaseId)),
    ),
    (job.clientName || job.city || type) && el('span', { class: 'meta' }, [job.clientName, job.city, type?.label].filter(Boolean).join(' · ')),
    job.taskCount > 0 && el('span', { class: 'row meta' }, bar(job.doneCount, job.taskCount), `${job.doneCount}/${job.taskCount} steps`),
    job.nextDue && !late && el('span', { class: 'meta' }, `Next: ${job.nextTitle} · ${day(job.nextDue)}`),
    flags.map((text) => el('span', { class: 'meta flag' }, text)),
    contract !== null &&
      el('span', { class: 'row meta' }, bar(money.receivedCents, contract, 'paid'), `${dollars(money.receivedCents)} of ${dollars(contract)} received`),
    money?.waitingCents > 0 && el('span', { class: 'meta' }, `${dollars(money.waitingCents)} billed, not yet received`),
  );
}

async function jobsScreen(me, message) {
  const canEdit = me.current.permissions.includes('projects.edit');
  const [jobs, labels, moneyRows] = await Promise.all([
    api('GET', `/api/projects${jobsView.archived ? '?archived=1' : ''}`),
    api('GET', '/api/settings/statuses'),
    me.current.permissions.includes('financials.view') ? api('GET', '/api/project-money') : [],
  ]);
  const boardGroups = ofKind(labels, 'group');
  const moneyByJob = new Map(moneyRows.map((m) => [m.projectId, m]));
  const needsLook = (job) => attention(job, moneyByJob.get(job.id)).length > 0;
  const board = el('div', { class: 'groups' });
  const filters = el('div', { class: 'filters', role: 'group', 'aria-label': 'Show' });
  // A filter left on a group that has since been removed falls back to All.
  if (!['all', 'attention'].includes(jobsView.filter) && !boardGroups.some((g) => g.id === jobsView.filter)) jobsView.filter = 'all';

  // The board follows the company's own groups, in their order. The chips
  // above it narrow the board to one group, or to the jobs with something
  // late; every chip is one tap and always visible.
  const draw = () => {
    const q = jobsView.query.trim().toLowerCase();
    const found = jobs.filter((j) => !q || [j.name, j.jobNumber, j.clientName, j.address, j.city, j.clientPm].some((v) => v.toLowerCase().includes(q)));
    const chip = (key, label, count, flag) =>
      el(
        'button',
        {
          type: 'button',
          class: `filter${flag && count > 0 ? ' flagged' : ''}`,
          'aria-pressed': String(jobsView.filter === key),
          onclick: () => {
            jobsView.filter = key;
            draw();
          },
        },
        label,
        el('span', { class: 'count' }, String(count)),
      );
    filters.replaceChildren(
      chip('all', 'All', found.length),
      ...boardGroups.map((g) => chip(g.id, g.label, found.filter((j) => j.groupId === g.id).length)),
      chip('attention', 'Needs attention', found.filter(needsLook).length, true),
    );
    const shown = found.filter((j) => jobsView.filter === 'all' || (jobsView.filter === 'attention' ? needsLook(j) : j.groupId === jobsView.filter));
    const groups = [
      ...boardGroups.map((g) => ({ label: g.label, color: g.color, jobs: shown.filter((j) => j.groupId === g.id) })),
      { label: 'No group', color: '', jobs: shown.filter((j) => !boardGroups.some((g) => g.id === j.groupId)) },
    ].filter((g) => g.jobs.length > 0);
    if (groups.length === 0) {
      const text = jobs.length === 0
        ? jobsView.archived
          ? 'No archived jobs.'
          : canEdit
            ? 'No jobs yet. Add your first job to start the board.'
            : 'No jobs yet.'
        : jobsView.filter === 'attention' && found.length > 0
          ? 'Nothing needs attention.'
          : 'No jobs match.';
      board.replaceChildren(el('p', { class: 'card meta center' }, text));
      return;
    }
    board.replaceChildren(
      ...groups.map((g) =>
        el(
          'section',
          { class: 'group', 'aria-label': g.label },
          el('h2', { class: 'group-title' }, dot(g.color), g.label, el('span', { class: 'meta' }, String(g.jobs.length))),
          g.jobs.map((job) => jobCard(job, moneyByJob.get(job.id), labels)),
        ),
      ),
    );
  };

  const search = el('input', {
    type: 'search',
    'aria-label': 'Search jobs',
    placeholder: 'Search jobs',
    value: jobsView.query,
    oninput: (e) => {
      jobsView.query = e.target.value;
      draw();
    },
  });
  draw();
  show(
    header(jobsView.archived ? 'Archived jobs' : 'Jobs', me),
    nav('jobs'),
    el(
      'main',
      { class: 'main' },
      message,
      el('div', { class: 'toolbar' }, search, canEdit && !jobsView.archived && el('a', { class: 'button primary', href: '#/jobs/new' }, 'New job')),
      jobs.length > 0 && filters,
      board,
      el(
        'button',
        {
          type: 'button',
          class: 'quiet small center-self',
          onclick: () => {
            jobsView.archived = !jobsView.archived;
            go('#/jobs');
          },
        },
        jobsView.archived ? 'Back to active jobs' : 'Show archived jobs',
      ),
    ),
  );
}

/** The job details form, used for a new job and for editing one. */
function jobForm(job, labels, submitLabel, onSave, extra) {
  const input = (name, attrs = {}) => el('input', { name, value: job[name] ?? '', autocomplete: 'off', ...attrs });
  // A drop-down of the company's own labels of one kind.
  const pick = (name, kind, none) =>
    el(
      'select',
      { name },
      el('option', { value: '' }, none),
      ofKind(labels, kind).map((l) => el('option', { value: l.id, selected: l.id === job[name] }, l.label)),
    );
  const notes = el('textarea', { name: 'notes', rows: 3, maxlength: 4000 }, job.notes ?? '');
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(form));
        // An empty date box or "none" choice means "not set", which the API takes as null.
        for (const key of ['groupId', 'phaseId', 'typeId', 'signatureStatusId', 'startDate', 'endDate', 'walkthroughDate']) data[key] = data[key] || null;
        submitting(form, () => onSave(data));
      },
    },
    el('label', {}, 'Job name', input('name', { required: true, maxlength: 120 })),
    el('div', { class: 'grid-2' }, el('label', {}, 'Group', pick('groupId', 'group', 'No group')), el('label', {}, 'Phase', pick('phaseId', 'phase', 'No phase'))),
    el('div', { class: 'grid-2' }, el('label', {}, 'Job number', input('jobNumber', { maxlength: 30 })), el('label', {}, 'Job type', pick('typeId', 'type', 'Not set'))),
    el('div', { class: 'grid-2' }, el('label', {}, 'Client', input('clientName', { maxlength: 120 })), el('label', {}, 'Client PM', input('clientPm', { maxlength: 120 }))),
    el('label', {}, 'Job address', input('address', { maxlength: 200 })),
    el('div', { class: 'grid-2' }, el('label', {}, 'City', input('city', { maxlength: 80 })), el('label', {}, 'Signature', pick('signatureStatusId', 'signature', 'Not set'))),
    el('div', { class: 'grid-2' }, el('label', {}, 'Start date', input('startDate', { type: 'date' })), el('label', {}, 'End date', input('endDate', { type: 'date' }))),
    el('label', {}, 'Walk-through date', input('walkthroughDate', { type: 'date' })),
    el('label', {}, 'Notes', notes),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, submitLabel), extra),
  );
  return form;
}

async function newJobScreen(me) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  const labels = await api('GET', '/api/settings/statuses');
  // A new job starts in the first board group, so it never lands under "No group" by accident.
  const form = jobForm({ groupId: ofKind(labels, 'group')[0]?.id }, labels, 'Create job', async (body) => {
    const job = await api('POST', '/api/projects', body);
    go(`#/jobs/${job.id}`, notice('Job created. Put dates on its schedule below.'));
  }, el('a', { class: 'button', href: '#/jobs' }, 'Cancel'));
  show(header('New job', me), nav('jobs'), el('main', { class: 'main' }, el('section', { class: 'card' }, form)));
  form.querySelector('input').focus();
}

/** Changing a job's details, on its own screen so the job page itself stays
    short: schedule and money are what people open a job for day to day. */
async function editJobScreen(me, id) {
  if (!me.current.permissions.includes('projects.edit')) return go(`#/jobs/${id}`);
  const [job, labels] = await Promise.all([api('GET', `/api/projects/${id}`), api('GET', '/api/settings/statuses')]);
  const setArchived = async (archived) => {
    await api('PATCH', `/api/projects/${job.id}`, { archived });
    jobsView.archived = false;
    go('#/jobs', notice(archived ? `${job.name} was archived.` : `${job.name} is back on the board.`));
  };
  const form = jobForm(job, labels, 'Save', async (body) => {
    await api('PATCH', `/api/projects/${job.id}`, body);
    go(`#/jobs/${job.id}`, notice('Saved.'));
  }, el('a', { class: 'button', href: `#/jobs/${job.id}` }, 'Cancel'));
  show(
    header(job.name, me),
    nav('jobs'),
    el(
      'main',
      { class: 'main' },
      el('a', { class: 'back', href: `#/jobs/${job.id}` }, '‹ Back to job'),
      el('section', { class: 'card' }, form),
      // Archiving keeps the job and its history; it only leaves the board.
      el('button', { type: 'button', class: 'quiet center-self', onclick: () => setArchived(!job.archived).catch(() => {}) }, job.archived ? 'Restore job' : 'Archive job'),
    ),
  );
}

/** The job at a glance. Everyone sees this; people who can change jobs get an Edit link. */
function jobSummary(job, labels, canEdit) {
  const signature = labelById(labels, job.signatureStatusId);
  const line = (label, value) => value && el('span', { class: 'meta' }, `${label}: ${value}`);
  return el(
    'section',
    { class: 'card', 'aria-label': 'Job details' },
    el(
      'div',
      { class: 'row' },
      el('h2', {}, job.name),
      job.jobNumber && el('span', { class: 'chip' }, `#${job.jobNumber}`),
      labelChip(labelById(labels, job.phaseId)),
      el('span', { class: 'spacer' }),
      canEdit && el('a', { class: 'button small', href: `#/jobs/${job.id}/edit` }, 'Edit'),
    ),
    line('Group', labelById(labels, job.groupId)?.label),
    line('Type', labelById(labels, job.typeId)?.label),
    line('Client', [job.clientName, job.clientPm && `PM ${job.clientPm}`].filter(Boolean).join(' · ')),
    line('Address', [job.address, job.city].filter(Boolean).join(', ')),
    line('Dates', dateRange(job)),
    line('Walk-through', job.walkthroughDate && day(job.walkthroughDate)),
    line('Signature', signature?.label),
    job.notes && el('p', { class: 'notes' }, job.notes),
  );
}

/** The job's schedule: its steps, each with a tick and a date. One list
    replaces separate "scheduled" date and "delivered" status columns. */
function schedule(job, canEdit) {
  const count = el('span', { class: 'meta' });
  const list = el('ul', { class: 'list tasks', 'aria-label': 'Schedule' });
  const empty = el('p', { class: 'meta' }, canEdit ? 'Nothing on the schedule yet.' : 'Nothing on the schedule.');
  const tasks = [...job.tasks];

  const refresh = () => {
    count.textContent = tasks.length ? `${tasks.filter((t) => t.isDone).length}/${tasks.length} done` : '';
    empty.hidden = tasks.length > 0;
    list.hidden = tasks.length === 0;
  };

  const item = (task) => {
    const title = el('span', {}, task.title);
    const when = el('span', { class: 'meta due' });
    const row = el('li', { class: 'task' });
    // Late = not done and its day has passed. Shown in words, not color alone.
    const paint = () => {
      const late = !task.isDone && task.dueDate && task.dueDate < today();
      title.className = task.isDone ? 'task-title done' : 'task-title';
      when.className = late ? 'meta due flag' : 'meta due';
      when.textContent = task.dueDate ? `${late ? 'Late · was due' : task.isDone ? 'Was' : 'Due'} ${day(task.dueDate)}` : '';
      when.hidden = !task.dueDate || (canEdit && !late);
    };
    const save = async (change, undo) => {
      try {
        Object.assign(task, await api('PATCH', `/api/tasks/${task.id}`, change));
      } catch {
        // Not saved: put the control back the way the server has it.
        undo();
      }
      paint();
      refresh();
    };
    const box = el('input', { type: 'checkbox', checked: task.isDone, disabled: !canEdit, onchange: () => save({ isDone: box.checked }, () => (box.checked = task.isDone)) });
    // The date opens its picker directly and saves when changed.
    const date =
      canEdit &&
      el('input', {
        type: 'date',
        class: 'task-date',
        value: task.dueDate ?? '',
        'aria-label': `Date for ${task.title}`,
        onchange: () => save({ dueDate: date.value || null }, () => (date.value = task.dueDate ?? '')),
      });
    row.append(
      el('label', { class: 'check' }, box, el('span', {}, title, when)),
      ...[
        date,
        canEdit &&
          el(
            'button',
            {
              type: 'button',
              class: 'quiet icon',
              'aria-label': `Remove ${task.title}`,
              onclick: async (e) => {
                e.target.disabled = true;
                try {
                  await api('DELETE', `/api/tasks/${task.id}`);
                  tasks.splice(tasks.indexOf(task), 1);
                  row.remove();
                  refresh();
                } catch {
                  e.target.disabled = false;
                }
              },
            },
            '✕',
          ),
      ].filter(Boolean),
    );
    paint();
    return row;
  };

  const add =
    canEdit &&
    el(
      'form',
      {
        class: 'form inline',
        onsubmit: (e) => {
          e.preventDefault();
          const form = e.target;
          submitting(form, async () => {
            const task = await api('POST', `/api/projects/${job.id}/tasks`, { title: form.title.value, dueDate: form.dueDate.value || null });
            tasks.push(task);
            list.append(item(task));
            refresh();
            form.reset();
            form.title.focus();
          });
        },
      },
      el('label', {}, 'Add a step', el('input', { name: 'title', required: true, maxlength: 200, autocomplete: 'off' })),
      el('label', {}, 'Date', el('input', { name: 'dueDate', type: 'date' })),
      el('button', { type: 'submit' }, 'Add'),
    );

  list.append(...tasks.map(item));
  refresh();
  return el('section', { class: 'card', 'aria-label': 'Schedule' }, el('div', { class: 'row' }, el('h2', {}, 'Schedule'), el('span', { class: 'spacer' }), count), empty, list, add);
}

// --- Job money (owner-only unless granted) ----------------------------------
// The server works in whole cents; people type and read dollars.

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const dollars = (cents) => USD.format(cents / 100);

/** "125,000.50" or "$125000" -> 12500050. Empty -> null. Anything else -> undefined.
    Built from the digits, not by multiplying a decimal, so no cent is lost to rounding. */
function parseDollars(text) {
  const clean = text.replace(/[$,\s]/g, '');
  if (clean === '') return null;
  const match = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(clean);
  if (!match) return undefined;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/** A typed amount that must be present, in cents; throws a plain message otherwise. */
function needDollars(text, what) {
  const cents = parseDollars(text);
  if (cents == null) throw new Error(`Enter ${what} as a number, for example 5000 or 5000.50.`);
  return cents;
}

const hiddenChip = () => el('span', { class: 'chip' }, 'Hidden from crew');

/**
 * The Payments card on a job: the contract amount and the bills on it. Shown
 * only to people with financials.view. Bills are filled in from the company's
 * own milestones (Settings) or added by hand; each is marked billed, then
 * received, with one tap.
 */
function paymentsCard(job, money, payments, canEdit, reload) {
  const contract = money.contractAmountCents;
  const received = payments.filter((p) => p.receivedOn).reduce((sum, p) => sum + p.amountCents, 0);
  const billed = payments.filter((p) => p.billedOn && !p.receivedOn).reduce((sum, p) => sum + p.amountCents, 0);
  const problem = el('div', {});
  // Runs one change, then redraws the job; a failure is shown in the card.
  const act = async (work) => {
    try {
      await work();
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const patch = (payment, change) => act(() => api('PATCH', `/api/payments/${payment.id}`, change));

  const amount = el('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: contract === null ? '' : (contract / 100).toFixed(2) });
  const contractForm =
    canEdit &&
    el(
      'form',
      {
        class: 'form inline-2',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(contractForm, async () => {
            const cents = parseDollars(amount.value);
            if (cents === undefined) throw new Error('Enter the contract amount as a number, for example 125000 or 125000.50.');
            // The older payment-status label is kept as it was; this card no longer sets it.
            await api('PUT', `/api/projects/${job.id}/money`, { contractAmountCents: cents, paymentStatusId: money.paymentStatusId });
            await reload(notice('Contract amount saved.'));
          });
        },
      },
      el('label', {}, 'Contract amount ($)', amount),
      el('button', { type: 'submit' }, 'Save'),
    );

  const row = (p) => {
    const state = p.receivedOn ? `Received ${day(p.receivedOn)}` : p.billedOn ? `Billed ${day(p.billedOn)}` : 'Not billed';
    const waitingLong = p.billedOn && !p.receivedOn && daysBetween(p.billedOn, today()) > WAITING_DAYS;
    return el(
      'li',
      { class: 'money-row' },
      el('div', { class: 'row' }, el('span', { class: 'name' }, p.title), el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(p.amountCents))),
      el(
        'div',
        { class: 'row' },
        el('span', { class: `chip${p.receivedOn ? ' ok' : waitingLong ? ' off' : ''}` }, waitingLong ? `${state} · waiting ${daysBetween(p.billedOn, today())} days` : state),
        el('span', { class: 'spacer' }),
        // One next step at a time: not billed -> billed -> received.
        canEdit && !p.billedOn && el('button', { type: 'button', class: 'small', 'aria-label': `Mark ${p.title} billed`, onclick: () => patch(p, { billedOn: today() }) }, 'Mark billed'),
        canEdit && p.billedOn && !p.receivedOn && el('button', { type: 'button', class: 'small', 'aria-label': `Mark ${p.title} received`, onclick: () => patch(p, { receivedOn: today() }) }, 'Mark received'),
        // Undo steps back one stage: received -> billed -> not billed.
        canEdit && (p.billedOn || p.receivedOn) &&
          el('button', { type: 'button', class: 'quiet small', 'aria-label': `Undo ${p.title}`, onclick: () => patch(p, p.receivedOn ? { receivedOn: null } : { billedOn: null }) }, 'Undo'),
        canEdit &&
          el(
            'button',
            {
              type: 'button',
              class: 'quiet icon',
              'aria-label': `Remove ${p.title}`,
              onclick: () => {
                if (confirm(`Remove the payment "${p.title}"?`)) act(() => api('DELETE', `/api/payments/${p.id}`));
              },
            },
            '✕',
          ),
      ),
    );
  };

  const addForm =
    canEdit &&
    el(
      'form',
      {
        class: 'form inline',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(addForm, async () => {
            await api('POST', `/api/projects/${job.id}/payments`, { title: addForm.title.value, amountCents: needDollars(addForm.amount.value, 'the payment amount') });
            await reload();
          });
        },
      },
      el('label', {}, 'Add a payment', el('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', placeholder: 'For example: Change order 1' })),
      el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00' })),
      el('button', { type: 'submit' }, 'Add'),
    );

  return el(
    'section',
    { class: 'card', 'aria-label': 'Payments' },
    el('div', { class: 'row' }, el('h2', {}, 'Payments'), hiddenChip()),
    canEdit ? contractForm : el('span', { class: 'meta' }, `Contract: ${contract === null ? 'not entered' : dollars(contract)}`),
    contract !== null && el('span', { class: 'row meta' }, bar(received, contract, 'paid'), `${dollars(received)} of ${dollars(contract)} received`),
    billed > 0 && el('span', { class: 'meta' }, `${dollars(billed)} billed, not yet received`),
    problem,
    payments.length > 0 && el('ul', { class: 'list', 'aria-label': 'Payments' }, payments.map(row)),
    // One tap splits the contract by the company's own milestones.
    canEdit && payments.length === 0 && contract !== null &&
      el('button', { type: 'button', onclick: () => act(() => api('POST', `/api/projects/${job.id}/payments/from-milestones`)) }, 'Add payments from your milestones'),
    addForm,
  );
}

/** The Costs card on a job: what was spent and who paid. Same audience as Payments. */
function costsCard(job, money, costs, canEdit, reload) {
  const total = costs.reduce((sum, c) => sum + c.amountCents, 0);
  const problem = el('div', {});
  const row = (c) =>
    el(
      'li',
      { class: 'money-row' },
      el('div', { class: 'row' }, el('span', { class: 'name' }, c.description), el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(c.amountCents))),
      el(
        'div',
        { class: 'row' },
        el('span', { class: 'meta' }, [c.paidBy && `Paid by ${c.paidBy}`, c.costDate && day(c.costDate)].filter(Boolean).join(' · ')),
        el('span', { class: 'spacer' }),
        canEdit &&
          el(
            'button',
            {
              type: 'button',
              class: 'quiet small',
              'aria-label': `Remove ${c.description}`,
              onclick: async () => {
                if (!confirm(`Remove the cost "${c.description}"?`)) return;
                try {
                  await api('DELETE', `/api/costs/${c.id}`);
                  await reload();
                } catch (err) {
                  problem.replaceChildren(notice(err.message, 'error'));
                }
              },
            },
            'Remove',
          ),
      ),
    );
  const addForm =
    canEdit &&
    el(
      'form',
      {
        class: 'form',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(addForm, async () => {
            await api('POST', `/api/projects/${job.id}/costs`, {
              description: addForm.description.value,
              amountCents: needDollars(addForm.amount.value, 'the cost'),
              paidBy: addForm.paidBy.value,
              costDate: addForm.costDate.value || null,
            });
            await reload();
          });
        },
      },
      el('label', {}, 'Add a cost', el('input', { name: 'description', required: true, maxlength: 200, autocomplete: 'off', placeholder: 'For example: Electrical permit' })),
      el(
        'div',
        { class: 'grid-2' },
        el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00' })),
        el('label', {}, 'Paid by', el('input', { name: 'paidBy', maxlength: 80, autocomplete: 'off' })),
      ),
      el('div', { class: 'grid-2 end' }, el('label', {}, 'Date', el('input', { name: 'costDate', type: 'date', value: today() })), el('button', { type: 'submit' }, 'Add cost')),
    );
  const contract = money.contractAmountCents;
  return el(
    'section',
    { class: 'card', 'aria-label': 'Costs' },
    el('div', { class: 'row' }, el('h2', {}, 'Costs'), hiddenChip(), el('span', { class: 'spacer' }), costs.length > 0 && el('span', { class: 'amount' }, dollars(total))),
    costs.length === 0 && el('p', { class: 'meta' }, 'No costs recorded yet.'),
    // Contract minus costs so far: a running look at what the job is leaving.
    costs.length > 0 && contract !== null && el('span', { class: 'meta' }, `Contract ${dollars(contract)} − costs ${dollars(total)} = ${dollars(contract - total)}`),
    problem,
    costs.length > 0 && el('ul', { class: 'list', 'aria-label': 'Costs' }, costs.map(row)),
    addForm,
  );
}

async function jobScreen(me, id, message) {
  const canEdit = me.current.permissions.includes('projects.edit');
  const canSeeMoney = me.current.permissions.includes('financials.view');
  // Money is not even requested for people who may not see it.
  const moneyCall = (path) => (canSeeMoney ? api('GET', `/api/projects/${id}/${path}`) : null);
  const [job, statuses, money, payments, costs] = await Promise.all([
    api('GET', `/api/projects/${id}`),
    api('GET', '/api/settings/statuses'),
    moneyCall('money'),
    moneyCall('payments'),
    moneyCall('costs'),
  ]);
  // Redrawing after a money change keeps the reader where they were.
  const reload = async (note) => {
    const y = window.scrollY;
    await jobScreen(me, id, note);
    if (!note) window.scrollTo(0, y);
  };
  const canEditMoney = me.current.permissions.includes('financials.edit');

  show(
    header(job.name, me),
    nav('jobs'),
    el(
      'main',
      { class: 'main' },
      el('a', { class: 'back', href: '#/jobs' }, '‹ All jobs'),
      message,
      job.archived && notice('This job is archived.'),
      jobSummary(job, statuses, canEdit),
      schedule(job, canEdit),
      money && paymentsCard(job, money, payments, canEditMoney, reload),
      money && costsCard(job, money, costs, canEditMoney, reload),
    ),
  );
}

// --- Settings ---------------------------------------------------------------
// The company's own lists (owner and office) and company details (owner only).

// The lists shown in Settings, in page order: [kind, heading, word for one, help].
const LABEL_LISTS = [
  ['group', 'Board groups', 'group', 'The board is divided into these, in this order.'],
  ['phase', 'Job phases', 'phase', 'Where a job stands. Shown as a colored chip on each job.'],
  ['type', 'Job types', 'job type', 'The kind of work, for example a remodel or a new build.'],
  ['signature', 'Signature statuses', 'signature status', 'Where the contract stands.'],
  ['step', 'Starter schedule', 'step', 'Every new job starts with these steps. You put the dates on each job.'],
];

/** One label row. Each control saves by itself when changed: no Save button. */
function labelRow(label, index, list, word, reload, fail) {
  const save = async (change) => {
    try {
      await api('PATCH', `/api/settings/statuses/${label.id}`, change);
      await reload();
    } catch (err) {
      fail(err.message);
    }
  };
  // Moving a label swaps its place with its neighbour. Positions are
  // renumbered from the list as shown, so old gaps or ties cannot get in the way.
  const move = async (by) => {
    const order = list.map((l) => l.id);
    [order[index], order[index + by]] = [order[index + by], order[index]];
    try {
      for (const [i, id] of order.entries()) {
        if (list.find((l) => l.id === id).sortOrder !== i) await api('PATCH', `/api/settings/statuses/${id}`, { sortOrder: i });
      }
    } catch (err) {
      fail(err.message);
    }
    await reload();
  };
  return el(
    'li',
    { class: 'phase' },
    el(
      'div',
      { class: 'phase-main' },
      el('input', { type: 'color', value: label.color, 'aria-label': `Color for ${label.label}`, onchange: (e) => save({ color: e.target.value }) }),
      el('input', {
        value: label.label,
        maxlength: 60,
        'aria-label': `Name of ${word} ${index + 1}`,
        onchange: (e) => (e.target.value.trim() ? save({ label: e.target.value }) : reload()),
      }),
    ),
    el(
      'div',
      { class: 'phase-actions' },
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: label.isClosed, title: 'Marks finished work', onchange: (e) => save({ isClosed: e.target.checked }) }), 'Finished'),
      el('span', { class: 'spacer' }),
      el('button', { type: 'button', class: 'quiet small', disabled: index === 0, 'aria-label': `Move ${label.label} up`, onclick: () => move(-1) }, 'Up'),
      el('button', { type: 'button', class: 'quiet small', disabled: index === list.length - 1, 'aria-label': `Move ${label.label} down`, onclick: () => move(1) }, 'Down'),
      el(
        'button',
        {
          type: 'button',
          class: 'quiet small',
          'aria-label': `Remove ${label.label}`,
          onclick: async () => {
            // Removing a label cannot be undone, so it is the one place that asks first.
            if (!confirm(`Remove the ${word} "${label.label}"? Jobs that use it are kept and simply lose this ${word}.`)) return;
            try {
              await api('DELETE', `/api/settings/statuses/${label.id}`);
            } catch (err) {
              fail(err.message);
            }
            await reload();
          },
        },
        'Remove',
      ),
    ),
  );
}

/** One list of labels with its own "add" box. */
function labelListCard(labels, [kind, heading, word, help], reload) {
  const list = ofKind(labels, kind);
  const problem = el('div', {});
  const fail = (text) => problem.replaceChildren(notice(text, 'error'));
  const addForm = el(
    'form',
    {
      class: 'form inline-2',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(addForm, async () => {
          await api('POST', '/api/settings/statuses', { kind, label: addForm.label.value });
          await reload();
        });
      },
    },
    el('label', {}, `Add a ${word}`, el('input', { name: 'label', required: true, maxlength: 60, autocomplete: 'off' })),
    el('button', { type: 'submit' }, 'Add'),
  );
  return el(
    'section',
    { class: 'card', 'aria-label': heading },
    el('h2', {}, heading),
    el('p', { class: 'meta' }, help),
    problem,
    el('ul', { class: 'list' }, list.map((l, i) => labelRow(l, i, list, word, reload, fail))),
    addForm,
  );
}

/**
 * The company's payment milestones: how it splits a contract into bills. Each
 * company writes its own names and percentages; nothing is built in. Used by
 * "Add payments from your milestones" on a job.
 */
function milestonesCard(milestones, reload) {
  const problem = el('div', {});
  const fail = (text) => problem.replaceChildren(notice(text, 'error'));
  const total = Math.round(milestones.reduce((sum, m) => sum + m.percent * 100, 0)) / 100;
  const save = async (m, change) => {
    try {
      await api('PATCH', `/api/settings/milestones/${m.id}`, change);
    } catch (err) {
      fail(err.message);
      return;
    }
    await reload();
  };
  const row = (m, index) =>
    el(
      'li',
      { class: 'phase' },
      el(
        'div',
        { class: 'milestone-main' },
        el('input', { value: m.label, maxlength: 60, 'aria-label': `Name of milestone ${index + 1}`, onchange: (e) => (e.target.value.trim() ? save(m, { label: e.target.value }) : reload()) }),
        el('input', { value: String(m.percent), inputmode: 'decimal', 'aria-label': `Percent for ${m.label}`, onchange: (e) => save(m, { percent: Number(e.target.value) }) }),
        el('span', { class: 'meta' }, '%'),
        el(
          'button',
          {
            type: 'button',
            class: 'quiet small',
            'aria-label': `Remove ${m.label}`,
            onclick: async () => {
              try {
                await api('DELETE', `/api/settings/milestones/${m.id}`);
              } catch (err) {
                fail(err.message);
              }
              await reload();
            },
          },
          'Remove',
        ),
      ),
    );
  const addForm = el(
    'form',
    {
      class: 'form inline',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(addForm, async () => {
          await api('POST', '/api/settings/milestones', { label: addForm.label.value, percent: Number(addForm.percent.value) });
          await reload();
        });
      },
    },
    el('label', {}, 'Add a milestone', el('input', { name: 'label', required: true, maxlength: 60, autocomplete: 'off', placeholder: 'For example: On award' })),
    el('label', {}, 'Percent of contract', el('input', { name: 'percent', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '15' })),
    el('button', { type: 'submit' }, 'Add'),
  );
  return el(
    'section',
    { class: 'card', 'aria-label': 'Payment milestones' },
    el('h2', {}, 'Payment milestones'),
    el('p', { class: 'meta' }, 'How you bill a contract, in order. Each is a share of the contract; a job’s payments are filled in from these and can then be changed on the job.'),
    problem,
    milestones.length > 0 && el('ul', { class: 'list' }, milestones.map(row)),
    milestones.length > 0 &&
      el('p', { class: total === 100 ? 'meta' : 'meta flag' }, total === 100 ? 'Total: 100% of the contract.' : `Total: ${total}%. Milestones usually add up to 100%.`),
    addForm,
  );
}

async function settingsScreen(me, message) {
  if (!me.current.permissions.includes('settings.manage')) return go('#/jobs');
  const isOwner = me.current.role === 'owner';
  const [labels, company, milestones] = await Promise.all([api('GET', '/api/settings/statuses'), api('GET', '/api/company'), api('GET', '/api/settings/milestones')]);
  // Redrawing after a change keeps the reader where they were on this long page.
  const reload = async () => {
    const y = window.scrollY;
    await settingsScreen(me);
    window.scrollTo(0, y);
  };

  const fields = companyFields(company);
  const companyForm = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(companyForm, async () => {
          await api('PATCH', '/api/company', fields.read());
          // The company name is shown in the header, so load it again.
          session = await api('GET', '/api/me');
          await settingsScreen(session, notice('Company details saved.'));
        });
      },
    },
    fields.nodes,
    el('button', { type: 'submit', class: 'primary' }, 'Save company details'),
  );
  // Office staff can see the details but only an owner can change them.
  if (!isOwner) for (const control of companyForm.querySelectorAll('input, button')) control.disabled = true;

  show(
    header('Settings', me),
    nav('settings'),
    el(
      'main',
      { class: 'main' },
      message,
      el('p', { class: 'meta' }, 'These lists are your company’s own. Changes save as you make them.'),
      LABEL_LISTS.map((entry) => labelListCard(labels, entry, reload)),
      milestonesCard(milestones, reload),
      el(
        'section',
        { class: 'card' },
        el('h2', {}, 'Company details'),
        !isOwner && el('p', { class: 'meta' }, 'Only an owner can change these.'),
        companyForm,
      ),
    ),
  );
}

// --- Team -------------------------------------------------------------------

function memberItem(member, me) {
  const isYou = member.userId === me.user.id;
  return el(
    'li',
    {},
    el(
      'div',
      { class: 'row' },
      el('span', { class: 'name' }, member.fullName || member.email),
      isYou && el('span', { class: 'chip you' }, 'You'),
      el('span', { class: 'chip' }, ROLE_LABELS[member.role] ?? member.role),
      member.status !== 'active' && el('span', { class: 'chip off' }, 'Disabled'),
    ),
    el('span', { class: 'meta' }, [member.title, member.email].filter(Boolean).join(' · ')),
  );
}

function inviteSection(reload, invitations, created) {
  return el(
    'section',
    { class: 'card' },
    el('h2', {}, 'Invite someone'),
    inviteForm((link, email) => reload({ link, email })),
    created && inviteLink(created.link, created.email),
    invitations.length > 0 &&
      el(
        'ul',
        { class: 'list', 'aria-label': 'Pending invitations' },
        invitations.map((inv) =>
          el(
            'li',
            {},
            el(
              'div',
              { class: 'row' },
              el('span', { class: 'name' }, inv.email),
              el('span', { class: 'chip' }, ROLE_LABELS[inv.role] ?? inv.role),
              el('span', { class: 'spacer' }),
              el(
                'button',
                {
                  type: 'button',
                  class: 'quiet',
                  'aria-label': `Cancel invitation for ${inv.email}`,
                  onclick: async (e) => {
                    e.target.disabled = true;
                    await api('DELETE', `/api/invitations/${inv.id}`).catch(() => {});
                    await reload();
                  },
                },
                'Cancel',
              ),
            ),
            el('span', { class: 'meta' }, `Pending · expires ${new Date(inv.expiresAt).toLocaleDateString()}`),
          ),
        ),
      ),
  );
}

async function teamScreen(me, message, created) {
  const canManage = me.current.permissions.includes('members.manage');
  const [members, invitations] = await Promise.all([
    api('GET', '/api/members'),
    canManage ? api('GET', '/api/invitations') : [],
  ]);
  const reload = (justCreated) => teamScreen(me, null, justCreated);
  show(
    header('Team', me),
    nav('team'),
    el(
      'main',
      { class: 'main' },
      message,
      el(
        'section',
        { class: 'card' },
        el('h2', {}, 'Members'),
        el('ul', { class: 'list', 'aria-label': 'Members' }, members.map((m) => memberItem(m, me))),
      ),
      canManage && inviteSection(reload, invitations, created),
    ),
  );
}

// --- Start ------------------------------------------------------------------

/** Moves an invitation token from the address bar into this tab's storage. */
function captureInvite() {
  const url = new URL(location.href);
  const token = url.searchParams.get('token');
  if (url.pathname === '/invite' && token) sessionStorage.setItem(INVITE_KEY, token);
  if (url.pathname !== '/' || url.search) history.replaceState(null, '', '/');
}

async function start() {
  captureInvite();
  let me;
  try {
    me = await api('GET', '/api/me');
  } catch (err) {
    if (err.status === 401) return welcomeScreen(Boolean(sessionStorage.getItem(INVITE_KEY)));
    return show(header('', null), el('main', { class: 'main narrow' }, notice(err.message, 'error'), el('button', { type: 'button', onclick: signOut }, 'Sign out')));
  }

  let message = null;
  const invite = sessionStorage.getItem(INVITE_KEY);
  if (invite) {
    // Used once whether it works or not, so a bad link is not retried forever.
    sessionStorage.removeItem(INVITE_KEY);
    try {
      const joined = await api('POST', '/api/invitations/accept', { token: invite });
      localStorage.setItem(COMPANY_KEY, joined.companyId);
      me = await api('GET', '/api/me');
      message = notice(`You have joined ${me.current?.companyName ?? 'the company'}.`);
    } catch (err) {
      message = notice(err.message, 'error');
    }
  }

  if (me.memberships.length === 0) return companyStep(me, message);

  if (!me.current) {
    // Several companies and no valid choice stored: start with the first.
    localStorage.setItem(COMPANY_KEY, me.memberships[0].companyId);
    me = await api('GET', '/api/me');
  }
  // Keep the stored choice in step with what the server actually used, so a
  // stale id (for example after being removed from a company) is not sent on.
  localStorage.setItem(COMPANY_KEY, me.current.companyId);

  session = me;
  if (sessionStorage.getItem(SETUP_KEY) === me.current.companyId && me.current.permissions.includes('members.manage')) {
    return inviteStep(me);
  }
  sessionStorage.removeItem(SETUP_KEY);
  flash = message;
  return route();
}

start().catch(() => show(header('', null), el('main', { class: 'main narrow' }, notice('GroundUp could not load. Check your connection and refresh the page.', 'error'))));
