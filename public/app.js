// public/app.js
// All Tectura screens so far, drawn in the browser from the API:
//   signed out            -> Welcome: Sign in and Forgot password (/auth/login, POST /auth/forgot);
//                            from an invitation, Set up password (/auth/signup)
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
//   #/jobs/id/docs/docId  -> one contract or change order: its signing link,
//                            and once signed the signature record
//                            (/api/projects/:id/documents, /api/documents/:id)
//   #/clients, #/clients/id -> the client list and one client's profile
//   #/coordinators, #/coordinators/id -> project coordinators and one coordinator's jobs
//   #/mail, #/mail/new, #/mail/id -> the Mail section: the list, a new message, one conversation
//   /sign#secret          -> the client's signing page, no login
//                            (/api/public/sign/:token)
//   /invoice#secret       -> the client's invoice page, no login
//                            (/api/public/invoice/:token)
//   #/dashboard           -> Dashboard, the crew's first screen and everyone's
//                            overview: today, late, the week ahead
//                            (GET /api/reports/work, /api/reports/money)
//   job page, Crew card   -> who is on the job (GET /api/projects/:id/crew,
//                            PUT/DELETE /api/projects/:id/crew/:userId)
//   #/reports, #/reports/<key> -> Reports: highlights and every report,
//                            by period and status (same two calls)
//   #/team                -> Team: members, and for owners the invite form
//                            (GET /api/me, /api/members, /api/invitations;
//                            POST/DELETE /api/invitations)
//   #/more                -> More (phone): Checks, Team, Settings, company, Sign out
//   #/reconcile           -> Reconcile: a month's statements against QuickBooks and the check register
//   #/reconcile/<id>      -> one statement, line by line
//   job page, paper clips -> files on a step, payment or cost
//                            (/api/projects/:id/attachments, /api/attachments/:id)
//   #/admin, #/admin/plans -> Tectura admin (platform admin only): companies
//                            and plans (/api/admin/*)
//   #/settings/templates  -> Templates: the company's wording for documents
//                            and emails (/api/templates)
//   #/checks              -> Checks: the check register, owners only
//                            (/api/checks, /api/checks/attachments)
//   #/settings            -> Settings: the company's lists (owner, office) and company
//                            details (owner) (/api/settings/statuses,
//                            /api/settings/milestones, GET/PATCH /api/company)
//   pull down at the top  -> loads the current screen's data again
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

// guest: an architect, subcontractor or owner's rep who sees only their jobs.
const ROLE_LABELS = { owner: 'Owner', office: 'Office', pm: 'Project manager', crew: 'Crew', guest: 'Outside collaborator' };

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
  document_not_found: 'That document could not be found.',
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

// Safari on iPhone and iPad shows a pressed look (the :active styles in styles.css: every button shrinks a little
// while held) only on pages that listen for touches; this empty listener is that switch.
document.addEventListener('touchstart', () => {}, { passive: true });

/**
 * Every tap gives feedback (owner, 2026-12-24: "anything clickable should give feedback"). A finger tap is too quick
 * for :active to show, so whatever was pressed (a link, button, tab, tile, row, tick box or picker) gets the class
 * 'is-pressed' for at least 160 ms (styles.css: it dips and darkens). Phones also get a short buzz: Android through
 * navigator.vibrate; iPhone (Safari 18 and later) through its built-in switch control, the only tap haptic Safari
 * allows, so a hidden switch is flipped on each tap. Typing boxes and drags are left alone.
 */
const PRESSABLE = 'a[href], button:not(:disabled), [role="button"], [role="tab"], label, select, summary, .pick-over, [tabindex="0"]';
const haptic = (() => {
  if (navigator.vibrate) return () => navigator.vibrate(8);
  const box = el('input', { type: 'checkbox', switch: '', tabindex: '-1', 'aria-hidden': 'true' });
  const tap = el('label', { class: 'haptic', 'aria-hidden': 'true' }, box);
  // The flip's own clicks stop at the window, in the capture phase, before any page listener sees them: menus that close
  // on an outside click listen in the capture phase too (the More menu closed on every tap before this, 2026-12-24).
  window.addEventListener('click', (e) => { if (e.target instanceof Element && e.target.closest('.haptic')) e.stopPropagation(); }, true);
  document.addEventListener('DOMContentLoaded', () => document.body.append(tap));
  if (document.body) document.body.append(tap);
  return () => { if (!tap.isConnected) document.body.append(tap); tap.click(); };
})();
// Kept light (owner, 2026-12-24: "the app feels a little laggy"): the pressed class goes on the control, or on its whole
// row, set from here rather than with a :has() rule (which made the browser recheck the whole page on every press); the
// haptic waits for a release without a scroll and runs after the frame, so it never delays the press or a scroll.
const PRESS_ROW = '.js-row, .hm-row';
document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="date"]), textarea, [contenteditable="true"], .haptic')) return;
  const control = e.target.closest(PRESSABLE);
  if (!control) return;
  const hit = control.closest(PRESS_ROW) ?? control;
  const since = performance.now();
  hit.classList.add('is-pressed');
  const touch = e.pointerType === 'touch';
  const release = (up) => {
    setTimeout(() => hit.classList.remove('is-pressed'), Math.max(0, 160 - (performance.now() - since)));
    for (const type of ['pointerup', 'pointercancel']) document.removeEventListener(type, release, true);
    if (touch && up.type === 'pointerup') setTimeout(haptic, 0);
  };
  for (const type of ['pointerup', 'pointercancel']) document.addEventListener(type, release, true);
}, { passive: true });

class ApiError extends Error {
  constructor(status, code, message) {
    super(ERROR_TEXT[code] ?? message ?? 'Something went wrong. Please try again.');
    this.status = status;
    this.code = code;
  }
}

// --- Data layer: each piece of data is asked for once (owner, 2026-12-14) -------------------------------------------
// Screens ask api('GET', ...) for what they draw. The answer is kept and handed to every later screen that asks for
// the same address, so moving between screens, opening a job again or redrawing after a tap costs no request, and two
// screens asking at the same moment share one request. What is kept is thrown away:
//   * after any change (POST, PUT, PATCH, DELETE), whether it worked or not, so the next screen shows the result.
//     A change that only touches one area names it ({ forget: '/api/mail' }), so the minute-by-minute mail sync does
//     not make every other screen load again;
//   * when it is more than 2 minutes old, the next time a screen needs it, so other people's changes show even in a
//     window left open all day (moving between screens within that time costs nothing);
//   * on pull-to-refresh, and on coming back to the window after 5 minutes away;
//   * on reload, sign-out or switching company (the company is part of what is kept, so companies never mix).
// { fresh: true } asks the server again (the mail badge, which counts new mail once a minute). Each screen gets its
// own copy (structuredClone), so a screen that changes what it was given cannot change another screen's data.
const kept = new Map(); // key -> { at, answer: Promise }
const KEEP_MS = 2 * 60 * 1000;
/** Throws away kept answers: all of them, or those whose address starts with `prefix`. */
function forget(prefix = '') {
  for (const key of kept.keys()) if (key.split(' ')[1].startsWith(prefix)) kept.delete(key);
}
const AWAY_MS = 5 * 60 * 1000;
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > AWAY_MS) {
    forget();
    // The screen in front is drawn again with today's data, unless something is being typed into it.
    if (canRefresh()) redraw();
  }
});

async function api(method, path, body, { fresh = false, forget: area = '' } = {}) {
  if (method !== 'GET') {
    try {
      return await request(method, path, body);
    } finally {
      forget(area);
    }
  }
  const key = `${localStorage.getItem(COMPANY_KEY) ?? ''} ${path}`;
  const hit = kept.get(key);
  if (fresh || !hit || Date.now() - hit.at > KEEP_MS) {
    const entry = { at: Date.now(), answer: request(method, path, body) };
    kept.set(key, entry);
    // A failed answer is not kept: the next screen asks again.
    entry.answer.catch(() => { if (kept.get(key) === entry) kept.delete(key); });
  }
  return structuredClone(await kept.get(key).answer);
}

/** Sends a file (raw bytes, not JSON) and then throws away kept answers, like any other change (see the data layer). */
const upload = (url, init) => fetch(url, init).finally(() => forget());

/** One request to the server, with the company and one retry for a dropped connection. */
async function request(method, path, body) {
  const headers = { accept: 'application/json' };
  const companyId = localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const send = () => fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let res;
  try {
    res = await send();
  } catch {
    // The request never got an answer. Phones often drop an idle connection
    // (Safari reports "Load failed"), so try once more before telling the person.
    await new Promise((resolve) => setTimeout(resolve, 400));
    try {
      res = await send();
    } catch {
      throw new ApiError(0, 'offline', 'Tectura could not be reached. Check your connection and try again.');
    }
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message);
  return data;
}

function show(...nodes) {
  // Parts a screen leaves out (null or false, e.g. the bid banner on a won job) are skipped, as el() does.
  root.replaceChildren(...nodes.filter((n) => n != null && n !== false));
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

// The company's logo (public/logo.svg, the hexagon T; public/tectura-word.svg, the name), then a thin rule before
// the page name, as Tobi lays out its own header. The mark alone on a phone, where the page name needs the room.
function brand() {
  return el('span', { class: 'brand' }, el('img', { class: 'brand-mark', src: '/logo.svg', alt: 'Tectura', width: 37, height: 40 }), el('img', { class: 'brand-name wide-only', src: '/tectura-word.svg', alt: '', width: 154, height: 22 }), el('span', { class: 'brand-rule', 'aria-hidden': 'true' }));
}

/** True when the company can use a module right now (its plan includes it
    and the owner has it switched on). The server refuses the module's routes
    otherwise, so screens must not ask for them. */
const has = (key) => session?.current?.modules?.includes(key) === true;

function header(pageName, me, back = null, tag = '', { titleMenu = null } = {}) {
  const many = me && me.memberships.length > 1;
  // With `titleMenu` (a job: its list of other jobs, jobRail) the arrow alone goes back and the page name opens the menu.
  const title = titleMenu && el('h1', { class: 'page-name' }, el('button', { type: 'button', class: 'title-menu', 'aria-haspopup': 'dialog', title: 'Other jobs', onclick: titleMenu }, el('span', {}, pageName), icon('chevDown')));
  return el(
    'header',
    { class: 'header' },
    // Inside a job or a client the logo gives way to the way back, as in a phone app.
    // The arrow and the page name are one link back (owner, 2026-12-12), so the whole title is a big target.
    back
      ? el('a', { class: 'head-back', href: back.href, 'aria-label': back.label, title: back.label }, el('span', { class: 'icon-btn', 'aria-hidden': 'true' }, icon('left')), !title && pageName && el('h1', { class: 'page-name' }, pageName))
      : brand(),
    title,
    !back && pageName && el('h1', { class: 'page-name' }, pageName),
    el('span', { class: 'spacer' }),
    // Several companies: the switcher is always visible, no extra menu.
    many &&
      el(
        'select',
        {
          'aria-label': 'Company',
          // On a phone with the menu showing, switching company is under More.
          class: 'wide-only',
          onchange: (e) => {
            localStorage.setItem(COMPANY_KEY, e.target.value);
            start();
          },
        },
        me.memberships.map((m) => el('option', { value: m.companyId, selected: m.companyId === me.current?.companyId }, m.companyName)),
      ),
    // Inside a job the right side says where the job is at (its phase); elsewhere, whose company this is.
    // `tag` may be a ready-made element (a job's phase picker, phaseTag) or plain words.
    tag instanceof Node ? tag : tag ? el('span', { class: 'head-tag' }, tag) : me && me.current && el('span', { class: many ? 'who phone-only' : 'who', title: me.current.companyName }, me.current.companyName),
    // Only the Tectura admin has this; the server checks again on every admin route.
    me?.admin && el('a', { class: 'icon-btn wide-only', href: '#/admin', 'aria-label': 'Tectura admin', title: 'Tectura admin' }, icon('shield')),
    // The installed desktop app has no browser reload button, and a mouse cannot
    // pull down; this loads the current screen's data again. Left off the
    // new/edit forms, where a redraw would wipe what is half typed.
    // A second window on this page, beside this one (newWindow): on a computer, where windows sit side by side.
    me?.current && iconButton('external', 'Open in a new window', { class: 'wide-only', onclick: () => newWindow() }),
    me?.current && !/\/(new|edit)(\?|$)/.test(location.hash) && iconButton('restore', 'Refresh', { class: 'wide-only', onclick: () => canRefresh() && pullRefresh() }),
    me && iconButton('down', 'Install Tectura on this computer', { class: 'wide-only install-app', hidden: !installOffer, onclick: installApp }),
    me && iconButton('signout', 'Sign out', { class: 'wide-only', onclick: signOut }),
  );
}

// --- Welcome (signed out) ----------------------------------------------------

/**
 * "Forgot password?" on the welcome screen: a link that opens a box for the e-mail address, and WorkOS sends a
 * link to set a new password (POST /auth/forgot). The answer is the same whether or not the address has an account.
 */
function forgotPassword() {
  const box = el('form', { class: 'form forgot', hidden: true, onsubmit: (e) => {
    e.preventDefault();
    submitting(box, async () => {
      const res = await fetch('/auth/forgot', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: box.email.value }) });
      if (res.status === 400) throw new Error('Enter your e-mail address.');
      if (!res.ok) throw new Error('That did not go through. Try again in a minute.');
      box.replaceWith(el('p', { class: 'meta forgot-sent', role: 'status' }, `If ${box.email.value.trim()} has an account, a link to set a new password is on its way.`));
    });
  } },
  el('label', {}, 'E-mail', el('input', { name: 'email', type: 'email', required: true, autocomplete: 'email', inputmode: 'email' })),
  el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Send link'), el('button', { type: 'button', onclick: () => { box.hidden = true; link.hidden = false; } }, 'Cancel')));
  const link = el('button', { type: 'button', class: 'link forgot-link', onclick: () => { link.hidden = true; box.hidden = false; box.email.focus(); } }, 'Forgot password?');
  return el('div', { class: 'forgot-wrap' }, link, box);
}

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
        // The full logo (mark, name and the company's line) on the first screen anyone sees.
        el('img', { class: 'hero-mark', src: '/logo.svg', alt: '', width: 60, height: 66 }),
        hasInvite ? el('h1', { class: 'hero-title' }, 'You have been invited to Tectura') : el('h1', { class: 'hero-title' }, el('img', { class: 'hero-logo', src: '/tectura-logo.svg', alt: 'Tectura, where vision meets structure', width: 240, height: 50 })),
        // Once someone has set up a password, WorkOS refuses a second "Set up password" for that address ("This
        // email is not available"), even if the sign-in that followed stopped at the texted code. So the page says
        // plainly which button is for whom.
        hasInvite && el('p', { class: 'hero-lead' }, 'First time here? Set up your password with the e-mail address the invitation was sent to. Already set one up? Sign in.'),
        el(
          'div',
          { class: 'actions' },
          // Accounts are made by invitation only (the owner adds people on Team), so there is no "Create account"
          // here. Someone arriving from an invitation sets up their password first; everyone else signs in.
          ...(hasInvite
            // The invitation link goes along (?invite=), so the first texted sign-in code can go to the number on
            // that very invitation and on no other (src/auth/routes.js signInMobile).
            ? [el('a', { class: 'button primary', href: `/auth/signup?invite=${encodeURIComponent(sessionStorage.getItem(INVITE_KEY) ?? '')}` }, 'Set up password'), el('a', { class: 'button', href: `/auth/login?invite=${encodeURIComponent(sessionStorage.getItem(INVITE_KEY) ?? '')}` }, 'Sign in')]
            : [el('a', { class: 'button primary', href: '/auth/login' }, 'Sign in')]),
        ),
        !hasInvite && forgotPassword(),
        el(
          'label',
          { class: 'check' },
          el('input', { type: 'checkbox', id: 'remember', checked: remembered, onchange: (e) => setRemember(e.target.checked) }),
          'Remember me',
        ),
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

async function companyStep(me, message) {
  // Without an invitation there is nothing to set up: companies are not made from here on the live site.
  // Someone invited who signed in without the invitation link: their invitations (found by their confirmed e-mail)
  // are offered here, one tap to join (GET /api/invitations/mine, POST /api/invitations/accept with invitationId).
  if (me.canCreateCompany === false) {
    const offers = el('div', { class: 'stack' });
    const card = el('section', { class: 'card' },
      el('h1', {}, 'Almost there'),
      el('p', {}, `You are signed in as ${me.signedInAs?.email ?? 'yourself'}, but not on a company yet.`),
      offers,
      el('button', { type: 'button', onclick: signOut }, 'Sign out'));
    show(header('', null), el('main', { class: 'main narrow' }, message, card));
    const mine = await api('GET', '/api/invitations/mine').catch(() => []);
    offers.replaceChildren(...(mine.length ? mine.map((inv) => {
      const join = el('button', { type: 'button', class: 'primary', onclick: async () => {
        join.disabled = true;
        try { await api('POST', '/api/invitations/accept', { invitationId: inv.id }); sessionStorage.removeItem(INVITE_KEY); await start(); } catch (err) { join.disabled = false; toast(err.message); }
      } }, `Join ${inv.companyName}`);
      return el('div', { class: 'card inv-offer' }, el('p', {}, `${inv.companyName} invited you as ${ROLE_LABELS[inv.role] ?? inv.role}.`), join);
    }) : [el('p', { class: 'meta' }, "Ask your company's owner to invite you, then open the link in the invitation.")]));
    return;
  }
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
    el('button', { type: 'submit', class: 'primary' }, 'Save'),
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
      el('p', { class: 'meta center' }, 'Joining a company that already uses Tectura? Open the invitation link you were sent instead.'),
    ),
  );
  fields.first.focus();
}

// --- Invitations (shared by set-up step 2 and the Team screen) ---------------

/**
 * Email + mobile + role + Invite. Calls onCreated(link, email, emailed, texted) after each invitation.
 * The mobile number is required for the company's own people (the link can go by text, the first sign-in code goes
 * to it, and it becomes their Team profile number); an outside collaborator may leave it empty.
 * jobs: when given (Team screen), an outside collaborator can be invited to one of them.
 */
// stacked: the Team pop-up (owner, 2026-12-22: the one-row form squeezed Email to nothing there): one field per row
// and a labelled Send invite button. Without it, the one-row form for a wide card.
function inviteForm(onCreated, jobs = [], { stacked = false } = {}) {
  const email = el('input', { type: 'email', name: 'email', required: true, autocomplete: 'off', inputmode: 'email' });
  const mobile = el('input', { type: 'tel', name: 'mobile', required: true, autocomplete: 'off', inputmode: 'tel', placeholder: '(503) 555-0100' });
  // Crew is the default because most people a contractor invites are crew,
  // and it is the role that can see the least.
  const role = el('select', { name: 'role' }, ['crew', 'pm', 'office', 'owner', ...(jobs.length > 0 ? ['guest'] : [])].map((r) => el('option', { value: r }, ROLE_LABELS[r])));
  // Only crew can be limited to their own jobs; everyone else runs the
  // company's work and needs all of it, so the choice hides for other roles.
  const scope = scopeSelect('all');
  const scopeLabel = el('label', {}, 'Sees', scope);
  // An outside collaborator is invited to one job and sees nothing else.
  const job = el('select', { name: 'projectId' }, jobs.map((j) => el('option', { value: j.id }, j.name)));
  const jobLabel = el('label', { hidden: true }, 'Job', job);
  role.addEventListener('change', () => { scopeLabel.hidden = role.value !== 'crew'; jobLabel.hidden = role.value !== 'guest'; mobile.required = role.value !== 'guest'; });
  const form = el(
    'form',
    {
      class: stacked ? 'form invite-stack' : 'form inline',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const created = await api('POST', '/api/invitations', { email: email.value, mobile: mobile.value, role: role.value, jobScope: role.value === 'crew' ? scope.value : 'all', projectId: role.value === 'guest' ? job.value : undefined });
          await onCreated(`${location.origin}/invite?token=${created.token}`, created.email, created.emailed, created.texted);
        });
      },
    },
    el('label', {}, 'Email', email),
    el('label', {}, 'Mobile', mobile),
    el('label', {}, 'Role', role),
    scopeLabel,
    jobLabel,
    stacked ? el('button', { type: 'submit', class: 'primary' }, 'Send invite') : iconButton('plus', 'Invite', { type: 'submit', class: 'primary' }),
  );
  return form;
}

const SCOPE_LABELS = { all: 'All jobs', assigned: 'Only assigned jobs' };

/** The "which jobs does this crew member see" choice. */
function scopeSelect(value, attrs = {}) {
  return el('select', { name: 'jobScope', ...attrs }, Object.entries(SCOPE_LABELS).map(([v, label]) => el('option', { value: v, selected: v === value }, label)));
}

/** After an invitation is created: nothing when it was e-mailed; otherwise its one-time link with a Copy button. */
function inviteLink(link, email, emailed, texted) {
  // E-mailed invitations need nothing more from the person: the link is only shown when the
  // e-mail could not be sent, so the invitation can still reach its recipient. texted: it also went by text.
  if (emailed) {
    toast(texted ? `Invitation sent to ${email} and by text` : `Invitation sent to ${email}`);
    return el('span', { hidden: true });
  }
  const input = el('input', { class: 'link-box', readonly: true, value: link, 'aria-label': `Invitation link for ${email}`, onfocus: (e) => e.target.select() });
  const copied = el('span', { class: 'meta', role: 'status' });
  return el(
    'div',
    { class: 'form' },
    // The link is shown once: only a scrambled copy is stored, so it cannot be
    // shown again later.
    notice(`${texted ? `Sent by text. The e-mail could not be sent; you can also send this link to ${email}.` : `The e-mail could not be sent. Send this link to ${email}.`} It works once, only for that address, for 7 days, and will not be shown again. If “Send Tectura’s e-mails from this mailbox” is already on in Settings → Gmail, that mailbox needs connecting again: Disconnect, then connect it.`),
    input,
    el(
      'div',
      { class: 'row' },
      iconButton('copy', 'Copy link', {
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(link);
              copied.textContent = 'Copied';
            } catch {
              input.focus();
              copied.textContent = 'Press and hold the link to copy it.';
            }
          },
      }),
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
  const skip = iconButton('right', 'Skip for now', { onclick: () => finish(`${me.current.companyName} is set up. You can invite people any time from Team.`) });
  const done = iconButton('check', 'Done', { class: 'primary', hidden: true, onclick: () => finish(`${me.current.companyName} is set up.`) });
  const form = inviteForm((link, email, emailed, texted) => {
    links.prepend(inviteLink(link, email, emailed, texted));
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

// Installing Tectura as an app on a computer. Chrome and Edge announce that
// the site can be installed ("beforeinstallprompt") and hand over the one
// object that can open their install box; it is kept until someone presses
// the install icon. Browsers that never announce it (Safari, Firefox) show no
// icon: Safari installs from its own File > Add to Dock instead.
let installOffer = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installOffer = e;
  for (const b of document.querySelectorAll('.install-app')) b.hidden = false;
});
window.addEventListener('appinstalled', () => {
  installOffer = null;
  for (const b of document.querySelectorAll('.install-app')) b.hidden = true;
});
/** Opens the browser's own install box; the offer works once, so it is dropped afterwards. */
async function installApp() {
  if (!installOffer) return;
  const offer = installOffer;
  installOffer = null;
  for (const b of document.querySelectorAll('.install-app')) b.hidden = true;
  await offer.prompt();
}
/** A one-time message for the next screen (for example "Job archived."). */
let flash = null;
/** Board filters, kept while moving between screens so a search is not lost. */
// open: job ids whose card is opened; later: those showing their later payments; detail: what an opened card loaded.
// view: how the Jobs screen lays the jobs out (list, board or calendar), kept on this device between visits.
// span: the calendar's Day / Week / Month / Year view (kept between visits); at: a day inside the period it shows,
// "YYYY-MM-DD" (empty until the calendar first opens, then today).
const jobsView = { archived: false, query: '', filter: '', view: localStorage.getItem('tectura.jobsView') || 'list', span: localStorage.getItem('tectura.calSpan') || 'week', at: '', open: new Set(), later: new Set(), detail: new Map(), dragging: null, typing: null };
// The computer board's optional columns. Which ones a person has switched off is remembered on their own device
// (localStorage), since it is a matter of taste and screen width, not company data. Job and the icons always show.
const JOB_COLUMNS = [['date', 'Const. date'], ['pm', 'PM / PC'], ['city', 'City'], ['signature', 'Signature'], ['payment', 'Payment'], ['phase', 'Phase'], ['next', 'Next to do']];
const COLUMNS_KEY = 'metivo.jobs.columns.off';
const hiddenColumns = new Set((() => { try { return JSON.parse(localStorage.getItem(COLUMNS_KEY) ?? '[]'); } catch { return []; } })());
const showsColumn = (key) => !hiddenColumns.has(key);

/** The sheet that switches the board's columns on and off (opened from the icon at the right of a group's heading). */
function columnsSheet(redrawBoard) {
  const boxes = JOB_COLUMNS.map(([key, words]) => el('label', { class: 'who-row' }, el('input', { type: 'checkbox', value: key, checked: showsColumn(key), onchange: (e) => {
    if (e.target.checked) hiddenColumns.delete(key); else hiddenColumns.add(key);
    try { localStorage.setItem(COLUMNS_KEY, JSON.stringify([...hiddenColumns])); } catch { /* private browsing: the choice lasts for this visit */ }
    redrawBoard();
  } }), el('span', {}, el('b', {}, words))));
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Columns' }, el('form', { method: 'dialog', class: 'form' }, el('b', {}, 'Columns'), boxes, el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Done'))));
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/**
 * The sheet that chooses which tabs a job shows (0063): a tick per tab, saved on the job for everyone
 * (PATCH /api/projects/:id { hiddenTabs }). Job is not listed: it always shows.
 */
// --- Jobs list section order ------------------------------------------------------------------------------------
// Which status sections come first under Jobs > Active (owner, 2026-12-13): the statuses are dragged into order right
// in the status menu (statusMenu; the owner asked for drag and drop there, not arrows on the headings). Saved on this device for the company, like
// the List / Board choice; it never changes the board order in Settings, so everyone else keeps their own view.
// Stored as status ids ('' = No status). Statuses not in the saved list follow in board order.
const sectionKey = () => `tectura.jobsOrder.${session?.current?.companyId ?? ''}`;
function sectionOrder() {
  try { const ids = JSON.parse(localStorage.getItem(sectionKey()) || '[]'); return Array.isArray(ids) ? ids : []; } catch { return []; }
}
function saveSectionOrder(ids) {
  try { if (ids.length) localStorage.setItem(sectionKey(), JSON.stringify(ids)); else localStorage.removeItem(sectionKey()); } catch { /* private browsing: lasts this visit */ }
}
/** Sections ([id, ...rest]) in the person's chosen order; the rest keep the order they came in. */
function orderSections(list) {
  const order = sectionOrder();
  const at = (id, i) => { const k = order.indexOf(id); return k < 0 ? order.length + i : k; };
  return list.map((x, i) => [at(x[0], i), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
}
/**
 * Makes a row draggable by its grip within its list: by finger or mouse (pointer events, so it works on iPhone and
 * iPad) and by the up and down arrow keys on the grip (keyboards, screen readers). onDrop runs once it is let go.
 */
function dragByGrip(li, grip, onDrop) {
  grip.addEventListener('keydown', (e) => {
    const to = e.key === 'ArrowUp' ? li.previousElementSibling : e.key === 'ArrowDown' ? li.nextElementSibling : null;
    if (!to) return;
    e.preventDefault();
    if (e.key === 'ArrowUp') to.before(li); else to.after(li);
    grip.focus();
    onDrop();
  });
  grip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    li.classList.add('dragging');
    const list = li.parentElement;
    // The row follows the pointer and the others make room. Move and let-go are heard on the whole document, not with
    // pointer capture on the grip: moving the row in the list drops the capture, and the let-go would then be lost.
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      const others = [...list.children].filter((x) => x !== li);
      const before = others.find((x) => { const box = x.getBoundingClientRect(); return ev.clientY < box.top + box.height / 2; });
      if (before) { if (li.nextElementSibling !== before) before.before(li); } else if (list.lastElementChild !== li) list.append(li);
    };
    const end = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', end);
      document.removeEventListener('pointercancel', end);
      li.classList.remove('dragging');
      onDrop();
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
  });
}

/**
 * The Jobs status menu (owner, 2026-12-13). Tectura's own menu in place of the phone's picker, so the statuses can be
 * dragged into order right in it: tapping a row filters the list; dragging a status by its grip sets the order of the
 * sections under Active (saved on this device, saveSectionOrder). Active and Mine sit above the statuses, Needs
 * attention and Archived below; they do not move. Reset puts the statuses back in the board order from Settings.
 * rows: { top, statuses, bottom }, each [key, words]; statuses add the plain name for their grip's label. A status
 * key is its id, and '' for No status (filter 'none').
 */
function statusMenu(rows, value, onPick, onOrder, onSortByDate = null) {
  const button = el('button', { type: 'button', class: `icon-btn filter-pick${value !== 'active' ? ' on' : ''}`, 'aria-label': 'Status', 'aria-haspopup': 'dialog', title: 'Status' }, icon('filter'));
  button.addEventListener('click', () => {
    const choose = (key) => { sheet.close(); onPick(key); };
    const pick = (key, words) => el('button', { type: 'button', class: 'sm-pick', 'aria-pressed': String(key === value), onclick: () => choose(key) }, el('span', { class: 'sm-tick' }, key === value && icon('check')), el('span', {}, words));
    const fixed = (list) => list.map(([key, words]) => el('li', {}, el('span', { class: 'sec-grip none' }), pick(key, words)));
    const statuses = el('ol', { class: 'sec-order sm-statuses', 'aria-label': 'Statuses, drag to reorder' });
    const draw = () => statuses.replaceChildren(...orderSections(rows.statuses).map(([id, words, name]) => {
      const grip = el('button', { type: 'button', class: 'sec-grip', 'aria-label': `Move ${name}. Drag, or press the up or down arrow key.` }, icon('grip'));
      const li = el('li', { 'data-id': id }, grip, pick(id === '' ? 'none' : id, words));
      dragByGrip(li, grip, () => { saveSectionOrder([...statuses.children].map((x) => x.dataset.id)); onOrder(); });
      return li;
    }));
    draw();
    const sheet = el('dialog', { class: 'who-sheet status-menu', 'aria-label': 'Status' },
      el('div', { class: 'form' },
        el('ul', { class: 'sec-order' }, fixed(rows.top)),
        statuses,
        el('ul', { class: 'sec-order' }, fixed(rows.bottom)),
        onSortByDate && el('button', { type: 'button', class: 'sm-sort', onclick: () => { sheet.close(); onSortByDate(); } }, icon('calendar'), ' Sort jobs by construction date'),
        el('div', { class: 'row' },
          el('span', { class: 'meta' }, 'Drag to reorder'),
          el('button', { type: 'button', 'aria-label': 'Reset to board order', onclick: () => { saveSectionOrder([]); draw(); onOrder(); } }, 'Reset'),
          el('button', { type: 'button', class: 'primary', onclick: () => sheet.close() }, 'Done'))));
    // A tap on the dimmed page around the menu closes it, as a menu would.
    sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    sheet.showModal();
  });
  return button;
}

function jobTabsSheet(job, tabs, reload) {
  const hidden = new Set(job.hiddenTabs ?? []);
  const boxes = tabs.map(([key, words]) => el('label', { class: 'who-row' }, el('input', { type: 'checkbox', value: key, checked: !hidden.has(key), onchange: (e) => { if (e.target.checked) hidden.delete(key); else hidden.add(key); } }), el('span', {}, el('b', {}, words))));
  const form = el('form', { class: 'form', onsubmit: (e) => {
    e.preventDefault();
    submitting(form, async () => {
      await api('PATCH', `/api/projects/${job.id}`, { hiddenTabs: [...hidden] });
      sheet.close();
      await reload();
    });
  } }, el('b', {}, 'Tabs on this job'), el('span', { class: 'meta' }, 'Untick what this job does not need. Job always shows.'), boxes, el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  const sheet = el('dialog', { class: 'who-sheet tabs-sheet', 'aria-label': 'Tabs on this job' }, form);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** Which tab of a job or client page is showing, by 'job:<id>' / 'client:<id>'. */
const pageTab = {};

// The menu: along the bottom on a phone (four places plus More, like an app)
// and down the left side on a wider screen, where everything fits and More is
// not needed. Sections a role may not use are left out, as before.
function nav(active) {
  const can = (p) => session?.current?.permissions.includes(p);
  const item = (key, label, glyph, cls = '') => el('a', { class: `menu-item ${cls}`.trim(), href: `#/${key}`, 'aria-current': active === key ? 'page' : null }, icon(glyph), el('span', {}, label));
  // Used less often: under More on a phone, listed in full on a wide screen.
  const extras = moreSections();
  return el(
    'nav',
    { class: 'menu', 'aria-label': 'Sections' },
    item('dashboard', 'Home', 'home'),
    item('jobs', 'Jobs', 'jobs'),
    // People who run jobs get Mail here (their own Gmail); Reports is then under More. Everyone
    // else has no mailbox in Tectura and keeps Reports.
    // People who see money get the Money section (Needs you, Money out, Items, Checks, Reconcile) here; Clients is then under More.
    can('financials.view') && item('money', 'Money', 'money'),
    can('projects.edit') ? mailItem(active) : item('reports', 'Reports', 'chart'),
    can('projects.edit') && !can('financials.view') && item('clients', 'Clients', 'person'),
    extras.map(([key, label, glyph]) => item(key, label, glyph, 'wide-only')),
    // Everyone gets More: it also holds Sign out on a phone. It opens a pop-up just above it in the lower right
    // (owner, 2026-12-22) instead of going to a separate page; #/more still works for saved links.
    morePopup(active, extras),
  );
}

/**
 * The phone and tablet More button and its pop-up (owner, 2026-12-22: "Move the menu to lower right corner on all
 * mobile devices", the bottom bar kept): the sections not in the bar, then Settings, Security, Tectura admin and Sign
 * out, as on the More page (moreScreen), which stays one tap away for Connections and the company switcher. Closes on a choice, a tap outside it or Escape. Hidden from 900px, where the
 * side menu lists everything.
 */
function morePopup(active, extras) {
  const me = session;
  const can = (p) => me?.current?.permissions.includes(p);
  const link = (href, label, glyph) => el('a', { class: 'mp-item', href, onclick: () => close() }, icon(glyph), el('span', {}, label));
  const panel = el('div', { class: 'more-pop', id: 'more-pop', role: 'menu', hidden: true },
    extras.filter(([key]) => key !== 'settings').map(([key, label, glyph]) => link(`#/${key}`, label, glyph)),
    el('hr'),
    can('settings.manage') && link('#/settings', 'Settings', 'gear'),
    link('#/security', 'Security', 'shield'),
    me?.admin && link('#/admin', 'Tectura admin', 'chart'),
    // The More page keeps what does not fit a pop-up: Connections and the company switcher.
    link('#/more', 'Account & connections', 'person'),
    installOffer && el('button', { type: 'button', class: 'mp-item', onclick: () => { close(); installApp(); } }, icon('down'), el('span', {}, 'Install app')),
    el('button', { type: 'button', class: 'mp-item', onclick: () => { close(); signOut(); } }, icon('signout'), el('span', {}, 'Sign out')));
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const escape = (e) => { if (e.key === 'Escape') { close(); button.focus(); } };
  const close = () => {
    panel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', outside, true);
    document.removeEventListener('keydown', escape);
  };
  const button = el('button', {
    type: 'button', class: 'menu-item', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': 'more-pop',
    'aria-current': active === 'more' || extras.some(([key]) => key === active) ? 'page' : null,
    onclick: () => {
      if (!panel.hidden) return close();
      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      document.addEventListener('click', outside, true);
      document.addEventListener('keydown', escape);
      panel.querySelector('.mp-item')?.focus();
    },
  }, icon('more'), el('span', {}, 'More'));
  const wrap = el('div', { class: 'more-wrap phone-only' }, button, panel);
  return wrap;
}

/**
 * A box for formatted text (a message, a signature): bold, italic, underline, lists and links,
 * and whatever formatting is pasted in. The writing happens in a frame holding a blank page
 * of its own (GET /api/mail/editor) because the app's own pages do not allow the inline
 * styles pasted formatting uses; that page can run nothing and only loads pictures. The server
 * allow-lists what is written before it is sent or kept (safeHtml in src/services/mail.js).
 * @returns {{ node, html(): string, text(): string, set(html), focus() }}
 */
function richEditor(label, startHtml = '') {
  const frame = el('iframe', { class: 'mail-editor', title: label, src: '/api/mail/editor', sandbox: 'allow-same-origin' });
  let doc = null;
  let waiting = startHtml;
  const fit = () => { if (doc) frame.style.height = `${Math.min(Math.max(innerWidth >= 700 ? 320 : 200, doc.documentElement.scrollHeight), 700)}px`; };
  const run = (command, value = null) => { if (!doc || !frame.contentWindow) return; frame.contentWindow.focus(); doc.execCommand(command, false, value); fit(); };
  frame.addEventListener('load', () => {
    doc = frame.contentDocument;
    doc.designMode = 'on';
    doc.body.setAttribute('aria-label', label);
    doc.body.innerHTML = waiting;
    fit();
    // The page inside cannot run code, so its size is watched from here.
    new ResizeObserver(fit).observe(doc.body);
  });
  const tool = (name, words, command, ask) => iconButton(name, words, { class: 'mail-tool', onmousedown: (e) => e.preventDefault(), onclick: () => {
    if (!ask) return run(command);
    const address = prompt('Link address', 'https://');
    if (address && /^(https?:\/\/|mailto:)/i.test(address.trim())) run(command, address.trim());
  } });
  const letter = (words, command, face) => el('button', { type: 'button', class: `icon-btn mail-tool mail-letter ${face}`, 'aria-label': words, title: words, onmousedown: (e) => e.preventDefault(), onclick: () => run(command) }, words[0]);
  const node = el(
    'div',
    { class: 'mail-rich' },
    el('div', { class: 'mail-tools', role: 'toolbar', 'aria-label': `${label} formatting` }, letter('Bold', 'bold', 'b'), letter('Italic', 'italic', 'i'), letter('Underline', 'underline', 'u'), tool('bullets', 'Bulleted list', 'insertUnorderedList'), tool('list', 'Numbered list', 'insertOrderedList'), tool('link', 'Link', 'createLink', true)),
    frame,
  );
  return {
    node,
    html: () => (doc ? doc.body.innerHTML : waiting),
    text: () => (doc ? doc.body.innerText : '').replace(/\u00a0/g, ' ').trim(),
    set: (html) => { waiting = html; if (doc) { doc.body.innerHTML = html; fit(); } },
    // The frame may already be off the page (the person moved on before a delayed focus ran).
    focus: () => { if (doc && frame.contentWindow) { frame.contentWindow.focus(); doc.getSelection()?.collapse(doc.body, 0); } },
  };
}

/** A signature kept as plain lines (typed before formatting was possible) shown as formatted text. */
// Text that came from someone else (a sender's name, subject or message): always shown as text, never as markup,
// so a message cannot plant pictures or formatting in the reply being written.
const asText = (text) => String(text ?? '').split('\n').map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')).join('<br>');
const asHtml = (text) => (/<[a-z][^>]*>/i.test(text) ? text : String(text).split('\n').map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;')).join('<br>'));

// Unread mail in the Inbox, for the Mail item's badge. Read from the person's own index
// (GET /api/mail/count), at most once a minute; the Mail screen sets it directly.
const mailBadge = { unread: 0, at: 0 };
// The person's signature, asked for once (a promise of its text) and again after it is changed.
let mailSignature = null;
function mailItem(active) {
  const badge = el('b', { class: 'menu-badge', hidden: mailBadge.unread === 0 }, String(mailBadge.unread));
  const show = () => { badge.textContent = String(mailBadge.unread); badge.hidden = mailBadge.unread === 0; };
  if (Date.now() - mailBadge.at > 60000) {
    mailBadge.at = Date.now();
    api('GET', '/api/mail/count', undefined, { fresh: true }).then((got) => { mailBadge.unread = got.unread; show(); }, () => {});
  }
  return el('a', { class: 'menu-item', href: '#/mail', 'aria-current': active === 'mail' ? 'page' : null }, icon('mail'), el('span', {}, 'Mail'), badge);
}

/** The sections kept under More, cut to what this person's role may use. */
function moreSections() {
  const can = (p) => session?.current?.permissions.includes(p);
  return [
    // Clients moves here when Money takes its place in the bottom bar.
    // Bids: jobs not won yet (0056), its own place in the menu.
    // Calendar (owner, 2026-12-22: "Add calendar on the side menu"): its own place, the Jobs screen on Calendar.
    ['calendar', 'Calendar', 'calendar'],
    can('projects.edit') && ['bids', 'Bids', 'tag'],
    can('projects.edit') && can('financials.view') && ['clients', 'Clients', 'person'],
    can('projects.edit') && ['reports', 'Reports', 'chart'],
    seesTeam(session) && ['team', 'Team', 'people'],
    can('financials.view') && ['subs', 'Subcontractors', 'people'],
    // Settings is shown only to people who can use it (owner and office).
    can('settings.manage') && ['settings', 'Settings', 'gear'],
    // Gmail and Google Calendar are personal: a project manager has no Settings, so their own connections are listed here.
    !can('settings.manage') && can('projects.edit') && ['settings/connections/gmail', 'Gmail', 'share'],
    !can('settings.manage') && can('projects.edit') && ['settings/connections/gcal', 'Google Calendar', 'calendar'],
  ].filter(Boolean);
}

/**
 * The Money section's tabs, under the header of each of its screens: Needs you (moneyScreen), Job costs, Money out,
 * Items, Checks (when the module is on) and Statement (bank and card statements, renamed from Reconcile by the owner,
 * 2026-12-12). Links, so each keeps its own address and Back works.
 */
function moneyTabs(active) {
  const tabs = [['money', 'Needs you'], ['job-costs', 'Job costs'], ['money-out', 'Money out'], ['items', 'Items'], has('checks') && ['checks', 'Checks'], ['reconcile', 'Statement']].filter(Boolean);
  return el('nav', { class: 'mtabs', 'aria-label': 'Money' }, tabs.map(([key, label]) => el('a', { href: `#/${key}`, 'aria-current': key === active ? 'page' : null }, label)));
}

/**
 * The overview at the top of Money > Needs you (owner, 2026-12-12, after Tobi's Accounting Overview; data from
 * GET /api/money/overview, src/services/accounting.js): four tiles that open the list behind them (outstanding checks,
 * checks not in QuickBooks, bank withdrawals to explain, unidentified deposits) (Write check is on the Checks tab, owner 2026-12-24),
 * when QuickBooks and the bank feed last synced, and the exceptions to act on, five lines each with the rest a tap away.
 */
const glanceOpen = new Set();
// The server sends days as YYYY-MM-DD; they are shown the usual way ("Nov 5, 2026").
const asDay = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? day(v) : v);
function moneyOverview(g) {
  const whole = (cents) => USD.format(Math.round(cents / 100)).replace(/\.00$/, '');
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  // Home layout (owner, 2026-12-24): each part is an uppercase heading with its count and one card of rows.
  const row = (href, words, under, amount, onclick, bad) => el('div', { class: 'js-row hm-row' },
    el('a', { class: 'js-words', href, onclick }, words, el('small', {}, under)), el('b', { class: bad ? 'hm-amt bad' : 'hm-amt' }, amount));
  const exception = (e) => {
    const all = glanceOpen.has(e.key);
    return el('section', { class: 'hm-sec', 'aria-label': e.label },
      el('h2', { class: 'hm-head' }, `${e.label} · ${e.rows.length} · ${whole(e.cents)}`),
      el('div', { class: 'card hm-card' },
        el('p', { class: 'meta hm-words' }, e.words),
        (all ? e.rows : e.rows.slice(0, 5)).map((r) => row(r.href, r.title, [...r.sub.map(asDay), r.days && `${r.days} days`].filter(Boolean).join(' · '), r.cents != null ? dollars(Math.abs(r.cents)) : '')),
        e.rows.length > 5 && el('button', { type: 'button', class: 'link hm-more', onclick: (ev) => { if (all) glanceOpen.delete(e.key); else glanceOpen.add(e.key); ev.currentTarget.closest('section').replaceWith(exception(e)); } }, all ? 'Show fewer' : `See all ${e.rows.length} ›`)));
  };
  const synced = [g.synced.quickbooks && `QuickBooks synced ${g.synced.quickbooks}`, g.synced.bankFeed && `Bank feed ${g.synced.bankFeed}`, g.bankThrough && `Statements through ${day(g.bankThrough)}`].filter(Boolean).join(' · ');
  // One-word labels (owner, 2026-12-12): Outstanding, Not in QB, Explain, Identify; the line under each says what it
  // counts, and each opens the list behind it. The last three are things to fix, so a count over zero shows in red.
  const t = g.tiles;
  const reconcile = [
    row('#/checks', 'Outstanding', `${plural(t.outstanding.count, 'check', 'checks')} not cleared`, whole(t.outstanding.cents), () => { checksView.status = 'outstanding'; }),
    row('#/checks', 'Not in QB', plural(t.notInQuickBooks.count, 'check', 'checks'), whole(t.notInQuickBooks.cents), () => { checksView.status = 'noqb'; }, t.notInQuickBooks.count > 0),
    row('#/reconcile', 'Explain', `${plural(t.bankToExplain.count, 'bank line', 'bank lines')} out`, whole(t.bankToExplain.cents), () => { reconView.view = 'month-end'; }, t.bankToExplain.count > 0),
    row('#/reconcile', 'Identify', `${plural(t.unidentifiedDeposits.count, 'deposit', 'deposits')} unknown`, whole(t.unidentifiedDeposits.cents), () => { reconView.view = 'deposits'; }, t.unidentifiedDeposits.count > 0),
  ];
  const toFix = [t.notInQuickBooks, t.bankToExplain, t.unidentifiedDeposits].filter((x) => x.count > 0).length;
  return {
    synced: synced && el('p', { class: 'hm-note' }, synced),
    reconcile: el('section', { class: 'hm-sec', 'aria-label': 'Books' }, el('h2', { class: 'hm-head' }, `Books · ${toFix} to fix`), el('div', { class: 'card hm-card' }, reconcile)),
    exceptions: g.exceptions.map(exception),
  };
}

// Which group of receipts Needs you shows: all, reimburse, nojob or crew.
const needsView = { receipts: 'all' };

/**
 * Money > Needs you: what is waiting on the office, first. Receipts crew sent in, grouped by why they need a look
 * (to pay someone back, no job on them, or simply sent by crew), each ticked off in place; then money billed and
 * not yet in, oldest first, with what has been waiting more than WAITING_DAYS in peach.
 * Reads /api/supplier-receipts/review, /api/reports/money and /api/projects; ticks POST /api/supplier-receipts/:id/reviewed.
 */
async function moneyScreen(me) {
  const canMark = me.current.permissions.includes('financials.edit');
  const [toReview, money, jobList, glance] = await Promise.all([
    api('GET', '/api/supplier-receipts/review').catch(() => []),
    api('GET', '/api/reports/money'),
    api('GET', '/api/projects'),
    api('GET', '/api/money/overview').catch(() => null),
  ]);
  const jobs = new Map(jobList.map((j) => [j.id, j]));
  const whole = (cents) => USD.format(Math.round(cents / 100)).replace(/\.00$/, '');
  const draw = () => {
    const groups = [['all', 'All', () => true], ['reimburse', 'Reimburse', (r) => r.reimbursement], ['nojob', 'No job', (r) => !r.projectId], ['crew', 'From crew', (r) => !r.reimbursement && r.projectId]];
    const [, , keep] = groups.find(([k]) => k === needsView.receipts) ?? groups[0];
    const shown = toReview.filter(keep);
    const receipt = (r) => el('div', { class: 'js-row hm-row' },
      el('a', { class: 'js-words', href: r.projectId ? `#/jobs/${r.projectId}` : '#/money-out' }, r.reimbursement ? [r.supplier, ' ', el('span', { class: 'db-tag' }, 'Reimburse')] : r.supplier,
        el('small', {}, [r.jobName ?? 'No job', r.sentBy, day(r.date)].filter(Boolean).join(' · '))),
      el('b', { class: 'hm-amt' }, dollars(r.totalCents)),
      canMark && iconButton('check', `Mark ${r.supplier} checked`, { onclick: async () => {
        try {
          await api('POST', `/api/supplier-receipts/${r.id}/reviewed`);
          toReview.splice(toReview.indexOf(r), 1);
          toast(`${r.supplier} checked`);
          draw();
        } catch (err) { toast(err.message); }
      } }));

    // Billed and not in yet: payment lines (less what has been paid on them) and open QuickBooks invoices. Archived jobs are left out.
    const live = (id) => jobs.has(id);
    const waiting = [
      ...money.lines.filter((l) => live(l.projectId) && l.billedOn && !l.receivedOn).map((l) => ({ projectId: l.projectId, title: l.title, billedOn: l.billedOn, cents: l.amountCents - l.paidCents })),
      ...money.openInvoices.filter((l) => live(l.projectId)).map((l) => ({ projectId: l.projectId, title: l.title, billedOn: l.billedOn, cents: l.amountCents })),
    ].filter((w) => w.cents > 0).sort((a, b) => (a.billedOn ?? '').localeCompare(b.billedOn ?? ''));
    const old = waiting.filter((w) => w.billedOn && daysBetween(w.billedOn, today()) > WAITING_DAYS);
    const month = today().slice(0, 7);
    const inThisMonth = money.income.filter((r) => (r.date ?? '').startsWith(month)).reduce((sum, r) => sum + r.amountCents, 0);
    const sum = (list) => list.reduce((t, w) => t + w.cents, 0);
    const bill = (w) => {
      const days = w.billedOn ? daysBetween(w.billedOn, today()) : 0;
      return el('div', { class: 'js-row hm-row' },
        el('a', { class: 'js-words', href: `#/jobs/${w.projectId}`, onclick: () => { pageTab[`job:${w.projectId}`] = 'money'; } }, w.title,
          el('small', { class: days > WAITING_DAYS ? 'flag' : '' }, [jobs.get(w.projectId)?.name, w.billedOn && `billed ${day(w.billedOn)}`, days > WAITING_DAYS && `${days} days`].filter(Boolean).join(' · '))),
        el('b', { class: 'hm-amt' }, whole(w.cents)));
    };
    const parts = glance && moneyOverview(glance);

    show(
      header('Money', me),
      nav('money'),
      moneyTabs('money'),
      // Home layout (owner, 2026-12-24): what came in and what is waiting in three tiles (Waiting highlighted), then each list under its own heading: receipts to check, waiting on payment, the books (the four
      // reconciling counts) and the exceptions from the overview.
      el('main', { class: 'main hm' },
        el('div', { class: 'hm-money', role: 'group', 'aria-label': 'Money in' },
          el('a', { class: 'hm-tile hm-hi', href: '#/reports/revenue-list' }, el('small', {}, 'Waiting'), el('b', {}, whole(sum(waiting)))),
          el('a', { class: `hm-tile${old.length ? ' warn' : ''}`, href: '#/reports/waiting' }, el('small', {}, `Over ${WAITING_DAYS} days`), el('b', {}, whole(sum(old)))),
          el('a', { class: 'hm-tile', href: '#/reports/revenue-list' }, el('small', {}, 'In this month'), el('b', {}, whole(inThisMonth)))),
        parts?.synced,
        el('section', { class: 'hm-sec', 'aria-label': 'Receipts to check' },
          el('h2', { class: 'hm-head' }, `Receipts to check · ${toReview.length}`),
          el('div', { class: 'card hm-card' },
            toReview.length > 0 && el('div', { class: 'jb-chips hm-chips', role: 'group', 'aria-label': 'Why' }, groups.map(([k, label, f]) => {
              const n = toReview.filter(f).length;
              return (k === 'all' || n > 0) && el('button', { type: 'button', class: 'jb-chip', 'aria-pressed': String(needsView.receipts === k), onclick: () => { needsView.receipts = k; draw(); } }, label, el('span', { class: 'n' }, String(n)));
            })),
            shown.length > 0 ? shown.map(receipt) : el('p', { class: 'meta hm-words' }, 'No receipts waiting.'))),
        el('section', { class: 'hm-sec', 'aria-label': 'Waiting on payment' },
          el('h2', { class: 'hm-head' }, `Waiting on payment · ${waiting.length}`),
          el('div', { class: 'card hm-card' },
            waiting.length > 0 ? waiting.slice(0, 12).map(bill) : el('p', { class: 'meta hm-words' }, 'Everything billed is paid.'),
            waiting.length > 12 && el('a', { class: 'link hm-more', href: '#/reports/revenue-list' }, `See all ${waiting.length} ›`))),
        parts?.reconcile,
        ...(parts?.exceptions ?? []),
      ),
    );
  };
  draw();
}

/**
 * More (phone), as approved: the sections not on the bottom menu, then fold-out groups. Connections (owners and
 * office, GET /api/connections) lists each outside service with whether it is connected; Account (open) holds
 * Settings, which company, the Tectura admin for its one user, Install app and Sign out.
 */
// Account & connections (#/more). The More pop-up (morePopup) holds the sections, Settings, Security, Tectura admin and
// Sign out, so this page keeps only what does not fit there (owner, 2026-12-22: the page repeated the whole menu):
// the company, with a switcher for people in more than one, and the connections, shown open without an extra tap.
function moreScreen(me) {
  const many = me.memberships.length > 1;
  const row = (href, label, extra = null) => el('li', {}, el('a', { class: 'line', href }, el('div', { class: 'what' }, el('b', {}, label)), extra, icon('chevRight')));
  const managesSettings = me.current.permissions.includes('settings.manage');
  const services = el('ul', { class: 'lines' }, el('li', { class: 'meta' }, 'Loading…'));
  if (managesSettings) {
    api('GET', '/api/connections').then((linked) => services.replaceChildren(...linked.map((c) => row(`#/settings/connections/${c.provider}`, c.label, serviceState(c)))), () => services.replaceChildren(el('li', { class: 'meta' }, 'Could not load connections.')));
  }
  // People without Settings link their own Gmail and Google Calendar here (the same links moreSections gives them).
  const own = moreSections().filter(([key]) => key.startsWith('settings/connections/'));
  show(
    header('Account & connections', me),
    nav('more'),
    el(
      'main',
      { class: 'main' },
      el('section', { class: 'card', 'aria-label': 'Company' },
        many
          ? el('label', {}, 'Company', el('select', {
            onchange: (e) => {
              localStorage.setItem(COMPANY_KEY, e.target.value);
              start();
            },
          }, me.memberships.map((m) => el('option', { value: m.companyId, selected: m.companyId === me.current.companyId }, m.companyName))))
          : el('div', { class: 'line' }, el('div', { class: 'what' }, el('b', {}, me.current.companyName)))),
      managesSettings && el('section', { class: 'card', 'aria-label': 'Connections' }, el('h2', {}, 'Connections'), services),
      !managesSettings && own.length > 0 && el('section', { class: 'card', 'aria-label': 'Connections' }, el('h2', {}, 'Connections'),
        el('ul', { class: 'lines' }, own.map(([key, label]) => row(`#/${key}`, label)))),
      el('section', { class: 'card install-app', hidden: !installOffer }, el('button', { type: 'button', class: 'line as-row', onclick: installApp }, el('div', { class: 'what' }, el('b', {}, 'Install app')), icon('down'))),
    ),
  );
}

/**
 * The tabs of a job or client page. Returns { row, panels }: the row stays in
 * view while the page scrolls; every panel is in the page and all but the
 * chosen one are hidden, so changing tab is instant and loads nothing.
 * `tabs` is [[key, label, cards], ...], already cut to this person's role.
 */
function tabbed(key, tabs) {
  if (!tabs.some(([k]) => k === pageTab[key])) pageTab[key] = tabs[0][0];
  const panels = tabs.map(([k, label, cards]) => el('div', { class: 'panel', role: 'tabpanel', 'aria-label': label, hidden: pageTab[key] !== k }, cards));
  const buttons = tabs.map(([k, label], i) =>
    el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': String(pageTab[key] === k),
      onclick: () => {
        pageTab[key] = k;
        buttons.forEach((b, n) => b.setAttribute('aria-selected', String(n === i)));
        panels.forEach((panel, n) => { panel.hidden = n !== i; });
        window.scrollTo(0, 0);
      },
    }, label));
  // Six or more tabs do not fit a small phone side by side: the strip then sizes each tab to its word and slides.
  return { row: el('div', { class: tabs.length > 5 ? 'subtabs many' : 'subtabs', role: 'tablist' }, buttons), panels };
}

/** Goes to a screen, optionally with a message to show there. */
/**
 * A second Tectura window (owner, 2026-12-17: "open clients in a separate page and retrieve the info" while an
 * e-mail is half written). Opens `hash` in a new window of its own; in the installed desktop app that is another
 * Tectura window, signed in already, and the page left behind keeps whatever is half typed. noopener: the new
 * window cannot reach back into this one.
 */
function newWindow(hash = location.hash) {
  window.open(`${location.origin}/${hash || '#/'}`, '_blank', 'popup,width=1280,height=880,noopener');
}

// Cmd-click (Mac), Ctrl-click (Windows) or a middle click on anything that opens another Tectura page opens it in a
// new window instead: links to #/… directly, and rows and buttons that move with go() through the flag below.
let wantsWindow = false;
const asWindow = (e) => e.metaKey || e.ctrlKey || e.button === 1;
for (const type of ['click', 'auxclick']) {
  document.addEventListener(type, (e) => {
    if (type === 'auxclick' && e.button !== 1) return;
    const link = e.target.closest?.('a[href^="#/"]');
    if (link && asWindow(e)) { e.preventDefault(); e.stopPropagation(); newWindow(link.getAttribute('href')); return; }
    wantsWindow = asWindow(e);
    setTimeout(() => { wantsWindow = false; }, 0);
  }, true);
}

function go(hash, message = null) {
  // Reached from a Cmd/Ctrl-click or a middle click: the page opens in a new window and this one stays as it is.
  if (wantsWindow && hash.startsWith('#/')) { wantsWindow = false; newWindow(hash); return; }
  flash = message;
  if (location.hash === hash) route();
  else location.hash = hash;
}

/** A short confirmation ("Saved.") that floats over the screen for four
    seconds and takes no room on the page. Problems are never shown this way:
    they stay on the page until the person has dealt with them. */
function toast(text) {
  document.querySelector('.toast')?.remove();
  const node = el('p', { class: 'toast', role: 'status' }, text);
  document.body.append(node);
  setTimeout(() => node.remove(), 4000);
}

// Deletes that wait a moment so they can be undone (the research: a visible delete with Undo, not a confirm box).
// `gone` holds the ids hidden meanwhile, so a screen redrawn before the delete is sent still leaves them out.
// Leaving the page or the app sends every waiting delete straight away.
const gone = new Set();
const waiting = new Map();
/** Hides `id` now and runs `send` after 6 seconds unless Undo is tapped; `back` shows it again. */
function undoable(id, text, send, back) {
  gone.add(id);
  document.querySelector('.toast')?.remove();
  const finish = async () => {
    if (!waiting.has(id)) return;
    clearTimeout(waiting.get(id));
    waiting.delete(id);
    node.remove();
    try { await send(); } catch (err) { gone.delete(id); back(); toast(err.message); return; }
    gone.delete(id);
  };
  const node = el('div', { class: 'toast undo', role: 'status' }, el('span', {}, text), el('button', { type: 'button', onclick: () => { clearTimeout(waiting.get(id)); waiting.delete(id); gone.delete(id); node.remove(); back(); } }, 'Undo'));
  document.body.append(node);
  waiting.set(id, setTimeout(finish, 6000));
  undoable.flush.set(id, finish);
}
undoable.flush = new Map();
const sendWaiting = () => { for (const [id, finish] of undoable.flush) { undoable.flush.delete(id); finish(); } };
window.addEventListener('hashchange', sendWaiting);
window.addEventListener('pagehide', sendWaiting);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') sendWaiting(); });

/**
 * Reads a step typed in one line, as "Install signage @Adi fri": "@" and a first name picks the person
 * from `people` ([{ userId, name }]), and a day word sets the date (today, tomorrow, a weekday, "Dec 11",
 * "12/11"). Returns { title, person, date } with those words taken out of the title. A weekday means the
 * next one after today; a date without a year that has already passed this year means next year.
 */
function readStep(text, people) {
  let title = ` ${text} `;
  let person = null;
  let date = null;
  const at = title.match(/\s@([\p{L}'-]+)/u);
  if (at) {
    const want = at[1].toLowerCase();
    person = people.find((m) => m.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(want))) ?? null;
    if (person) title = title.replace(at[0], ' ');
  }
  const base = new Date(); base.setHours(12, 0, 0, 0);
  const iso = (t) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const yearOf = (m, d) => { const t = new Date(base.getFullYear(), m, d, 12); if (iso(t) < iso(base)) t.setFullYear(t.getFullYear() + 1); return t; };
  const rules = [
    [/\s(today)\s/i, () => new Date(base)],
    [/\s(tomorrow|tmrw|tmr)\s/i, () => { const t = new Date(base); t.setDate(t.getDate() + 1); return t; }],
    [/\s(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|sday|nesday|rsday|urday)?\s/i, (m) => { const want = days.indexOf(m[1].slice(0, 3).toLowerCase()); const t = new Date(base); t.setDate(t.getDate() + (((want - t.getDay() + 7) % 7) || 7)); return t; }],
    [/\s(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s/i, (m) => yearOf(months.indexOf(m[1].slice(0, 3).toLowerCase()), Number(m[2]))],
    [/\s(\d{1,2})\/(\d{1,2})\s/, (m) => (Number(m[1]) <= 12 && Number(m[2]) <= 31 ? yearOf(Number(m[1]) - 1, Number(m[2])) : null)],
  ];
  for (const [rule, make] of rules) {
    const m = title.match(rule);
    const t = m && make(m);
    if (t) { date = iso(t); title = title.replace(m[0], ' '); break; }
  }
  return { title: title.replace(/\s+/g, ' ').trim(), person, date };
}

// Screens load their data before drawing. Going back before a slow screen has loaded would let it
// draw over the screen that was opened after it (a job appearing over the jobs list). Each run of
// route() takes a number; a run that finishes after a later one has already drawn asks for the
// current address to be drawn again.
let routeTurn = 0;
let routeDone = 0;

async function route() {
  const me = session;
  if (!me?.current) return;
  routeTurn += 1;
  const turn = routeTurn;
  let message = flash;
  flash = null;
  if (message && !message.classList.contains('error')) {
    toast(message.textContent);
    message = null;
  }
  const [, section, id, action, sub] = location.hash.split('/');
  try {
    if (section === 'admin' && me.admin) return await adminScreen(me, id);
    if (section === 'more') return moreScreen(me);
    if (section === 'security') return await securityScreen(me);
    if (section === 'team' && id) return await memberScreen(me, id, message);
    if (section === 'team') return await teamScreen(me, message);
    if (section === 'subs' && id) return await subScreen(me, id);
    if (section === 'subs') return await subsScreen(me);
    if (section === 'bids' && id === 'new') return await newJobScreen(me, true, action);
    if (section === 'bids') return await bidsScreen(me);
    // "mywork" and "schedule" are the old names of these two screens; saved links still work.
    if (section === 'dashboard' || section === 'mywork') return await dashboardScreen(me, message);
    // Crew open the app to find out where to be, so that is their first screen.
    // Outside collaborators too: they are here for their own jobs.
    if (!section && ['crew', 'guest'].includes(me.current.role)) return await dashboardScreen(me, message);
    // Calendar in the menu (owner, 2026-12-22): the Jobs screen opened on its Calendar view.
    if (section === 'calendar') return await jobsScreen(me, message, { calendar: true });
    if (section === 'reports' || section === 'schedule') return await reportsScreen(me, section === 'reports' ? id : null, section === 'reports' ? action : null);
    if (section === 'settings' && id === 'templates') return await templatesScreen(me, action, message);
    if (section === 'settings' && id === 'file-labels') return await fileLabelsScreen(me);
    if (section === 'settings' && id === 'internal-docs') return await internalDocsScreen(me);
    if (section === 'settings' && id === 'price-book') return await priceBookScreen(me);
    if (section === 'settings' && id === 'connections' && action === 'dropbox' && sub === 'folders') return await dropboxFoldersScreen(me);
    if (section === 'settings' && id === 'connections' && action) return await connectionScreen(me, action);
    if (section === 'settings') return await settingsScreen(me, message, id);
    if (section === 'money') return await moneyScreen(me);
    if (section === 'money-out') return await moneyOutScreen(me, id, action);
    if (section === 'job-costs') return await jobCostsScreen(me, id, action, sub && decodeURIComponent(sub));
    if (section === 'items' && id === 'supplier' && action) return await supplierPage(me, decodeURIComponent(action));
    if (section === 'items' && id === 'item' && action) return await itemPage(me, decodeURIComponent(action));
    if (section === 'items') return await itemsScreen(me);
    if (section === 'checks' && id) return await checkPage(me, id);
    if (section === 'checks') return await checksScreen(me, message);
    if (section === 'reconcile' && id) return await statementScreen(me, id);
    if (section === 'reconcile') return await reconcileScreen(me);
    if (section === 'mail') return await mailScreen(me, id);
    if (section === 'coordinators' && id) return await coordinatorScreen(me, id, action === 'edit');
    if (section === 'coordinators') return await coordinatorsScreen(me);
    if (section === 'clients' && id) return await clientScreen(me, id, action === 'edit');
    if (section === 'clients') return await clientsScreen(me);
    if (section === 'jobs' && id === 'new') return await newJobScreen(me, false, action);
    if (section === 'jobs' && id && action === 'edit') return await editJobScreen(me, id);
    if (section === 'invoices' && id) return await ownInvoiceScreen(me, id);
    if (section === 'jobs' && id && action === 'dropbox') return await jobDropboxPage(me, id);
    if (section === 'jobs' && id && action === 'docs' && sub) return await documentScreen(me, id, sub);
    if (section === 'jobs' && id && action === 'co' && sub) return await changeOrderScreen(me, id, sub);
    if (section === 'jobs' && id && action === 'bids' && sub) return await bidPackageScreen(me, id, sub);
    if (section === 'jobs' && id && action === 'subcontract' && sub) return await subcontractScreen(me, id, sub);
    if (section === 'jobs' && id && action === 'subs' && sub) return await subPayScreen(me, id, sub);
    if (section === 'jobs' && id) return await jobScreen(me, id, message);
    return await jobsScreen(me, message);
  } catch (err) {
    // Signed out in the meantime (idle limit): start over at the welcome screen.
    if (err.status === 401) return start();
    show(header('', me), nav(''), el('main', { class: 'main narrow' }, notice(err.message, 'error'), el('a', { class: 'button', href: '#/jobs' }, 'Back to Jobs')));
  } finally {
    if (turn < routeDone) route(); else routeDone = turn;
  }
}

// Picking up a new version. Tectura is one page that people leave open for days (often as an installed window), so
// without this they keep running the code from whenever they opened it. One check, at most every two minutes (pull-to-
// refresh asks at once): have the app's own files changed (their ETags)? Once they have, the page reloads at the next
// safe moment: when the person moves to another screen, or comes back to the window with nothing open or being typed.
// The address is kept, so they land where they were going. The statement reader and the plan viewer are loaded on
// demand, but a change to them must reload the page too.
const APP_FILES = ['/app.js', '/styles.css', '/statement-pdf.js', '/plan-viewer.js'];
const version = { tags: null, checked: 0, stale: false };
async function checkVersion(now = false) {
  if (version.stale || (!now && Date.now() - version.checked < 120000)) return version.stale;
  version.checked = Date.now();
  const tags = await Promise.all(APP_FILES.map((f) => fetch(f, { method: 'HEAD', cache: 'no-store' }).then((r) => r.headers.get('etag') ?? '', () => '')));
  // A file that did not answer (offline) proves nothing: ask again later.
  if (tags.includes('')) return false;
  const joined = tags.join('|');
  if (version.tags === null) version.tags = joined;
  else if (joined !== version.tags) version.stale = true;
  return version.stale;
}
checkVersion();
window.addEventListener('hashchange', () => {
  if (version.stale) return location.reload();
  checkVersion();
  route();
});
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') return;
  const busy = document.querySelector('dialog[open]') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if (await checkVersion() && !busy) location.reload();
});

// --- Pull down to refresh ------------------------------------------------------
// Like a phone app: at the top of a screen, pull down (finger) or keep
// scrolling up (trackpad or wheel) and the screen loads its data again. This
// matters most when Tectura is opened from the home screen, where the
// browser's own refresh is not available.

const PULL_NEEDED = 70; // how far the marker must come down, in pixels
const puller = el('div', { class: 'puller', 'aria-hidden': 'true' });
let refreshing = false;

/** Moves the marker down by `distance` pixels; 0 hides it. Set through the
    style object because the content security policy blocks style attributes. */
function showPull(distance) {
  // Built on first use: the icons are defined further down this file.
  if (!puller.firstChild) puller.append(icon('restore'));
  if (!puller.isConnected) document.body.append(puller);
  puller.style.transform = `translate(-50%, ${Math.min(distance, PULL_NEEDED + 20) - 48}px) rotate(${distance * 3}deg)`;
  puller.classList.toggle('ready', distance >= PULL_NEEDED);
}

/** Half-typed forms would be wiped by a redraw, so those screens do not refresh. */
function canRefresh() {
  if (refreshing || !session?.current) return false;
  if (/\/(new|edit)(\?|$)/.test(location.hash) || adding.size > 0) return false;
  return !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
}

async function pullRefresh() {
  refreshing = true;
  puller.classList.add('spin');
  try {
    if (await checkVersion(true)) { location.reload(); return; }
    // A pull asks the server again for everything on the screen.
    forget();
    await redraw();
  } finally {
    refreshing = false;
    puller.classList.remove('spin', 'ready');
    showPull(0);
  }
}

// Tap feedback everywhere something opens or switches: a card, tile or row presses in while a finger (or mouse) is
// on it, and a link stays marked ('opening') until the next screen has drawn, so a slow load never looks like a
// missed tap. Buttons and boxes inside a row keep their own behaviour. Job cards do the same in jobCard.
const TAPPABLE = 'a.card, .hm-tile, .js-row, a.line, .member-row, .bd-card, a.mo-line, a.db-tile, a.mail-row, .cl-step, a.set-card';
const tappedFrom = (e) => {
  const t = e.target.closest?.(TAPPABLE);
  if (!t) return null;
  const inner = e.target.closest('button, select, input, textarea, .pick-over');
  return inner && inner !== t && t.contains(inner) ? null : t;
};
document.addEventListener('pointerdown', (e) => { tappedFrom(e)?.classList.add('pressing'); }, { passive: true });
for (const type of ['pointerup', 'pointercancel']) {
  document.addEventListener(type, () => setTimeout(() => document.querySelectorAll('.pressing:not(.card.job.jc)').forEach((n) => n.classList.remove('pressing')), 120), { passive: true });
}
document.addEventListener('click', (e) => {
  const t = tappedFrom(e);
  const link = e.target.closest?.('a[href]');
  if (t && link && t.contains(link) && !link.href.startsWith('mailto:')) t.classList.add('opening');
});

// Finger: start at the very top, pull down. The marker follows at half speed.
let pullFrom = null;
window.addEventListener('touchstart', (e) => {
  // Drawing a signature also drags downward; never treat that as a pull.
  pullFrom = window.scrollY <= 0 && e.touches.length === 1 && canRefresh() && !e.target.closest?.('canvas, svg.pad, .pad') ? e.touches[0].clientY : null;
}, { passive: true });
window.addEventListener('touchmove', (e) => {
  if (pullFrom === null) return;
  const distance = (e.touches[0].clientY - pullFrom) / 2;
  if (distance <= 0 || window.scrollY > 0) return showPull(0);
  showPull(distance);
}, { passive: true });
window.addEventListener('touchend', (e) => {
  if (pullFrom === null) return;
  const distance = (e.changedTouches[0].clientY - pullFrom) / 2;
  pullFrom = null;
  if (distance >= PULL_NEEDED && window.scrollY <= 0) pullRefresh();
  else showPull(0);
}, { passive: true });

// Trackpad or wheel: only a scroll that starts at the top counts, so arriving
// at the top with momentum does not refresh by accident.
let wheelPull = 0;
let wheelFromTop = false;
let wheelTimer = null;
window.addEventListener('wheel', (e) => {
  if (wheelTimer === null) wheelFromTop = window.scrollY <= 0 && canRefresh();
  clearTimeout(wheelTimer);
  wheelTimer = setTimeout(() => {
    wheelTimer = null;
    wheelPull = 0;
    if (!refreshing) showPull(0);
  }, 250);
  if (!wheelFromTop || refreshing || e.deltaY >= 0 || window.scrollY > 0) return;
  wheelPull += -e.deltaY / 4;
  showPull(wheelPull);
  if (wheelPull >= PULL_NEEDED) {
    wheelFromTop = false;
    pullRefresh();
  }
}, { passive: true });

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

/** "2027-01-14" -> "Jan 14, 2027": a day with its year, whatever the year. */
function fullDay(text) {
  const [y, m, d] = text.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "07:00" -> "7:00 AM". Step times are wall-clock times at the job site,
    stored without a time zone, so they are shown exactly as entered. */
function clock(time) {
  const [h, m] = time.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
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

/** The company's labels of one kind (group, phase, type, signature, step), in order. */
const ofKind = (labels, kind) => labels.filter((l) => l.kind === kind);

/**
 * A job's payment status, worked out from its billing so it can never go stale (owner, 2026-12-17). It replaces
 * the hand-picked Payment status copied from Monday, which billing never updated. Reads the job's money summary
 * (/api/projects/money): receivedCents (paid), waitingCents (billed, not yet paid) and contractAmountCents, all in
 * cents. Returns null when the job has no contract and no billing yet, else { word, tone } with tone 'none' (not
 * billed), 'billed' or 'paid'. The percent rounds down so a job 99.6% paid does not read as 100%.
 */
function payState(money) {
  if (!money) return null;
  const received = money.receivedCents ?? 0;
  const waiting = money.waitingCents ?? 0;
  const contract = money.contractAmountCents;
  if (contract > 0 && received >= contract) return { word: 'Paid', tone: 'paid' };
  if (received > 0) return contract > 0 ? { word: `${Math.floor((received / contract) * 100)}% received`, tone: 'paid' } : { word: 'Received', tone: 'paid' };
  if (waiting > 0) return { word: 'Billed', tone: 'billed' };
  return contract === null ? null : { word: 'Not billed', tone: 'none' };
}
/** Labels as the choices of a dropdown: A to Z, numbers by value ("15% Received" before "100% Received"). Lists on screen keep the order set in Settings. */
const byLabel = (list) => [...list].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
const labelById = (labels, id) => labels.find((l) => l.id === id);

// --- Icons --------------------------------------------------------------------
// UI standard: actions are small icons; only Save and Cancel are word buttons.
// Every icon button carries its meaning as an aria-label and a tooltip, and
// keeps a 40px touch area even though the drawing is small.

const SVG = 'http://www.w3.org/2000/svg';
const ICONS = {
  pencil: 'M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  unlock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 6.8-1.2',
  shield: 'M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6zM9 12l2 2 4-4',
  plus: 'M12 5v14M5 12h14',
  filter: 'M4 6h16M7 12h10M10 18h4',
  upload: 'M12 16V5M8 9l4-4 4 4M5 19h14',
  camera: 'M4 8h3l1.5-2h7L17 8h3v11H4zM12 16.5a3 3 0 100-6 3 3 0 000 6z',
  spark: 'M11 3l1.9 5.1L18 10l-5.1 1.9L11 17l-1.9-5.1L4 10l5.1-1.9zM18.5 14l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z',
  trash: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6',
  up: 'M12 19V5M6 11l6-6 6 6',
  down: 'M12 5v14M6 13l6 6 6-6',
  print: 'M7 9V4h10v5M7 17H5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-2M7 14h10v6H7z',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  archive: 'M4 5h16v4H4zM6 9v10h12V9M10 13h4',
  restore: 'M4 12a8 8 0 1 0 3-6.2M4 4v5h5',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  select: 'M4 4h16v16H4zM8 12.5l3 3 5-6',
  x: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
  send: 'M21 3L10 14M21 3l-7 18-4-7-7-4z',
  list: 'M5 7h14M5 12h14M5 17h14',
  home: 'M4 11l8-7 8 7v9h-5v-6H9v6H4z',
  chart: 'M3 20h18M6 20V11M11 20V5M16 20v-7',
  money: 'M3 6h18v12H3zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM6 9v.01M18 15v.01',
  share: 'M12 15V4M8 8l4-4 4 4M5 13v6h14v-6',
  file: 'M7 3h7l4 4v14H7zM14 3v4h4',
  folder: 'M3 6h6l2 2h10v11H3z',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  mail: 'M4 6h16v12H4zM4 7l8 6 8-6',
  grip: 'M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01',
  chevDown: 'M6 9l6 6 6-6',
  chevUp: 'M6 15l6-6 6 6',
  clip: 'M20 11.5l-8 8a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10 17.5a2 2 0 0 1-3-3l7.5-7.5',
  signout: 'M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10',
  right: 'M5 12h14M13 6l6 6-6 6',
  left: 'M19 12H5M11 6l-6 6 6 6',
  reply: 'M9 7l-5 5 5 5M4 12h10a6 6 0 0 1 6 6v1',
  replyAll: 'M13 7l-5 5 5 5M8 12h7a5 5 0 0 1 5 5v2M7 7l-5 5 5 5',
  forward: 'M15 7l5 5-5 5M20 12H10a6 6 0 0 0-6 6v1',
  star: 'M12 4l2.5 5.2 5.5.8-4 4 1 5.6-5-2.7-5 2.7 1-5.6-4-4 5.5-.8z',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M9 9h.01',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  bullets: 'M9 7h11M9 12h11M9 17h11M4.5 7h.01M4.5 12h.01M4.5 17h.01',
  tag: 'M4 4h8l8 8-8 8-8-8zM8.5 8.5h.01',
  pin: 'M12 21s-6-5.6-6-10a6 6 0 0 1 12 0c0 4.4-6 10-6 10zM12 9.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  external: 'M14 5h5v5M19 5l-8 8M11 6H5v13h13v-6',
  left: 'M15 6l-6 6 6 6',
  chevRight: 'M9 6l6 6-6 6',
  chevLeft: 'M15 6l-6 6 6 6',
  menu: 'M4 7h16M4 12h11M4 17h16',
  box: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  jobs: 'M4 8h16v11H4zM9 8V5h6v3',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  bell: 'M6 16v-5a6 6 0 0 1 12 0v5l2 2H4zM10 20a2 2 0 0 0 4 0',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18zM12 7v5l3 2',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  people: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2 20a7 7 0 0 1 14 0M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14a6 6 0 0 1 4 6',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  phone: 'M6 3h3l2 5-2.5 1.5a11 11 0 0 0 5 5L15 12l5 2v3a2 2 0 0 1-2 2A15 15 0 0 1 4 5a2 2 0 0 1 2-2z',
};

function icon(name) {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: '20', height: '20', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

/** A small icon that does something. `attrs.href` makes it a link instead. */
function iconButton(name, label, attrs = {}) {
  const base = { class: `icon-btn ${attrs.class ?? ''}`.trim(), 'aria-label': label, title: label };
  return attrs.href
    ? el('a', { ...attrs, ...base }, icon(name))
    : el('button', { type: 'button', ...attrs, ...base }, icon(name));
}

/**
 * A filter icon that sits inside a search box: tapping it opens the phone's own list of choices straight away (the
 * select lies invisibly over the icon), so the choices take no room on screen. It turns green when a choice other
 * than the first is picked. `options`: [[value, label], ...].
 */
// `glyph` tells two filters in one search box apart (Checks: Status is a tick, Job a briefcase; Job costs: Sort is a list).
function filterIcon(label, options, value, onPick, glyph = 'filter') {
  const pick = el('select', { 'aria-label': label, onchange: () => onPick(pick.value) }, options.map(([v, words]) => el('option', { value: v, selected: v === value }, words)));
  return el('span', { class: `icon-btn pick-over filter-pick${value !== options[0]?.[0] ? ' on' : ''}`, title: label }, icon(glyph), pick);
}

/** A thin bar: how much of something is done. Text beside it says the same,
    so the bar is decoration for a screen reader. */
function bar(value, max) {
  return el('progress', { class: 'bar', value: String(Math.min(value, max)), max: String(max || 1), 'aria-hidden': 'true' });
}

// On a job's Money tab a billed line waited on for longer than this many days says so in its
// small status text. Net-30 is the usual term; it only decides the wording, never what is owed.
const WAITING_DAYS = 30;

/** What needs a look on this job, as short lines. Empty when nothing does. Unpaid bills are not flagged here: the Dashboard's Outstanding figure and the "Waiting on payment" report cover them. */
function attention(job) {
  const lines = [];
  if (job.nextDue && job.nextDue < today()) lines.push(`Late: ${job.nextTitle} · was due ${day(job.nextDue)}`);
  return lines;
}

/**
 * One job on the board. Its face says, with a label on every figure: the name,
 * client and city; the phase as a chip in words; when it starts (or started)
 * and the contract; the schedule (steps done, what is next or late); and the
 * money (paid out of the contract, and what is billed). The arrow opens the
 * card in place: the contract's signature, payment status and board status
 * as named chips, then jobBody (bid amount, payments, steps).
 * People who may edit jobs change a chip by tapping it (the company's own
 * labels, in a picker that lies invisibly over the chip).
 * Money (the Pay dot, the bar, amounts) is drawn only when `money` or
 * `estimate` was loaded, which the server allows only with financials.view.
 * @param may { edit: projects.edit, money: financials.view, moneyEdit: financials.edit }
 */
function jobCard(job, money, labels, may, redraw, estimate, move = null) {
  const late = job.nextDue && job.nextDue < today();
  const contract = money?.contractAmountCents ?? null;
  const phase = labelById(labels, job.phaseId);

  // Contract, payment and phase sit close together at the left of one row in
  // the middle of the card, as icons: the contract (a tick or a cross), the payment (a "$" whose green
  // ring is the share received) and the phase spelled out. Each names itself
  // on hover and, for people who may change it, opens its choices on a tap.
  const stat = (face, name, kind, currentId, save) => {
    const current = labelById(labels, currentId);
    face.title = `${name}: ${current?.label ?? 'not set'}`;
    const options = ofKind(labels, kind);
    if (!save || options.length === 0) return face;
    const pick = el(
      'select',
      {
        'aria-label': `${name} of ${job.name}`,
        onchange: async () => {
          try {
            await save(pick.value || null);
            toast(`${name}: ${labelById(labels, pick.value)?.label ?? 'not set'}`);
            redraw();
          } catch (err) {
            pick.value = currentId ?? '';
            toast(err.message);
          }
        },
      },
      el('option', { value: '' }, 'Not set'),
      byLabel(options).map((o) => el('option', { value: o.id, selected: o.id === currentId }, o.label)),
    );
    face.classList.add('pick-over');
    face.append(pick);
    return face;
  };
  // The job's status names the phase chip when no phase is set.
  const status = labelById(labels, job.groupId);
  const saveJob = (field) => async (value) => {
    await api('PATCH', `/api/projects/${job.id}`, { [field]: value });
    job[field] = value;
  };

  // The payment bar: one segment per payment line, as wide as its share. Green is received, amber is billed.
  const lines = money?.payments ?? [];
  const track = may.money && (contract !== null || lines.length > 0) && el(
    'span',
    { class: 'jc-track', 'aria-hidden': 'true' },
    lines.length > 0
      ? lines.map((l) => { const seg = el('i', { class: l.received ? 'on' : l.billed ? 'bill' : '' }); seg.style.flexGrow = String(Math.max(l.amountCents, 1)); return seg; })
      : [[money.receivedCents, 'on'], [money.waitingCents, 'bill'], [Math.max(contract - money.receivedCents - money.waitingCents, 0), '']].filter(([n]) => n > 0).map(([n, c]) => { const seg = el('i', { class: c }); seg.style.flexGrow = String(n); return seg; }),
  );
  const place = [job.city, job.state].filter(Boolean).join(', ');
  // The client's name, as designed; the client's PM is on the job's own screen.
  const who = job.clientName ? [job.clientName] : job.clientPm ? [job.clientPm] : [];
  // --- The card's face (the refreshed layout): every figure carries its label. -----------------
  // Phase: a chip in words at the top right; people who may edit tap it to choose another.
  const phaseChip = (phase || status || may.edit) && stat(el('span', { class: phase || status ? 'jc-chip' : 'jc-chip none' }, el('span', {}, phase?.label ?? status?.label ?? 'Set phase')), 'Phase', 'phase', job.phaseId, may.edit && saveJob('phaseId'));
  if (phaseChip && phase && PHASE_COLOR.test(phase.color ?? '')) { phaseChip.style.setProperty('--chip', phase.color); phaseChip.classList.add('tinted'); }
  const started = Boolean(job.startDate) && job.startDate <= today();
  // On the card's face whole dollars are written without ".00"; the job's own screens keep the cents.
  const round = (cents) => dollars(Math.round(cents / 100) * 100).replace(/\.00$/, '');
  // The amount that matters: the contract, or the bid until there is one.
  const amount = may.money ? (contract !== null ? ['Contract', contract] : estimate ? [estimate.kind === 'firm' ? 'Firm bid' : 'Budget bid', estimate.totalCents] : null) : null;
  // Money (only for people who see it): the bar, then paid out of the contract and what is billed and waiting.
  // The bar is measured against the contract and shows what is received; what is billed is said in words beside it.
  const share = (cents) => `${Math.min(100, Math.max(0, contract > 0 ? (cents / contract) * 100 : 0))}%`;
  const paidBar = contract > 0 && (() => {
    const bar = el('span', { class: 'jc-bar two', 'aria-hidden': 'true' }, el('i', { class: 'on' }));
    bar.children[0].style.width = share(money.receivedCents);
    return bar;
  })();
  // Phones (owner, 2026-12-24: the Home layout for Jobs). Each job is one row in its status's card: the phase-coloured
  // dot, the name with client and city, and
  // the phase on the right; then the contract and the start date; then one slim bar, paid out of the contract (or the
  // steps, for people who do not see money). Nothing opens inside the list (owner, 2026-12-14: a row opens its own
  // page): the full detail, e-mail and the contract signature are on the job's page; a long hold still moves its status.
  const stepsBar = job.taskCount > 0 && (() => { const b = el('span', { class: 'jc-bar', 'aria-hidden': 'true' }, el('i', {})); b.firstChild.style.width = `${Math.round((job.doneCount / job.taskCount) * 100)}%`; return b; })();
  const steps = job.taskCount > 0 ? `${job.doneCount} of ${job.taskCount} steps` : '';
  // Billed = everything invoiced so far, paid or not.
  const paidWords = track && [contract !== null ? `Paid ${round(money.receivedCents)} of ${round(contract)}` : `Paid ${round(money.receivedCents)}`, money.waitingCents > 0 && `${round(money.receivedCents + money.waitingCents)} billed`].filter(Boolean).join(' · ');
  const lateFlag = late && el('span', { class: 'jc-flag late', title: `Late: ${job.nextTitle}` }, `${Math.max(job.lateCount ?? 1, 1)} late`);
  const bar = (track && (paidBar || track)) || stepsBar;
  const node = el(
    'div',
    { class: 'card job jc jr', 'aria-label': job.name, tabindex: '0' },
    el(
      'div',
      { class: 'jc-head' },
      // The move handle (cardDrag) stays hidden on phones, as before; the dot shows there.
      move && el('button', { type: 'button', class: 'jb-grip jc-grip', 'aria-label': `Move ${job.name}. Drag, or press the up or down arrow key.`, title: 'Drag to move' }, icon('grip')),
      el('span', { class: 'hm-dot jr-dot', 'aria-hidden': 'true' }),
      el('div', { class: 'jc-title' }, may.edit ? nameEdit(job, redraw) : el('a', { class: 'name', href: `#/jobs/${job.id}` }, job.name), (who.length > 0 || place) && el('span', { class: 'jc-who' }, who, who.length > 0 && place && ' · ', place)),
      phaseChip,
    ),
    el(
      'div',
      { class: 'jr-meta' },
      amount && el('span', {}, `${amount[0]} `, el('b', {}, round(amount[1]))),
      el('span', { class: 'jr-when' }, `${started ? 'Started' : 'Starts'} `, dateEdit(job, may.edit, redraw)),
    ),
    bar && el(
      'div',
      { class: 'jc-prog' },
      bar,
      el('div', { class: 'jc-meta' }, el('span', {}, paidWords || (steps ? `To Do · ${steps}` : '')), lateFlag || (paidWords && steps && el('span', {}, steps))),
    ),
    !bar && lateFlag,
  );
  // The coloured edge is the phase's own colour.
  if (phase && PHASE_COLOR.test(phase.color ?? '')) node.style.setProperty('--rail', phase.color);
  node.dataset.id = job.id;
  // A tap on the row's face (not on one of its controls) goes straight to the job's own screen.
  // The card answers the finger at once: it presses in while held ('pressing'), and once tapped it stays marked with
  // a moving bar ('opening') until the job's screen has loaded, so a slow load never looks like a missed tap.
  const onFace = (e) => node.contains(e.target) && !e.target.closest('a, button, select, input, .pick-over, .jc-body');
  const release = () => node.classList.remove('pressing');
  node.addEventListener('pointerdown', (e) => { if (onFace(e)) node.classList.add('pressing'); });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(type, release);
  const open = () => { node.classList.add('opening'); go(`#/jobs/${job.id}`); };
  // Phones (owner, 2026-12-09): holding a finger on the card's face for half a second opens the list of statuses;
  // a tap on one moves the job there (PATCH /api/projects/:id groupId). Moving the finger (scrolling) cancels it,
  // and the tap that ends a hold does not also open the job.
  let held = false;
  if (may.edit) {
    let timer = null;
    let at = null;
    const stop = () => { clearTimeout(timer); timer = null; };
    node.addEventListener('pointerdown', (e) => {
      held = false;
      if (e.pointerType !== 'touch' || !onFace(e)) return;
      at = [e.clientX, e.clientY];
      timer = setTimeout(() => { held = true; release(); navigator.vibrate?.(15); statusSheet(job, labels, redraw); }, 500);
    });
    node.addEventListener('pointermove', (e) => { if (timer && Math.hypot(e.clientX - at[0], e.clientY - at[1]) > 10) stop(); });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) node.addEventListener(type, stop);
    node.addEventListener('contextmenu', (e) => { if (held || timer) e.preventDefault(); });
  }
  node.addEventListener('click', (e) => {
    // A click that has just swapped its own target out of the card (a step turning into edit boxes) is not a tap on the face either.
    if (!onFace(e) || held) { held = false; return; }
    open();
  });
  // From the keyboard: the card takes focus, and Enter or Space opens the job.
  node.addEventListener('keydown', (e) => { if (e.target === node && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } });
  if (move) cardDrag(node, job, move);
  return node;
}

/** The statuses to move a job to, after a long hold on its card (phones). The current one is ticked. */
function statusSheet(job, labels, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Status of ${job.name}` });
  const pick = async (groupId) => {
    sheet.close();
    if ((job.groupId ?? '') === groupId) return;
    try {
      await api('PATCH', `/api/projects/${job.id}`, { groupId: groupId || null });
      job.groupId = groupId || null;
      toast(`${job.name}: ${labelById(labels, groupId)?.label ?? 'No status'}`);
      await done();
    } catch (err) { toast(err.message); }
  };
  sheet.append(el('div', { class: 'form' }, el('b', {}, job.name),
    el('div', { class: 'status-picks' }, ofKind(labels, 'group').map((g) => el('button', { type: 'button', class: `opt-row${g.id === job.groupId ? ' on' : ''}`, onclick: () => pick(g.id) },
      el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', {}, g.label), g.id === job.groupId && icon('check')))),
    el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'))));
  sheet.querySelectorAll('.opt-row .dot').forEach((d, i) => { const c = ofKind(labels, 'group')[i]?.color; if (PHASE_COLOR.test(c ?? '')) d.style.setProperty('background', c); });
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/**
 * The bid (contract) amount of a job on the board. People with
 * financials.edit tap it to type a new amount: Enter or leaving the box
 * saves (PUT /api/projects/:id/money, which takes the payment status along
 * unchanged), Escape gives up. With no amount yet it is a dashed "Add"
 * button. The board is then loaded again, because the payment bar and the
 * totals on the card's face come from the server.
 * @param shown cents to display: the contract amount, or the estimate's total while there is no contract
 */
function bidEdit(job, money, shown, mayEdit) {
  if (!mayEdit) return el('b', {}, shown === null ? '' : dollars(shown));
  const face = el('button', { type: 'button', class: shown === null ? 'jc-amount none' : 'jc-amount', 'aria-label': `Amount of ${job.name}`, title: 'Amount', onclick: () => {
    const box = el('input', { class: 'jc-amount', inputmode: 'decimal', value: money?.contractAmountCents != null ? (money.contractAmountCents / 100).toFixed(2) : '', placeholder: '0.00', 'aria-label': `Amount of ${job.name}` });
    let over = false;
    const save = async () => {
      if (over) return;
      over = true;
      const cents = parseDollars(box.value);
      if (cents === undefined) toast('Enter the amount as a number, for example 5000 or 5000.50.');
      else if (cents !== (money?.contractAmountCents ?? null)) {
        try {
          await api('PUT', `/api/projects/${job.id}/money`, { contractAmountCents: cents, paymentStatusId: money?.paymentStatusId ?? null });
        } catch (err) {
          toast(err.message);
        }
      }
      route();
    };
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') { over = true; box.replaceWith(face); }
    });
    box.addEventListener('blur', save);
    // As wide as the words being typed, never the whole row.
    const fit = () => { box.style.width = `${Math.max(box.value.length, 4) + 1}ch`; };
    box.addEventListener('input', fit);
    fit();
    face.replaceWith(box);
    box.focus();
    box.select();
  } }, shown === null ? 'Add' : dollars(shown));
  return face;
}

/**
 * The two boxes and the plus that add a payment line to a job from the board
 * (POST /api/projects/:id/payments): what it is called and how much. Returns
 * { title, amount, button } so the card and the desktop grid can lay them
 * out their own way. The board is loaded again afterwards, for the same
 * reason as in bidEdit, and the name box keeps the keyboard for the next line.
 */
function paymentAdd(job) {
  const title = el('input', { 'aria-label': `New payment for ${job.name}`, placeholder: 'Add a payment', maxlength: '120' });
  const amount = el('input', { class: 'jc-amt-in', inputmode: 'decimal', 'aria-label': `Amount of the new payment for ${job.name}`, placeholder: '$' });
  const add = async () => {
    if (!title.value.trim()) return title.focus();
    const cents = parseDollars(amount.value);
    if (cents == null) { toast('Enter the amount as a number, for example 5000 or 5000.50.'); return amount.focus(); }
    try {
      await api('POST', `/api/projects/${job.id}/payments`, { title: title.value.trim(), amountCents: cents });
      jobsView.typing = `pay:${job.id}`;
    } catch (err) {
      return toast(err.message);
    }
    route();
  };
  for (const box of [title, amount]) box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (box === title && !amount.value) amount.focus(); else add(); } });
  if (jobsView.typing === `pay:${job.id}`) {
    jobsView.typing = null;
    setTimeout(() => title.focus(), 0);
  }
  return { title, amount, button: iconButton('plus', `Add payment to ${job.name}`, { onclick: add }) };
}

/**
 * Click (or tap) to edit: starts `start` when the row's words are clicked.
 * `words` picks the part of the row that counts as its words (null = the
 * whole row). Controls inside it (ticks, clips, links, pickers) keep their
 * own taps. The owner first asked for a one-second hold and then found it
 * slow, so a plain tap it is; the name is kept from the hold days.
 */
/**
 * Splits a job's update lines (oldest first) into the job facts written above the first dated line and the dated
 * updates. An update starts at a line that opens with a date ("Dec 16:", "Dec 16, 2025:", "2026-10-28 Sarah:",
 * "10/28:"); undated lines after it belong to it. A bare "Updates:" line is only a label in older notes and is
 * left out of the view (the stored text is untouched). Each update gets a header: the date, plus a name written
 * right after it ("2026-10-28 Sarah:" -> "Oct 28 · Sarah").
 */
function splitUpdates(lines) {
  const facts = [];
  const entries = [];
  const dated = /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2}(?:, ?\d{4})?)(?![\d/-])\s*(.*)$/i;
  for (const line of lines) {
    const m = line.match(dated);
    if (m) {
      let rest = m[2];
      const who = rest.match(/^([A-Z][\w.'-]*(?: [A-Z][\w.'-]*)?)\s*:\s*/);
      let name = '';
      if (who) { name = who[1]; rest = rest.slice(who[0].length); } else rest = rest.replace(/^[:\-\u2013]\s*/, '');
      const when = /^\d{4}-\d{1,2}-\d{1,2}$/.test(m[1]) ? day(m[1]) : m[1];
      entries.push({ head: name ? `${when} \u00b7 ${name}` : when, text: rest ? [rest] : [] });
    } else if (entries.length > 0) entries[entries.length - 1].text.push(line);
    else if (!/^updates:?$/i.test(line)) facts.push(line);
  }
  return { facts, entries };
}

function editOnHold(row, start, { words = '.t' } = {}) {
  const target = words ? row.querySelector(words) : row;
  target?.addEventListener('click', (e) => {
    if (e.target.closest('button, a, select, input, .pick-over, .sliding') || !onWords(target, e)) return;
    start();
  });
}

/**
 * True when a click landed on the written words inside `node`, not on the
 * empty space around them. The owner asked that only the text opens a line
 * for editing, so a thumb scrolling or sliding over the blank part of a row
 * does not open it. A few pixels around the words still count, so short
 * words stay easy to hit with a finger.
 */
function onWords(node, e) {
  const PAD_X = 8;
  const PAD_Y = 10;
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (!text.nodeValue.trim()) continue;
    range.selectNodeContents(text);
    for (const r of range.getClientRects()) {
      if (e.clientX >= r.left - PAD_X && e.clientX <= r.right + PAD_X && e.clientY >= r.top - PAD_Y && e.clientY <= r.bottom + PAD_Y) return true;
    }
  }
  return false;
}

/**
 * A step as boxes: its name, its day and (optionally) its time, with a tick
 * to finish. Enter, the tick, or leaving the boxes calls done({ title,
 * dueDate, dueTime }) with what changed; Escape calls done(null). A day
 * without a time is sent with dueTime null, which the server keeps as "no time".
 */
function stepEdit(t, done) {
  const title = el('input', { value: t.title, maxlength: '200', 'aria-label': `Name of ${t.title}` });
  const date = el('input', { type: 'date', value: t.dueDate ?? '', 'aria-label': `Day of ${t.title}` });
  const time = el('input', { type: 'time', value: t.dueTime ?? '', 'aria-label': `Time of ${t.title}` });
  let over = false;
  const finish = (save) => {
    if (over) return;
    over = true;
    if (!save) return done(null);
    const changes = {};
    const name = title.value.trim();
    if (name && name !== t.title) changes.title = name;
    if ((date.value || null) !== (t.dueDate ?? null) || (time.value || null) !== (t.dueTime ?? null)) {
      changes.dueDate = date.value || null;
      if (date.value) changes.dueTime = time.value || null;
    }
    done(Object.keys(changes).length > 0 ? changes : null);
  };
  const box = el(
    'div',
    { class: 'jc-edit' },
    title,
    el('div', { class: 'when' }, date, time, iconButton('check', `Save ${t.title}`, { onclick: () => finish(true) })),
  );
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') finish(false);
  });
  // Leaving the boxes saves; moving between them does not.
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) setTimeout(() => { if (!box.contains(document.activeElement)) finish(true); }, 150); });
  setTimeout(() => { title.focus(); title.select(); }, 0);
  return box;
}

/**
 * A payment line as boxes, on the job card: its name and its amount in
 * dollars, with a tick to finish. Enter, the tick, or leaving the boxes calls
 * done({ title, amountCents }) with what changed (cents); Escape, or a figure
 * that is not money, calls done(null) and leaves the line as it was.
 */
function payEdit(p, done) {
  const title = el('input', { value: p.title, maxlength: '120', 'aria-label': `Name of ${p.title}` });
  const amount = el('input', { class: 'jc-amt-in', inputmode: 'decimal', value: (p.amountCents / 100).toFixed(2), 'aria-label': `Amount of ${p.title}` });
  let over = false;
  const finish = (save) => {
    if (over) return;
    over = true;
    if (!save) return done(null);
    const changes = {};
    const name = title.value.trim();
    if (name && name !== p.title) changes.title = name;
    const cents = parseDollars(amount.value);
    if (cents != null && cents !== p.amountCents) changes.amountCents = cents;
    done(Object.keys(changes).length > 0 ? changes : null);
  };
  const box = el('div', { class: 'jc-edit pay' }, el('div', { class: 'when' }, title, amount, iconButton('check', `Save ${p.title}`, { onclick: () => finish(true) })));
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') finish(false);
  });
  // Leaving the boxes saves; moving between them does not.
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) setTimeout(() => { if (!box.contains(document.activeElement)) finish(true); }, 150); });
  setTimeout(() => { title.focus(); title.select(); }, 0);
  return box;
}

/**
 * Click-to-edit for a row of the desktop job grid: a click on the row's
 * words (see onWords) swaps the row for one wide cell holding
 * the edit boxes (stepEdit or payEdit). A row slid open for delete does not
 * also open for editing.
 */
function gridEdit(tr, makeBox) {
  tr.addEventListener('click', (e) => {
    if (e.target.closest('button, a, select, input, .pick-over') || tr.classList.contains('sliding') || !onWords(tr, e)) return;
    tr.replaceWith(el('tr', { class: 'grid-edit' }, el('td', {}), el('td', { colspan: '6' }, makeBox())));
  });
  return tr;
}

/** After a step is added or deleted on the board, the job's own counts and "next" line follow without asking the server again. */
function recountSteps(job, tasks) {
  job.taskCount = tasks.length;
  job.doneCount = tasks.filter((t) => t.isDone).length;
  // Only a 'due' date is a date to act on; a 'noted' one records when something happened.
  const next = tasks.filter((t) => !t.isDone && t.dueDate && t.dateKind !== 'noted').sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1))[0];
  job.nextDue = next?.dueDate ?? null;
  job.nextTitle = next?.title ?? null;
  job.lateCount = tasks.filter((t) => !t.isDone && t.dueDate && t.dateKind !== 'noted' && t.dueDate < today()).length;
}

/**
 * Wraps a row so that sliding it to the right (finger, or mouse held down)
 * uncovers a red delete button on its left; sliding back, or touching
 * anywhere else, covers it again. The row only follows a sideways move, so
 * scrolling the page up and down still works. The button is also reached
 * with the Tab key, which uncovers it. Returns the wrapper to put in the list.
 * Used across the app (owner's rule: deleting is always done by sliding).
 */
function swipeToDelete(row, label, onDelete, { fromInputs = false } = {}) {
  const WIDTH = 68; // how far the row slides, which is the button's width
  // Every row slides LEFT to uncover Delete on its right, as on a phone (owner, 2026-12-15: "make them all slide left").
  const way = -1;
  const del = el('button', { type: 'button', class: 'jc-del', 'aria-label': label, title: 'Delete', onclick: onDelete }, icon('trash'));
  const wrap = el('div', { class: 'jc-swipe' }, del, row);
  let open = false;
  const set = (x, glide) => {
    row.style.transition = glide ? 'transform .15s ease' : 'none';
    row.style.transform = x > 0 ? `translateX(${way * x}px)` : '';
    // The button is see-through until the row moves, so it never shows behind a card's rounded corners.
    wrap.classList.toggle('sliding', x > 0);
  };
  const shut = (e) => {
    if (e && wrap.contains(e.target)) return;
    open = false;
    set(0, true);
    document.removeEventListener('pointerdown', shut, true);
  };
  const show = () => {
    open = true;
    set(WIDTH, true);
    document.addEventListener('pointerdown', shut, true);
  };
  del.addEventListener('focus', () => { if (!open) show(); });
  del.addEventListener('blur', () => { if (open) shut(null); });
  row.addEventListener('pointerdown', (down) => {
    // A drag handle on the row moves the row to a new place; it never slides the row open.
    if (down.target.closest('.jb-grip')) return;
    // Rows made of text boxes (Settings) may be slid from a box with a finger; a mouse drag there selects text instead.
    const onBox = down.target.closest('select, input');
    // With a mouse, a box that already has the cursor is being edited, so a drag there selects text as usual.
    if (down.button !== 0 || (onBox && !(fromInputs && !(down.pointerType === 'mouse' && onBox === document.activeElement) && !down.target.closest('select, input[type=color], input[type=checkbox]')))) return;
    const from = open ? WIDTH : 0;
    let sideways = null; // decided by the first few pixels of the move
    const move = (e) => {
      const dx = e.clientX - down.clientX;
      const dy = e.clientY - down.clientY;
      if (sideways === null && Math.abs(dx) + Math.abs(dy) > 8) sideways = Math.abs(dx) > Math.abs(dy);
      if (!sideways) return;
      e.preventDefault();
      set(Math.max(0, Math.min(WIDTH + 12, from + way * dx)), false);
    };
    const end = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (!sideways) return;
      // The click that ends a slide must not tick the step or open its mail.
      const swallow = (click) => { click.stopPropagation(); click.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
      if (from + way * (e.clientX - down.clientX) > WIDTH / 2) show(); else shut();
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
  return wrap;
}

/**
 * Moving a job card up or down the queue. A finger drags the handle at the
 * card's top left (anywhere else a finger scrolls the page); a mouse can also
 * grab the card by any part that is not a control. The card follows the
 * pointer, a line shows where it will land, the page scrolls near its top and
 * bottom edge, and letting go saves the order (move -> PUT /api/projects/order).
 * The handle also takes the up and down arrow keys.
 */
function cardDrag(node, job, move) {
  const grip = node.querySelector('.jc-grip');
  const others = () => [...node.parentNode.querySelectorAll('.card.job')].filter((c) => c !== node);
  grip.addEventListener('keydown', (e) => {
    const cards = [...node.parentNode.querySelectorAll('.card.job')];
    const at = cards.indexOf(node);
    if (e.key === 'ArrowUp' && at > 0) { e.preventDefault(); move(job.id, cards[at - 1].dataset.id, job.id, 'before'); }
    if (e.key === 'ArrowDown' && at < cards.length - 1) { e.preventDefault(); move(job.id, cards[at + 1].dataset.id, job.id, 'after'); }
  });
  node.addEventListener('pointerdown', (down) => {
    if (down.button !== 0) return;
    const onGrip = down.target.closest('.jc-grip');
    // Away from the handle, only a mouse on a quiet part of the closed card's face starts a move.
    if (!onGrip && (down.pointerType !== 'mouse' || down.target.closest('a, button, select, input, .pick-over, .jc-body'))) return;
    let moving = false;
    let target = null; // { card, place }
    let frame = 0;
    let lastY = down.clientY;
    const startScroll = window.scrollY;
    const mark = (next) => {
      target?.card.classList.remove('drop-before', 'drop-after');
      target = next;
      target?.card.classList.add(`drop-${target.place}`);
    };
    const place = () => {
      node.style.transform = `translateY(${lastY - down.clientY + (window.scrollY - startScroll)}px)`;
      const cards = others();
      const below = cards.find((c) => { const r = c.getBoundingClientRect(); return lastY < r.top + r.height / 2; });
      mark(below ? { card: below, place: 'before' } : cards.length > 0 ? { card: cards[cards.length - 1], place: 'after' } : null);
    };
    // Near the top or bottom edge the page scrolls, so a card can travel further than one screen.
    const edge = () => {
      const step = lastY < 90 ? -10 : lastY > window.innerHeight - 110 ? 10 : 0;
      if (step !== 0) { window.scrollBy(0, step); place(); }
      frame = requestAnimationFrame(edge);
    };
    const onMove = (e) => {
      lastY = e.clientY;
      if (!moving) {
        if (Math.abs(e.clientY - down.clientY) < 6) return;
        moving = true;
        node.classList.add('dragging');
        document.body.classList.add('card-moving');
        frame = requestAnimationFrame(edge);
      }
      e.preventDefault();
      place();
    };
    const end = (e) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      cancelAnimationFrame(frame);
      if (!moving) return;
      node.classList.remove('dragging');
      document.body.classList.remove('card-moving');
      node.style.transform = '';
      const drop = target;
      mark(null);
      // The click that ends a mouse drag must not also press whatever lies under the pointer.
      // A finger drag may send no click at all, so the guard is lifted again straight away.
      const swallow = (click) => { click.stopPropagation(); click.preventDefault(); };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0);
      if (e.type === 'pointerup' && drop) move(job.id, drop.card.dataset.id, null, drop.place);
    };
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
}

/** The job's name on its card, for people who may edit jobs: a tap turns it into a box; Enter or leaving the box saves (PATCH /api/projects/:id), Escape gives up. */
function nameEdit(job, redraw) {
  const face = el('button', { type: 'button', class: 'name', 'aria-label': `Rename ${job.name}`, title: 'Rename', onclick: () => {
    const box = el('input', { class: 'name', value: job.name, maxlength: '120', 'aria-label': 'Job name' });
    let over = false;
    const save = async () => {
      if (over) return;
      over = true;
      const name = box.value.trim();
      if (name && name !== job.name) {
        try {
          job.name = (await api('PATCH', `/api/projects/${job.id}`, { name })).name;
        } catch (err) {
          toast(err.message);
        }
      }
      redraw();
    };
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') { over = true; redraw(); }
    });
    box.addEventListener('blur', save);
    // As wide as the words being typed, never the whole row.
    const fit = () => { box.style.width = `${Math.max(box.value.length, 4) + 1}ch`; };
    box.addEventListener('input', fit);
    fit();
    face.replaceWith(box);
    box.focus();
    box.select();
  } }, job.name);
  return face;
}

/**
 * The construction date on a card. For people who may edit jobs a tap opens
 * the date picker straight away and the new day is saved; the small cross
 * beside a date removes it, for a job that has no date yet (phone pickers do
 * not all offer a way to empty the box).
 */
function dateEdit(job, mayEdit, redraw, field = 'startDate', what = 'Construction date', removable = true) {
  // The same control edits the awarded day on the Job tab (field 'awardedOn').
  const face = el('span', { class: job[field] ? 'jc-date' : 'jc-date none' }, job[field] ? fullDay(job[field]) : 'No date');
  if (!mayEdit) return face;
  const save = async (value) => {
    if ((value || null) === (job[field] ?? null)) return;
    try {
      job[field] = (await api('PATCH', `/api/projects/${job.id}`, { [field]: value || null }))[field];
      if (!value) toast('Date removed');
    } catch (err) {
      toast(err.message);
    }
    redraw();
  };
  const pick = el('input', { type: 'date', value: job[field] ?? '', 'aria-label': `${what} of ${job.name}`, onchange: () => save(pick.value) });
  // Desktop browsers open the calendar only from its small icon unless asked.
  pick.addEventListener('click', () => { try { pick.showPicker?.(); } catch { /* already open, or not allowed: the field still works */ } });
  face.classList.add('pick-over');
  face.append(pick);
  // The Jobs list leaves the cross out (removable false) so its date column stays narrow; the job page keeps it.
  if (!job[field] || !removable) return face;
  return el('span', { class: 'jc-when' }, face, el('button', { type: 'button', class: 'jc-undate', 'aria-label': `Remove the ${field === 'startDate' ? 'date' : what.toLowerCase()} of ${job.name}`, title: 'Remove date', onclick: () => save(null) }, icon('x')));
}

const ORDER_LABELS = { paid: 'Paid', ordered: 'Ordered', in_transit: 'In-Transit', delivered: 'Delivered' };

/**
 * Where an ordered item stands, on a step that is an order or a delivery
 * (the server marks those "tracksOrder"). Shown in place of the e-mail icon.
 * Choosing Delivered also ticks the step; the server does that
 * (PATCH /api/tasks/:id { orderStatus }).
 */
function orderPick(job, t, mayEdit, redraw) {
  const text = ORDER_LABELS[t.orderStatus] ?? 'Not ordered';
  if (!mayEdit) return el('span', { class: `chip order ${t.orderStatus ?? 'none'}` }, text);
  const pick = el('select', { 'aria-label': `Order status of ${t.title}`, onchange: async () => {
    try {
      const saved = await api('PATCH', `/api/tasks/${t.id}`, { orderStatus: pick.value || null });
      if (saved.isDone !== t.isDone) job.doneCount += saved.isDone ? 1 : -1;
      Object.assign(t, saved);
    } catch (err) {
      toast(err.message);
    }
    redraw();
  } }, el('option', { value: '' }, 'Not ordered'), Object.entries(ORDER_LABELS).map(([value, label]) => el('option', { value, selected: value === t.orderStatus }, label)));
  return el('span', { class: `pill pick-over order ${t.orderStatus ?? 'none'}` }, el('span', {}, text), pick);
}

/**
 * Where an e-mail button goes (owner, 2026-12-17: "when clicked on the email, make it go to Mail within Tectura, not
 * external email"): Tectura's own new e-mail screen (#/mail/new?to=&subject=&body=, read by mailThreadScreen), sent
 * from the person's Gmail. Someone without the Mail section (crew: it needs projects.edit) keeps their own mail app.
 */
function mailHref(to, subject = '', body = '') {
  const may = session?.current?.permissions?.includes('projects.edit');
  const q = new URLSearchParams();
  if (to) q.set('to', to);
  if (subject) q.set('subject', subject);
  if (body) q.set('body', body);
  if (may) return `#/mail/new${q.toString() ? `?${q}` : ''}`;
  return `mailto:${encodeURIComponent(to || '')}?${q.toString().replace(/^to=[^&]*&?/, '').replace(/\+/g, '%20')}`;
}

/** A new e-mail about a job (and one step of it), addressed to the client's PM when the job has that address. */
function mailAbout(job, what, body = '') {
  // To the client's PM, or with none their project coordinator, or else the client.
  return mailHref(job.clientPmEmail || job.coordinatorEmail || job.clientEmail || '', what ? `${job.name} - ${what}` : job.name, body);
}

/**
 * What an opened job shows, loaded once per visit to the board (GET
 * /api/projects/:id, .../attachments and, for money people, .../payments).
 * Returns it when held; otherwise starts loading, says so in `into`, and
 * redraws when it arrives.
 */
function jobDetail(job, may, redraw, into) {
  const held = jobsView.detail.get(job.id);
  if (held) return held;
  into.append(el('span', { class: 'meta' }, 'Loading…'));
  Promise.all([
    api('GET', `/api/projects/${job.id}`),
    api('GET', `/api/projects/${job.id}/attachments`),
    may.money ? api('GET', `/api/projects/${job.id}/payments`) : [],
    may.money && may.wide && has('payments') ? jobMoneyBundle(job.id, may.moneyEdit) : null,
  ]).then(([full, files, payments, bundle]) => {
    jobsView.detail.set(job.id, { tasks: full.tasks, files, payments, full, bundle });
    redraw();
  }).catch((err) => into.replaceChildren(notice(err.message, 'error')));
  return null;
}

/**
 * What the job page's Money section (paymentsCard) reads, for the same section inside an opened job on Jobs > List
 * (owner, 2026-12-22: "This section needs to match the Jobs Money section on the job detail page"). The same calls as
 * jobScreen makes, so the two always agree; the data layer's GET cache shares them between the two screens.
 */
async function jobMoneyBundle(id, mayEdit) {
  const call = (path, module) => (has(module) ? api('GET', `/api/projects/${id}/${path}`) : null);
  const [money, milestones, receipts, invoices, documents, templates, books, jobRx, jobCost] = await Promise.all([
    call('money', 'payments'),
    api('GET', '/api/settings/milestones'),
    call('receipts', 'payments'),
    call('invoices', 'invoicing'),
    call('documents', 'documents'),
    mayEdit && has('documents') ? api('GET', '/api/templates') : [],
    api('GET', `/api/projects/${id}/quickbooks`).catch(() => null),
    api('GET', `/api/projects/${id}/receipt-items`).catch(() => ({ receipts: [], lines: [] })),
    // Costs so far, as the job page counts them (Money > Job costs), for the section's profit line.
    api('GET', '/api/reports/job-costs').then((r) => r.jobs.find((j) => j.id === id)?.costs.total ?? 0, () => 0),
  ]);
  return { money, milestones, receipts, invoices, documents, templates, booksReceived: books ? books.invoices.reduce((sum, i) => sum + i.totalCents - i.balanceCents, 0) : 0, jobRx, spentCents: jobCost };
}

/**
 * The inside of an opened job card: the bid amount, the payments (billed and
 * received ones, then only the next one; later ones behind a small arrow) and
 * the steps, each with its date, a working paperclip (see clipFor) and an
 * e-mail icon while open; change orders sit under their own heading.
 * Loaded once per job when its card is first opened (GET /api/projects/:id,
 * .../attachments and, for money people, .../payments).
 */
function jobBody(job, money, labels, may, redraw, estimate) {
  const body = el('div', { class: 'jc-body' });
  const held = jobDetail(job, may, redraw, body);
  if (!held) return body;
  const count = (field, id) => held.files.filter((f) => f[field] === id).length;
  // The paperclip on a line: a tap shows its files (open, add, slide to delete), or goes
  // straight to choosing one when there are none. Files are read again after a change.
  const clipCtx = {
    job,
    files: held.files,
    redraw,
    fail: (err) => toast(err.message),
    reload: async () => { held.files = await api('GET', `/api/projects/${job.id}/attachments`); redraw(); },
  };
  const withFiles = (row, filed) => (filed.list ? el('div', { class: 'jc-filed' }, row, filed.list) : row);
  const tick = (state, label, onclick) => el('button', { type: 'button', class: `jc-tick ${state}`, 'aria-label': label, title: label, disabled: !onclick, onclick }, state === 'on' && icon('check'));

  const openJob = iconButton('external', `Open ${job.name}`, { href: `#/jobs/${job.id}` });
  const contract = money?.contractAmountCents ?? null;
  if (may.money && (contract !== null || estimate || may.moneyEdit)) {
    body.append(el('div', { class: 'jc-bid' }, el('small', {}, 'Amount'), bidEdit(job, money, contract ?? estimate?.totalCents ?? null, may.moneyEdit)));
  }

  if (may.money && (held.payments.length > 0 || may.moneyEdit)) {
    // A payment line: its name, a short note and its amount. People who may change money click it to edit
    // the name and amount in place (payEdit) and slide it to delete; for others it leads to the job's screen.
    const line = (p, cls, note, extra = null) => {
      const filed = clipFor(clipCtx, 'payment', p.id, p.title, may.moneyEdit);
      const parts = [
        el('span', { class: `jc-tick ${p.receivedOn ? 'on' : p.billedOn ? 'bill' : ''}` }, p.receivedOn && icon('check')),
        el('span', { class: 't' }, cls === 'next' ? el('b', {}, p.title) : p.title, note && el('small', {}, note)),
        ...(may.moneyEdit || count('paymentId', p.id) > 0 ? filed.clip : []),
        el('span', { class: 'amt' }, dollars(p.amountCents)),
        extra,
      ];
      const rowClass = `jc-step ${cls === 'next' ? '' : cls}`.trim();
      if (!may.moneyEdit) return withFiles(el('div', { class: rowClass }, parts), filed);
      const row = el('div', { class: rowClass }, parts);
      editOnHold(row, () => row.replaceWith(payEdit(p, async (changes) => {
        if (!changes) return redraw();
        try {
          await api('PATCH', `/api/payments/${p.id}`, changes);
        } catch (err) {
          toast(err.message);
        }
        // The totals on the card's face follow the amount, so the screen is read again.
        jobsView.typing = null;
        route();
      })), { words: null });
      return withFiles(swipeToDelete(row, `Delete ${p.title}`, async () => {
        // Removing a line also removes the payments recorded on it, so it asks first.
        if (!confirm(`Remove the payment "${p.title}"?`)) return;
        try {
          await api('DELETE', `/api/payments/${p.id}`);
        } catch (err) {
          toast(err.message);
        }
        route();
      }), filed);
    };
    const stateOf = (p) => [p.isChangeOrder && 'Change order', p.receivedOn ? `Received ${day(p.receivedOn)}` : p.billedOn ? `Billed ${day(p.billedOn)}` : ''].filter(Boolean).join(' · ');
    const stateOnly = (p) => (p.receivedOn ? `Received ${day(p.receivedOn)}` : p.billedOn ? `Billed ${day(p.billedOn)}` : '');
    const billed = held.payments.filter((p) => (p.billedOn || p.receivedOn) && !p.isChangeOrder);
    // Change orders only add to the total and are not payments of the contract, so they get
    // their own heading. "Next" and "later" are for the contract's own payments, which come in order.
    const extras = held.payments.filter((p) => p.isChangeOrder);
    const [next, ...later] = held.payments.filter((p) => !p.billedOn && !p.receivedOn && !p.isChangeOrder);
    const showLater = jobsView.later.has(job.id);
    const laterToggle = later.length > 0 && el(
      'button',
      { type: 'button', class: 'jc-more', 'aria-expanded': String(showLater), onclick: () => { if (showLater) jobsView.later.delete(job.id); else jobsView.later.add(job.id); redraw(); } },
      icon(showLater ? 'chevUp' : 'chevDown'),
      showLater ? 'Hide later payments' : `${later.length} later ${later.length === 1 ? 'payment' : 'payments'}`,
    );
    // append() would print a missing part as the text "undefined" or "false", so those are dropped.
    body.append(...[
      // The heading row also carries the "later payments" toggle, so it takes no row of its own.
      (billed.length > 0 || next || may.moneyEdit) && el('div', { class: 'jc-labrow' }, el('small', { class: 'jc-lab' }, 'Payments'), laterToggle),
      ...billed.map((p) => line(p, '', stateOf(p))),
      next && el(
        'div',
        { class: 'jc-nextpay' },
        line(next, 'next', 'Not billed', iconButton('mail', `E-mail about ${next.title}`, { href: mailAbout(job, next.title) })),
        showLater && later.map((p) => line(p, 'later', '')),
      ),
    ].filter(Boolean));
    if (may.moneyEdit) {
      const fresh = paymentAdd(job);
      body.append(el('div', { class: 'jc-step jc-add' }, fresh.title, fresh.amount, fresh.button));
    }
    if (extras.length > 0) body.append(el('div', { class: 'jc-labrow' }, el('small', { class: 'jc-lab' }, 'Change orders')), ...extras.map((p) => line(p, '', stateOnly(p))));
  }

  const recount = () => recountSteps(job, held.tasks);
  const stepRow = (t) => {
    const filed = clipFor(clipCtx, 'task', t.id, t.title, may.edit);
    const row = el(
      'div',
      { class: 'jc-step' },
      tick(t.isDone ? 'on' : '', t.isDone ? `${t.title}: done` : `Mark ${t.title} done`, may.edit && (async () => {
        try {
          await api('PATCH', `/api/tasks/${t.id}`, { isDone: !t.isDone });
          t.isDone = !t.isDone;
          job.doneCount += t.isDone ? 1 : -1;
        } catch (err) {
          toast(err.message);
        }
        redraw();
      })),
      el('span', { class: t.isDone ? 't done' : 't' }, t.title, t.dueDate && el('small', {}, t.dueTime ? `${day(t.dueDate)} · ${clock(t.dueTime)}` : day(t.dueDate))),
      ...(may.edit || count('taskId', t.id) > 0 ? filed.clip : []),
      t.tracksOrder ? orderPick(job, t, may.edit, redraw) : !t.isDone && iconButton('mail', `E-mail about ${t.title}`, { href: mailAbout(job, t.title) }),
    );
    if (!may.edit) return withFiles(row, filed);
    // Clicking the step's words turns it into boxes for its name and day (see stepEdit).
    editOnHold(row, () => row.replaceWith(stepEdit(t, async (changes) => {
      if (changes) {
        try {
          Object.assign(t, await api('PATCH', `/api/tasks/${t.id}`, changes));
          recount();
        } catch (err) {
          toast(err.message);
        }
      }
      redraw();
    })));
    // Swiping the step to the right uncovers its delete button (see swipeToDelete).
    return withFiles(swipeToDelete(row, `Delete ${t.title}`, async () => {
      try {
        await api('DELETE', `/api/tasks/${t.id}`);
        held.tasks.splice(held.tasks.indexOf(t), 1);
        recount();
        toast(`Deleted ${t.title}`);
      } catch (err) {
        toast(err.message);
      }
      redraw();
    }), filed);
  };
  if (held.tasks.length > 0 || may.edit) {
    // The way into the job's full screen sits on the Steps heading row.
    body.append(el('div', { class: 'jc-labrow' }, el('small', { class: 'jc-lab' }, 'Steps'), openJob), ...held.tasks.map(stepRow));
  }
  if (may.edit) {
    // A new step is typed straight into the list: Enter or the plus adds it (POST /api/projects/:id/tasks).
    const box = el('input', { 'aria-label': `New step for ${job.name}`, placeholder: 'Add a step', maxlength: '200', enterkeyhint: 'done' });
    const add = async () => {
      const title = box.value.trim();
      if (!title) return box.focus();
      try {
        held.tasks.push(await api('POST', `/api/projects/${job.id}/tasks`, { title }));
        recount();
        // The list is drawn again, so the next step can be typed without tapping the box again.
        jobsView.typing = job.id;
      } catch (err) {
        toast(err.message);
      }
      redraw();
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    body.append(el('div', { class: 'jc-step jc-add' }, box, iconButton('plus', `Add step to ${job.name}`, { onclick: add })));
    if (jobsView.typing === job.id) {
      jobsView.typing = null;
      setTimeout(() => box.focus(), 0);
    }
  }

  // With no Steps heading to carry it, the way into the job's full screen gets a row of its own.
  if (!openJob.parentNode) body.append(el('div', { class: 'jc-end' }, el('span', { class: 'spacer' }), openJob));
  return body;
}

/**
 * The board on a computer: one status as a grid like a spreadsheet, a row per
 * job (jobsTable), the same facts as the phone card in columns. The arrow
 * opens the job's bid amount, payments and steps under its row; the handle on
 * the left drags the job up or down the queue (PUT /api/projects/order).
 * Money columns are drawn only for people with financials.view.
 * @param ctx { moneyByJob, estimateByJob, labels, may, redraw, move(id, beforeId) }
 */
function jobsTable(title, list, ctx) {
  const { labels, may, redraw } = ctx;
  // A job dragged here from another status section takes this section's status (and the place it was dropped).
  const takes = (id) => ctx.setStatus && ctx.groupId !== undefined && ctx.jobs.find((j) => j.id === id && (j.groupId ?? '') !== ctx.groupId);
  const takeDrop = async (id, beforeId) => {
    const job = takes(id);
    if (!job) return false;
    if (await ctx.setStatus(job, ctx.groupId) && beforeId && ctx.move) await ctx.move(id, beforeId, null, 'before');
    return true;
  };
  // A status cell filled with the label's own colour; people who may change it get the picker over the cell.
  const filled = (job, name, kind, currentId, save) => {
    const current = labelById(labels, currentId);
    const cell = el('td', { class: 'fill', title: `${name}: ${current?.label ?? 'not set'}` }, el('span', {}, current?.label ?? '—'));
    if (current && PHASE_COLOR.test(current.color ?? '')) cell.style.background = `${current.color}40`;
    const options = ofKind(labels, kind);
    if (!save || options.length === 0) return cell;
    const pick = el(
      'select',
      {
        'aria-label': `${name} of ${job.name}`,
        onchange: async () => {
          try {
            await save(pick.value || null);
            toast(`${name}: ${labelById(labels, pick.value)?.label ?? 'not set'}`);
          } catch (err) {
            toast(err.message);
          }
          redraw();
        },
      },
      el('option', { value: '' }, 'Not set'),
      byLabel(options).map((o) => el('option', { value: o.id, selected: o.id === currentId }, o.label)),
    );
    cell.classList.add('pick-over');
    cell.append(pick);
    return cell;
  };
  // Whole dollars in the grid's payment column, where width is short; the opened job shows cents.
  const whole = (cents) => dollars(Math.round(cents / 100) * 100).replace(/\.00$/, '');
  // Cells across a row: the grip, the job and the icons, plus each optional column that is switched on (Payment only for people who see money).
  const col = (key) => showsColumn(key) && (key !== 'payment' || may.money);
  const columns = 2 + JOB_COLUMNS.filter(([key]) => col(key)).length;
  const rows = list.flatMap((job) => {
    const money = ctx.moneyByJob.get(job.id);
    const estimate = ctx.estimateByJob.get(job.id);
    const contract = money?.contractAmountCents ?? null;
    const opened = jobsView.open.has(job.id);
    const late = job.nextDue && job.nextDue < today();
    const saveJob = (field) => async (value) => { await api('PATCH', `/api/projects/${job.id}`, { [field]: value }); job[field] = value; };
    const lines = money?.payments ?? [];
    const payLabel = payState(money);
    const payCell = may.money && el(
      'td',
      { class: 'pay-cell' },
      (contract !== null || lines.length > 0) && el('span', { class: 'jc-track', 'aria-hidden': 'true' }, lines.length > 0
        ? lines.map((l) => { const seg = el('i', { class: l.received ? 'on' : l.billed ? 'bill' : '' }); seg.style.flexGrow = String(Math.max(l.amountCents, 1)); return seg; })
        : el('i', {})),
      // Billed jobs also say how much is out ("Billed $2,580"), the figure the owner checks against invoices sent.
      el('small', {}, payLabel && el('b', { class: `pay-${payLabel.tone}` }, payLabel.tone === 'billed' ? `Billed ${whole(money.waitingCents)}` : payLabel.word), payLabel && contract !== null && ' · ', contract !== null ? `${whole(money.receivedCents)} of ${whole(contract)}` : estimate ? `Bid ${whole(estimate.totalCents)}` : !payLabel && '—'),
    );
    const row = el(
      'tr',
      {
        class: opened ? 'open' : '',
        ondragover: (e) => { if (jobsView.dragging && jobsView.dragging !== job.id) e.preventDefault(); },
        ondrop: async (e) => {
          e.preventDefault(); e.stopPropagation();
          const id = jobsView.dragging;
          if (!id) return;
          if (!(await takeDrop(id, job.id))) ctx.move?.(id, job.id);
        },
      },
      // Without ctx.move (archived jobs, or no right to edit) the handle only drags a job to another status.
      el('td', { class: 'grip' }, may.edit && el('button', {
        type: 'button', class: 'jb-grip', draggable: 'true', 'aria-label': ctx.move ? `Move ${job.name}. Drag, or press the up or down arrow key.` : `Drag ${job.name} to another status`, title: ctx.move ? 'Drag to move' : 'Drag to another status',
        ondragstart: (e) => { jobsView.dragging = job.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', job.name); },
        ondragend: () => { jobsView.dragging = null; },
        onkeydown: (e) => {
          if (!ctx.move) return;
          const at = list.indexOf(job);
          if (e.key === 'ArrowUp' && at > 0) { e.preventDefault(); ctx.move(job.id, list[at - 1].id, job.id); }
          if (e.key === 'ArrowDown' && at < list.length - 1) { e.preventDefault(); ctx.move(list[at + 1].id, job.id, job.id); }
        },
      }, icon('grip'))),
      el('td', { class: 'job-cell' }, el('span', {},
        iconButton(opened ? 'chevUp' : 'chevDown', opened ? `Close ${job.name}` : `Open ${job.name}`, { 'aria-expanded': String(opened), onclick: () => { if (opened) jobsView.open.delete(job.id); else jobsView.open.add(job.id); redraw(); } }),
        el('a', { class: 'name', href: `#/jobs/${job.id}` }, job.name),
        job.taskCount > 0 && el('span', { class: 'cnt' }, `${job.doneCount} of ${job.taskCount}`))),
      // The construction date opens its picker straight from the list for people who may edit jobs (owner, 2026-12-12),
      // the same control as on the cards (dateEdit); others see the day.
      col('date') && el('td', { class: 'jl-date' }, may.edit ? dateEdit(job, true, redraw, 'startDate', 'Construction date', false) : job.startDate ? el('b', {}, fullDay(job.startDate)) : el('span', { class: 'dash' }, '—')),
      // Every client has either a PM or a project coordinator: with no PM, the coordinator's name is shown (the column
      // is headed PM / PC, so no tag is needed).
      col('pm') && el('td', {}, job.clientPm || job.coordinatorName || el('span', { class: 'dash' }, '—')),
      // The city alone: the state is on the job's own screen and only widened this column.
      col('city') && el('td', {}, job.city || el('span', { class: 'dash' }, '—')),
      col('signature') && filled(job, 'Signature', 'signature', job.signatureStatusId, may.edit && saveJob('signatureStatusId')),
      col('payment') && payCell,
      col('phase') && filled(job, 'Phase', 'phase', job.phaseId, may.edit && saveJob('phaseId')),
      col('next') && el('td', { class: late ? 'next late' : 'next' }, job.nextDue ? `${late ? 'Late · ' : ''}${job.nextTitle}` : el('span', { class: 'dash' }, '—')),
      el('td', { class: 'acts' }, el('span', {}, iconButton('mail', `E-mail about ${job.name}`, { href: mailAbout(job) }), iconButton('external', `Open ${job.name}`, { href: `#/jobs/${job.id}` }))),
    );
    if (!opened) return [row];
    return [row, el('tr', { class: 'sub' }, el('td', { colspan: String(columns + 1) }, jobGrid(job, money, may, redraw, estimate)))];
  });
  // A cell cut short with "…" shows its whole text on hover: the tooltip is set the first time the pointer is over
  // it, and only where the text does not fit (never wrapped, owner 2026-12-09).
  const folded = isFolded(title);
  const fullOnHover = (e) => {
    for (let node = e.target; node && node.tagName !== 'TR'; node = node.parentElement) {
      if (node.scrollWidth > node.clientWidth + 1) { if (!node.title) node.title = node.textContent.replace(/\s+/g, ' ').trim(); return; }
    }
  };
  const table = el(
    'section',
    {
      class: `jb-panel${folded ? ' folded' : ''}`, 'aria-label': title, onmouseover: fullOnHover, oncolresize: () => fitJobsTable(table),
      // Dropped on the section itself (its heading, or a folded section): the job joins it at the end.
      ondragover: (e) => { if (takes(jobsView.dragging)) { e.preventDefault(); table.classList.add('over'); } },
      ondragleave: (e) => { if (!table.contains(e.relatedTarget)) table.classList.remove('over'); },
      ondrop: async (e) => { table.classList.remove('over'); if (!takes(jobsView.dragging)) return; e.preventDefault(); await takeDrop(jobsView.dragging, null); },
    },
    // A quick tap anywhere on the heading bar folds the section to the heading alone, and opens it again (remembered
    // on this device); only the column chooser on the right keeps its own action. The arrow button stays the
    // keyboard's way in.
    el('h2', { class: 'jb-title', onclick: (e) => { if (e.target.closest('.jb-cols')) return; setFolded(title, !folded); redraw(); } },
      el('button', { type: 'button', class: 'fold-btn', 'aria-expanded': String(!folded) },
        icon(folded ? 'chevRight' : 'chevDown'), el('span', {}, title), el('span', { class: 'count' }, `${list.length} ${list.length === 1 ? 'job' : 'jobs'}`)),
      el('span', { class: 'spacer' }), !folded && iconButton('filter', 'Choose columns', { class: 'jb-cols', onclick: () => columnsSheet(redraw) })),
    !folded && el(
      'table',
      { class: 'jb' },
      el('thead', {}, el('tr', {}, el('th', { class: 'grip' }), sizedHead(title, 'job', 'Job', 'left'), JOB_COLUMNS.filter(([key]) => col(key)).map(([key, words]) => sizedHead(title, key, words)), el('th', { class: 'acts' }))),
      el('tbody', {}, rows),
    ),
  );
  // Fit again whenever the card changes width (window resized, menu shown); the first call comes once it is on screen.
  new ResizeObserver(() => fitJobsTable(table)).observe(table);
  return table;
}

/**
 * Never wrapped: lays the jobs table out by its content and, only if that is wider than its card, trims the widest
 * columns first, down to one common cap, so short values (dates, cities, dashes) stay whole and only long text ends
 * in "…" rather than wrapping. The drag handle and icon columns keep their width. A column width the person dragged
 * counts as that column's content width.
 */
function fitJobsTable(panel) {
  const table = panel.querySelector(':scope > table.jb');
  const ths = table ? [...table.tHead.rows[0].cells] : [];
  if (!ths.length || !panel.clientWidth) return;
  table.style.setProperty('table-layout', 'auto');
  for (const th of ths) if (th.dataset.col) th.style.width = th.dataset.userWidth ? `${th.dataset.userWidth}px` : '';
  const room = panel.clientWidth;
  if (table.offsetWidth <= room + 1) return;
  const natural = ths.map((th) => th.getBoundingClientRect().width);
  const stays = ths.map((th) => !th.dataset.col);
  const kept = natural.reduce((s, w, i) => s + (stays[i] ? w : 0), 0);
  // The cap: the largest value such that every column at min(its width, weight x cap) fits the room left. The job
  // name weighs most, so it stays readable longest; the date and the next step a little more than the rest.
  const WEIGHT = { job: 2.2, next: 1.3, pm: 1.2, date: 1.15 };
  const weight = ths.map((th) => WEIGHT[th.dataset.col] ?? 1);
  const fill = (cap) => natural.reduce((s, w, i) => s + (stays[i] ? 0 : Math.min(w, weight[i] * cap)), 0);
  let lo = 30;
  let hi = Math.max(...natural);
  for (let k = 0; k < 30; k += 1) { const mid = (lo + hi) / 2; if (fill(mid) <= room - kept) lo = mid; else hi = mid; }
  ths.forEach((th, i) => { th.style.width = `${Math.floor(stays[i] ? natural[i] : Math.min(natural[i], weight[i] * lo))}px`; });
  table.style.setProperty('table-layout', 'fixed');
}

// --- Column widths on the computer's jobs tables -------------------------------------
// Each status section's table keeps its own column widths, dragged from the edge of a column heading (or set with
// the arrow keys on that edge), remembered on this device by section name. Double-clicking an edge forgets that
// column's width. The table stays as wide as its card and the columns without a width share what is left.
// Widths are set through the style object: the live site allows no style attributes.
// Status sections folded to their heading on the Jobs screen, by section name, remembered on this device.
const FOLD_KEY = 'tectura.foldedSections';
const foldedNames = () => { try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) || '[]')); } catch { return new Set(); } };
const isFolded = (name) => foldedNames().has(name);
function setFolded(name, on) {
  const all = foldedNames();
  if (on) all.add(name); else all.delete(name);
  localStorage.setItem(FOLD_KEY, JSON.stringify([...all]));
}
const COLW_KEY = 'tectura.colWidths';
const colWidths = (section) => { try { return JSON.parse(localStorage.getItem(COLW_KEY) || '{}')[section] ?? {}; } catch { return {}; } };
function saveColWidth(section, key, px) {
  let all = {};
  try { all = JSON.parse(localStorage.getItem(COLW_KEY) || '{}'); } catch { /* starts empty */ }
  const mine = { ...(all[section] ?? {}) };
  if (px === null) delete mine[key]; else mine[key] = Math.round(px);
  all[section] = mine;
  localStorage.setItem(COLW_KEY, JSON.stringify(all));
}
/** A column heading with a drag handle on its right edge. */
function sizedHead(section, key, words, cls = '') {
  const th = el('th', { class: `${cls} sizable`.trim(), 'data-col': key }, el('span', { class: 'th-words' }, words));
  const width = colWidths(section)[key];
  if (width) { th.style.width = `${width}px`; th.dataset.userWidth = String(width); }
  // After a drag, the table fits itself to its card again (fitJobsTable).
  const refit = () => th.dispatchEvent(new Event('colresize', { bubbles: true }));
  const set = (px) => { const w = Math.max(60, Math.min(800, px)); th.style.width = `${w}px`; th.dataset.userWidth = String(w); return w; };
  const handle = el('span', {
    class: 'col-resize', role: 'separator', tabindex: '0', 'aria-orientation': 'vertical', 'aria-label': `Width of ${words} in ${section}`, title: 'Drag to change the width; double-click to reset',
    onpointerdown: (e) => {
      e.preventDefault(); e.stopPropagation();
      // Only the dragged column gets a width; the table keeps the full width and the other columns share the rest,
      // so nothing is pushed out of sight.
      const from = e.clientX; const start = th.getBoundingClientRect().width;
      handle.setPointerCapture(e.pointerId);
      const move = (m) => set(start + m.clientX - from);
      const up = (u) => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); saveColWidth(section, key, set(start + u.clientX - from)); refit(); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    },
    ondblclick: (e) => { e.stopPropagation(); th.style.width = ''; delete th.dataset.userWidth; saveColWidth(section, key, null); refit(); },
    onkeydown: (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      saveColWidth(section, key, set(th.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 16 : -16)));
      refit();
    },
  });
  th.append(handle);
  return th;
}

/**
 * An opened job in the computer board: the same content as the phone card's
 * inside (bid amount; billed and received payments, then only the next one,
 * later ones behind the arrow; steps), laid out as a grid.
 */
function jobGrid(job, money, may, redraw, estimate) {
  const box = el('div', { class: 'jb-inner' });
  const held = jobDetail(job, may, redraw, box);
  if (!held) return box;
  const count = (field, id) => held.files.filter((f) => f[field] === id).length;
  const clips = (n) => n > 0 && el('span', { class: 'jc-clip', title: `${n} ${n === 1 ? 'file' : 'files'}` }, icon('clip'), String(n));
  const rows = [];
  const contract = money?.contractAmountCents ?? null;
  // Money people on a computer get the job page's own Money section here (jobMoneyBundle); the table below then
  // holds the steps only. Without the bundle (Payments module off) the older amount and payment rows stay.
  const b = held.bundle;
  if (b?.money) {
    const again = () => { jobsView.detail.delete(job.id); redraw(); };
    box.append(el('div', { class: 'jb-money' }, paymentsCard({ ...held.full, ...job }, b.money, held.payments, may.moneyEdit, again, held.files, b.milestones, b.receipts, b.invoices, b.booksReceived, b.jobRx,
      { documents: b.documents ?? [], spentCents: b.spentCents, docTemplates: (b.templates ?? []).filter((t) => t.kind === 'document') })));
  }
  if (!b?.money && may.money && (contract !== null || estimate || may.moneyEdit)) rows.push(el('tr', {}, el('td', {}), el('td', {}, el('b', {}, 'Amount')), el('td', {}), el('td', {}), el('td', { class: 'num big' }, bidEdit(job, money, contract ?? estimate?.totalCents ?? null, may.moneyEdit)), el('td', {}), el('td', {})));
  if (may.money && !b?.money) {
    const billed = held.payments.filter((p) => p.billedOn || p.receivedOn || p.isChangeOrder);
    // Change orders only add to the total, so they are not queued as next or later (same rule as the card).
    const [next, ...later] = held.payments.filter((p) => !p.billedOn && !p.receivedOn && !p.isChangeOrder);
    const showLater = jobsView.later.has(job.id);
    const plain = (p, cls) => el(
      'tr',
      { class: cls },
      el('td', {}, el('span', { class: `jc-tick ${p.receivedOn ? 'on' : p.billedOn ? 'bill' : ''}` }, p.receivedOn && icon('check'))),
      el('td', {}, may.moneyEdit ? (cls === 'nextpay' ? el('b', {}, p.title) : p.title) : el('a', { href: `#/jobs/${job.id}` }, cls === 'nextpay' ? el('b', {}, p.title) : p.title)),
      el('td', {}, p.receivedOn ? day(p.receivedOn) : p.billedOn ? day(p.billedOn) : ''),
      el('td', {}, p.receivedOn ? el('span', { class: 'tag ok' }, 'Received') : p.billedOn ? el('span', { class: 'tag wait' }, 'Billed') : p.isChangeOrder ? el('span', { class: 'tag' }, 'Change order') : cls === 'nextpay' && el('span', { class: 'tag no' }, 'Not billed yet')),
      el('td', { class: 'num' }, dollars(p.amountCents)),
      el('td', {}, clips(count('paymentId', p.id))),
      el('td', { class: 'acts' }, cls === 'nextpay' && iconButton('mail', `E-mail about ${p.title}`, { href: mailAbout(job, p.title) })),
    );
    // Whoever may change money clicks a payment row to edit its name and amount
    // (PATCH /api/payments/:id) and slides it to delete; others get a link to the job.
    const line = (p, cls) => {
      const tr = plain(p, cls);
      if (!may.moneyEdit) return tr;
      gridEdit(tr, () => payEdit(p, async (changes) => {
        if (!changes) return redraw();
        try {
          await api('PATCH', `/api/payments/${p.id}`, changes);
        } catch (err) {
          toast(err.message);
        }
        // The totals follow the amount, so the screen is read again.
        jobsView.typing = null;
        route();
      }));
      return swipeRow(true, `Delete ${p.title}`, async () => {
        // Removing a line also removes the payments recorded on it, so it asks first.
        if (!confirm(`Remove the payment "${p.title}"?`)) return;
        try {
          await api('DELETE', `/api/payments/${p.id}`);
        } catch (err) {
          toast(err.message);
        }
        route();
      }, tr);
    };
    rows.push(...billed.map((p) => line(p, '')));
    if (next) rows.push(line(next, 'nextpay'));
    if (later.length > 0) {
      rows.push(el('tr', {}, el('td', {}), el('td', { colspan: '6' }, el('button', { type: 'button', class: 'jc-more', 'aria-expanded': String(showLater), onclick: () => { if (showLater) jobsView.later.delete(job.id); else jobsView.later.add(job.id); redraw(); } }, icon(showLater ? 'chevUp' : 'chevDown'), showLater ? 'Hide later payments' : `${later.length} later ${later.length === 1 ? 'payment' : 'payments'}`))));
      if (showLater) rows.push(...later.map((p) => line(p, 'later')));
    }
    if (may.moneyEdit) {
      const fresh = paymentAdd(job);
      rows.push(el('tr', { class: 'add' }, el('td', {}), el('td', { colspan: '3' }, fresh.title), el('td', { class: 'num' }, fresh.amount), el('td', {}), el('td', { class: 'acts' }, el('span', {}, fresh.button))));
    }
  }
  // A click on a step row opens its name and day as boxes (PATCH /api/tasks/:id).
  const stepRow = (t, tr) => (may.edit ? gridEdit(tr, () => stepEdit(t, async (changes) => {
    if (changes) {
      try {
        Object.assign(t, await api('PATCH', `/api/tasks/${t.id}`, changes));
        recountSteps(job, held.tasks);
      } catch (err) {
        toast(err.message);
      }
    }
    redraw();
  })) : tr);
  rows.push(...held.tasks.map((t) => swipeRow(may.edit, `Delete ${t.title}`, async () => {
    try {
      await api('DELETE', `/api/tasks/${t.id}`);
      held.tasks.splice(held.tasks.indexOf(t), 1);
      recountSteps(job, held.tasks);
      toast(`Deleted ${t.title}`);
    } catch (err) {
      toast(err.message);
    }
    redraw();
  }, stepRow(t, el(
    'tr',
    {},
    el('td', {}, el('button', {
      type: 'button', class: `jc-tick ${t.isDone ? 'on' : ''}`, disabled: !may.edit, 'aria-label': t.isDone ? `${t.title}: done` : `Mark ${t.title} done`, title: t.isDone ? 'Done' : 'Mark done',
      onclick: async () => {
        try {
          await api('PATCH', `/api/tasks/${t.id}`, { isDone: !t.isDone });
          t.isDone = !t.isDone;
          job.doneCount += t.isDone ? 1 : -1;
        } catch (err) {
          toast(err.message);
        }
        redraw();
      },
    }, t.isDone && icon('check'))),
    el('td', { class: t.isDone ? 'done' : '' }, t.title),
    el('td', {}, t.dueDate ? (t.dueTime ? `${day(t.dueDate)} · ${clock(t.dueTime)}` : day(t.dueDate)) : ''),
    el('td', {}),
    el('td', {}),
    el('td', {}, clips(count('taskId', t.id))),
    el('td', { class: 'acts' }, el(
      'span',
      {},
      t.tracksOrder ? orderPick(job, t, may.edit, redraw) : !t.isDone && iconButton('mail', `E-mail about ${t.title}`, { href: mailAbout(job, t.title) }),
    )),
  )))));
  if (may.edit) {
    // The last row adds a step, in the same columns as the steps above it: its name, its date and its files.
    // Enter or the plus saves it (POST /api/projects/:id/tasks, then each file to /api/projects/:id/attachments).
    const input = el('input', { 'aria-label': `New step for ${job.name}`, placeholder: 'Add a step', maxlength: '200' });
    const when = el('input', { type: 'date', 'aria-label': `Date of the new step for ${job.name}` });
    const picked = el('span', { class: 'jc-clip', hidden: true });
    const filePick = el('input', { type: 'file', multiple: true, hidden: true, accept: 'image/*,application/pdf', 'aria-label': `Files for the new step for ${job.name}`, onchange: () => {
      picked.hidden = filePick.files.length === 0;
      picked.replaceChildren(icon('clip'), String(filePick.files.length));
    } });
    const add = async () => {
      const title = input.value.trim();
      if (!title) return input.focus();
      try {
        const task = await api('POST', `/api/projects/${job.id}/tasks`, { title, dueDate: when.value || null, dueTime: null });
        held.tasks.push(task);
        recountSteps(job, held.tasks);
        jobsView.typing = job.id;
        // The step is saved first; a file that will not attach is said so and the rest carry on.
        for (const file of [...filePick.files].slice(0, 10)) {
          try {
            await api('POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'task', ownerId: task.id, fileName: file.name, fileBase64: await fileBase64(file) });
            held.files.push({ taskId: task.id });
          } catch (err) {
            toast(`${file.name}: ${err.message}`);
          }
        }
      } catch (err) {
        toast(err.message);
      }
      redraw();
    };
    for (const box of [input, when]) box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
    rows.push(el(
      'tr',
      { class: 'add' },
      el('td', {}),
      el('td', {}, input),
      el('td', {}, when),
      el('td', {}),
      el('td', {}),
      el('td', {}, el('span', { class: 'add-files' }, iconButton('clip', `Attach files to the new step for ${job.name}`, { onclick: () => filePick.click() }), picked, filePick)),
      el('td', { class: 'acts' }, el('span', {}, iconButton('plus', `Add step to ${job.name}`, { onclick: add }))),
    ));
    if (jobsView.typing === job.id) {
      jobsView.typing = null;
      setTimeout(() => input.focus(), 0);
    }
  }
  box.append(el('table', { class: 'jb' }, el('thead', {}, el('tr', {}, el('th', {}), el('th', { class: 'left' }, 'Step'), el('th', { class: 'left' }, 'Date'), el('th', { class: 'left' }, may.money && !b?.money ? 'Payment' : ''), el('th', { class: 'right' }, may.money && !b?.money ? 'Amount' : ''), el('th', { class: 'left' }, 'Files'), el('th', {}))), el('tbody', {}, rows)));
  return box;
}

/** Jobs by construction date (startDate), latest first; undated jobs last, keeping their order (the sort is stable). The Jobs list, table and board use it. */
function byConstructionDate(jobs) {
  return [...jobs].sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''));
}

/**
 * One status's jobs in the order that status reads best (owner, 2026-12-24): a queue ("Queued Up!") lists the next job
 * first, soonest start date on top, undated last; every other status (Construction, Active, Completed…) keeps latest on
 * top. A status counts as a queue by its name, since statuses are the company's own words in Settings.
 */
function inStatusOrder(label, jobs) {
  if (!/queue/i.test(label ?? '')) return jobs;
  return [...jobs].sort((a, b) => (!a.startDate) - (!b.startDate) || (a.startDate ?? '').localeCompare(b.startDate ?? ''));
}

// calendar: opened from the menu's Calendar (#/calendar). The Calendar view is shown whatever view was last used on
// Jobs, the header and menu say Calendar, and choosing List or Board goes back to Jobs on that view.
async function jobsScreen(me, message, { calendar = false } = {}) {
  jobsView.view = calendar ? 'calendar' : localStorage.getItem('tectura.jobsView') || 'list';
  const canEdit = me.current.permissions.includes('projects.edit');
  const may = { edit: canEdit, money: me.current.permissions.includes('financials.view') && has('payments'), moneyEdit: me.current.permissions.includes('financials.edit') };
  // What opened cards loaded is asked for again each time the board is opened, so it is never stale.
  jobsView.detail.clear();
  const [jobs, labels, moneyRows, estimateRows, toReview] = await Promise.all([
    api('GET', `/api/projects${jobsView.archived ? '?archived=1' : ''}`),
    api('GET', '/api/settings/statuses'),
    me.current.permissions.includes('financials.view') && has('payments') ? api('GET', '/api/project-money') : [],
    // A bid has no contract yet, so its card shows the estimate instead (owners only: it is money).
    me.current.permissions.includes('financials.view') ? api('GET', '/api/estimates') : [],
    // Receipts crew sent in that nobody has looked over yet (people who see money only).
    me.current.permissions.includes('financials.view') ? api('GET', '/api/supplier-receipts/review').catch(() => []) : [],
  ]);
  // Receipts from this screen: anyone on a job may photograph one; it is read and put on the job it names.
  const rx = receiptsFromJobs(jobs, me, () => route());
  const reviewChip = toReview.length > 0 && el('button', { type: 'button', class: 'review-chip', onclick: () => reviewSheet(toReview, may.moneyEdit, () => { reviewChip.firstChild.textContent = `${toReview.length} to review`; if (toReview.length === 0) reviewChip.remove(); }) }, el('span', {}, `${toReview.length} to review`));
  const boardGroups = ofKind(labels, 'group');
  const moneyByJob = new Map(moneyRows.map((m) => [m.projectId, m]));
  const estimateByJob = new Map(estimateRows.map((e) => [e.projectId, e]));
  const needsLook = (job) => attention(job).length > 0;
  const inGroup = (job) => boardGroups.some((g) => g.id === job.groupId);
  // Statuses that mean the job is over: marked closed in Settings, or named so.
  const finished = new Set(boardGroups.filter((g) => g.isClosed || /^(complete|completed|done|closed|cancel+ed|lost)$/i.test(g.label.trim())).map((g) => g.id));
  const board = el('div', { class: 'groups' });
  // The grid needs room for its columns; below this width the board is cards.
  const wide = window.matchMedia('(min-width: 1100px)');
  // The computer list's opened job shows the job page's Money section (jobGrid); phone cards keep their short list.
  may.wide = wide.matches;
  /**
   * Gives a job another status (PATCH /api/projects/:id groupId): a job dropped on another status's column (Board) or
   * section (List), or picked from its status chip. Shown at once; put back if the server refuses.
   */
  const setStatus = async (job, groupId) => {
    if ((job.groupId ?? '') === (groupId ?? '')) return false;
    const before = job.groupId;
    job.groupId = groupId || null;
    draw();
    try {
      await api('PATCH', `/api/projects/${job.id}`, { groupId: groupId || null });
      toast(`${job.name}: ${labelById(labels, groupId)?.label ?? 'No status'}`);
      return true;
    } catch (err) {
      job.groupId = before;
      draw();
      toast(err.message);
      return false;
    }
  };
  // The statuses behind a filter icon in the search box (a row of chips slid sideways on a phone). The box's
  // placeholder says which one is showing and how many. Archived jobs are a separate list from the server, so
  // choosing it loads the screen again; a status only redraws.
  const filterSlot = el('span', { class: 'filter-slot' });
  const pickFilter = (key) => {
    const wantArchived = key === 'archived';
    if (!wantArchived) jobsView.filter = key;
    jobsView.query = '';
    if (wantArchived !== jobsView.archived) {
      jobsView.archived = wantArchived;
      return go('#/jobs');
    }
    search.value = '';
    draw();
  };
  // List, Board or Calendar: the same jobs, the same chips and search.
  const views = [['list', 'List'], ['board', 'Board'], ['calendar', 'Calendar']];
  if (!views.some(([k]) => k === jobsView.view)) jobsView.view = 'list';
  const viewRow = el('div', { class: 'jb-views', role: 'group', 'aria-label': 'View' }, views.map(([key, label]) => el('button', {
    type: 'button',
    'aria-pressed': String(jobsView.view === key),
    onclick: (e) => {
      jobsView.view = key;
      localStorage.setItem('tectura.jobsView', key);
      if (calendar && key !== 'calendar') return go('#/jobs');
      viewRow.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === e.currentTarget)));
      draw();
    },
  }, label)));

  // The company's statuses are the chips, plus "Needs attention" for anything
  // late. One status shows at a time; a search looks through every group.
  // List, board and calendar all draw from the jobs chosen here.
  const draw = () => {
    const q = jobsView.query.trim().toLowerCase();
    // Always by start date, latest on top, undated last (owner, 2026-12-24: replaces the hand-sorted queue and its
    // drag handles and the one-off Sort by construction date).
    const found = byConstructionDate(jobs).filter((j) => !q || [j.name, j.jobNumber, j.clientName, j.address, j.city, j.clientPm, j.coordinatorName ?? ''].some((v) => (v ?? '').toLowerCase().includes(q)));
    const loose = found.filter((j) => !inGroup(j));
    // "Mine": the active jobs this person is on the crew of, offered once they are on any.
    const anyMine = found.some((j) => j.mine);
    const keys = ['active', ...(anyMine ? ['mine'] : []), ...boardGroups.map((g) => g.id), ...(loose.length ? ['none'] : []), 'attention'];
    // The board opens on "Active": every job still being worked on. A finished
    // or cancelled job stays under its own status (and archived ones under
    // Archived), so the first screen is the work in hand.
    if (!keys.includes(jobsView.filter)) jobsView.filter = 'active';
    const matches = (key) => (j) => (key === 'active' ? !finished.has(j.groupId) : key === 'mine' ? j.mine && !finished.has(j.groupId) : key === 'attention' ? needsLook(j) : key === 'none' ? !inGroup(j) : j.groupId === key);
    // The chips, in the order set in Settings.
    const entries = [['active', 'Active'], ...(anyMine ? [['mine', 'Mine']] : []), ...boardGroups.map((g) => [g.id, g.label]), ...(loose.length ? [['none', 'No status']] : []), ['attention', 'Needs attention']];
    const count = (key) => found.filter(matches(key)).length;
    // In the archive every archived job shows together, so the statuses carry no counts there.
    const old = jobsView.archived;
    // Each choice carries its count; the icon shows a red dot when anything needs attention.
    const current = entries.find(([key]) => key === jobsView.filter);
    // The sections Active shows, in the person's order (Section order…, and the ↑ on each heading).
    const activeSections = orderSections([...boardGroups.filter((g) => !finished.has(g.id)).map((g) => [g.id, g.label, found.filter((j) => j.groupId === g.id).length]), ['', 'No status', loose.length]]);
    // The status menu: tap to filter, drag a status to reorder the sections. In the archive the statuses carry no
    // counts and do not reorder anything that is shown, but the menu stays the same.
    const words = (key, label) => (old ? label : `${label} (${count(key)})`);
    const pickIcon = statusMenu({
      top: [['active', words('active', 'Active')], ...(anyMine ? [['mine', words('mine', 'Mine')]] : [])],
      statuses: [...boardGroups.map((g) => [g.id, words(g.id, g.label), g.label]), ...(loose.length ? [['', words('none', 'No status'), 'No status']] : [])],
      bottom: [['attention', words('attention', 'Needs attention')], ['archived', old ? `Archived (${found.length})` : 'Archived']],
    }, old ? 'archived' : jobsView.filter, pickFilter, draw);
    pickIcon.classList.toggle('flagged', !old && count('attention') > 0);
    filterSlot.replaceChildren(pickIcon);
    search.placeholder = old ? `Search archived jobs · ${found.length}` : jobsView.filter === 'active' ? `Search jobs, clients, cities · ${count('active')}` : `Search ${current?.[1] ?? ''} · ${count(jobsView.filter)}`;
    const shown = q || old ? found : found.filter(matches(jobsView.filter));
    if (jobsView.view === 'calendar') return drawCalendar(shown);
    if (jobsView.view === 'board') return drawBoard(shown, q || old ? null : jobsView.filter === 'active' ? boardGroups.filter((g) => !finished.has(g.id)) : null);
    if (shown.length === 0) {
      const text = jobs.length === 0
        ? jobsView.archived
          ? 'No archived jobs.'
          : canEdit
            ? 'No jobs yet. Tap + to add your first job.'
            : 'No jobs yet.'
        : q
          ? 'No jobs match your search.'
          : jobsView.filter === 'attention'
            ? 'Nothing needs attention.'
            : 'No jobs here.';
      board.replaceChildren(el('p', { class: 'card meta center' }, text));
      return;
    }
    // Archived jobs have no queue, so their cards cannot be moved.
    const card = (job) => jobCard(job, moneyByJob.get(job.id), labels, may, draw, estimateByJob.get(job.id));
    // On a computer the board is a grid, one status per panel; a phone keeps the cards.
    if (wide.matches) {
      // Each status section takes jobs dropped from another one (its status changes); `groupId` undefined: a list
      // that is not one status (search results, archived), which takes no drops.
      const tableCtx = { moneyByJob, estimateByJob, labels, may, redraw: draw, move: null, jobs, setStatus: canEdit && !old ? setStatus : null };
      const panels = !q && !old && jobsView.filter === 'active'
        ? activeSections.map(([id, label]) => [label, inStatusOrder(label, shown.filter((j) => (id ? j.groupId === id : !inGroup(j)))), id]).filter(([, list]) => list.length > 0)
        : [[q ? 'Search results' : old ? 'Archived' : current?.[1] ?? 'Jobs', q || old ? shown : inStatusOrder(current?.[1], shown), undefined]];
      board.replaceChildren(...panels.map(([label, list, groupId]) => jobsTable(label, list, { ...tableCtx, groupId })));
      return;
    }
    // "Active" shows every status at once, so each gets a small heading with its count; one status alone needs none.
    if (!q && !old && jobsView.filter === 'active') {
      const sections = activeSections.map(([id, label]) => [id, label, inStatusOrder(label, shown.filter((j) => (id ? j.groupId === id : !inGroup(j))))]).filter(([, , list]) => list.length > 0);
      // As on Home: a small heading with the count, then one card holding that status's rows.
      board.replaceChildren(...sections.map(([, label, list]) => el('section', { class: 'hm-sec', 'aria-label': label }, el('h2', { class: 'hm-head' }, `${label} · ${list.length}`), el('div', { class: 'card hm-card jr-list' }, list.map(card)))));
      return;
    }
    board.replaceChildren(el('div', { class: 'card hm-card jr-list' }, (q || old ? shown : inStatusOrder(current?.[1], shown)).map(card)));
  };

  // Board: one column per status, the jobs in queue order. Dragging a card to another column, or choosing from the
  // status on the card (phones, keyboards), changes the job's status (PATCH /api/projects/:id groupId).
  // `columns`: every column to show, empty ones included so a job can be dropped there; null shows only those in use.
  const drawBoard = (shown, columns) => {
    const lists = (columns ?? boardGroups.filter((g) => shown.some((j) => j.groupId === g.id))).map((g) => [g.id, g.label, inStatusOrder(g.label, shown.filter((j) => j.groupId === g.id))]);
    const loose = shown.filter((j) => !inGroup(j));
    if (loose.length > 0) lists.push(['', 'No status', loose]);
    const card = (job) => {
      const status = canEdit && !jobsView.archived && el('select', { 'aria-label': `Status of ${job.name}`, onchange: (e) => setStatus(job, e.target.value) },
        el('option', { value: '' }, 'No status'),
        byLabel(boardGroups).map((g) => el('option', { value: g.id, selected: g.id === job.groupId }, g.label)));
      const late = job.nextDue && job.nextDue < today();
      const place = [job.clientName, job.city].filter(Boolean).join(' · ');
      return el('article', {
        class: 'bd-card',
        draggable: String(Boolean(status)),
        ondragstart: (e) => { jobsView.dragging = job.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', job.name); },
        ondragend: () => { jobsView.dragging = null; },
      },
      el('div', { class: 'bd-top' }, el('a', { class: 'name', href: `#/jobs/${job.id}` }, job.name), status && el('span', { class: 'icon-btn pick-over', title: 'Status' }, icon('chevDown'), status)),
      place && el('div', { class: 'meta' }, place),
      job.nextTitle && el('div', { class: `bd-next${late ? ' late' : ''}` }, `${job.nextTitle} · ${day(job.nextDue)}`));
    };
    board.replaceChildren(el('div', { class: 'bd' }, lists.map(([id, label, list]) => el('section', {
      class: 'bd-col',
      'aria-label': label,
      ondragover: (e) => { if (jobsView.dragging) { e.preventDefault(); e.currentTarget.classList.add('over'); } },
      ondragleave: (e) => e.currentTarget.classList.remove('over'),
      ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove('over'); const job = jobs.find((j) => j.id === jobsView.dragging); if (job) setStatus(job, id); },
    }, el('h2', { class: 'bd-head' }, el('span', {}, label), el('span', { class: 'n' }, String(list.length))), list.map(card)))));
  };

  // Calendar (owner, 2026-12-21/22): everything in Tectura with a date (GET /api/calendar, src/services/calendar.js:
  // job steps, job starts and ends, the calendar's own events, and the money, bid, paperwork and insurance dates the
  // person may see), plus their own Google events, by Day, Week, Month or Year. Laid out after the owner's samples:
  // "Coming up" cards on top, the year and month chips, colored labels in the month, and a bar at the bottom with
  // Day / Week / Month / Year and the plus that adds an event. Any item opens a sheet: events are edited there (a job
  // can be attached, "Just me" or "Company"), and every item takes reminders (Google on the phone, text, e-mail,
  // Home in Tectura). A job step's date can still be moved from Day and Week (PATCH /api/tasks/:id; a delivery still
  // texts the client). Weeks start on Sunday, as on a US wall calendar.
  const sunday = (text) => { const [y, m, d] = text.split('-').map(Number); const t = new Date(y, m - 1, d); t.setDate(t.getDate() - t.getDay()); return iso(t); };
  const iso = (t) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const plus = (text, n) => { const [y, m, d] = text.split('-').map(Number); return iso(new Date(y, m - 1, d + n)); };
  const plusMonths = (text, n) => { const [y, m] = text.split('-').map(Number); return iso(new Date(y, m - 1 + n, 1)); };
  const monthEnd = (text) => { const [y, m] = text.split('-').map(Number); return iso(new Date(y, m, 0)); };
  const asDate = (text) => { const [y, m, d] = text.split('-').map(Number); return new Date(y, m - 1, d); };
  const SPANS = [['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year']];
  // The days each view covers. Month runs whole weeks around the month, as a wall calendar does.
  const rangeOf = (span, at) => {
    if (span === 'day') return [at, at];
    if (span === 'week') return [sunday(at), plus(sunday(at), 6)];
    if (span === 'month') return [sunday(`${at.slice(0, 8)}01`), plus(sunday(monthEnd(at)), 6)];
    return [`${at.slice(0, 4)}-01-01`, `${at.slice(0, 4)}-12-31`];
  };
  // Each kind's color: one family per group the owner listed (jobs and schedule, money, bids and paperwork, insurance).
  const TONE = { event: 'ev', step: 'st', job_start: 'jb', job_end: 'jb', invoice: 'mo', sub_payment: 'mo', sub_change: 'mo', bid_due: 'bd', walkthrough: 'bd', estimate: 'bd', rfi: 'pp', submittal: 'pp', coi: 'co', google: 'gg' };
  const toneOf = (item) => `k-${TONE[item.kind] ?? 'ev'}${item.late ? ' late' : ''}`;
  // The few words that fit in a month cell.
  const shortOf = (item) => (item.kind === 'job_start' ? `${item.sub} starts` : item.kind === 'job_end' ? `${item.sub} ends` : item.kind === 'estimate' ? `Estimate · ${item.sub}` : item.title);
  const onDay = (item, d) => item.date <= d && d <= (item.endDate && item.endDate > item.date ? item.endDate : item.date);
  const whenOf = (item) => (item.allDay ? 'All day' : `${clock(item.time)}${item.endTime ? ` – ${clock(item.endTime)}` : ''}`);
  // Periods already read, kept while the screen is open; any change clears them so the next draw reads again.
  const calRanges = {};
  const googleRanges = {};
  const calChanged = () => { for (const k of Object.keys(calRanges)) delete calRanges[k]; draw(); };
  const readRange = (from, to) => {
    const key = `${from}:${to}`;
    if (!(key in calRanges)) {
      calRanges[key] = null;
      api('GET', `/api/calendar?from=${from}&to=${to}`)
        .then((list) => { calRanges[key] = list; if (jobsView.view === 'calendar') draw(); })
        .catch((err) => { calRanges[key] = []; toast(err.message); });
    }
    return calRanges[key];
  };

  // Reminders, as the person picks them: how long before, and how it reaches them. All-day items count from 9:00 AM.
  const BEFORE = [[0, 'At the time'], [5, '5 minutes before'], [10, '10 minutes before'], [15, '15 minutes before'], [30, '30 minutes before'], [60, '1 hour before'], [120, '2 hours before'], [1440, '1 day before'], [2880, '2 days before'], [10080, '1 week before']];
  const WAYS = [['google', 'Phone (Google)'], ['text', 'Text'], ['email', 'E-mail'], ['app', 'Tectura']];
  const remindersEditor = (list, allDay) => {
    const rows = el('div', { class: 'ev-rems' });
    const state = list.map((r) => ({ minutesBefore: r.minutesBefore, channels: [...r.channels] }));
    const paint = () => {
      rows.replaceChildren(
        ...state.map((r, i) => el('div', { class: 'ev-rem' },
          el('div', { class: 'ev-line' }, icon('bell'),
            el('select', { 'aria-label': `Reminder ${i + 1}`, onchange: (e) => { r.minutesBefore = Number(e.target.value); } },
              [...BEFORE, ...(BEFORE.some(([m]) => m === r.minutesBefore) ? [] : [[r.minutesBefore, `${r.minutesBefore} minutes before`]])]
                .map(([m, words]) => el('option', { value: m, selected: m === r.minutesBefore }, allDay && m === 0 ? 'At 9:00 AM that day' : words))),
            iconButton('x', `Remove reminder ${i + 1}`, { onclick: () => { state.splice(i, 1); paint(); } })),
          el('div', { class: 'ev-ways', role: 'group', 'aria-label': `How reminder ${i + 1} reaches you` }, WAYS.map(([k, words]) => el('button', {
            type: 'button', class: 'ev-chip', 'aria-pressed': String(r.channels.includes(k)),
            onclick: (e) => {
              r.channels = r.channels.includes(k) ? r.channels.filter((c) => c !== k) : [...r.channels, k];
              if (!r.channels.length) r.channels = [k];
              e.currentTarget.setAttribute('aria-pressed', String(r.channels.includes(k)));
            },
          }, words))))),
        state.length < 5 && el('button', { type: 'button', class: 'ev-line ev-add', onclick: () => { state.push({ minutesBefore: allDay ? 1440 : 30, channels: ['google', 'app'] }); paint(); } },
          icon(state.length ? 'plus' : 'bell'), el('span', {}, state.length ? 'Add another reminder' : 'Add a reminder')),
      );
    };
    paint();
    return { node: rows, value: () => state.map((r) => ({ ...r })) };
  };

  // A sheet from the bottom on a phone, in the middle on a computer: close, the heading, and Save.
  const sheetOf = (heading, onSave) => {
    const sheet = el('dialog', { class: 'ev-sheet', 'aria-label': heading });
    const save = onSave && el('button', { type: 'button', class: 'primary ev-save', onclick: async () => { save.disabled = true; try { if (await onSave() !== false) sheet.close(); } finally { save.disabled = false; } } }, 'Save');
    const body = el('div', { class: 'ev-body' });
    sheet.append(el('div', { class: 'ev-top' }, iconButton('x', 'Close', { onclick: () => sheet.close() }), el('b', {}, heading), save || el('span')), body);
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    return { sheet, body, open: () => sheet.showModal() };
  };

  // "Find dates in my email" (owner, 2026-12-22; POST /api/calendar/find-in-mail, src/services/maildates.js): reads
  // the person's own recent mail and lists the dates found; each is added with one tap as a company event on its job.
  // Nothing is added without that tap. Dates already on the calendar show as Added, so pressing it again later only
  // brings the new mail's dates forward.
  const mailDatesSheet = async () => {
    const { body, open: showSheet } = sheetOf('Dates in my email');
    const list = el('div', { class: 'md-list', 'aria-live': 'polite' }, el('p', { class: 'meta' }, 'Reading your recent e-mail…'));
    body.append(list);
    showSheet();
    let found;
    try { found = await api('POST', '/api/calendar/find-in-mail', {}); } catch (err) { list.replaceChildren(el('p', { class: 'meta' }, err.message)); return; }
    if (!found.suggestions.length) { list.replaceChildren(el('p', { class: 'meta' }, found.scanned ? `No dates found in your last ${found.scanned} scheduling e-mails.` : 'No recent e-mails about schedules or deliveries.')); return; }
    const add = async (s, button) => {
      button.disabled = true;
      try {
        await api('POST', '/api/calendar/events', {
          title: s.title, startsOn: s.date, endsOn: s.date, allDay: !s.time, startTime: s.time, endTime: null,
          visibility: 'company', projectId: s.projectId, location: '', notes: `From e-mail: ${s.subject}${s.quote ? `\n“${s.quote}”` : ''}`, reminders: [],
        });
        button.replaceWith(el('span', { class: 'md-added' }, icon('check'), 'Added'));
        calChanged();
      } catch (err) { button.disabled = false; toast(err.message); }
    };
    list.replaceChildren(
      el('p', { class: 'meta' }, `${found.suggestions.length} ${found.suggestions.length === 1 ? 'date' : 'dates'} from your last ${found.scanned} scheduling e-mails. Check each before adding.`),
      ...found.suggestions.map((s) => {
        const button = el('button', { type: 'button', class: 'primary md-add', 'aria-label': `Add ${s.title} on ${day(s.date)}`, onclick: () => add(s, button) }, 'Add');
        return el('div', { class: 'md-card' },
          el('div', { class: 'md-row' },
            el('b', {}, [s.title, s.jobName].filter(Boolean).join(', ')),
            s.added ? el('span', { class: 'md-added' }, icon('check'), 'Added') : button),
          el('div', { class: 'meta' }, `${day(s.date)}${s.time ? ` · ${clock(s.time)}` : ''}${s.jobName ? '' : ' · No job matched'}`),
          s.quote && el('div', { class: 'md-quote' }, `“${s.quote}”`),
          el('div', { class: 'meta md-from' }, `${s.from} · ${s.subject}`));
      }));
  };

  // Adding or changing one of the calendar's own events.
  const eventSheet = (item, startDay) => {
    const isNew = !item;
    const e = item ?? { title: '', date: startDay, endDate: startDay, time: null, endTime: null, allDay: false, visibility: 'me', projectId: null, location: '', notes: '', reminders: [{ minutesBefore: 30, channels: ['google', 'app'] }] };
    const startHour = e.time ?? `${String(Math.min(new Date().getHours() + 1, 23)).padStart(2, '0')}:00`;
    const endHour = e.endTime ?? (() => { const [h, m] = startHour.split(':').map(Number); return h >= 23 ? '23:59' : `${String(h + 1).padStart(2, '0')}:${String(m).padStart(2, '0')}`; })();
    const title = el('input', { class: 'ev-title', 'aria-label': 'Title', placeholder: 'Add a title', maxlength: 200, value: e.title });
    const startTime = el('input', { type: 'time', class: 'ev-time', 'aria-label': 'Start time', value: startHour });
    const startDate = el('input', { type: 'date', class: 'ev-date', 'aria-label': 'Start day', value: e.date });
    const endTime = el('input', { type: 'time', class: 'ev-time', 'aria-label': 'End time', value: endHour });
    const endDate = el('input', { type: 'date', class: 'ev-date', 'aria-label': 'End day', value: e.endDate ?? e.date });
    startDate.addEventListener('change', () => { if (!endDate.value || endDate.value < startDate.value) endDate.value = startDate.value; });
    let allDay = e.allDay;
    const times = el('div', { class: 'ev-times' },
      el('div', { class: 'ev-tile' }, el('small', {}, 'Starts'), startTime, startDate),
      el('span', { class: 'ev-arrow', 'aria-hidden': 'true' }, icon('right')),
      el('div', { class: 'ev-tile' }, el('small', {}, 'Ends'), endTime, endDate));
    const reminders = remindersEditor(e.reminders ?? [], allDay);
    const flip = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(allDay), 'aria-label': 'All day', onclick: () => {
      allDay = !allDay;
      flip.setAttribute('aria-checked', String(allDay));
      times.classList.toggle('all-day', allDay);
    } }, el('span', {}));
    times.classList.toggle('all-day', allDay);
    let visibility = e.visibility;
    const who = el('div', { class: 'ev-who', role: 'group', 'aria-label': 'Who sees it' }, [['me', 'Just me'], ['company', 'Company']].map(([k, words]) => el('button', {
      type: 'button', class: 'ev-chip big', 'aria-pressed': String(visibility === k),
      onclick: (ev) => { visibility = k; for (const b of who.children) b.setAttribute('aria-pressed', String(b === ev.currentTarget)); },
    }, el('i', { class: `dot ${k}` }), words)));
    const open = jobs.filter((j) => !finished.has(j.groupId) || j.id === e.projectId);
    const job = el('select', { 'aria-label': 'Job' }, el('option', { value: '' }, 'No job'), open.map((j) => el('option', { value: j.id, selected: j.id === e.projectId }, j.name)));
    const where = el('input', { 'aria-label': 'Location', placeholder: 'Add location', maxlength: 300, value: e.location ?? '' });
    const notes = el('textarea', { 'aria-label': 'Description', placeholder: 'Add description', maxlength: 2000, rows: 2 }, e.notes ?? '');
    const { body, open: show, sheet } = sheetOf(isNew ? 'New event' : 'Edit event', async () => {
      const input = {
        title: title.value.trim(), startsOn: startDate.value, endsOn: endDate.value || startDate.value, allDay,
        startTime: allDay ? null : startTime.value, endTime: allDay ? null : endTime.value || null,
        visibility, projectId: job.value || null, location: where.value, notes: notes.value, reminders: reminders.value(),
      };
      if (!input.title) { toast('Give the event a title.'); title.focus(); return false; }
      try {
        await api(isNew ? 'POST' : 'PATCH', isNew ? '/api/calendar/events' : `/api/calendar/events/${e.id}`, input);
        toast(isNew ? 'Event added' : 'Event saved');
        calChanged();
        return true;
      } catch (err) { toast(err.message); return false; }
    });
    body.append(
      title,
      el('div', { class: 'ev-card' }, times, el('label', { class: 'ev-line' }, icon('clock'), el('span', {}, 'All day'), flip)),
      who,
      el('div', { class: 'ev-card' },
        el('label', { class: 'ev-line' }, icon('jobs'), job),
        el('label', { class: 'ev-line' }, icon('pin'), where),
        el('div', { class: 'ev-line top' }, icon('bullets'), notes)),
      el('div', { class: 'ev-card' }, reminders.node),
      !isNew && el('button', { type: 'button', class: 'ev-delete', onclick: async () => {
        if (!confirm(`Remove "${e.title}"?`)) return;
        try { await api('DELETE', `/api/calendar/events/${e.id}`); sheet.close(); toast('Event removed'); calChanged(); } catch (err) { toast(err.message); }
      } }, icon('trash'), 'Remove event'),
    );
    show();
    if (isNew) title.focus();
  };

  // Any other item: what it is, where it opens, and the person's reminders on it.
  const itemSheet = (item) => {
    if (item.kind === 'event' && item.editable) { eventSheet(item); return; }
    const google = item.kind === 'google';
    const reminders = !google && remindersEditor(item.reminders ?? [], item.allDay);
    const { body, open } = sheetOf(google ? 'Google event' : item.label, !google && (async () => {
      try { await api('PUT', '/api/calendar/reminders', { key: item.key, reminders: reminders.value() }); toast('Reminders saved'); calChanged(); return true; } catch (err) { toast(err.message); return false; }
    }));
    const when = item.endDate && item.endDate > item.date ? `${day(item.date)} – ${day(item.endDate)}` : asDate(item.date).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    body.append(
      el('h2', { class: 'ev-heading' }, item.title),
      el('div', { class: 'ev-card' },
        el('div', { class: 'ev-line' }, icon('clock'), el('span', {}, `${when} · ${whenOf(item)}`)),
        item.sub && el('div', { class: 'ev-line' }, icon(item.projectId ? 'jobs' : 'tag'), el('span', {}, item.sub)),
        item.location && el('div', { class: 'ev-line' }, icon('pin'), el('span', {}, item.location)),
        item.notes && el('div', { class: 'ev-line top' }, icon('bullets'), el('span', { class: 'ev-notes' }, item.notes)),
        item.late && el('div', { class: 'ev-line late' }, el('b', {}, 'Late')),
        item.href && el('a', { class: 'ev-line ev-link', href: item.href }, icon('external'), el('span', {}, item.kind === 'coi' ? 'Open sub' : 'Open job'))),
      reminders && el('div', { class: 'ev-card' }, reminders.node),
      google && el('p', { class: 'meta' }, 'From your own Google Calendar. Change it in Google.'),
    );
    open();
  };

  // A job step's day, changed from Day or Week: move it quietly, or move it and write to the client (an e-mail opened
  // ready to send). A delivery step still texts the client by itself, as before.
  const moveStep = (t, to) => {
    const job = jobs.find((j) => j.id === t.projectId) ?? { name: t.sub };
    const words = new Date(`${to}T12:00`).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Move ${t.title}` });
    const go = async (tell) => {
      sheet.close();
      try {
        await api('PATCH', `/api/tasks/${t.id}`, { dueDate: to, dueTime: t.time ?? null });
        toast(`${t.title}: ${day(to)}`);
        calChanged();
        if (tell) location.href = mailAbout(job, `${t.title} moved to ${words}`, `Hello,\n\n${t.title} has moved to ${words}.\n\nThank you,\n${session.current.companyName}`);
      } catch (err) { toast(err.message); }
    };
    sheet.append(el('div', { class: 'form' },
      el('b', {}, `Move "${t.title}" to ${words}?`),
      el('span', { class: 'meta' }, job.name),
      el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => go(false) }, 'Move only'), el('button', { type: 'button', class: 'primary', onclick: () => go(true) }, 'Move and tell client'))));
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    sheet.showModal();
  };

  const drawCalendar = async (shown) => {
    if (!SPANS.some(([k]) => k === jobsView.span)) jobsView.span = 'week';
    if (!jobsView.at) jobsView.at = today();
    const span = jobsView.span;
    const at = jobsView.at;
    const [from, to] = rangeOf(span, at);
    const ids = new Set(shown.map((j) => j.id));
    // Items of the jobs the Jobs filter shows; items with no job (an event, a sub's insurance) always show.
    const keep = (list) => (list ?? []).filter((i) => !i.projectId || i.kind === 'event' || ids.has(i.projectId));
    const loaded = readRange(from, to);
    // The person's own Google events (GET /api/calendar/google, which also brings their Tectura calendar in Google up
    // to date). Not for Year: Google answers up to two months at a time. A failure shows the period without them.
    const key = `${from}:${to}`;
    if (span !== 'year' && !(key in googleRanges)) {
      googleRanges[key] = null;
      api('GET', `/api/calendar/google?from=${from}&to=${to}`)
        .then((out) => { googleRanges[key] = out.events ?? []; if (jobsView.view === 'calendar' && rangeOf(jobsView.span, jobsView.at).join(':') === key) draw(); })
        .catch(() => { googleRanges[key] = []; });
    }
    const theirs = (span === 'year' ? [] : googleRanges[key] ?? []).map((g) => ({ ...g, key: `google:${g.id}:${g.date}`, kind: 'google', label: 'Google', sub: 'Google', allDay: g.allDay, reminders: [] }));
    const items = [...keep(loaded), ...theirs];
    // Coming up (the next two weeks) and the count of late items (the last month), read once for the screen.
    const soon = keep(readRange(plus(today(), -30), plus(today(), 13)));
    const upcoming = soon.filter((i) => (i.endDate ?? i.date) >= today()).slice(0, 12);
    const late = soon.filter((i) => i.late).length;
    const open = (nextSpan, d) => { jobsView.span = nextSpan; jobsView.at = d; localStorage.setItem('tectura.calSpan', nextSpan); draw(); };

    const comingUp = upcoming.length > 0 && el('section', { class: 'cu', 'aria-label': 'Coming up' },
      el('div', { class: 'cu-head' }, el('b', {}, 'Coming up'), el('span', { class: 'meta' }, `${upcoming.length} in the next two weeks`)),
      el('div', { class: 'cu-row' }, upcoming.map((i) => el('button', { type: 'button', class: `cu-card ${toneOf(i)}`, onclick: () => itemSheet(i) },
        el('span', { class: 'cu-day' }, i.date === today() ? 'Today' : `${asDate(i.date).toLocaleDateString(undefined, { weekday: 'short' })} ${asDate(i.date).getDate()}`),
        el('b', {}, i.title),
        el('span', { class: 'meta' }, icon(i.allDay ? 'calendar' : 'clock'), [whenOf(i), i.sub].filter(Boolean).join(' · ')),
        i.reminders.length > 0 && el('span', { class: 'cu-bell', title: 'Reminder set' }, icon('bell'))))));

    // The year (its picker opens straight away) and the twelve months, the shown one dark.
    const year = at.slice(0, 4);
    const chips = el('div', { class: 'cl-months', role: 'group', 'aria-label': 'Month' },
      el('span', { class: 'cl-chip year pick-over' }, year, icon('chevDown'),
        el('input', { type: 'date', 'aria-label': 'Choose a day', value: at, onchange: (e) => { if (e.target.value) { jobsView.at = e.target.value; draw(); } } })),
      Array.from({ length: 12 }, (_, m) => {
        const first = `${year}-${String(m + 1).padStart(2, '0')}-01`;
        const here = at.slice(0, 7) === first.slice(0, 7);
        return el('button', { type: 'button', class: 'cl-chip', 'aria-pressed': String(here && span !== 'year'), onclick: () => open(span === 'year' ? 'month' : span, first) },
          asDate(first).toLocaleDateString(undefined, { month: 'short' }));
      }));
    requestAnimationFrame(() => { const on = chips.querySelector('[aria-pressed="true"]'); if (on) chips.scrollLeft = on.offsetLeft - chips.clientWidth / 2 + on.offsetWidth / 2; });

    // Day and Week: earlier and later, the period's label (opens the date picker) and Today away from the current one.
    const step = (n) => {
      if (span === 'day') jobsView.at = plus(at, n);
      else if (span === 'week') jobsView.at = plus(at, 7 * n);
      else jobsView.at = plusMonths(at, span === 'month' ? n : 12 * n);
      draw();
    };
    const word = SPANS.find(([k]) => k === span)[1].toLowerCase();
    const label = span === 'day' ? asDate(at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })
      : span === 'week' ? `${day(from)} – ${day(to)}`
        : span === 'month' ? asDate(at).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : year;
    const current = rangeOf(span, at).join(':') === rangeOf(span, today()).join(':');
    const nav = el('div', { class: 'cl-nav' },
      iconButton('left', `Previous ${word}`, { onclick: () => step(-1) }),
      el('span', { class: 'cl-week pick-over' }, label, el('input', { type: 'date', 'aria-label': `Choose ${word}`, value: at, onchange: (e) => { if (e.target.value) { jobsView.at = e.target.value; draw(); } } })),
      iconButton('chevRight', `Next ${word}`, { onclick: () => step(1) }),
      !current && el('button', { type: 'button', class: 'button small', onclick: () => { jobsView.at = today(); draw(); } }, 'Today'),
      late > 0 && el('span', { class: 'jb-chip late static' }, `${late} late`),
      loaded === null && el('span', { class: 'meta' }, 'Loading…'));

    // One item in Day and Week: its color, title, time and job; a job step's day can be moved from here.
    const row = (i) => el('div', { class: `cl-step ${toneOf(i)}` },
      el('button', { type: 'button', class: 'cl-open', onclick: () => itemSheet(i) },
        el('b', {}, i.title),
        el('span', { class: 'meta' }, [whenOf(i), i.sub, i.kind !== 'step' && i.kind !== 'event' && i.label].filter(Boolean).join(' · '))),
      i.reminders.length > 0 && el('span', { class: 'cl-bell', title: 'Reminder set', 'aria-label': 'Reminder set' }, icon('bell')),
      i.kind === 'step' && canEdit && el('span', { class: 'icon-btn pick-over', title: 'Move' }, icon('calendar'),
        el('input', { type: 'date', 'aria-label': `Date of ${i.title}, ${i.sub}`, value: i.date, onchange: (e) => { const d = e.target.value; e.target.value = i.date; if (d && d !== i.date) moveStep(i, d); } })));
    const dayRow = (d) => {
      const list = items.filter((i) => onDay(i, d));
      const name = asDate(d).toLocaleDateString(undefined, { weekday: 'short' });
      return el('section', { class: `cl-day${d === today() ? ' today' : ''}${list.length ? '' : ' empty'}`, 'aria-label': `${name} ${day(d)}` },
        el('button', { type: 'button', class: 'cl-when', 'aria-label': `Add an event on ${day(d)}`, title: 'Add an event', onclick: () => eventSheet(null, d) }, el('span', {}, name), el('b', {}, String(asDate(d).getDate()))),
        el('div', { class: 'cl-list' }, list.length ? list.map(row) : el('span', { class: 'meta' }, '—')));
    };
    const weekdays = Array.from({ length: 7 }, (_, i) => asDate(plus('2024-01-07', i)).toLocaleDateString(undefined, { weekday: 'narrow' }));
    // Month: whole weeks; each day shows up to three colored labels and opens its Day.
    const monthGrid = () => {
      const days = [];
      for (let d = from; d <= to; d = plus(d, 1)) days.push(d);
      return el('div', { class: 'cm', role: 'group', 'aria-label': asDate(at).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) },
        weekdays.map((w) => el('span', { class: 'cm-head', 'aria-hidden': 'true' }, w)),
        days.map((d) => {
          const list = items.filter((i) => onDay(i, d));
          return el('button', { type: 'button', class: `cm-day${d.slice(0, 7) === at.slice(0, 7) ? '' : ' out'}${d === today() ? ' today' : ''}`,
            'aria-label': `${day(d)}: ${list.length ? list.map((i) => i.title).join(', ') : 'nothing'}`, onclick: () => open('day', d) },
            el('b', {}, String(asDate(d).getDate())),
            el('span', { class: 'cm-items' }, list.slice(0, 3).map((i) => el('span', { class: `cm-item ${toneOf(i)}` }, shortOf(i))), list.length > 3 && el('span', { class: 'cm-more' }, `+${list.length - 3}`)));
        }));
    };
    // Year: twelve small months; days with something are marked (orange when late) and open their Day; a month's name
    // opens that Month.
    const yearGrid = () => el('div', { class: 'cy' }, Array.from({ length: 12 }, (_, m) => {
      const first = `${year}-${String(m + 1).padStart(2, '0')}-01`;
      const last = monthEnd(first);
      const inMonth = items.filter((i) => i.date <= last && (i.endDate ?? i.date) >= first);
      const cells = [];
      for (let k = 0; k < asDate(first).getDay(); k += 1) cells.push(el('span', { class: 'cy-day blank' }));
      for (let d = first; d <= last; d = plus(d, 1)) {
        const n = inMonth.filter((i) => onDay(i, d));
        const cls = `cy-day${d === today() ? ' today' : ''}${n.length ? ' has' : ''}${n.some((i) => i.late) ? ' late' : ''}`;
        cells.push(n.length
          ? el('button', { type: 'button', class: cls, 'aria-label': `${day(d)}: ${n.length} ${n.length === 1 ? 'item' : 'items'}`, onclick: () => open('day', d) }, String(asDate(d).getDate()))
          : el('span', { class: cls }, String(asDate(d).getDate())));
      }
      return el('section', { class: 'cy-month', 'aria-label': asDate(first).toLocaleDateString(undefined, { month: 'long' }) },
        el('button', { type: 'button', class: 'cy-name', onclick: () => open('month', first) },
          el('b', {}, asDate(first).toLocaleDateString(undefined, { month: 'long' })),
          el('span', { class: 'meta' }, inMonth.length ? `${inMonth.length} ${inMonth.length === 1 ? 'item' : 'items'}` : '—')),
        el('div', { class: 'cy-grid' }, weekdays.map((w) => el('span', { class: 'cy-head', 'aria-hidden': 'true' }, w)), cells));
    }));
    // The bar at the bottom: the four views, and the plus that adds an event on the day shown (or today).
    const addDay = span === 'day' ? at : today() >= from && today() <= to ? today() : from;
    const dock = el('div', { class: 'cl-dock' },
      el('div', { class: 'cl-views', role: 'group', 'aria-label': 'Calendar view' }, SPANS.map(([k, text]) => el('button', { type: 'button', 'aria-pressed': String(span === k), onclick: () => open(k, at) }, text))),
      session.current.permissions.includes('projects.edit') && iconButton('mail', 'Find dates in my email', { class: 'cl-mail', onclick: mailDatesSheet }),
      iconButton('plus', 'New event', { class: 'cl-add', onclick: () => eventSheet(null, addDay) }));
    board.replaceChildren(
      comingUp || '',
      chips,
      nav,
      span === 'day' ? el('div', { class: 'cl cl-one' }, dayRow(at))
        : span === 'week' ? el('div', { class: 'cl' }, Array.from({ length: 7 }, (_, i) => dayRow(plus(from, i))))
          : span === 'month' ? monthGrid() : yearGrid(),
      dock,
    );
  };

  const search = el('input', {
    type: 'search',
    'aria-label': 'Search jobs',
    placeholder: 'Search jobs, clients, cities',
    value: jobsView.query,
    oninput: (e) => {
      jobsView.query = e.target.value;
      draw();
    },
  });
  draw();
  // Turning a tablet or resizing the window switches between cards and the grid.
  wide.onchange = draw;
  show(
    header(calendar ? 'Calendar' : jobsView.archived ? 'Archived jobs' : 'Jobs', me),
    nav(calendar ? 'calendar' : 'jobs'),
    el(
      'main',
      { class: 'main board' },
      message,
      // The search with its plus, and List / Board / Calendar: one row when the screen is wide enough, stacked on a phone.
      el('div', { class: 'jb-top' }, el(
        'div',
        { class: 'toolbar' },
        el('span', { class: 'search-wrap' }, search, filterSlot),
        // On a phone this floats at the bottom right, within reach of the thumb.
        reviewChip,
        rx.picker,
        // The plus opens two ways: a new job, or a receipt. People who cannot add jobs get the receipt camera alone.
        !jobsView.archived && (canEdit
          ? iconButton('plus', 'Add', { class: 'primary fab', onclick: () => addSheet(rx.open, jobs.filter((j) => !finished.has(j.groupId)), () => route()) })
          : iconButton('camera', 'Receipt', { class: 'primary fab', onclick: rx.open })),
      ),
      viewRow),
      board,
    ),
  );
}

/** The job details form, used for a new job and for editing one. */
function jobForm(job, labels, onSave, extra, { steps = false, bid = false } = {}) {
  const input = (name, attrs = {}) => el('input', { name, value: job[name] ?? '', autocomplete: 'off', ...attrs });
  // A drop-down of the company's own labels of one kind.
  const pick = (name, kind, none) =>
    el(
      'select',
      { name },
      el('option', { value: '' }, none),
      byLabel(ofKind(labels, kind)).map((l) => el('option', { value: l.id, selected: l.id === job[name] }, l.label)),
    );
  // Client: one client has many jobs, so the box finds existing client profiles. Tapping it lists
  // them; typing narrows the list; tapping a profile puts its name, phone and email on the job
  // (the profile is where those are kept). A name that matches no profile is a new client, made
  // when the job is saved (src/services/clients.js linkJobClient). The list is drawn here rather
  // than with a datalist, which phones do not show. Archived clients are not offered.
  const clientName = input('clientName', { maxlength: 120, placeholder: 'Search or add', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'client-matches', 'aria-autocomplete': 'list' });
  const matches = el('div', { class: 'cp-list', id: 'client-matches', role: 'listbox', 'aria-label': 'Clients', hidden: true });
  let profiles = [];
  const closeMatches = () => { matches.hidden = true; clientName.setAttribute('aria-expanded', 'false'); };
  const drawMatches = () => {
    const typed = clientName.value.trim();
    const q = typed.toLowerCase();
    const found = profiles.filter((c) => !c.archived && (!q || c.name.toLowerCase().includes(q)));
    const rows = found.slice(0, 8).map((c) => el(
      'button',
      // mousedown is stopped so the box keeps the keyboard until the choice is made.
      { type: 'button', class: 'cp-row', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: () => { clientName.value = c.name; form.clientPhone.value = c.phone; form.clientEmail.value = c.email; closeMatches(); loadContacts(c.id, true); } },
      el('span', {}, c.name),
      el('small', {}, c.jobs === 1 ? '1 job' : `${c.jobs} jobs`),
    ));
    if (typed && !profiles.some((c) => c.name.toLowerCase() === q)) rows.push(el('button', { type: 'button', class: 'cp-row new', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: closeMatches }, icon('plus'), el('span', {}, `New client: ${typed}`)));
    matches.replaceChildren(...rows);
    matches.hidden = rows.length === 0;
    clientName.setAttribute('aria-expanded', String(rows.length > 0));
  };
  clientName.addEventListener('focus', drawMatches);
  // New Job opens on the Client step with the cursor already in this box, before the client list has loaded, so
  // focus alone may never show the list: a click on the box shows it too.
  clientName.addEventListener('click', () => { if (clientName.getAttribute('aria-expanded') !== 'true') drawMatches(); });
  clientName.addEventListener('input', drawMatches);
  clientName.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMatches(); });
  // Leaving the box closes the list, after a moment so a tap on a row still lands.
  clientName.addEventListener('blur', () => setTimeout(closeMatches, 200));
  api('GET', '/api/clients').then((clients) => { profiles = clients; if (document.activeElement === clientName) drawMatches(); }, () => {});
  // Client PM: the chosen client's contacts (kept on its profile, GET /api/clients/:id). Choosing
  // a client fills the PM boxes from its first contact; with several contacts, tapping the Client PM
  // box lists them so another can be picked. The boxes stay typeable for a PM not on the profile.
  const clientPm = input('clientPm', { maxlength: 120, role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'pm-matches', 'aria-autocomplete': 'list' });
  const pmMatches = el('div', { class: 'cp-list', id: 'pm-matches', role: 'listbox', 'aria-label': 'Client contacts', hidden: true });
  let contacts = [];
  const closePm = () => { pmMatches.hidden = true; clientPm.setAttribute('aria-expanded', 'false'); };
  const fillPm = (k) => { clientPm.value = k?.name ?? ''; form.clientPmPhone.value = k?.phone ?? ''; form.clientPmEmail.value = k?.email ?? ''; };
  const drawPm = () => {
    const q = clientPm.value.trim().toLowerCase();
    // With the box holding one of the contacts already, the whole list shows so another can be picked.
    const exact = contacts.some((k) => k.name.toLowerCase() === q);
    const rows = contacts.filter((k) => exact || !q || k.name.toLowerCase().includes(q)).slice(0, 8).map((k) => el(
      'button',
      { type: 'button', class: 'cp-row', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: () => { fillPm(k); closePm(); } },
      el('span', {}, k.name),
      k.title && el('small', {}, k.title),
    ));
    pmMatches.replaceChildren(...rows);
    pmMatches.hidden = rows.length === 0;
    clientPm.setAttribute('aria-expanded', String(rows.length > 0));
  };
  clientPm.addEventListener('focus', drawPm);
  clientPm.addEventListener('input', drawPm);
  clientPm.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePm(); });
  clientPm.addEventListener('blur', () => setTimeout(closePm, 200));
  // `fill` is true when a client was just chosen: its first contact (or none) replaces the PM boxes.
  // Mailing address: the client's Corp/Mailing address, kept on the client, not the job (owner, 2026-12-18). Choosing
  // a client fills it from the profile; it is sent with the job only when typed here (`mailTyped`), so an edit saved
  // before the profile arrives never blanks the address the client already has (src/services/clients.js
  // saveJobClientAddress).
  const mailBox = (name, attrs) => el('input', { name, autocomplete: 'off', ...attrs });
  const mail = { addressLine: mailBox('mailAddress', { maxlength: 200 }), city: mailBox('mailCity', { maxlength: 80 }), region: mailBox('mailState', { maxlength: 40, autocapitalize: 'characters' }), postalCode: mailBox('mailZip', { maxlength: 20, inputmode: 'numeric' }) };
  let mailTyped = false;
  for (const box of Object.values(mail)) box.addEventListener('input', () => { mailTyped = true; });
  const fillMail = (c) => { for (const [key, box] of Object.entries(mail)) box.value = c?.[key] ?? ''; mailTyped = false; };
  const loadContacts = (clientId, fill) => api('GET', `/api/clients/${clientId}`).then((c) => {
    contacts = c.contacts ?? [];
    if (fill) fillPm(contacts[0]);
    if (fill || !mailTyped) fillMail(c);
  }, () => { contacts = []; });
  if (job.clientId) loadContacts(job.clientId, false);
  // Coordinator: someone who coordinates the job without working for the client (a franchise
  // head office's coordinator, say). They are records of their own (GET /api/coordinators) because
  // one coordinator has many jobs: the box finds them as you type, and a name that matches none is
  // made when the job is saved (src/services/coordinators.js linkJobCoordinator).
  const coordinator = el('input', { name: 'coordinatorName', value: job.coordinatorName ?? '', maxlength: 120, autocomplete: 'off', placeholder: 'Search or add', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'pc-matches', 'aria-autocomplete': 'list' });
  const pcMatches = el('div', { class: 'cp-list', id: 'pc-matches', role: 'listbox', 'aria-label': 'Coordinators', hidden: true });
  let coordinators = [];
  const closePc = () => { pcMatches.hidden = true; coordinator.setAttribute('aria-expanded', 'false'); };
  const drawPc = () => {
    const typed = coordinator.value.trim();
    const q = typed.toLowerCase();
    const exact = coordinators.some((k) => k.name.toLowerCase() === q);
    const rows = coordinators.filter((k) => exact || !q || k.name.toLowerCase().includes(q)).slice(0, 8).map((k) => el(
      'button',
      { type: 'button', class: 'cp-row', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: () => { coordinator.value = k.name; closePc(); } },
      el('span', {}, k.name),
      el('small', {}, [k.organization, k.jobs === 1 ? '1 job' : `${k.jobs} jobs`].filter(Boolean).join(' · ')),
    ));
    if (typed && !exact) rows.push(el('button', { type: 'button', class: 'cp-row new', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: closePc }, icon('plus'), el('span', {}, `New coordinator: ${typed}`)));
    pcMatches.replaceChildren(...rows);
    pcMatches.hidden = rows.length === 0;
    coordinator.setAttribute('aria-expanded', String(rows.length > 0));
  };
  coordinator.addEventListener('focus', drawPc);
  coordinator.addEventListener('input', drawPc);
  coordinator.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePc(); });
  coordinator.addEventListener('blur', () => setTimeout(closePc, 200));
  api('GET', '/api/coordinators').then((all) => { coordinators = all; if (document.activeElement === coordinator) drawPc(); }, () => {});
  const notes = el('textarea', { name: 'notes', rows: 3, maxlength: 4000 }, job.notes ?? '');
  // The fields, grouped as the New Job steps ask them. The edit screen shows every group at once, in this same order.
  // Client comes first (owner, 2026-12-18): a job is usually set up for a known client. Inside the Client group the
  // boxes say just Phone, E-Mail and PM (owner asked to drop the repeated word "Client").
  const groups = [
    { title: 'Client', fields: [
      el('div', { class: 'cp' }, el('label', {}, 'Client', clientName), matches),
      el('label', {}, 'Mailing address', mail.addressLine),
      el('label', {}, 'Mailing city', mail.city),
      el('div', { class: 'grid-2' }, el('label', {}, 'Mailing state', mail.region), el('label', {}, 'Mailing ZIP', mail.postalCode)),
      el('div', { class: 'grid-2' }, el('label', {}, 'Phone', input('clientPhone', { maxlength: 40, type: 'tel', inputmode: 'tel' })), el('label', {}, 'E-Mail', input('clientEmail', { maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none' }))),
      el('div', { class: 'cp' }, el('label', {}, 'PM', clientPm), pmMatches),
      el('div', { class: 'grid-2' }, el('label', {}, 'PM Phone', input('clientPmPhone', { maxlength: 40, type: 'tel', inputmode: 'tel' })), el('label', {}, 'PM E-Mail', input('clientPmEmail', { maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none' }))),
      el('div', { class: 'cp' }, el('label', {}, 'Coordinator', coordinator), pcMatches),
    ] },
    { title: 'Job', fields: [
      el('label', {}, 'Job name', input('name', { required: true, maxlength: 120 })),
      el('div', { class: 'grid-2' }, el('label', {}, 'Job number', input('jobNumber', { maxlength: 30 })), el('label', {}, 'Job type', pick('typeId', 'type', 'Not set'))),
      el('div', { class: 'grid-2' }, el('label', {}, 'Status', pick('groupId', 'group', 'No status')), el('label', {}, 'Phase', pick('phaseId', 'phase', 'No phase'))),
    ] },
    { title: 'Site', fields: [
      el('label', {}, 'Job address', input('address', { maxlength: 200, autocomplete: 'street-address' })),
      el('label', {}, 'City', input('city', { maxlength: 80 })),
      el('div', { class: 'grid-2' }, el('label', {}, 'State', input('state', { maxlength: 40, autocapitalize: 'characters' })), el('label', {}, 'ZIP', input('zip', { maxlength: 12, inputmode: 'numeric' }))),
    ] },
    { title: 'Dates', fields: [
      // No end date here (owner, 2026-12-24): it is set by the status, the day the job moves to Complete (updateProject).
      el('div', { class: 'grid-2' }, el('label', {}, 'Start date', input('startDate', { type: 'date' })), el('label', {}, 'Awarded', input('awardedOn', { type: 'date' }))),
      el('label', {}, 'Signature', pick('signatureStatusId', 'signature', 'Not set')),
      el('label', {}, 'Notes', notes),
    ] },
  ];
  const save = (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    // An empty date box or "none" choice means "not set", which the API takes as null.
    for (const key of ['groupId', 'phaseId', 'typeId', 'signatureStatusId', 'startDate', 'awardedOn']) data[key] = data[key] || null;
    for (const key of ['mailAddress', 'mailCity', 'mailState', 'mailZip']) delete data[key];
    if (mailTyped) data.mailingAddress = Object.fromEntries(Object.entries(mail).map(([key, box]) => [key, box.value]));
    submitting(form, () => onSave(data));
  };
  if (!steps) {
    const form = el('form', { class: 'form', onsubmit: save }, groups.flatMap((g) => g.fields), el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), extra));
    return form;
  }

  // New Job in steps (owner, 2026-12-17: "ask question in section instead of displaying the entire form at once").
  // One form holds every step, so FormData still gathers all of them on save; only the current step shows. Only the
  // job name is required, so Create job is offered on every step: a job can be made with just a name and filled in
  // later, and nobody has to tap through steps they do not need. The step buttons along the top
  // jump straight to a step. Enter in a box moves to the next step rather than saving half-way.
  let at = 0;
  const panes = groups.map((g, i) => el('fieldset', { class: 'nj-pane', hidden: i !== 0 }, el('legend', { class: 'nj-q' }, g.title), g.fields));
  const stepButtons = groups.map((g, i) => el('button', { type: 'button', class: 'nj-step', 'aria-label': `Step ${i + 1}: ${g.title}`, onclick: () => goTo(i) }, el('span', { class: 'nj-dot' }, String(i + 1)), el('span', { class: 'nj-word' }, g.title)));
  const back = el('button', { type: 'button', class: 'nj-back', 'aria-label': 'Back', onclick: () => goTo(at - 1) }, icon('chevLeft'), el('span', { class: 'nj-bword' }, 'Back'));
  const next = el('button', { type: 'button', class: 'primary nj-next', onclick: () => goTo(at + 1, true) }, 'Next');
  const create = el('button', { type: 'submit', class: 'primary nj-create' }, bid ? 'Create bid' : 'Create job');
  const jobStep = groups.findIndex((g) => g.title === 'Job');
  const nameBox = panes[jobStep].querySelector('input[name="name"]');
  // `needName`: leaving the Job step by Next, and Create from any step, ask for the job name first, as it would only
  // fail at the end; it sends you back to the Job step. Next from the Client step goes on without one, as the name
  // is asked on the step after it. The step buttons along the top go anywhere, so the steps can be looked through first.
  const goTo = (i, needName = false) => {
    const noName = needName && at >= jobStep && !nameBox.value.trim();
    at = noName ? jobStep : Math.max(0, Math.min(groups.length - 1, i));
    panes.forEach((pane, n) => { pane.hidden = n !== at; });
    stepButtons.forEach((b, n) => {
      b.classList.toggle('done', n < at);
      if (n === at) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    });
    const last = at === groups.length - 1;
    back.hidden = at === 0;
    // Cancel on the first step, Back after it: one way out of the left of the bar at a time.
    if (extra) extra.hidden = at !== 0;
    next.hidden = last;
    // Before the last step Create sits beside Next as the quieter choice; on the last step it is the main one.
    create.classList.toggle('primary', last);
    if (noName) return nameBox.reportValidity();
    panes[at].querySelector('input, select, textarea')?.focus();
  };
  const form = el(
    'form',
    { class: 'form nj', novalidate: true, onsubmit: (e) => { if (!nameBox.value.trim()) { e.preventDefault(); at = jobStep; goTo(jobStep, true); return; } save(e); } },
    el('nav', { class: 'nj-steps', 'aria-label': 'Steps' }, stepButtons),
    panes,
    el('div', { class: 'actions nj-actions' }, back, extra, el('span', { class: 'nj-gap' }), create, next),
  );
  form.addEventListener('keydown', (e) => {
    // Enter in a one-line box goes to the next step (the last step's Enter creates the job, as a form would).
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT' || e.isComposing || at === groups.length - 1) return;
    if (e.target.getAttribute('aria-expanded') === 'true') return;
    e.preventDefault();
    goTo(at + 1, true);
  });
  goTo(0);
  return form;
}

// clientId: from a client profile's Jobs + (#/jobs/new/<id>, #/bids/new/<id>): the client's name, phone, e-mail,
// first contact as Client PM and address start filled in, as if picked in the Client box.
async function newJobScreen(me, bid = false, clientId = '') {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  const [labels, client] = await Promise.all([api('GET', '/api/settings/statuses'), clientId ? api('GET', `/api/clients/${clientId}`).catch(() => null) : null]);
  const k = client?.contacts?.[0];
  const start = client ? { clientId: client.id, clientName: client.name, clientPhone: client.phone, clientEmail: client.email, clientPm: k?.name ?? '', clientPmPhone: k?.phone ?? '', clientPmEmail: k?.email ?? '' } : {};
  // A new job starts in the first status, so it never lands under "No status" by accident. A new bid (0056) is the
  // same form; it stays off the Jobs list until it is won.
  // Started from a client profile, Cancel and the back arrow return there.
  const back = client ? `#/clients/${client.id}` : bid ? '#/bids' : '#/jobs';
  const form = jobForm({ groupId: ofKind(labels, 'group')[0]?.id, ...start }, labels, async (body) => {
    const job = await api('POST', '/api/projects', bid ? { ...body, stage: 'bid' } : body);
    go(`#/jobs/${job.id}`);
  }, el('a', { class: 'button nj-cancel', href: back }, 'Cancel'), { steps: true, bid });
  show(header(bid ? 'New bid' : 'New job', me, { href: back, label: client ? client.name : bid ? 'Bids' : 'Jobs' }), nav(bid ? 'more' : 'jobs'), el('main', { class: 'main nj-main' }, el('section', { class: 'card nj-card' }, form)));
  form.querySelector('fieldset:not([hidden]) input')?.focus();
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
  const form = jobForm(job, labels, async (body) => {
    await api('PATCH', `/api/projects/${job.id}`, body);
    go(`#/jobs/${job.id}`, notice('Saved.'));
  }, el('a', { class: 'button', href: `#/jobs/${job.id}` }, 'Cancel'));
  show(
    header(job.name, me, { href: `#/jobs/${job.id}`, label: 'Back to job' }),
    nav('jobs'),
    el(
      'main',
      { class: 'main' },
      el(
        'div',
        { class: 'row' },
        el('span', { class: 'spacer' }),
        // Archiving keeps the job and its history; it only leaves the board.
        iconButton(job.archived ? 'restore' : 'archive', job.archived ? 'Restore job' : 'Archive job', { onclick: () => setArchived(!job.archived).catch(() => {}) }),
      ),
      el('section', { class: 'card' }, form),
    ),
  );
}

/** A phone number as a link the phone can dial: digits and a leading + only. */
const telHref = (phone) => `tel:${phone.replace(/(?!^\+)[^0-9]/g, '')}`;
/** +15035550100 as (503) 555-0100; other countries' numbers stay as stored. */
const phoneText = (n) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(String(n ?? '')); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : String(n ?? ''); };

/**
 * The Job tab's cards: the job at a glance. Everyone on the job sees it.
 *  1. Where it stands: phase and status pills (changed in place, PATCH
 *     /api/projects/:id), the construction date, the address with a map
 *     link, and the client and the client's PM with call and e-mail icons.
 *     Clicking the written details opens the edit screen (#/jobs/:id/edit).
 *  2. One line each for Money, Schedule and Files that jumps to that tab.
 *     Money is passed only for people who may see it (financials.view), so
 *     the line is simply absent for crew and outside collaborators.
 *  3. Updates: the job's notes, one line per update. A new update is added
 *     as a dated line at the end; clicking the words opens them all to edit.
 * `glance` is { money, fileCount, openTab(key) } from jobScreen.
 */
/** "in 10 days", "tomorrow", "today", "3 days ago": how far a calendar day is from today. */
function awayWords(dayText) {
  const n = daysBetween(today(), dayText);
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

function jobSummary(job, labels, canEdit, reload, glance) {
  const patch = async (body) => {
    try {
      await api('PATCH', `/api/projects/${job.id}`, body);
    } catch (err) {
      toast(err.message);
    }
    await reload();
  };
  // A pill that is its own picker: one tap opens the choices.
  const pill = (name, kind, field, cls) => {
    const options = ofKind(labels, kind);
    const current = labelById(labels, job[field]);
    if (!current && (!canEdit || options.length === 0)) return null;
    // The chip names what it is ("Phase: Permits approved"), so an unset one is not mistaken for a button without meaning.
    const face = el('span', { class: current ? 'jc-chip small' : 'jc-chip small none', title: `${name}: ${current?.label ?? 'not set'}` }, el('span', {}, `${name}: ${current?.label ?? 'not set'}`));
    if (kind === 'phase' && current && PHASE_COLOR.test(current.color ?? '')) face.style.background = `${current.color}33`;
    if (!canEdit || options.length === 0) return face;
    const pick = el(
      'select',
      { 'aria-label': name, onchange: () => patch({ [field]: pick.value || null }) },
      el('option', { value: '' }, 'Not set'),
      byLabel(options).map((o) => el('option', { value: o.id, selected: o.id === job[field] }, o.label)),
    );
    face.classList.add('pick-over');
    face.append(pick);
    return face;
  };
  const edit = `#/jobs/${job.id}/edit`;
  // Written details lead to the edit screen for people who may change the job.
  // Only the written words open the edit form: a tap on the blank part of the row does nothing
  // (e.detail is 0 for a keyboard "click", which has no position and always counts).
  const words = (content, label) => (canEdit ? el('a', { class: 'js-words', href: edit, 'aria-label': label, title: label, onclick: (e) => { if (e.detail !== 0 && !onWords(e.currentTarget, e)) e.preventDefault(); } }, content) : el('span', { class: 'js-words' }, content));
  // Address in two lines: street, then city, state and ZIP. Jobs brought in from Monday.com often
  // carry the whole address in the street box as well as a city, so a street that already names
  // the city is split there instead of printing the city twice.
  const cityLine = [job.city, [job.state, job.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const cityAt = job.city ? (job.address ?? '').toLowerCase().indexOf(job.city.toLowerCase()) : -1;
  const street = cityAt > 0 ? job.address.slice(0, cityAt).replace(/[\s,]+$/, '') : job.address;
  const town = cityAt > 0 ? job.address.slice(cityAt) : cityLine;
  const place = [street, town].filter(Boolean).join(', ');
  const tags = [['Job number', job.jobNumber], ['Type', labelById(labels, job.typeId)?.label], ['Signature', labelById(labels, job.signatureStatusId)?.label], ['Completed', job.endDate && day(job.endDate)]].filter((t) => t[1]);
  // Job details as compact rows (owner's Option B, 2026-12-13): the label on the left, the value in
  // the middle, and one-tap actions on the right (directions beside the address, call and e-mail
  // beside each person), so nobody has to scroll back up to the quick actions. A missing phone or
  // e-mail simply leaves its button out. Tapping the written words still opens the edit form.
  const line = detailLine;
  // org: the person's company, written under the name (coordinators come from a client's head office).
  const who = (heading, name, phone, email, href, editLabel, org) => line(heading, [
    href ? el('a', { class: 'js-name', href }, name) : words(el('b', {}, name), editLabel),
    org && el('small', { class: 'js-sub' }, org),
    contactWords(phone, email),
  ],
  phone && iconButton('phone', `Call ${name}`, { href: telHref(phone) }),
  email && iconButton('mail', `E-mail ${name}`, { href: mailHref(email) }));
  const details = el(
    'section',
    { class: 'card job-sum job-facts detail-lines', 'aria-label': 'Job details' },
    // Photo sits on this first line (owner, 2026-12-17: the row of Call client / E-mail / Directions buttons was
    // removed, since each person and the address already carry their own call, e-mail and directions buttons).
    (job.startDate || canEdit || glance.photo) && line(
      job.startDate && job.startDate <= today() ? 'Started' : 'Starts',
      dateEdit(job, canEdit, reload),
      glance.photo && photoAct(job, reload),
      job.startDate && el('span', { class: 'jc-chip small' }, el('span', {}, awayWords(job.startDate))),
    ),
    (place || canEdit) && line('Address', words(place || 'Add', 'Edit address'),
      place && iconButton('pin', 'Directions', { href: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(place)}`, target: '_blank', rel: 'noopener' })),
    job.clientName ? who('Client', job.clientName, job.clientPhone, job.clientEmail, job.clientId && `#/clients/${job.clientId}`, 'Edit client') : canEdit && line('Client', words('Add', 'Edit client')),
    job.coordinatorId && job.coordinatorName && who('Coordinator', job.coordinatorName, job.coordinatorPhone, job.coordinatorEmail, `#/coordinators/${job.coordinatorId}`, null, job.coordinatorOrganization),
    job.clientPm && who('Client PM', job.clientPm, job.clientPmPhone, job.clientPmEmail, null, 'Edit client PM'),
  );

  // Schedule and money at a glance, each opening its tab.
  const money = glance.money;
  const contract = money?.contractAmountCents ?? null;
  const tasks = job.tasks ?? [];
  const next = tasks.find((t) => !t.isDone);
  const done = tasks.filter((t) => t.isDone).length;
  const bar = (cls, parts) => { const node = el('span', { class: `jc-bar ${cls}`.trim(), 'aria-hidden': 'true' }, parts.map(([c]) => el('i', { class: c }))); parts.forEach(([, width], i) => { node.children[i].style.width = `${Math.min(100, Math.max(0, width))}%`; }); return node; };
  const jump = (key, title, right, body) => el('button', { type: 'button', class: 'job-glance', 'aria-label': `${title}: open`, onclick: () => glance.openTab(key) }, el('span', { class: 'row' }, el('b', {}, title), el('span', { class: 'spacer' }), el('small', {}, right)), body);
  const glanceCard = el(
    'section',
    { class: 'card job-glances', 'aria-label': 'At a glance' },
    jump('schedule', 'To Do', tasks.length === 0 ? 'No steps yet' : `${done} of ${tasks.length} steps`, [
      tasks.length > 0 && bar('', [['', (done / tasks.length) * 100]]),
      next && el('small', {}, `Next: ${next.title}${next.dueDate ? `, ${day(next.dueDate)}` : ''}`),
    ]),
  );
  const moneyCard = money && jobMoneyCard(job, money, glance, bar);

  // What is changed less often sits in its own card: phase, board status, the awarded date and the job's labels.
  const more = el(
    'section',
    { class: 'card job-sum', 'aria-label': 'More about the job' },
    el('div', { class: 'js-row top js-chips' }, pill('Phase', 'phase', 'phaseId', 'jc-phase'), pill('Status', 'group', 'groupId', 'jc-status')),
    (job.awardedOn || canEdit) && el('div', { class: 'js-row' }, el('div', { class: 'js-fact' }, el('small', { class: 'jc-lab' }, 'Awarded'), dateEdit(job, canEdit, reload, 'awardedOn', 'Awarded date'))),
    tags.length > 0 && el('div', { class: 'js-row js-facts' }, tags.map(([heading, value]) => el('div', { class: 'js-fact' }, el('small', { class: 'jc-lab' }, heading), words(value, 'Edit job details')))),
    el('button', { type: 'button', class: 'js-row js-jump', 'aria-label': 'Files: open', onclick: () => glance.openTab('files') }, el('span', { class: 'js-words' }, 'Files', el('small', {}, glance.fileCount === 1 ? '1 file' : `${glance.fileCount} files`)), icon('chevDown')),
  );

  // Updates are the job's notes, stored as plain text, one line each, oldest first (adding appends a dated line).
  // On screen the owner wants the newest on top, each update under its own date header, and the box to add one
  // above them all. Lines before the first dated line (client, PM, phone…) are job facts and stay on top as written.
  const noteKey = `${job.id}:notes`;
  const lines = (job.notes ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const { facts, entries } = splitUpdates(lines);
  let updates = null;
  if (lines.length > 0 || canEdit) {
    let listing;
    if (canEdit && editing.has(noteKey)) {
      const box = el('textarea', { class: 'inplace', 'aria-label': 'Updates', rows: String(Math.max(lines.length + 1, 3)), maxlength: '4000' }, job.notes ?? '');
      let over = false;
      const finish = async (save) => {
        if (over) return;
        over = true;
        editing.delete(noteKey);
        if (save && box.value !== (job.notes ?? '')) return patch({ notes: box.value });
        await reload();
      };
      // Leaving the box saves; Escape puts the words back as they were.
      box.addEventListener('blur', () => finish(true));
      box.addEventListener('keydown', (e) => { if (e.key === 'Escape') finish(false); });
      setTimeout(() => box.focus(), 0);
      listing = [box];
    } else {
      const top = el('div', { class: 'js-notes' }, facts.map((l) => el('p', {}, l)));
      const log = el('div', { class: 'js-upds' }, [...entries].reverse().map((u) => el('article', { class: 'js-upd' },
        u.head && el('h4', { class: 'js-upd-head' }, u.head),
        u.text.map((t) => el('p', {}, t)))));
      if (canEdit) for (const part of [top, log]) editOnHold(part, () => { editing.add(noteKey); reload(); }, { words: null });
      listing = [top, log];
    }
    // The updates show only once there are some; adding one is the + at the lower right (owner, 2026-12-24), which
    // opens a small pop-up instead of a box on the page.
    if (lines.length > 0) updates = el('section', { class: 'card job-sum', 'aria-label': 'Updates' }, el('small', { class: 'jc-lab' }, 'Updates'), ...listing);
  }
  const addUpdate = canEdit && iconButton('plus', 'Add update', { class: 'primary fab', onclick: () => updateSheet(job, patch) });
  return [moneyCard, details, glanceCard, updates, more, addUpdate].filter(Boolean);
}

/**
 * The Job tab's office summary (owner, 2026-12-24, from the review mock-up): what the job is worth and where the money
 * stands, at the top of the Job tab, so the office need not open the Money tab to answer "has this been billed and
 * paid?". Reads what jobScreen already loaded: the board's totals (GET /api/project-money: received counts QuickBooks
 * too, the same figures as the job's card on the board), the payment lines and invoices (/api/projects/:id/payments,
 * /invoices) and the costs to date (Money > Job costs). Writes nothing itself: Record payment opens paymentSheet.
 * - Billed is the sum of the lines marked billed, as everywhere else (accounting.js, clients.js, job-costs.js).
 * - Outstanding is what is billed and not yet paid (waitingCents), so a job not yet invoiced shows nothing owed.
 * - "Days since invoiced" counts from the oldest unpaid billed line, not the due date: it is how long the client has
 *   had the bill, which is how the owner follows up.
 * - The figures open the Money tab; the invoice row opens the invoice itself (#/invoices/<id>) with its payments.
 */
function jobMoneyCard(job, money, glance, bar) {
  const whole = (cents) => `${cents < 0 ? '-' : ''}${dollars(Math.round(Math.abs(cents) / 100) * 100).replace(/\.00$/, '')}`;
  const contract = money.contractAmountCents ?? null;
  const lines = glance.payments ?? [];
  const changes = lines.filter((p) => p.isChangeOrder).reduce((sum, p) => sum + p.amountCents, 0);
  const billed = lines.filter((p) => p.billedOn).reduce((sum, p) => sum + p.amountCents, 0);
  const received = money.receivedCents ?? 0;
  const waiting = money.waitingCents ?? 0;
  // Pacific-time "today" (today()) against a plain date: whole days, never negative.
  const since = money.waitingSince ? Math.max(0, Math.round((Date.parse(today()) - Date.parse(money.waitingSince)) / 86400000)) : null;
  // The invoice to show: the whole-job one if any was sent, else the latest sent; drafts are not the client's bill.
  const sent = (glance.invoices ?? []).filter((i) => i.status === 'sent');
  const invoice = sent.find((i) => !i.paymentId) ?? sent.sort((a, b) => (b.issuedOn ?? '').localeCompare(a.issuedOn ?? ''))[0] ?? null;
  const fig = (label, value, sub, cls) => el('span', { class: 'jm-fig' }, el('small', {}, label), el('b', { class: cls ?? '' }, value), sub && el('small', {}, sub));
  const figures = el(
    'button',
    { type: 'button', class: 'jm-figs', 'aria-label': 'Money: open', onclick: () => glance.openTab('money') },
    fig('Contract', contract === null ? 'Not set' : whole(contract), changes > 0 ? `incl. ${whole(changes)} changes` : null),
    fig('Billed', whole(billed), invoice ? `Invoice ${invoice.number}` : billed === 0 ? 'Not invoiced yet' : null),
    fig('Collected', whole(received), received === 0 ? 'No payments yet' : null),
    fig('Outstanding', whole(waiting), waiting > 0 && since !== null ? (since === 0 ? 'Invoiced today' : `${since === 1 ? '1 day' : `${since} days`} since invoiced`) : null, waiting > 0 ? 'warn' : ''),
  );
  const paidShare = contract > 0 ? Math.min(100, (received / contract) * 100) : 0;
  const paid = contract > 0 && el('div', { class: 'jm-paid' },
    el('span', { class: 'row' }, el('small', {}, 'Paid'), el('small', {}, `${Math.round(paidShare)}%`)),
    bar('', [['', paidShare]]));
  // An invoice row carries no totals: a whole-job invoice is for the contract and is paid once nothing billed is
  // waiting; a one-line invoice is for its payment line and is paid once that line is.
  const line = invoice?.paymentId ? lines.find((p) => p.id === invoice.paymentId) : null;
  const amount = !invoice ? 0 : line ? line.amountCents : contract ?? 0;
  const isPaid = !invoice ? false : line ? line.paidCents >= line.amountCents : waiting <= 0 && received >= billed;
  const state = !invoice ? null : isPaid ? ['Paid', 'ok'] : invoice.dueOn && invoice.dueOn < today() ? ['Overdue', 'warn'] : ['Waiting', 'warn'];
  const invoiceRow = invoice && el(
    'a',
    { class: 'jm-invoice js-row', href: `#/invoices/${invoice.id}` },
    el('span', { class: 'jm-inv-words' }, el('b', {}, `Invoice ${invoice.number}${invoice.paymentId ? '' : ' · Whole job'}`),
      el('small', {}, [`Sent ${day(invoice.issuedOn)}`, invoice.dueOn && invoice.dueOn !== invoice.issuedOn && `due ${day(invoice.dueOn)}`, amount > 0 && whole(amount)].filter(Boolean).join(' · '))),
    el('span', { class: `jc-chip small jm-state ${state[1]}` }, el('span', {}, state[0])),
  );
  // Record payment shows only while something billed is still unpaid, as on the Money tab (owner, 2026-12-17).
  const canPay = glance.canEditMoney && contract !== null && waiting > 0 && received < contract;
  const actions = canPay && el('div', { class: 'actions' },
    el('button', { type: 'button', class: 'primary', onclick: () => paymentSheet(job, lines, glance.baseCents, glance.reload) }, 'Record payment'));
  // Profit as "contract less costs to date" (review, 2026-12-24): it is not profit until the job is paid and closed.
  const spent = glance.spentCents;
  const profit = contract > 0 && spent !== null && spent !== undefined && el('div', { class: 'jm-profit' },
    fig('Contract less costs to date', whole(contract - spent), null, contract - spent < 0 ? 'bad' : 'good'),
    fig('Costs to date', whole(spent)),
    fig('Margin', `${Math.round(((contract - spent) / contract) * 100)}%`));
  return el('section', { class: 'card job-money', 'aria-label': 'Money summary' }, figures, paid, invoiceRow, actions, profit);
}

/**
 * The Add update pop-up (the + on the Job tab). The words are kept on one stored line of the job's notes with the
 * day in front, so the notes read as a dated log (PATCH /api/projects/:id notes, through the Job tab's `patch`).
 * Enter adds; line breaks pasted in become spaces.
 */
function updateSheet(job, patch) {
  const box = el('textarea', { 'aria-label': 'New update', placeholder: 'What happened on the job?', maxlength: '1000', rows: '3', enterkeyhint: 'done', required: true });
  const add = () => {
    const text = box.value.replace(/\s+/g, ' ').trim();
    if (!text) return box.focus();
    sheet.close();
    patch({ notes: [...(job.notes ? [job.notes.trimEnd()] : []), `${day(today())}: ${text}`].join('\n') });
  };
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); add(); } });
  const form = el('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); add(); } },
    el('b', {}, 'Add update'), box,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Add'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Add update' }, form);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  box.focus();
}

/**
 * The Photo quick action on a job: one tap opens the camera, and each picture
 * taken is shrunk and saved to the job's "Site photos" folder
 * (POST /api/projects/:id/files, the same route the Files tab uses).
 * Anyone who can see the job may add site photos, crew included.
 */
function photoAct(job, reload) {
  const picker = el('input', {
    type: 'file',
    // No `capture`, so the phone offers the camera and the photo library alike.
    accept: 'image/*',
    multiple: true,
    hidden: true,
    'aria-label': 'Photo',
    onchange: async () => {
      try {
        for (const chosen of picker.files) {
          const file = await shrinkPhoto(chosen);
          if (file.size > FOLDER_FILE_BYTES) throw new Error(`${file.name} is over 25 MB.`);
          await uploadFile(`/api/projects/${job.id}/files`, 'photos', file);
        }
        toast('Saved to Site photos');
        await reload();
      } catch (err) {
        toast(err.message);
      }
    },
  });
  // The camera icon alone beside the start date (named for screen readers), opening the camera or the phone's pictures.
  return el('button', { type: 'button', class: 'js-photo', 'aria-label': 'Photo', title: 'Add photo', onclick: () => picker.click() }, icon('camera'), picker);
}

// Which cards are open for editing, as "<job id>:<card>". Kept while the job
// screen redraws after each change, so the pencil does not need tapping again.
const editing = new Set();
// Which "add" forms are open, the same way.
const adding = new Set();
/** The To Do card's chosen tab per job id: 'open' (default) or 'done'. */
const stepTab = new Map();

/** Draws the current screen again without jumping back to the top. */
async function redraw() {
  const y = window.scrollY;
  await route();
  window.scrollTo(0, y);
}

/** The round tick at the start of a row. People who may not change it see it as a picture. */
function tick(state, label, onclick) {
  const mark = state === 'done' ? icon('check') : null;
  return onclick
    ? el('button', { type: 'button', class: `tick ${state}`.trim(), 'aria-label': label, title: label, onclick }, mark)
    : el('span', { class: `tick ${state}`.trim(), role: 'img', 'aria-label': label }, mark);
}

/**
 * A step's day shown as words ("Jan 7", or a dash when not set) that opens
 * the phone's own date and time picker when tapped, with no edit step in
 * between. The real date box lies invisibly over the words and takes the tap
 * itself: iPhones only open a picker from a tap on the box, not from script.
 * A step always gets a day and a time together (crew plan their morning
 * around the time), so one picker sets both.
 */
function dateButton(date, time, label, onPick) {
  const input = el('input', {
    type: 'datetime-local',
    class: 'picker',
    value: date ? `${date}T${time ?? '07:00'}` : '',
    'aria-label': label,
    // Saved when the picker closes, not on every wheel turn while choosing.
    onblur: () => commit(),
    onchange: () => {
      // Desktop browsers have no "close": a full value is the answer.
      if (document.activeElement !== input) commit();
    },
    onclick: () => {
      // Desktop browsers open the picker only from its small icon; ask for it.
      try {
        input.showPicker();
      } catch {
        // Not supported: the tap on the box has already opened it.
      }
    },
  });
  const before = input.value;
  const commit = () => {
    if (input.value === before) return;
    const [d, t] = input.value.split('T');
    onPick(d ? { dueDate: d, dueTime: t.slice(0, 5) } : { dueDate: null });
  };
  // The day, with the time small under it, so the line beside it stays short.
  return el('span', { class: 'date-wrap' }, el('span', { class: 'date-btn', 'aria-hidden': 'true' }, date ? day(date) : '—', date && time && el('small', {}, clock(time))), input);
}

/** The heading row of a job card: title, extras, then the add and edit icons. */
function cardHead(title, key, canEdit, extras = [], addLabel = null, onAdd = null) {
  const toggle = (set) => () => {
    set.has(key) ? set.delete(key) : set.add(key);
    redraw();
  };
  // Title and chips wrap on the left; the icons stay in the top corner. The arrow (or a tap on the bar) folds the card.
  return foldable(title, el(
    'div',
    { class: 'head' },
    el('div', { class: 'row' }, el('h2', {}, title), extras),
    // With onAdd the + opens its own pop-up (popupForm); without, it shows the card's add form in place.
    canEdit && addLabel && iconButton('plus', addLabel, onAdd ? { onclick: onAdd } : { 'aria-pressed': String(adding.has(key)), onclick: toggle(adding) }),
  ));
}

/**
 * Makes a card's heading (or a section heading inside a card) fold what is under it (owner, 2026-12-11: long Costs,
 * Change orders and Payments lists). A tap anywhere on the heading that is not one of its own buttons folds or opens
 * it; the arrow is the keyboard's way in. The choice is remembered on this device by heading name (the same store as
 * the Jobs screen's sections), so Costs stays folded on every job until opened. CSS hides the rest of the card, or of
 * the .fold-sec around a section heading, while the heading has .folded; nothing is drawn again.
 */
function foldable(name, head) {
  const key = `card:${name}`;
  const arrow = el('button', { type: 'button', class: 'fold-arrow' });
  const set = (folded) => {
    head.classList.toggle('folded', folded);
    arrow.setAttribute('aria-expanded', String(!folded));
    arrow.setAttribute('aria-label', `${folded ? 'Open' : 'Fold'} ${name}`);
    arrow.replaceChildren(icon(folded ? 'chevRight' : 'chevDown'));
  };
  const flip = () => { const folded = !head.classList.contains('folded'); setFolded(key, folded); set(folded); };
  arrow.addEventListener('click', (e) => { e.stopPropagation(); flip(); });
  head.addEventListener('click', (e) => { if (e.target.closest('button, a, input, select, textarea, label, .pick-over, form')) return; flip(); });
  head.classList.add('fold-head');
  head.prepend(arrow);
  set(isFolded(key));
  return head;
}

/**
 * A card head with no pencil: its title is a link to the edit screen at `hash`.
 */
function holdHead(canEdit, hash, label, [title, ...extras]) {
  if (!canEdit) return el('div', { class: 'head' }, el('div', { class: 'row' }, title, extras));
  const link = el('a', { class: 'hold-title', href: hash, 'aria-label': label, title: label }, title);
  return el('div', { class: 'head' }, el('div', { class: 'row' }, link, extras));
}

/**
 * Adding in one row, used at the foot of a list: a box for the name, an
 * optional box for dollars, and a plus. Enter in the name moves to the
 * amount (or adds, when there is none); Enter in the amount or the plus adds.
 * onAdd(name, cents) does the saving; cents is null when the amount is left
 * blank and undefined is never passed (a figure that is not money is refused
 * here with a toast).
 */
function quickAdd({ label, placeholder, amount = false, onAdd }) {
  const name = el('input', { 'aria-label': label, placeholder, maxlength: '200', autocomplete: 'off', enterkeyhint: amount ? 'next' : 'done' });
  const money = amount ? el('input', { class: 'qa-amt', 'aria-label': `${label}: amount`, placeholder: '$', inputmode: 'decimal', autocomplete: 'off', enterkeyhint: 'done' }) : null;
  let busy = false;
  const add = async () => {
    const text = name.value.trim();
    if (!text) return name.focus();
    const cents = money ? parseDollars(money.value) : null;
    if (cents === undefined) { toast('Enter the amount as a number, for example 5000 or 5000.50.'); return money.focus(); }
    if (busy) return;
    busy = true;
    try {
      await onAdd(text, cents);
    } catch (err) {
      toast(err.message);
    }
    busy = false;
  };
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (money && name.value.trim()) money.focus(); else add(); } });
  money?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } });
  // The box is named by `label` ("New step") and the plus by `placeholder` ("Add a step"), so the two are told apart by name.
  return el('div', { class: 'quick-add' }, name, money, iconButton('plus', placeholder, { onclick: add }));
}

/**
 * An add form in a pop-up in the middle of the screen, with the cursor in its first box (owner, 2026-12-19: the Costs,
 * Change orders and Docs with Signature +
 * each opened a form inside the card; a centered window keeps the place on the page and is ready to type in). Save runs
 * onSave(form) and, once it succeeds, closes the pop-up and redraws the page; a failure stays on the pop-up with its
 * message. Cancel, Escape or a tap outside closes it without saving.
 */
function popupForm(title, fields, onSave, { redrawAfter = true } = {}) {
  const sheet = el('dialog', { class: 'who-sheet add-sheet', 'aria-label': title });
  const form = el(
    'form',
    {
      class: 'form add',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          await onSave(form);
          sheet.close();
          // A save that went on to another page (a document to sign opens its own page) needs no redraw here.
          if (redrawAfter) await redraw();
        });
      },
    },
    el('b', {}, title),
    fields,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')),
  );
  sheet.append(form);
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  // The first box that shows gets the cursor. It waits a turn so a caller can fill the form in first (a document written
  // as a change order shows its Amount box), and skips boxes hidden until a choice is made.
  setTimeout(() => [...form.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=file])')].find((i) => i.offsetParent !== null)?.focus(), 0);
  return sheet;
}

/** Which part of a money line opens its boxes when clicked: its whole face (name, note and amount). */
const LINE_HOLD = { words: '.face' };

/**
 * A money line opened for changes (by a click on it): its fields as boxes, Save and Cancel. Removing a line is done by
 * sliding it (lineSwipe), not here. `key` is the line's entry in `editing`;
 * save(form) sends the change.
 */
function lineEdit(key, name, fields, save, extras = [], remove = null) {
  const close = () => { editing.delete(key); return redraw(); };
  const form = el(
    'form',
    {
      class: 'form add line-edit',
      'aria-label': `Edit ${name}`,
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => { await save(form); await close(); });
      },
      onkeydown: (e) => { if (e.key === 'Escape') close(); },
    },
    fields,
    extras,
    el(
      'div',
      { class: 'actions' },
      el('button', { type: 'submit', class: 'primary' }, 'Save'),
      el('button', { type: 'button', onclick: close }, 'Cancel'),
      // The same removal the slide gesture offers, in plain sight for anyone who does not know the gesture.
      remove && el('span', { class: 'spacer' }),
      remove && iconButton('trash', `Delete ${name}`, { class: 'danger', onclick: remove }),
    ),
  );
  return form;
}

/**
 * Slide-to-delete for a table row (the desktop job grid): dragging the row to
 * the right moves it and uncovers a red delete button in the space it leaves.
 * The button lives in the row's first cell and is moved back by the same
 * distance, so it stays put while the row slides. Tab reaches it too.
 */
function swipeRow(canEdit, label, onDelete, tr) {
  if (!canEdit) return tr;
  const WIDTH = 68;
  const del = el('button', { type: 'button', class: 'jc-del row-del', 'aria-label': label, title: 'Delete', onclick: onDelete }, icon('trash'));
  tr.classList.add('swipe-row');
  // The row slides left like every other (swipeToDelete); the button sits in the last cell, on the right.
  tr.lastElementChild.append(del);
  let open = false;
  const set = (x, glide) => {
    tr.style.transition = del.style.transition = glide ? 'transform .15s ease' : 'none';
    tr.style.transform = x > 0 ? `translateX(${-x}px)` : '';
    del.style.transform = x > 0 ? `translateX(${x}px)` : '';
    tr.classList.toggle('sliding', x > 0);
  };
  const shut = (e) => {
    if (e && tr.contains(e.target)) return;
    open = false;
    set(0, true);
    document.removeEventListener('pointerdown', shut, true);
  };
  const show = () => {
    open = true;
    set(WIDTH, true);
    document.addEventListener('pointerdown', shut, true);
  };
  del.addEventListener('focus', () => { if (!open) show(); });
  del.addEventListener('blur', () => { if (open) shut(null); });
  tr.addEventListener('pointerdown', (down) => {
    if (down.button !== 0 || down.target.closest('select, input, button, a')) return;
    const from = open ? WIDTH : 0;
    let sideways = null;
    const move = (e) => {
      const dx = e.clientX - down.clientX;
      const dy = e.clientY - down.clientY;
      if (sideways === null && Math.abs(dx) + Math.abs(dy) > 8) sideways = Math.abs(dx) > Math.abs(dy);
      if (!sideways) return;
      e.preventDefault();
      set(Math.max(0, Math.min(WIDTH + 12, from - dx)), false);
    };
    const end = (e) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (!sideways) return;
      if (from - (e.clientX - down.clientX) > WIDTH / 2) show(); else shut();
    };
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  });
  return tr;
}

/**
 * A Settings row made of text boxes, made slidable: on a phone the row slides
 * left (from anywhere, boxes included) to uncover delete. The row's own
 * trash is kept in the page but never shown (class mouse-only): it holds the
 * delete action that the slide-out button presses.
 */
function slideLi(li, label) {
  const face = el('div', { class: `${li.className} face` });
  face.append(...li.childNodes);
  return el('li', { class: 'slide-li' }, swipeToDelete(face, label, () => face.querySelector('.mouse-only').click(), { fromInputs: true }));
}

/**
 * The face of a money line (tick, words, amount) wrapped so that sliding it
 * to the right uncovers the red delete button, the same way as a step on a
 * job card. People who may not change money get the plain face.
 */
/**
 * One compact detail row (owner's Option B, 2026-12-13), shared by the Job tab and the client profile
 * so both read the same: the label on the left, the value in the middle, one-tap actions (call,
 * e-mail, directions) on the right. Falsy icons are left out, so a missing phone or e-mail simply has
 * no button. Rows sit in a container with class "detail-lines" (styles.css lays them out as a grid).
 */
function detailLine(heading, value, ...icons) {
  return el('div', { class: 'js-row js-line' },
    el('small', { class: 'jc-lab' }, heading),
    el('div', { class: 'js-val' }, value),
    icons.some(Boolean) && el('span', { class: 'js-icons' }, icons.filter(Boolean)));
}

/** A person's phone and e-mail under their name: one line on wide screens, stacked on phones. */
function contactWords(phone, email) {
  return (phone || email) ? el('small', { class: 'js-sub js-contact' }, phone && el('span', {}, phone), email && el('span', {}, email)) : null;
}

function lineSwipe(canEdit, name, parts, onDelete, cls = 'line face') {
  const face = el('div', { class: cls }, parts);
  return canEdit ? swipeToDelete(face, `Delete ${name}`, onDelete) : face;
}

// --- Files clipped to a line ---------------------------------------------------
// A paper clip beside each step, payment and cost: grey with no file, amber
// with one. Reads /api/projects/:id/attachments; the server decides who may
// see or change which files (src/services/attachments.js).

// Which lines have their file list open, as "<kind>:<line id>".
const openClips = new Set();
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// File types the phone's file chooser offers for a clip.
const CLIP_TYPES = 'application/pdf,image/jpeg,image/png,.xlsx,.xls,.csv,text/csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Opens a file that needs the company header, so it cannot be a plain link.
    PDFs and pictures open in the browser; anything else (spreadsheets) is
    saved to the device under its own name. */
// --- Plans ---------------------------------------------------------------------------------------------------------
// A job's Plans tab: its plan sets, which open in the plan viewer to read, measure and ask about (public/plan-viewer.js).
// The owner wanted plans as a module of their own (2026-12-10); files elsewhere open as ordinary PDFs. A plan set is a
// job PDF with the company's Plans label (the starter label made for plans, legacy folder 'plans'; or, if that was
// renamed or removed, a label named for plans or drawings). Plan sets are kept out of Files (jobFilesCard leaves
// them out). Adding a plan set here uploads it with that label (POST /api/projects/:id/files?labels=, the same rules
// as any upload: crew may add to a label open to crew). Everyone who sees the job sees its plans, crew included.

/** The company's label for plan sets, or null when it has none. */
const plansLabel = (labels) => labels.find((l) => l.legacyFolder === 'plans') ?? labels.find((l) => /plan|drawing/i.test(l.name)) ?? null;

function plansCard(me, job, jobFiles, labels, reload) {
  const label = plansLabel(labels);
  const sets = label ? jobFiles.filter((f) => f.mime === 'application/pdf' && f.labelIds?.includes(label.id)) : [];
  const problem = el('div', {});
  const fail = (err) => problem.replaceChildren(notice(err.message, 'error'));
  const add = label && el('input', { type: 'file', accept: 'application/pdf,.pdf', 'aria-label': 'Add a plan set (PDF)', onchange: async (e) => {
    const file = e.target.files[0]; if (!file) return;
    try { await uploadFile(`/api/projects/${job.id}/files`, null, file, [label.id]); toast(`${file.name} added to Plans`); await reload(); } catch (err) { fail(err); }
  } });
  const open = (f) => openPlans(f, job, labels ?? []).catch(fail);
  // Deleting a plan set (owner, 2026-12-15): slide the card left to uncover Delete. People who run jobs, as for any
  // job file (the server checks again, DELETE /api/files/:id). The plan viewer's saved measurements go with it.
  const mayDelete = me.current.permissions.includes('projects.edit');
  const remove = async (f) => {
    if (!confirm(`Delete the plan set "${f.fileName}"?`)) return;
    try { await api('DELETE', `/api/files/${f.id}`); toast(`${f.fileName} deleted`); await reload(); } catch (err) { fail(err); }
  };
  const card = (f) => el('div', { class: 'card rfi-row plan-row', role: 'button', tabindex: '0', 'aria-label': `Open the plans ${f.fileName}`, onclick: () => open(f), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(f); } } },
    el('div', { class: 'bud-row' }, el('span', { class: 'file-icon pdf' }, icon('file')), el('b', { class: 'rfi-name' }, f.fileName)),
    el('div', { class: 'bud-meta' }, [f.addedOn && `Added ${day(f.addedOn)}`, f.addedBy, `${(f.sizeBytes / 1024 / 1024).toFixed(1)} MB`].filter(Boolean).join(' · ')));
  return el('section', { class: 'card', 'aria-label': 'Plans' },
    el('div', { class: 'bud-row' }, el('b', {}, 'Plans'), el('span', { class: 'meta' }, sets.length ? `${sets.length} plan ${sets.length === 1 ? 'set' : 'sets'}` : '')),
    problem,
    !label ? el('p', { class: 'meta' }, 'Add a label named Plans in Settings to keep plan sets here.')
      : sets.length ? el('div', { class: 'rfi-list' }, sets.map((f) => (mayDelete ? swipeToDelete(card(f), `Delete ${f.fileName}`, () => remove(f)) : card(f))))
        : el('p', { class: 'meta' }, 'No plans on this job yet. Add the plan set to read and measure it here, and ask questions about it.'),
    add && el('label', { class: 'button sm-upload' }, icon('up'), ' Add a plan set (PDF)', add));
}

/** Opens a job PDF in the plan viewer (public/plan-viewer.js, loaded only now). People who run jobs keep what they measure. */
async function openPlans(file, job = null, labels = []) {
  const { openPlanViewer } = await import('/plan-viewer.js');
  const canSave = Boolean(session?.current?.permissions.includes('projects.edit'));
  // Save copy: a picture of the marked-up part of a sheet goes into the job's files under Other; the plan PDF is untouched.
  const other = labels.find((l) => l.legacyFolder === 'other');
  const saveCopy = canSave && job && other ? (blob, name) => uploadFile(`/api/projects/${job.id}/files`, null, new File([blob], name, { type: 'image/jpeg' }), [other.id]) : null;
  await openPlanViewer({ fileId: file.id, fileName: file.fileName, canSave, saveCopy });
}

async function openFile(path, fileName) {
  const headers = {};
  const companyId = localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  const res = await fetch(path, { headers });
  if (!res.ok) throw new Error('The file could not be opened.');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  if (['application/pdf', 'image/jpeg', 'image/png'].includes(blob.type)) return location.assign(url);
  const link = el('a', { href: url, download: fileName });
  document.body.append(link);
  link.click();
  link.remove();
}

/** Phone photos are often over the 5 MB limit; shrink big ones to a size that
    still reads clearly (longest side 2000 px). Anything else is left alone. */
async function shrinkPhoto(file) {
  if (!file.type.startsWith('image/') || file.size < 1500000) return file;
  try {
    const picture = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(picture.width, picture.height));
    const canvas = el('canvas', { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) });
    canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    return blob ? new File([blob], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}

/**
 * The clip and file list for one line. Returns { clip, list }: the clip goes
 * beside the line's name, the list (or null) under the line.
 * @param ctx { job, files, reload, fail } shared by every line of the page (job is not needed for checks)
 */
function clipFor(ctx, kind, id, name, canEdit) {
  const column = { task: 'taskId', payment: 'paymentId', cost: 'costId', check: 'checkId' }[kind];
  // Checks have their own route because a check may have no job.
  const upload = (body) => (kind === 'check' ? api('POST', `/api/checks/${id}/attachments`, body) : api('POST', `/api/projects/${ctx.job.id}/attachments`, { ownerKind: kind, ownerId: id, ...body }));
  const files = ctx.files.filter((f) => f[column] === id);
  const key = `${kind}:${id}`;
  const picker = el('input', {
    type: 'file',
    accept: CLIP_TYPES,
    hidden: true,
    onchange: async () => {
      const chosen = picker.files[0];
      if (!chosen) return;
      try {
        const file = await shrinkPhoto(chosen);
        if (file.size > MAX_FILE_BYTES) throw new Error('Files can be up to 5 MB.');
        await upload({ fileName: file.name, fileBase64: await fileBase64(file) });
        // The files stay folded behind the paperclip (its number says how many); the list is only open if the person had opened it.
        await ctx.reload();
        toast(`Attached ${file.name}`);
      } catch (err) {
        ctx.fail(err);
      }
    },
  });
  const count = files.length === 1 ? '1 file' : `${files.length} files`;
  let clip;
  if (files.length > 0) {
    clip = iconButton('clip', `${name}: ${count}. Show`, { class: 'clip has', 'aria-expanded': String(openClips.has(key)), onclick: () => { openClips.has(key) ? openClips.delete(key) : openClips.add(key); (ctx.redraw ?? redraw)(); } });
    clip.append(el('small', {}, String(files.length)));
  } else if (canEdit) {
    // Nothing attached yet: one tap goes straight to choosing a file.
    clip = iconButton('clip', `Attach a file to ${name}`, { class: 'clip', onclick: () => picker.click() });
  } else {
    clip = el('span', { class: 'clip', role: 'img', 'aria-label': `${name}: no files` }, icon('clip'));
  }
  const list =
    files.length > 0 && openClips.has(key)
      ? el(
          'ul',
          { class: 'files', 'aria-label': `Files on ${name}` },
          files.map((f) =>
            el(
              'li',
              {},
              // Sliding the file's name to the right uncovers its delete button.
              lineSwipe(canEdit, f.fileName, [
                el('button', { type: 'button', class: 'link', onclick: () => openFile(`/api/attachments/${f.id}/file`, f.fileName).catch(ctx.fail) }, f.fileName),
                // A picture on a cost or a check can be read into its items once (ctx.receipts lists the photos already read).
                ctx.canRead && (kind === 'cost' || kind === 'check') && /\.(jpe?g|png|webp|gif|pdf)$/i.test(f.fileName) && (ctx.receipts ?? []).every((r) => r.attachmentId !== f.id) &&
                  iconButton('list', `Read the items on ${f.fileName}`, { onclick: async () => receiptSheet({ draft: await readReceipt(`/api/attachments/${f.id}/scan`), attachmentId: f.id, link: { projectId: ctx.job?.id ?? null, attachmentId: f.id, [kind === 'cost' ? 'costId' : 'checkId']: id }, newCost: false, onSaved: ctx.reload, markupPercent: ctx.markupPercent ?? 10 }) }),
              ], async () => {
                if (!confirm(`Remove the file "${f.fileName}"?`)) return;
                await api('DELETE', `/api/attachments/${f.id}`).catch(ctx.fail);
                await ctx.reload();
              }),
            ),
          ),
          canEdit && el('li', {}, iconButton('plus', `Attach another file to ${name}`, { onclick: () => picker.click() })),
        )
      : null;
  return { clip: [clip, picker], list };
}

/** The job's schedule: its steps in order, each with a tick and a date. One
    list replaces separate "scheduled" date and "delivered" status columns. */
function schedule(job, canEdit, reload, files, crew = []) {
  const problem = el('div', {});
  const act = async (work) => {
    try {
      await work();
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const patch = (task, change) => act(() => api('PATCH', `/api/tasks/${task.id}`, change));
  // The first step not yet done is the one in hand.
  const current = job.tasks.find((t) => !t.isDone);

  const clips = { job, files, reload, fail: (err) => problem.replaceChildren(notice(err.message, 'error')) };

  // Everyone active in the company can be given a step; those on the job come first. Steps carry a person only
  // once the server has the assignee column (migration 0051); until then the person picker and "@name" stay off.
  const assigns = job.tasks.some((t) => 'assigneeId' in t);
  const people = assigns ? [...crew].sort((a, b) => Number(b.assigned) - Number(a.assigned)) : [];
  // The person on a step, shown first in its line ("Adi · Due Fri"); people who may edit pick another there.
  const who = (task) => {
    if (!assigns) return null;
    const name = task.assigneeName ?? (canEdit ? 'Unassigned' : '');
    if (!canEdit) return name && el('span', {}, name, ' · ');
    const pick = el('select', { 'aria-label': `Who does ${task.title}`, onchange: () => patch(task, { assigneeId: pick.value || null }) },
      el('option', { value: '' }, 'Unassigned'),
      people.map((m) => el('option', { value: m.userId, selected: m.userId === task.assigneeId }, m.name)));
    return el('span', { class: `who pick-over${task.assigneeId ? '' : ' none'}` }, name, pick);
  };
  const item = (task) => {
    const filed = clipFor(clips, 'task', task.id, task.title, canEdit);
    // A step's date is either due (a reminder: it can be late) or noted (when something happened: never late).
    const noted = task.dateKind === 'noted' && Boolean(task.dueDate);
    const late = !task.isDone && !noted && task.dueDate && task.dueDate < today();
    const word = task.isDone ? 'Done' : noted ? 'Noted' : late ? 'Late' : task.dueDate === today() ? 'Today' : task.dueDate ? `Due ${day(task.dueDate)}` : 'No date';
    // One tap switches the kind; the date itself still opens its picker.
    const kind = canEdit && !task.isDone && task.dueDate && el('button', { type: 'button', class: noted ? 'kind-chip' : 'kind-chip due', 'aria-label': `${task.title}: the date is ${noted ? 'noted' : 'due'}. Switch to ${noted ? 'due' : 'noted'}.`, onclick: () => patch(task, { dateKind: noted ? 'due' : 'noted' }) }, el('span', {}, noted ? 'Noted' : 'Due'));
    const state = task.dueTime && !task.isDone ? `${word} · ${clock(task.dueTime)}` : word;
    // Under the name, for people who see the date button (day and time) and the Due/Noted tag: only what those
    // do not say (Done, Late, Today), so the line stays short.
    const brief = task.isDone ? 'Done' : late ? 'Late' : task.dueDate === today() ? 'Today' : '';
    // Held, a step's name opens as a box.
    const rowKey = `task:${task.id}`;
    const isEditing = canEdit && editing.has(rowKey);
    const node = el(
      'li',
      { class: 'line step-line' },
      // The bin is in the row, so the row is not slid sideways to delete as other lines are.
      lineSwipe(false, task.title, [
        tick(
          task.isDone ? 'done' : task === current ? 'now' : '',
          canEdit ? (task.isDone ? `Mark ${task.title} not done` : `Mark ${task.title} done`) : `${task.title}: ${state}`,
          canEdit && (() => patch(task, { isDone: !task.isDone })),
        ),
        el('div', { class: 'what' }, el('div', { class: 'title' }, el('b', {}, task.title), filed.clip), el('span', { class: 'sub' }, who(task), assigns && canEdit && (canEdit ? brief : state) && ' · ', el('span', { class: late ? 'flag' : '' }, canEdit ? brief : state))),
        kind,
        canEdit ? dateButton(task.dueDate, task.dueTime, `Date and time for ${task.title}`, (change) => patch(task, change)) : el('span', { class: 'when' }, task.dueDate ? day(task.dueDate) : '—'),
        !task.isDone && iconButton('mail', `E-mail about ${task.title}`, { href: mailAbout(job, task.title) }),
        canEdit && iconButton('trash', `Delete ${task.title}`, { class: 'del', onclick: () => remove(task, node) }),
      ]),
      filed.list,
      isEditing &&
        lineEdit(
          rowKey,
          task.title,
          el('label', {}, 'Step', el('input', { name: 'title', required: true, maxlength: 200, autocomplete: 'off', value: task.title })),
          (form) => api('PATCH', `/api/tasks/${task.id}`, { title: form.title.value }),
        ),
    );
    if (canEdit && !isEditing) editOnHold(node, () => { editing.add(rowKey); redraw(); }, LINE_HOLD);
    return node;
  };

  // Delete is a visible bin on every step; the step goes at once and Undo brings it back for a few seconds.
  const remove = (task, node) => {
    node.hidden = true;
    count();
    undoable(task.id, `Deleted "${task.title}"`, () => api('DELETE', `/api/tasks/${task.id}`), () => { node.hidden = false; count(); });
  };
  // "4 of 9" leaves out steps waiting to be deleted.
  const tally = el('span', { class: 'jb-chip static' });
  const count = () => { const left = job.tasks.filter((t) => !gone.has(t.id)); tally.textContent = `${left.filter((t) => t.isDone).length} of ${left.length}`; };

  // A new step in one line: "Install signage @Adi fri". What was understood shows as tags beside the box before it is added.
  const tags = el('div', { class: 'qa-tags', 'aria-live': 'polite' });
  const add = canEdit && quickAdd({
    label: 'New step',
    placeholder: 'Add a step',
    onAdd: (text) => {
      const step = readStep(text, people);
      // A dated step needs a time of day; 7:00 AM is the start of the site day, as the date picker offers.
      return act(() => api('POST', `/api/projects/${job.id}/tasks`, { title: step.title || text, dueDate: step.date, dueTime: step.date ? '07:00' : null, assigneeId: step.person?.userId ?? null }));
    },
  });
  if (add) add.querySelector('input').addEventListener('input', (e) => {
    const step = readStep(e.target.value, people);
    tags.replaceChildren(...[step.person && el('span', { class: 'qa-tag' }, icon('person'), step.person.name.split(/\s+/)[0]), step.date && el('span', { class: 'qa-tag' }, icon('calendar'), day(step.date))].filter(Boolean));
  });
  const all = job.tasks.filter((t) => !gone.has(t.id));
  count();

  // Done steps sit behind a second tab (Open | Done) so the list shows only what is left (owner, 2026-12-17). The chosen tab is
  // kept per job (stepTab) so ticking a step, which redraws the card, does not jump back to "Open".
  const view = stepTab.get(job.id) ?? 'open';
  const open = all.filter((t) => !t.isDone);
  const done = all.filter((t) => t.isDone);
  const shown = view === 'done' ? done : open;
  const tab = (key, label, n) => el('button', {
    type: 'button', role: 'tab', class: 'td-tab', 'aria-selected': String(view === key),
    onclick: () => { stepTab.set(job.id, key); redraw(); },
  }, label, el('span', { class: 'td-n' }, String(n)));
  const empty = view === 'done' ? 'No steps done yet.' : 'Nothing left to do.';

  return el(
    'section',
    { class: 'card', 'aria-label': 'To Do' },
    all.length > 0 && el('div', { class: 'td-head' }, el('div', { class: 'td-tabs', role: 'tablist', 'aria-label': 'Steps' }, tab('open', 'Open', open.length), tab('done', 'Done', done.length)), tally),
    problem,
    shown.length > 0 && el('ul', { class: 'lines', 'aria-label': view === 'done' ? 'Done' : 'To Do' }, shown.map(item)),
    all.length > 0 && shown.length === 0 && el('p', { class: 'muted td-empty' }, empty),
    view === 'open' && add,
    view === 'open' && tags,
  );
}

/** Who is on the job. Crew limited to "only assigned jobs" see a job only
    when they are listed here; the plus opens the whole team to tick. */
function crewCard(job, crew, canEdit, reload) {
  const key = `${job.id}:crew`;
  // The plus in the head opens the whole team to tick, and closes it again.
  const isEditing = canEdit && adding.has(key);
  const problem = el('div', {});
  const toggle = async (person) => {
    try {
      await api(person.assigned ? 'DELETE' : 'PUT', `/api/projects/${job.id}/crew/${person.userId}`);
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const on = crew.filter((c) => c.assigned);
  return el(
    'section',
    { class: 'card', 'aria-label': 'Crew' },
    cardHead('Crew', key, canEdit, [], 'Choose who is on this job'),
    problem,
    !isEditing && on.length > 0 && el('div', { class: 'row' }, on.map((c) => el('span', { class: 'chip' }, c.name))),
    isEditing &&
      el(
        'ul',
        { class: 'lines', 'aria-label': 'Team' },
        crew.map((c) =>
          el(
            'li',
            { class: 'line' },
            tick(c.assigned ? 'done' : '', c.assigned ? `Take ${c.name} off this job` : `Put ${c.name} on this job`, () => toggle(c)),
            el('div', { class: 'what' }, el('b', {}, c.name), el('span', {}, c.role === 'crew' ? `Crew · sees ${SCOPE_LABELS[c.jobScope].toLowerCase()}` : ROLE_LABELS[c.role] ?? c.role)),
          ),
        ),
      ),
  );
}

/** "#2318 · ABC Flooring", or just the payee when the check has no number. */
const checkTitle = (c) => (c.checkNumber ? `#${c.checkNumber} · ${c.payee}` : c.payee);

/** What the job has made so far: the contract (signed change orders are
    already added into it) less everything spent, costs and checks alike. */
/**
 * A job's numbers as QuickBooks holds them (read-only, GET /api/projects/:id/quickbooks):
 * its invoices with what is still owed, and cost lines by the account they were booked to.
 */
function quickbooksCards(books, paidHere = false) {
  const mark = () => el('span', { class: 'service-mark quickbooks small', 'aria-hidden': 'true' }, 'Q');
  // paidHere: the job's own payment lines are all received in Tectura. An invoice QuickBooks still shows open is then a
  // payment not yet applied there (owner, 2026-12-13: 8166's Apr 30 payment went into QuickBooks as a plain deposit, so
  // #1008 kept $12,911.81 open), not money owed: it says so instead of "Overdue".
  const state = (inv) => (inv.balanceCents <= 0 ? ['Paid', 'chip ok'] : paidHere ? ['Paid in Tectura', 'chip ok'] : inv.dueDate && inv.dueDate < today() ? ['Overdue', 'chip off'] : inv.balanceCents < inv.totalCents ? ['Part paid', 'chip'] : ['Open', 'chip tint']);
  const billed = books.invoices.reduce((sum, i) => sum + i.totalCents, 0);
  const owed = books.invoices.reduce((sum, i) => sum + i.balanceCents, 0);
  return [
    el(
      'section',
      { class: 'card', 'aria-label': 'QuickBooks invoices' },
      el('div', { class: 'row' }, mark(), el('h2', {}, 'Invoices'), el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(billed))),
      books.invoices.length > 0 && el('span', { class: 'pay' }, el('span', {}, `Paid ${dollars(paidHere ? billed : billed - owed)}`), bar(paidHere ? billed : billed - owed, billed)),
      paidHere && owed > 0 && el('p', { class: 'meta' }, `This job is paid in full in Tectura. QuickBooks still shows ${dollars(owed)} open: receive that payment against the invoice in QuickBooks, then sync.`),
      books.invoices.length === 0
        ? el('span', { class: 'meta' }, 'None')
        : el('ul', { class: 'lines' }, books.invoices.map((inv) => {
          const [label, cls] = state(inv);
          return el(
            'li',
            { class: 'line' },
            el('span', { class: 'what' }, el('b', {}, [inv.docNumber && `#${inv.docNumber}`, inv.memo].filter(Boolean).join(' · ') || 'Invoice'), el('span', {}, [inv.txnDate && day(inv.txnDate), inv.balanceCents > 0 && inv.dueDate && `due ${day(inv.dueDate)}`].filter(Boolean).join(' · '))),
            el('span', { class: cls }, label),
            el('span', { class: 'when amount' }, dollars(inv.totalCents)),
          );
        })),
    ),
    books.costs.length > 0 && el(
      'section',
      { class: 'card', 'aria-label': 'QuickBooks costs' },
      el('div', { class: 'row' }, mark(), el('h2', {}, 'Costs'), el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(books.costs.reduce((sum, c) => sum + c.amountCents, 0)))),
      el('ul', { class: 'lines' }, books.costs.map((c) => el('li', { class: 'line' }, el('span', { class: 'what' }, el('b', {}, c.category), el('span', {}, `${c.lines} ${c.lines === 1 ? 'line' : 'lines'}`)), el('span', { class: 'when amount' }, dollars(c.amountCents))))),
    ),
  ];
}

/** booksSpent: cost lines QuickBooks holds for the job, counted with the costs entered here. */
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

// A small lock instead of the words, to keep card heads on one line; the words are its label.
const hiddenChip = () => el('span', { class: 'hid', role: 'img', 'aria-label': 'Hidden from crew', title: 'Hidden from crew' }, icon('lock'));

/**
 * The Payments card on a job: the contract amount and the bills on it. Shown
 * only to people with financials.view. Bills are filled in from the company's
 * own milestones (Settings) or added by hand. Tapping a bill's tick moves it
 * one stage on: not billed -> billed -> received -> not billed.
 */
// How a payment was made, as shown on the job; the keys are the server's.
const PAID_BY = { check: 'Check', ach: 'ACH', card: 'Card', cash: 'Cash', other: 'Other' };
// The job whose "Record payment" form is open -> the line it was opened for ('' = oldest open).
const receiving = new Map();

// invoices: the job's invoices, or null when the Invoicing module is off.
// documents: the job's contracts and change orders, to show where each change order stands (sent, signed).
// spentCents: the job's costs so far, as Money > Job costs counts them (jobScreen), for the profit line.
/**
 * Milestone Payments on a job that already has payment lines (owner, 2026-12-13): shows the milestone lines to be added
 * (split from the contract as signed, baseCents, the same running-total rounding the server uses) and the job's
 * unbilled lines, ticked, that they take the place of (a "Balance" line usually covers the same money). Lines billed or
 * paid are listed as kept and cannot be ticked. Add sends the ticked ones as replaceIds (POST .../from-milestones).
 */
function milestoneSheet(missing, ownLines, baseCents, msTitle, fill) {
  let running = 0;
  let soFar = 0;
  const adds = missing.map((m) => { running += Math.round(m.percent * 100); const upTo = Math.round((baseCents * running) / 10000); const cents = upTo - soFar; soFar = upTo; return [msTitle(m), cents]; });
  const open = ownLines.filter((p) => !p.billedOn && !p.receivedOn && !p.paidCents);
  const kept = ownLines.filter((p) => !open.includes(p));
  const ticks = open.map((p) => el('input', { type: 'checkbox', value: p.id, checked: true }));
  const line = (words, cents, extra) => el('li', {}, el('span', {}, words), el('span', { class: 'spacer' }), extra, el('b', {}, dollars(cents)));
  const sheet = el('dialog', { class: 'who-sheet ms-sheet', 'aria-label': 'Milestone Payments' },
    el('div', { class: 'form' },
      el('b', {}, 'Milestone Payments'),
      el('small', { class: 'jc-lab' }, 'Adds'),
      el('ul', { class: 'ms-list' }, adds.map(([words, cents]) => line(words, cents))),
      open.length > 0 && el('small', { class: 'jc-lab' }, 'Replaces (not billed yet)'),
      open.length > 0 && el('ul', { class: 'ms-list' }, open.map((p, i) => el('li', {}, el('label', { class: 'check' }, ticks[i], el('span', {}, p.title)), el('span', { class: 'spacer' }), el('b', {}, dollars(p.amountCents))))),
      kept.length > 0 && el('small', { class: 'jc-lab' }, 'Keeps (billed or paid)'),
      kept.length > 0 && el('ul', { class: 'ms-list kept' }, kept.map((p) => line(p.title, p.amountCents))),
      el('div', { class: 'row' },
        el('button', { type: 'button', class: 'primary', onclick: () => { sheet.close(); fill(ticks.filter((t) => t.checked).map((t) => t.value)); } }, `Add ${adds.length}`),
        el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'))));
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

function paymentsCard(job, money, payments, canEdit, reload, files, milestones, receipts, invoices, booksReceived = 0, jobRx = { lines: [], markupPercent: 10 }, { documents = [], spentCents = 0, docTemplates = [] } = {}) {
  const key = `${job.id}:payments`;
  const contract = money.contractAmountCents;
  // With no contract entered yet the card opens ready to take one.
  // The contract box opens when the total in the head is clicked (there is no pencil).
  const isEditing = canEdit && (editing.has(key) || contract === null);
  // Part payments count, so this adds what has come in, not just finished lines.
  // booksReceived: what QuickBooks shows as paid on this job's invoices, so the total agrees with the Jobs card.
  // The lines and QuickBooks hold the same payments once a job is kept in both, so the larger counts, never the sum
  // (the Jobs list's rule, src/services/project-money.js listMoney); QuickBooks covers only what the lines do not.
  const onLines = payments.reduce((sum, p) => sum + p.paidCents, 0);
  const received = Math.max(onLines, booksReceived);
  const owed = payments.reduce((sum, p) => sum + (p.amountCents - p.paidCents), 0);
  // Money the client paid on QuickBooks invoices is not recorded on any line here, yet it is payment of
  // the job: it is laid against the lines in the order they are owed (the payments first, so the deposit
  // is settled first, then change orders). Shown only; nothing is written. Cents per line id.
  const fromBooks = new Map();
  let booksLeft = Math.max(booksReceived - onLines, 0);
  for (const p of [...payments.filter((x) => !x.isChangeOrder), ...payments.filter((x) => x.isChangeOrder)]) {
    const take = Math.min(Math.max(p.amountCents - p.paidCents, 0), booksLeft);
    if (take > 0) fromBooks.set(p.id, take);
    booksLeft -= take;
  }
  const problem = el('div', {});
  const act = async (work) => {
    try {
      await work();
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };

  // The job's amount is the contract plus its change orders: each change-order line raised the stored
  // amount when it was added (src/services/project-money.js). So the contract itself, as signed, is the
  // stored amount less the change-order lines. That is the figure shown as "Contract" and the one edited.
  const changeCents = payments.filter((p) => p.isChangeOrder).reduce((sum, p) => sum + p.amountCents, 0);
  const baseCents = contract === null ? null : Math.max(contract - changeCents, 0);
  const amount = el('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: baseCents === null ? '' : (baseCents / 100).toFixed(2) });
  const contractForm =
    isEditing &&
    el(
      'form',
      {
        class: 'form inline-2',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(contractForm, async () => {
            const cents = parseDollars(amount.value);
            if (cents === undefined) throw new Error('Enter the contract amount as a number, for example 125000 or 125000.50.');
            // What is typed is the contract itself; the change orders already on the job are added back, so they stay in the total.
            // The older payment-status label is kept as it was; this card no longer sets it.
            await api('PUT', `/api/projects/${job.id}/money`, { contractAmountCents: cents === null ? null : cents + changeCents, paymentStatusId: money.paymentStatusId });
            editing.delete(key);
            await reload();
          });
        },
      },
      el('label', {}, 'Contract amount ($)', amount),
      el('button', { type: 'submit', class: 'primary' }, 'Save'),
      contract !== null && el('button', { type: 'button', onclick: () => { editing.delete(key); redraw(); } }, 'Cancel'),
    );

  const clips = { job, files, reload, fail: (err) => problem.replaceChildren(notice(err.message, 'error')) };

  // A change order's way from price to money, always in view: Priced, Sent, Approved (the client signed its
  // change-order document), Billed, then Paid. Done steps are green, the one waiting is peach.
  const docOf = (p) => documents.find((d) => d.id === p.documentId);
  const signed = (p) => docOf(p)?.status === 'signed';
  const chain = (p, inBooks) => {
    const doc = docOf(p);
    const paid = Boolean(p.receivedOn) || inBooks;
    // Sent reads Viewed once the client has opened the signing page (email tracking, 2026-12-16).
    const steps = [['Priced', true], [doc?.viewedAt ? 'Viewed' : 'Sent', Boolean(doc)], ['Approved', doc?.status === 'signed'], [paid ? 'Paid' : 'Billed', Boolean(p.billedOn) || paid]];
    const next = steps.findIndex(([, done]) => !done);
    return el('span', { class: 'chain', 'aria-label': `${p.title}: ${next < 0 ? 'paid' : `waiting to be ${steps[next][0].toLowerCase()}`}` },
      steps.map(([word, done], n) => el('span', { class: done ? 'step ok' : n === next ? 'step on' : 'step', 'aria-hidden': 'true' }, word)));
  };
  const row = (p) => {
    // A line is opened for changes by clicking its words or amount.
    const rowKey = `pay:${p.id}`;
    const isEditing = canEdit && editing.has(rowKey);
    const filed = clipFor(clips, 'payment', p.id, p.title, canEdit);
    const mine = receipts.filter((r) => r.paymentId === p.id);
    const last = mine[mine.length - 1];
    const waited = p.billedOn && !p.receivedOn ? daysBetween(p.billedOn, today()) : 0;
    const how = last ? ` · ${[PAID_BY[last.method], last.reference].filter(Boolean).join(' ')}` : '';
    const invoice = invoices?.find((i) => i.paymentId === p.id);
    // With an invoice the line says where the invoice stands; a line still
    // waiting on its schedule step says which step will raise it.
    // What QuickBooks money covers of this line, and whether that (with payments recorded here) settles it.
    const books = fromBooks.get(p.id) ?? 0;
    const inBooks = !p.receivedOn && books > 0 && p.paidCents + books >= p.amountCents;
    const stage = p.receivedOn
      ? `Paid ${day(p.receivedOn)}${how}`
      : inBooks ? 'Paid · QuickBooks'
      : invoice
        ? (invoice.status === 'sent' ? `Sent ${day(invoice.issuedOn)}${invoice.dueOn && invoice.dueOn !== invoice.issuedOn ? ` · due ${day(invoice.dueOn)}` : ''}` : 'Ready to send')
        : p.billedOn
          ? `Billed ${day(p.billedOn)}`
          : invoices && p.invoiceStep ? `Invoice when ${p.invoiceStep}` : 'Not billed';
    const part = !p.receivedOn && !inBooks && p.paidCents + books > 0 ? ` · ${dollars(p.paidCents + books)} paid` : '';
    // A sent invoice's link works for 60 days from its last send, paid or not, unless cancelled (src/services/invoices.js,
    // "How long a link works"); only an ended link (cancelled or past 60 days) is worth a word here.
    const linkWords = invoice?.status === 'sent' && !p.receivedOn && !inBooks && !invoice.linkLive ? ' · link ended' : '';
    const state = `${invoice ? `Invoice ${invoice.number} · ` : ''}${stage}${linkWords}${part}`;
    // The paper plane sends the line's invoice to the client: one that is
    // waiting for approval, or a new one for a line with no step (a change
    // order). Sending one again is kept behind the pencil while its link still works; once the link has ended
    // (cancelled or past 60 days) the plane shows by itself, as sending again is then the next step (owner, 2026-12-14).
    // Sending again e-mails the same link and gives it 60 more days (owner, 2026-12-20).
    const canSend = canEdit && invoices && !p.receivedOn && !inBooks && p.amountCents > 0 && (invoice?.status !== 'sent' || !invoice.linkLive || isEditing);
    const sendInvoice = canSend &&
      iconButton('send', invoice?.status === 'sent' ? `Send invoice ${invoice.number} again` : `Send the invoice for ${p.title}`, {
        onclick: () => {
          act(async () => {
            const to = await whoToSend(job, `Send the invoice for "${p.title}"`, invoice?.dueOn);
            if (!to) return;
            const out = await api('POST', `/api/payments/${p.id}/invoice`, { to: to.picked, dueOn: to.dueOn });
            if (out.emailed) return toast(`Invoice ${out.invoice.number} sent`);
            // No email went out (no client email, or email is not set up):
            // hand the private link to the sender to share.
            const copied = await navigator.clipboard?.writeText(out.link).then(() => true, () => false);
            toast(copied ? `Invoice ${out.invoice.number} not emailed. Link copied.` : `Invoice ${out.invoice.number} not emailed`);
          });
        },
      });
    // Ends the client's link now; sending again makes a new one.
    const cancelLink = canEdit && invoice?.linkLive && !p.receivedOn && !inBooks &&
      iconButton('x', `Cancel the link to invoice ${invoice.number}`, {
        onclick: () => {
          if (!confirm(`Cancel the client's link to invoice ${invoice.number}? It stops working now; send the invoice again for a new link.`)) return;
          act(async () => { await api('POST', `/api/invoices/${invoice.id}/cancel-link`); toast('Link cancelled'); });
        },
      });
    // One tap moves a line on: not billed -> billed -> open the payment form
    // for it. A paid line is only undone with the pencil, so a slip of the
    // thumb cannot wipe a recorded payment.
    let label = `${p.title}: ${state}`;
    let onTap = null;
    if (inBooks) {
      // Settled in QuickBooks: nothing to bill or record here.
    } else if (canEdit && !p.billedOn) {
      label = `Mark ${p.title} billed`;
      onTap = () => act(() => api('PATCH', `/api/payments/${p.id}`, { billedOn: today() }));
    } else if (canEdit && !p.receivedOn) {
      label = `Record a payment for ${p.title}`;
      onTap = async () => { receiving.set(job.id, p.id); await reload(); showReceive(); };
    } else if (isEditing) {
      label = `Mark ${p.title} not billed`;
      onTap = () => {
        if (confirm(`Mark "${p.title}" not billed? Payments recorded on it are removed.`)) act(() => api('PATCH', `/api/payments/${p.id}`, { billedOn: null }));
      };
    }
    const taken = mine.length > 0 &&
      el(
        'ul',
        { class: 'files', 'aria-label': `Payments received for ${p.title}` },
        mine.map((r) => {
          const words = `${dollars(r.amountCents)} · ${day(r.receivedOn)} · ${[PAID_BY[r.method], r.reference].filter(Boolean).join(' ')}`;
          return el('li', {}, lineSwipe(true, `the payment of ${words}`, [el('span', {}, words)], () => confirm(`Remove the payment of ${words}?`) && act(() => api('DELETE', `/api/receipts/${r.id}`))));
        }),
      );
    const node = el(
      'li',
      { class: 'line' },
      lineSwipe(canEdit, p.title, [
        tick(p.receivedOn || inBooks ? 'done' : p.billedOn ? 'now' : '', label, onTap),
        el('div', { class: 'what' }, el('div', { class: 'title' }, el('b', {}, p.title), filed.clip, sendInvoice, cancelLink), el('span', { class: waited > WAITING_DAYS ? 'flag' : '' }, waited > WAITING_DAYS ? `${state} · waiting ${waited} days` : state)),
        el('span', { class: p.receivedOn || inBooks ? 'when amount' : 'when' }, dollars(p.amountCents), part && el('small', {}, `${dollars(p.amountCents - p.paidCents - books)} due`)),
        // A change order's steps take the row's full width under the words and amount, so they stay on one line on a phone.
        p.isChangeOrder && chain(p, inBooks),
      ], () => {
        // Removing a line also removes the payments recorded on it, so it asks first.
        if (confirm(`Remove the payment "${p.title}"?`)) act(() => api('DELETE', `/api/payments/${p.id}`));
      }),
      filed.list,
      // Opened: name and amount as boxes, and each recorded payment with its own remove.
      isEditing &&
        lineEdit(
          rowKey,
          p.title,
          el(
            'div',
            { class: 'grid-2' },
            el('label', {}, 'Name', el('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', value: p.title })),
            el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', value: (p.amountCents / 100).toFixed(2) })),
          ),
          (form) => api('PATCH', `/api/payments/${p.id}`, { title: form.title.value, amountCents: needDollars(form.amount.value, 'the amount') }),
          [taken],
        ),
    );
    // A change order opens its own page on a tap anywhere on its row except its own buttons (owner, 2026-12-16: "make
    // the whole card clickable to open the receipt to edit the CO"); a payment line still opens its boxes in place.
    if (p.isChangeOrder) {
      const face = node.querySelector('.face') ?? node;
      const open = () => go(`#/jobs/${job.id}/co/${p.id}`);
      face.classList.add('row-link');
      face.setAttribute('tabindex', '0');
      face.setAttribute('role', 'link');
      face.setAttribute('aria-label', `Open the change order ${p.title}`);
      face.addEventListener('click', (e) => { if (!e.target.closest('button, a, input, select, label, .tick')) open(); });
      face.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === face) { e.preventDefault(); open(); } });
    } else if (canEdit && !isEditing) editOnHold(node, () => { editing.add(rowKey); redraw(); }, LINE_HOLD);
    return node;
  };

  // "Record payment": what came in, when, how, and which line it is for.
  const open = payments.filter((p) => p.paidCents < p.amountCents);
  const receiveForm = () => {
    const chosen = receiving.get(job.id);
    const line = open.find((p) => p.id === chosen);
    const form = el(
      'form',
      {
        class: 'form add',
        'aria-label': 'Record payment',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(form, async () => {
            const photo = form.photo.files[0];
            const saved = await api('POST', `/api/projects/${job.id}/receipts`, {
              amountCents: needDollars(form.amount.value, 'the amount received'),
              receivedOn: form.receivedOn.value,
              method: form.method.value,
              reference: form.reference.value,
              paymentId: form.paymentId.value || undefined,
            });
            // The photo of the check is filed on the first line the money went to.
            if (photo) {
              const file = await shrinkPhoto(photo);
              await api('POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'payment', ownerId: saved.applied[0].paymentId, fileName: file.name, fileBase64: await fileBase64(file) });
            }
            receiving.delete(job.id);
            await reload();
          });
        },
      },
      el(
        'div',
        { class: 'grid-2' },
        el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: line ? ((line.amountCents - line.paidCents) / 100).toFixed(2) : '' })),
        el('label', {}, 'Date', el('input', { name: 'receivedOn', type: 'date', required: true, value: today() })),
      ),
      el(
        'div',
        { class: 'grid-2' },
        el('label', {}, 'Paid by', el('select', { name: 'method' }, Object.entries(PAID_BY).map(([value, words]) => el('option', { value }, words)))),
        el('label', {}, 'Check #', el('input', { name: 'reference', maxlength: 40, autocomplete: 'off', inputmode: 'numeric' })),
      ),
      el(
        'label',
        {},
        'Applies to',
        el('select', { name: 'paymentId' }, el('option', { value: '' }, 'Oldest open payment'), open.map((p) => el('option', { value: p.id, selected: p.id === chosen }, `${p.title} · ${dollars(p.amountCents - p.paidCents)} due`))),
      ),
      el('label', {}, 'Photo of check', el('input', { name: 'photo', type: 'file', accept: CLIP_TYPES })),
      el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => { receiving.delete(job.id); reload(); } }, 'Cancel')),
    );
    return form;
  };

  // The paper plane sends one invoice for the whole job: the contract and every change order (POST /api/projects/:id/invoice).
  const jobInvoice = invoices?.find((i) => !i.paymentId);
  const sendAll = canEdit && invoices && contract > 0 && received < contract && iconButton('send', jobInvoice?.status === 'sent' ? `Send invoice ${jobInvoice.number} again` : 'Send the full invoice', {
    onclick: () => {
      act(async () => {
        const to = await whoToSend(job, 'Send the full invoice', jobInvoice?.dueOn);
        if (!to) return;
        const out = await api('POST', `/api/projects/${job.id}/invoice`, { to: to.picked, dueOn: to.dueOn });
        if (out.emailed) return toast(`Invoice ${out.invoice.number} sent`);
        // No e-mail went out (no client e-mail, or e-mail is not set up): the private link is handed to the sender to share.
        const copied = await navigator.clipboard?.writeText(out.link).then(() => true, () => false);
        toast(copied ? `Invoice ${out.invoice.number} not emailed. Link copied.` : `Invoice ${out.invoice.number} not emailed`);
      });
    },
  });
  // The figures are in the strip below; the contract opens from its own figure there.
  // The plus beside the paper plane records money from the client (owner, 2026-12-11): paymentSheet.
  // Pay Invoice (owner, 2026-12-16; was Record Payment): records money received. Shown only while something is
  // actually waiting to be paid (owner, 2026-12-17): something has been billed (an invoice sent from Tectura, or a
  // line marked billed, as when it was invoiced in QuickBooks) and the job still has a balance. A check recorded by
  // hand does not close an invoice's link, so the balance is what hides it once the job is paid in full.
  const billedOut = (invoices ?? []).some((i) => i.status === 'sent') || payments.some((p) => p.billedOn && !p.receivedOn && p.paidCents < p.amountCents);
  const addPayment = canEdit && contract !== null && billedOut && received < contract && el('button', { type: 'button', class: 'primary pay-rec', title: 'Record the payment of the open invoice', onclick: () => paymentSheet(job, payments, baseCents, reload) }, 'Pay Invoice');
  // Milestone Payments, on every job (owner, 2026-12-13). With no milestones in Settings it leads there. With no
  // payment lines of the job's own yet, one tap splits the contract by the milestones. When the job has lines, it opens
  // milestoneSheet to show what is added and which unbilled lines (such as a "Balance") the milestones replace. It
  // hides once every milestone is on the job. Refusals show as a toast: the card's message spot sits in the Payments
  // section, which is hidden until the job has lines, so an error there went unseen.
  const ownLines = payments.filter((p) => !p.isChangeOrder);
  const msTitle = (m) => `${m.label} (${m.percent}%)`;
  const missing = milestones.filter((m) => !ownLines.some((p) => p.title.trim().toLowerCase() === msTitle(m).toLowerCase()));
  const fillMilestones = async (replaceIds) => {
    try {
      const before = new Set(payments.map((p) => p.id));
      const lines = await api('POST', `/api/projects/${job.id}/payments/from-milestones`, replaceIds ? { replaceIds } : undefined);
      const n = lines.filter((p) => !before.has(p.id)).length;
      toast(`${n} milestone payment${n === 1 ? '' : 's'} added`);
      await reload();
    } catch (err) { toast(err.message); }
  };
  const fromMilestones = canEdit && contract !== null && (milestones.length === 0
    ? el('a', { class: 'link', href: '#/settings/milestones' }, 'Set up Milestone Payments')
    : missing.length > 0 && el('button', { type: 'button', class: 'link', onclick: () => (ownLines.length === 0 ? fillMilestones() : milestoneSheet(missing, ownLines, baseCents, msTitle, fillMilestones)) }, 'Milestone Payments'));
  const head = cardHead('Amount', key, canEdit, [hiddenChip(), sendAll, addPayment]);
  // The full invoice, once sent: just "Invoice 12056" beside Milestone Payments (owner, 2026-12-16: "just add Invoice
  // xxxx and a link to that invoice, show a pop-up with view invoice or cancel invoice"). The pop-up says whether the
  // client's link still works (it does until the job is paid, 2026-12-14) and offers View invoice and, for people who
  // send invoices, Cancel invoice link.
  const invoiceSheet = () => {
    const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Invoice ${jobInvoice.number}` });
    const close = () => sheet.close();
    // Its emails' trail (delivered, opened, viewed) fills in once read.
    const trailSlot = el('div', {}, el('small', { class: 'meta' }, 'Loading email tracking…'));
    api('GET', `/api/projects/${job.id}/email-trail`, undefined, { fresh: true })
      .then((t) => trailSlot.replaceChildren(emailTrail(t.emails.filter((e) => e.refId === jobInvoice.id), t.views[jobInvoice.id])))
      .catch(() => trailSlot.replaceChildren());
    sheet.append(el('div', { class: 'form' },
      el('b', {}, `Invoice ${jobInvoice.number}`),
      el('small', { class: 'meta' }, jobInvoice.linkLive ? "The client's link works until the job is paid." : "The client's link was cancelled. Send the invoice again for a new one."),
      trailSlot,
      el('button', { type: 'button', class: 'primary', onclick: () => { close(); go(`#/invoices/${jobInvoice.id}`); } }, 'View invoice'),
      canEdit && jobInvoice.linkLive && el('button', { type: 'button', class: 'danger', onclick: () => {
        if (!confirm(`Cancel the client's link to invoice ${jobInvoice.number}? It stops working now; send the invoice again for a new link.`)) return;
        close();
        act(async () => { await api('POST', `/api/invoices/${jobInvoice.id}/cancel-link`); toast('Invoice link cancelled'); });
      } }, 'Cancel invoice link'),
      el('button', { type: 'button', onclick: close }, 'Close')));
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    sheet.showModal();
  };
  const invoiceLink = jobInvoice?.status === 'sent' && el('button', { type: 'button', class: 'link', onclick: invoiceSheet }, `Invoice ${jobInvoice.number}`);
  // What the total is made of: the contract (tap the figure to change it; no pencil, as on every in-place edit) and the change orders.
  const openContract = () => { editing.add(key); redraw(); };
  // Where the job stands, in one strip (the research: owners want this answer first). Change-order lines raise the
  // contract when they are added, so the contract here leaves out those the client has not signed yet: they are
  // "pending" until their change-order document is signed. Billed counts lines billed or paid; profit is the
  // contract with approved changes less the costs so far.
  const approvedCents = payments.filter((p) => p.isChangeOrder && signed(p)).reduce((sum, p) => sum + p.amountCents, 0);
  const pendingCents = changeCents - approvedCents;
  const agreed = contract === null ? null : contract - pendingCents;
  const billed = payments.filter((p) => p.billedOn || p.receivedOn).reduce((sum, p) => sum + p.amountCents, 0);
  const profit = agreed === null ? 0 : agreed - spentCents;
  // Whole dollars at a glance; each line below keeps its cents.
  const whole = (cents) => USD.format(Math.round(cents / 100)).replace(/\.00$/, '');
  const fig = (label, value, cls = '') => el('div', { class: `ms-fig ${cls}`.trim() }, el('small', {}, label), el('b', {}, value));
  const strip = contract !== null && !isEditing && el(
    'div',
    { class: 'ms', 'aria-label': 'Where the job stands' },
    el('div', { class: 'ms-hero' }, el('small', {}, 'Contract with approved changes'), el('b', {}, whole(agreed))),
    el('div', { class: 'ms-grid' },
      el('div', { class: 'ms-fig' }, el('small', {}, 'Contract'), canEdit ? el('button', { type: 'button', class: 'amt-edit', 'aria-label': 'Edit contract amount', onclick: openContract }, el('b', {}, whole(baseCents))) : el('b', {}, whole(baseCents))),
      fig('Approved changes', whole(approvedCents)),
      fig('Pending changes', whole(pendingCents), pendingCents !== 0 ? 'peach' : ''),
      fig('Billed', whole(billed)),
      fig('Received', whole(received)),
      fig('Cost to date', whole(spentCents)),
      fig('Profit', `${profit < 0 ? '− ' : ''}${whole(Math.abs(profit))}${agreed > 0 ? ` · ${Math.round((profit / agreed) * 100)}%` : ''}`, profit < 0 ? 'over' : '')),
    el('span', { class: 'pay' }, bar(received, agreed || contract), el('span', {}, `${whole(received)} received of ${whole(agreed)}`)),
  );
  // The amount card: the strip, or the contract box while it is being entered.
  const amountCard = el(
    'section',
    { class: 'card', 'aria-label': 'Amount' },
    head,
    // On its own line under the heading: squeezed in beside Pay Invoice it became a one-letter column on a phone.
    (fromMilestones || invoiceLink) && el('div', { class: 'row amt-ms' }, fromMilestones, invoiceLink),
    strip,
    contractForm,
  );
  // Change orders add to the contract and are not payments of it, so the two are listed
  // under their own headings, each with its own box for adding (POST /api/projects/:id/payments).
  const shares = payments.filter((p) => !p.isChangeOrder);
  const shareTotal = shares.reduce((sum, p) => sum + p.amountCents, 0);
  const changes = payments.filter((p) => p.isChangeOrder);
  const changeTotal = changes.reduce((sum, p) => sum + p.amountCents, 0);
  const unsentChanges = changes.filter((p) => !p.documentId);
  // Money received, one row per payment (owner, 2026-12-11: "full payment gets recorded here"): the receipts of one
  // payment (the same day, way and check or confirmation number) laid over several lines show as a single row with
  // their total. Lines it settled in full are not listed again under Payments; unpaid ones stay, to be billed.
  const paidGroups = [...sumBy(receipts, (r) => `${r.receivedOn}|${r.method}|${r.reference ?? ''}`)].map(([, g]) => g).sort((a, b) => b.rows[0].receivedOn.localeCompare(a.rows[0].receivedOn));
  const paidTotal = paidGroups.reduce((sum, g) => sum + g.total, 0);
  // A line paid in full by recorded payments is shown through its payment row; one marked paid without any (older
  // entries) keeps its own row, so no money drops out of sight.
  const byReceipts = (p) => receipts.filter((r) => r.paymentId === p.id).reduce((sum, r) => sum + r.amountCents, 0);
  const openShares = shares.filter((p) => !(p.amountCents > 0 && byReceipts(p) >= p.amountCents));
  const paidRow = (g) => {
    const r = g.rows[0];
    const how = [PAID_BY[r.method], r.reference && (r.method === 'check' ? `#${r.reference}` : r.reference)].filter(Boolean).join(' ');
    const covers = [...new Set(g.rows.map((x) => payments.find((p) => p.id === x.paymentId)).filter(Boolean).map((p) => (p.isChangeOrder ? 'co' : p.title)))];
    const coCount = g.rows.filter((x) => payments.find((p) => p.id === x.paymentId)?.isChangeOrder).length;
    const words = [`Paid ${day(r.receivedOn)}`, [...covers.filter((c) => c !== 'co'), coCount && `${coCount} change order${coCount === 1 ? '' : 's'}`].filter(Boolean).join(' + ')].filter(Boolean).join(' · ');
    return el('li', { class: 'line' },
      tick('done', `${how || 'Payment'} received`, null),
      el('div', { class: 'what' }, el('div', { class: 'title' }, el('b', {}, how || 'Payment')), el('span', {}, words)),
      el('span', { class: 'when amount' }, dollars(g.total)),
      canEdit && iconButton('trash', `Remove the payment ${how || ''} of ${dollars(g.total)}`, { onclick: () => {
        if (confirm(`Remove the payment ${how} of ${dollars(g.total)}? The lines it paid go back to unpaid.`)) act(async () => { for (const x of g.rows) await api('DELETE', `/api/receipts/${x.id}`); });
      } }));
  };
  const showPayments = shares.length > 0 || paidGroups.length > 0 || (canEdit && owed > 0 && receiving.has(job.id));
  const linesCard = contract !== null && el(
    'section',
    { class: 'card', 'aria-label': 'Payments' },
    // Payments shows once the job has payment lines (milestones or typed) or money received; until then it is hidden
    // (owner, 2026-12-12), and Milestone Payments sits on the Amount card instead.
    showPayments && el('div', { class: 'fold-sec' }, foldable('Payments', el(
      'div',
      { class: 'pay-head' },
      el('small', { class: 'jc-lab' }, 'Payments'),
      paidGroups.length > 0 ? el('span', { class: 'pay-sumup' }, `${paidGroups.length} · ${dollars(paidTotal)}`) : shares.length > 0 && el('span', { class: 'pay-sumup' }, `${shares.length} · ${dollars(shareTotal)}`),
    )),
    problem,
    // The payment form opens here, right under Record payment (or a billed line's circle, see onTap above), so it is
    // in view the moment it is asked for, not below a long list of change orders.
    canEdit && owed > 0 && receiving.has(job.id) && receiveForm(),
    // Payment lines split the contract; change orders have lines of their own. Lines that add up to more
    // than the contract usually mean a check was typed as a line (it belongs in Record payment).
    shareTotal > baseCents && baseCents > 0 && notice(`Payment lines add up to ${dollars(shareTotal)}, more than the contract (${dollars(baseCents)}). Payment lines are what you bill; change orders have their own lines. To enter money you received, use Pay Invoice.`, 'error'),
    (paidGroups.length > 0 || openShares.length > 0) && el('ul', { class: 'lines', 'aria-label': 'Payments' }, paidGroups.map(paidRow), openShares.map(row))),
    (changes.length > 0 || canEdit) && el('div', { class: 'fold-sec' },
      foldable('Change orders', el('div', { class: 'pay-head' }, el('small', { class: 'jc-lab' }, 'Change orders'),
        canEdit && contract !== null && iconButton('plus', 'Add a change order', { class: 'head-add', onclick: () => addChange() }),
        // One paper plane sends every change order not yet on a document to sign, in one pop-up (owner, 2026-12-12:
        // send them in bulk rather than one by one). It leaves once they are all on a document.
        canEdit && unsentChanges.length > 0 && iconButton('send', `Send ${unsentChanges.length} change order${unsentChanges.length === 1 ? '' : 's'} to sign`, { onclick: () => changeOrderSheet(job, documents, docTemplates, money, payments) }),
        // The count is left out on a phone (the rows are listed right under it) so the heading stays on one line.
        changes.length > 0 && el('span', { class: 'pay-sumup', 'aria-label': `${changes.length} change order${changes.length === 1 ? '' : 's'}, ${dollars(changeTotal)}` }, el('span', { class: 'sum-n' }, `${changes.length} · `), dollars(changeTotal)),
        )),
      changes.length > 0 && el('ul', { class: 'lines', 'aria-label': 'Change orders' }, changes.map(row))),
  );
  return [amountCard, linesCard].filter(Boolean);

  // The + beside "Change orders" opens this pop-up (popupForm): a typed change order, or the way to make one from receipt items.
  function addChange() {
    popupForm('Add a change order', [
      el('label', {}, 'Change order', el('input', { name: 'title', required: true, maxlength: 200, autocomplete: 'off', placeholder: 'Extra outlet in kitchen' })),
      el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00' })),
      // Receipt items not yet billed can make the change order instead, each item on its own line at cost plus the
      // markup (moved here from an icon in the heading, owner 2026-12-16).
      jobRx.lines.some((l) => !l.paymentId) && el('button', { type: 'button', class: 'link', onclick: (e) => { e.currentTarget.closest('dialog').close(); itemsPicker(job, jobRx, reload); } }, `Or make it from receipt items (${jobRx.lines.filter((l) => !l.paymentId).length} not billed)`),
    ], (form) => api('POST', `/api/projects/${job.id}/payments`, { title: form.title.value, amountCents: needDollars(form.amount.value, 'the change order'), changeOrder: true }));
  }
}

/**
 * Record a payment (Pay Invoice beside the paper plane on a job's Amount card; owner, 2026-12-11/16). One window: how it was
 * paid (check, ACH, credit card), what it pays (the contract and the change orders, each with what is still due,
 * both ticked), the total of what is ticked as the amount, and the check number or ACH confirmation. Saving lays
 * the amount over the ticked lines in order, one receipt per line (POST /api/projects/:id/receipts with paymentId),
 * which marks each line billed and paid. A job whose contract has no payment line yet gets one first
 * ("Contract", POST /api/projects/:id/payments) so the money has a line to land on.
 */
function paymentSheet(job, payments, baseCents, reload) {
  const due = (p) => Math.max(0, p.amountCents - p.paidCents);
  const shares = payments.filter((p) => !p.isChangeOrder);
  const changes = payments.filter((p) => p.isChangeOrder && due(p) > 0);
  const missing = Math.max(0, (baseCents ?? 0) - shares.reduce((sum, p) => sum + p.amountCents, 0));
  const contractDue = shares.reduce((sum, p) => sum + due(p), 0) + missing;
  const changeDue = changes.reduce((sum, p) => sum + due(p), 0);
  const money = (cents) => (cents / 100).toFixed(2);
  const pick = (name, words, cents) => el('label', { class: 'who-row' }, el('input', { type: 'checkbox', name, checked: cents > 0, disabled: cents <= 0, onchange: () => sum() }), el('span', {}, el('b', {}, words), el('small', {}, cents > 0 ? `${dollars(cents)} due` : 'Nothing due')));
  const method = el('select', { name: 'method', onchange: () => { refLabel.firstChild.textContent = REF_WORDS[method.value]; } }, [['check', 'Check'], ['ach', 'ACH'], ['card', 'Credit card']].map(([v, w]) => el('option', { value: v }, w)));
  const REF_WORDS = { check: 'Check #', ach: 'ACH confirmation #', card: 'Card confirmation #' };
  const total = el('b', { class: 'pay-total' });
  const amount = el('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', required: true });
  const ref = el('input', { name: 'reference', maxlength: 40, autocomplete: 'off' });
  const refLabel = el('label', {}, 'Check #', ref);
  const problem = el('div', {});
  // Who gets an e-mailed confirmation (the job's own people, as for an invoice): the client and the client PM are
  // ticked at first; untick everyone to send none.
  const receiptTo = el('div', { class: 'who-list' }, el('small', { class: 'meta' }, 'Loading…'));
  api('GET', `/api/projects/${job.id}/recipients`).then((people) => {
    const first = people.findIndex((r) => r.what !== 'Client PM');
    receiptTo.replaceChildren(...(people.length ? people.map((r, i) => el('label', { class: 'who-row' },
      el('input', { type: 'checkbox', name: 'receiptTo', value: r.email, checked: i === first || r.what === 'Client PM' }),
      el('span', {}, el('b', {}, r.name), el('small', {}, `${r.what} · ${r.email}`)))) : [el('small', { class: 'meta' }, 'No e-mail address on this job or its client.')]));
  }, () => receiptTo.replaceChildren());
  const form = el('form', { class: 'form' });
  const sum = () => {
    const cents = (form.contract?.checked ? contractDue : 0) + (form.changes?.checked ? changeDue : 0);
    total.textContent = dollars(cents);
    amount.value = cents > 0 ? money(cents) : '';
  };
  form.append(
    el('b', {}, 'Record a payment'),
    el('label', {}, 'Paid by', method),
    el('div', { class: 'who-list' }, pick('contract', 'Contract', contractDue), pick('changes', `Change orders${changes.length ? ` (${changes.length})` : ''}`, changeDue)),
    el('div', { class: 'row pay-sum' }, el('span', {}, 'Total'), total),
    el('div', { class: 'grid-2' }, el('label', {}, 'Amount ($)', amount), el('label', {}, 'Date', el('input', { name: 'receivedOn', type: 'date', required: true, value: today() }))),
    refLabel,
    el('b', { class: 'pay-to' }, 'Send a confirmation to'),
    receiptTo,
    problem,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')),
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(form, async () => {
      let left = needDollars(amount.value, 'the amount');
      const ticked = (form.contract.checked ? contractDue : 0) + (form.changes.checked ? changeDue : 0);
      if (!form.contract.checked && !form.changes.checked) throw new Error('Tick what this payment is for.');
      if (left > ticked) throw new Error(`That is more than is due on what is ticked (${dollars(ticked)}).`);
      // The lines the money lands on, contract first, then change orders, oldest first.
      const lines = [];
      if (form.contract.checked) {
        lines.push(...shares.filter((p) => due(p) > 0));
        if (missing > 0) lines.push(await api('POST', `/api/projects/${job.id}/payments`, { title: 'Contract', amountCents: missing }));
      }
      if (form.changes.checked) lines.push(...changes);
      for (const line of lines) {
        if (left <= 0) break;
        const part = Math.min(left, due(line));
        if (part <= 0) continue;
        await api('POST', `/api/projects/${job.id}/receipts`, { amountCents: part, receivedOn: form.receivedOn.value, method: method.value, reference: ref.value, paymentId: line.id });
        left -= part;
      }
      // The confirmation e-mail: the payment is already saved, so a failure here is said, not thrown.
      const to = [...form.querySelectorAll('input[name="receiptTo"]:checked')].map((b) => b.value);
      let words = 'Payment recorded';
      if (to.length) {
        try {
          const out = await api('POST', `/api/projects/${job.id}/payment-receipt`, { to, amountCents: needDollars(amount.value, 'the amount'), receivedOn: form.receivedOn.value, method: method.value, reference: ref.value });
          words = out.emailed ? `Payment recorded · confirmation sent to ${out.emailed}` : 'Payment recorded · confirmation not e-mailed (e-mail is not set up)';
        } catch (err) { words = `Payment recorded · confirmation not sent: ${err.message}`; }
      }
      sheet.close();
      toast(words);
      await reload();
    });
  });
  const sheet = el('dialog', { class: 'who-sheet pay-sheet', 'aria-label': 'Record a payment' }, form);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sum();
  sheet.showModal();
  amount.focus();
}

/** Brings the opened Record payment form into view with the keyboard in its amount box. */
function showReceive() {
  const form = document.querySelector('form[aria-label="Record payment"]');
  form?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  form?.amount?.focus({ preventScroll: true });
}


/**
 * The send panel for an invoice (the paper plane on the Amount card and on each payment line). Asks who gets it (when
 * the client has more than one person on file) and the due date (0065; owner, 2026-12-13). The date starts at the
 * invoice's own due date when it is being sent again, else the client's payment terms counted from today
 * (GET /api/projects/:id/invoice-due; "Net 30" = 30 days, none = today, "Due on receipt"). Quick chips set the usual
 * terms in one tap. Resolves { picked, dueOn } or null when cancelled.
 */
async function whoToSend(job, question, currentDue) {
  const [people, start] = await Promise.all([
    api('GET', `/api/projects/${job.id}/recipients`).catch(() => []),
    currentDue ? { dueOn: currentDue } : api('GET', `/api/projects/${job.id}/invoice-due`).catch(() => ({ dueOn: today() })),
  ]);
  const now = today();
  const plus = (days) => { const [y, m, d] = now.split('-').map(Number); const t = new Date(y, m - 1, d + days); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
  return new Promise((resolve) => {
    const boxes = people.length > 1 ? people.map((r, i) => el('label', { class: 'who-row' }, el('input', { type: 'checkbox', value: r.email, checked: i === 0 }), el('span', {}, el('b', {}, r.name), el('small', {}, `${r.what} · ${r.email}`)))) : [];
    const due = el('input', { type: 'date', name: 'dueOn', required: true, min: now, value: start.dueOn < now ? now : start.dueOn, 'aria-label': 'Due date' });
    const chip = (words, days) => el('button', { type: 'button', class: 'filter', 'aria-pressed': String(due.value === plus(days)), onclick: () => { due.value = plus(days); paint(); } }, words);
    const chips = el('div', { class: 'filters due-chips', role: 'group', 'aria-label': 'Usual terms' });
    const paint = () => chips.replaceChildren(chip('On receipt', 0), chip('Net 15', 15), chip('Net 30', 30), chip('Net 45', 45));
    due.addEventListener('input', paint);
    paint();
    const sheet = el(
      'dialog',
      { class: 'who-sheet', 'aria-label': 'Send invoice' },
      el('form', { method: 'dialog', class: 'form' },
        el('b', {}, question),
        boxes.length > 0 && el('small', { class: 'jc-lab' }, 'Send to'),
        boxes,
        people.length === 1 && el('span', { class: 'meta' }, `To ${people[0].name} · ${people[0].email}`),
        el('label', {}, 'Due date', due),
        chips,
        el('div', { class: 'row' }, el('button', { type: 'submit', value: 'send', class: 'primary' }, 'Send'), el('button', { type: 'submit', value: 'cancel', formnovalidate: true }, 'Cancel')),
      ),
    );
    sheet.addEventListener('close', () => {
      const picked = boxes.map((b) => b.querySelector('input')).filter((b) => b.checked).map((b) => b.value);
      sheet.remove();
      if (sheet.returnValue !== 'send') return resolve(null);
      if (boxes.length > 0 && picked.length === 0) { toast('Tick at least one person'); return resolve(null); }
      resolve({ picked, dueOn: due.value });
    });
    document.body.append(sheet);
    sheet.showModal();
  });
}

/**
 * Picks receipt items for a change order (a sheet over the Money tab). Lists the job's receipt lines that are on
 * no change order yet; the ticked ones are priced at cost plus the markup (the company's usual figure, changeable
 * here) and saved as one change-order line with each item kept (POST /api/projects/:id/payments). The client
 * later sees the items at their marked-up prices on the change order and the invoice, never the markup itself.
 */
function itemsPicker(job, jobRx, reload, name = 'Materials') {
  const open = jobRx.lines.filter((l) => !l.paymentId);
  const boxes = open.map((l) => el('label', { class: 'who-row' }, el('input', { type: 'checkbox', value: l.id, checked: true }), el('span', {}, el('b', {}, l.description), el('small', {}, `${l.supplier} · ${day(l.date)} · ${l.qty} × ${dollars(l.unitCents)}`)), el('b', { class: 'pick-amt' }, dollars(Math.round(l.qty * l.unitCents)))));
  const title = el('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', value: name.slice(0, 120) });
  const markup = el('input', { name: 'markup', inputmode: 'decimal', autocomplete: 'off', value: String(jobRx.markupPercent ?? 10) });
  const cost = el('b', {});
  const total = el('b', {});
  const problem = el('div', {});
  const picked = () => open.filter((l, i) => boxes[i].querySelector('input').checked);
  const percent = () => { const m = Number(markup.value); return markup.value.trim() !== '' && m >= 0 && m <= 500 ? m : null; };
  const sums = () => {
    const m = percent() ?? 0;
    cost.textContent = dollars(picked().reduce((n, l) => n + Math.round(l.qty * l.unitCents), 0));
    // The same sum the server makes: each item's price with the markup, rounded to the cent, times its quantity.
    total.textContent = dollars(picked().reduce((n, l) => n + Math.round(l.qty * Math.round((l.unitCents * (100 + m)) / 100)), 0));
  };
  const form = el(
    'form',
    { method: 'dialog', class: 'form', oninput: sums },
    el('b', {}, 'Change order from receipt items'),
    problem,
    el('label', {}, 'Name', title),
    boxes,
    el('div', { class: 'row rx-sum' }, el('span', {}, 'Cost'), el('span', { class: 'spacer' }), cost),
    el('label', { class: 'row rx-sum' }, el('span', {}, 'Markup (%)'), el('span', { class: 'spacer' }), markup),
    el('div', { class: 'row rx-sum pick-total' }, el('span', {}, 'Change order'), el('span', { class: 'spacer' }), total),
    el('div', { class: 'row' }, el('button', { type: 'submit', value: 'save', class: 'primary' }, 'Save'), el('button', { type: 'submit', value: 'cancel', formnovalidate: true }, 'Cancel')),
  );
  const sheet = el('dialog', { class: 'who-sheet rx-sheet', 'aria-label': 'Change order from receipt items' }, form);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    try {
      if (picked().length === 0) throw new Error('Tick at least one item.');
      if (percent() === null) throw new Error('Enter the markup as a percentage, for example 10.');
      await api('POST', `/api/projects/${job.id}/payments`, { title: title.value, changeOrder: true, receiptLineIds: picked().map((l) => l.id), markupPercent: percent() });
      sheet.close('saved');
      toast('Change order added');
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  sums();
}

/**
 * A change order's own page (#/jobs/<id>/co/<payment id>; owner, 2026-12-16: "make the whole card clickable to open the
 * receipt to edit the CO"). Opened from its row on the job's Money tab. Its name and amount, where it stands (sent to
 * sign, signed, billed, paid), and, when the job has receipt items, which items it charges for: tick or untick items and
 * set the markup, and the amount is worked out as the server does (each item's cost plus the markup per unit, rounded
 * to the cent). Save sends PATCH /api/payments/:id (with receiptLineIds and markupPercent when items are used). Reads the
 * job, its payments, receipt items and documents. Money editors change it; other money people see it.
 */
async function changeOrderScreen(me, jobId, paymentId) {
  const can = (perm) => me.current.permissions.includes(perm);
  if (!can('financials.view')) return go(`#/jobs/${jobId}`);
  const canEdit = can('financials.edit');
  const [job, payments, jobRx, documents] = await Promise.all([
    api('GET', `/api/projects/${jobId}`),
    api('GET', `/api/projects/${jobId}/payments`),
    api('GET', `/api/projects/${jobId}/receipt-items`).catch(() => ({ lines: [], markupPercent: 10 })),
    has('documents') ? api('GET', `/api/projects/${jobId}/documents`).catch(() => []) : [],
  ]);
  const p = payments.find((x) => x.id === paymentId && x.isChangeOrder);
  pageTab[`job:${jobId}`] = 'money';
  const back = { href: `#/jobs/${jobId}`, label: job.name };
  if (!p) return show(header('Change order', me, back), nav('jobs'), el('main', { class: 'main narrow' }, notice('This change order is not on the job any more.', 'error')));
  const doc = documents.find((d) => d.id === p.documentId);
  const problem = el('div', {});
  // The items it can charge for: its own, then the job's items not on any change order.
  const items = jobRx.lines.filter((l) => l.paymentId === p.id || !l.paymentId);
  const boxes = new Map(items.map((l) => [l.id, el('input', { type: 'checkbox', value: l.id, checked: l.paymentId === p.id, disabled: !canEdit, 'aria-label': l.description })]));
  const prices = new Map(items.map((l) => [l.id, el('b', { class: 'pick-amt' })]));
  const title = el('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', value: p.title, readOnly: !canEdit });
  const amount = el('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', value: (p.amountCents / 100).toFixed(2), readOnly: !canEdit });
  const markup = el('input', { name: 'markup', inputmode: 'decimal', autocomplete: 'off', value: String(p.markupPercent ?? jobRx.markupPercent ?? 10), readOnly: !canEdit });
  const cost = el('b', {});
  const total = el('b', {});
  const ticked = () => items.filter((l) => boxes.get(l.id).checked);
  const percent = () => { const m = Number(markup.value); return markup.value.trim() !== '' && m >= 0 && m <= 500 ? m : null; };
  // The same sum the server makes: each item's price with the markup, rounded to the cent, times its quantity.
  const priced = (l, m) => Math.round(l.qty * Math.round((l.unitCents * (100 + m)) / 100));
  const usesItems = () => ticked().length > 0;
  const sums = () => {
    const m = percent() ?? 0;
    cost.textContent = dollars(ticked().reduce((n, l) => n + Math.round(l.qty * l.unitCents), 0));
    total.textContent = dollars(ticked().reduce((n, l) => n + priced(l, m), 0));
    for (const l of items) prices.get(l.id).textContent = dollars(priced(l, m));
    // With items ticked the amount is theirs; with none it is typed.
    amount.readOnly = !canEdit || usesItems();
    if (usesItems()) amount.value = (ticked().reduce((n, l) => n + priced(l, m), 0) / 100).toFixed(2);
  };
  const where = [
    doc ? (doc.status === 'signed' ? `Signed by ${doc.signedName}` : doc.viewedAt ? 'Sent to sign · viewed' : 'Sent to sign') : 'Not sent to sign',
    p.receivedOn ? `Paid ${day(p.receivedOn)}` : p.billedOn ? `Billed ${day(p.billedOn)}` : 'Not billed',
  ].join(' · ');
  const form = el('form', { class: 'form', oninput: sums, onsubmit: (e) => {
    e.preventDefault();
    submitting(form, async () => {
      try {
        const body = { title: title.value };
        if (usesItems() || items.some((l) => l.paymentId === p.id)) {
          if (usesItems() && percent() === null) throw new Error('Enter the markup as a percentage, for example 10.');
          Object.assign(body, { receiptLineIds: ticked().map((l) => l.id), markupPercent: percent() ?? 0 });
        }
        if (!usesItems()) body.amountCents = needDollars(amount.value, 'the change order');
        await api('PATCH', `/api/payments/${p.id}`, body);
        toast('Change order saved');
        go(`#/jobs/${jobId}`);
      } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
    });
  } },
  problem,
  doc?.status === 'signed' && notice('The client signed this change order. If you change the amount, send it to sign again.'),
  el('label', {}, 'Name', title),
  el('label', {}, 'Amount ($)', amount),
  items.length > 0 && el('div', { class: 'co-items', 'aria-label': 'Receipt items' },
    el('small', { class: 'jc-lab' }, 'Receipt items'),
    items.map((l) => el('label', { class: 'who-row' }, boxes.get(l.id), el('span', {}, el('b', {}, l.description), el('small', {}, `${l.supplier} · ${day(l.date)} · ${l.qty} × ${dollars(l.unitCents)} cost`)), prices.get(l.id))),
    el('div', { class: 'row rx-sum' }, el('span', {}, 'Cost'), el('span', { class: 'spacer' }), cost),
    el('label', { class: 'row rx-sum' }, el('span', {}, 'Markup (%)'), el('span', { class: 'spacer' }), markup),
    el('div', { class: 'row rx-sum pick-total' }, el('span', {}, 'Change order'), el('span', { class: 'spacer' }), total)),
  canEdit && el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('a', { class: 'button', href: `#/jobs/${jobId}` }, 'Cancel')));
  show(header(p.title, me, back), nav('jobs'), el('main', { class: 'main narrow' },
    el('section', { class: 'card', 'aria-label': 'Change order' },
      el('div', { class: 'row' }, el('span', { class: 'meta' }, where), el('span', { class: 'spacer' }), doc && el('a', { class: 'link', href: `#/jobs/${jobId}/docs/${doc.id}` }, 'Open the document')),
      form)));
  sums();
}

/** The Costs card on a job: what was spent and who paid. Same audience as Payments. */
function costsCard(job, costs, canEdit, reload, files, checks, jobRx = { receipts: [], lines: [] }) {
  const key = `${job.id}:costs`;
  // The camera: photograph a receipt, check what was read, and it becomes a cost with its items and the photo attached.
  const receiptPicker = el('input', {
    // No `capture`: the phone then offers its camera, its photo library and its files, so a receipt already saved (or a PDF invoice) can be chosen too.
    type: 'file', accept: 'image/*,application/pdf', multiple: true, hidden: true, 'aria-label': 'Receipt photo',
    onchange: async () => {
      // Several receipts can be chosen at once (ten at most, so nobody waits on a long queue). They are all sent to
      // be read straight away, then checked one after another: Save or Cancel on one brings up the next.
      const chosen = [...receiptPicker.files].slice(0, 10);
      if (receiptPicker.files.length > 10) toast('Reading the first 10. Choose the rest afterwards.');
      receiptPicker.value = '';
      if (chosen.length === 0) return;
      const queue = chosen.map(async (file) => { const photo = await shrinkPhoto(file); return { photo, draft: await readReceipt('/api/supplier-receipts/scan', photo) }; });
      let saved = 0;
      for (let i = 0; i < queue.length; i += 1) {
        const { photo, draft } = await queue[i];
        if (await receiptSheet({ draft, photo, link: { projectId: job.id }, newCost: true, markupPercent: jobRx.markupPercent ?? 10, title: queue.length > 1 ? `Receipt ${i + 1} of ${queue.length}` : 'Receipt' })) saved += 1;
      }
      // One redraw at the end, so the page does not jump under the sheets.
      if (saved > 0) await reload();
    },
  });
  const fromReceipt = canEdit && iconButton('camera', 'Add a cost from a receipt', { onclick: () => receiptPicker.click() });
  // Costs typed in here plus the job's checks from the register.
  const total = costs.reduce((sum, c) => sum + c.amountCents, 0) + checks.filter((c) => !c.voided).reduce((sum, c) => sum + c.amountCents, 0);
  const problem = el('div', {});
  const clips = { job, files, reload, fail: (err) => problem.replaceChildren(notice(err.message, 'error')), receipts: jobRx.receipts, canRead: canEdit, markupPercent: jobRx.markupPercent ?? 10 };
  const row = (c) => {
    // Clicked, a cost opens with all its fields as boxes.
    const rowKey = `cost:${c.id}`;
    const isEditing = canEdit && editing.has(rowKey);
    const filed = clipFor(clips, 'cost', c.id, c.description, canEdit);
    // A cost that came from a receipt knows its items: how many there are, whether they are on a change order,
    // and, while any is not, an icon that puts them on one (the same picker as beside "Change orders").
    const mine = jobRx.lines.filter((l) => jobRx.receipts.some((r) => r.costId === c.id && r.id === l.receiptId));
    const waiting = mine.filter((l) => !l.paymentId);
    const itemWords = mine.length > 0 && `${mine.length === 1 ? '1 item' : `${mine.length} items`}${waiting.length === 0 ? ' · on a change order' : ''}`;
    const sent = jobRx.receipts.find((r) => r.costId === c.id && (r.needsReview || r.reimbursement));
    const reviewed = canEdit && sent?.needsReview && iconButton('check', `Mark ${c.description} reviewed`, { onclick: async () => {
      try {
        await api('POST', `/api/supplier-receipts/${sent.id}/reviewed`);
        await reload();
      } catch (err) {
        problem.replaceChildren(notice(err.message, 'error'));
      }
    } });
    const sentTags = sent && [sent.needsReview && el('span', { class: 'db-tag late' }, 'To review'), sent.reimbursement && el('span', { class: 'db-tag' }, 'Reimbursement')];
    const toChange = canEdit && waiting.length > 0 && iconButton('list', `Change order from ${c.description}`, { onclick: () => itemsPicker(job, { ...jobRx, lines: waiting }, reload, `Materials - ${c.description}`) });
    const removeCost = async () => {
      if (!confirm(`Remove the cost "${c.description}"?`)) return;
      try {
        await api('DELETE', `/api/costs/${c.id}`);
        editing.delete(rowKey);
        await reload();
      } catch (err) {
        problem.replaceChildren(notice(err.message, 'error'));
      }
    };
    const node = el(
      'li',
      { class: 'line' },
      lineSwipe(canEdit, c.description, [
        el('div', { class: 'what' }, el('div', { class: 'title' }, el('b', {}, c.description), filed.clip, toChange), sentTags && el('div', { class: 'cost-tags' }, sentTags), el('span', {}, [c.paidBy && `Paid by ${c.paidBy}`, c.costDate && day(c.costDate), itemWords].filter(Boolean).join(' · '))),
        el('span', { class: 'when' }, dollars(c.amountCents)),
        reviewed,
      ], removeCost),
      filed.list,
      isEditing &&
        lineEdit(
          rowKey,
          c.description,
          [
            el('label', {}, 'Cost', el('input', { name: 'description', required: true, maxlength: 200, autocomplete: 'off', value: c.description })),
            el(
              'div',
              { class: 'grid-3' },
              el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', value: (c.amountCents / 100).toFixed(2) })),
              el('label', {}, 'Paid by', el('input', { name: 'paidBy', maxlength: 80, autocomplete: 'off', value: c.paidBy ?? '' })),
              el('label', {}, 'Date', el('input', { name: 'costDate', type: 'date', value: c.costDate ?? '' })),
            ),
          ],
          (form) => api('PATCH', `/api/costs/${c.id}`, { description: form.description.value, amountCents: needDollars(form.amount.value, 'the cost'), paidBy: form.paidBy.value, costDate: form.costDate.value || null }),
          [],
          removeCost,
        ),
    );
    if (canEdit && !isEditing) editOnHold(node, () => { editing.add(rowKey); redraw(); }, LINE_HOLD);
    return node;
  };
  // A check is changed on the Checks screen, so here it is a link to it.
  const checkRow = (c) =>
    el(
      'li',
      {},
      el(
        'a',
        { class: 'line', href: '#/checks' },
        el('div', { class: 'what' }, el('b', {}, checkTitle(c)), el('span', {}, [c.voided ? 'Void check, not counted' : 'Check', c.category, day(c.checkDate), c.inBooks && 'also in QuickBooks'].filter(Boolean).join(' · '))),
        el('span', { class: 'when' }, dollars(c.amountCents)),
      ),
    );
  const count = costs.length + checks.length;
  const card = el(
    'section',
    { class: 'card', 'aria-label': 'Costs' },
    cardHead('Costs', key, canEdit, [hiddenChip(), canEdit && iconButton('plus', 'Add a cost', { class: 'head-add', onclick: openAdd }), count > 0 && el('span', { class: 'amount total' }, dollars(total)), fromReceipt, receiptPicker]),
    problem,
    count > 0 && el('ul', { class: 'lines', 'aria-label': 'Costs' }, costs.map(row), checks.map(checkRow)),
  );
  return card;

  // The + in the heading opens the cost form (who paid, the day, whether it is a change order) as a centered pop-up (popupForm).
  function openAdd() {
      popupForm(
        'Add a cost',
        [
          el('label', {}, 'Cost', el('input', { name: 'description', required: true, maxlength: 200, autocomplete: 'off', placeholder: 'Electrical permit'})),
          el(
            'div',
            { class: 'grid-3' },
            el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00'})),
            el('label', {}, 'Paid by', el('input', { name: 'paidBy', maxlength: 80, autocomplete: 'off' })),
            el('label', {}, 'Date', el('input', { name: 'costDate', type: 'date', value: today() })),
          ),
          // A cost the client pays for as extra work: ticking this shows the
          // change order's fields, and saving adds it to Payments as well.
          el(
            'label',
            { class: 'check' },
            el('input', {
              type: 'checkbox',
              name: 'isChange',
              onchange: (e) => {
                const form = e.target.form;
                form.querySelector('.co').hidden = !e.target.checked;
                form.coName.required = e.target.checked;
                if (e.target.checked) form.coName.focus();
              },
            }),
            'Is it CO?',
          ),
          el(
            'div',
            { class: 'co form', hidden: true },
            el(
              'div',
              { class: 'grid-2 co-row' },
              el('label', {}, 'CO name', el('input', { name: 'coName', maxlength: 120, autocomplete: 'off', placeholder: 'Change order 1' })),
              el('label', {}, 'Bill client ($)', el('input', { name: 'coAmount', inputmode: 'decimal', autocomplete: 'off', placeholder: 'Same as cost' })),
              // A paperclip instead of a file box; it turns blue with the file's name under it once one is chosen.
              iconButton('clip', 'Attach a file to the change order', { class: 'clip', onclick: (e) => e.currentTarget.form.coFile.click() }),
            ),
            el('input', {
              name: 'coFile',
              type: 'file',
              accept: CLIP_TYPES,
              hidden: true,
              onchange: (e) => {
                const form = e.target.form;
                const chosen = e.target.files[0];
                form.querySelector('.co-row .clip').classList.toggle('has', Boolean(chosen));
                form.querySelector('.co-name').textContent = chosen ? chosen.name : '';
              },
            }),
            el('small', { class: 'co-name' }),
          ),
        ],
        async (form) => {
          const isChange = form.isChange.checked;
          // Checked before anything is saved, so a file that is too big never leaves a change order without it.
          const file = isChange && form.coFile.files[0] ? await shrinkPhoto(form.coFile.files[0]) : null;
          if (file && file.size > MAX_FILE_BYTES) throw new Error('Files can be up to 5 MB.');
          const billed = isChange ? parseDollars(form.coAmount.value) : null;
          if (billed === undefined) throw new Error('Enter the amount to bill as a number, for example 559.83.');
          const cost = await api('POST', `/api/projects/${job.id}/costs`, {
            description: form.description.value,
            amountCents: needDollars(form.amount.value, 'the cost'),
            paidBy: form.paidBy.value,
            costDate: form.costDate.value || null,
            // Blank "Bill client" means the client is billed what it cost.
            changeOrder: isChange ? { name: form.coName.value, ...(billed === null ? {} : { amountCents: billed }) } : null,
          });
          // The file goes on both lines: the cost (it is the proof of what was spent)
          // and the new Payments line (where the client's bill is made).
          if (file) {
            try {
              const fileBody = { fileName: file.name, fileBase64: await fileBase64(file) };
              await api('POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'payment', ownerId: cost.changeOrderPaymentId, ...fileBody });
              await api('POST', `/api/projects/${job.id}/attachments`, { ownerKind: 'cost', ownerId: cost.id, ...fileBody });
            } catch (err) {
              // The cost and change order are saved; only the file is missing. The form
              // closes (saving again would add them twice) and the screen says so.
              flash = notice(`${form.coName.value} was added to Payments, but its file was not attached to both lines: ${err.message}`, 'error');
              return;
            }
          }
          if (isChange) toast(`Added ${form.coName.value} to Payments`);
        },
      );
  }
}

// The last full load of a job page. A change to the job's steps (the To Do tab) asks again only for the job and
// its step files and reuses the rest, instead of the page's eighteen requests (the research: speed was the top
// complaint). Any other change, or another job, loads everything again.
let jobLoaded = null;

/**
 * The other jobs, beside a job's page (owner, 2026-12-18: "Show other jobs on this screen as well, so it's easier to
 * select and view other jobs, instead of going back"). On a wide screen (1100px and up, so a tablet held sideways too)
 * a searchable list sits down the left, beside the menu; on a narrower screen the job's name in the header opens the
 * same list in a sheet. It lists the jobs on the same list as this one (jobs, or bids), in the Jobs list's order
 * (GET /api/projects?stage=), with their status. Picking one opens it on the tab already open here, so a Files
 * check across jobs stays on Files. Returns the side list and the function that opens the sheet.
 */
// The job's phase in the page header, top right. People who may edit the job (projects.edit) tap it
// to change the phase in place: a transparent select over the pill (.pick-over), which saves with
// PATCH /api/projects/:id { phaseId } and redraws the job. Others see the phase as plain words.
function phaseTag(job, labels, canEdit, reload) {
  const current = labelById(labels, job.phaseId);
  const options = ofKind(labels, 'phase');
  if (!canEdit || options.length === 0) return current?.label ?? '';
  const pick = el(
    'select',
    {
      'aria-label': `Phase of ${job.name}`,
      onchange: async () => {
        try {
          await api('PATCH', `/api/projects/${job.id}`, { phaseId: pick.value || null });
          toast(`Phase: ${labelById(labels, pick.value)?.label ?? 'not set'}`);
          reload();
        } catch (err) {
          pick.value = job.phaseId ?? '';
          toast(err.message);
        }
      },
    },
    el('option', { value: '' }, 'No phase'),
    byLabel(options).map((o) => el('option', { value: o.id, selected: o.id === job.phaseId }, o.label)),
  );
  return el('span', { class: 'head-tag phase-tag pick-over', title: `Phase: ${current?.label ?? 'not set'}` }, el('span', {}, current?.label ?? 'Set phase'), pick);
}

function jobRail(job, statuses, tabKey) {
  const stage = job.stage === 'job' ? 'job' : job.stage === 'lost' ? 'lost' : 'bid';
  const loaded = api('GET', `/api/projects?stage=${stage}`).catch(() => []);
  const list = (onPick) => {
    const search = el('input', { type: 'search', class: 'jr-search', placeholder: stage === 'job' ? 'Search jobs' : 'Search bids', 'aria-label': stage === 'job' ? 'Search other jobs' : 'Search other bids', autocomplete: 'off' });
    const ul = el('ul', { class: 'jr-list', 'aria-label': stage === 'job' ? 'Jobs' : 'Bids' });
    let all = [];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const shown = all.filter((j) => !q || `${j.name} ${j.jobNumber ?? ''} ${j.clientName ?? ''}`.toLowerCase().includes(q));
      ul.replaceChildren(...shown.map((j) => el('li', {}, el('a', {
        class: j.id === job.id ? 'jr-row cur' : 'jr-row',
        href: `#/jobs/${j.id}`,
        'aria-current': j.id === job.id ? 'page' : null,
        onclick: () => { if (pageTab[tabKey]) pageTab[`job:${j.id}`] = pageTab[tabKey]; onPick?.(); },
      }, el('b', {}, j.name), el('small', {}, [labelById(statuses, j.groupId)?.label, j.clientName].filter(Boolean).join(' · '))))));
      if (shown.length === 0) ul.replaceChildren(el('li', { class: 'meta jr-none' }, 'No match.'));
    };
    search.addEventListener('input', draw);
    loaded.then((rows) => {
      // Only jobs still under way (owner, 2026-12-22): a finished status or phase (marked closed in Settings, or named
      // Completed, Archived, Done...) or an archived client leaves the list. The job being looked at always stays.
      const over = new Set(statuses.filter((g) => g.isClosed || /^(complete|completed|done|closed|archived?|cancel+ed|lost)$/i.test(String(g.label ?? '').trim())).map((g) => g.id));
      all = stage === 'job' ? rows.filter((j) => j.id === job.id || (!over.has(j.groupId) && !over.has(j.phaseId) && !j.clientArchived)) : rows;
      draw();
      // The open job is brought into view in a long list.
      ul.querySelector('.cur')?.scrollIntoView({ block: 'nearest' });
    });
    return { search, ul };
  };
  const side = list();
  const rail = el('aside', { class: 'job-rail', 'aria-label': stage === 'job' ? 'Other jobs' : 'Other bids' }, side.search, side.ul);
  const openList = () => {
    const sheet = el('dialog', { class: 'who-sheet jr-sheet', 'aria-label': stage === 'job' ? 'Other jobs' : 'Other bids' });
    const inSheet = list(() => sheet.close());
    openSheet(sheet, el('div', { class: 'jr-body' }, inSheet.search, inSheet.ul));
  };
  return { rail, openList };
}

async function jobScreen(me, id, message, only = null) {
  const canEdit = me.current.permissions.includes('projects.edit');
  const canSeeMoney = me.current.permissions.includes('financials.view');
  // Money is not even requested for people who may not see it.
  // The same goes for a module that is switched off: its cards are left out.
  const moneyCall = (path, module) => (canSeeMoney && has(module) ? api('GET', `/api/projects/${id}/${path}`) : null);
  const kept = only === 'steps' && jobLoaded?.id === id ? jobLoaded.data : null;
  const data = kept
    // Ticking a step can raise an invoice (Invoicing module), so its payments and invoices come again too.
    ? { ...kept, ...Object.fromEntries(await Promise.all([
      ['job', api('GET', `/api/projects/${id}`)],
      ['files', api('GET', `/api/projects/${id}/attachments`)],
      ...(has('invoicing') && canSeeMoney ? [['payments', moneyCall('payments', 'payments')], ['invoices', moneyCall('invoices', 'invoicing')]] : []),
    ].map(async ([k, call]) => [k, await call]))) }
    : Object.fromEntries(await Promise.all(Object.entries({
      job: api('GET', `/api/projects/${id}`),
      statuses: api('GET', '/api/settings/statuses'),
      crew: api('GET', `/api/projects/${id}/crew`),
      files: api('GET', `/api/projects/${id}/attachments`),
      folderFiles: api('GET', `/api/projects/${id}/files`),
      fileLabels: api('GET', '/api/file-labels').catch(() => []),
      money: moneyCall('money', 'payments'),
      payments: moneyCall('payments', 'payments'),
      costs: moneyCall('costs', 'payments'),
      documents: moneyCall('documents', 'documents'),
      milestones: canSeeMoney && has('payments') ? api('GET', '/api/settings/milestones') : null,
      checks: moneyCall('checks', 'checks'),
      // Only people who can send documents need the templates.
      templates: me.current.permissions.includes('financials.edit') && has('documents') ? api('GET', '/api/templates') : [],
      receipts: moneyCall('receipts', 'payments'),
      invoices: moneyCall('invoices', 'invoicing'),
      // The estimate is money too, but belongs to no module: it is the start of every job.
      estimate: canSeeMoney ? api('GET', `/api/projects/${id}/estimate`) : null,
      // The trades out to subcontractors to bid (src/services/bids.js): money, like the estimate.
      bidPackages: canSeeMoney ? api('GET', `/api/projects/${id}/bid-packages`).catch(() => []) : null,
      // What QuickBooks holds for this job (null until the job is linked there). The page still opens if this fails.
      books: canSeeMoney ? api('GET', `/api/projects/${id}/quickbooks`).catch(() => null) : null,
      // The board's totals for this job, and the job's receipts and their items (which photo has been read, which
      // items are not on a change order yet). Asked for alongside the rest rather than after it.
      boardMoney: canSeeMoney && has('payments') ? api('GET', '/api/project-money').then((rows) => rows.find((m) => m.projectId === id) ?? null, () => null) : null,
      jobRx: canSeeMoney && has('payments') ? api('GET', `/api/projects/${id}/receipt-items`).catch(() => ({ receipts: [], lines: [] })) : { receipts: [], lines: [] },
      // The job's cost as Money > Job costs counts it (src/services/job-costs.js): every payment once, from the labor
      // sheet, the AMEX ledger, the check register and QuickBooks. Shared with that screen by the data layer.
      jobCost: canSeeMoney ? api('GET', '/api/reports/job-costs').then((r) => r.jobs.find((j) => j.id === id)?.costs.total ?? null, () => null) : null,
    }).map(async ([k, call]) => [k, await call])));
  jobLoaded = { id, data };
  const { job, statuses, crew, files, folderFiles, fileLabels, money, payments, costs, documents, milestones, checks, templates, receipts, invoices, estimate, books, boardMoney, jobRx, bidPackages, jobCost } = data;
  // Redrawing after a change keeps the reader where they were. reloadSteps: after a change to the steps only.
  const reload = async () => {
    const y = window.scrollY;
    await jobScreen(me, id);
    window.scrollTo(0, y);
  };
  const reloadSteps = async () => {
    const y = window.scrollY;
    await jobScreen(me, id, null, 'steps');
    window.scrollTo(0, y);
  };
  const canEditMoney = me.current.permissions.includes('financials.edit');
  // Costs so far, for the money strip's profit: the same figure as Money > Job costs (owner, 2026-12-14: UPS 8157
  // showed $287,788 here against $187,500 there). Adding this page's own lists counted a check twice whenever
  // QuickBooks holds it under another number or amount, and missed the labor sheet and the AMEX ledger. The lists
  // are the fallback only if that report cannot be read.
  const ownSum = money ? (costs ?? []).reduce((sum, c) => sum + c.amountCents, 0) + (checks ?? []).filter((c) => !c.inBooks && !c.voided).reduce((sum, c) => sum + c.amountCents, 0) + (books ? books.costs.reduce((sum, c) => sum + c.amountCents, 0) : 0) : 0;
  const spentCents = money ? (jobCost ?? ownSum) : 0;

  // Four tabs instead of one long page. Crew and outside collaborators come
  // here to see and tick their steps, so the page opens on Schedule for them;
  // Money is left out for anyone who may not see it.
  const tabKey = `job:${id}`;
  const worksSteps = ['crew', 'guest'].includes(me.current.role);
  if (!pageTab[tabKey] && worksSteps) pageTab[tabKey] = 'schedule';
  // A bid opens on its Bid tab.
  if (!pageTab[tabKey] && job.stage !== 'job' && (estimate || bidPackages)) pageTab[tabKey] = 'bid';
  const jobTabs = [
    ['job', 'Job', [
      ...jobSummary(job, statuses, canEdit, reload, {
        // The board's own totals (received and waiting, QuickBooks included), so this line always agrees with the job's card.
        money: money && boardMoney ? { ...money, ...boardMoney } : null,
        fileCount: files.length + folderFiles.length,
        photo: !job.archived,
        openTab: async (key) => { pageTab[tabKey] = key; await jobScreen(me, id); window.scrollTo(0, 0); },
        // For the money summary at the top (jobMoneyCard).
        payments: payments ?? [],
        invoices: invoices ?? [],
        spentCents: money ? spentCents : null,
        baseCents: money?.contractAmountCents == null ? null : Math.max(money.contractAmountCents - (payments ?? []).filter((p) => p.isChangeOrder).reduce((sum, p) => sum + p.amountCents, 0), 0),
        canEditMoney,
        reload,
      }),
      crewCard(job, crew, canEdit, reload),
      canEdit && crewAnswersCard(job.id),
      canEdit && textsSentCard(job.id),
    ]],
    ['schedule', 'To Do', [schedule(job, canEdit, reloadSteps, files, crew)]],
    // Plans (owner, 2026-12-10: a module of its own, apart from Files): the job's plan sets open in the plan viewer.
    ['plans', 'Plans', [plansCard(me, job, folderFiles, fileLabels, reload)]],
    // RFIs (0059): questions about the plans, for the people who run jobs.
    canEdit && ['rfis', 'RFIs', [rfisCard(me, job, folderFiles)]],
    // Submittals (0060): the subs' packages for their scope, and the decisions.
    canEdit && ['submittals', 'Submittals', [submittalsCard(me, job)]],
    (money || documents) && ['money', 'Money', [
      // The estimate (the bid) lives in Money, as the approved design has five tabs: first while the job has no contract amount, last once it has.
      ...(money ? paymentsCard(job, money, payments, canEditMoney, reload, files, milestones, receipts, invoices, books ? books.invoices.reduce((sum, i) => sum + i.totalCents - i.balanceCents, 0) : 0, jobRx, { documents: documents ?? [], spentCents, docTemplates: templates.filter((t) => t.kind === 'document') }) : []),
      documents && documentsCard(job, documents, canEditMoney, templates.filter((t) => t.kind === 'document'), money, payments ?? []),
      money && costsCard(job, costs, canEditMoney, reload, files, checks ?? [], jobRx),
      money && subcontractsCard(job, canEditMoney),
      estimate?.estimate?.approvedOn && budgetCard(job, canEditMoney),
      // Paid in Tectura: every one of the job's own payment lines received.
      ...(books ? quickbooksCards(books, (payments ?? []).length > 0 && (payments ?? []).every((p) => p.receivedOn || p.paidCents >= p.amountCents)) : []),
    ]],
    // The Bid tab (owner, 2026-12-09): the estimate with its proposal, and the trades out to subs. It stays after the
    // job is won and keeps the approved bid.
    (estimate || bidPackages) && ['bid', 'Bid', [...(estimate ? estimateCards(job, estimate, canEditMoney, reload) : []), bidPackages && bidsCard(me, job, bidPackages, folderFiles, reload)]],
    ['files', 'Files', [jobFilesCard(me, job, folderFiles, documents, fileLabels, reload)]],
    // E-mail whose subject names this job, from the person's own Gmail; a new message starts with the job's name.
    canEdit && ['mail', 'E-mail', [mailCard(`/api/projects/${id}/mail`, `${job.name} - `)]],
  ].filter(Boolean);
  // Tabs this job leaves out (0063), for everyone who opens it; Job always shows. People who may edit the job
  // choose them with the icon at the end of the tab row (jobTabsSheet).
  const hidden = new Set(job.hiddenTabs ?? []);
  const { row: tabRow, panels } = tabbed(tabKey, jobTabs.filter(([k]) => k === 'job' || !hidden.has(k)));
  if (canEdit) tabRow.append(iconButton('filter', 'Choose tabs', { class: 'tab-pick', onclick: () => jobTabsSheet(job, jobTabs.filter(([k]) => k !== 'job'), reload) }));

  const { rail, openList } = jobRail(job, statuses, tabKey);
  show(
    header(job.name, me, job.stage === 'job' ? { href: '#/jobs', label: 'All jobs' } : { href: '#/bids', label: 'Bids' }, job.stage === 'job' ? phaseTag(job, statuses, canEdit, reload) : job.stage === 'lost' ? 'Lost bid' : 'Bid', { titleMenu: openList }),
    nav(job.stage === 'job' ? 'jobs' : 'more'),
    rail,
    bidBanner(job, estimate?.estimate, canEdit, reload),
    tabRow,
    el('main', { class: 'main' }, message, job.archived && notice('This job is archived.'), panels),
  );
}

// --- Estimate (the bid for a job, on the client's own form) --------------------
// The Estimate tab of a job. Reads and writes /api/projects/:id/estimate
// (src/services/estimates.js). Lines are grouped as the client's form groups
// them: section > category > item, each with a bid amount and a comment.
// Amounts are typed in dollars and sent in whole cents. An Excel bid on the
// same form is read here in the browser (readBid) and only its rows are sent.
// Going the other way, fillBid writes the estimate into the client's own
// Excel form, also in the browser, and downloads it.

/** Categories left open, kept while the job page redraws. */
const estimateOpen = new Set();
// The company's own shorthand in the comment column becomes labels on the category.
const ESTIMATE_FLAGS = [['RFI', /\bRFI\b/i, 'off'], ['Allowance', /\bALW\b|allowance/i, ''], ['Excluded', /\bEXCLUDED\b/i, ''], ['Budget', /\bBUDGET\b/i, '']];

/** Unpacks the named parts of a zip (an .xlsx is one) with the browser's own inflate. */
async function unzipParts(buffer, wanted) {
  const view = new DataView(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('That file is not an Excel workbook.');
  const parts = new Map();
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0 && view.getUint32(at, true) === 0x02014b50; n -= 1) {
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameLength));
    if (wanted(name)) {
      const local = view.getUint32(at + 42, true);
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const packed = new Uint8Array(buffer, start, view.getUint32(at + 20, true));
      const stream = view.getUint16(at + 10, true) === 0 ? new Blob([packed]).stream() : new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      parts.set(name, await new Response(stream).text());
    }
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return parts;
}

/**
 * Reads an Excel bid on the client's form: the sheet with the "Item and/or
 * Activity" heading, one row per line with its category, bid and comment.
 * Total and sub-total rows are skipped; the server adds the lines up itself.
 * @returns {{ rows: { category, item, bidCents, comment }[], sizeSf: number | null }}
 */
async function readBid(file) {
  const parts = await unzipParts(await file.arrayBuffer(), (name) => /^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name));
  const xml = (text) => new DOMParser().parseFromString(text, 'application/xml');
  const strings = parts.has('xl/sharedStrings.xml') ? [...xml(parts.get('xl/sharedStrings.xml')).getElementsByTagName('si')].map((si) => [...si.getElementsByTagName('t')].map((t) => t.textContent).join('')) : [];
  const sheets = [...parts.keys()].filter((n) => n.includes('worksheets/')).sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const name of sheets) {
    const table = [...xml(parts.get(name)).getElementsByTagName('row')].map((row) => {
      const cells = {};
      for (const c of row.getElementsByTagName('c')) {
        const v = c.getElementsByTagName('v')[0]?.textContent;
        const type = c.getAttribute('t');
        const value = type === 's' ? strings[Number(v)] : type === 'inlineStr' ? c.textContent : type === 'str' || type === 'b' || type === 'e' ? v : v === undefined ? undefined : Number(v);
        if (value !== undefined && value !== '') cells[c.getAttribute('r').replace(/\d+/g, '')] = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value;
      }
      return cells;
    });
    const top = table.findIndex((r) => Object.values(r).some((v) => /item and\/or activity/i.test(String(v))));
    if (top < 0) continue;
    const column = (pattern) => Object.keys(table[top]).find((k) => pattern.test(String(table[top][k])));
    const [cat, item, bid, note] = [column(/^category/i), column(/item and\/or activity/i), column(/^bid$/i), column(/^comments?$/i)];
    if (!item || !bid) continue;
    const rows = [];
    let category = '';
    for (const r of table.slice(top + 1)) {
      const label = `${r[cat] ?? ''} ${r[item] ?? ''}`;
      if (/grand total|^\s*totals\s*$/i.test(label)) break;
      if (typeof r[cat] === 'string' && r[item] !== undefined) category = r[cat];
      if (typeof r[item] !== 'string' || typeof r[bid] !== 'number' || /category total|sub-?total/i.test(label)) continue;
      rows.push({ category, item: r[item], bidCents: Math.round(r[bid] * 100), comment: typeof r[note] === 'string' ? r[note] : '' });
    }
    // "SQ. Footage:" sits beside its number in the form's heading block.
    let sizeSf = null;
    for (const r of table.slice(0, top)) {
      const keys = Object.keys(r);
      const i = keys.findIndex((k) => /sq\.? ?footage/i.test(String(r[k])));
      if (i >= 0 && Number.isInteger(r[keys[i + 1]])) sizeSf = r[keys[i + 1]];
    }
    return { rows, sizeSf };
  }
  throw new Error('No bid form was found in that file.');
}

/** Every entry of a zip as bytes, in the archive's own order. */
async function unzipAll(buffer) {
  const view = new DataView(buffer);
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('That file is not an Excel workbook.');
  const entries = [];
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0 && view.getUint32(at, true) === 0x02014b50; n -= 1) {
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const packed = new Uint8Array(buffer, start, view.getUint32(at + 20, true));
    const stream = view.getUint16(at + 10, true) === 0 ? new Blob([packed]).stream() : new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    entries.push({ name: new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameLength)), bytes: new Uint8Array(await new Response(stream).arrayBuffer()) });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return entries;
}

/** Packs entries into a zip without compressing them: a bid form is small, and stored entries need no deflate here. */
function zipStored(entries) {
  const table = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crcOf = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = table[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, bytes } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    const head = (signature, extra) => {
      const b = new DataView(new ArrayBuffer(extra));
      b.setUint32(0, signature, true);
      return b;
    };
    const crc = crcOf(bytes);
    const local = head(0x04034b50, 30);
    local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); local.setUint32(14, crc, true); local.setUint32(18, bytes.length, true); local.setUint32(22, bytes.length, true); local.setUint16(26, nameBytes.length, true);
    const entry = head(0x02014b50, 46);
    entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true); entry.setUint32(16, crc, true); entry.setUint32(20, bytes.length, true); entry.setUint32(24, bytes.length, true); entry.setUint16(28, nameBytes.length, true); entry.setUint32(42, offset, true);
    chunks.push(local, nameBytes, bytes);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + bytes.length;
  }
  const size = central.reduce((sum, part) => sum + part.byteLength, 0);
  const tail = new DataView(new ArrayBuffer(22));
  tail.setUint32(0, 0x06054b50, true); tail.setUint16(8, entries.length, true); tail.setUint16(10, entries.length, true); tail.setUint32(12, size, true); tail.setUint32(16, offset, true);
  return new Blob([...chunks, ...central, tail], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

/**
 * Writes the estimate into the client's own Excel form (a blank one, or an
 * older bid): the Bid and Comments cells of each line, matched the same way
 * an Excel bid is read in (form order, because category names repeat).
 * Everything else in the workbook is left as it is. Totals in the form are
 * formulas; their old results are dropped and the workbook is marked to
 * recalculate, so a stale total can never be read off the sheet.
 * @returns {{ blob: Blob, filled: number, left: number }} left = lines with money that the form has no row for
 */
async function fillBid(file, lines) {
  const entries = await unzipAll(await file.arrayBuffer());
  const text = (entry) => new TextDecoder().decode(entry.bytes);
  const xml = (source) => new DOMParser().parseFromString(source, 'application/xml');
  const write = (entry, doc) => {
    const out = new XMLSerializer().serializeToString(doc);
    entry.bytes = new TextEncoder().encode(out.startsWith('<?xml') ? out : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${out}`);
  };
  const stringsEntry = entries.find((x) => x.name === 'xl/sharedStrings.xml');
  const strings = stringsEntry ? [...xml(text(stringsEntry)).getElementsByTagName('si')].map((si) => [...si.getElementsByTagName('t')].filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('')) : [];
  const key = (value) => String(value ?? '').split(/[(:]/)[0].toLowerCase().replace(/[^a-z0-9]/g, '');
  const letters = (ref) => ref.replace(/\d+/g, '');
  // Column letters compare by length first: Z comes before AA.
  const before = (a, b) => a.length < b.length || (a.length === b.length && a < b);
  const sheets = entries.filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/.test(x.name)).sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  for (const sheet of sheets) {
    const doc = xml(text(sheet));
    const ns = doc.documentElement.namespaceURI;
    const rows = [...doc.getElementsByTagName('row')];
    const valueOf = (c) => {
      if (!c) return undefined;
      const v = c.getElementsByTagName('v')[0]?.textContent;
      const type = c.getAttribute('t');
      const value = type === 's' ? strings[Number(v)] : type === 'inlineStr' ? c.textContent : v;
      return typeof value === 'string' && value.trim() !== '' ? value.replace(/\s+/g, ' ').trim() : undefined;
    };
    const cellsOf = (row) => Object.fromEntries([...row.getElementsByTagName('c')].map((c) => [letters(c.getAttribute('r')), c]));
    const top = rows.findIndex((row) => Object.values(cellsOf(row)).some((c) => /item and\/or activity/i.test(valueOf(c) ?? '')));
    if (top < 0) continue;
    const heads = cellsOf(rows[top]);
    const column = (pattern) => Object.keys(heads).find((k) => pattern.test(valueOf(heads[k]) ?? ''));
    const [cat, item, bid, note] = [column(/^category/i), column(/item and\/or activity/i), column(/^bid$/i), column(/^comments?$/i)];
    if (!item || !bid) continue;
    // The cell at a column of a row, made in column order if the form left it out.
    const cellAt = (row, cells, col) => {
      if (cells[col]) return cells[col];
      const c = doc.createElementNS(ns, 'c');
      c.setAttribute('r', `${col}${row.getAttribute('r')}`);
      row.insertBefore(c, [...row.getElementsByTagName('c')].find((other) => before(col, letters(other.getAttribute('r')))) ?? null);
      return c;
    };
    const put = (c, value) => {
      if (c.getElementsByTagName('f').length > 0) return;
      c.replaceChildren();
      c.removeAttribute('t');
      if (typeof value === 'number') {
        c.append(Object.assign(doc.createElementNS(ns, 'v'), { textContent: String(value) }));
      } else if (value) {
        c.setAttribute('t', 'inlineStr');
        const t = doc.createElementNS(ns, 't');
        t.textContent = value;
        const is = doc.createElementNS(ns, 'is');
        is.append(t);
        c.append(is);
      }
    };
    const used = new Set();
    let from = 0;
    let category = '';
    for (const row of rows.slice(top + 1)) {
      const cells = cellsOf(row);
      const [rowCategory, rowItem] = [valueOf(cells[cat]), valueOf(cells[item])];
      const label = `${rowCategory ?? ''} ${rowItem ?? ''}`;
      if (/grand total|^\s*totals\s*$/i.test(label)) break;
      if (rowCategory !== undefined && rowItem !== undefined) category = rowCategory;
      if (rowItem === undefined || /category total|sub-?total/i.test(label) || cells[bid]?.getElementsByTagName('f').length > 0) continue;
      const same = (l, i) => !used.has(i) && key(l.category) === key(category) && key(l.item) === key(rowItem);
      let hit = lines.findIndex((l, i) => i >= from && same(l, i));
      if (hit < 0) hit = lines.findIndex(same);
      if (hit < 0) continue;
      used.add(hit);
      from = hit + 1;
      put(cellAt(row, cells, bid), lines[hit].bidCents ? lines[hit].bidCents / 100 : '');
      if (note) put(cellAt(row, cellsOf(row), note), lines[hit].comment);
    }
    if (used.size === 0) continue;
    for (const f of [...doc.getElementsByTagName('f')]) for (const v of [...f.parentNode.getElementsByTagName('v')]) v.remove();
    write(sheet, doc);
    const book = entries.find((x) => x.name === 'xl/workbook.xml');
    if (book) {
      const bookDoc = xml(text(book));
      let calc = bookDoc.getElementsByTagName('calcPr')[0];
      if (!calc) {
        calc = bookDoc.createElementNS(bookDoc.documentElement.namespaceURI, 'calcPr');
        // calcPr has a fixed place in the workbook part: after the sheets and names, before anything later.
        const after = ['sheets', 'functionGroups', 'externalReferences', 'definedNames'].map((n) => bookDoc.getElementsByTagName(n)[0]).filter(Boolean).pop();
        after ? after.after(calc) : bookDoc.documentElement.append(calc);
      }
      calc.setAttribute('fullCalcOnLoad', '1');
      write(book, bookDoc);
    }
    return { blob: zipStored(entries), filled: lines.filter((l, i) => used.has(i) && (l.bidCents || l.comment)).length, left: lines.filter((l, i) => !used.has(i) && l.bidCents).length };
  }
  throw new Error('No bid form was found in that file.');
}

function estimateCards(job, data, canEdit, reload) {
  const at = `/api/projects/${job.id}/estimate`;
  const problem = el('div', {});
  const attempt = async (work) => {
    try {
      problem.replaceChildren();
      await work();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const e = data.estimate;
  if (!e) {
    return [el(
      'section',
      { class: 'card', 'aria-label': 'Estimate' },
      el('h2', {}, 'Estimate'),
      problem,
      canEdit
        ? el('div', { class: 'filters', role: 'group', 'aria-label': 'Start from' }, data.templates.map((t) => el('button', { type: 'button', class: 'filter', onclick: () => attempt(async () => { await api('POST', at, { template: t.key }); await reload(); }) }, t.name)))
        : el('p', { class: 'meta' }, 'No estimate yet.'),
    )];
  }

  // Totals are kept on screen as amounts change, without redrawing (which would lose the place being typed in).
  const totalNode = el('span', { class: 'est-total' });
  const perSf = el('b', {});
  const refreshers = [];
  // Cost = the work; markup = the two markup lines (job site material & labor, overhead & profit).
  const costNode = el('span', {});
  const refresh = () => {
    const total = e.lines.reduce((sum, l) => sum + l.bidCents, 0);
    const markup = e.lines.filter((l) => l.rule).reduce((sum, l) => sum + l.bidCents, 0);
    totalNode.textContent = dollars(total);
    costNode.textContent = total ? `Cost ${dollars(total - markup)} · Markup ${dollars(markup)} · ${Math.round((markup / total) * 1000) / 10}%` : '';
    perSf.textContent = e.sizeSf ? dollars(Math.round(total / e.sizeSf)) : '–';
    for (const run of refreshers) run();
  };

  const fileInput = el('input', {
    type: 'file',
    accept: '.xlsx',
    hidden: true,
    'aria-label': 'Excel bid',
    onchange: () => attempt(async () => {
      const file = fileInput.files[0];
      if (!file) return;
      const result = await api('POST', `${at}/import`, await readBid(file));
      toast(`${result.matched + result.added} lines filled`);
      await reload();
    }),
  });
  // The filled form is made in the browser from the form the person picks; nothing is stored.
  const formInput = el('input', {
    type: 'file',
    accept: '.xlsx',
    hidden: true,
    'aria-label': 'Blank Excel form',
    onchange: () => attempt(async () => {
      const file = formInput.files[0];
      formInput.value = '';
      if (!file) return;
      const { blob, filled, left } = await fillBid(file, e.lines);
      const link = el('a', { href: URL.createObjectURL(blob), download: `${job.name} Bid.xlsx` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      toast(left ? `${filled} lines filled, ${left} not on the form` : `${filled} lines filled`);
    }),
  });
  const header = el('form', { class: 'est-head', 'aria-label': 'Estimate details', onsubmit: (ev) => ev.preventDefault() });
  const saveHeader = () => attempt(async () => {
    const sizeSf = header.elements.sizeSf.value.trim();
    await api('PUT', at, { kind: header.elements.kind.value, sizeSf: sizeSf === '' ? null : Number(sizeSf), dueDate: header.elements.dueDate.value || null });
    e.sizeSf = sizeSf === '' ? null : Number(sizeSf);
    refresh();
  });
  const lock = canEdit ? {} : { disabled: true };
  header.append(
    el('label', {}, el('select', { name: 'kind', 'aria-label': 'Type', onchange: saveHeader, ...lock }, el('option', { value: 'budget', selected: e.kind === 'budget' }, 'Budget'), el('option', { value: 'firm', selected: e.kind === 'firm' }, 'Firm'))),
    el('label', { class: 'sf' }, el('input', { name: 'sizeSf', 'aria-label': 'Size (SF)', placeholder: 'Size', inputmode: 'numeric', value: e.sizeSf ?? '', onchange: saveHeader, ...lock }), 'SF'),
    el('label', { class: 'due' }, 'Bid due', el('input', { name: 'dueDate', type: 'date', value: e.dueDate ?? '', onchange: saveHeader, ...lock })),
  );
  const flagsOf = (lines) => ESTIMATE_FLAGS.filter(([, pattern]) => lines.some((l) => pattern.test(l.comment)));
  const summaryCard = el(
    'section',
    { class: 'card', 'aria-label': 'Estimate' },
    el(
      'div',
      { class: 'row' },
      totalNode,
      el('span', { class: 'spacer' }),
      el('span', { class: 'meta est-sf' }, 'Per SF ', perSf),
      canEdit && fileInput,
      canEdit && iconButton('up', 'Fill from an Excel bid', { onclick: () => fileInput.click() }),
      formInput,
      iconButton('down', 'Download on an Excel form', { onclick: () => formInput.click() }),
      canEdit && iconButton('copy', 'Save a version', { onclick: () => estimateVersionSheet(e, at, reload) }),
      canEdit && !e.approvedOn && iconButton('send', 'Send a proposal', { class: 'primary-icon', onclick: () => proposalSheet(job, e, at, reload) }),
    ),
    proposalChain(e),
    el('div', { class: 'meta est-split' }, costNode),
    el('div', { class: 'row' }, el('span', { class: 'chip' }, e.templateName), el('span', { class: 'chip' }, `${e.kind === 'firm' ? 'FIRM' : 'BUDGET'} · v${e.version}`),
      e.versions.length > 0 && el('span', { class: 'chip rule' }, `${e.versions.length} saved`), flagsOf(e.lines).map(([name, pattern, tone]) => el('span', { class: `chip ${tone}`.trim() }, `${name} ${e.lines.filter((l) => pattern.test(l.comment)).length}`))),
    header,
    problem,
  );

  // The whole estimate is removed by sliding its top card.
  let summary = summaryCard;
  if (canEdit) {
    summary = swipeToDelete(summaryCard, 'Delete estimate', () => confirm('Remove this estimate?') && attempt(async () => { await api('DELETE', at); await reload(); }));
    summary.classList.add('card-swipe');
  }

  // A line reads as its item and amount, then how it was priced and where from; tapping it opens the line sheet
  // (people with money rights only). A line added by hand is removed by sliding it; the form's own lines stay.
  const lineRow = (line) => {
    const how = line.source === 'excl' ? 'Excluded'
      : line.source === 'rule' ? ruleWords(line.rule, e)
        : line.qty != null && line.unitCostCents != null ? `${fmtQty(line.qty)} ${line.unit ?? ''} × ${dollars(line.unitCostCents)}`.replace('  ', ' ')
          : line.bidCents ? 'Lump sum' : '';
    const face = el('div', { class: 'est-line face', ...(canEdit ? { role: 'button', tabindex: '0', 'aria-label': `Price ${line.item}` } : {}) },
      el('span', { class: 'est-item' }, line.item),
      el('span', { class: 'est-amt' }, line.source === 'excl' ? '—' : line.bidCents ? dollars(line.bidCents) : ''),
      el('span', { class: 'est-meta' }, how && el('span', {}, how), SOURCE_CHIPS[line.source] && el('span', { class: `chip ${SOURCE_CHIPS[line.source][1]}`.trim() }, SOURCE_CHIPS[line.source][0]),
        line.sheet && el('span', { class: 'chip sheet' }, line.sheet), line.comment && el('span', { class: 'est-note' }, line.comment)));
    if (canEdit) {
      const open = () => estimateLineSheet(line, e, at, reload);
      face.addEventListener('click', open);
      face.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); open(); } });
    }
    return el('li', {}, canEdit && line.custom ? swipeToDelete(face, `Delete ${line.item}`, () => attempt(async () => { await api('DELETE', `${at}/lines/${line.id}`); await reload(); })) : face);
  };

  const sections = [...new Set(e.lines.map((l) => l.section))];
  const sectionCards = sections.map((section) => {
    const inSection = e.lines.filter((l) => l.section === section);
    const subtotal = el('span', { class: 'amount' });
    refreshers.push(() => { subtotal.textContent = dollars(inSection.reduce((sum, l) => sum + l.bidCents, 0)); });
    return el(
      'section',
      { class: 'card', 'aria-label': section },
      el('div', { class: 'row' }, el('h2', {}, section), el('span', { class: 'spacer' }), subtotal),
      [...new Set(inSection.map((l) => l.category))].map((category) => {
        const lines = inSection.filter((l) => l.category === category);
        const openKey = `${job.id}:${section}:${category}`;
        const total = el('span', { class: 'amount' });
        const flags = el('span', { class: 'est-flags' });
        const box = el('details', { class: 'est-cat' }, el('summary', {}, el('span', { class: 'est-name' }, category), flags, total), el('ul', { class: 'est-lines' }, lines.map(lineRow)));
        box.open = estimateOpen.has(openKey);
        box.addEventListener('toggle', () => (box.open ? estimateOpen.add(openKey) : estimateOpen.delete(openKey)));
        refreshers.push(() => {
          const sum = lines.reduce((s, l) => s + l.bidCents, 0);
          total.textContent = dollars(sum);
          box.classList.toggle('empty', sum === 0);
          flags.replaceChildren(...flagsOf(lines).map(([name, , tone]) => el('span', { class: `chip ${tone}`.trim() }, name)));
        });
        return box;
      }),
    );
  });

  // A line added by hand: its category (existing ones are offered), its name and its bid, in one row.
  const category = el('input', { class: 'qa-cat', 'aria-label': 'Category', placeholder: 'Category', list: 'est-categories', maxlength: '120', autocomplete: 'off' });
  const adder = canEdit && quickAdd({
    label: 'New line',
    placeholder: 'Add a line',
    amount: true,
    onAdd: async (item, cents) => {
      if (!category.value.trim()) { category.focus(); throw new Error('Enter the category.'); }
      await api('POST', `${at}/lines`, { category: category.value, item, bidCents: cents ?? 0 });
      await reload();
    },
  });
  if (adder) adder.prepend(el('datalist', { id: 'est-categories' }, [...new Set(e.lines.map((l) => l.category))].map((c) => el('option', { value: c }))), category);
  refresh();
  return [summary, ...sectionCards, adder && el('section', { class: 'card est-adder', 'aria-label': 'Add a line' }, adder)];
}

// Where a line's price came from, as the chip beside it: [words, chip colour class].
const SOURCE_CHIPS = { book: ['Price book', ''], sub: ['Sub bid', 'sub'], alw: ['ALW', 'alw'], rule: ['Rule', 'rule'], excl: ['Excl', 'excl'] };
const SOURCE_WORDS = { book: 'Price book', manual: 'Typed', sub: 'Sub bid', alw: 'Allowance', excl: 'Excluded', rule: 'Markup rule' };
const fmtQty = (q) => (Number.isInteger(q) ? q.toLocaleString() : q.toLocaleString(undefined, { maximumFractionDigits: 2 }));
// How a markup line following the rules is worked out, in words (the server does the sum: estimates.applyRules).
function ruleWords(rule, e) {
  const r = e.rules;
  if (rule === 'jsml') return e.sizeSf ? `${e.sizeSf.toLocaleString()} SF × ${dollars(r.jsmlCentsPerSf)}, min ${dollars(r.jsmlMinCents)}` : `Min ${dollars(r.jsmlMinCents)}`;
  return `${r.ohpBp / 100}% of base, min ${dollars(r.ohpMinCents)}`;
}

// The price book, read once a visit to an estimate and kept for the line sheet (GET /api/price-items).
let priceBookCache = null;
const loadPriceBook = async (fresh = false) => (priceBookCache = !fresh && priceBookCache ? priceBookCache : await api('GET', '/api/price-items'));

/**
 * The line sheet: price one estimate line from the price book (quantity x unit cost), as a lump sum, an
 * allowance, a sub bid, excluded, or (a markup line) by the company's rule; plus the drawing sheet and the comment
 * the client's form shows. Saves with PUT /api/projects/:id/estimate/lines/:lineId; "Update price book" also sets
 * the item's unit cost. The server works out the amount again.
 */
async function estimateLineSheet(line, e, at, reload) {
  let book;
  try { book = await loadPriceBook(); } catch { book = { items: [] }; }
  const byId = new Map(book.items.map((i) => [i.id, i]));
  const sheet = el('dialog', { class: 'who-sheet est-sheet', 'aria-label': `Price ${line.item}` });
  const f = el('form', { class: 'form' });
  const money = (c) => (c == null ? '' : (c / 100).toFixed(2));
  const sources = ['book', 'manual', 'alw', 'sub', 'excl', ...(line.rule ? ['rule'] : [])];
  const item = el('select', { name: 'item', 'aria-label': 'Price book item' }, el('option', { value: '' }, 'No price book item'),
    [...new Set(book.items.map((i) => i.category || 'Other'))].map((cat) => el('optgroup', { label: cat }, book.items.filter((i) => (i.category || 'Other') === cat).map((i) => el('option', { value: i.id, selected: i.id === line.priceItemId }, `${i.name} · ${dollars(i.unitCostCents)} / ${i.unit}`)))));
  const source = el('select', { name: 'source', 'aria-label': 'Price from' }, sources.map((v) => el('option', { value: v, selected: v === line.source }, SOURCE_WORDS[v])));
  const qty = el('input', { name: 'qty', inputmode: 'decimal', 'aria-label': 'Quantity', value: line.qty ?? '', autocomplete: 'off' });
  const unit = el('input', { name: 'unit', maxlength: 12, 'aria-label': 'Unit', value: line.unit ?? '', autocomplete: 'off' });
  const cost = el('input', { name: 'cost', inputmode: 'decimal', 'aria-label': 'Unit cost', value: money(line.unitCostCents), autocomplete: 'off' });
  const amount = el('input', { name: 'amount', inputmode: 'decimal', 'aria-label': 'Amount', value: line.qty == null ? money(line.bidCents || null) : '', autocomplete: 'off' });
  const sheetRef = el('input', { name: 'sheet', maxlength: 40, 'aria-label': 'Drawing sheet', value: line.sheet ?? '', placeholder: 'E-2', autocomplete: 'off' });
  const comment = el('input', { name: 'comment', maxlength: 300, 'aria-label': 'Comment on the form', value: line.comment ?? '', autocomplete: 'off' });
  const book1 = el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'updateBook' }), el('span', {}));
  const hints = el('div', { class: 'chips est-hints' });
  const calc = el('div', { class: 'est-calc' });
  const priced = el('div', { class: 'est-grid3' }, el('label', {}, 'Qty', qty), el('label', {}, 'Unit', unit), el('label', {}, 'Unit cost', cost));
  const lump = el('label', {}, 'Amount', amount);
  const read = () => ({ q: qty.value.trim() === '' ? null : Number(qty.value.replace(/,/g, '')), c: parseDollars(cost.value), a: parseDollars(amount.value) });
  const draw = () => {
    const chosen = byId.get(item.value);
    const v = source.value;
    const r = read();
    const numbers = v !== 'excl' && v !== 'rule';
    priced.hidden = !numbers;
    lump.hidden = !numbers || (r.q != null && r.c != null);
    hints.replaceChildren(...(chosen ? [el('span', { class: 'chip' }, `Price book · ${dollars(chosen.unitCostCents)} / ${chosen.unit}`),
      chosen.recentCents.length > 0 && el('span', { class: 'chip rule' }, `Last ${chosen.recentCents.length} · ${dollars(Math.min(...chosen.recentCents))}${chosen.recentCents.length > 1 ? `–${dollars(Math.max(...chosen.recentCents))}` : ''}`)].filter(Boolean) : []));
    const differs = chosen && numbers && r.c != null && r.c !== chosen.unitCostCents;
    book1.hidden = !differs;
    if (differs) book1.lastChild.textContent = `Update price book to ${dollars(r.c)}`;
    calc.textContent = v === 'excl' ? 'Excluded · $0' : v === 'rule' ? ruleWords(line.rule, e) : r.q != null && r.c != null && !Number.isNaN(r.q) ? `${fmtQty(r.q)} × ${dollars(r.c)} = ${dollars(Math.round(r.q * r.c))}` : r.a != null ? `Lump sum ${dollars(r.a)}` : '';
  };
  item.addEventListener('change', () => {
    const chosen = byId.get(item.value);
    if (chosen) { unit.value = chosen.unit; cost.value = money(chosen.unitCostCents); if (qty.value.trim() === '') qty.value = chosen.unit === 'sf' && e.sizeSf ? String(e.sizeSf) : '1'; source.value = 'book'; }
    draw();
  });
  for (const input of [source, qty, cost, amount]) input.addEventListener('input', draw);
  f.append(el('b', {}, line.item), hints, item, el('label', {}, 'Price from', source), priced, lump,
    el('div', { class: 'est-grid2' }, el('label', {}, 'Sheet', sheetRef), el('span', {})), el('label', {}, 'Comment on the form', comment), calc, book1,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const r = read();
      const v = source.value;
      const body = { source: v, priceItemId: item.value || null, sheet: sheetRef.value, comment: comment.value, updateBook: !book1.hidden && book1.firstChild.checked };
      if (v !== 'excl' && v !== 'rule') {
        if (r.q != null || cost.value.trim() !== '') {
          if (r.q == null || Number.isNaN(r.q) || r.c == null) throw new Error('Enter both the quantity and the unit cost, or clear them for a lump sum.');
          if (r.c === undefined) throw new Error('Enter the unit cost as a number, for example 125 or 125.50.');
          Object.assign(body, { qty: r.q, unit: unit.value, unitCostCents: r.c });
        } else {
          if (r.a === undefined) throw new Error('Enter the amount as a number, for example 5000 or 5000.50.');
          body.bidCents = r.a ?? 0;
        }
      }
      await api('PUT', `${at}/lines/${line.id}`, body);
      if (body.updateBook) priceBookCache = null;
      sheet.close();
      await reload();
    });
  });
  draw();
  sheet.append(f);
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/**
 * Saves the estimate as a numbered version (POST /api/projects/:id/estimate/versions) and carries on as BUDGET or
 * FIRM; lists the versions already saved with their totals.
 */
function estimateVersionSheet(e, at, reload) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Versions' });
  const save = (kind) => async () => {
    try { await api('POST', `${at}/versions`, { kind }); sheet.close(); toast(`v${e.version} saved`); await reload(); } catch (err) { toast(err.message); }
  };
  sheet.append(el('div', { class: 'form' },
    el('b', {}, `Save v${e.version}`),
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'primary', onclick: save('firm') }, `Save · go on as FIRM v${e.version + 1}`),
      el('button', { type: 'button', onclick: save(e.kind) }, 'Save')),
    e.versions.length > 0 && el('ul', { class: 'lines' }, e.versions.map((v) => el('li', { class: 'line' }, el('div', { class: 'what' }, el('b', {}, `v${v.version} · ${v.kind === 'firm' ? 'FIRM' : 'BUDGET'}`), el('span', {}, day(v.savedOn))), el('span', { class: 'amount' }, dollars(v.totalCents))))),
    el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'))));
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

// --- Proposal and budget (0054) ---------------------------------------------------
// The estimate's proposal: sent to the client on a signing link (POST /api/projects/:id/estimate/proposal, wording
// from GET .../proposal/preview), shown as Sent > Viewed > Approved with the client's change request if any. Once
// approved, the Budget card compares the approved cost lines with spending on the job (GET /api/projects/:id/budget)
// and puts each payment on a line (PUT /api/projects/:id/budget/links). Money rights only; the server checks again.

/** Sent > Viewed > Approved for the estimate's latest proposal, or nothing before one is sent. */
function proposalChain(e) {
  const p = e.proposal;
  if (!p) return null;
  const step = p.status === 'signed' ? 3 : p.viewedAt ? 2 : 1;
  const cls = (n) => (n < step || step === 3 ? 'done' : n === step ? 'now' : '');
  return el('div', {},
    el('div', { class: 'prop-chain', 'aria-label': 'Proposal' }, el('span', { class: cls(1) }, 'Sent'), el('span', { class: cls(2) }, 'Viewed'), el('span', { class: cls(3) }, 'Approved')),
    el('div', { class: 'prop-note' }, p.status === 'signed' ? `Approved by ${p.signedName} · ${moment(p.signedAt)}` : `Sent ${moment(p.sentAt)}${p.viewedAt ? ` · viewed ${moment(p.viewedAt)}` : ''}`),
    p.changeRequest && p.status !== 'signed' && el('div', { class: 'prop-ask' }, `Changes asked: ${p.changeRequest}`));
}

/** Shows the proposal as the client will read it and sends it; a new proposal cancels the open one. */
async function proposalSheet(job, e, at, reload) {
  let wording;
  try { wording = await api('GET', `${at}/proposal/preview`); } catch (err) { return toast(err.message); }
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Send a proposal' });
  const f = el('form', { class: 'form' },
    el('div', { class: 'row' }, el('b', {}, wording.title), el('span', { class: 'spacer' }), el('b', {}, dollars(wording.totalCents))),
    el('pre', { class: 'prop-text' }, wording.body),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Name', el('input', { name: 'recipientName', maxlength: 120, value: job.clientPm || job.clientName || '', autocomplete: 'off' })),
      el('label', {}, 'Email', el('input', { name: 'recipientEmail', type: 'email', inputmode: 'email', autocapitalize: 'none', maxlength: 254, value: job.clientPmEmail || job.clientEmail || '', autocomplete: 'off' }))),
    e.proposal && e.proposal.status === 'sent' && el('p', { class: 'meta' }, 'Sending cancels the proposal already sent.'),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Send'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const sent = await api('POST', `${at}/proposal`, { recipientName: f.recipientName.value, recipientEmail: f.recipientEmail.value });
      sheet.close();
      // Without an email the link is copied, so it can be sent another way.
      if (sent.emailed) toast('Proposal sent');
      else { await navigator.clipboard?.writeText(`${location.origin}/sign#${sent.token}`).catch(() => {}); toast('Link copied'); }
      await reload();
    });
  });
  sheet.append(f);
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** The Budget card: spent against the approved cost budget, line by line, and the payments not on a line yet. */
function budgetCard(job, canEdit) {
  const card = el('section', { class: 'card', 'aria-label': 'Budget' }, el('p', { class: 'meta' }, 'Loading budget…'));
  const B = `/api/projects/${job.id}/budget`;
  const draw = async () => {
    let b;
    try { b = await api('GET', B); } catch (err) { return card.replaceChildren(notice(err.message, 'error')); }
    if (!b.approved) return card.replaceChildren();
    const over = b.lines.filter((l) => l.actualCents > l.budgetCents).length;
    const spentPct = b.budgetCents ? Math.round((b.actualCents / b.budgetCents) * 100) : 0;
    const line = (l) => {
      const pct = l.budgetCents ? Math.round((l.actualCents / l.budgetCents) * 100) : l.actualCents ? 999 : 0;
      const bar = el('i', { class: pct > 100 ? 'over' : pct === 100 ? 'full' : '' });
      bar.style.setProperty('width', `${Math.min(pct, 100)}%`);
      return el('div', { class: 'bud-line' },
        el('div', { class: 'bud-row' }, el('b', {}, l.category), el('span', { class: 'amount' }, dollars(l.actualCents))),
        el('div', { class: 'bud-meta' }, `Budget ${dollars(l.budgetCents)} · ${pct > 998 ? 'no budget' : `${pct}%`}`),
        el('div', { class: 'bud-bar' }, bar));
    };
    // A payment not on a line: pick its line from the list (the server checks it is this job's payment).
    const openRow = (r) => el('li', { class: 'line bud-open' },
      el('div', { class: 'what' }, el('b', {}, r.title || r.who || 'Payment'), el('span', {}, [r.date && day(r.date), r.category].filter(Boolean).join(' · '))),
      el('span', { class: 'amount' }, dollars(r.amountCents)),
      canEdit && el('select', { 'aria-label': `Budget line for ${r.title || r.who || 'payment'}`, onchange: async (ev) => {
        try { await api('PUT', `${B}/links`, { key: r.key, category: ev.target.value }); await draw(); } catch (err) { toast(err.message); }
      } }, el('option', { value: '' }, 'Line…'), b.categories.map((c) => el('option', { value: c }, c))));
    const openTotal = b.open.reduce((s, r) => s + r.amountCents, 0);
    card.replaceChildren(
      el('div', { class: 'row' }, el('span', { class: 'est-total' }, dollars(b.actualCents)), el('span', { class: 'spacer' }), el('span', { class: 'meta' }, `of ${dollars(b.budgetCents)} cost budget`)),
      el('div', { class: 'row chips' }, el('span', { class: 'chip ok' }, `Approved ${day(b.approvedOn)}`), el('span', { class: 'chip' }, `${spentPct}% spent`), over > 0 && el('span', { class: 'chip excl' }, `${over} over`)),
      el('div', { class: 'meta' }, `Projected profit ${dollars(b.projectedProfitCents)} · ${b.totalCents ? Math.round((b.projectedProfitCents / b.totalCents) * 1000) / 10 : 0}%`),
      el('div', {}, b.lines.map(line)),
      b.open.length > 0 ? el('details', { class: 'est-cat' }, el('summary', {}, el('span', { class: 'est-name' }, `Not on a line · ${b.open.length}`), el('span', { class: 'amount' }, dollars(openTotal))), el('ul', { class: 'lines' }, b.open.map(openRow))) : '');
  };
  draw();
  return card;
}

// --- Subcontractors and their bids (0055) ---------------------------------------------
// More > Subcontractors (#/subs): the company's subs with trades, insurance and history (GET/POST/PUT /api/subs).
// A job's Bids tab: one card per trade (GET/POST /api/projects/:id/bid-packages) with how many subs were invited and
// have bid. A trade's page (#/jobs/<id>/bids/<package id>): the bids side by side (GET /api/bid-packages/:id/level),
// the recommendation and the award (POST .../award), invites (POST .../invites), bids typed in by the office
// (PUT /api/bid-invites/:id), and the subcontracts (sent to sign: POST /api/subcontracts/:id/send; printable:
// #/jobs/<id>/subcontract/<id>; change orders: /api/subcontracts/:id/changes). The sub's own page is /bid#<secret>
// (/api/public/bid/:token, no login). Money rights only; the server checks every call again.

const subsView = { q: '', trade: '' };
const pct1 = (rate) => `${Math.round(rate * 1000) / 10}%`;
const whenWords = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
// <input type="datetime-local"> wants local time without a zone; the server keeps an instant.
const localInput = (iso) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
const fromLocal = (v) => (v ? new Date(v).toISOString() : null);

/** A sub's first-row chip: insurance run out or running out within 30 days, preferred, or new. */
function subChip(s) {
  const t = today();
  if (s.coiExpires && s.coiExpires < t) return el('span', { class: 'chip excl' }, 'COI expired');
  if (s.coiExpires && s.coiExpires <= addDays(t, 30)) return el('span', { class: 'chip excl' }, `COI expires ${day(s.coiExpires)}`);
  if (s.preferred) return el('span', { class: 'chip ok' }, 'Preferred');
  if (!s.bidsIn) return el('span', { class: 'chip rule' }, 'New');
  return null;
}
const subHistory = (s) => (s.bidsIn || s.jobs ? `Won ${s.bidsWon} of ${s.bidsIn} · ${s.jobs} job${s.jobs === 1 ? '' : 's'} · CO ${s.coHistory ? pct1(s.coRate) : 'none yet'}` : 'No bids yet');

async function subsScreen(me) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const mayEdit = me.current.permissions.includes('financials.edit');
  const list = await api('GET', '/api/subs');
  const again = () => subsScreen(me);
  const trades = [...new Set(list.flatMap((s) => s.trades))].sort();
  const search = el('input', { type: 'search', 'aria-label': 'Search subcontractors', value: subsView.q, oninput: () => { subsView.q = search.value; draw(); } });
  const slot = el('span', { class: 'filter-slot' });
  const draw = () => {
    const q = subsView.q.trim().toLowerCase();
    const inTrade = subsView.trade ? list.filter((s) => s.trades.includes(subsView.trade)) : list;
    const shown = q ? inTrade.filter((s) => `${s.name} ${s.trades.join(' ')} ${s.contactName}`.toLowerCase().includes(q)) : inTrade;
    search.placeholder = `Search ${subsView.trade || 'subs'} · ${inTrade.length}`;
    slot.replaceChildren(filterIcon('Filter by trade', [['', `All (${list.length})`], ...trades.map((t) => [t, `${t} (${list.filter((s) => s.trades.includes(t)).length})`])], subsView.trade, (v) => { subsView.trade = v; draw(); }));
    // As Clients and Team (owner, 2026-12-22): a table with Name, Trades, Contact, Phone, Email, Subcontracts (with
    // change orders) and Paid; a row opens the sub's page. Phones show each row as a card (recordTable).
    tableSlot.replaceChildren(shown.length ? recordTable('Subcontractors', [
      { head: 'Name', cls: 'name', cell: (s) => el('span', {}, el('a', { href: `#/subs/${s.id}` }, s.name), subChip(s)) },
      { head: 'Trades', cell: (s) => s.trades.join(', ') },
      { head: 'Contact', cell: (s) => s.contactName },
      { head: 'Phone', cell: (s) => s.phone },
      { head: 'Email', cls: 'wrap', cell: (s) => s.email },
      { head: 'Subcontracts', cls: 'num', cell: (s) => (s.subcontractCents ? dollars(s.subcontractCents + s.changeCents) : '—') },
      { head: 'Paid', cls: 'num', cell: (s) => (s.paidCents ? dollars(s.paidCents) : '—') },
    ], shown, (s) => go(`#/subs/${s.id}`)) : el('p', { class: 'meta' }, list.length ? 'No subcontractors match.' : 'No subcontractors yet.'));
  };
  const tableSlot = el('div', { class: 'groups' });
  draw();
  show(header('Subcontractors', me, { href: '#/more', label: 'More' }), nav('more'), el('main', { class: 'main' },
    el('div', { class: 'row search-row' }, el('div', { class: 'search-wrap' }, search, slot), mayEdit && iconButton('plus', 'Add a subcontractor', { onclick: () => subSheet(null, trades, again) })),
    tableSlot));
}

/** Adds or changes a sub; a sub is archived, never deleted (its past bids keep pointing at it). */
function subSheet(s, trades, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': s ? `Edit ${s.name}` : 'New subcontractor' });
  const f = el('form', { class: 'form' },
    el('b', {}, s ? s.name : 'New subcontractor'),
    el('label', {}, 'Company', el('input', { name: 'name', required: true, maxlength: 120, value: s?.name ?? '', autocomplete: 'off' })),
    el('label', {}, 'Trades (comma between)', el('input', { name: 'trades', maxlength: 400, value: s?.trades.join(', ') ?? '', list: 'sub-trades', autocomplete: 'off' })),
    el('datalist', { id: 'sub-trades' }, trades.map((t) => el('option', { value: t }))),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Contact', el('input', { name: 'contactName', maxlength: 120, value: s?.contactName ?? '', autocomplete: 'off' })),
      el('label', {}, 'Phone', el('input', { name: 'phone', type: 'tel', inputmode: 'tel', maxlength: 40, value: s?.phone ?? '', autocomplete: 'off' }))),
    el('label', {}, 'Email', el('input', { name: 'email', type: 'email', inputmode: 'email', autocapitalize: 'none', maxlength: 254, value: s?.email ?? '', autocomplete: 'off' })),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'License', el('input', { name: 'license', maxlength: 60, value: s?.license ?? '', autocomplete: 'off' })),
      el('label', {}, 'Insurance expires', el('input', { name: 'coiExpires', type: 'date', value: s?.coiExpires ?? '' }))),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'preferred', checked: s?.preferred ?? false }), el('span', {}, 'Preferred')),
    // Text alerts (0077): subs get the team's texts (job starts in 7 days and tomorrow, put on a job) at the phone
    // above, once they've agreed; a STOP reply turns this off.
    el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'smsOk', checked: s?.smsOk ?? false }), el('span', {}, 'Text alerts (they agreed to texts at this phone)')),
    el('label', {}, 'Notes', el('textarea', { name: 'notes', rows: 2, maxlength: 1000 }, s?.notes ?? '')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')),
    s && el('button', { type: 'button', class: 'link danger', onclick: async () => {
      if (!confirm(`Archive "${s.name}"? Their past bids stay.`)) return;
      try { await api('POST', `/api/subs/${s.id}/archive`, { archived: true }); sheet.close(); toast('Archived'); await done(); } catch (err) { toast(err.message); }
    } }, icon('archive'), 'Archive'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const body = { name: f.name.value, trades: f.trades.value.split(',').map((t) => t.trim()).filter(Boolean), contactName: f.contactName.value, phone: f.phone.value, email: f.email.value, license: f.license.value, coiExpires: f.coiExpires.value || null, preferred: f.preferred.checked, smsOk: f.smsOk.checked, notes: f.notes.value };
      if (s) await api('PUT', `/api/subs/${s.id}`, body); else await api('POST', '/api/subs', body);
      sheet.close(); toast('Saved'); await done();
    });
  });
  openSheet(sheet, f);
}

/** Shows a bottom sheet holding one form; it closes on a tap outside and goes away when closed. */
function openSheet(sheet, body) {
  sheet.append(body);
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** The job's Bids tab: one line per trade with its coverage, and a trade added from a sheet. */
function bidsCard(me, job, packages, jobFiles, reload) {
  const mayEdit = me.current.permissions.includes('financials.edit');
  const low = packages.filter((p) => p.status === 'open' && p.invites.filter((i) => i.submittedAt).length < 2).length;
  const line = (p) => {
    const inN = p.invites.filter((i) => i.submittedAt).length;
    const bids = p.invites.filter((i) => i.submittedAt).sort((a, b) => a.totalCents - b.totalCents);
    const status = p.status === 'awarded' ? el('span', { class: 'chip ok' }, 'Awarded') : inN < 2 && p.invites.length ? el('span', { class: 'chip excl' }, `${inN} bid${inN === 1 ? '' : 's'}`) : el('span', { class: 'chip rule' }, 'Open');
    const bar = el('i', { class: inN < 2 ? 'over' : inN < 3 ? 'full' : '' });
    bar.style.setProperty('width', `${p.invites.length ? Math.round((inN / p.invites.length) * 100) : 0}%`);
    return el('li', {}, el('a', { class: 'line bid-line', href: `#/jobs/${job.id}/bids/${p.id}` },
      el('div', { class: 'what' },
        el('div', { class: 'bud-row' }, el('b', {}, p.trade), status),
        el('span', { class: 'bud-meta' }, [`${p.invites.length} invited · ${inN} in`, p.dueAt && `due ${whenWords(p.dueAt)}`].filter(Boolean).join(' · ')),
        el('div', { class: 'bud-bar' }, bar),
        el('span', { class: 'bud-meta' }, p.status === 'awarded' ? p.subcontracts.map((c) => `${c.subName} · ${dollars(c.amountCents)}`).join(' · ') : bids[0] ? `Low as bid ${dollars(bids[0].totalCents)} · ${bids[0].subName}` : p.invites.length ? 'No bids yet' : 'No one invited yet')),
      icon('chevRight')));
  };
  return el('section', { class: 'card', 'aria-label': 'Sub bids' },
    el('h2', {}, 'Sub bids'),
    el('div', { class: 'chips' }, el('span', { class: 'chip' }, `${packages.length} trade${packages.length === 1 ? '' : 's'}`), packages.some((p) => p.status === 'awarded') && el('span', { class: 'chip ok' }, `${packages.filter((p) => p.status === 'awarded').length} awarded`), low > 0 && el('span', { class: 'chip excl' }, `${low} low coverage`)),
    el('ul', { class: 'lines' }, packages.length ? packages.map(line) : [el('li', { class: 'meta' }, 'No trades out to bid yet.')]),
    mayEdit && el('div', { class: 'quick-add' }, el('button', { type: 'button', class: 'qa-words', onclick: () => packageSheet(job, null, jobFiles, reload) }, 'Add a trade to bid'), iconButton('plus', 'Add a trade to bid', { onclick: () => packageSheet(job, null, jobFiles, reload) })));
}

/** Adds or changes a trade to bid: its scope list (one item per line), due date, walkthrough, schedule and drawings. */
function packageSheet(job, p, jobFiles, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': p ? `Edit ${p.trade}` : 'New trade to bid' });
  const chosen = new Set(p?.fileIds ?? []);
  const f = el('form', { class: 'form' },
    el('b', {}, p ? p.trade : 'New trade to bid'),
    el('label', {}, 'Trade', el('input', { name: 'trade', required: true, maxlength: 60, value: p?.trade ?? '', autocomplete: 'off' })),
    el('label', {}, 'Scope (one item per line)', el('textarea', { name: 'scope', rows: 6, required: true }, p ? p.scope.map((s) => s.name).join('\n') : '')),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Bids due', el('input', { name: 'dueAt', type: 'datetime-local', value: localInput(p?.dueAt) })),
      el('label', {}, 'Walkthrough', el('input', { name: 'walkthroughAt', type: 'datetime-local', value: localInput(p?.walkthroughAt) }))),
    el('div', { class: 'est-grid2' }, el('label', {}, 'Schedule (weeks)', el('input', { name: 'weeks', inputmode: 'numeric', value: p?.scheduleWeeks ?? '', autocomplete: 'off' })), el('span', {})),
    jobFiles.length > 0 && el('fieldset', { class: 'bid-files' }, el('legend', {}, 'Drawings the subs can download'),
      jobFiles.map((file) => el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: chosen.has(file.id), onchange: (e) => (e.target.checked ? chosen.add(file.id) : chosen.delete(file.id)) }), el('span', {}, file.fileName)))),
    el('label', {}, 'Notes for the subs', el('textarea', { name: 'notes', rows: 2, maxlength: 2000 }, p?.notes ?? '')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')),
    p && p.status === 'open' && el('button', { type: 'button', class: 'link danger', onclick: async () => {
      if (!confirm(`Remove the ${p.trade} bids? The subs' links stop working.`)) return;
      try { await api('DELETE', `/api/bid-packages/${p.id}`); sheet.close(); go(`#/jobs/${job.id}`); } catch (err) { toast(err.message); }
    } }, icon('trash'), 'Remove this trade'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const weeksValue = f.weeks.value.trim();
      const body = { trade: f.trade.value, scope: f.scope.value.split('\n').map((x) => x.trim()).filter(Boolean), dueAt: fromLocal(f.dueAt.value), walkthroughAt: fromLocal(f.walkthroughAt.value), scheduleWeeks: weeksValue ? Number(weeksValue) : null, notes: f.notes.value, fileIds: [...chosen] };
      if (p) await api('PUT', `/api/bid-packages/${p.id}`, body); else await api('POST', `/api/projects/${job.id}/bid-packages`, body);
      sheet.close(); toast('Saved'); await done();
    });
  });
  openSheet(sheet, f);
}

/** Invites subs of the trade (others can be found by search); each sub gets an e-mail with their own link. */
async function inviteSheet(p, done) {
  const all = await api('GET', '/api/subs');
  const invited = new Set(p.invites.map((i) => i.subId));
  const match = (s) => s.trades.some((t) => t.toLowerCase() === p.trade.toLowerCase());
  const chosen = new Set();
  const list = el('div', { class: 'fl-list' });
  const q = el('input', { type: 'search', 'aria-label': 'Search subcontractors', placeholder: 'Search subs', oninput: () => draw() });
  const draw = () => {
    const words = q.value.trim().toLowerCase();
    const shown = all.filter((s) => (words ? s.name.toLowerCase().includes(words) : match(s) || invited.has(s.id))).sort((a, b) => Number(invited.has(a.id)) - Number(invited.has(b.id)));
    list.replaceChildren(...(shown.length ? shown.map((s) => el('label', { class: 'check fl-opt' },
      el('input', { type: 'checkbox', checked: chosen.has(s.id), onchange: (e) => (e.target.checked ? chosen.add(s.id) : chosen.delete(s.id)) }),
      el('span', {}, s.name), el('small', {}, invited.has(s.id) ? 'Invited · new link' : s.coiExpires && s.coiExpires < today() ? 'COI expired' : s.bidsIn ? `Won ${s.bidsWon} of ${s.bidsIn}` : 'New'))) : [el('p', { class: 'meta' }, `No ${p.trade} subs yet. Add them under More > Subcontractors.`)]));
  };
  draw();
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Invite: ${p.trade}` });
  const f = el('form', { class: 'form' }, el('b', {}, `Invite: ${p.trade}`), q, list,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Send'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      if (chosen.size === 0) throw new Error('Choose at least one subcontractor.');
      const sent = await api('POST', `/api/bid-packages/${p.id}/invites`, { subIds: [...chosen] });
      // A sub without an e-mail: their link is copied, to send by text or another way.
      const missed = sent.invites.filter((i) => !i.emailed);
      if (missed.length === 1) await navigator.clipboard?.writeText(`${location.origin}/bid#${missed[0].token}`).catch(() => {});
      sheet.close();
      toast(missed.length === 0 ? `${sent.invites.length} invited` : missed.length === 1 ? `${missed[0].subName}'s link copied` : `${sent.invites.length - missed.length} e-mailed · ${missed.length} have no e-mail`);
      await done();
    });
  });
  openSheet(sheet, f);
}

/** The office types in a bid a sub sent another way: a price per item, or excluded. */
function typedBidSheet(p, inv, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Bid from ${inv.subName}` });
  const rows = p.scope.map((s) => {
    const v = inv.prices?.[s.key];
    const box = el('input', { inputmode: 'decimal', 'aria-label': `${s.name}: price`, value: Number.isFinite(v) ? (v / 100).toFixed(2) : '', autocomplete: 'off' });
    const out = el('input', { type: 'checkbox', 'aria-label': `${s.name}: excluded`, checked: v === null });
    return { s, box, out, node: el('div', { class: 'bid-item' }, el('span', {}, s.name), box, el('label', { class: 'check' }, out, el('small', {}, 'Excl'))) };
  });
  // A PDF quote: the one the sub attached on their page, or one picked here from an e-mail. The reader fills the
  // boxes as a draft (POST /api/bid-invites/:id/read-quote); nothing is saved until Save, which keeps the PDF.
  let source = 'typed';
  let quote = null;
  const fill = (draft) => {
    for (const r of rows) {
      const v = draft.prices[r.s.key];
      r.out.checked = v === null;
      r.box.value = Number.isFinite(v) ? (v / 100).toFixed(2) : '';
    }
    if (draft.scheduleWeeks) f.weeks.value = draft.scheduleWeeks;
    if (draft.exclusions) f.exclusions.value = draft.exclusions;
    source = 'pdf';
    note.textContent = draft.lumpSum ? 'One lump sum on the quote: it is on the first item; split it if needed.' : 'Read from the PDF. Check each price, then Save.';
  };
  const read = async (fileBase64) => {
    note.textContent = 'Reading the quote…';
    try { fill(await api('POST', `/api/bid-invites/${inv.id}/read-quote`, fileBase64 ? { fileBase64 } : {})); } catch (err) { note.textContent = err.message; }
  };
  const picker = el('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true, 'aria-label': 'Quote PDF', onchange: async () => {
    const file = picker.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { note.textContent = 'The quote PDF can be up to 5 MB.'; return; }
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    quote = { quoteBase64: btoa(bin), quoteFileName: file.name };
    await read(quote.quoteBase64);
  } });
  const note = el('p', { class: 'meta', role: 'status' });
  const f = el('form', { class: 'form' }, el('div', { class: 'row' }, el('b', {}, `Bid from ${inv.subName}`), el('span', { class: 'spacer' }),
    inv.hasQuote && el('button', { type: 'button', class: 'small', onclick: () => read() }, 'Read their PDF'),
    picker, iconButton('clip', 'Read a PDF quote', { onclick: () => picker.click() })), note, ...rows.map((r) => r.node),
    el('div', { class: 'est-grid2' }, el('label', {}, 'Schedule (weeks)', el('input', { name: 'weeks', inputmode: 'numeric', value: inv.scheduleWeeks ?? '' })), el('span', {})),
    el('label', {}, 'Exclusions and notes', el('textarea', { name: 'exclusions', rows: 2, maxlength: 2000 }, inv.exclusions ?? '')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const prices = {};
      for (const r of rows) {
        if (r.out.checked) { prices[r.s.key] = null; continue; }
        const c = parseDollars(r.box.value);
        if (c === undefined) throw new Error(`Enter the price of “${r.s.name}” as a number.`);
        if (c !== null) prices[r.s.key] = c;
      }
      await api('PUT', `/api/bid-invites/${inv.id}`, { prices, exclusions: f.exclusions.value, scheduleWeeks: f.weeks.value.trim() ? Number(f.weeks.value) : null, source, ...(quote ?? {}) });
      sheet.close(); toast('Bid saved'); await done();
    });
  });
  openSheet(sheet, f);
}

/** A trade's page: the bids compared, the recommendation, invites and who has not bid, then the subcontracts. */
async function bidPackageScreen(me, jobId, packageId) {
  if (!me.current.permissions.includes('financials.view')) return go(`#/jobs/${jobId}`);
  const mayEdit = me.current.permissions.includes('financials.edit');
  const [job, packages, jobFiles, lv] = await Promise.all([api('GET', `/api/projects/${jobId}`), api('GET', `/api/projects/${jobId}/bid-packages`), api('GET', `/api/projects/${jobId}/files`), api('GET', `/api/bid-packages/${packageId}/level`)]);
  const p = packages.find((x) => x.id === packageId);
  if (!p) return go(`#/jobs/${jobId}`);
  const again = async () => { const y = window.scrollY; await bidPackageScreen(me, jobId, packageId); window.scrollTo(0, y); };
  const open = p.status === 'open';
  const rec = lv.recommendation;
  const award = (inviteId, name) => async () => {
    if (!confirm(`Award ${p.trade} to ${name}?${rec && rec.inviteId === inviteId && rec.splits.length ? ` Items they left out go to the lowest bidder for each.` : ''}`)) return;
    try { await api('POST', `/api/bid-packages/${packageId}/award`, { inviteId }); toast('Awarded'); await again(); } catch (err) { toast(err.message); }
  };
  const flags = (b) => [b.late && el('span', { class: 'chip excl' }, 'Late'), b.slow && el('span', { class: 'chip excl' }, `${b.scheduleWeeks} weeks`), !b.coiOk && el('span', { class: 'chip excl' }, 'COI expired'),
    b.source === 'typed' && el('span', { class: 'chip rule' }, 'Typed in'), b.source === 'pdf' && el('span', { class: 'chip rule' }, 'From PDF')].filter(Boolean);
  const cell = (b, it) => {
    const c = b.cells[it.key];
    if (Number.isFinite(c.cents)) return el('td', { class: c.low ? 'lo' : '' }, dollars(c.cents));
    return el('td', { class: 'pl' }, c.plugCents !== null ? `${c.excluded ? 'Excl' : 'Not priced'} → ${dollars(c.plugCents)}` : c.excluded ? 'Excl' : '—');
  };
  // Desktop: the full grid. Phones: one card per bid with the same figures (the grid would not fit).
  const table = lv.bidders.length > 0 && el('div', { class: 'lv-wrap' }, el('table', { class: 'lv' },
    el('thead', {}, el('tr', {}, el('th', {}, `Scope · ${lv.bidders.length} of ${lv.bidders.length + lv.notIn.length} bid`),
      lv.bidders.map((b) => el('th', { class: rec?.inviteId === b.inviteId ? 'win' : '' }, el('b', {}, b.name), el('small', {}, `${b.coHistory ? `CO ${pct1(b.coRate)}` : `No history (${pct1(b.coRate)})`} · won ${b.bidsWon} of ${b.bidsIn}`), el('div', { class: 'chips' }, flags(b)))))),
    el('tbody', {},
      lv.items.map((it) => el('tr', {}, el('td', {}, it.name), lv.bidders.map((b) => cell(b, it)))),
      el('tr', { class: 'tot' }, el('td', {}, 'As bid'), lv.bidders.map((b) => el('td', {}, dollars(b.rawCents)))),
      el('tr', { class: 'lev' }, el('td', {}, 'Leveled (gaps plugged)'), lv.bidders.map((b) => el('td', {}, dollars(b.leveledCents)))),
      el('tr', { class: 'tot' }, el('td', {}, 'Expected with change-order history'), lv.bidders.map((b) => el('td', { class: rec?.inviteId === b.inviteId ? 'lo' : '' }, dollars(b.expectedCents)))),
      el('tr', {}, el('td', {}, 'Schedule'), lv.bidders.map((b) => el('td', { class: b.slow ? 'ex' : '' }, b.scheduleWeeks ? `${b.scheduleWeeks} weeks` : '—'))),
      el('tr', {}, el('td', {}, 'Exclusions'), lv.bidders.map((b) => el('td', { class: 'note' }, b.exclusions || '—'))),
      open && mayEdit && el('tr', {}, el('td', {}), lv.bidders.map((b) => el('td', {}, el('button', { type: 'button', class: 'small', onclick: award(b.inviteId, b.name) }, 'Award')))))));
  // Phones: the recommended bid first, then by expected cost.
  const byExpected = [...lv.bidders].sort((x, y) => (rec?.inviteId === y.inviteId) - (rec?.inviteId === x.inviteId) || x.expectedCents - y.expectedCents);
  const cards = byExpected.map((b) => el('div', { class: `card bid-card${rec?.inviteId === b.inviteId ? ' win' : ''}` },
    el('div', { class: 'bud-row' }, el('b', {}, b.name), el('span', { class: 'amount' }, dollars(b.expectedCents))),
    el('div', { class: 'chips' }, rec?.inviteId === b.inviteId && el('span', { class: 'chip ok' }, 'Recommended'), ...flags(b)),
    el('div', { class: 'bud-meta' }, `As bid ${dollars(b.rawCents)} · leveled ${dollars(b.leveledCents)} · CO ${pct1(b.coRate)}${b.coHistory ? '' : ' (no history)'}`),
    el('ul', { class: 'bid-cells' }, lv.items.map((it) => { const c = b.cells[it.key]; return el('li', {}, el('span', {}, it.name), el('span', { class: Number.isFinite(c.cents) ? (c.low ? 'lo' : '') : 'pl' }, Number.isFinite(c.cents) ? dollars(c.cents) : c.plugCents !== null ? `${c.excluded ? 'Excl' : 'Not priced'} → ${dollars(c.plugCents)}` : 'Excl')); })),
    b.exclusions && el('div', { class: 'bud-meta' }, `Exclusions: ${b.exclusions}`),
    open && mayEdit && el('button', { type: 'button', class: 'small', onclick: award(b.inviteId, b.name) }, 'Award')));
  const recCard = open && rec && el('section', { class: 'card', 'aria-label': 'Recommendation' },
    el('h2', {}, 'Recommendation'),
    el('p', {}, el('b', {}, rec.name), ` at ${dollars(rec.rawCents)}${rec.splits.filter((s) => s.inviteId).map((s) => `, plus ${lv.items.find((i) => i.key === s.key).name.toLowerCase()} from ${s.name} at ${dollars(s.cents)}`).join('')}. Lowest expected cost once gaps and past change orders are counted.`),
    mayEdit && el('div', { class: 'row' }, el('button', { type: 'button', class: 'primary', onclick: award(rec.inviteId, rec.name) }, 'Award')));
  const notIn = lv.notIn.length > 0 && el('section', { class: 'card', 'aria-label': 'Not in yet' }, el('h2', {}, 'Not in yet'),
    el('ul', { class: 'lines' }, lv.notIn.map((n) => {
      const inv = p.invites.find((i) => i.id === n.inviteId);
      return el('li', { class: 'line' }, el('div', { class: 'what' }, el('b', {}, n.name), el('span', {}, n.declined ? 'Not bidding' : n.viewed ? 'Opened the link' : 'Not opened yet')),
        open && mayEdit && el('button', { type: 'button', class: 'small', onclick: () => typedBidSheet(p, inv, again) }, 'Type bid'));
    })));
  const contracts = p.subcontracts.length > 0 && el('section', { class: 'card', 'aria-label': 'Subcontracts' }, el('h2', {}, 'Subcontracts'),
    el('ul', { class: 'lines' }, p.subcontracts.map((c) => el('li', { class: 'line' },
      el('div', { class: 'what' }, el('b', {}, c.subName), el('span', { class: 'fl-meta' }, el('span', {}, `${c.itemKeys.length} item${c.itemKeys.length === 1 ? '' : 's'}`),
        c.documentStatus === 'signed' ? el('span', { class: 'chip ok' }, 'Signed') : c.documentStatus === 'sent' ? el('span', { class: 'chip rule' }, 'Sent to sign') : null,
        c.changeCents ? el('span', {}, `CO ${dollars(c.changeCents)}`) : null)),
      el('span', { class: 'amount' }, dollars(c.amountCents + c.changeCents)),
      iconButton('file', 'Subcontract PDF', { href: `#/jobs/${jobId}/subcontract/${c.id}` }),
      mayEdit && c.documentStatus !== 'signed' && iconButton('send', 'Send to sign', { onclick: async () => {
        try { const d = await api('POST', `/api/subcontracts/${c.id}/send`, {}); if (!d.emailed) { await navigator.clipboard?.writeText(`${location.origin}/sign#${d.token}`).catch(() => {}); toast('Link copied'); } else toast('Sent to sign'); await again(); } catch (err) { toast(err.message); }
      } }),
      mayEdit && iconButton('plus', 'Add a change order', { onclick: () => subChangeSheet(c, again) })))));
  show(
    header(`${p.trade} bids`, me, { href: `#/jobs/${jobId}`, label: job.name }),
    nav('jobs'),
    el('main', { class: 'main' },
      el('section', { class: 'card', 'aria-label': p.trade },
        el('div', { class: 'bud-row' }, el('b', {}, `${p.trade} · ${job.name}`), p.status === 'awarded' ? el('span', { class: 'chip ok' }, 'Awarded') : el('span', { class: 'chip rule' }, 'Open')),
        el('div', { class: 'bud-meta' }, [p.dueAt && `Due ${whenWords(p.dueAt)}`, p.walkthroughAt && `walkthrough ${whenWords(p.walkthroughAt)}`, p.scheduleWeeks && `${p.scheduleWeeks} weeks`, `${p.scope.length} scope items`].filter(Boolean).join(' · ')),
        open && mayEdit && el('div', { class: 'row' }, iconButton('pencil', 'Edit the trade', { onclick: () => packageSheet(job, p, jobFiles, again) }), el('span', { class: 'spacer' }), iconButton('mail', 'Invite subs', { class: 'primary-icon', onclick: () => inviteSheet(p, again) }))),
      recCard,
      lv.bidders.length ? el('section', { class: 'card lv-card', 'aria-label': 'Bids compared' }, table) : el('section', { class: 'card' }, el('p', { class: 'meta' }, p.invites.length ? 'No bids in yet.' : 'Invite subs to bid.')),
      el('div', { class: 'bid-cards' }, cards),
      notIn,
      contracts),
  );
}

/** A change order on a subcontract (it counts toward the sub's change-order rate). */
function subChangeSheet(c, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Change order: ${c.subName}` });
  const f = el('form', { class: 'form' }, el('b', {}, `Change order · ${c.subName}`),
    el('label', {}, 'What changed', el('input', { name: 'title', required: true, maxlength: 200, autocomplete: 'off' })),
    el('div', { class: 'est-grid2' }, el('label', {}, 'Amount (minus to take off)', el('input', { name: 'amount', inputmode: 'decimal', required: true, autocomplete: 'off' })), el('label', {}, 'Date', el('input', { name: 'date', type: 'date', value: today() }))),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const raw = f.amount.value.trim();
      const minus = raw.startsWith('-');
      const cents = needDollars(raw.replace(/^-/, ''), 'the amount');
      await api('POST', `/api/subcontracts/${c.id}/changes`, { title: f.title.value, amountCents: minus ? -cents : cents, changeDate: f.date.value || null });
      sheet.close(); toast('Saved'); await done();
    });
  });
  openSheet(sheet, f);
}

/** The subcontract as a page to print or save as PDF (the browser's Print > Save as PDF). */
async function subcontractScreen(me, jobId, id) {
  const w = await api('GET', `/api/subcontracts/${id}/wording`);
  show(
    header('Subcontract', me, { href: `#/jobs/${jobId}`, label: 'Job' }),
    nav('jobs'),
    el('main', { class: 'main' }, el('section', { class: 'card sc-doc', 'aria-label': w.title },
      el('div', { class: 'row no-print' }, el('span', { class: 'spacer' }), iconButton('down', 'Print or save as PDF', { onclick: () => window.print() })),
      el('h2', {}, w.title), el('pre', { class: 'prop-text sc-text' }, w.body),
      el('div', { class: 'sc-sign' }, el('div', {}, el('span', {}, 'Contractor'), el('i', {})), el('div', {}, el('span', {}, 'Subcontractor'), el('i', {}))))),
  );
}

// --- Payments to subs (owner, 2026-12-21) -------------------------------------------------------------------------
// What each sub is owed and has been paid (src/services/subpay.js). A job's Money tab lists its subcontracts
// (GET /api/projects/:id/subcontracts) with an Add (POST, no bid needed); a row opens the subcontract's page
// (#/jobs/<job>/subs/<id>: GET/PATCH/DELETE /api/subcontracts/:id) with Record payment (POST .../payments), change
// orders and the payments list. A sub's own page (#/subs/<id>) shows every job's subcontract with paid and left
// (GET /api/subs/:id/payments). Money rights only; amounts are typed in dollars and sent in cents.

const PAY_METHODS = [['check', 'Check'], ['ach', 'ACH'], ['card', 'Card'], ['cash', 'Cash'], ['other', 'Other']];
const subMoneyLine = (c) => [`Total ${dollars(c.totalCents)}`, `Paid ${dollars(c.paidCents)}`, c.heldCents > 0 && `Held ${dollars(c.heldCents)}`, `Left ${dollars(c.leftCents)}`].filter(Boolean).join(' · ');
/** First-row chip: paid in full, signed, or sent to sign. */
const subStateChip = (c) => (c.totalCents > 0 && c.leftCents <= 0 ? el('span', { class: 'chip ok' }, 'Paid in full')
  : c.documentStatus === 'signed' ? el('span', { class: 'chip ok' }, 'Signed') : c.documentStatus === 'sent' ? el('span', { class: 'chip rule' }, 'Sent to sign') : null);

/**
 * Job Money tab card: the job's subcontracts, built like its neighbours Change orders, Docs with signature and Costs
 * (owner, 2026-12-21: "same as other cards"): a folding heading with the lock (hidden from crew), the + that opens the
 * add pop-up, and the total of the subcontracts; each line is the sub and trade, what is paid and left, and its total,
 * and opens the subcontract's page. Loads itself.
 */
function subcontractsCard(job, mayEdit) {
  const ul = el('ul', { class: 'lines', 'aria-label': 'Subcontracts' });
  const total = el('span', { class: 'amount total', hidden: true });
  const card = el('section', { class: 'card', 'aria-label': 'Subcontracts', 'aria-busy': 'true' },
    cardHead('Subcontracts', `${job.id}:subs`, mayEdit, [hiddenChip(), mayEdit && iconButton('plus', 'Add a subcontract', { class: 'head-add', onclick: () => addSubcontractForm(job) }), total]),
    ul);
  api('GET', `/api/projects/${job.id}/subcontracts`).then((list) => {
    ul.replaceChildren(...list.flatMap((c) => [el('li', {}, el('a', { class: 'line', href: `#/jobs/${job.id}/subs/${c.id}`, 'aria-label': `${c.subName}, ${c.trade}: ${subMoneyLine(c)}` },
      el('div', { class: 'what' }, el('b', {}, `${c.subName} · ${c.trade}`), el('span', {}, [`Paid ${dollars(c.paidCents)}`, c.heldCents > 0 && `held ${dollars(c.heldCents)}`, c.leftCents <= 0 && c.totalCents > 0 ? 'paid in full' : `left ${dollars(c.leftCents)}`, c.documentStatus === 'signed' && 'signed'].filter(Boolean).join(' · '))),
      el('span', { class: 'when' }, dollars(c.totalCents)))),
      // One line per payment under its subcontract, like the Costs card's lines.
      // Indented and lighter, with "Paid" on the amount, so a payment never reads as a second subcontract.
      ...(c.payments || []).map((p) => el('li', { class: 'sp-pay' }, el('a', { class: 'line', href: `#/jobs/${job.id}/subs/${c.id}`, 'aria-label': `${c.subName} payment ${dollars(p.amountCents)} on ${day(p.paidOn)}` },
        el('div', { class: 'what' }, el('b', {}, p.release ? 'Retainage paid out' : 'Payment'),
          el('span', {}, [day(p.paidOn), PAY_METHODS.find(([v]) => v === p.method)?.[1], p.reference && `#${p.reference}`, p.retainageCents > 0 && `held ${dollars(p.retainageCents)}`].filter(Boolean).join(' · '))),
        el('span', { class: 'when paid' }, `Paid ${dollars(p.amountCents)}`))))]));
    ul.hidden = list.length === 0;
    total.textContent = dollars(list.reduce((t, c) => t + c.totalCents, 0));
    total.hidden = list.length === 0;
    card.removeAttribute('aria-busy');
  }, () => card.remove());
  return card;
}

/** Adds a subcontract without a bid: the sub, trade, amount, retainage and scope. */
async function addSubcontractForm(job) {
  const subs = await api('GET', '/api/subs');
  if (!subs.length) { toast('Add the subcontractor first, under More > Subcontractors.'); return go('#/subs'); }
  const pick = el('select', { name: 'subId', required: true, 'aria-label': 'Subcontractor' }, el('option', { value: '' }, 'Choose…'), subs.map((s) => el('option', { value: s.id }, s.name)));
  const trade = el('input', { name: 'trade', required: true, maxlength: 80, autocomplete: 'off', placeholder: 'Electrical' });
  // The sub's first trade fills the box until someone types in it.
  pick.addEventListener('change', () => { const s = subs.find((x) => x.id === pick.value); if (s?.trades[0] && !trade.dataset.typed) trade.value = s.trades[0]; });
  trade.addEventListener('input', () => { trade.dataset.typed = '1'; });
  popupForm('Add a subcontract', [
    el('label', {}, 'Subcontractor', pick),
    el('label', {}, 'Trade', trade),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Amount', el('input', { name: 'amount', inputmode: 'decimal', required: true, autocomplete: 'off', placeholder: '25000' })),
      el('label', {}, 'Retainage %', el('input', { name: 'retainage', inputmode: 'decimal', autocomplete: 'off', placeholder: '0' }))),
    el('label', {}, 'Scope (one item per line)', el('textarea', { name: 'scope', rows: 3, maxlength: 4000 })),
  ], async (f) => {
    const made = await api('POST', `/api/projects/${job.id}/subcontracts`, { subId: f.subId.value, trade: f.trade.value, amountCents: needDollars(f.amount.value, 'the amount'), retainagePct: f.retainage.value.trim() ? Number(f.retainage.value) : 0, scope: f.scope.value });
    toast('Subcontract added');
    go(`#/jobs/${job.id}/subs/${made.id}`);
  }, { redrawAfter: false });
}

/** Records a payment to the sub (or pays out held retainage), optionally filled in from a register check. */
function subPaymentForm(c) {
  const pct = c.retainagePct;
  const amount = el('input', { name: 'amount', inputmode: 'decimal', required: true, autocomplete: 'off' });
  const held = el('input', { name: 'held', inputmode: 'decimal', autocomplete: 'off' });
  const date = el('input', { name: 'paidOn', type: 'date', required: true, value: today() });
  const ref = el('input', { name: 'reference', maxlength: 40, autocomplete: 'off' });
  const method = el('select', { name: 'method' }, PAY_METHODS.map(([v, w]) => el('option', { value: v }, w)));
  const release = el('input', { type: 'checkbox', name: 'release' });
  // Retainage is held back on what the sub billed: paid = billed - held, so held = paid x pct / (100 - pct).
  const fillHeld = () => {
    if (!pct || release.checked || held.dataset.typed) return;
    const cents = parseDollars(amount.value);
    held.value = Number.isFinite(cents) && cents > 0 ? (Math.round((cents * pct) / (100 - pct)) / 100).toFixed(2) : '';
  };
  amount.addEventListener('input', fillHeld);
  held.addEventListener('input', () => { held.dataset.typed = '1'; });
  const heldBox = el('label', { hidden: !pct }, `Retainage held back (${pct}%)`, held);
  release.addEventListener('change', () => { heldBox.hidden = release.checked || !pct; if (release.checked && !amount.value) amount.value = (c.heldCents / 100).toFixed(2); });
  const fromCheck = c.checks.length > 0 && el('div', { class: 'sp-checks' }, el('small', { class: 'jc-lab' }, 'From the check register'),
    el('div', { class: 'chips' }, c.checks.slice(0, 6).map((k) => el('button', { type: 'button', class: 'chip sheet', onclick: () => {
      amount.value = (k.amountCents / 100).toFixed(2); date.value = k.date; ref.value = k.checkNumber; method.value = 'check'; fillHeld();
    } }, `${k.checkNumber ? `#${k.checkNumber} ` : ''}${k.payee} ${dollars(k.amountCents)}`))));
  popupForm(`Pay ${c.subName}`, [
    el('div', { class: 'est-grid2' }, el('label', {}, 'Amount paid', amount), el('label', {}, 'Date', date)),
    heldBox,
    el('div', { class: 'est-grid2' }, el('label', {}, 'Method', method), el('label', {}, 'Check or confirmation #', ref)),
    c.heldCents > 0 && el('label', { class: 'check' }, release, el('span', {}, `Paying out held retainage (${dollars(c.heldCents)} held)`)),
    fromCheck,
    el('label', {}, 'Note', el('input', { name: 'note', maxlength: 300, autocomplete: 'off' })),
  ], async (f) => {
    await api('POST', `/api/subcontracts/${c.id}/payments`, {
      paidOn: f.paidOn.value, amountCents: needDollars(f.amount.value, 'the amount paid'), release: f.release?.checked === true,
      retainageCents: f.release?.checked || !pct ? 0 : parseDollars(f.held.value) ?? 0, method: f.method.value, reference: f.reference.value, note: f.note.value,
    });
    toast('Payment recorded');
  });
}

/** Changes the retainage, and on a subcontract added without a bid that is not signed, its trade, amount and scope. */
function subTermsForm(c) {
  const terms = !c.packageId && c.documentStatus !== 'signed';
  popupForm(`${c.subName} · ${c.trade}`, [
    terms && el('label', {}, 'Trade', el('input', { name: 'trade', required: true, maxlength: 80, value: c.trade, autocomplete: 'off' })),
    el('div', { class: 'est-grid2' },
      terms && el('label', {}, 'Amount', el('input', { name: 'amount', inputmode: 'decimal', required: true, value: (c.amountCents / 100).toFixed(2), autocomplete: 'off' })),
      el('label', {}, 'Retainage %', el('input', { name: 'retainage', inputmode: 'decimal', value: String(c.retainagePct), autocomplete: 'off' }))),
    terms && el('label', {}, 'Scope (one item per line)', el('textarea', { name: 'scope', rows: 3, maxlength: 4000 }, c.scope)),
    !terms && el('p', { class: 'meta' }, c.packageId ? 'The amount comes from the awarded bid; changes go in as change orders.' : 'Signed: changes go in as change orders.'),
  ], async (f) => {
    const body = { retainagePct: f.retainage.value.trim() ? Number(f.retainage.value) : 0 };
    if (terms) Object.assign(body, { trade: f.trade.value, amountCents: needDollars(f.amount.value, 'the amount'), scope: f.scope.value });
    await api('PATCH', `/api/subcontracts/${c.id}`, body);
    toast('Saved');
  });
}

/** A subcontract's page: what it is worth, paid, held and left; Record payment; change orders and payments. */
async function subPayScreen(me, jobId, id) {
  if (!me.current.permissions.includes('financials.view')) return go(`#/jobs/${jobId}`);
  const mayEdit = me.current.permissions.includes('financials.edit');
  const c = await api('GET', `/api/subcontracts/${id}`);
  const fig = (label, cents, cls = '') => el('div', { class: `sp-fig ${cls}`.trim() }, el('small', {}, label), el('b', {}, dollars(cents)));
  const removable = mayEdit && !c.packageId && c.documentStatus !== 'signed' && c.paidCents === 0;
  const head = el('section', { class: 'card sp-head', 'aria-label': `${c.subName} subcontract` },
    el('div', { class: 'bud-row' }, el('a', { class: 'sp-name', href: `#/subs/${c.subId}` }, c.subName), el('span', { class: 'chip' }, c.trade), subStateChip(c)),
    el('span', { class: 'meta' }, [c.jobName, c.retainagePct ? `${c.retainagePct}% retainage` : 'No retainage', !c.packageId && 'Added without a bid'].filter(Boolean).join(' · ')),
    el('div', { class: 'sp-figs' },
      fig('Subcontract', c.amountCents), fig('Change orders', c.changeCents), fig('Total', c.totalCents),
      fig('Paid', c.paidCents, 'good'), fig('Retainage held', c.heldCents), fig('Left to pay', c.leftCents, c.leftCents > 0 ? 'warn' : '')),
    mayEdit && el('div', { class: 'row' },
      // Nothing left to pay and no retainage still held: no Record payment (owner, 2026-12-25).
      (c.leftCents > 0 || c.heldCents > 0) && el('button', { type: 'button', class: 'primary', onclick: () => subPaymentForm(c) }, 'Record payment'),
      el('span', { class: 'spacer' }),
      iconButton('plus', 'Add a change order', { onclick: () => subChangeSheet(c, () => subPayScreen(me, jobId, id)) }),
      iconButton('pencil', 'Edit terms and retainage', { onclick: () => subTermsForm(c) }),
      iconButton('file', 'Subcontract PDF', { href: `#/jobs/${jobId}/subcontract/${c.id}` }),
      removable && iconButton('trash', 'Remove this subcontract', { onclick: async () => {
        if (!confirm(`Remove the ${c.trade} subcontract with ${c.subName}?`)) return;
        try { await api('DELETE', `/api/subcontracts/${c.id}`); toast('Removed'); go(`#/jobs/${jobId}`); } catch (err) { toast(err.message); }
      } })),
    c.scope && el('p', { class: 'cc-words meta' }, c.scope));
  const payments = el('section', { class: 'card', 'aria-label': 'Payments' }, el('h2', {}, 'Payments'),
    c.payments.length === 0 ? el('p', { class: 'meta' }, 'No payments yet.') : el('ul', { class: 'lines sp-list' }, c.payments.map((p) => el('li', { class: 'line' },
      el('div', { class: 'what' },
        el('div', { class: 'bud-row' }, el('b', {}, dollars(p.amountCents)), p.release && el('span', { class: 'chip ok' }, 'Retainage paid out')),
        el('span', { class: 'fl-meta' }, [day(p.paidOn), PAY_METHODS.find(([v]) => v === p.method)?.[1], p.reference && `#${p.reference}`, p.retainageCents > 0 && `held ${dollars(p.retainageCents)}`, p.note].filter(Boolean).join(' · '))),
      mayEdit && iconButton('trash', `Remove the ${dollars(p.amountCents)} payment of ${day(p.paidOn)}`, { onclick: async () => {
        if (!confirm(`Remove the ${dollars(p.amountCents)} payment of ${day(p.paidOn)}?`)) return;
        try { await api('DELETE', `/api/subcontract-payments/${p.id}`); toast('Removed'); await subPayScreen(me, jobId, id); } catch (err) { toast(err.message); }
      } })))));
  const changes = c.changes.length > 0 && el('section', { class: 'card', 'aria-label': 'Change orders' }, el('h2', {}, 'Change orders'),
    el('ul', { class: 'lines' }, c.changes.map((x) => el('li', { class: 'line' }, el('div', { class: 'what' }, el('b', {}, x.title), x.changeDate && el('span', { class: 'fl-meta' }, day(x.changeDate))), el('span', { class: 'amount' }, dollars(x.amountCents))))));
  show(header(c.subName, me, { href: `#/jobs/${jobId}`, label: c.jobName }), nav('jobs'), el('main', { class: 'main' }, head, payments, changes));
}

/** A sub's page: their details (edited in the sub sheet) and Payments: every job's subcontract with paid and left. */
async function subScreen(me, id) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const mayEdit = me.current.permissions.includes('financials.edit');
  const [list, contracts] = await Promise.all([api('GET', '/api/subs'), api('GET', `/api/subs/${id}/payments`)]);
  const s = list.find((x) => x.id === id);
  if (!s) return go('#/subs');
  const trades = [...new Set(list.flatMap((x) => x.trades))].sort();
  const sum = (k) => contracts.reduce((t, c) => t + c[k], 0);
  const info = el('section', { class: 'card', 'aria-label': s.name },
    el('div', { class: 'bud-row' }, el('b', {}, s.name), subChip(s), el('span', { class: 'spacer' }), mayEdit && iconButton('pencil', `Edit ${s.name}`, { onclick: () => subSheet(s, trades, () => subScreen(me, id)) })),
    s.trades.length > 0 && el('span', { class: 'fl-meta' }, s.trades.map((t) => el('span', { class: 'chip' }, t))),
    el('span', { class: 'meta' }, [s.contactName, s.phone, s.email].filter(Boolean).join(' · ') || 'No contact yet'),
    el('span', { class: 'meta' }, [s.license && `License ${s.license}`, s.coiExpires && `Insurance to ${day(s.coiExpires)}`, subHistory(s)].filter(Boolean).join(' · ')));
  const pays = el('section', { class: 'card', 'aria-label': 'Payments' }, el('h2', {}, 'Payments'),
    contracts.length > 0 && el('p', { class: 'meta' }, `Total ${dollars(sum('totalCents'))} · Paid ${dollars(sum('paidCents'))}${sum('heldCents') > 0 ? ` · Held ${dollars(sum('heldCents'))}` : ''} · Left ${dollars(sum('leftCents'))}`),
    contracts.length === 0 ? el('p', { class: 'meta' }, 'No subcontracts yet.') : el('ul', { class: 'lines sp-list' }, contracts.map((c) => el('li', {}, el('a', { class: 'line as-row', href: `#/jobs/${c.projectId}/subs/${c.id}` },
      el('div', { class: 'what' }, el('div', { class: 'bud-row' }, el('b', {}, c.jobName), el('span', { class: 'chip' }, c.trade), subStateChip(c)), el('span', { class: 'fl-meta' }, subMoneyLine(c))))))));
  show(header(s.name, me, { href: '#/subs', label: 'Subcontractors' }), nav('more'), el('main', { class: 'main' }, info, pays));
}

/** The sub's bid page (/bid#secret, no login): the scope and drawings, a price per item or excluded, then send. */
async function bidScreen() {
  const token = location.hash.slice(1);
  const at = `/api/public/bid/${encodeURIComponent(token)}`;
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let v;
  try { v = await api('GET', at); } catch {
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'It may have expired or been replaced. Ask the company that sent it for a new link.')));
  }
  document.title = `${v.trade} bid · ${v.jobName}`;
  const head = el('section', { class: 'card' },
    el('span', { class: 'meta' }, `${v.companyName} · Bid request`),
    el('h2', {}, `${v.trade} · ${v.jobName}`),
    el('div', { class: 'bud-meta' }, [v.dueAt && `Due ${whenWords(v.dueAt)}`, v.walkthroughAt && `walkthrough ${whenWords(v.walkthroughAt)}`, v.scheduleWeeks && `${v.scheduleWeeks} weeks`].filter(Boolean).join(' · ')),
    v.notes && el('p', { class: 'notes' }, v.notes),
    v.files.length > 0 && el('div', { class: 'chips' }, v.files.map((file) => el('a', { class: 'chip sheet', href: `${at}/files/${file.id}`, download: file.fileName }, icon('down'), ` ${file.fileName}`))),
    el('div', { class: 'chips' }, el('span', { class: 'chip rule' }, v.subName)));
  if (!v.open) return page(head, el('section', { class: 'card' }, el('p', {}, 'This trade has been awarded. Thank you for bidding.')));
  const total = el('b', {});
  const rows = v.scope.map((s) => {
    const was = v.bid?.prices?.[s.key];
    const box = el('input', { inputmode: 'decimal', 'aria-label': `${s.name}: your price`, value: Number.isFinite(was) ? (was / 100).toFixed(2) : '', autocomplete: 'off', oninput: () => sum() });
    const inc = el('input', { type: 'checkbox', role: 'switch', 'aria-label': `${s.name}: included`, checked: was !== null, onchange: () => { box.disabled = !inc.checked; sum(); } });
    box.disabled = !inc.checked;
    return { s, box, inc, node: el('div', { class: 'bid-item' }, el('span', {}, s.name), box, el('label', { class: 'switch' }, inc, el('i', {}))) };
  });
  const sum = () => { total.textContent = dollars(rows.reduce((n, r) => n + (r.inc.checked ? parseDollars(r.box.value) || 0 : 0), 0)); };
  sum();
  const quote = el('input', { type: 'file', accept: 'application/pdf,.pdf', 'aria-label': 'Attach your quote (PDF)' });
  const f = el('form', { class: 'form' },
    el('div', { class: 'sec' }, 'Your price by scope item'), ...rows.map((r) => r.node),
    el('div', { class: 'est-calc' }, el('span', {}, 'Total'), total),
    el('div', { class: 'est-grid2' }, el('label', {}, 'Schedule (weeks)', el('input', { name: 'weeks', inputmode: 'numeric', value: v.bid?.scheduleWeeks ?? '' })), el('span', {})),
    el('label', {}, 'Exclusions and notes', el('textarea', { name: 'exclusions', rows: 3, maxlength: 2000 }, v.bid?.exclusions ?? '')),
    el('label', {}, 'Or attach your quote (PDF)', quote),
    el('button', { type: 'submit', class: 'primary' }, v.bid ? 'Update bid' : 'Submit bid'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const prices = {};
      for (const r of rows) {
        if (!r.inc.checked) { prices[r.s.key] = null; continue; }
        const c = parseDollars(r.box.value);
        if (c === undefined) throw new Error(`Enter the price of “${r.s.name}” as a number, for example 42000.`);
        if (c !== null) prices[r.s.key] = c;
      }
      const body = { prices, exclusions: f.exclusions.value, scheduleWeeks: f.weeks.value.trim() ? Number(f.weeks.value) : null };
      const file = quote.files[0];
      if (file) {
        if (file.size > 5 * 1024 * 1024) throw new Error('The quote PDF can be up to 5 MB.');
        const bytes = new Uint8Array(await file.arrayBuffer());
        let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        Object.assign(body, { quoteBase64: btoa(bin), quoteFileName: file.name });
      }
      await api('POST', at, body);
      await bidScreen();
      toast('Bid sent. Thank you.');
    });
  });
  const decline = !v.bid && el('button', { type: 'button', class: 'link', onclick: async () => {
    if (!confirm('Tell them you will not bid?')) return;
    try { await api('POST', `${at}/decline`, {}); toast('Thank you for letting them know.'); } catch (err) { toast(err.message); }
  } }, 'Not bidding this one');
  page(head, v.bid && el('section', { class: 'card' }, el('span', { class: 'banner ok' }, `Bid sent ${moment(v.bid.submittedAt)} · ${dollars(v.bid.totalCents)}`)), el('section', { class: 'card' }, f, decline));
}

// --- RFIs (0059) -----------------------------------------------------------------------------------------------------
// A job's RFIs tab (people who run jobs, projects.edit): numbered questions about the plans, who asked, the sheet,
// who it waits on, and the answer. Reads and writes /api/projects/:id/rfis, /api/rfis/* (src/services/rfis.js).
// The company answers an RFI itself (which closes it) or sends it to the engineer, whose answer comes back to be
// accepted. With money rights the tab also makes a sub's private RFI link and, for an answer with a cost impact,
// adds a change order to the sub's subcontract (/api/subcontracts/:id/changes, src/services/bids.js).
// The sub's page (/rfi-ask#token) and the engineer's page (/rfi#token) are further down.

/** The RFI's state as a chip: overdue wins over open, the engineer's answer waits to be accepted. */
function rfiChip(r) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  if (r.status === 'closed') return el('span', { class: 'chip rule' }, 'Closed');
  if (r.status === 'answered') return el('span', { class: 'chip alw' }, 'Answer to review');
  if (r.dueOn && r.dueOn < today) return el('span', { class: 'chip excl' }, 'Overdue');
  if (r.waitingOn === 'engineer') return el('span', { class: 'chip sheet' }, 'With engineer');
  return el('span', { class: 'chip' }, 'Open');
}

function rfisCard(me, job, jobFiles) {
  const card = el('section', { class: 'card', 'aria-label': 'RFIs', 'aria-busy': 'true' }, el('p', { class: 'meta' }, 'Loading RFIs…'));
  const money = me.current.permissions.includes('financials.edit');
  const open = new Set();
  const load = async () => {
    let data;
    try { data = await api('GET', `/api/projects/${job.id}/rfis`); } catch (err) { card.replaceChildren(el('p', { class: 'meta' }, err.message)); return; }
    card.removeAttribute('aria-busy');
    draw(data);
  };
  const draw = ({ rfis, links }) => {
    const waiting = rfis.filter((r) => r.status !== 'closed').length;
    const head = el('div', { class: 'bud-row' }, el('b', {}, 'RFIs'), el('span', { class: 'meta' }, rfis.length ? `${waiting} open of ${rfis.length}` : ''));
    const add = el('div', { class: 'quick-add' },
      el('button', { type: 'button', class: 'qa-words', onclick: () => rfiSheet(job, jobFiles, money, load) }, 'New RFI'),
      iconButton('plus', 'New RFI', { onclick: () => rfiSheet(job, jobFiles, money, load) }));
    card.replaceChildren(head,
      rfis.length ? el('div', { class: 'rfi-list' }, rfis.map((r) => rfiRow(r, job, jobFiles, open, load))) : el('p', { class: 'meta' }, 'No RFIs on this job yet.'),
      add,
      links && rfiLinks(job, links, load));
  };
  load();
  return card;
}

/** One RFI: a focusable card that opens in place to show the question, the answer and what can be done next. */
function rfiRow(r, job, jobFiles, open, reload) {
  const isOpen = open.has(r.id);
  const toggle = () => { if (open.has(r.id)) open.delete(r.id); else open.add(r.id); reload(); };
  const top = el('div', { class: 'card rfi-row', tabindex: '0', role: 'button', 'aria-expanded': String(isOpen), 'aria-label': `${r.label} ${r.subject}`,
    onclick: toggle, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } },
  el('div', { class: 'bud-row' }, el('b', { class: 'rfi-name' }, `${r.label} · ${r.subject}`), rfiChip(r)),
  el('div', { class: 'bud-meta' }, [r.fromName && `From ${r.fromName}`, r.sheet, r.dueOn && `Due ${day(r.dueOn)}`, r.waitingOn === 'engineer' && r.status === 'open' && r.engineerName && `Sent to ${r.engineerName}`].filter(Boolean).join(' · ') || ' '));
  if (!isOpen) return top;
  const files = jobFiles.filter((f) => r.fileIds.includes(f.id));
  const stop = (e) => e.stopPropagation();
  const detail = el('div', { class: 'rfi-detail', onclick: stop, onkeydown: stop },
    el('p', { class: 'notes' }, r.question),
    files.length > 0 && el('div', { class: 'chips' }, files.map((f) => el('span', { class: 'chip sheet' }, f.fileName))),
    r.answer && el('div', { class: 'rfi-answer' }, el('small', { class: 'jc-lab' }, r.status === 'answered' ? `Answer from ${r.answeredBy}, to review` : `Answer · ${r.answeredBy}`), el('p', { class: 'notes' }, r.answer)),
    (r.costImpact || r.scheduleImpact) && el('div', { class: 'chips' }, r.costImpact && el('span', { class: 'chip excl' }, 'Cost impact'), r.scheduleImpact && el('span', { class: 'chip alw' }, 'Schedule impact')),
    r.status !== 'closed' ? rfiAnswerForm(r, reload) : el('div', { class: 'row' },
      r.costImpact && r.subcontractId && el('button', { type: 'button', onclick: () => rfiChange(r, reload) }, 'Add change order'),
      el('button', { type: 'button', onclick: async () => { try { await api('PATCH', `/api/rfis/${r.id}`, { status: 'open' }); toast(`${r.label} reopened`); reload(); } catch (err) { toast(err.message); } } }, 'Reopen')),
    r.status !== 'closed' && rfiEngineerForm(r, reload),
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'link', onclick: () => rfiSheet(job, jobFiles, false, reload, r) }, 'Edit'),
      el('button', { type: 'button', class: 'link danger', onclick: async () => {
        if (!confirm(`Delete ${r.label}? This cannot be undone.`)) return;
        try { await api('DELETE', `/api/rfis/${r.id}`); open.delete(r.id); toast(`${r.label} deleted`); reload(); } catch (err) { toast(err.message); }
      } }, 'Delete')));
  return el('div', { class: 'rfi-open' }, top, detail);
}

/** Answer (or accept the engineer's answer, perhaps edited) and close, with its cost and schedule impact. */
function rfiAnswerForm(r, reload) {
  const f = el('form', { class: 'form' },
    el('label', {}, r.status === 'answered' ? 'Answer (edit if needed)' : 'Your answer', el('textarea', { name: 'answer', rows: 3, maxlength: 4000, required: true }, r.answer ?? '')),
    el('div', { class: 'row' },
      el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'cost', checked: r.costImpact }), 'Cost impact'),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'schedule', checked: r.scheduleImpact }), 'Schedule impact')),
    el('button', { type: 'submit', class: 'primary' }, r.status === 'answered' ? 'Accept and close' : 'Answer and close'));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(f, async () => {
      const done = await api('POST', `/api/rfis/${r.id}/answer`, { answer: f.answer.value, costImpact: f.cost.checked, scheduleImpact: f.schedule.checked });
      toast(done.emailed ? `${r.label} answered · ${r.fromName} told by e-mail` : `${r.label} answered`);
      reload();
    });
  });
  return f;
}

/** Send to the engineer or architect: their name and e-mail; the link is shown when the e-mail could not go. */
function rfiEngineerForm(r, reload) {
  const out = el('div', {});
  const f = el('form', { class: 'form inline rfi-send' },
    el('label', {}, 'Engineer', el('input', { name: 'name', maxlength: 120, autocomplete: 'off', value: r.engineerName ?? '' })),
    el('label', {}, 'Engineer e-mail', el('input', { name: 'email', type: 'email', required: true, autocomplete: 'off', inputmode: 'email', value: r.engineerEmail ?? '' })),
    el('button', { type: 'submit' }, r.engineerSentAt ? 'Send again' : 'Send to engineer'));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(f, async () => {
      const sent = await api('POST', `/api/rfis/${r.id}/send`, { name: f.name.value, email: f.email.value });
      if (sent.emailed) { toast(`${r.label} sent to ${sent.engineerEmail}`); reload(); return; }
      out.replaceChildren(notice(`The e-mail could not be sent. Send this link to ${sent.engineerEmail}; it works for 30 days.`), el('input', { class: 'link-box', readonly: true, value: sent.link, 'aria-label': 'Engineer link', onfocus: (ev) => ev.target.select() }));
    });
  });
  return el('div', {}, f, out);
}

/** A change order on the asking sub's subcontract, named after the RFI. */
async function rfiChange(r, reload) {
  const typed = prompt(`Change order amount for ${r.label} (for example 1500, or -250 for a credit)`);
  if (typed === null) return;
  const cents = parseDollars(typed);
  if (cents === undefined || cents === null) return toast('Enter the amount as a number, for example 1500.');
  try {
    await api('POST', `/api/subcontracts/${r.subcontractId}/changes`, { title: `${r.label} ${r.subject}`.slice(0, 200), amountCents: cents });
    toast(`Change order of ${dollars(cents)} added to ${r.fromName}'s subcontract`);
    reload();
  } catch (err) { toast(err.message); }
}

/** New RFI, or edit one (r): subject, question, sheet, who asked, due date, the job's files to send with it. */
async function rfiSheet(job, jobFiles, money, done, r = null) {
  const subs = money && !r ? await api('GET', '/api/subs').catch(() => []) : [];
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': r ? `Edit ${r.label}` : 'New RFI' });
  const chosen = new Set(r?.fileIds ?? []);
  const from = subs.length
    ? el('label', {}, 'From', el('select', { name: 'subId' }, el('option', { value: '' }, 'Us (no sub)'), subs.filter((s) => !s.archived).map((s) => el('option', { value: s.id }, s.name))))
    : !r && el('label', {}, 'From', el('input', { name: 'fromName', maxlength: 120, autocomplete: 'off', placeholder: 'Who is asking' }));
  const f = el('form', { class: 'form' },
    el('b', {}, r ? r.label : 'New RFI'),
    el('label', {}, 'Subject', el('input', { name: 'subject', required: true, maxlength: 160, value: r?.subject ?? '', autocomplete: 'off' })),
    el('label', {}, 'Question', el('textarea', { name: 'question', rows: 4, required: true, maxlength: 4000 }, r?.question ?? '')),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Sheet or detail', el('input', { name: 'sheet', maxlength: 80, value: r?.sheet ?? '', autocomplete: 'off', placeholder: 'A3.1, detail 4' })),
      el('label', {}, 'Answer needed by', el('input', { name: 'dueOn', type: 'date', value: r?.dueOn ?? '' }))),
    from,
    jobFiles.length > 0 && el('fieldset', { class: 'bid-files' }, el('legend', {}, 'Files to send with it'),
      jobFiles.map((file) => el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: chosen.has(file.id), onchange: (e) => (e.target.checked ? chosen.add(file.id) : chosen.delete(file.id)) }), el('span', {}, file.fileName)))),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const body = { subject: f.subject.value, question: f.question.value, sheet: f.sheet.value, dueOn: f.dueOn.value || null, fileIds: [...chosen] };
      if (r) await api('PATCH', `/api/rfis/${r.id}`, body);
      else {
        const made = await api('POST', `/api/projects/${job.id}/rfis`, { ...body, subId: f.subId?.value || null, fromName: f.fromName?.value ?? '' });
        toast(`${made.label} added`);
      }
      sheet.close(); await done();
    });
  });
  sheet.append(f);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  f.subject.focus();
}

/** Subs' private job links (money rights; one link per sub for RFIs and submittals): who has one, and send one. */
function rfiLinks(job, links, reload) {
  const out = el('div', {});
  const pick = el('select', { name: 'subId' }, el('option', { value: '' }, 'Choose a sub'));
  api('GET', '/api/subs').then((subs) => pick.append(...subs.filter((s) => !s.archived).map((s) => el('option', { value: s.id }, s.name)))).catch(() => {});
  const f = el('form', { class: 'form inline' }, el('label', {}, 'Send a sub their job link', pick), el('button', { type: 'submit' }, 'Send link'));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!pick.value) return toast('Choose a sub.');
    submitting(f, async () => {
      const made = await api('POST', `/api/projects/${job.id}/rfi-links`, { subId: pick.value });
      if (made.emailed) { toast(`Job link sent to ${made.subName}`); reload(); return; }
      out.replaceChildren(notice(made.email ? `The e-mail could not be sent. Send this link to ${made.subName}.` : `${made.subName} has no e-mail on file. Send them this link.`),
        el('input', { class: 'link-box', readonly: true, value: made.link, 'aria-label': `Job link for ${made.subName}`, onfocus: (ev) => ev.target.select() }));
    });
  });
  return el('div', { class: 'rfi-links' },
    el('small', { class: 'jc-lab' }, 'Subs with their own job link (RFIs and submittals)'),
    el('div', { class: 'chips' }, links.length ? links.map((l) => el('span', { class: 'chip' }, l.subName)) : el('span', { class: 'meta' }, 'None yet')),
    f, out);
}

/** The engineer's page (/rfi#token): the question and its files; they type their answer. No login. */
async function rfiAnswerScreen() {
  const token = location.hash.slice(1);
  const at = `/api/public/rfi/${encodeURIComponent(token)}`;
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let v;
  try { v = await api('GET', at); } catch {
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'It may have expired or been replaced. Ask the company that sent it for a new link.')));
  }
  document.title = `${v.label} · ${v.jobName}`;
  const head = el('section', { class: 'card' },
    el('span', { class: 'meta' }, `${v.companyName} · Request for information`),
    el('h2', {}, `${v.label} · ${v.subject}`),
    el('div', { class: 'bud-meta' }, [v.jobName, v.sheet, v.dueOn && `Answer needed by ${day(v.dueOn)}`].filter(Boolean).join(' · ')),
    el('p', { class: 'notes' }, v.question),
    v.files.length > 0 && el('div', { class: 'chips' }, v.files.map((file) => el('a', { class: 'chip sheet', href: `${at}/files/${file.id}`, download: file.fileName }, icon('down'), ` ${file.fileName}`))));
  if (v.closed) return page(head, el('section', { class: 'card' }, el('p', {}, 'This RFI has been settled. Thank you.')));
  const f = el('form', { class: 'form' },
    el('label', {}, 'Your answer', el('textarea', { name: 'answer', rows: 6, maxlength: 4000, required: true }, v.answer)),
    el('button', { type: 'submit', class: 'primary' }, v.answer ? 'Update answer' : 'Send answer'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => { await api('POST', at, { answer: f.answer.value }); await rfiAnswerScreen(); toast('Answer sent. Thank you.'); });
  });
  page(head, v.answer && el('section', { class: 'card' }, el('span', { class: 'banner ok' }, 'Your answer has been sent. You can change it until the company settles the RFI.')), el('section', { class: 'card' }, f));
}

/** The sub's job page (/rfi-ask#token): their submittals (subSubmittals), then their RFIs: ask a question about the plans and read the answers. No login. */
async function rfiAskScreen() {
  const token = location.hash.slice(1);
  const at = `/api/public/rfi-ask/${encodeURIComponent(token)}`;
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let v;
  try { v = await api('GET', at); } catch {
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'It may have expired or been replaced. Ask the company that sent it for a new link.')));
  }
  document.title = v.jobName;
  const submittalCards = await subSubmittals(token);
  const f = el('form', { class: 'form' },
    el('b', {}, 'Ask a question'),
    el('label', {}, 'Subject', el('input', { name: 'subject', required: true, maxlength: 160, autocomplete: 'off' })),
    el('label', {}, 'Question', el('textarea', { name: 'question', rows: 4, required: true, maxlength: 4000 })),
    el('label', {}, 'Sheet or detail', el('input', { name: 'sheet', maxlength: 80, autocomplete: 'off', placeholder: 'A3.1, detail 4' })),
    el('button', { type: 'submit', class: 'primary' }, 'Send RFI'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => { const sent = await api('POST', at, { subject: f.subject.value, question: f.question.value, sheet: f.sheet.value }); await rfiAskScreen(); toast(`${sent.label} sent`); });
  });
  const item = (r) => el('section', { class: 'card', 'aria-label': r.label },
    el('div', { class: 'bud-row' }, el('b', {}, `${r.label} · ${r.subject}`), el('span', { class: `chip ${r.status === 'answered' ? 'rule' : ''}` }, r.status === 'answered' ? 'Answered' : 'Waiting')),
    r.sheet && el('div', { class: 'bud-meta' }, r.sheet),
    el('p', { class: 'notes' }, r.question),
    r.answer && el('div', { class: 'rfi-answer' }, el('small', { class: 'jc-lab' }, 'Answer'), el('p', { class: 'notes' }, r.answer)));
  page(el('section', { class: 'card' }, el('span', { class: 'meta' }, `${v.companyName} · ${v.subName}`), el('h2', {}, v.jobName)),
    ...(submittalCards ?? []),
    el('h2', { class: 'sm-head' }, 'RFIs'),
    el('section', { class: 'card' }, f), ...v.rfis.map(item));
}

// --- Submittals (0060) ------------------------------------------------------------------------------------------------
// A job's Submittals tab (people who run jobs, projects.edit): the items each sub must submit (spec section, title,
// what it must meet), their packages as revisions, and the decisions. Reads and writes /api/projects/:id/submittals
// and /api/submittals/* (src/services/submittals.js). Packages are PDFs sent as raw bytes (sendPackage). The reader's
// check (POST /api/submittals/:id/check) is a suggestion shown beside the package. The sub uploads on their job page
// (rfiAskScreen, /rfi-ask#token) and the architect or engineer reviews on /submittal#token (submittalReviewScreen).

const SUBMITTAL_WORDS = { requested: 'Waiting for package', submitted: 'To review', with_reviewer: 'With reviewer', reviewed: 'Review back', approved: 'Approved', approved_as_noted: 'Approved as noted', revise_resubmit: 'Revise and resubmit', rejected: 'Rejected', in_review: 'In review' };
const SUBMITTAL_CHIP = { requested: '', submitted: 'alw', with_reviewer: 'sheet', reviewed: 'alw', approved: 'rule', approved_as_noted: 'rule', revise_resubmit: 'excl', rejected: 'excl', in_review: 'sheet' };
const DECISION_OPTIONS = [['approved', 'Approved'], ['approved_as_noted', 'Approved as noted'], ['revise_resubmit', 'Revise and resubmit'], ['rejected', 'Rejected']];

function submittalChip(status, dueOn) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  if (status === 'requested' && dueOn && dueOn < today) return el('span', { class: 'chip excl' }, 'Overdue');
  return el('span', { class: `chip ${SUBMITTAL_CHIP[status] ?? ''}`.trim() }, SUBMITTAL_WORDS[status] ?? status);
}

/** Sends a package PDF as the request body. path already carries any query; the file name is added. */
async function sendPackage(path, file, { company = true } = {}) {
  if (file.size > 25 * 1024 * 1024) throw new Error('A package can be up to 25 MB. Split a larger one into parts.');
  const headers = { accept: 'application/json', 'content-type': 'application/pdf' };
  const companyId = company && localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  let res;
  try { res = await upload(`${path}${path.includes('?') ? '&' : '?'}name=${encodeURIComponent(file.name)}`, { method: 'POST', headers, body: file }); } catch {
    throw new ApiError(0, 'offline', 'Tectura could not be reached. Check your connection and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message);
  return data;
}

function submittalsCard(me, job) {
  const card = el('section', { class: 'card', 'aria-label': 'Submittals', 'aria-busy': 'true' }, el('p', { class: 'meta' }, 'Loading submittals…'));
  const money = me.current.permissions.includes('financials.edit');
  const open = new Set();
  const load = async () => {
    let data;
    try { data = await api('GET', `/api/projects/${job.id}/submittals`); } catch (err) { card.replaceChildren(el('p', { class: 'meta' }, err.message)); return; }
    card.removeAttribute('aria-busy');
    const items = data.submittals;
    const done = items.filter((s) => ['approved', 'approved_as_noted'].includes(s.status)).length;
    card.replaceChildren(
      el('div', { class: 'bud-row' }, el('b', {}, 'Submittals'), el('span', { class: 'meta' }, items.length ? `${done} of ${items.length} approved` : '')),
      items.length ? el('div', { class: 'rfi-list' }, items.map((s) => submittalRow(s, job, open, load))) : el('p', { class: 'meta' }, 'No submittals on this job yet.'),
      el('div', { class: 'quick-add' },
        el('button', { type: 'button', class: 'qa-words', onclick: () => submittalSheet(job, money, load) }, 'Add submittals'),
        iconButton('plus', 'Add submittals', { onclick: () => submittalSheet(job, money, load) })),
      data.links && rfiLinks(job, data.links, load));
  };
  load();
  return card;
}

/** One submittal: a focusable card that opens in place with its requirements, revisions, check and decision. */
function submittalRow(s, job, open, reload) {
  const isOpen = open.has(s.id);
  const latest = s.revisions[0];
  const toggle = () => { if (open.has(s.id)) open.delete(s.id); else open.add(s.id); reload(); };
  const top = el('div', { class: 'card rfi-row', tabindex: '0', role: 'button', 'aria-expanded': String(isOpen), 'aria-label': `${s.label} ${s.title}`,
    onclick: toggle, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } } },
  el('div', { class: 'bud-row' }, el('b', { class: 'rfi-name' }, `${s.label} · ${[s.specSection, s.title].filter(Boolean).join(' ')}`), submittalChip(s.status, s.dueOn)),
  el('div', { class: 'bud-meta' }, [s.fromName && `From ${s.fromName}`, latest && `Rev ${latest.rev}`, s.dueOn && `Due ${day(s.dueOn)}`].filter(Boolean).join(' · ') || ' '));
  if (!isOpen) return top;
  const stop = (e) => e.stopPropagation();
  const problem = el('div', {});
  const fail = (err) => problem.replaceChildren(notice(err.message, 'error'));
  const file = el('input', { type: 'file', accept: 'application/pdf,.pdf', 'aria-label': `Upload a package for ${s.label}`, onchange: async () => {
    const f = file.files[0]; if (!f) return;
    try { await sendPackage(`/api/submittals/${s.id}/revisions`, f); toast(`${s.label}: Rev ${latest ? latest.rev + 1 : 0} uploaded`); reload(); } catch (err) { fail(err); }
  } });
  const detail = el('div', { class: 'rfi-detail', onclick: stop, onkeydown: stop },
    s.requirements && el('div', { class: 'rfi-answer' }, el('small', { class: 'jc-lab' }, 'Must meet'), el('p', { class: 'notes' }, s.requirements)),
    problem,
    s.revisions.length ? el('ul', { class: 'lines sm-revs', 'aria-label': `${s.label} revisions` }, s.revisions.map((r) => el('li', { class: 'sm-rev' },
      el('div', { class: 'bud-row' },
        el('button', { type: 'button', class: 'link', onclick: () => openFile(`/api/submittals/${s.id}/revisions/${r.rev}/file`, r.fileName).catch(fail) }, `Rev ${r.rev} · ${r.fileName}`),
        r.decision && el('span', { class: `chip ${SUBMITTAL_CHIP[r.decision]}` }, SUBMITTAL_WORDS[r.decision])),
      el('div', { class: 'bud-meta' }, [`${r.submittedBy === 'sub' ? 'From the sub' : 'Uploaded by us'} ${day(String(r.submittedAt).slice(0, 10))}`, (r.sizeBytes >= 1024 * 1024 ? `${(r.sizeBytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(r.sizeBytes / 1024))} KB`), r.notes].filter(Boolean).join(' · ')),
      r.decision && r.decisionNotes && el('p', { class: 'notes' }, r.decisionNotes),
      r.reviewerDecision && el('div', { class: 'bud-meta' }, `Reviewer (${r.reviewerBy}): ${SUBMITTAL_WORDS[r.reviewerDecision]}${r.reviewerNotes ? ` · ${r.reviewerNotes}` : ''}`)))) : el('p', { class: 'meta' }, 'No package yet.'),
    latest && submittalCheck(s, latest, reload, fail),
    el('label', { class: 'button sm-upload' }, icon('up'), ' Upload a package (PDF)', file),
    latest && !['approved', 'approved_as_noted'].includes(s.status) && submittalDecisionForm(s, latest, reload),
    latest && !['approved', 'approved_as_noted'].includes(s.status) && submittalReviewerForm(s, reload),
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'link', onclick: () => submittalEditSheet(s, reload) }, 'Edit'),
      el('button', { type: 'button', class: 'link danger', onclick: async () => {
        if (!confirm(`Delete ${s.label} and its packages? This cannot be undone.`)) return;
        try { await api('DELETE', `/api/submittals/${s.id}`); open.delete(s.id); toast(`${s.label} deleted`); reload(); } catch (err) { fail(err); }
      } }, 'Delete')));
  return el('div', { class: 'rfi-open' }, top, detail);
}

/** The reader's check of the latest package: its findings, or a button to run it (it costs a little each time). */
function submittalCheck(s, r, reload, fail) {
  const words = { matches: ['Matches', 'rule'], differs: ['Differs', 'excl'], missing: ['Missing', 'excl'], unclear: ['Unclear', 'alw'] };
  const run = el('button', { type: 'button', onclick: async () => {
    run.disabled = true; run.textContent = 'Checking… (up to 3 minutes)';
    try { await api('POST', `/api/submittals/${s.id}/check`); toast('Checked'); reload(); } catch (err) { run.disabled = false; run.textContent = 'Check with AI'; fail(err); }
  } }, r.aiCheck ? 'Check again' : 'Check with AI');
  if (!r.aiCheck) return el('div', { class: 'row' }, run, el('span', { class: 'meta' }, s.requirements ? 'Compares the package to what it must meet.' : 'Lists what the package submits. Add what it must meet (Edit) for a full check.'));
  return el('div', { class: 'rfi-answer sm-check', 'aria-label': 'AI check' },
    el('small', { class: 'jc-lab' }, `AI check of Rev ${r.rev} · a suggestion, check before deciding`),
    r.aiCheck.summary && el('p', { class: 'notes' }, r.aiCheck.summary),
    el('ul', { class: 'lines' }, r.aiCheck.items.map((i) => el('li', { class: 'sm-find' },
      el('div', { class: 'bud-row' }, el('span', {}, i.requirement), el('span', { class: `chip ${words[i.status][1]}` }, words[i.status][0])),
      (i.found || i.page) && el('div', { class: 'bud-meta' }, [i.found, i.page && `page ${i.page}`].filter(Boolean).join(' · '))))),
    el('div', { class: 'row' }, run));
}

/** The company's decision on the latest package; a reviewer's decision is filled in, to accept or change. */
function submittalDecisionForm(s, r, reload) {
  const pick = r.decision ?? r.reviewerDecision ?? '';
  const f = el('form', { class: 'form' },
    el('label', {}, s.status === 'reviewed' ? 'Decision (the reviewer’s, change if needed)' : 'Decision', el('select', { name: 'decision', required: true }, el('option', { value: '' }, 'Choose'), DECISION_OPTIONS.map(([v, w]) => el('option', { value: v, selected: v === pick }, w)))),
    el('label', {}, 'Notes for the sub', el('textarea', { name: 'notes', rows: 2, maxlength: 4000 }, r.decisionNotes || r.reviewerNotes || '')),
    el('button', { type: 'submit', class: 'primary' }, s.status === 'reviewed' ? 'Accept and send' : 'Save decision'));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(f, async () => {
      const done = await api('POST', `/api/submittals/${s.id}/decide`, { decision: f.decision.value, notes: f.notes.value });
      toast(done.emailed ? `${s.label}: ${SUBMITTAL_WORDS[f.decision.value]} · ${s.fromName} told by e-mail` : `${s.label}: ${SUBMITTAL_WORDS[f.decision.value]}`);
      reload();
    });
  });
  return f;
}

function submittalReviewerForm(s, reload) {
  const out = el('div', {});
  const f = el('form', { class: 'form inline rfi-send' },
    el('label', {}, 'Reviewer', el('input', { name: 'name', maxlength: 120, autocomplete: 'off', value: s.reviewerName ?? '', placeholder: 'Architect or engineer' })),
    el('label', {}, 'Reviewer e-mail', el('input', { name: 'email', type: 'email', required: true, autocomplete: 'off', inputmode: 'email', value: s.reviewerEmail ?? '' })),
    el('button', { type: 'submit' }, s.status === 'with_reviewer' ? 'Send again' : 'Send for review'));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(f, async () => {
      const sent = await api('POST', `/api/submittals/${s.id}/send`, { name: f.name.value, email: f.email.value });
      if (sent.emailed) { toast(`${s.label} sent to ${sent.reviewerEmail}`); reload(); return; }
      out.replaceChildren(notice(`The e-mail could not be sent. Send this link to ${sent.reviewerEmail}; it works for 30 days.`), el('input', { class: 'link-box', readonly: true, value: sent.link, 'aria-label': 'Reviewer link', onfocus: (ev) => ev.target.select() }));
    });
  });
  return el('div', {}, f, out);
}

/** Adds submittals, many at once: one per line, the spec section first when there is one. */
async function submittalSheet(job, money, done) {
  const subs = money ? await api('GET', '/api/subs').catch(() => []) : [];
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Add submittals' });
  const f = el('form', { class: 'form' },
    el('b', {}, 'Add submittals'),
    el('label', {}, 'Items (one per line, spec section first)', el('textarea', { name: 'lines', rows: 6, required: true, placeholder: '08 71 00 Door hardware\n08 11 13 Hollow metal frames' })),
    subs.length ? el('label', {}, 'From', el('select', { name: 'subId' }, el('option', { value: '' }, 'No sub'), subs.filter((x) => !x.archived).map((x) => el('option', { value: x.id }, x.name))))
      : el('label', {}, 'From', el('input', { name: 'fromName', maxlength: 120, autocomplete: 'off', placeholder: 'Who submits these' })),
    el('label', {}, 'Due', el('input', { name: 'dueOn', type: 'date' })),
    el('label', {}, 'What they must meet (brands, models, sizes, finishes)', el('textarea', { name: 'requirements', rows: 3, maxlength: 6000 })),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Add'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const made = await api('POST', `/api/projects/${job.id}/submittals`, { lines: f.lines.value, subId: f.subId?.value || null, fromName: f.fromName?.value ?? '', dueOn: f.dueOn.value || null, requirements: f.requirements.value });
      toast(made.length === 1 ? `${made[0].label} added` : `${made.length} submittals added`);
      sheet.close(); await done();
    });
  });
  sheet.append(f);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  f.lines.focus();
}

function submittalEditSheet(s, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Edit ${s.label}` });
  const f = el('form', { class: 'form' },
    el('b', {}, s.label),
    el('div', { class: 'est-grid2' },
      el('label', {}, 'Spec section', el('input', { name: 'specSection', maxlength: 40, value: s.specSection, autocomplete: 'off' })),
      el('label', {}, 'Due', el('input', { name: 'dueOn', type: 'date', value: s.dueOn ?? '' }))),
    el('label', {}, 'Title', el('input', { name: 'title', required: true, maxlength: 160, value: s.title, autocomplete: 'off' })),
    el('label', {}, 'What it must meet', el('textarea', { name: 'requirements', rows: 4, maxlength: 6000 }, s.requirements)),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      await api('PATCH', `/api/submittals/${s.id}`, { specSection: f.specSection.value, title: f.title.value, requirements: f.requirements.value, dueOn: f.dueOn.value || null });
      sheet.close(); toast('Saved'); await done();
    });
  });
  sheet.append(f);
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** The reviewer's page (/submittal#token): the item, what it must meet, the package, and their decision. No login. */
async function submittalReviewScreen() {
  const token = location.hash.slice(1);
  const at = `/api/public/submittal/${encodeURIComponent(token)}`;
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let v;
  try { v = await api('GET', at); } catch {
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'It may have expired, been replaced by a newer package, or the submittal may be settled. Ask the company that sent it.')));
  }
  document.title = `${v.label} · ${v.jobName}`;
  const head = el('section', { class: 'card' },
    el('span', { class: 'meta' }, `${v.companyName} · Submittal for review`),
    el('h2', {}, `${v.label} · ${[v.specSection, v.title].filter(Boolean).join(' ')}`),
    el('div', { class: 'bud-meta' }, [v.jobName, v.fromName && `From ${v.fromName}`, `Revision ${v.rev}`].filter(Boolean).join(' · ')),
    v.requirements && el('div', { class: 'rfi-answer' }, el('small', { class: 'jc-lab' }, 'Must meet'), el('p', { class: 'notes' }, v.requirements)),
    v.notes && el('p', { class: 'notes' }, v.notes),
    el('div', { class: 'chips' }, el('a', { class: 'chip sheet', href: `${at}/file`, download: v.fileName }, icon('down'), ` ${v.fileName}`)));
  const f = el('form', { class: 'form' },
    el('label', {}, 'Your decision', el('select', { name: 'decision', required: true }, el('option', { value: '' }, 'Choose'), DECISION_OPTIONS.map(([k, w]) => el('option', { value: k, selected: k === v.decision }, w)))),
    el('label', {}, 'Notes', el('textarea', { name: 'notes', rows: 4, maxlength: 4000 }, v.decisionNotes ?? '')),
    el('button', { type: 'submit', class: 'primary' }, v.decision ? 'Update review' : 'Send review'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => { await api('POST', at, { decision: f.decision.value, notes: f.notes.value }); await submittalReviewScreen(); toast('Review sent. Thank you.'); });
  });
  page(head, v.decision && el('section', { class: 'card' }, el('span', { class: 'banner ok' }, `Your review (${SUBMITTAL_WORDS[v.decision]}) has been sent. You can change it until the company accepts it.`)), el('section', { class: 'card' }, f));
}

/** The sub's submittals on their job page: what is asked, upload a package, their revisions and the decisions. */
async function subSubmittals(token) {
  const at = `/api/public/rfi-ask/${encodeURIComponent(token)}/submittals`;
  const items = await api('GET', at).catch(() => []);
  if (!items.length) return null;
  const card = (s) => {
    const problem = el('div', {});
    const file = el('input', { type: 'file', accept: 'application/pdf,.pdf', 'aria-label': `Upload your package for ${s.label}`, onchange: async () => {
      const f = file.files[0]; if (!f) return;
      try { const done = await sendPackage(`${at}/${s.id}`, f, { company: false }); toast(`${s.label}: Rev ${done.rev} sent`); await rfiAskScreen(); } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
    } });
    const approved = ['approved', 'approved_as_noted'].includes(s.status);
    return el('section', { class: 'card', 'aria-label': s.label },
      el('div', { class: 'bud-row' }, el('b', {}, `${s.label} · ${[s.specSection, s.title].filter(Boolean).join(' ')}`), submittalChip(s.status, s.dueOn)),
      s.dueOn && el('div', { class: 'bud-meta' }, `Due ${day(s.dueOn)}`),
      s.requirements && el('div', { class: 'rfi-answer' }, el('small', { class: 'jc-lab' }, 'Must meet'), el('p', { class: 'notes' }, s.requirements)),
      s.revisions.length > 0 && el('ul', { class: 'lines sm-revs' }, s.revisions.map((r) => el('li', { class: 'sm-rev' },
        el('div', { class: 'bud-row' }, el('a', { href: `${at}/${s.id}/files/${r.rev}`, download: r.fileName }, `Rev ${r.rev} · ${r.fileName}`), r.decision && el('span', { class: `chip ${SUBMITTAL_CHIP[r.decision]}` }, SUBMITTAL_WORDS[r.decision])),
        r.decisionNotes && el('p', { class: 'notes' }, r.decisionNotes)))),
      problem,
      !approved && el('label', { class: 'button sm-upload' }, icon('up'), s.revisions.length ? ' Upload a new revision (PDF)' : ' Upload your package (PDF)', file));
  };
  return [el('h2', { class: 'sm-head' }, 'Submittals'), ...items.map(card)];
}

// --- Bids (0056) ----------------------------------------------------------------------
// A bid is a job not won yet (projects.stage 'bid'); it is kept off Jobs, Board, Calendar and the Dashboard. The Bids
// screen (#/bids, its own menu item) lists open bids, or lost ones, from GET /api/bids; a bid opens on the job page,
// on its Bid tab, under a banner with Won (POST /api/projects/:id/won) and Lost (POST .../lost). The client approving
// the proposal wins it too (src/services/estimates.js). People who run jobs (projects.edit) mark bids won or lost.
const bidsView = { q: '', lost: false };

async function bidsScreen(me) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  const list = await api('GET', `/api/bids${bidsView.lost ? '?lost=1' : ''}`);
  const money = me.current.permissions.includes('financials.view');
  const ul = el('div', { class: 'bid-list' });
  const search = el('input', { type: 'search', 'aria-label': 'Search bids', value: bidsView.q, oninput: () => { bidsView.q = search.value; draw(); } });
  const status = (b) => {
    if (b.stage === 'lost') return el('span', { class: 'chip excl' }, 'Lost');
    const p = b.proposal;
    if (p?.changeRequest) return el('span', { class: 'chip alw' }, 'Changes asked');
    if (p?.viewedAt) return el('span', { class: 'chip' }, 'Viewed');
    if (p) return el('span', { class: 'chip' }, 'Proposal sent');
    if (b.subs && b.subs.trades > b.subs.awarded) return el('span', { class: 'chip sheet' }, `Subs ${b.subs.awarded} of ${b.subs.trades} trades`);
    return el('span', { class: 'chip rule' }, 'Estimating');
  };
  const card = (b) => el('a', { class: 'card bid-row', href: `#/jobs/${b.id}` },
    el('div', { class: 'bud-row' }, el('b', { class: 'bid-name' }, b.name), status(b)),
    el('div', { class: 'bud-meta' }, [b.clientName, [b.city, b.state].filter(Boolean).join(', ')].filter(Boolean).join(' · ')),
    money && el('div', { class: 'bid-facts' },
      el('div', {}, el('small', { class: 'jc-lab' }, b.stage === 'lost' ? 'Lost' : 'Bid due'), el('b', {}, b.stage === 'lost' ? (b.lostOn ? day(b.lostOn) : '—') : b.dueDate ? day(b.dueDate) : '—')),
      el('div', {}, el('small', { class: 'jc-lab' }, b.stage === 'lost' ? 'Winning price' : 'Estimate'), el('b', {}, b.stage === 'lost' ? (b.lostPriceCents != null ? dollars(b.lostPriceCents) : '—') : b.totalCents ? dollars(b.totalCents) : '—'))),
    el('div', { class: 'bud-meta' }, b.stage === 'lost' ? [b.lostTo && `To ${b.lostTo}`, b.lostReason].filter(Boolean).join(' · ') || ' '
      : b.proposal?.changeRequest ? `“${b.proposal.changeRequest}”` : b.proposal ? `Proposal sent ${day(String(b.proposal.sentAt).slice(0, 10))}${b.proposal.viewedAt ? ' · viewed' : ''}` : money && b.totalCents == null ? 'No estimate yet' : ''));
  const draw = () => {
    const q = bidsView.q.trim().toLowerCase();
    const shown = q ? list.filter((b) => `${b.name} ${b.clientName} ${b.city}`.toLowerCase().includes(q)) : list;
    search.placeholder = `Search ${bidsView.lost ? 'lost bids' : 'bids'} · ${list.length}`;
    ul.replaceChildren(...(shown.length ? shown.map(card) : [el('p', { class: 'meta' }, q ? 'No bids match.' : bidsView.lost ? 'No lost bids.' : 'No open bids.')]));
  };
  draw();
  show(header('Bids', me), nav('more'), el('main', { class: 'main board' },
    el('div', { class: 'toolbar' },
      el('span', { class: 'search-wrap' }, search, filterIcon('Show', [['open', 'Open bids'], ['lost', 'Lost bids']], bidsView.lost ? 'lost' : 'open', (v) => { bidsView.lost = v === 'lost'; bidsScreen(me); })),
      iconButton('plus', 'New bid', { class: 'primary fab', href: '#/bids/new' })),
    ul));
}

/** The banner on a bid's page: due date, the proposal's state, then Won and Lost; on a lost bid, what was learned. */
function bidBanner(job, e, canEdit, reload) {
  if (job.stage === 'job') return null;
  if (job.stage === 'lost') {
    return el('section', { class: 'card bid-banner lost', 'aria-label': 'Lost bid' },
      el('div', { class: 'bud-row' }, el('b', {}, `Lost${job.lostOn ? ` · ${day(job.lostOn)}` : ''}`), job.lostPriceCents != null && el('span', { class: 'chip excl' }, dollars(job.lostPriceCents))),
      el('div', { class: 'bud-meta' }, [job.lostTo && `To ${job.lostTo}`, job.lostReason].filter(Boolean).join(' · ')),
      canEdit && el('div', { class: 'row' }, el('button', { type: 'button', onclick: async () => { try { await api('POST', `/api/projects/${job.id}/reopen`); toast('Open again'); await reload(); } catch (err) { toast(err.message); } } }, 'Open again')));
  }
  const p = e?.proposal;
  return el('section', { class: 'card bid-banner', 'aria-label': 'Bid' },
    el('div', { class: 'bud-row' }, el('b', {}, `Bid${e?.dueDate ? ` · due ${day(e.dueDate)}` : ''}`), p && el('span', { class: p.changeRequest ? 'chip alw' : 'chip' }, p.changeRequest ? 'Changes asked' : p.viewedAt ? 'Viewed' : 'Proposal sent')),
    e && el('div', { class: 'bud-meta' }, p ? `Proposal ${dollars(p.amountCents)} · sent ${day(String(p.sentAt).slice(0, 10))}` : `Estimate ${dollars(e.totalCents)}`),
    canEdit && el('div', { class: 'row' },
      el('button', { type: 'button', class: 'primary', onclick: async () => {
        if (!confirm(`Mark ${job.name} won? It becomes a job.`)) return;
        try { await api('POST', `/api/projects/${job.id}/won`); toast('Won · now a job'); await reload(); } catch (err) { toast(err.message); }
      } }, icon('check'), ' Won'),
      el('button', { type: 'button', onclick: () => lostSheet(job, reload) }, icon('x'), ' Lost')));
}

/** Lost: the winning price, who won and why, when known (for comparing prices later). */
function lostSheet(job, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Lost: ${job.name}` });
  const f = el('form', { class: 'form' }, el('b', {}, `Lost: ${job.name}`),
    el('label', {}, 'Winning price (if known)', el('input', { name: 'price', inputmode: 'decimal', autocomplete: 'off' })),
    el('label', {}, 'Who won', el('input', { name: 'to', maxlength: 120, autocomplete: 'off' })),
    el('label', {}, 'Why', el('input', { name: 'reason', maxlength: 300, autocomplete: 'off', list: 'lost-why' })),
    el('datalist', { id: 'lost-why' }, ['Price', 'Schedule', 'Scope', 'Relationship', 'Project cancelled'].map((w) => el('option', { value: w }))),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const price = parseDollars(f.price.value);
      if (price === undefined) throw new Error('Enter the winning price as a number, for example 109500.');
      await api('POST', `/api/projects/${job.id}/lost`, { priceCents: price, to: f.to.value, reason: f.reason.value });
      sheet.close(); toast('Marked lost'); go('#/bids');
    });
  });
  openSheet(sheet, f);
}

// --- Folders of files on a job or a client -------------------------------------
// The Files card of a job (plans, permits, site photos, bids, contracts,
// other) and the Client files card of a client (W-9, lien notices, other).
// Reads and writes /api/projects/:id/files, /api/clients/:id/files and
// /api/files/:id; the server decides who may see, add to or remove from each
// folder (src/services/files.js), so this only leaves out what would be refused.

const JOB_FOLDERS = { plans: 'Plans', permits: 'Permits', photos: 'Site photos', bids: 'Bids', contracts: 'Contracts', other: 'Other' };
const CLIENT_FOLDERS = { w9: 'W-9', lien: 'Lien notices', other: 'Other' };
// --- Money out: where every dollar went -----------------------------------------
// One screen for all spending, each payment counted once by the server
// (GET /api/reports/money-out, src/services/ledger.js): the spreadsheet's
// labor and card ledgers, the check register, costs typed on jobs, and what
// only QuickBooks holds. Three views, as in the approved design:
//   #/money-out               the period's total, what is not explained, and
//                             the spending split by category, job, person,
//                             merchant or month
//   #/money-out/<split>/<key> one line of that split: who it went to, then
//                             every payment
//   #/money-out/look          what needs a look: no job, no category, a charge
//                             with no receipt
// Only people with financials.view get here (the menu and the server both check).
// Amounts are cents; the screen shows whole dollars. The period is by each
// payment's own day.
// period: the period bar's choice (periodBar, owner 2026-12-12).
const outView = { period: { unit: 'month', offset: 0, from: '', to: '' }, by: 'category', look: 'all' };
// The splits, in the order of the chips.
const OUT_SPLITS = [['category', 'Category'], ['job', 'Job'], ['person', 'Person'], ['merchant', 'Merchant'], ['month', 'Month']];
// What makes a payment "not explained" (the red figure). A missing receipt is listed too, but is not counted in it.
const OUT_OPEN = ['nojob', 'nocategory', 'duplicate'];
const OUT_FLAGS = { nojob: 'No job', nocategory: 'No category', noreceipt: 'No receipt', duplicate: 'Possible duplicate' };
// Where a payment came from, in the words of the "same as" line under a possible duplicate.
const OUT_SOURCES = { labor: 'Labor Ledger', card: 'AMEX', check: 'Check', cost: 'Typed on job', sub: 'Sub payment', books: 'QuickBooks' };

// --- Opening a payment's own record (owner, 2026-12-13) ---------------------------------------------------------
// From Money out and Job costs, a payment opens where it lives: a register check in Checks (found by its number), a
// QuickBooks bill, check or charge in QuickBooks (a new tab; QuickBooks asks the person to sign in, Tectura holds no
// link secret). Labor-sheet lines and card charges with no QuickBooks twin have no page of their own.

/** QuickBooks Online's page for a synced line: qb ids are "<kind>:<transaction id>:<line>" (src/services/quickbooks.js). */
function qbUrl(qb) {
  const [kind, txn] = String(qb ?? '').split(':');
  const page = { bill: 'bill', check: 'check', card: 'expense', cash: 'expense' }[kind];
  return page && /^\d+$/.test(txn ?? '') ? `https://app.qbo.intuit.com/app/${page}?txnId=${txn}` : null;
}

/** Link attributes for a payment row, or null when it has no page. */
function paymentHref(r) {
  if (r.source === 'check') return { href: '#/checks', onclick: () => Object.assign(checksView, { query: r.checkNumber || r.who || '', job: '', status: '', editing: null, adding: false }) };
  // A payment to a sub opens its subcontract's page (src/services/subpay.js).
  if (r.source === 'sub' && r.projectId && r.subcontractId) return { href: `#/jobs/${r.projectId}/subs/${r.subcontractId}` };
  const url = qbUrl(r.qb);
  return url ? { href: url, target: '_blank', rel: 'noopener' } : null;
}

/** The "In QuickBooks" tag, as a link to that entry in QuickBooks when the match is known. */
function inBooksTag(r, cls = 'db-tag ok') {
  const url = r.source !== 'books' && qbUrl(r.qb);
  return url ? el('a', { class: cls, href: url, target: '_blank', rel: 'noopener', 'aria-label': `Open ${r.title || 'payment'} in QuickBooks` }, 'In QuickBooks') : el('span', { class: cls }, 'In QuickBooks');
}

async function moneyOutScreen(me, split, key) {
  const [data, work] = await Promise.all([api('GET', '/api/reports/money-out'), api('GET', '/api/reports/work')]);
  const jobs = new Map(work.jobs.map((j) => [j.id, j]));
  const now = today();
  const thisMonth = now.slice(0, 7);
  const ym = (periodSpan(outView.period)[0] ?? `${thisMonth}-01`).slice(0, 7);
  const year = Number(now.slice(0, 4));
  const [from, to] = periodSpan(outView.period).map((d, i) => d ?? (i === 0 ? '0000-01-01' : '9999-12-31'));
  const rows = data.rows.filter((r) => r.date && r.date >= from && r.date <= to);
  const whole = (cents) => `${cents < 0 ? '-' : ''}$${Math.abs(Math.round(cents / 100)).toLocaleString()}`;
  const total = (list) => list.reduce((sum, r) => sum + r.amountCents, 0);
  const short = (k) => { const [y, m] = k.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString(undefined, y === year ? { month: 'long' } : { month: 'short', year: 'numeric' }); };
  const periodWords = periodLabel(outView.period);
  const jobName = (id) => jobs.get(id)?.name ?? 'No job (overhead)';
  // A split is a way to name each payment; Person takes the labor lines only, Merchant everything else.
  const splits = {
    category: { of: rows, key: (r) => r.category || 'No category' },
    job: { of: rows, key: (r) => jobName(r.projectId) },
    person: { of: rows.filter((r) => r.source === 'labor'), key: (r) => r.who },
    merchant: { of: rows.filter((r) => r.source !== 'labor'), key: (r) => r.who || 'Not named' },
    month: { of: rows, key: (r) => monthName(r.date.slice(0, 7)) },
  };
  // "96 pay lines", "84 charges", "9 checks"; mixed kinds are "payments".
  const counted = (list) => {
    const kinds = new Set(list.map((r) => r.source));
    const [one, many] = kinds.size !== 1 ? ['payment', 'payments'] : kinds.has('labor') ? ['pay line', 'pay lines'] : kinds.has('card') ? ['charge', 'charges'] : kinds.has('check') ? ['check', 'checks'] : ['payment', 'payments'];
    return `${list.length} ${list.length === 1 ? one : many}`;
  };
  const redraw = () => moneyOutScreen(me, split, key);
  const chip = (words, pressed, onclick) => el('button', { type: 'button', class: 'mo-chip', 'aria-pressed': String(pressed), onclick }, words);
  // What a payment's tag says: a problem first, else whether QuickBooks holds it too.
  const tag = (r) => {
    const flag = OUT_OPEN.find((f) => r.flags.includes(f));
    if (flag) return el('span', { class: 'db-tag late' }, OUT_FLAGS[flag]);
    if (r.inBooks === null) return r.flags.includes('noreceipt') && el('span', { class: 'db-tag' }, 'No receipt');
    return r.inBooks ? inBooksTag(r) : el('span', { class: 'db-tag' }, 'Not in QuickBooks');
  };
  const canClear = me.current.permissions.includes('financials.edit');
  // "Not a duplicate": stored with an optional note (POST /api/money/reviews), so the pair is never flagged again.
  const clearPair = async (r) => {
    const note = prompt(`Not a duplicate: ${r.title} and ${r.twin.title}. Why? (optional)`, '');
    if (note === null) return;
    try { await api('POST', '/api/money/reviews', { pair: r.twin.pair, note }); toast('Marked not a duplicate'); redraw(); } catch (err) { toast(err.message); }
  };
  const payment = (r) => {
    const words = [el('b', {}, r.title), el('small', {}, [day(r.date), r.projectId ? jobName(r.projectId) : r.jobText, r.detail].filter(Boolean).join(' · '))];
    if (r.twin) {
      words.push(el('small', { class: 'mo-twin' }, `Same amount as ${OUT_SOURCES[r.twin.source] ?? r.twin.source} · ${day(r.twin.date)} · ${r.twin.title}`));
    }
    const row = el(
      'div',
      { class: 'mo-row' },
      // The payment opens its own record (check, QuickBooks bill or charge); with none, its job.
      paymentHref(r) ? el('a', { class: 'mo-words', ...paymentHref(r) }, words) : r.projectId ? el('a', { class: 'mo-words', href: `#/jobs/${r.projectId}` }, words) : el('span', { class: 'mo-words' }, words),
      el('span', { class: 'mo-side' }, el('b', {}, whole(r.amountCents)), tag(r)),
    );
    return r.twin && canClear ? el('div', { class: 'mo-dup' }, row, el('button', { type: 'button', class: 'small', onclick: () => clearPair(r) }, 'Not a duplicate')) : row;
  };
  const heading = (words, count) => el('h2', { class: 'jc-sec' }, el('span', {}, words), el('span', {}, String(count)));
  const newest = (list) => [...list].sort((a, b) => b.date.localeCompare(a.date));
  // Long lists come in pages of 100, so a year of charges does not freeze a phone.
  const paged = (list, label) => {
    const box = el('section', { class: 'card mo-list', 'aria-label': label });
    let shown = 0;
    const more = el('button', { type: 'button', class: 'mo-more', onclick: () => add() }, 'Show more');
    const add = () => { more.remove(); list.slice(shown, shown + 100).forEach((r) => box.append(payment(r))); shown += 100; if (shown < list.length) box.append(more); };
    add();
    return box;
  };

  // --- To look at ----------------------------------------------------------------
  if (split === 'look') {
    const open = rows.filter((r) => r.flags.length > 0);
    // Pairs cleared as "not a duplicate" (0066), whatever the period: who cleared them, when and why, with Undo.
    const reviews = await api('GET', '/api/money/reviews').catch(() => []);
    const kinds = [['all', 'All', open.filter((r) => OUT_OPEN.some((f) => r.flags.includes(f)))], ...Object.entries(OUT_FLAGS).map(([f, words]) => [f, words, open.filter((r) => r.flags.includes(f))]), ['explained', 'Explained', reviews]].filter(([k, , list]) => k === 'all' || list.length > 0);
    if (!kinds.some(([k]) => k === outView.look)) outView.look = 'all';
    if (outView.look === 'explained') {
      const undo = async (v) => { try { await api('DELETE', `/api/money/reviews/${v.id}`); toast('Flagged again'); redraw(); } catch (err) { toast(err.message); } };
      return show(
        header('To look at', me, { href: '#/money-out', label: 'Money out' }, periodWords),
        nav('money'),
        el('main', { class: 'main' },
          el('div', { class: 'mo-chips', role: 'group', 'aria-label': 'Show' }, kinds.map(([k, words, l]) => chip(`${words} ${l.length}`, outView.look === k, () => { outView.look = k; redraw(); }))),
          el('section', { class: 'card mo-list', 'aria-label': 'Explained' }, reviews.map((v) => el('div', { class: 'mo-row' },
            el('span', { class: 'mo-words' }, el('b', {}, v.note || 'Not a duplicate'), el('small', {}, v.summary), el('small', {}, [v.reviewedBy, day(v.reviewedOn)].filter(Boolean).join(' · '))),
            canClear && el('button', { type: 'button', class: 'small', onclick: () => undo(v) }, 'Undo'))))),
      );
    }
    const list = newest(kinds.find(([k]) => k === outView.look)[2]);
    // Jobs the spreadsheet names that Tectura does not have: adding the job (or fixing its number) ties these payments to it on the next read.
    const unknown = [...sumBy(list.filter((r) => r.jobText), (r) => r.jobText)];
    return show(
      header('To look at', me, { href: '#/money-out', label: 'Money out' }, periodWords),
      nav('money'),
      el(
        'main',
        { class: 'main' },
        el('div', { class: 'mo-chips', role: 'group', 'aria-label': 'Show' }, kinds.map(([k, words, l]) => chip(`${words} ${l.length}`, outView.look === k, () => { outView.look = k; redraw(); }))),
        unknown.length > 0 && [heading('Jobs not in Tectura', unknown.length), el('section', { class: 'card mo-list', 'aria-label': 'Jobs not in Tectura' }, unknown.map(([name, g]) => el('div', { class: 'mo-row' }, el('span', { class: 'mo-words' }, el('b', {}, name), el('small', {}, counted(g.rows))), el('span', { class: 'mo-side' }, el('b', {}, whole(g.total))))))],
        unknown.length > 0 && heading('Payments', list.length),
        list.length > 0 ? paged(list, 'To look at') : el('section', { class: 'card', 'aria-label': 'To look at' }, el('p', { class: 'empty' }, 'Nothing to look at')),
      ),
    );
  }

  // --- One line of a split: who it went to, then every payment ---------------------
  if (split && splits[split] && key !== undefined) {
    const name = decodeURIComponent(key);
    const mine = splits[split].of.filter((r) => splits[split].key(r) === name);
    // The second split: a category, job or month by who was paid; a person or merchant by job.
    const second = split === 'person' || split === 'merchant' ? ['By job', (r) => jobName(r.projectId)] : [mine.every((r) => r.source === 'labor') ? 'By person' : 'By who was paid', (r) => r.who || 'Not named'];
    const groups = [...sumBy(mine, second[1])];
    const people = new Set(mine.filter((r) => r.source === 'labor').map((r) => r.who)).size;
    const onJobs = new Set(mine.map((r) => r.projectId).filter(Boolean)).size;
    const sub = (g) => {
      const days = g.rows.reduce((sum, r) => sum + (r.days ?? 0), 0);
      const places = [...new Set(g.rows.map((r) => r.projectId).filter(Boolean))];
      return [days > 0 && `${Math.round(days * 10) / 10} days`, second[0] !== 'By job' && (places.length > 2 ? `${places.length} jobs` : places.map(jobName).join(', ')), counted(g.rows)].filter(Boolean).join(' · ');
    };
    return show(
      header(name, me, { href: '#/money-out', label: 'Money out' }, periodWords),
      nav('money'),
      el(
        'main',
        { class: 'main' },
        el('section', { class: 'card mo-sum', 'aria-label': name }, el('small', { class: 'jc-lab' }, `${name} · ${periodWords}`), el('b', {}, whole(total(mine))), el('span', { class: 'db-words' }, [counted(mine), people > 0 && `${people} ${people === 1 ? 'person' : 'people'}`, onJobs > 0 && `${onJobs} ${onJobs === 1 ? 'job' : 'jobs'}`].filter(Boolean).join(' · '))),
        groups.length > 1 && [heading(second[0], groups.length), el('section', { class: 'card mo-list', 'aria-label': second[0] }, groups.slice(0, 12).map(([k, g]) => el('div', { class: 'mo-row' }, el('span', { class: 'mo-words' }, el('b', {}, k), el('small', {}, sub(g))), el('span', { class: 'mo-side' }, el('b', {}, whole(g.total))))))],
        heading('Payments', mine.length),
        paged(newest(mine), 'Payments'),
      ),
    );
  }

  // --- Where the money goes ----------------------------------------------------------
  if (!splits[outView.by]) outView.by = 'category';
  const view = splits[outView.by];
  const groups = [...sumBy(view.of, view.key)];
  const base = total(view.of);
  const open = rows.filter((r) => OUT_OPEN.some((f) => r.flags.includes(f)));
  const line = ([name, g]) => {
    const bar = el('span', { class: 'jc-bar', 'aria-hidden': 'true' }, el('i', {}));
    bar.firstChild.style.width = `${base > 0 ? Math.min(100, Math.max(0, (g.total / base) * 100)) : 0}%`;
    return el('a', { class: 'mo-line', href: `#/money-out/${outView.by}/${encodeURIComponent(name)}` }, el('span', { class: 'mo-top' }, el('b', {}, name), el('b', {}, whole(g.total))), bar, el('small', {}, `${base > 0 ? Math.round((g.total / base) * 100) : 0}% · ${counted(g.rows)}`));
  };
  show(
    header('Money out', me),
    nav('money'),
    moneyTabs('money-out'),
    el(
      'main',
      { class: 'main' },
      periodBar(outView.period, redraw),
      el(
        'div',
        { class: 'db-tiles' },
        el('div', { class: 'db-tile' }, el('small', {}, 'Spent'), el('b', {}, whole(total(rows))), el('span', { class: 'db-words' }, counted(rows))),
        el('a', { class: open.length > 0 ? 'db-tile bad' : 'db-tile', href: '#/money-out/look' }, el('small', {}, 'Not explained'), el('b', {}, whole(total(open))), el('span', { class: 'db-words' }, `${open.length} to look at`)),
      ),
      // What the spending is grouped by, picked from the card's heading (a row of chips slid sideways on a phone).
      el('section', { class: 'card mo-list', 'aria-label': 'Spending' },
        el('div', { class: 'td-head' }, el('b', {}, `By ${OUT_SPLITS.find(([k]) => k === outView.by)[1].toLowerCase()}`), filterIcon('Group by', OUT_SPLITS, outView.by, (k) => { outView.by = k; redraw(); })),
        groups.length > 0 ? groups.map(line) : el('p', { class: 'empty' }, 'Nothing spent in this period')),
    ),
  );
}

// --- Job costs: what each job brought in and what it cost ---------------------------
// Money > Job costs. One card per job: billed, collected, still owed, and the
// money out split by where it was paid from (labor ledger, AMEX, checks,
// QuickBooks bills and other, costs typed on the job), then profit and margin.
// The server does the sums (GET /api/reports/job-costs, src/services/job-costs.js),
// using Money out's count-once rules, so an AMEX charge that QuickBooks also
// holds is counted once. Spending with no job is Overhead, on its own line.
//   #/job-costs            all jobs, with totals
//   #/job-costs/<id>       one job: by source, by category, who was paid, every payment
//   #/job-costs/overhead   spending with no job
// Only people with financials.view get here (the menu and the server both check).
// Amounts are cents; the screen shows whole dollars.
const costView = { show: 'open', sort: 'cost', query: '' };
// The money-out sources, in the order of the bar, with the colour class of each.
const COST_PARTS = [['labor', 'Labor'], ['amex', 'AMEX'], ['checks', 'Checks'], ['subs', 'Sub payments'], ['bills', 'Bills & other'], ['typed', 'Typed on job']];
const COST_SORTS = [['cost', 'Biggest cost'], ['profit', 'Lowest profit'], ['owed', 'Most owed'], ['name', 'Name']];

async function jobCostsScreen(me, which, by = null, name = null) {
  // The job list and the status/phase labels are the ones the Jobs screens already loaded (kept by the data layer),
  // so showing each job's status and phase costs no extra request.
  const [data, projects, labels] = await Promise.all([api('GET', '/api/reports/job-costs'), api('GET', '/api/projects').catch(() => []), api('GET', '/api/settings/statuses').catch(() => [])]);
  const projectOf = new Map(projects.map((p) => [p.id, p]));
  // A job's status and phase beside its name (owner, 2026-12-14), as small chips; the phase with its color dot.
  const jobTags = (id) => {
    const p = projectOf.get(id);
    const s = p && labelById(labels, p.groupId);
    const ph = p && labelById(labels, p.phaseId);
    return (s || ph) && el('span', { class: 'jk-tags' }, s && el('span', { class: 'chip', title: 'Status' }, s.label), ph && el('span', { class: 'chip with-dot', title: 'Phase' }, dot(ph.color), ph.label));
  };
  const whole = (cents) => `${cents < 0 ? '-' : ''}$${Math.abs(Math.round(cents / 100)).toLocaleString()}`;
  const pct = (n) => `${Math.round(n * 100)}%`;
  const redraw = () => jobCostsScreen(me, which, by, name);
  // A bar split by source; each part's width is its share of `of` (the billed amount, or the cost when nothing was billed).
  const bar = (costs, of) => el('span', { class: 'jk-bar', 'aria-hidden': 'true' }, COST_PARTS.map(([k]) => {
    const i = el('i', { class: `jk-${k}` });
    i.style.setProperty('width', `${of > 0 ? Math.max(0, Math.min(100, (costs[k] / of) * 100)) : 0}%`);
    return i;
  }));
  const legend = (costs) => el('div', { class: 'jk-legend' }, COST_PARTS.filter(([k]) => costs[k]).map(([k, words]) => el('span', {}, el('i', { class: `jk-${k}`, 'aria-hidden': 'true' }), `${words} ${whole(costs[k])}`)));
  const status = (j) => j.billedCents <= 0
    ? el('span', { class: 'db-tag' }, 'Not billed')
    : el('span', { class: j.profitCents >= 0 ? 'db-tag ok' : 'db-tag late' }, j.profitCents >= 0 ? `${pct(j.margin)} margin` : `Loss ${whole(-j.profitCents)}`);
  const fig = (words, cents, cls = '') => el('div', { class: `jk-fig${cls ? ` ${cls}` : ''}` }, el('small', {}, words), el('b', {}, whole(cents)));
  const through = data.amexThrough && el('p', { class: 'meta jk-note' }, `AMEX charges through ${day(data.amexThrough)}. Each dollar is counted once, even when QuickBooks holds it too.`);

  // --- One job, or the overhead ----------------------------------------------------
  if (which) {
    const overhead = which === 'overhead';
    const job = overhead ? null : data.jobs.find((j) => j.id === which);
    if (!overhead && !job) return show(header('Job costs', me, { href: '#/job-costs', label: 'Job costs' }), nav('money'), el('main', { class: 'main' }, el('p', { class: 'empty' }, 'No money on this job yet.')));
    const costs = overhead ? data.overhead.costs : job.costs;
    const cats = overhead ? data.overhead.categories : job.categories;
    const out = await api('GET', '/api/reports/money-out');
    const ids = new Set(data.jobs.map((j) => j.id));
    const mine = out.rows.filter((r) => (overhead ? !r.projectId || !ids.has(r.projectId) : r.projectId === which)).sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    // A category ("By category") or a payee ("Who was paid") opens its own page of payments (owner, 2026-12-14: "take
    // it to another page"): #/job-costs/<job or overhead>/category|who/<name>. Each payment opens its own record (a
    // register check in Checks, a QuickBooks bill or charge in QuickBooks).
    const of = { who: (r) => r.who || 'Not named', category: (r) => r.category || 'No category' };
    const lines = (list, label, key) => el('section', { class: 'card mo-list', 'aria-label': label }, list.map((g) => {
      const b = el('span', { class: 'jc-bar', 'aria-hidden': 'true' }, el('i', {}));
      b.firstChild.style.setProperty('width', `${costs.total > 0 ? Math.max(0, Math.min(100, (g.cents / costs.total) * 100)) : 0}%`);
      return el('a', { class: 'mo-line row-link', href: `#/job-costs/${which}/${key}/${encodeURIComponent(g.name)}`, 'aria-label': `${g.name}, ${whole(g.cents)}: its payments` },
        el('span', { class: 'mo-top' }, el('b', {}, g.name), el('b', {}, whole(g.cents))), b);
    }));
    const shownRows = by && of[by] ? mine.filter((r) => of[by](r) === name) : mine;
    const box = el('section', { class: 'card mo-list', 'aria-label': 'Payments' });
    const count = el('span', {}, String(shownRows.length));
    let shown = 0;
    const more = el('button', { type: 'button', class: 'mo-more', onclick: () => page() }, 'Show more');
    const page = () => {
      more.remove();
      if (shownRows.length === 0) box.append(el('p', { class: 'empty' }, 'No payments'));
      shownRows.slice(shown, shown + 100).forEach((r) => {
        const words = [el('b', {}, r.title || r.who || 'Payment'), el('small', {}, [day(r.date), r.category, r.detail].filter(Boolean).join(' · '))];
        const link = paymentHref(r);
        box.append(el('div', { class: 'mo-row' },
          link ? el('a', { class: 'mo-words', ...link }, words) : el('span', { class: 'mo-words' }, words),
          el('span', { class: 'mo-side' }, el('b', {}, whole(r.amountCents)), r.inBooks && inBooksTag(r))));
      });
      shown += 100;
      if (shown < shownRows.length) box.append(more);
    };
    page();
    // The page of one category's or one payee's payments.
    if (by && of[by]) {
      const jobName = overhead ? 'Overhead' : job.name;
      const totalCents = shownRows.reduce((t, r) => t + r.amountCents, 0);
      return show(
        header(name, me, { href: `#/job-costs/${which}`, label: jobName }),
        nav('money'),
        el('main', { class: 'main' },
          el('section', { class: 'card jk-card', 'aria-label': name },
            el('div', { class: 'jk-top' }, el('b', { class: 'jk-name' }, name), el('b', {}, whole(totalCents))),
            el('p', { class: 'meta' }, `${by === 'who' ? 'Paid to' : 'Category'} on ${jobName} · ${shownRows.length === 1 ? '1 payment' : `${shownRows.length} payments`}`)),
          el('h2', { class: 'jc-sec' }, el('span', {}, 'Payments'), count),
          box,
          through));
    }
    const heading = (words, count) => el('h2', { class: 'jc-sec' }, el('span', {}, words), el('span', {}, String(count)));
    return show(
      header(overhead ? 'Overhead' : job.name, me, { href: '#/job-costs', label: 'Job costs' }),
      nav('money'),
      el('main', { class: 'main' },
        !overhead && el('section', { class: 'card jk-card', 'aria-label': job.name },
          el('div', { class: 'jk-top' }, el('span', { class: 'jk-who' }, el('a', { class: 'jk-name', href: `#/jobs/${job.id}` }, job.name), jobTags(job.id)), status(job)),
          el('div', { class: 'jk-figs' }, fig('Billed', job.billedCents), fig('Collected', job.collectedCents), fig('Still owed', job.owedCents, job.owedCents > 0 ? 'warn' : ''), fig('Total cost', costs.total), fig('Profit', job.profitCents, job.profitCents < 0 ? 'bad' : 'good')),
          el('p', { class: 'meta' }, [job.contractCents && `Contract ${whole(job.contractCents)}`, job.billedFrom === 'books' ? 'Billed from QuickBooks invoices' : 'Billed from payment lines in Tectura'].filter(Boolean).join(' · '))),
        overhead && el('section', { class: 'card jk-card', 'aria-label': 'Overhead' }, el('div', { class: 'jk-figs' }, fig('Spent with no job', costs.total)), el('p', { class: 'meta' }, 'Rent, subscriptions, fuel and other spending not tied to a job.')),
        heading('Where it went', COST_PARTS.filter(([k]) => costs[k]).length),
        el('section', { class: 'card jk-card', 'aria-label': 'Where it went' }, bar(costs, costs.total), legend(costs)),
        cats.length > 0 && [heading('By category', cats.length), lines(cats, 'By category', 'category')],
        !overhead && job.vendors.length > 0 && [heading('Who was paid', job.vendors.length), lines(job.vendors, 'Who was paid', 'who')],
        el('h2', { class: 'jc-sec' }, el('span', {}, 'Payments'), count),
        box,
        through,
      ),
    );
  }

  // --- All jobs ----------------------------------------------------------------------
  const kinds = [['open', 'Open jobs', (j) => !j.archived], ['done', 'Finished', (j) => j.archived], ['all', 'All', () => true]];
  const keep = (kinds.find(([k]) => k === costView.show) ?? kinds[0])[2];
  const words = costView.query.trim().toLowerCase();
  const list = data.jobs.filter((j) => keep(j) && (!words || j.name.toLowerCase().includes(words)));
  const order = {
    cost: (a, b) => b.costs.total - a.costs.total,
    profit: (a, b) => a.profitCents - b.profitCents,
    owed: (a, b) => b.owedCents - a.owedCents,
    name: (a, b) => a.name.localeCompare(b.name),
  };
  list.sort(order[costView.sort] ?? order.cost);
  const t = list.reduce((s, j) => {
    s.billed += j.billedCents; s.collected += j.collectedCents; s.owed += j.owedCents; s.profit += j.profitCents;
    for (const [k] of COST_PARTS) s.costs[k] += j.costs[k];
    s.costs.total += j.costs.total;
    return s;
  }, { billed: 0, collected: 0, owed: 0, profit: 0, costs: { labor: 0, amex: 0, checks: 0, subs: 0, bills: 0, typed: 0, total: 0 } });
  const card = (j) => el('a', { class: 'card jk-card', href: `#/job-costs/${j.id}`, 'data-name': j.name.toLowerCase(), 'aria-label': `${j.name}: cost ${whole(j.costs.total)}, profit ${whole(j.profitCents)}` },
    el('div', { class: 'jk-top' }, el('span', { class: 'jk-who' }, el('b', { class: 'jk-name' }, j.name), jobTags(j.id)), status(j)),
    bar(j.costs, Math.max(j.billedCents, j.costs.total)),
    el('div', { class: 'jk-figs' }, fig('Billed', j.billedCents), fig('Collected', j.collectedCents), fig('Owed', j.owedCents, j.owedCents > 0 ? 'warn' : ''), fig('Cost', j.costs.total), fig('Profit', j.profitCents, j.profitCents < 0 ? 'bad' : 'good')),
    el('small', { class: 'jk-parts' }, COST_PARTS.filter(([k]) => j.costs[k]).map(([k, words]) => `${words} ${whole(j.costs[k])}`).join(' · ')));
  show(
    header('Job costs', me),
    nav('money'),
    moneyTabs('job-costs'),
    el('main', { class: 'main' },
      // Search, then which jobs (Open, Finished, All) and the order, behind filter icons in the search box (owner,
      // 2026-12-14: no rows of buttons).
      el('div', { class: 'toolbar' }, el('span', { class: 'search-wrap two-filters' },
        el('input', { type: 'search', 'aria-label': 'Search jobs', placeholder: 'Search jobs', value: costView.query, oninput: (e) => {
          // Narrows the cards as the words are typed; the totals follow on the next draw (leaving the box, Enter).
          costView.query = e.target.value;
          const w = costView.query.trim().toLowerCase();
          document.querySelectorAll('.jk-list > .jk-card').forEach((n) => { n.hidden = Boolean(w) && !n.dataset.name.includes(w); });
        }, onchange: () => redraw() }),
        filterIcon('Show', kinds.map(([k, label, f]) => [k, `${label} · ${data.jobs.filter(f).length}`]), costView.show, (k) => { costView.show = k; redraw(); }),
        filterIcon('Sort by', COST_SORTS, costView.sort, (k) => { costView.sort = k; redraw(); }, 'list'))),
      el('div', { class: 'db-tiles jk-tiles' },
        el('div', { class: 'db-tile' }, el('small', {}, 'Billed'), el('b', {}, whole(t.billed)), el('span', { class: 'db-words' }, `Collected ${whole(t.collected)}`)),
        el('div', { class: t.owed > 0 ? 'db-tile warn' : 'db-tile' }, el('small', {}, 'Still owed'), el('b', {}, whole(t.owed))),
        el('div', { class: 'db-tile' }, el('small', {}, 'Job costs'), el('b', {}, whole(t.costs.total)), el('span', { class: 'db-words' }, `${list.length} ${list.length === 1 ? 'job' : 'jobs'}`)),
        el('div', { class: t.profit >= 0 ? 'db-tile ok' : 'db-tile bad' }, el('small', {}, 'Profit'), el('b', {}, whole(t.profit)), el('span', { class: 'db-words' }, t.billed > 0 ? `${pct(t.profit / t.billed)} of billed` : '')),
        el('a', { class: 'db-tile', href: '#/job-costs/overhead' }, el('small', {}, 'Overhead'), el('b', {}, whole(data.overhead.costs.total)), el('span', { class: 'db-words' }, 'No job'))),
      t.costs.total > 0 && el('section', { class: 'card jk-card', 'aria-label': 'Where the job money went' }, el('b', {}, 'Where the job money went'), bar(t.costs, t.costs.total), legend(t.costs)),
      list.length ? el('div', { class: 'jk-list' }, list.map(card)) : el('section', { class: 'card' }, el('p', { class: 'empty' }, 'No jobs with money yet')),
      through,
    ),
  );
}

// --- Receipts and items ---------------------------------------------------------
// A receipt's photo is read by the server (src/services/receipts.js) into a
// draft; receiptSheet shows the draft for a person to correct and save
// (POST /api/supplier-receipts). The Items screen lists what the saved receipts add up
// to: every item with its latest price and supplier, and every supplier.
// Money: only people who may see money reach any of this.

/**
 * Asks the server to read a receipt: `path` is /api/supplier-receipts/scan with the photo's bytes, or
 * /api/attachments/:id/scan for a photo already attached. When reading is not set up, or the picture cannot
 * be read, the answer is an empty draft and a short message, so the person can type the receipt in.
 */
async function readReceipt(path, photo = null) {
  const blank = { supplier: '', date: today(), totalCents: 0, taxCents: 0, lines: [] };
  toast('Reading the receipt…');
  try {
    if (!photo) return await api('POST', path);
    const headers = { accept: 'application/json', 'content-type': 'application/octet-stream' };
    const companyId = localStorage.getItem(COMPANY_KEY);
    if (companyId) headers['x-company-id'] = companyId;
    const res = await upload(path, { method: 'POST', headers, body: photo });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(data?.message ?? 'The receipt could not be read.');
    return data;
  } catch (err) {
    // Why it could not be read stays on the sheet (a toast would be gone before it is read).
    return { ...blank, problem: err.message };
  }
}

/**
 * The check screen for one receipt, as a sheet over the page: supplier, date and total, then each item with
 * quantity and price, all editable. A tag says whether the items plus tax add up to the receipt's total, so a
 * misread stands out. Save stores it (and, with newCost, adds the cost and attaches the photo).
 */
function receiptSheet({ draft, photo = null, attachmentId = null, link, newCost, onSaved, markupPercent = 10, title = 'Receipt', jobs = null, crew = false }) {
  // Resolves when the sheet closes: true if the receipt was saved, false if it was cancelled.
  let done;
  const closed = new Promise((resolve) => { done = resolve; });
  const dollarsIn = (centsValue) => (centsValue ? (centsValue / 100).toFixed(2) : '');
  const field = (label, attrs) => el('label', {}, label, el('input', { autocomplete: 'off', ...attrs }));
  const supplier = field('Supplier', { name: 'supplier', required: true, maxlength: 120, value: draft.supplier });
  const date = field('Date', { name: 'date', type: 'date', required: true, value: draft.date || today() });
  const total = field('Receipt total ($)', { name: 'total', required: true, inputmode: 'decimal', value: dollarsIn(draft.totalCents) });
  const tax = field('Tax ($)', { name: 'tax', inputmode: 'decimal', value: dollarsIn(draft.taxCents) });
  const paidBy = newCost && field('Paid by', { name: 'paidBy', maxlength: 60 });
  // From the Jobs screen the receipt is not on a job yet. The job read off the receipt (its PO or job name) is
  // chosen already when exactly one job fits; otherwise the box is empty and must be filled before Save.
  const guess = jobs && jobFromHint(jobs, draft.job);
  const jobPick = jobs && el('label', {}, 'Job', el('select', { name: 'projectId', required: true }, el('option', { value: '' }, ''), jobs.map((j) => el('option', { value: j.id, selected: j.id === guess }, j.name))));
  // "Reimburse me": the person paid out of their own pocket. The receipt is tagged and its cost names them as the payer.
  const mine = el('input', { type: 'checkbox', name: 'reimbursement', 'aria-label': 'Reimburse me', onchange: () => { paidBy.hidden = mine.checked; } });
  const mineRow = newCost && el('label', { class: 'who-row rx-mine' }, mine, el('span', {}, el('b', {}, 'Reimburse me')));
  // "Change order": on a job, the receipt's items can go straight onto a change order when it is saved, at cost
  // plus the markup (the company's usual figure, changeable here). The client sees the marked-up prices only.
  const isChange = el('input', { type: 'checkbox', name: 'isChange', 'aria-label': 'Change order' });
  const markup = el('input', { name: 'markup', inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Markup (%)', value: String(markupPercent) });
  const billed = el('b', {});
  const changeRow = (link.projectId || jobs) && !crew && el(
    'div',
    { class: 'rx-change' },
    el('div', { class: 'row rx-sum rx-markup', hidden: true }, el('span', {}, 'Markup (%)'), markup, el('span', { class: 'spacer' }), billed),
  );
  // "Reimburse me" and "Change order" share one line; the markup opens under them when Change order is ticked.
  const changeBox = changeRow && el('label', { class: 'who-row' }, isChange, el('span', {}, el('b', {}, 'Change order')));
  const rows = el('div', { class: 'rx-lines', role: 'group', 'aria-label': 'Items' });
  const tag = el('span', { class: 'db-tag' });
  const sum = el('b', {});
  const read = () => [...rows.querySelectorAll('.rx-line')].map((r) => ({ description: r.querySelector('[name=description]').value.trim(), qty: Number(r.querySelector('[name=qty]').value), unitCents: parseDollars(r.querySelector('[name=price]').value) ?? null }));
  const check = () => {
    const items = read().reduce((n, l) => n + Math.round((l.qty || 0) * (l.unitCents || 0)), 0) + (parseDollars(tax.querySelector('input').value) || 0);
    const want = parseDollars(total.querySelector('input').value) || 0;
    sum.textContent = dollars(items);
    // A cent or two of rounding on tax is not a misread.
    const ok = Math.abs(items - want) <= 2;
    tag.className = ok ? 'db-tag ok' : 'db-tag late';
    tag.textContent = ok ? 'Matches' : `${dollars(Math.abs(items - want))} ${items > want ? 'over' : 'short'}`;
    // What the client would be charged for these items: each price with the markup, rounded to the cent, times its quantity.
    if (changeRow) {
      changeRow.querySelector('.rx-markup').hidden = !isChange.checked;
      const m = Number(markup.value) >= 0 ? Number(markup.value) : 0;
      billed.textContent = dollars(read().reduce((n, l) => n + Math.round((l.qty || 0) * Math.round(((l.unitCents || 0) * (100 + m)) / 100)), 0));
    }
  };
  // Removing an item takes it off the job's cost too (owner, 2026-12-19: items read off a receipt that were not for this
  // job were removed, yet the cost was saved at the receipt's full total while the change order held only the kept items).
  // The total drops by the item's amount and its share of the tax (tax shared by item amount, rounded to the cent),
  // so the cost saved is what was kept, tax included. Amounts are cents.
  const dropItem = (row) => {
    const amountOf = (r) => Math.round((Number(r.querySelector('[name=qty]').value) || 0) * (parseDollars(r.querySelector('[name=price]').value) || 0));
    const gone = amountOf(row);
    if (gone <= 0) return;
    const itemsBefore = [...rows.querySelectorAll('.rx-line')].reduce((n, r) => n + amountOf(r), 0);
    const taxBox = tax.querySelector('input');
    const totalBox = total.querySelector('input');
    const taxBefore = parseDollars(taxBox.value) || 0;
    const taxAfter = itemsBefore > 0 ? Math.round((taxBefore * (itemsBefore - gone)) / itemsBefore) : taxBefore;
    const totalBefore = parseDollars(totalBox.value);
    taxBox.value = dollarsIn(taxAfter);
    if (totalBefore != null) totalBox.value = dollarsIn(Math.max(0, totalBefore - gone - (taxBefore - taxAfter)));
  };
  const addRow = (l = { description: '', qty: 1, unitCents: 0 }) => {
    const row = el(
      'div',
      { class: 'rx-line' },
      el('input', { name: 'description', 'aria-label': 'Item', placeholder: 'Item', maxlength: 200, autocomplete: 'off', value: l.description }),
      el('input', { name: 'qty', 'aria-label': 'Quantity', inputmode: 'decimal', autocomplete: 'off', value: String(l.qty) }),
      el('input', { name: 'price', 'aria-label': 'Price of one', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: dollarsIn(l.unitCents) }),
      iconButton('x', 'Remove this item', { onclick: () => { dropItem(row); row.remove(); check(); } }),
    );
    rows.append(row);
  };
  (draft.lines.length > 0 ? draft.lines : [undefined]).forEach((l) => addRow(l));
  const problem = el('div', {}, draft.problem ? notice(draft.problem, 'error') : null);
  // The picture beside the figures: the one just taken, or the one already attached.
  const picture = el('img', { class: 'rx-photo', alt: 'The receipt', onerror: () => { picture.hidden = true; } });
  if (photo) picture.src = URL.createObjectURL(photo);
  else if (attachmentId) fetchBlobUrl(`/api/attachments/${attachmentId}/file`).then((url) => { picture.src = url; }).catch(() => picture.remove());
  else picture.hidden = true;
  const form = el(
    'form',
    { method: 'dialog', class: 'form', oninput: check },
    el('b', {}, title),
    picture,
    problem,
    jobPick,
    supplier,
    el('div', { class: 'grid-2' }, date, total),
    el('div', { class: 'rx-head' }, el('small', { class: 'jc-lab' }, 'Item'), el('small', { class: 'jc-lab' }, 'Qty'), el('small', { class: 'jc-lab' }, 'Price')),
    rows,
    el('div', { class: 'row' }, iconButton('plus', 'Add an item', { onclick: () => { addRow(); check(); } }), el('span', { class: 'spacer' })),
    el('div', { class: 'grid-2' }, tax, paidBy || el('span', {})),
    el('div', { class: 'row rx-sum' }, el('span', {}, 'Items + tax '), sum, el('span', { class: 'spacer' }), tag),
    (mineRow || changeBox) && el('div', { class: 'rx-checks' }, mineRow, changeBox),
    changeRow,
    el('div', { class: 'row' }, el('button', { type: 'submit', value: 'save', class: 'primary' }, 'Save'), el('button', { type: 'submit', value: 'cancel', formnovalidate: true }, 'Cancel')),
  );
  const sheet = el('dialog', { class: 'who-sheet rx-sheet', 'aria-label': 'Receipt' }, form);
  form.addEventListener('submit', async (e) => {
    if (e.submitter?.value !== 'save') return;
    e.preventDefault();
    // The photo goes up with the receipt, which can take a while on a phone: the button says so and cannot be
    // tapped twice (a second tap would add the cost twice).
    const button = e.submitter;
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = 'Saving…';
    problem.replaceChildren();
    try {
      const lines = read().filter((l) => l.description);
      if (lines.some((l) => l.unitCents == null)) throw new Error('Enter a price for every item.');
      const body = { supplier: supplier.querySelector('input').value, date: date.querySelector('input').value, totalCents: parseDollars(total.querySelector('input').value) ?? 0, taxCents: parseDollars(tax.querySelector('input').value) ?? 0, lines, ...link };
      if (jobPick) body.projectId = jobPick.querySelector('select').value;
      if (newCost) Object.assign(body, { reimbursement: mine.checked, newCost: { paidBy: mine.checked ? '' : paidBy.querySelector('input').value }, fileName: photo?.name, fileBase64: photo ? await fileBase64(photo) : undefined });
      const wantsChange = Boolean(changeRow) && isChange.checked;
      const m = Number(markup.value);
      if (wantsChange && !(markup.value.trim() !== '' && m >= 0 && m <= 500)) throw new Error('Enter the markup as a percentage, for example 10.');
      const saved = await api('POST', '/api/supplier-receipts', body);
      sheet.close('saved');
      // Crew get no figures back: their receipt is on the job and waits for the owner or the office to look it over.
      let said = saved.needsReview ? 'Receipt sent for review' : `Receipt saved: ${lines.length === 1 ? '1 item' : `${lines.length} items`}`;
      if (wantsChange) {
        // The receipt is saved either way; if the change order cannot be made (no contract amount yet, say) its items wait on the Money tab.
        try {
          await api('POST', `/api/projects/${body.projectId}/payments`, { title: `Materials - ${body.supplier}`.slice(0, 120), changeOrder: true, receiptLineIds: saved.lines.map((l) => l.id), markupPercent: m });
          said = 'Receipt saved and change order added';
        } catch (err) {
          said = `Receipt saved. Change order not added: ${err.message}`;
        }
      }
      toast(said);
      await onSaved?.();
    } catch (err) {
      button.disabled = false;
      button.textContent = 'Save';
      problem.replaceChildren(notice(err.message, 'error'));
      // The message is at the top of the sheet; bring it into view on a phone.
      problem.scrollIntoView({ block: 'nearest' });
    }
  });
  sheet.addEventListener('close', () => { sheet.remove(); done(sheet.returnValue === 'saved'); });
  document.body.append(sheet);
  sheet.showModal();
  check();
  return closed;
}

/**
 * Which job a receipt is for, from the PO or job name read off it. Only a single clear answer counts: the hint
 * holds the job's name or number (or the name holds the hint), or a number of three digits or more on the
 * receipt is in exactly one job's name. Two jobs fitting, or none, gives null and the person is asked.
 */
function jobFromHint(jobs, hint) {
  const flat = (v) => ` ${String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
  const text = flat(hint);
  if (text.trim() === '') return null;
  const numbers = text.match(/\d{3,}/g) ?? [];
  const hits = jobs.filter((j) => {
    const name = flat(j.name);
    const number = flat(j.jobNumber);
    if (name.trim() && (text.includes(name) || name.includes(text))) return true;
    if (number.trim() && text.includes(number)) return true;
    return numbers.some((n) => name.includes(` ${n} `));
  });
  return hits.length === 1 ? hits[0].id : null;
}

/**
 * Receipts from the Jobs screen (the plus button, or the crew's camera button): choose or photograph up to ten,
 * each is read and then checked on its sheet with the job filled in or asked for. Returns the hidden file box
 * to put on the page and `open()` to start. People who may not change money (crew) get the shorter sheet.
 */
function receiptsFromJobs(jobs, me, onDone) {
  const crew = !me.current.permissions.includes('financials.edit');
  const picker = el('input', {
    type: 'file', accept: 'image/*,application/pdf', multiple: true, hidden: true, 'aria-label': 'Receipt photo',
    onchange: async () => {
      const chosen = [...picker.files].slice(0, 10);
      if (picker.files.length > 10) toast('Reading the first 10. Choose the rest afterwards.');
      picker.value = '';
      if (chosen.length === 0) return;
      const usual = api('GET', '/api/supplier-receipts/reader').then((r) => r.markupPercent ?? 10).catch(() => 10);
      const queue = chosen.map(async (file) => { const photo = await shrinkPhoto(file); return { photo, draft: await readReceipt('/api/supplier-receipts/scan', photo) }; });
      let saved = 0;
      for (let i = 0; i < queue.length; i += 1) {
        const { photo, draft } = await queue[i];
        if (await receiptSheet({ draft, photo, link: {}, newCost: true, jobs, crew, markupPercent: await usual, title: queue.length > 1 ? `Receipt ${i + 1} of ${queue.length}` : 'Receipt' })) saved += 1;
      }
      if (saved > 0) await onDone?.();
    },
  });
  return { picker, open: () => picker.click() };
}

/** The Jobs plus button's two ways: a new job, or a receipt. */
// jobs: the jobs on screen, for "Step": a step is added to a job from here without opening it, typed in one line
// with its day ("Order flooring fri", read by readStep) and saved with POST /api/projects/:id/tasks.
function addSheet(openReceipt, jobs = [], onAdded = null) {
  const sheet = el('dialog', { class: 'who-sheet add-sheet', 'aria-label': 'Add' });
  const ways = el(
    'div',
    { class: `two-way ${jobs.length > 0 ? 'four' : 'three'}` },
    el('a', { class: 'way', href: '#/jobs/new', onclick: () => sheet.close() }, icon('plus'), el('b', {}, 'New job')),
    el('a', { class: 'way', href: '#/bids/new', onclick: () => sheet.close() }, icon('tag'), el('b', {}, 'New bid')),
    el('button', { type: 'button', class: 'way', onclick: () => { sheet.close(); openReceipt(); } }, icon('camera'), el('b', {}, 'Receipt')),
    jobs.length > 0 && el('button', { type: 'button', class: 'way', onclick: () => ways.replaceWith(stepForm()) }, icon('check'), el('b', {}, 'Step')),
  );
  const stepForm = () => {
    const tag = el('div', { class: 'qa-tags', 'aria-live': 'polite' });
    const form = el('form', { class: 'form', onsubmit: (e) => {
      e.preventDefault();
      const step = readStep(form.title.value, []);
      if (!step.title) return form.title.focus();
      submitting(form, async () => {
        await api('POST', `/api/projects/${form.job.value}/tasks`, { title: step.title, dueDate: step.date, dueTime: step.date ? '07:00' : null });
        toast(`Added to ${jobs.find((j) => j.id === form.job.value)?.name ?? 'the job'}`);
        sheet.close();
        await onAdded?.();
      });
    } },
      el('b', {}, 'New step'),
      el('label', {}, 'Job', el('select', { name: 'job', required: true }, jobs.map((j) => el('option', { value: j.id }, j.name)))),
      el('label', {}, 'Step', el('input', { name: 'title', required: true, maxlength: 200, autocomplete: 'off', placeholder: 'Order flooring fri', oninput: (e) => { const d = readStep(e.target.value, []).date; tag.replaceChildren(...(d ? [el('span', { class: 'qa-tag' }, icon('calendar'), day(d))] : [])); } })),
      tag,
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
    setTimeout(() => form.title.focus(), 0);
    return form;
  };
  sheet.append(ways);
  // A tap outside the two choices closes it.
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** Receipts sent in by crew, waiting to be looked over: each opens its job; the tick marks it reviewed. */
function reviewSheet(list, canMark, onChange) {
  const sheet = el('dialog', { class: 'who-sheet review-sheet', 'aria-label': 'Receipts to review' });
  const rows = el('ul', { class: 'lines' });
  const draw = () => {
    rows.replaceChildren(...list.map((r) => el(
      'li',
      { class: 'line rv-row' },
      el('a', { class: 'what', href: `#/jobs/${r.projectId}`, onclick: () => sheet.close() },
        el('div', { class: 'title' }, el('b', {}, r.supplier), r.reimbursement && el('span', { class: 'db-tag' }, 'Reimbursement')),
        el('span', {}, [r.jobName, r.sentBy, day(r.date)].filter(Boolean).join(' · '))),
      el('span', { class: 'when' }, dollars(r.totalCents)),
      canMark && iconButton('check', `Mark ${r.supplier} reviewed`, { onclick: async () => {
        try {
          await api('POST', `/api/supplier-receipts/${r.id}/reviewed`);
          list.splice(list.indexOf(r), 1);
          if (list.length === 0) sheet.close(); else draw();
          await onChange?.();
        } catch (err) { toast(err.message); }
      } }),
    )));
  };
  draw();
  sheet.append(el('div', { class: 'form' }, el('b', {}, 'Receipts to review'), rows, el('div', { class: 'row' }, el('button', { type: 'button', class: 'primary', onclick: () => sheet.close() }, 'Done'))));
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

/** A file behind sign-in, as an address an <img> can show. */
async function fetchBlobUrl(path) {
  const headers = {};
  const companyId = localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  const res = await fetch(path, { headers });
  if (!res.ok) throw new Error('not found');
  return URL.createObjectURL(await res.blob());
}

// Which list the Items screen shows, and its search.
const itemsView = { tab: 'items', query: '' };

/** Items and Suppliers, as the receipts make them (GET /api/items). */
async function itemsScreen(me) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const [data, jobs] = await Promise.all([api('GET', '/api/items'), api('GET', '/api/projects').catch(() => [])]);
  // The camera in the search box (owner, 2026-12-12): photograph material receipts here to keep track of everything
  // bought, including what is simply part of the contract. The same receipt sheet as the Jobs screen's: it is read,
  // the job is filled in or asked for, it is kept on the job as a cost (with its items listed here), and it becomes a
  // change order only when "change order" is ticked on the sheet.
  const rx = me.current.permissions.includes('financials.edit') && receiptsFromJobs(jobs, me, () => itemsScreen(me));
  const list = el('div', { class: 'groups' });
  const whole = (centsValue) => `$${Math.round(centsValue / 100).toLocaleString()}`;
  // A row opens its own page (owner, 2026-12-14: "If clicked on the table, take it to another page, don't try to
  // squeeze info within that table"): an item bought more than once, and every supplier with purchases.
  const itemRow = (i) => {
    const words = el('span', { class: 'mo-words' }, el('b', {}, i.name), el('small', {}, [i.lastSupplier, `last bought ${day(i.lastDate)}`, i.times === 1 ? '1 time' : `${i.times} times`].join(' · ')));
    const price = el('span', { class: 'mo-side' }, el('b', {}, dollars(i.lastCents)));
    return i.purchases.length < 2
      ? el('div', { class: 'mo-row' }, words, price)
      : el('a', { class: 'mo-row row-link', href: `#/items/item/${encodeURIComponent(i.key)}`, 'aria-label': `${i.name}: ${i.times} purchases` }, words, price);
  };
  // A supplier: its name and total open its page; its category in the middle is plain words that open the list of
  // categories when tapped (money editors; others just read it).
  const supplierRow = (x) => {
    const words = el('span', { class: 'mo-words' }, el('b', {}, x.name), el('small', {}, [x.receipts > 0 && (x.receipts === 1 ? '1 receipt' : `${x.receipts} receipts`), x.items > 0 && (x.items === 1 ? '1 item' : `${x.items} items`), x.cardCharges > 0 && (x.cardCharges === 1 ? '1 card charge' : `${x.cardCharges} card charges`), x.lastDate && `last ${day(x.lastDate)}`].filter(Boolean).join(' · ')));
    const total = el('span', { class: 'mo-side' }, el('b', {}, whole(x.spentCents)));
    const href = `#/items/supplier/${encodeURIComponent(x.key)}`;
    const opens = x.purchases.length > 0;
    return el('div', { class: 'mo-row sup-row' },
      opens ? el('a', { class: 'row-link sup-open-link', href, 'aria-label': `${x.name}: ${x.purchases.length} purchases` }, words) : words,
      supplierCategory(me, data, x, () => itemsScreen(me)),
      opens ? el('a', { class: 'row-link sup-open-link sup-end', href, tabindex: '-1', 'aria-hidden': 'true' }, total) : total);
  };
  const draw = () => {
    const q = itemsView.query.trim().toLowerCase();
    const rows = itemsView.tab === 'items'
      ? data.items.filter((i) => !q || `${i.name} ${i.lastSupplier}`.toLowerCase().includes(q)).map(itemRow)
      : data.suppliers.filter((x) => (!q || `${x.name} ${x.category}`.toLowerCase().includes(q)) && (!itemsView.category || x.category === itemsView.category)).map(supplierRow);
    list.replaceChildren(
      rows.length > 0 ? el('section', { class: 'card mo-list', 'aria-label': itemsView.tab === 'items' ? 'Items' : 'Suppliers' }, rows) : el('p', { class: 'meta' }, itemsView.tab === 'items' ? 'No items yet.' : 'No suppliers yet.'),
    );
  };
  // Suppliers by category (owner, 2026-12-14): a filter icon beside the camera, not a row of buttons; each choice
  // says what was spent with that category's suppliers.
  const spent = (list) => whole(list.reduce((t, x) => t + x.spentCents, 0));
  const categoryFilter = () => filterIcon('Filter by category', [['', `All categories · ${spent(data.suppliers)}`], ...data.categories.filter((c) => data.suppliers.some((x) => x.category === c)).map((c) => [c, `${c} · ${spent(data.suppliers.filter((x) => x.category === c))}`])], itemsView.category ?? '', (v) => { itemsView.category = v; itemsScreen(me); });
  const seg = (tab, words) => el('button', { type: 'button', class: 'db-seg', 'aria-pressed': String(itemsView.tab === tab), onclick: () => { itemsView.tab = tab; itemsScreen(me); } }, words);
  const search = el('input', { type: 'search', 'aria-label': itemsView.tab === 'items' ? 'Search items' : 'Search suppliers', placeholder: itemsView.tab === 'items' ? 'Search items' : 'Search suppliers', value: itemsView.query, oninput: (e) => { itemsView.query = e.target.value; draw(); } });
  show(header('Items', me), nav('money'), moneyTabs('items'), el('main', { class: 'main' }, el('div', { class: 'db-period two', role: 'group', 'aria-label': 'Show' }, seg('items', 'Items'), seg('suppliers', 'Suppliers')), el('span', { class: 'search-wrap items-search' }, search, itemsView.tab === 'suppliers' && categoryFilter(), rx && rx.picker, rx && iconButton('camera', 'Add items from a receipt', { class: 'items-cam', onclick: rx.open })), list));
  draw();
}

/**
 * A supplier's category as plain words (owner, 2026-12-14: "leave just the text, if clicked dropdown menu shows up"):
 * an invisible list of categories lies over the words, so a tap opens it. Money editors only; others read the words.
 * Saved by PUT /api/suppliers/category ("Automatic" puts it back to the sorted one); `after` redraws the screen.
 */
function supplierCategory(me, data, x, after) {
  if (!me.current.permissions.includes('financials.edit')) return el('span', { class: 'sup-cat-text' }, x.category);
  const pick = el('select', { 'aria-label': `Category of ${x.name}`, onchange: async () => {
    try {
      await api('PUT', '/api/suppliers/category', { key: x.key, name: x.name, category: pick.value });
      toast(pick.value ? `${x.name} moved to ${pick.value}` : `${x.name} sorted automatically`);
      await after();
    } catch (err) { toast(err.message); }
  } }, x.categoryChosen && el('option', { value: '' }, 'Automatic'), data.categories.map((c) => el('option', { value: c, selected: x.category === c }, c)));
  return el('span', { class: 'sup-cat-text pick-over', title: 'Change the category' }, el('span', {}, x.category), pick);
}

/** One purchase from a supplier, as a card: day, amount, job, how it was paid, and each item on it. */
function purchaseCard(b) {
  return el('section', { class: 'card buy-card', 'aria-label': `${day(b.date)}, ${dollars(b.cents)}` },
    el('div', { class: 'row' }, el('b', {}, day(b.date)), el('span', { class: 'spacer' }), el('b', {}, dollars(b.cents))),
    el('div', { class: 'meta' }, b.projectId ? el('a', { href: `#/jobs/${b.projectId}` }, b.jobName) : (b.jobName || 'No job'),
      b.category && ` · ${b.category}`,
      b.addedBy && ` · added by ${b.addedBy}`,
      b.kind === 'receipt' ? (b.card ? ' · receipt, paid by card' : ' · receipt') : (b.hasReceipt ? ' · card' : ' · card, no receipt')),
    b.description && el('div', { class: 'meta buy-desc' }, b.description),
    b.items.length > 0 && el('ul', { class: 'sup-items', 'aria-label': 'Items' }, b.items.map((i) => el('li', {},
      el('span', {}, `${i.qty && i.qty !== 1 ? `${i.qty} × ` : ''}${i.name}`),
      el('span', { class: 'meta' }, i.qty && i.qty !== 1 ? `${dollars(i.unitCents)} each · ${dollars(Math.round(i.qty * i.unitCents))}` : dollars(i.unitCents))))));
}

/** Totals as a list: label on the left, amount (and how many) on the right; a job opens its page. */
function totalsCard(title, list, hrefOf = () => null) {
  return list.length > 0 && el('section', { class: 'card mo-list', 'aria-label': title },
    el('div', { class: 'row' }, el('b', {}, title)),
    list.map((t) => {
      const href = hrefOf(t);
      const words = el('span', { class: 'mo-words' }, el('b', {}, t.label), t.count > 1 ? el('small', {}, `${t.count} purchases`) : '');
      const amount = el('span', { class: 'mo-side' }, el('b', {}, dollars(t.cents)));
      return href ? el('a', { class: 'mo-row row-link', href }, words, amount) : el('div', { class: 'mo-row' }, words, amount);
    }));
}

/**
 * A supplier's own page (#/items/supplier/<key>, owner 2026-12-14): its category, what was spent per job and per
 * category, then every purchase. Data: GET /api/items (kept by the data layer, so opening it costs no request).
 */
async function supplierPage(me, key) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const data = await api('GET', '/api/items');
  const x = data.suppliers.find((s) => s.key === key);
  const back = { href: '#/items', label: 'Items' };
  if (!x) return show(header('Supplier', me, back), nav('money'), el('main', { class: 'main narrow' }, el('p', { class: 'empty' }, 'This supplier is not in the list any more.')));
  const jobId = new Map(x.purchases.filter((p) => p.projectId).map((p) => [p.jobName, p.projectId]));
  show(header(x.name, me, back), nav('money'), el('main', { class: 'main narrow' },
    el('section', { class: 'card sup-summary', 'aria-label': x.name },
      el('div', { class: 'row' }, el('b', { class: 'sup-name' }, x.name), el('span', { class: 'spacer' }), el('b', { class: 'sup-total' }, dollars(x.spentCents))),
      el('div', { class: 'row sup-meta' }, supplierCategory(me, data, x, () => supplierPage(me, key)),
        el('span', { class: 'meta' }, [x.receipts > 0 && (x.receipts === 1 ? '1 receipt' : `${x.receipts} receipts`), x.cardCharges > 0 && (x.cardCharges === 1 ? '1 card charge' : `${x.cardCharges} card charges`), x.lastDate && `last ${day(x.lastDate)}`].filter(Boolean).join(' · ')))),
    totalsCard('By job', x.byJob, (t) => (jobId.has(t.label) ? `#/jobs/${jobId.get(t.label)}` : null)),
    x.byCategory.length > 1 && totalsCard('By category', x.byCategory),
    el('h2', { class: 'jc-sec' }, el('span', {}, 'Purchases'), el('span', {}, String(x.purchases.length))),
    x.purchases.map(purchaseCard)));
}

/** An item's own page (#/items/item/<key>): every time it was bought, newest first, with the job and price. */
async function itemPage(me, key) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const data = await api('GET', '/api/items');
  const i = data.items.find((x) => x.key === key);
  const back = { href: '#/items', label: 'Items' };
  if (!i) return show(header('Item', me, back), nav('money'), el('main', { class: 'main narrow' }, el('p', { class: 'empty' }, 'This item is not in the list any more.')));
  show(header(i.name, me, back), nav('money'), el('main', { class: 'main narrow' },
    el('section', { class: 'card sup-summary', 'aria-label': i.name },
      el('div', { class: 'row' }, el('b', { class: 'sup-name' }, i.name), el('span', { class: 'spacer' }), el('b', { class: 'sup-total' }, dollars(i.lastCents))),
      el('div', { class: 'meta' }, `${i.times} purchases · last ${day(i.lastDate)} at ${i.lastSupplier}`)),
    el('section', { class: 'card mo-list', 'aria-label': `When ${i.name} was bought` }, i.purchases.map((b) => el('div', { class: 'mo-row' },
      el('span', { class: 'mo-words' }, el('b', {}, day(b.date)),
        el('small', {}, b.projectId ? el('a', { href: `#/jobs/${b.projectId}` }, b.jobName) : 'No job', ` · ${b.supplier}`, b.qty && b.qty !== 1 ? ` · ${b.qty} × ${dollars(b.unitCents)}` : '')),
      el('span', { class: 'mo-side' }, el('b', {}, dollars(b.unitCents))))))));
}

const FOLDER_FILE_BYTES = 25 * 1024 * 1024;
// Which folder each Files card is filtered to, by card key ('' or missing = all).
const filesView = {};

/** Sends one file as its raw bytes; the folder (or, for a job, `labels=` ids) and name ride in the address. */
async function uploadFile(path, folder, file, labelIds = null) {
  const headers = { accept: 'application/json', 'content-type': 'application/octet-stream' };
  const companyId = localStorage.getItem(COMPANY_KEY);
  if (companyId) headers['x-company-id'] = companyId;
  let res;
  try {
    const where = labelIds ? `labels=${labelIds.map(encodeURIComponent).join(',')}` : `folder=${encodeURIComponent(folder)}`;
    res = await upload(`${path}?${where}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers, body: file });
  } catch {
    throw new ApiError(0, 'offline', 'Tectura could not be reached. Check your connection and try again.');
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message);
  return data;
}

/**
 * @param o { key, title, path, folders: {key: label}, files, canAdd: [folder keys],
 *            canRemove(file), hidden: [folder keys kept from crew], extra: [rows from
 *            elsewhere, e.g. signed documents: { folder, fileName, sub, href }], reload }
 */
function filesCard(o) {
  const canAdd = o.canAdd.length > 0;
  const all = [...o.files, ...(o.extra ?? [])];
  const folder = filesView[o.key] ?? '';
  const shown = folder ? all.filter((f) => f.folder === folder) : all;
  const problem = el('div', {});
  const pill = (which, words) => {
    const n = which ? all.filter((f) => f.folder === which).length : all.length;
    return el('button', { type: 'button', class: 'filter', 'aria-pressed': String(folder === which), onclick: () => { filesView[o.key] = which; o.reload(); } }, words, n > 0 && el('span', { class: 'count' }, String(n)));
  };

  const row = (file) => {
    const words = el('div', { class: 'what' }, el('b', { class: 'wrap' }, file.fileName), el('span', {}, file.sub ?? [o.folders[file.folder], day(file.addedOn), o.hidden.includes(file.folder) ? 'Hidden from crew' : file.addedBy].filter(Boolean).join(' · ')));
    const mark = el('span', { class: `file-icon ${file.mime === 'application/pdf' ? 'pdf' : file.mime?.startsWith('image/') ? 'img' : ''}`.trim() }, icon('file'));
    if (file.href) return el('li', {}, el('a', { class: 'line', href: file.href }, mark, words));
    const open = () => openFile(`/api/files/${file.id}/file`, file.fileName).catch((err) => problem.replaceChildren(notice(err.message, 'error')));
    return el(
      'li',
      {},
      // A file this person may remove slides to the left to uncover its delete button.
      lineSwipe(o.canRemove(file), file.fileName, [el('button', { type: 'button', class: 'file-open', 'aria-label': `Open ${file.fileName}`, onclick: open }, mark, words)], async () => {
        if (!confirm(`Remove "${file.fileName}"?`)) return;
        try {
          await api('DELETE', `/api/files/${file.id}`);
          await o.reload();
        } catch (err) {
          problem.replaceChildren(notice(err.message, 'error'));
        }
      }),
    );
  };

  // Adding is one tap: the plus opens the phone's file chooser and the files go
  // into the folder being looked at (or Site photos, or the first folder allowed, from "All").
  const into = o.canAdd.includes(folder) ? folder : o.canAdd.includes('photos') ? 'photos' : o.canAdd[0];
  const picker = el('input', {
    type: 'file',
    multiple: true,
    hidden: true,
    accept: CLIP_TYPES,
    'aria-label': 'Files',
    onchange: async () => {
      try {
        // One at a time, so a weak phone signal is not asked to carry several photos at once.
        for (const chosen of picker.files) {
          const file = await shrinkPhoto(chosen);
          if (file.size > FOLDER_FILE_BYTES) throw new Error(`${file.name} is over 25 MB.`);
          await uploadFile(o.path, into, file);
        }
        toast(`Saved to ${o.folders[into]}`);
        await o.reload();
      } catch (err) {
        problem.replaceChildren(notice(err.message, 'error'));
      }
    },
  });
  return el(
    'section',
    { class: 'card files-card', 'aria-label': o.title },
    // On a job the tab already says "Files"; elsewhere the card keeps its name.
    !o.bare && el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, o.title), o.chip)),
    problem,
    el('div', { class: 'filters', role: 'group', 'aria-label': 'Folder' }, pill('', 'All'), Object.entries(o.folders).map(([k, label]) => pill(k, label))),
    shown.length > 0 && el('ul', { class: 'lines', 'aria-label': o.title }, shown.map(row)),
    canAdd && el('div', { class: 'quick-add' }, picker, el('button', { type: 'button', class: 'qa-words', onclick: () => picker.click() }, `Add to ${o.folders[into]}`), iconButton('plus', 'Add files', { onclick: () => picker.click() })),
  );
}

// --- Job files with labels ----------------------------------------------------------
// A job's Files tab: a search box with the labels behind its filter icon, each file with its coloured label tags,
// and a sheet to tick a file's labels. Labels are the company's own (Settings > File labels). Reads
// /api/projects/:id/files and /api/file-labels; writes POST /api/projects/:id/files?labels=, PUT /api/files/:id/labels.
// Who sees a file follows its strictest label, decided by the server (src/services/files.js, 0052).

// Per job: the label being shown ('' all) and the search words.
const fileView = {};
// Per job: its linked Dropbox folder read live, by sub-folder ('' the top): null while reading, then the browse answer.
const dropboxLive = {};
// Per job: its locked folders as the server gave them ({ canLock, list, read }).
const folderLocks = {};

/** A small coloured tag. Its colour is set through the style object: the live site allows no style attributes. */
function labelTag(label, attrs = {}) {
  const tag = el(attrs.onclick ? 'button' : 'span', { ...(attrs.onclick ? { type: 'button' } : {}), class: 'ftag', ...attrs }, label.name);
  tag.style.setProperty('--tag', label.color);
  return tag;
}
const labelDot = (label) => { const d = el('span', { class: 'fdot', 'aria-hidden': 'true' }); d.style.setProperty('--tag', label.color); return d; };

/** The sheet that ticks a file's labels (one or more), and adds a new one for Settings people. */
function labelSheet(file, labels, canManage, onSaved) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': `Labels for ${file.fileName}` });
  const chosen = new Set(file.labelIds);
  const list = el('div', { class: 'fl-list' });
  const draw = () => list.replaceChildren(...labels.map((l) => el('label', { class: 'check fl-opt' },
    el('input', { type: 'checkbox', checked: chosen.has(l.id), onchange: (e) => { if (e.target.checked) chosen.add(l.id); else chosen.delete(l.id); } }),
    labelDot(l), el('span', {}, l.name), l.access !== 'job' && el('small', {}, l.access === 'money' ? 'Money only' : 'Office only'))));
  draw();
  const adding = canManage && el('form', { class: 'row fl-new', onsubmit: async (e) => {
    e.preventDefault();
    const name = adding.name.value.trim();
    if (!name) return;
    try {
      const made = await api('POST', '/api/file-labels', { name, color: LABEL_COLORS[labels.length % LABEL_COLORS.length], access: 'job' });
      labels.push(made); chosen.add(made.id); adding.name.value = ''; draw();
    } catch (err) { toast(err.message); }
  } }, el('input', { name: 'name', maxlength: 40, placeholder: 'New label', 'aria-label': 'New label', autocomplete: 'off' }), iconButton('plus', 'Add label', { type: 'submit' }));
  sheet.append(el('div', { class: 'form' },
    el('b', {}, `Labels for “${file.fileName}”`),
    list, adding,
    el('div', { class: 'row' },
      el('button', { type: 'button', class: 'primary', onclick: async () => {
        if (chosen.size === 0) return toast('Choose at least one label.');
        try { await api('PUT', `/api/files/${file.id}/labels`, { labelIds: [...chosen] }); sheet.close(); await onSaved(); } catch (err) { toast(err.message); }
      } }, 'Save'),
      el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel'))));
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

// The tag colours (the same list the server accepts, LABEL_COLORS in src/services/files.js).
const LABEL_COLORS = ['#0b57d0', '#0d652d', '#8a4b00', '#a50e3c', '#5b2d90', '#004a77', '#b3261e', '#444746', '#4285f4', '#188038', '#e37400', '#d01884', '#9334e6', '#12b5cb', '#e8710a', '#5f6368'];
const ACCESS_WORDS = { job: 'Everyone on the job', office: 'Office only', money: 'Money only' };

// Photo previews for the Files grid (owner, 2026-12-12). Each photo has a small preview kept beside it on the server
// (GET/PUT /api/files/:id/thumb, src/services/files.js): about 400 px, WebP where this browser can make one (Safari makes
// JPEG instead), 20-40 KB instead of a 1-2 MB photo, and kept by the browser for 30 days. A photo uploaded before
// previews existed gets one the first time it is shown here, made from the photo and saved for everyone after.
// Shown as data URLs, as the app's policy allows data: images and not blob:. File id -> data URL, for this session.
const thumbCache = new Map();
const thumbWatch = 'IntersectionObserver' in window ? new IntersectionObserver((seen) => {
  for (const s of seen) if (s.isIntersecting) { thumbWatch.unobserve(s.target); s.target.dispatchEvent(new Event('thumb')); }
}, { rootMargin: '300px' }) : null;
const withCompany = () => { const companyId = localStorage.getItem(COMPANY_KEY); return companyId ? { 'x-company-id': companyId } : {}; };
const asDataUrl = (blob) => new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = reject; r.readAsDataURL(blob); });

/** A preview of a photo: at most 400 px on its long side, WebP if this browser can write it, else JPEG. */
async function makeThumb(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, 400 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale); canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const as = (type) => new Promise((resolve) => canvas.toBlob(resolve, type, 0.72));
  const webp = await as('image/webp');
  return webp?.type === 'image/webp' ? webp : as('image/jpeg');
}

/** Saves a photo's preview on the server (kept only if it has none). Failing here only means a slower first view. */
async function saveThumb(fileId, blob) {
  const thumb = await makeThumb(blob);
  await upload(`/api/files/${fileId}/thumb`, { method: 'PUT', headers: { ...withCompany(), 'content-type': 'application/octet-stream' }, body: thumb }).catch(() => {});
  return thumb;
}

/**
 * The photo gallery (owner, 2026-12-16: "make the images into a gallery view"): a tap on a photo in a job's Files
 * opens it full screen; swipe, the arrows or the arrow keys move through every photo the list shows, in its order.
 * Pinch or double tap to zoom (up to 5x) and drag to look around; see the zoom notes inside. The top shows "3 of 24",
 * the bottom the photo's name, day, who added it and its labels; More opens the same Labels / Remove sheet as the
 * grid. Photos are read with the company header (GET /api/files/:id/file) and kept as data: URLs (the page's
 * Content-Security-Policy allows data: images, not blob:); the small preview shows while the full photo loads, and
 * the photos either side are read ahead. Escape, the X or the back gesture's Escape closes it.
 */
const galleryCache = new Map();
async function galleryPhoto(file) {
  if (galleryCache.has(file.id)) return galleryCache.get(file.id);
  // file.src: a photo from somewhere else than job files (an e-mail's attachment); its address is its id.
  const res = await fetch(file.src ?? `/api/files/${file.id}/file`, { headers: withCompany() });
  if (!res.ok) throw new Error('The photo could not be opened.');
  const url = await asDataUrl(await res.blob());
  // A handful of full photos is plenty to swipe back and forth; older ones are let go.
  if (galleryCache.size >= 12) galleryCache.delete(galleryCache.keys().next().value);
  galleryCache.set(file.id, url);
  return url;
}
function openGallery(photos, start, { caption = (f) => f.fileName, onMore = null } = {}) {
  if (!photos.length) return;
  let at = Math.max(0, Math.min(start, photos.length - 1));
  const img = el('img', { class: 'gal-img', alt: '' });
  const stage = el('div', { class: 'gal-stage' }, img);
  const count = el('span', { class: 'gal-count', 'aria-live': 'polite' });
  const words = el('div', { class: 'gal-cap' });
  const step = (by) => { if (photos.length > 1) { at = (at + by + photos.length) % photos.length; draw(); } };
  const prev = iconButton('chevLeft', 'Previous photo', { class: 'gal-nav gal-prev', onclick: () => step(-1) });
  const next = iconButton('chevRight', 'Next photo', { class: 'gal-nav gal-next', onclick: () => step(1) });
  const shut = iconButton('x', 'Close photos', { class: 'gal-btn', onclick: () => box.close() });
  const more = onMore && iconButton('more', 'More for this photo', { class: 'gal-btn', onclick: () => { const f = photos[at]; box.close(); onMore(f); } });
  const box = el('dialog', { class: 'gallery', 'aria-label': 'Photos' },
    el('div', { class: 'gal-top' }, count, el('span', { class: 'spacer' }), more, shut),
    stage, photos.length > 1 && prev, photos.length > 1 && next, words);
  let resetZoom = () => {};
  let shown = 0;
  const draw = async () => {
    const file = photos[at];
    const mine = ++shown;
    resetZoom();
    count.textContent = `${at + 1} of ${photos.length}`;
    words.replaceChildren(caption(file));
    img.alt = file.fileName;
    if (thumbCache.has(file.id)) img.src = thumbCache.get(file.id); else img.removeAttribute('src');
    try {
      const url = await galleryPhoto(file);
      if (mine === shown) img.src = url;
    } catch (err) { if (mine === shown) words.replaceChildren(err.message); }
    // The photos either side, read ahead so a swipe shows them at once.
    for (const by of [1, -1]) if (photos.length > 1) galleryPhoto(photos[(at + by + photos.length) % photos.length]).catch(() => {});
  };
  // Zoom (owner, 2026-12-16: "add pinch to zoom"): the photo is scaled and moved with a CSS transform. Two fingers
  // pinch (the spot between them stays put), one finger moves a zoomed photo around, a double tap (or double click)
  // goes to 2.5x at that spot and back, and a trackpad pinch (ctrl + wheel) or mouse wheel with ctrl zooms too. At
  // normal size a sideways drag moves to the next or previous photo; a short one springs back. The photo is kept
  // from being moved off screen. Scale runs from 1x to 5x.
  let scale = 1; let tx = 0; let ty = 0;
  const MAX = 5;
  const layout = () => {
    const r = stage.getBoundingClientRect();
    return { left: r.left + img.offsetLeft, top: r.top + img.offsetTop, ox: img.offsetLeft, oy: img.offsetTop, w: img.offsetWidth, h: img.offsetHeight, W: r.width, H: r.height };
  };
  const clamp = () => {
    const L = layout();
    const fit = (t, o, size, room) => (size * scale <= room ? (room - size * scale) / 2 - o : Math.min(-o, Math.max(room - size * scale - o, t)));
    tx = fit(tx, L.ox, L.w, L.W);
    ty = fit(ty, L.oy, L.h, L.H);
  };
  const paint = (glide = false) => {
    img.style.transition = glide ? 'transform .18s ease' : 'none';
    img.style.transform = scale === 1 && tx === 0 && ty === 0 ? '' : `translate(${tx}px, ${ty}px) scale(${scale})`;
    stage.classList.toggle('zoom', scale > 1.01);
  };
  // Zoom to `to`, keeping the screen point (x, y) over the same spot of the photo.
  const zoomAt = (to, x, y, glide = false) => {
    const L = layout();
    const next = Math.max(1, Math.min(MAX, to));
    const px = (x - L.left - tx) / scale; const py = (y - L.top - ty) / scale;
    scale = next;
    tx = x - L.left - next * px; ty = y - L.top - next * py;
    if (scale <= 1.01) { scale = 1; tx = 0; ty = 0; } else clamp();
    paint(glide);
  };
  resetZoom = () => { scale = 1; tx = 0; ty = 0; paint(); };
  const fingers = new Map();
  let pinch = null; let from = null; let lastTap = 0; let lastTouch = false; let moved = false;
  const gap = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const mid = () => { const [a, b] = [...fingers.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  stage.addEventListener('pointerdown', (e) => {
    lastTouch = e.pointerType !== 'mouse';
    if (e.button !== 0) return;
    stage.setPointerCapture?.(e.pointerId);
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 2) {
      // A second finger: a pinch begins, and any swipe or move is dropped.
      pinch = { gap: gap(), scale, ...mid() };
      from = null; moved = true;
    } else if (fingers.size === 1) {
      from = { x: e.clientX, y: e.clientY, tx, ty }; moved = false;
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && fingers.size >= 2) {
      const m = mid();
      zoomAt(pinch.scale * (gap() / pinch.gap), m.x, m.y);
      // Two fingers moving together also move the photo.
      if (scale > 1) { tx += m.x - pinch.x; ty += m.y - pinch.y; clamp(); paint(); }
      pinch.x = m.x; pinch.y = m.y;
      return;
    }
    if (!from) return;
    const dx = e.clientX - from.x; const dy = e.clientY - from.y;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) moved = true;
    if (scale > 1) { tx = from.tx + dx; ty = from.ty + dy; clamp(); paint(); }
    else if (Math.abs(dx) > Math.abs(dy)) { img.style.transition = 'none'; img.style.transform = `translateX(${dx}px)`; }
  });
  const lift = (e) => {
    if (!fingers.has(e.pointerId)) return;
    fingers.delete(e.pointerId);
    if (pinch) {
      if (fingers.size < 2) pinch = null;
      // The finger left on the glass carries on moving the photo from where it is.
      if (fingers.size === 1) { const [f] = [...fingers.values()]; from = { x: f.x, y: f.y, tx, ty }; }
      return;
    }
    if (!from || e.type === 'pointercancel') { from = null; if (scale === 1) paint(true); return; }
    const dx = e.clientX - from.x; const dy = e.clientY - from.y;
    from = null;
    if (scale === 1) {
      paint(true);
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return step(dx < 0 ? 1 : -1);
    }
    // A finger's double tap zooms; a mouse uses the double click below (both would undo each other).
    if (e.pointerType !== 'mouse' && !moved) {
      const now = Date.now();
      if (now - lastTap < 320) { lastTap = 0; zoomAt(scale > 1 ? 1 : 2.5, e.clientX, e.clientY, true); } else lastTap = now;
    }
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  stage.addEventListener('dblclick', (e) => { if (!lastTouch) zoomAt(scale > 1 ? 1 : 2.5, e.clientX, e.clientY, true); });
  stage.addEventListener('wheel', (e) => {
    // A trackpad pinch arrives as a wheel event with ctrlKey; a plain wheel scrolls a zoomed photo.
    if (e.ctrlKey) { e.preventDefault(); zoomAt(scale * Math.exp(-e.deltaY / 100), e.clientX, e.clientY); }
    else if (scale > 1) { e.preventDefault(); tx -= e.deltaX; ty -= e.deltaY; clamp(); paint(); }
  }, { passive: false });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  });
  box.addEventListener('close', () => { box.remove(); document.documentElement.classList.remove('gallery-open'); });
  document.body.append(box);
  document.documentElement.classList.add('gallery-open');
  box.showModal();
  shut.focus();
  draw();
}

function fileThumb(file) {
  const box = el('span', { class: 'file-thumb', 'aria-hidden': 'true' });
  const show = (url) => box.replaceChildren(el('img', { src: url, alt: '', decoding: 'async' }));
  if (thumbCache.has(file.id)) { show(thumbCache.get(file.id)); return box; }
  box.append(icon('file'));
  const load = async () => {
    try {
      let res = await fetch(`/api/files/${file.id}/thumb`, { headers: withCompany() });
      let blob;
      if (res.ok) blob = await res.blob();
      else {
        // No preview yet: made once from the photo and saved, so the next person gets the small one.
        res = await fetch(`/api/files/${file.id}/file`, { headers: withCompany() });
        if (!res.ok) return;
        blob = await saveThumb(file.id, await res.blob());
      }
      const url = await asDataUrl(blob);
      thumbCache.set(file.id, url);
      show(url);
    } catch { /* a photo the browser cannot read keeps its file icon */ }
  };
  box.addEventListener('thumb', load, { once: true });
  if (thumbWatch) thumbWatch.observe(box); else load();
  return box;
}

function jobFilesCard(me, job, files, documents, labels, reload) {
  const can = (p) => me.current.permissions.includes(p);
  // dir: the sub-folder of the job's Dropbox folder being looked at ('' the top), as "Permits/Rev 1".
  // picking: the paper airplane's tick mode; picked: the ticked file ids, kept while moving between folders.
  const view = (fileView[job.id] ??= { label: '', q: '', dir: '', picking: false, picked: new Set() });
  view.picked ??= new Set();
  for (const id of [...view.picked]) if (!files.some((f) => f.id === id)) view.picked.delete(id);
  const byId = new Map(labels.map((l) => [l.id, l]));
  // Signed contracts and change orders are already kept by Documents; they are listed here, not copied.
  const contractsLabel = labels.find((l) => l.legacyFolder === 'contracts');
  const extra = (documents ?? []).filter((d) => d.status === 'signed').map((d) => ({ fileName: d.title, labelIds: contractsLabel ? [contractsLabel.id] : [], access: 'money', sub: 'Signed', href: `#/jobs/${job.id}/docs/${d.id}` }));
  // Plan sets live on the Plans tab only (owner, 2026-12-10: "keep plan sets out of Files"): a PDF with the Plans
  // label is left out here. Other files with that label (a photo, say) stay.
  const planLabel = plansLabel(labels);
  const isPlanSet = (f) => planLabel && f.mime === 'application/pdf' && f.labelIds?.includes(planLabel.id);
  // Folders as in Dropbox (owner, 2026-12-22: "can these files be the same way they are in folders in the dropbox?"):
  // a file brought in from the job's linked folder sits in the same sub-folder here (its dropboxPath, minus the job
  // folder). Files added in Tectura, signed documents and Dropbox files from outside the job folder sit at the top.
  const base = (job.dropboxFolder ?? '').toLowerCase();
  const dirOf = (f) => {
    if (!base || !f.dropboxPath || !f.dropboxPath.toLowerCase().startsWith(`${base}/`)) return '';
    const parts = f.dropboxPath.slice(base.length + 1).split('/');
    return parts.slice(0, -1).join('/');
  };
  const all = [...files.filter((f) => !isPlanSet(f)), ...extra].map((f) => ({ ...f, dir: dirOf(f) }));
  // The linked folder read live from Dropbox (owner, 2026-12-22, a Finder screenshot: "showing the folder like this
  // within Files"), so its folders show at once, before every file has come in. People who run jobs only: the listing
  // goes through GET /api/dropbox/browse. A Dropbox file not yet in Tectura is listed too; a tap brings it in
  // (POST /api/projects/:id/dropbox/import) and opens it. Kept per job and folder for this visit.
  const live = (dropboxLive[job.id] ??= new Map());
  const liveRead = (dir) => {
    if (!job.dropboxFolder || !can('projects.edit') || live.has(dir)) return;
    live.set(dir, null);
    api('GET', `/api/dropbox/browse?path=${encodeURIComponent(dir ? `${job.dropboxFolder}/${dir}` : job.dropboxFolder)}`)
      .then((out) => { live.set(dir, out); draw(); }, () => live.set(dir, { folders: [], files: [] }));
  };
  // Locked folders (0082): read once per visit; owner and office get canLock and the list, everyone else nothing (the
  // server leaves locked folders and files out for them). A lock covers its sub-folders.
  const locks = (folderLocks[job.id] ??= { canLock: false, list: [], read: false });
  if (!locks.read && job.dropboxFolder) {
    locks.read = true;
    api('GET', `/api/projects/${job.id}/folder-locks`, undefined, { fresh: true }).then((out) => { locks.canLock = out.canLock; locks.list = out.locks; draw(); }, () => {});
  }
  const lockOf = (path) => { const k = path.toLowerCase(); return locks.list.find((l) => k === l || k.startsWith(`${l}/`)); };
  const toggleLock = async (path) => {
    try {
      const out = await api('PUT', `/api/projects/${job.id}/folder-locks`, { folder: path, locked: !locks.list.includes(path.toLowerCase()) });
      locks.list = out.locks;
      toast(locks.list.includes(path.toLowerCase()) ? `${path.split('/').pop()} locked: owners and office only` : `${path.split('/').pop()} unlocked`);
      draw();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
  };
  const known = new Set(files.map((f) => (f.dropboxPath ?? '').toLowerCase()).filter(Boolean));
  const bringIn = async (d) => {
    try {
      toast(`Bringing in ${d.name}…`);
      const out = await api('POST', `/api/projects/${job.id}/dropbox/import`, { files: [{ id: d.id, name: d.name, path: d.path }], labelIds: [] });
      if (!out.added && out.skipped?.[0]) return toast(`${d.name}: ${out.skipped[0].why}`);
      const fresh = await api('GET', `/api/projects/${job.id}/files`, undefined, { fresh: true });
      const made = fresh.find((f) => (f.dropboxPath ?? '').toLowerCase() === d.path.toLowerCase());
      if (made) openFile(`/api/files/${made.id}/file`, made.fileName).catch(() => {});
      await reload();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
  };
  const waitingRow = (d) => el('li', {}, el('button', { type: 'button', class: 'line fl-folder', onclick: () => (d.addable ? bringIn(d) : toast(`${d.name} is not a PDF, photo, Excel, Word or CSV file under 25 MB.`)) },
    el('span', { class: 'file-icon' }, icon('file')),
    el('div', { class: 'what' }, el('b', { class: 'wrap' }, d.name), el('span', {}, d.addable ? 'In Dropbox · tap to bring in' : 'In Dropbox only'))));
  const problem = el('div', {});
  const list = el('ul', { class: 'fl-days', 'aria-label': 'Files' });
  // Who may relabel: people who run jobs; money files need money rights too (the server checks again).
  const mayRelabel = (f) => !f.href && can('projects.edit') && (f.access !== 'money' || can('financials.edit'));
  const mayRemove = (f) => (f.access === 'money' ? can('financials.edit') : can('projects.edit'));
  const count = (id) => all.filter((f) => f.labelIds.includes(id)).length;

  // Tick mode: a tap ticks a file instead of opening it. Signed documents (links to Documents) cannot be ticked.
  const pickable = (f) => Boolean(f.id && !f.href);
  const tickBox = (file) => el('span', { class: `fl-tick${view.picked.has(file.id) ? ' on' : ''}`, 'aria-hidden': 'true' }, view.picked.has(file.id) && icon('check'));
  const togglePick = (file) => { if (view.picked.has(file.id)) view.picked.delete(file.id); else view.picked.add(file.id); draw(); };
  const row = (file) => {
    if (view.picking && pickable(file)) {
      return el('li', {}, el('button', { type: 'button', class: 'line fl-folder fl-pick', 'aria-pressed': String(view.picked.has(file.id)), onclick: () => togglePick(file) },
        tickBox(file),
        el('span', { class: `file-icon ${file.mime === 'application/pdf' ? 'pdf' : file.mime?.startsWith('image/') ? 'img' : ''}`.trim() }, icon('file')),
        el('div', { class: 'what' }, el('b', { class: 'wrap' }, file.fileName), el('span', {}, [file.addedOn && day(file.addedOn), file.addedBy].filter(Boolean).join(' · ')))));
    }
    const tags = file.labelIds.map((id) => byId.get(id)).filter(Boolean);
    const relabel = mayRelabel(file) ? () => labelSheet(file, labels, can('settings.manage'), reload) : null;
    const meta = el('span', { class: 'fl-meta' },
      tags.map((l) => labelTag(l, relabel ? { onclick: (e) => { e.stopPropagation(); relabel(); }, 'aria-label': `${l.name}: change the labels of ${file.fileName}` } : {})),
      relabel && tags.length === 0 && el('button', { type: 'button', class: 'ftag none', onclick: (e) => { e.stopPropagation(); relabel(); } }, 'Add label'),
      el('span', {}, [file.sub, file.addedOn && day(file.addedOn), file.access && file.access !== 'job' ? 'Hidden from crew' : file.addedBy].filter(Boolean).join(' · ')));
    const words = el('div', { class: 'what' }, el('b', { class: 'wrap' }, file.fileName), meta);
    const mark = el('span', { class: `file-icon ${file.mime === 'application/pdf' || file.href ? 'pdf' : file.mime?.startsWith('image/') ? 'img' : ''}`.trim() }, icon('file'));
    if (file.href) return el('li', {}, el('a', { class: 'line', href: file.href }, mark, words));
    const open = () => openFile(`/api/files/${file.id}/file`, file.fileName).catch((err) => problem.replaceChildren(notice(err.message, 'error')));
    return el('li', {}, lineSwipe(mayRemove(file), file.fileName, [el('div', { class: 'file-open', role: 'button', tabindex: '0', 'aria-label': `Open ${file.fileName}`, onclick: (e) => { if (!e.target.closest('.ftag')) open(); }, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) open(); } }, mark, words)], async () => {
      if (!confirm(`Remove "${file.fileName}"?`)) return;
      try { await api('DELETE', `/api/files/${file.id}`); await reload(); } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
    }));
  };

  // A photo is a square in the grid (owner, 2026-12-12: "like this, but separated by the dates they were loaded"):
  // a tap opens the photo; the corner button offers its labels and removing it, so nothing the rows allow is lost.
  const isPhoto = (f) => !f.href && f.id && f.mime?.startsWith('image/');
  // A photo's Labels / Remove sheet: from the grid's corner button and from the gallery's More.
  const photoSheet = (file) => {
      const tags = file.labelIds.map((id) => byId.get(id)).filter(Boolean);
      const sheet = el('dialog', { class: 'who-sheet', 'aria-label': file.fileName });
      const pickAndClose = (fn) => () => { sheet.close(); fn(); };
      sheet.append(el('div', { class: 'form' },
        el('b', { class: 'wrap' }, file.fileName),
        el('small', { class: 'meta' }, [tags.map((l) => l.name).join(', '), file.addedBy].filter(Boolean).join(' · ')),
        mayRelabel(file) && el('button', { type: 'button', onclick: pickAndClose(() => labelSheet(file, labels, can('settings.manage'), reload)) }, 'Labels'),
        mayRemove(file) && el('button', { type: 'button', class: 'danger', onclick: pickAndClose(async () => {
          if (!confirm(`Remove "${file.fileName}"?`)) return;
          try { await api('DELETE', `/api/files/${file.id}`); await reload(); } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
        }) }, 'Remove'),
        el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
      sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
      sheet.addEventListener('close', () => sheet.remove());
      document.body.append(sheet);
      sheet.showModal();
  };
  // The gallery's words under a photo: its name, the day, who added it and its labels.
  const photoWords = (file) => el('span', {},
    el('b', {}, file.fileName),
    el('small', {}, [file.addedOn && fullDay(file.addedOn), file.addedBy, file.labelIds.map((id) => byId.get(id)?.name).filter(Boolean).join(', ')].filter(Boolean).join(' · ')));
  // photos: every photo the list shows, in its order, so the gallery moves through them all.
  const tile = (file, photos) => {
    const more = (mayRelabel(file) || mayRemove(file)) && iconButton('more', `More for ${file.fileName}`, { class: 'ph-more', onclick: (e) => { e.stopPropagation(); photoSheet(file); } });
    const open = () => openGallery(photos, photos.indexOf(file), { caption: photoWords, onMore: (mayRelabel(file) || mayRemove(file)) ? photoSheet : null });
    if (view.picking) {
      return el('li', { class: `ph-tile${view.picked.has(file.id) ? ' picked' : ''}` },
        el('button', { type: 'button', class: 'ph-open', 'aria-pressed': String(view.picked.has(file.id)), 'aria-label': `Tick ${file.fileName}`, onclick: () => togglePick(file) }, fileThumb(file)),
        tickBox(file));
    }
    return el('li', { class: 'ph-tile' },
      el('button', { type: 'button', class: 'ph-open', 'aria-label': `Open ${file.fileName}`, onclick: open }, fileThumb(file)),
      more);
  };
  // Files are grouped by the day they were added (Pacific day), newest first: that day's photos as a grid, then its other files.
  const groups = (shown) => {
    const byDay = new Map();
    for (const f of shown) { const k = f.addedOn ?? ''; if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(f); }
    const days = [...byDay.entries()].sort((x, y) => y[0].localeCompare(x[0]));
    const photos = days.flatMap(([, list]) => list.filter(isPhoto));
    return days.map(([d, list]) => el('li', { class: 'fl-day' },
      el('small', { class: 'jc-lab' }, d ? fullDay(d) : 'Signed documents'),
      list.some(isPhoto) && el('ul', { class: 'ph-grid', 'aria-label': `Photos ${d ? fullDay(d) : ''}`.trim() }, list.filter(isPhoto).map((f) => tile(f, photos))),
      list.some((f) => !isPhoto(f)) && el('ul', { class: 'lines' }, list.filter((f) => !isPhoto(f)).map(row))));
  };

  // A folder row opens that folder in this list; the path above it goes back up. Each shows how many files it holds,
  // sub-folders included.
  const folderRow = (path) => {
    const n = all.filter((f) => f.dir === path || f.dir.startsWith(`${path}/`)).length;
    const lock = lockOf(path);
    const own = lock === path.toLowerCase();
    return el('li', { class: 'fl-frow' },
      el('button', { type: 'button', class: 'line fl-folder', onclick: () => { view.dir = path; draw(); } },
        el('span', { class: 'file-icon folder' }, icon('folder')),
        el('div', { class: 'what' }, el('b', { class: 'wrap' }, path.split('/').pop(), lock && el('span', { class: 'fl-office' }, icon('lock'), 'Office only')), el('span', {}, `${n} ${n === 1 ? 'file' : 'files'}`))),
      // Inside a locked folder the lock belongs to the folder above, so only that one has the button.
      locks.canLock && (own || !lock) && iconButton(own ? 'lock' : 'unlock', own ? `Unlock ${path.split('/').pop()}` : `Lock ${path.split('/').pop()}: owners and office only`, { class: own ? 'fl-lock on' : 'fl-lock', 'aria-pressed': String(own), onclick: () => toggleLock(path) }));
  };
  const crumbs = () => {
    const parts = view.dir.split('/');
    return el('nav', { class: 'fl-crumbs', 'aria-label': 'Folder' },
      el('button', { type: 'button', class: 'link', onclick: () => { view.dir = ''; draw(); } }, 'All folders'),
      ...parts.flatMap((name, i) => [el('span', { 'aria-hidden': 'true' }, '/'), i === parts.length - 1
        ? el('b', { 'aria-current': 'page' }, name)
        : el('button', { type: 'button', class: 'link', onclick: () => { view.dir = parts.slice(0, i + 1).join('/'); draw(); } }, name)]));
  };
  const search = el('input', { type: 'search', 'aria-label': 'Search files', value: view.q, oninput: () => { view.q = search.value; draw(); } });
  // The paper airplane (owner, 2026-12-22): ticks files to e-mail them or move them into a folder. People who run jobs.
  const plane = can('projects.edit') && iconButton('send', 'Tick files to send or move', { class: 'files-send', 'aria-pressed': String(view.picking), onclick: () => { view.picking = !view.picking; if (!view.picking) view.picked.clear(); draw(); } });
  const slot = el('span', { class: 'filter-slot' });
  const draw = () => {
    drawBar();
    plane?.setAttribute('aria-pressed', String(view.picking));
    if (view.label && !byId.has(view.label)) view.label = '';
    const q = view.q.trim().toLowerCase();
    const inLabel = view.label ? all.filter((f) => f.labelIds.includes(view.label)) : all;
    const shown = q ? inLabel.filter((f) => [f.fileName, ...f.labelIds.map((id) => byId.get(id)?.name ?? '')].some((v) => v.toLowerCase().includes(q))) : inLabel;
    search.placeholder = view.label ? `Search ${byId.get(view.label).name} · ${inLabel.length}` : `Search files · ${all.length}`;
    // Every label with its count behind the filter icon; Settings people also get "Edit labels".
    slot.replaceChildren(filterIcon('Filter by label', [['', `All (${all.length})`], ...labels.map((l) => [l.id, `${l.name} (${count(l.id)})`]), ...(can('settings.manage') ? [['__edit', 'Edit labels…']] : [])], view.label, (v) => { if (v === '__edit') return go('#/settings/file-labels'); view.label = v; draw(); }));
    // Searching or filtering by label looks through every folder at once; otherwise the list shows one folder.
    const browsing = !q && !view.label && (Boolean(job.dropboxFolder && can('projects.edit')) || all.some((f) => f.dir));
    if (!browsing) {
      list.replaceChildren(...(shown.length ? groups(shown) : [el('li', { class: 'meta' }, q ? 'No files match.' : 'No files yet.')]));
      return;
    }
    liveRead(view.dir);
    const now = live.get(view.dir);
    const depth = view.dir ? view.dir.split('/').length : 0;
    const inside = (f) => (view.dir ? f.dir.startsWith(`${view.dir}/`) : f.dir !== '');
    const fromDropbox = (now?.folders ?? []).map((d) => (view.dir ? `${view.dir}/${d.name}` : d.name));
    const subs = [...new Set([...all.filter(inside).map((f) => f.dir.split('/').slice(0, depth + 1).join('/')), ...fromDropbox])].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
    const here = all.filter((f) => f.dir === view.dir);
    const waiting = (now?.files ?? []).filter((d) => !known.has(d.path.toLowerCase()));
    list.replaceChildren(...[
      view.dir && el('li', {}, crumbs()),
      subs.length > 0 && el('li', {}, el('ul', { class: 'lines', 'aria-label': 'Folders' }, subs.map(folderRow))),
      // Files at the top that are not in any folder yet (added in Tectura): Move to folder files them.
      !view.dir && here.length > 0 && job.dropboxFolder && subs.length > 0 && el('li', {}, el('small', { class: 'jc-lab fl-loose' }, `Not in a folder · ${here.length}`)),
      ...groups(here),
      waiting.length > 0 && el('li', { class: 'fl-day' }, el('small', { class: 'jc-lab' }, 'In Dropbox, not brought in yet'), el('ul', { class: 'lines' }, waiting.map(waitingRow))),
      !subs.length && !here.length && !waiting.length && el('li', { class: 'meta' }, now === null ? 'Reading Dropbox…' : 'This folder is empty.'),
    ].filter(Boolean));
  };
  // The bar under a ticking list: how many are ticked, Move to folder and Send (drawn with the list).
  const bar = el('div', { class: 'fl-bar', hidden: true, role: 'region', 'aria-label': 'Ticked files' });
  const pickedFiles = () => files.filter((f) => view.picked.has(f.id));
  const stopPicking = () => { view.picking = false; view.picked.clear(); draw(); };
  const drawBar = () => {
    bar.hidden = !view.picking;
    if (!view.picking) return bar.replaceChildren();
    const n = view.picked.size;
    bar.replaceChildren(
      iconButton('x', 'Stop ticking files', { class: 'fl-bar-x', onclick: stopPicking }),
      el('span', { class: 'fl-bar-n', 'aria-live': 'polite' }, n ? `${n} selected` : 'Tick files to send or move'),
      job.dropboxFolder && el('button', { type: 'button', class: 'fl-bar-move', disabled: n === 0, onclick: moveSheet }, 'Move to folder'),
      el('button', { type: 'button', class: 'primary fl-bar-send', disabled: n === 0, onclick: sendPicked }, 'Send', icon('send')),
    );
  };
  // Send: the same Send box as Internal documents, with every ticked file attached (15 MB in all at most).
  const sendPicked = () => {
    const chosen = pickedFiles();
    const bytes = chosen.reduce((t, f) => t + Number(f.sizeBytes ?? 0), 0);
    if (bytes > 15 * 1024 * 1024) return toast('These files are over 15 MB together, more than an e-mail can carry. Untick some.');
    mailSheet({
      title: chosen.length === 1 ? `Send ${chosen[0].fileName}` : `Send ${chosen.length} files`,
      recipients: '/api/recipients',
      placeholder: `Please find ${chosen.length === 1 ? chosen[0].fileName : `${chosen.length} files`} for ${job.name}.`,
      about: el('div', { class: 'fl-sendlist' }, el('ul', {}, chosen.map((f) => el('li', { class: 'wrap' }, f.fileName))),
        el('p', { class: 'meta' }, `${sizeLabel(bytes)} in all, attached. Each person gets their own e-mail, sent from your Gmail.`)),
      send: (to, note) => api('POST', `/api/projects/${job.id}/files/send`, { fileIds: chosen.map((f) => f.id), to, note }),
      onSent: stopPicking,
    });
  };
  // Move to folder: every folder of the job's Dropbox folder seen so far (opened ones and those holding files), and
  // the top of the job folder. A tap moves the ticked files there.
  const moveSheet = () => {
    const paths = new Set();
    for (const f of all) { const parts = f.dir ? f.dir.split('/') : []; parts.forEach((_, i) => paths.add(parts.slice(0, i + 1).join('/'))); }
    for (const [dir, out] of live) for (const d of out?.folders ?? []) paths.add(dir ? `${dir}/${d.name}` : d.name);
    const sorted = [...paths].sort((x, y) => x.localeCompare(y, undefined, { numeric: true }));
    const sheet = el('dialog', { class: 'who-sheet', 'aria-label': 'Move to folder' });
    const go = async (path) => {
      sheet.close();
      try {
        const out = await api('POST', `/api/projects/${job.id}/files/move`, { fileIds: [...view.picked], folder: path });
        toast(`${out.moved} ${out.moved === 1 ? 'file' : 'files'} moved to ${path ? path.split('/').pop() : 'the job folder'}`);
        view.picking = false; view.picked.clear(); view.dir = path;
        live.delete(path);
        await reload();
      } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
    };
    sheet.append(el('div', { class: 'form' },
      el('b', {}, `Move ${view.picked.size} ${view.picked.size === 1 ? 'file' : 'files'} to`),
      el('ul', { class: 'lines fl-moveto' },
        el('li', {}, el('button', { type: 'button', class: 'line fl-folder', onclick: () => go('') }, el('span', { class: 'file-icon folder' }, icon('folder')), el('div', { class: 'what' }, el('b', {}, 'Top of the job folder')))),
        sorted.map((path) => el('li', {}, el('button', { type: 'button', class: 'line fl-folder', onclick: () => go(path) },
          el('span', { class: 'file-icon folder' }, icon('folder')),
          el('div', { class: 'what' }, el('b', { class: 'wrap' }, path.split('/').pop(), lockOf(path) && el('span', { class: 'fl-office' }, icon('lock'), 'Office only')), path.includes('/') && el('span', {}, path.split('/').slice(0, -1).join(' / '))))))),
      el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    sheet.showModal();
  };
  draw();

  // Adding: the plus opens the file chooser. New files get the label being shown, if this person may add with it;
  // otherwise Site photos (or the first label everyone on the job sees), which crew may always use.
  const allowed = (l) => (l.access === 'job' ? true : l.access === 'office' ? can('projects.edit') : can('financials.edit'));
  const into = () => (view.label && allowed(byId.get(view.label)) ? byId.get(view.label) : labels.find((l) => l.legacyFolder === 'photos' && allowed(l)) ?? labels.find(allowed));
  const picker = el('input', { type: 'file', multiple: true, hidden: true, accept: CLIP_TYPES, 'aria-label': 'Files', onchange: async () => {
    const label = into();
    if (!label) return;
    try {
      for (const chosen of picker.files) {
        const file = await shrinkPhoto(chosen);
        if (file.size > FOLDER_FILE_BYTES) throw new Error(`${file.name} is over 25 MB.`);
        const saved = await uploadFile(`/api/projects/${job.id}/files`, null, file, [label.id]);
        // The preview is made from the photo already in hand, so the grid never has to download the full photo.
        if (saved?.id && file.type.startsWith('image/')) await saveThumb(saved.id, file).catch(() => {});
      }
      // A PDF saved with the Plans label goes to the Plans tab, so say where it went.
      toast(planLabel && label.id === planLabel.id && [...picker.files].some((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name)) ? 'Saved to the Plans tab' : `Saved as ${label.name}`);
      await reload();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
  } });
  // Dropbox (owner, 2026-12-14): the job's Dropbox folder, or the way to link one and bring files in; a tap opens the
  // job's Dropbox page. Shown where the company has Dropbox connected, to people who run jobs.
  const dropboxLine = el('div', { class: 'dbx-line', hidden: true });
  if (can('projects.edit')) {
    api('GET', '/api/dropbox/linked').then((linked) => {
      if (!linked.connected) return;
      dropboxLine.hidden = false;
      // replaceChildren writes a null as the word "null" (el() skips them, replaceChildren does not), so the refresh
      // button is left out by filter when the job has no folder.
      dropboxLine.replaceChildren(...[
        el('a', { class: 'row-link dbx-open', href: `#/jobs/${job.id}/dropbox` }, el('span', { class: 'mo-words' }, el('b', {}, 'Dropbox'), el('small', {}, job.dropboxFolder || 'Link a folder or add files from Dropbox'))),
        job.dropboxFolder && iconButton('refresh', 'Bring in new files from Dropbox', { onclick: async (e) => {
          const button = e.currentTarget;
          button.disabled = true;
          try {
            const out = await api('POST', `/api/projects/${job.id}/dropbox/sync`);
            toast(out.added ? `${out.added} ${out.added === 1 ? 'file' : 'files'} brought in from Dropbox` : 'Nothing new in Dropbox');
            if (out.added) await reload();
          } catch (err) { problem.replaceChildren(notice(err.message, 'error')); } finally { button.disabled = false; }
        } }),
      ].filter(Boolean));
    }, () => {});
  }
  // The plus sits beside the filter at the top (owner, 2026-12-12), so adding photos never means scrolling past the list.
  return el('section', { class: 'card files-card', 'aria-label': 'Files' },
    el('div', { class: 'search-wrap' }, search, plane, into() && picker, into() && iconButton('plus', 'Add files', { class: 'files-add', onclick: () => picker.click() }), slot),
    dropboxLine,
    problem,
    list,
    bar);
}

/**
 * A job's Dropbox page (#/jobs/<id>/dropbox, owner 2026-12-14: "Bring files in, Link a job folder, Use my folder
 * names"). Browse the company Dropbox (GET /api/dropbox/browse), tick files and add them to the job with a label
 * (POST /api/projects/:id/dropbox/import), or make the folder being shown the job's own folder (PUT
 * /api/projects/:id/dropbox-folder): what is in it comes in sorted by sub-folder, later additions come in daily or on
 * Sync, and the job's new files go into it under their label's name (src/services/dropbox.js). People who run jobs only.
 */
const dropboxView = {};
async function jobDropboxPage(me, id) {
  const can = (p) => me.current.permissions.includes(p);
  if (!can('projects.edit')) return go(`#/jobs/${id}`);
  const job = await api('GET', `/api/projects/${id}`);
  const back = { href: `#/jobs/${id}`, label: job.name };
  pageTab[`job:${id}`] = 'files';
  const view = (dropboxView[id] ??= { path: job.dropboxFolder ?? '', chosen: new Map() });
  const redraw = () => jobDropboxPage(me, id);
  const problem = el('div', {});
  let at;
  let labels = [];
  try {
    [at, labels] = await Promise.all([api('GET', `/api/dropbox/browse?path=${encodeURIComponent(view.path)}`), api('GET', '/api/file-labels')]);
  } catch (err) {
    if (err.code === 'dropbox_not_found' && view.path) { view.path = ''; return redraw(); }
    return show(header('Dropbox', me, back), nav('jobs'), el('main', { class: 'main narrow' }, notice(err.message, 'error')));
  }
  const goTo = (path) => { view.path = path; view.chosen.clear(); redraw(); };
  const allowed = (l) => (l.access === 'job' ? true : l.access === 'office' ? can('projects.edit') : can('financials.edit'));
  const usable = labels.filter(allowed);
  // The label new files get: the sub-folder's own name when it matches one (Plans, Permits...), else Other or the first.
  const here = at.path.split('/').at(-1)?.toLowerCase() ?? '';
  const guess = usable.find((l) => l.name.toLowerCase() === here) ?? usable.find((l) => l.legacyFolder === 'other') ?? usable[0];
  const label = el('select', { 'aria-label': 'Label for the files' }, usable.map((l) => el('option', { value: l.id, selected: l === guess }, l.name)));
  const count = () => view.chosen.size;
  const addButton = el('button', { type: 'button', class: 'primary', disabled: count() === 0, onclick: async () => {
    addButton.disabled = true;
    try {
      const out = await api('POST', `/api/projects/${id}/dropbox/import`, { files: [...view.chosen.values()], labelIds: [label.value] });
      view.chosen.clear();
      toast(`${out.added} ${out.added === 1 ? 'file' : 'files'} added to ${job.name}${out.skipped.length ? ` · ${out.skipped.length} skipped` : ''}`);
      if (out.skipped.length) problem.replaceChildren(notice(out.skipped.map((s) => `${s.name}: ${s.why}`).join(' · ')));
      await redraw();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); addButton.disabled = false; }
  } }, count() ? `Add ${count()} ${count() === 1 ? 'file' : 'files'}` : 'Add files');
  const link = async (path) => {
    try {
      const out = await api('PUT', `/api/projects/${id}/dropbox-folder`, { path });
      toast(path ? `Linked · ${out.added} ${out.added === 1 ? 'file' : 'files'} brought in` : 'Dropbox folder unlinked');
      await redraw();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
  };
  // Where we are: Dropbox › Jobs › UPS 8157, each part a way back up.
  const parts = at.path ? at.path.split('/').slice(1) : [];
  const crumbs = el('nav', { class: 'dbx-crumbs', 'aria-label': 'Dropbox folders' },
    el('button', { type: 'button', class: 'link', onclick: () => goTo('') }, 'Dropbox'),
    parts.flatMap((p, i) => [el('span', { class: 'meta', 'aria-hidden': 'true' }, '/'), i === parts.length - 1 ? el('b', {}, p) : el('button', { type: 'button', class: 'link', onclick: () => goTo(`/${parts.slice(0, i + 1).join('/')}`) }, p)]));
  const linkedHere = job.dropboxFolder && job.dropboxFolder.toLowerCase() === at.path.toLowerCase();
  const folderCard = el('section', { class: 'card dbx-job', 'aria-label': 'This job\'s Dropbox folder' },
    el('div', { class: 'dbx-head' }, el('span', { class: 'mo-words' }, el('b', {}, 'Job folder'), el('small', {}, job.dropboxFolder || 'Not linked yet')),
      job.dropboxFolder && el('button', { type: 'button', class: 'link', onclick: () => { if (confirm('Unlink this Dropbox folder from the job? Files already in either place stay.')) link(''); } }, 'Unlink')),
    at.path && !linkedHere && el('button', { type: 'button', onclick: () => { if (confirm(`Use ${at.path} as this job's folder? Its files come into the job, and the job's new files go there.`)) link(at.path); } }, `Use ${parts.at(-1)} for this job`));
  const rows = [
    ...at.folders.map((f) => el('button', { type: 'button', class: 'mo-row row-link dbx-row', onclick: () => goTo(f.path) }, el('span', { class: 'mo-words' }, el('b', {}, f.name), el('small', {}, 'Folder')))),
    ...at.files.map((f) => {
      const box = el('input', { type: 'checkbox', disabled: !f.addable, checked: view.chosen.has(f.id), 'aria-label': `Choose ${f.name}`, onchange: (e) => {
        if (e.target.checked) view.chosen.set(f.id, { id: f.id, name: f.name, path: f.path }); else view.chosen.delete(f.id);
        addButton.disabled = count() === 0;
        addButton.textContent = count() ? `Add ${count()} ${count() === 1 ? 'file' : 'files'}` : 'Add files';
      } });
      return el('label', { class: `mo-row dbx-row${f.addable ? '' : ' off'}` }, box, el('span', { class: 'mo-words' }, el('b', {}, f.name), el('small', {}, f.addable ? `${Math.max(1, Math.round(f.size / 1024))} KB` : 'Not a PDF, photo, Excel, Word or CSV file, or over 25 MB')));
    }),
  ];
  show(header('Dropbox', me, back), nav('jobs'), el('main', { class: 'main narrow' },
    folderCard,
    problem,
    crumbs,
    at.files.some((f) => f.addable) && el('div', { class: 'dbx-add' }, el('label', {}, 'Label', label), addButton),
    el('section', { class: 'card mo-list', 'aria-label': at.path || 'Dropbox' }, rows.length ? rows : el('p', { class: 'empty' }, 'This folder is empty.'))));
}

/**
 * Settings > File labels: the company's labels, each with its tag, who sees files with it, rename, a colour
 * from the palette and delete; and New label. POST/PATCH/DELETE /api/file-labels. Deleting a label takes it
 * off every file but never makes a file easier to see.
 */
// --- Price book -----------------------------------------------------------------
// Settings > Price book: the unit costs and assemblies estimate lines are priced from, and the markup rules (job
// site material & labor per square foot, overhead & profit), each with a minimum. Reads GET /api/price-items;
// changes with POST/PUT/DELETE /api/price-items and PUT /api/estimate-rules (src/services/price-book.js). Money:
// people with financials.view see it, financials.edit change it (the server checks again).
const priceView = { q: '', cat: '' };

async function priceBookScreen(me) {
  const can = (p) => me.current.permissions.includes(p);
  if (!can('financials.view')) return go('#/settings');
  const data = await loadPriceBook(true);
  const mayEdit = can('financials.edit');
  const again = () => priceBookScreen(me);
  const cats = [...new Set(data.items.map((i) => i.category || 'Other'))];
  const list = el('ul', { class: 'lines pb-list', 'aria-label': 'Price book' });
  const search = el('input', { type: 'search', 'aria-label': 'Search price book', value: priceView.q, oninput: () => { priceView.q = search.value; draw(); } });
  const slot = el('span', { class: 'filter-slot' });
  const row = (i) => {
    const words = el('div', { class: 'what' }, el('b', {}, i.name), el('span', { class: 'fl-meta' }, el('span', { class: 'chip' }, i.category || 'Other'), i.assembly && el('span', { class: 'chip sub' }, 'Assembly'), el('span', {}, i.usedOn ? `used on ${i.usedOn} job${i.usedOn === 1 ? '' : 's'}` : 'not used yet')));
    const price = el('span', { class: 'amount' }, `${dollars(i.unitCostCents)}${i.unit === 'ls' ? '' : ` / ${i.unit}`}`);
    return el('li', {}, mayEdit ? el('button', { type: 'button', class: 'line as-row', onclick: () => priceItemSheet(i, cats, again) }, words, price) : el('div', { class: 'line' }, words, price));
  };
  const draw = () => {
    const q = priceView.q.trim().toLowerCase();
    const inCat = priceView.cat ? data.items.filter((i) => (i.category || 'Other') === priceView.cat) : data.items;
    const shown = q ? inCat.filter((i) => `${i.name} ${i.category}`.toLowerCase().includes(q)) : inCat;
    search.placeholder = `Search ${priceView.cat || 'price book'} · ${inCat.length}`;
    slot.replaceChildren(filterIcon('Filter by category', [['', `All (${data.items.length})`], ...cats.map((c) => [c, `${c} (${data.items.filter((i) => (i.category || 'Other') === c).length})`])], priceView.cat, (v) => { priceView.cat = v; draw(); }));
    list.replaceChildren(...(shown.length ? shown.map(row) : [el('li', { class: 'meta' }, 'No items match.')]));
  };
  draw();

  // The markup rules, saved as each box changes. Percent and dollars on screen; basis points and cents on the wire.
  const r = data.rules;
  const rules = el('form', { class: 'pb-rules', onsubmit: (ev) => ev.preventDefault() });
  const box = (name, value, label, suffix) => el('label', {}, el('span', {}, label), el('input', { name, inputmode: 'decimal', value, 'aria-label': label, disabled: !mayEdit, onchange: () => saveRules() }), suffix && el('small', {}, suffix));
  rules.append(
    el('div', { class: 'pb-rule' }, el('b', {}, 'Job site material & labor'), box('jsml', (r.jsmlCentsPerSf / 100).toFixed(2), 'Per square foot', '/ SF'), box('jsmlMin', String(r.jsmlMinCents / 100), 'Minimum', 'min')),
    el('div', { class: 'pb-rule' }, el('b', {}, 'Overhead & profit'), box('ohp', String(r.ohpBp / 100), 'Percent', '%'), box('ohpMin', String(r.ohpMinCents / 100), 'Minimum', 'min')),
    // The exclusions every proposal lists, one per line.
    el('label', { class: 'pb-excl' }, el('b', {}, 'Exclusions on every proposal'), el('textarea', { name: 'exclusions', rows: 6, maxlength: 2000, 'aria-label': 'Exclusions on every proposal', disabled: !mayEdit, onchange: () => saveRules() }, r.exclusions)),
  );
  const saveRules = async () => {
    const pct = Number(rules.ohp.value.replace(/[%\s]/g, ''));
    const body = { jsmlCentsPerSf: parseDollars(rules.jsml.value), jsmlMinCents: parseDollars(rules.jsmlMin.value), ohpBp: Math.round(pct * 100), ohpMinCents: parseDollars(rules.ohpMin.value), exclusions: rules.exclusions.value };
    if ([body.jsmlCentsPerSf, body.jsmlMinCents, body.ohpMinCents].some((v) => v == null) || !Number.isFinite(pct)) return toast('Enter each rule as a number.');
    try { await api('PUT', '/api/estimate-rules', body); priceBookCache = null; toast('Saved'); } catch (err) { toast(err.message); }
  };

  show(
    header('Price book', me, { href: '#/settings', label: 'Settings' }),
    nav('settings'),
    el('main', { class: 'main' },
      el('section', { class: 'card', 'aria-label': 'Items' },
        el('div', { class: 'search-wrap' }, search, slot),
        list,
        mayEdit && el('div', { class: 'quick-add' }, el('button', { type: 'button', class: 'qa-words', onclick: () => priceItemSheet(null, cats, again) }, 'Add an item'), iconButton('plus', 'Add an item', { onclick: () => priceItemSheet(null, cats, again) }))),
      el('section', { class: 'card', 'aria-label': 'Markup rules' }, el('h2', {}, 'Markup rules'), rules)),
  );
}

/** Adds or changes a price book item; an item already priced on estimates keeps those lines' numbers. */
function priceItemSheet(item, cats, done) {
  const sheet = el('dialog', { class: 'who-sheet', 'aria-label': item ? `Edit ${item.name}` : 'New item' });
  const f = el('form', { class: 'form' },
    el('b', {}, item ? `Edit “${item.name}”` : 'New item'),
    el('label', {}, 'Name', el('input', { name: 'name', required: true, maxlength: 120, value: item?.name ?? '', autocomplete: 'off' })),
    el('div', { class: 'est-grid3' },
      el('label', {}, 'Category', el('input', { name: 'category', maxlength: 60, value: item?.category ?? '', list: 'pb-cats', autocomplete: 'off' })),
      el('label', {}, 'Unit', el('input', { name: 'unit', maxlength: 12, value: item?.unit ?? 'ea', autocomplete: 'off' })),
      el('label', {}, 'Unit cost', el('input', { name: 'cost', inputmode: 'decimal', value: item ? (item.unitCostCents / 100).toFixed(2) : '', autocomplete: 'off' }))),
    el('datalist', { id: 'pb-cats' }, cats.map((c) => el('option', { value: c }))),
    el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'assembly', checked: item?.assembly ?? false }), el('span', {}, 'Assembly (a priced group of work)')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')),
    item && el('button', { type: 'button', class: 'link danger', onclick: async () => {
      if (!confirm(`Delete "${item.name}"? Estimates priced from it keep their numbers.`)) return;
      try { await api('DELETE', `/api/price-items/${item.id}`); sheet.close(); toast('Deleted'); await done(); } catch (err) { toast(err.message); }
    } }, icon('trash'), 'Delete item'));
  f.addEventListener('submit', (ev) => {
    ev.preventDefault();
    submitting(f, async () => {
      const unitCostCents = needDollars(f.cost.value, 'the unit cost');
      const body = { name: f.name.value, category: f.category.value, unit: f.unit.value, unitCostCents, assembly: f.assembly.checked };
      if (item) await api('PUT', `/api/price-items/${item.id}`, body); else await api('POST', '/api/price-items', body);
      sheet.close();
      toast('Saved');
      await done();
    });
  });
  sheet.append(f);
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
}

async function fileLabelsScreen(me, editing) {
  if (!me.current.permissions.includes('settings.manage')) return go('#/jobs');
  const labels = await api('GET', '/api/file-labels');
  const again = (id = null) => fileLabelsScreen(me, id);
  const form = (l) => {
    let color = l?.color ?? LABEL_COLORS[labels.length % LABEL_COLORS.length];
    const swatches = el('div', { class: 'fl-pal', role: 'radiogroup', 'aria-label': 'Colour' });
    const drawPal = () => swatches.replaceChildren(...LABEL_COLORS.map((c) => { const b = el('button', { type: 'button', class: 'fl-sw', role: 'radio', 'aria-checked': String(c === color), 'aria-label': `Colour ${c}`, onclick: () => { color = c; drawPal(); } }); b.style.setProperty('--tag', c); return b; }));
    drawPal();
    const f = el('form', { class: 'form', onsubmit: (e) => {
      e.preventDefault();
      submitting(f, async () => {
        const body = { name: f.name.value, color, access: f.access.value };
        if (l) await api('PATCH', `/api/file-labels/${l.id}`, body); else await api('POST', '/api/file-labels', body);
        toast('Saved');
        await again();
      });
    } },
    el('b', {}, l ? `Edit “${l.name}”` : 'New label'),
    el('label', {}, 'Name', el('input', { name: 'name', required: true, maxlength: 40, value: l?.name ?? '', autocomplete: 'off' })),
    swatches,
    el('label', {}, 'Who sees files with this label', el('select', { name: 'access' }, Object.entries(ACCESS_WORDS).map(([v, w]) => el('option', { value: v, selected: v === (l?.access ?? 'job') }, w)))),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => again() }, 'Cancel')),
    l && el('button', { type: 'button', class: 'link danger', onclick: async () => {
      if (!confirm(`Delete the label "${l.name}"? It comes off every file; the files stay, and keep who can see them.`)) return;
      try { await api('DELETE', `/api/file-labels/${l.id}`); toast('Label deleted'); await again(); } catch (err) { toast(err.message); }
    } }, icon('trash'), 'Delete label'));
    return el('section', { class: 'card' }, f);
  };
  const open = editing === 'new' ? 'new' : labels.find((l) => l.id === editing);
  show(
    header('File labels', me, { href: '#/settings', label: 'Settings' }),
    nav('settings'),
    el('main', { class: 'main' },
      el('section', { class: 'card', 'aria-label': 'File labels' },
        el('ul', { class: 'lines' }, labels.map((l) => el('li', {}, el('button', { type: 'button', class: 'line as-row fl-row', onclick: () => again(l.id) }, labelDot(l), labelTag(l), el('small', {}, ACCESS_WORDS[l.access]), icon('pencil'))))),
        el('button', { type: 'button', class: 'link', onclick: () => again('new') }, icon('plus'), 'New label')),
      open && form(open === 'new' ? null : open)),
  );
}

// --- Contracts and change orders (same audience as the money) -----------------
// Sent to the client as a private signing link; the signed record comes back
// to the job. See src/services/documents.js for the rules.

const KIND_WORDS = { contract: 'Contract', change_order: 'Change order', other: 'Document', proposal: 'Proposal', subcontract: 'Subcontract' };
// 5 MB, the same limit the server applies.
const MAX_PDF_BYTES = 5 * 1024 * 1024;

// Signing links made in this tab, by document id. The server keeps only a
// scrambled copy, so a link can be shown again only while this page is open;
// after that a new link is made with one tap.
const freshLinks = new Map();
// Documents whose link was just emailed to the client, by document id -> address.
const emailedTo = new Map();
const signUrl = (token) => `${location.origin}/sign#${token}`;

/** A date and time where the reader is: "Dec 4, 2026, 3:12 PM". */
const moment = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/**
 * Email tracking (owner, 2026-12-16): what happened to the client emails about one invoice or document, from
 * GET /api/projects/:id/email-trail (src/services/emailtrack.js). First whether the invoice or document was viewed
 * (openings of its page, the surest sign), then each email: who it went to and when, then Sent, Delivered (or
 * Bounced, with the reason) and Opened as steps, green when done, with the times under them. Mail sent from the
 * company's own Gmail has no delivery report, so Delivered shows once it was opened. Opened is a hint: some mail
 * apps load the image themselves.
 * emails: the trail's rows for this invoice or document; view: its { first, last, count } or undefined.
 */
function emailTrail(emails, view) {
  const step = (word, state) => el('span', { class: `step ${state}`.trim() }, word);
  // Viewed belongs to the invoice or document, not to one email: shown once, first, as the strongest sign.
  const viewed = el('div', { class: 'trk-view' },
    step(view?.count > 0 ? `Viewed ${view.count}×` : 'Not viewed yet', view?.count > 0 ? 'ok' : ''),
    view?.count > 0 && el('small', { class: 'meta' }, `First ${moment(view.first)}${view.count > 1 ? ` · last ${moment(view.last)}` : ''}`));
  const lines = emails.map((e) => {
    const opened = e.openCount > 0;
    // Delivered when the mail service says so, or the email itself was opened (Gmail gives no delivery report).
    const delivered = Boolean(e.deliveredAt) || (!e.bouncedAt && opened);
    const under = [
      e.bouncedAt ? `Bounced ${moment(e.bouncedAt)}${e.bounceReason ? `: ${e.bounceReason}` : ''}` : e.deliveredAt && `Delivered ${moment(e.deliveredAt)}`,
      opened && `Opened ${moment(e.lastOpenedAt)}${e.openCount > 1 ? ' (last)' : ''}`,
      e.failed && 'The email could not be sent',
    ].filter(Boolean).join(' · ');
    return el('li', { class: 'trk' },
      el('div', { class: 'trk-top' }, el('b', {}, e.to), el('small', {}, `Sent ${moment(e.sentAt)}`)),
      el('span', { class: 'chain', 'aria-label': `Email to ${e.to}` },
        step('Sent', e.failed ? 'bad' : 'ok'),
        e.bouncedAt ? step('Bounced', 'bad') : step('Delivered', delivered ? 'ok' : ''),
        step(opened ? `Opened${e.openCount > 1 ? ` ${e.openCount}×` : ''}` : 'Opened', opened ? 'ok' : '')),
      under && el('small', { class: 'meta' }, under));
  });
  return el('div', { class: 'trk-box', 'aria-label': 'Email tracking' },
    viewed,
    emails.length > 0 ? el('ul', { class: 'trk-list' }, lines) : el('p', { class: 'meta' }, 'No tracked email yet. Emails sent from now on show here.'));
}

function documentState(d) {
  if (d.status === 'signed') return `Signed by ${d.signedName} · ${moment(d.signedAt)}`;
  if (d.status === 'void') return 'Cancelled';
  return new Date(d.expiresAt) < new Date() ? 'Link expired · not signed' : `Waiting for signature · sent ${day(d.sentOn)}`;
}

/** A change order's amount in words: it can add to the contract or take off it. */
const changeWords = (cents) => (cents < 0 ? `Takes ${dollars(-cents)} off the contract` : `Adds ${dollars(cents)} to the contract`);

/** A chosen file as base64, read in pieces so a large PDF does not overflow the call stack. */
async function fileBase64(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * The fields for sending a document to sign, and what saving them does (POST /api/projects/:id/documents, then on to
 * the document's page with its link). One builder serves the Docs with Signature card's form and the quick pop-up
 * that the paper plane beside "Change orders" opens (owner, 2026-12-12: "same exact field as Docs with Sign but a
 * quick pop up"), so the two can never ask for different things. `prime(form)` writes the form as a change order
 * for every change-order line that no document covers yet.
 */
function documentFields(job, documents, templates, money, payments) {
  // A change order is written from the job: the change-order lines on the Money tab that no document covers
  // yet become its "proposed changes" and its amount, and its title is the job's number and the next
  // change-order number ("4592 CO1"). With no such line it is typed by hand, as before.
  const open = payments.filter((p) => p.isChangeOrder && !p.documentId);
  const openCents = open.reduce((sum, p) => sum + p.amountCents, 0);
  const coTitle = `${(`${job.jobNumber ?? ''} ${job.name}`.match(/\d{3,}/) ?? [job.name])[0]} CO${documents.filter((d) => d.kind === 'change_order' && d.status !== 'void').length + 1}`;
  // One line per change order with its price; a change order made from receipt items lists them after it, quantity and
  // name only, as the invoice does (owner, 2026-12-12).
  const lineText = open.map((p) => `- ${p.title}: ${dollars(p.amountCents)}${Array.isArray(p.items) && p.items.length > 0 ? `\n  (${p.items.map((i) => `${Math.round(Number(i.qty) * 100) / 100} ${i.description}`).join(' · ')})` : ''}`).join('\n');
  // The lines already raised the contract when they were added, so the contract amount is the new total
  // and the amount before this change order is that less the lines.
  const fromLines = (text) => fillAmounts(fillFields(text, { Description: lineText }), openCents, (money?.contractAmountCents ?? openCents) - openCents);
  const asChangeOrder = (form) => {
    if (open.length === 0) return;
    form.amount.value = (openCents / 100).toFixed(2);
    form.amount.readOnly = true;
    form.title.value = coTitle;
  };
  const amountField = el('label', { hidden: true }, 'Amount ($)', el('input', { name: 'amount', inputmode: 'decimal', autocomplete: 'off', placeholder: '1500 or -250' }));
  const kind = el('select', { name: 'kind', onchange: () => { amountField.hidden = kind.value !== 'change_order'; if (kind.value === 'change_order') asChangeOrder(kind.form); else kind.form.amount.readOnly = false; } }, el('option', { value: 'contract' }, 'Contract'), el('option', { value: 'change_order' }, 'Change order'), el('option', { value: 'other' }, 'Other'));
  // Picking a template sets the type and title and writes the text with the
  // job's details filled in; the sender can still edit it before saving.
  const template = el(
    'select',
    {
      name: 'template',
      onchange: () => {
        const t = templates.find((x) => x.id === template.value);
        if (!t) return;
        const form = template.form;
        kind.value = t.docKind;
        amountField.hidden = t.docKind !== 'change_order';
        form.title.value = t.name;
        form.body.value = fillTemplate(t.body, job, money);
        form.amount.readOnly = false;
        if (t.docKind === 'change_order' && open.length > 0) {
          asChangeOrder(form);
          form.body.value = fromLines(form.body.value);
        }
      },
    },
    el('option', { value: '' }, 'None'),
    templates.map((t) => el('option', { value: t.id }, t.name)),
  );
  // Send to (owner, 2026-12-16: "show PM or PC emails as well"): the client's people with an address, the same list
  // an invoice offers (the client, its billing and contacts, the client's PM and the job's project coordinator), as
  // a picker of name · role · address. A document is signed by one person, so one is chosen; picking fills the
  // address and name boxes below, and "Another address…" leaves the boxes to type in.
  const emailBox = el('input', { name: 'recipientEmail', type: 'email', inputmode: 'email', autocapitalize: 'none', maxlength: 254, autocomplete: 'off', value: job.clientEmail ?? '' });
  const sendTo = el('select', { name: 'sendTo', 'aria-label': 'Send to', onchange: () => {
    const form = sendTo.form;
    if (sendTo.value === '') { emailBox.focus(); return; }
    const who = picks[Number(sendTo.value)];
    emailBox.value = who.email;
    if (form?.recipientName && who.name !== who.email) form.recipientName.value = who.name;
  } });
  let picks = [];
  const sendToLabel = el('label', { hidden: true }, 'Send to', sendTo);
  api('GET', `/api/projects/${job.id}/recipients`).then((list) => {
    picks = list;
    if (list.length === 0) return;
    sendTo.replaceChildren(...list.map((r, i) => el('option', { value: String(i) }, `${r.name} · ${r.what} · ${r.email}`)), el('option', { value: '' }, 'Another address…'));
    // The box's address if it is on the list, else Another address.
    const at = list.findIndex((r) => r.email === emailBox.value.trim().toLowerCase());
    sendTo.value = at >= 0 ? String(at) : '';
    sendToLabel.hidden = false;
  }).catch(() => {});
  const fields = [
    templates.length > 0 && el('label', {}, 'Template', template),
    el('div', { class: 'grid-2' }, el('label', {}, 'Type', kind), amountField),
    el('label', {}, 'Title', el('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', placeholder: 'Construction agreement' })),
    sendToLabel,
    // Name and Email (owner, 2026-12-16): who signs may be the client, its PM or the project coordinator.
    el('label', {}, 'Name', el('input', { name: 'recipientName', maxlength: 120, autocomplete: 'off', value: job.clientName ?? '' })),
    // Filled in from the job or the Send to picker; with an address Tectura emails the signing link itself.
    el('label', {}, 'Email', emailBox),
    el('label', {}, 'PDF to sign', el('input', { name: 'file', type: 'file', accept: 'application/pdf,.pdf' })),
    el('label', {}, 'What the client is agreeing to', el('textarea', { name: 'body', rows: 6, maxlength: 8000, placeholder: 'Needed if there is no PDF' })),
  ];
  const save = async (form) => {
    const file = form.file.files[0];
    if (file && file.size > MAX_PDF_BYTES) throw new Error('The PDF must be 5 MB or smaller.');
    const isChange = form.kind.value === 'change_order';
    // A change order may be negative, so the sign is taken off before the digits are read.
    const typed = form.amount.value.trim();
    const cents = isChange ? parseDollars(typed.replace(/^-/, '')) : null;
    if (isChange && cents == null) throw new Error('Enter the change order amount, for example 1500 or -250.');
    // The amount is typed after the template is picked, so its fields are filled now.
    const signed = isChange ? (typed.startsWith('-') ? -cents : cents) : null;
    // Written from the job's change-order lines: the server ties them to the document and takes their total as the amount.
    const covering = isChange && open.length > 0 && signed === openCents;
    const body = covering ? fromLines(form.body.value) : fillAmounts(form.body.value, signed, money?.contractAmountCents ?? null);
    // A field still in braces would reach the client unfilled.
    const left = body.match(FIELD);
    if (left) throw new Error(`Fill in ${left[0]} before sending.`);
    const sent = await api('POST', `/api/projects/${job.id}/documents`, {
      kind: form.kind.value,
      title: form.title.value,
      recipientName: form.recipientName.value,
      recipientEmail: form.recipientEmail.value,
      body,
      amountCents: isChange ? signed : undefined,
      coverLineIds: covering ? open.map((p) => p.id) : undefined,
      fileName: file?.name,
      fileBase64: file ? await fileBase64(file) : undefined,
    });
    freshLinks.set(sent.id, signUrl(sent.token));
    if (sent.emailed) emailedTo.set(sent.id, sent.recipientEmail);
    // Straight to the document, where the link is waiting to be shared.
    location.hash = `#/jobs/${job.id}/docs/${sent.id}`;
  };
  // Change orders are waiting for their paper: the form opens already written as a change order, from the
  // company's change-order template when it has one, else with the lines listed as what the client agrees to.
  const prime = (form) => {
    if (open.length === 0) return;
    const starter = templates.find((t) => t.docKind === 'change_order');
    if (starter) {
      template.value = starter.id;
      template.dispatchEvent(new Event('change'));
      return;
    }
    kind.value = 'change_order';
    kind.dispatchEvent(new Event('change'));
    form.body.value = lineText;
  };
  return { fields, save, prime, open, openCents };
}

/**
 * The quick pop-up for sending the job's unsent change orders to sign in one go: the paper plane beside the
 * "Change orders" count opens it, written with every change order that no document covers yet. Send files one
 * document for all of them and goes to its page (the same as the Docs with Signature form).
 */
function changeOrderSheet(job, documents, templates, money, payments) {
  const doc = documentFields(job, documents, templates, money, payments);
  const n = doc.open.length;
  const form = el('form', { class: 'form' },
    el('b', {}, `Send ${n} change order${n === 1 ? '' : 's'} to sign · ${dollars(doc.openCents)}`),
    doc.fields,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Send'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  const sheet = el('dialog', { class: 'who-sheet doc-sheet', 'aria-label': 'Send change orders to sign' }, form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submitting(form, async () => {
      await doc.save(form);
      sheet.close();
    });
  });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  doc.prime(form);
  sheet.showModal();
}

/** The Documents card on a job. */
function documentsCard(job, documents, canEdit, templates, money, payments = []) {
  const key = `${job.id}:documents`;
  const row = (d) =>
    el(
      'li',
      {},
      // A document still waiting for its signature is cancelled by sliding its row; the client's link then stops working.
      lineSwipe(canEdit && d.status === 'sent', `document ${d.title}`, [el(
        'a',
        { class: 'line', href: `#/jobs/${job.id}/docs/${d.id}` },
        tick(d.status === 'signed' ? 'done' : d.status === 'sent' ? 'now' : '', documentState(d)),
        el('div', { class: 'what' }, el('b', {}, d.title), el('span', {}, `${KIND_WORDS[d.kind]} · ${documentState(d)}`)),
        d.amountCents !== null && el('span', { class: d.status === 'signed' ? 'when amount' : 'when' }, dollars(d.amountCents)),
      )], async () => {
        if (!confirm(`Cancel “${d.title}”? The client’s link will stop working.`)) return;
        try { await api('POST', `/api/documents/${d.id}/void`); } catch (err) { toast(err.message); }
        redraw();
      }, 'face'),
    );
  // The + opens the document form in a pop-up (popupForm); saving goes on to the new document's page.
  const openDoc = () => {
    const doc = documentFields(job, documents, templates, money, payments);
    const sheet = popupForm('Send a document for signature', doc.fields, doc.save, { redrawAfter: false });
    doc.prime(sheet.querySelector('form'));
  };
  return el(
    'section',
    { class: 'card', 'aria-label': 'Docs with Signature' },
    cardHead('Docs with Signature', key, canEdit, [hiddenChip()], 'Send a document for signature', openDoc),
    documents.length > 0 && el('ul', { class: 'lines', 'aria-label': 'Documents' }, documents.map(row)),
  );
}

/** The drawn signature, rebuilt from its pen strokes. */
function signatureDrawing(strokes) {
  const svg = document.createElementNS(SVG, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 1000 300', class: 'signature', role: 'img', 'aria-label': 'Drawn signature' })) svg.setAttribute(k, v);
  for (const stroke of strokes) {
    const line = document.createElementNS(SVG, 'polyline');
    // A single tap is one point; doubling it makes the dot visible.
    line.setAttribute('points', (stroke.length === 1 ? [stroke[0], stroke[0]] : stroke).map(([x, y]) => `${x},${y}`).join(' '));
    svg.append(line);
  }
  return svg;
}

/** The signing link, ready to send: share sheet on a phone, copy elsewhere. */
function linkBox(doc, link, companyName) {
  const said = el('span', { class: 'meta', role: 'status' });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      said.textContent = 'Copied';
    } catch {
      said.textContent = 'Press and hold the link to copy it.';
    }
  };
  const share = async () => {
    // The phone's own share sheet (Messages, Mail); not every browser has one.
    if (!navigator.share) return copy();
    try {
      await navigator.share({ title: doc.title, text: `${companyName} sent you “${doc.title}” to review and sign.`, url: link });
    } catch {
      // Closed without sharing: nothing to do.
    }
  };
  return el(
    'div',
    { class: 'form' },
    notice('Send this link to the client by text or email. It works for 30 days, until it is signed.'),
    el(
      'div',
      { class: 'row nowrap' },
      el('input', { class: 'link-box', readonly: true, value: link, 'aria-label': 'Signing link', onfocus: (e) => e.target.select() }),
      iconButton('share', 'Share the signing link', { onclick: share }),
      iconButton('copy', 'Copy the signing link', { onclick: copy }),
    ),
    said,
  );
}

async function documentScreen(me, jobId, id) {
  if (!me.current.permissions.includes('financials.view') || !has('documents')) return go(`#/jobs/${jobId}`);
  const canEdit = me.current.permissions.includes('financials.edit');
  const doc = await api('GET', `/api/documents/${id}`);
  const problem = el('div', {});
  const act = async (work) => {
    try {
      await work();
      await redraw();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const waiting = doc.status === 'sent';
  const link = waiting && freshLinks.get(doc.id);
  const trailSlot = el('div', {}, el('small', { class: 'meta' }, 'Loading…'));
  api('GET', `/api/projects/${jobId}/email-trail`, undefined, { fresh: true })
    .then((t) => trailSlot.replaceChildren(emailTrail(t.emails.filter((e) => e.refId === doc.id), t.views[doc.id] ?? (doc.viewedAt ? { first: doc.viewedAt, last: doc.viewedAt, count: 1 } : undefined))))
    .catch(() => trailSlot.replaceChildren(el('small', { class: 'meta' }, 'Email tracking could not be read.')));
  const fact = (label, value) => value && el('div', {}, el('span', {}, label), value);

  // The PDF needs the same company header as every other request, so it is
  // fetched here and then opened, rather than linked to directly.
  const openPdf = async () => {
    const headers = {};
    const companyId = localStorage.getItem(COMPANY_KEY);
    if (companyId) headers['x-company-id'] = companyId;
    const res = await fetch(`/api/documents/${doc.id}/file`, { headers });
    if (!res.ok) throw new Error('The PDF could not be opened.');
    location.assign(URL.createObjectURL(await res.blob()));
  };

  show(
    header(doc.title, me, { href: `#/jobs/${jobId}`, label: 'Back to job' }),
    nav('jobs'),
    el(
      'main',
      { class: 'main' },
      el(
        'section',
        { class: 'card', 'aria-label': 'Document' },
        el(
          'div',
          { class: 'head' },
          el('div', { class: 'row' }, el('h2', {}, doc.title), el('span', { class: 'chip' }, KIND_WORDS[doc.kind])),
          canEdit && waiting && !link &&
            iconButton('share', 'Make a new signing link', {
              onclick: () =>
                act(async () => {
                  // The earlier link stops working; only the newest one signs.
                  const fresh = await api('POST', `/api/documents/${doc.id}/link`);
                  freshLinks.set(doc.id, signUrl(fresh.token));
                  if (fresh.emailed) emailedTo.set(doc.id, fresh.recipientEmail);
                }),
            }),
        ),
        el('span', { class: doc.status === 'signed' ? 'banner ok' : doc.status === 'void' ? 'banner late' : 'banner' }, documentState(doc)),
        problem,
        el('div', { class: 'facts' }, fact('Name', doc.recipientName), fact('Email', doc.recipientEmail), fact('Amount', doc.amountCents !== null && changeWords(doc.amountCents)), fact('Sent', day(doc.sentOn)), fact('PDF', doc.hasFile && doc.fileName)),
        doc.body && el('p', { class: 'notes' }, doc.body),
        doc.hasFile && el('button', { type: 'button', class: 'link', onclick: (e) => openPdf().catch((err) => e.target.after(notice(err.message, 'error'))) }, 'Open the PDF'),
        link && emailedTo.has(doc.id) && notice(`Emailed to ${emailedTo.get(doc.id)}. The link below is the same one.`),
        link && linkBox(doc, link, me.current.companyName),
        waiting && !link && canEdit && el('p', { class: 'meta' }, 'For safety the link is only shown when it is made. Tap the share icon for a new one; the earlier link then stops working.'),
      ),
      // Email tracking: was the signing email delivered and opened, and was the document viewed.
      el('section', { class: 'card', 'aria-label': 'Email tracking' }, el('h2', {}, 'Email tracking'), trailSlot),
      doc.status === 'signed' &&
        el(
          'section',
          { class: 'card', 'aria-label': 'Signature' },
          el('h2', {}, 'Signature'),
          signatureDrawing(doc.signatureStrokes),
          el(
            'div',
            { class: 'facts' },
            fact('Signed by', doc.signedName),
            fact('When', moment(doc.signedAt)),
            fact('Network address', doc.signedIp),
          ),
          doc.signedUserAgent && el('p', { class: 'meta fingerprint' }, `Device: ${doc.signedUserAgent}`),
          doc.fileSha256 && el('p', { class: 'meta fingerprint' }, `PDF fingerprint (SHA-256): ${doc.fileSha256}`),
          el('p', { class: 'meta' }, 'The signer agreed to sign electronically. This record cannot be changed.'),
        ),
    ),
  );
}

// --- The client's signing page (no login) ------------------------------------------
// Opened from a signing link: /sign#<secret>. The secret sits after the #, so
// it is never sent to the server in the page address or kept in server logs;
// it only travels in the requests this page makes on purpose.

/** A box to draw a signature in. Strokes are kept as points on a 1000 x 300 grid. */
function signaturePad() {
  const canvas = el('canvas', { class: 'pad', width: '1000', height: '300', role: 'img', 'aria-label': 'Draw your signature here' });
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = '#181c1f';
  const strokes = [];
  let current = null;
  // Where the finger is, on the pad's own grid whatever size it is shown at.
  const at = (e) => {
    const box = canvas.getBoundingClientRect();
    const clamp = (n, max) => Math.max(0, Math.min(max, Math.round(n)));
    return [clamp(((e.clientX - box.left) / box.width) * 1000, 1000), clamp(((e.clientY - box.top) / box.height) * 300, 300)];
  };
  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    current = [at(e)];
    strokes.push(current);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!current) return;
    const point = at(e);
    const last = current[current.length - 1];
    if (point[0] === last[0] && point[1] === last[1]) return;
    ctx.beginPath();
    ctx.moveTo(...last);
    ctx.lineTo(...point);
    ctx.stroke();
    current.push(point);
  });
  const end = () => (current = null);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  const clear = () => {
    strokes.length = 0;
    ctx.clearRect(0, 0, 1000, 300);
  };
  return { canvas, strokes, clear };
}

/**
 * The company's logo on Settings > Company: the picture (or an empty frame),
 * an icon to choose one and, when there is one, an icon to take it off.
 * It is shown on the invoice page clients open. PUT/DELETE /api/company/logo;
 * owner only (the server checks). A large picture is made smaller here first,
 * as a PNG so a see-through background stays see-through.
 */
function logoRow(company, isOwner, reload) {
  const hasLogo = company.logoVersion > 0;
  const send = async (file) => {
    const headers = { accept: 'application/json', 'content-type': 'application/octet-stream' };
    const companyId = localStorage.getItem(COMPANY_KEY);
    if (companyId) headers['x-company-id'] = companyId;
    const res = await upload('/api/company/logo', { method: 'PUT', headers, body: file });
    if (!res.ok) throw new Error((await res.json().catch(() => null))?.message ?? 'The logo could not be saved.');
  };
  // At most 600 pixels on its longer side: plenty for an invoice, and well under the 1 MB limit.
  const fit = async (file) => {
    try {
      const picture = await createImageBitmap(file);
      const scale = Math.min(1, 600 / Math.max(picture.width, picture.height));
      if (scale === 1 && file.size <= 1024 * 1024 && /^image\/(png|jpeg)$/.test(file.type)) return file;
      const canvas = el('canvas', { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) });
      canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
      return (await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'))) ?? file;
    } catch {
      return file;
    }
  };
  const picker = el('input', {
    type: 'file',
    accept: 'image/png,image/jpeg',
    hidden: true,
    'aria-label': 'Logo file',
    onchange: async () => {
      if (!picker.files[0]) return;
      try { await send(await fit(picker.files[0])); toast('Logo saved'); await reload(); } catch (err) { toast(err.message); }
    },
  });
  return el(
    'div',
    { class: 'logo-row', role: 'group', 'aria-label': 'Logo' },
    hasLogo ? el('img', { class: 'logo-pic', src: `/api/company/logo?v=${company.logoVersion}`, alt: 'Company logo' }) : el('span', { class: 'logo-pic none' }, 'Logo'),
    el('span', { class: 'spacer' }),
    isOwner && iconButton('upload', hasLogo ? 'Change logo' : 'Upload logo', { onclick: () => picker.click() }),
    isOwner && hasLogo && iconButton('trash', 'Remove logo', { onclick: async () => { try { await api('DELETE', '/api/company/logo'); toast('Logo removed'); await reload(); } catch (err) { toast(err.message); } } }),
    picker,
  );
}

// Opened from an invoice link: /invoice#<secret>, kept after the # for the
// same reason as a signing link. Read-only: what is billed, what has been
// paid and what is due, as it stands now (/api/public/invoice/:token).
async function invoiceScreen() {
  const token = location.hash.slice(1);
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let inv;
  try {
    inv = await api('GET', `/api/public/invoice/${encodeURIComponent(token)}`);
  } catch (err) {
    // A link works for 60 days from the last send, also once paid (the page then shows Paid in Full); past that the
    // server answers 410 naming the company, and a cancelled link is simply not valid (owner, 2026-12-20).
    if (err?.status === 410) return page(el('section', { class: 'card' }, el('h2', {}, 'This link has expired'), el('p', { class: 'meta' }, err.message)));
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'This link was cancelled. Ask the company that sent it to send the invoice again.')));
  }
  document.title = `Invoice ${inv.number} · ${inv.companyName}`;
  page(invoicePrintBar(inv), invoiceDoc(inv, inv.logoVersion > 0 ? `/api/public/invoice/${encodeURIComponent(token)}/logo?v=${inv.logoVersion}` : null));
}

/**
 * The company's own view of an invoice (#/invoices/<id>, from View invoice on a job's Money tab; owner, 2026-12-16):
 * the same page the client's link shows (GET /api/invoices/:id), with the way back to its job. It opens whatever the
 * link's state, also once paid.
 */
async function ownInvoiceScreen(me, id) {
  const inv = await api('GET', `/api/invoices/${id}`);
  const back = { href: `#/jobs/${inv.projectId}`, label: inv.jobName };
  pageTab[`job:${inv.projectId}`] = 'money';
  // The logo is read with the person's own access; anyone who cannot read it simply sees the page without it.
  const logo = inv.logoVersion > 0 ? `/api/company/logo?v=${inv.logoVersion}` : null;
  show(header(`Invoice ${inv.number}`, me, back), nav('jobs'), el('main', { class: 'main narrow' }, invoicePrintBar(inv), invoiceDoc(inv, logo)));
  document.querySelector('.inv-logo')?.addEventListener('error', (e) => e.target.remove());
}

/**
 * Print or save as PDF, above an invoice (owner, 2026-12-20: "Print or Download in PDF ... on 8.5x11"). The browser's
 * own print dialog does both, Save as PDF being one of its printers; the print styles (styles.css, "Invoice on paper")
 * lay the invoice on one US Letter page and leave out the app's header, this bar and the bottom menu.
 * Browsers name the saved PDF after the page title, so while printing the title is "Invoice <number>" (owner,
 * 2026-12-21), then put back.
 */
function invoicePrintBar(inv) {
  const print = () => {
    const before = document.title;
    document.title = `Invoice ${inv.number}`;
    window.addEventListener('afterprint', () => { document.title = before; }, { once: true });
    window.print();
  };
  return el('div', { class: 'row no-print inv-print' }, el('span', { class: 'spacer' }),
    el('button', { type: 'button', class: 'button', onclick: print }, icon('down'), ' Print / PDF'));
}

/** An invoice laid out as a page (the client's link and the company's own view share it). */
function invoiceDoc(inv, logoSrc) {
  // Laid out like the invoice the company already sends from its books (approved 2026-12-06): who it is from with
  // the logo, who it is billed to, the terms, the lines, then the total, what was paid and the balance.
  const due = inv.totalCents - inv.paidCents;
  const [y, m, d] = inv.issuedOn.split('-').map(Number);
  const issued = new Date(y, m - 1, d).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
  // Due date and terms (0065): chosen when it was sent; the terms are the days between the two ("Net 30"). Invoices
  // sent before there was a due date say "Due on receipt", as they did then.
  const [dy, dm, dd] = (inv.dueOn ?? inv.issuedOn).split('-').map(Number);
  const dueDate = new Date(dy, dm - 1, dd).toLocaleDateString('en-US', { month: '2-digit', day: '2-digit', year: 'numeric' });
  const netDays = Math.round((new Date(dy, dm - 1, dd) - new Date(y, m - 1, d)) / 86400000);
  const termsWords = netDays > 0 ? `Net ${netDays}` : 'Due on receipt';
  const town = (city, region, zip) => [city, [region, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  const stack = (...lines) => lines.filter(Boolean).map((text) => el('span', {}, text));
  // Bill to: the client's own address when Tectura has one, else where the job is.
  const billTo = inv.clientAddress || inv.clientCity ? [inv.clientAddress, town(inv.clientCity, inv.clientRegion, inv.clientPostalCode)] : [inv.address, town(inv.city, inv.state, inv.zip)];
  const sum = (words, cents, cls = '') => el('div', { class: `inv-sum ${cls}`.trim() }, el('span', {}, words), el('span', {}, cents < 0 ? `-${dollars(-cents)}` : dollars(cents)));
  return (
    el(
      'section',
      { class: 'card invoice inv-doc', 'aria-label': `Invoice ${inv.number}` },
      el(
        'div',
        { class: 'inv-top' },
        el('div', { class: 'inv-from' }, el('h2', {}, 'Invoice'), el('b', {}, inv.companyName), stack(inv.companyAddress, town(inv.companyCity, inv.companyRegion, inv.companyPostalCode), inv.companyEmail, inv.companyPhone)),
        // The sending company's own logo, when it has uploaded one (Settings > Company).
        logoSrc && el('img', { class: 'inv-logo', src: logoSrc, alt: inv.companyName }),
      ),
      el(
        'div',
        { class: 'inv-band' },
        el('span', { class: 'inv-job' }, [inv.clientName, inv.jobName].filter(Boolean).join(': ')),
        el('div', { class: 'inv-cols' },
          el('div', { class: 'inv-from' }, el('b', {}, 'Bill to'), stack(inv.clientName, ...billTo)),
          el('div', { class: 'inv-from' }, el('b', {}, 'Invoice details'), stack(`Invoice no.: ${inv.number}`, `Terms: ${termsWords}`, `Invoice date: ${issued}`, `Due date: ${dueDate}`)),
        ),
      ),
      // Paid in Full (owner, 2026-12-17): a red stamp laid across the lines, where it cannot be missed, in place of
      // the small green words under the balance. Only once nothing is left to pay.
      due <= 0 && inv.totalCents > 0 && el('div', { class: 'inv-stamp', role: 'status' }, 'Paid in Full'),
      el(
        'table',
        { class: 'inv-lines' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Product or service'), el('th', {}, 'Description'), el('th', { class: 'num' }, 'Qty'), el('th', { class: 'num' }, 'Rate'), el('th', { class: 'num' }, 'Amount'))),
        el('tbody', {}, inv.lines.map((l) => el('tr', {}, el('td', { 'data-label': 'Product or service' }, el('b', {}, l.product)), el('td', { 'data-label': 'Description' }, l.description, l.note && el('span', { class: 'inv-note' }, l.note)), el('td', { class: 'num', 'data-label': 'Qty' }, String(l.qty ?? 1)), el('td', { class: 'num', 'data-label': 'Rate' }, dollars(l.rateCents ?? l.amountCents)), el('td', { class: 'num', 'data-label': 'Amount' }, dollars(l.amountCents))))),
      ),
      el(
        'div',
        { class: 'inv-foot' },
        // The company's own payment instructions (Settings > Money > Invoicing), line for line as typed.
        el('div', { class: 'inv-note' }, inv.note ? inv.note.split('\n').map((text) => el('span', {}, text)) : null),
        el('div', { class: 'inv-sums' }, sum('Total', inv.totalCents, 'big'), sum('Payment', -inv.paidCents), sum('Balance due', due, 'big'), ),
      ),
    )
  );
}

async function signScreen() {
  const token = location.hash.slice(1);
  const page = (...nodes) => show(el('header', { class: 'header' }, brand()), el('main', { class: 'main narrow' }, ...nodes));
  let doc;
  try {
    doc = await api('GET', `/api/public/sign/${encodeURIComponent(token)}`);
  } catch {
    return page(el('section', { class: 'card' }, el('h2', {}, 'This link is not valid'), el('p', { class: 'meta' }, 'It may have expired, been replaced or been cancelled. Ask the company that sent it for a new link.')));
  }
  document.title = `${doc.title} · ${doc.companyName}`;
  const details = docSheet(doc, token);
  if (doc.status === 'signed') {
    details.append(el('div', { class: 'sheet-signed' }, el('small', {}, 'Signed'), el('b', {}, doc.signedName), el('span', {}, moment(doc.signedAt))));
    return page(details, el('section', { class: 'card sheet-under' }, el('span', { class: 'banner ok' }, `Signed by ${doc.signedName} · ${moment(doc.signedAt)}`), el('p', { class: 'meta' }, 'Thank you. You can close this page.')));
  }

  const pad = signaturePad();
  const name = el('input', { name: 'name', required: true, maxlength: 120, autocomplete: 'name', value: doc.recipientName });
  const agree = el('input', { type: 'checkbox', name: 'agree', required: true });
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          if (pad.strokes.reduce((n, s) => n + s.length, 0) < 8) throw new Error('Draw your signature in the box.');
          await api('POST', `/api/public/sign/${encodeURIComponent(token)}`, { name: name.value, strokes: pad.strokes, agree: agree.checked });
          await signScreen();
        });
      },
    },
    el('label', {}, 'Your full name', name),
    el('div', { class: 'row' }, el('span', { class: 'meta' }, 'Draw your signature'), el('span', { class: 'spacer' }), iconButton('restore', 'Clear the signature', { onclick: pad.clear })),
    pad.canvas,
    el('label', { class: 'check' }, agree, el('span', {}, doc.kind === 'proposal' ? 'I approve this proposal and agree to sign it electronically. My electronic signature has the same effect as signing on paper.' : 'I have read this document and agree to sign it electronically. My electronic signature has the same effect as signing on paper.')),
    el('button', { type: 'submit', class: 'primary' }, doc.kind === 'proposal' ? 'Approve' : 'Sign'),
  );
  // A proposal can also be sent back with the client's own words; the company then sends a new one.
  const changes = doc.kind === 'proposal' && el('form', { class: 'form', onsubmit: (e) => {
    e.preventDefault();
    submitting(changes, async () => {
      await api('POST', `/api/public/sign/${encodeURIComponent(token)}/changes`, { message: changes.message.value });
      await signScreen();
    });
  } },
  doc.changeRequest ? el('span', { class: 'banner' }, `Changes asked: ${doc.changeRequest}`) : null,
  el('label', {}, 'What would you like changed?', el('textarea', { name: 'message', required: true, maxlength: 2000, rows: 3 })),
  el('button', { type: 'submit' }, 'Ask for changes'));
  page(details, el('section', { class: 'card sheet-under', 'aria-label': doc.kind === 'proposal' ? 'Approve' : 'Sign' }, form), changes && el('section', { class: 'card sheet-under' }, changes));
}

/**
 * The document on the signing page, laid out as a letter-size page (8.5 x 11 in) on a desktop and
 * as a full-width page that reflows on a phone or tablet (styles: .sheet in public/styles.css).
 * The body is the company's own text. Lines starting with "- " become rows of a table, and a line
 * that ends in an amount ("- HD Material: $530.00") puts the amount in its own right-hand column so
 * a long list of items reads like a printed change order. Everything is set as text, never as HTML.
 */
function docSheet(doc, token) {
  const AMOUNT = /^(.*?)\s+(-?\(?\$[\d,]+(?:\.\d{2})?\)?)$/;
  const blocks = [];
  let rows = null;
  for (const raw of String(doc.body ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('- ') || line.startsWith('• ')) {
      if (!rows) { rows = el('tbody', {}); blocks.push(el('table', { class: 'sheet-items' }, rows)); }
      const item = line.slice(2);
      const m = AMOUNT.exec(item);
      rows.append(el('tr', {}, el('td', {}, m ? m[1].replace(/[\s:,\u2013-]+$/, '') : item), el('td', { class: 'amt' }, m ? m[2] : '')));
      continue;
    }
    rows = null;
    if (!line) continue;
    // "1. Proposed Changes:" or a line in capitals reads as a heading.
    blocks.push(/^\d+\.\s/.test(line) || (line === line.toUpperCase() && /[A-Z]/.test(line) && line.length < 60) ? el('h3', { class: 'sheet-h' }, line) : el('p', {}, line));
  }
  return el('article', { class: 'sheet', 'aria-label': doc.title },
    el('div', { class: 'sheet-top' },
      el('span', { class: 'sheet-from' }, doc.logoVersion > 0 && el('img', { class: 'sheet-logo', alt: '', src: `/api/public/sign/${encodeURIComponent(token)}/logo?v=${doc.logoVersion}` }), el('b', { class: 'sheet-co' }, doc.companyName)),
      el('span', { class: 'chip' }, KIND_WORDS[doc.kind])),
    el('div', { class: 'sheet-head' }, el('h2', {}, doc.title), el('span', { class: 'meta' }, doc.jobName)),
    doc.amountCents !== null && el('p', { class: 'sheet-amount' }, doc.kind === 'proposal' ? `Total ${dollars(doc.amountCents)}` : changeWords(doc.amountCents)),
    el('div', { class: 'sheet-body' }, blocks),
    doc.hasFile && el('a', { class: 'button', href: `/api/public/sign/${encodeURIComponent(token)}/file`, target: '_blank', rel: 'noopener' }, icon('file'), ' Read the document (PDF)'));
}

// --- Dashboard and Reports ----------------------------------------------------
// Dashboard (#/dashboard, everyone's overview; crew and outside collaborators
// land here) and Reports (#/reports, #/reports/<key>). Both read
// GET /api/reports/work (jobs and steps) and, only for people with
// financials.view, GET /api/reports/money (see src/services/reports.js). All
// adding up and the period filter happen here; nothing is written except a
// step ticked done on the Dashboard (PATCH /api/tasks/:id). These two screens
// replaced "My work" and "Schedule"; the old addresses lead here.

const weekday = (d) => new Date(...d.split('-').map((n, i) => (i === 1 ? n - 1 : Number(n)))).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
/** A calendar day moved by whole days, as "2026-12-05". */
const addDays = (d, n) => { const [y, m, dd] = d.split('-').map(Number); const t = new Date(y, m - 1, dd + n); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
// A status or phase that means the job is over: its old open steps are not "late" work any more.
const OVER_LABEL = /^(complete|completed|done|closed|cancel+ed|lost)$/i;

// What the Reports screen is filtered to, kept while moving between reports.
// period: { unit, offset, from, to } for the period bar; see periodSpan. Offset counts units back from now (0 = current).
// profitStatus: Profit by job's own status filter (owner, 2026-12-23): 'done' (the default) lists the jobs completed in
// the chosen period, '' every job whatever its status, or one status's id.
const reportsView = { period: { unit: 'month', offset: 0, from: '', to: '' }, status: '', profitStatus: 'done' };

/** The first and last day of a period, or nulls for "all time". Days are the reader's own calendar days. */
function periodRange(key) {
  if (key && typeof key === 'object') return periodSpan(key);
  const now = new Date();
  const iso = (y, m, d) => { const t = new Date(y, m, d); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
  const y = now.getFullYear();
  const m = now.getMonth();
  if (key === 'month') return [iso(y, m, 1), iso(y, m + 1, 0)];
  if (key === 'lastMonth') return [iso(y, m - 1, 1), iso(y, m, 0)];
  if (key === 'quarter') return [iso(y, m - (m % 3), 1), iso(y, m - (m % 3) + 3, 0)];
  if (key === 'year') return [iso(y, 0, 1), iso(y, 11, 31)];
  if (key === 'lastYear') return [iso(y - 1, 0, 1), iso(y - 1, 11, 31)];
  // One chosen month (owner, 2026-12-11), and a custom range (either end may be left open).
  const one = /^m:(\d{4})-(\d{2})$/.exec(key ?? '');
  if (one) return [iso(Number(one[1]), Number(one[2]) - 1, 1), iso(Number(one[1]), Number(one[2]), 0)];
  return [null, null];
}

// --- The period bar (owner, 2026-12-12: "make it more efficient") -------------------------------------------------
// Always on screen, no menu: Month · Quarter · YTD · Year · All picks the kind of period in one tap, and ‹ › steps back
// or forward one of them per tap (last month is one tap). Tapping the date itself opens From–To for an unusual range.
// Used by Reports, Money out (units given per screen) and, month only, Statement. A period is
// { unit: 'month'|'quarter'|'ytd'|'year'|'all'|'custom', offset: 0 now, -1 the one before, …, from, to (custom days) }.
const isoDay = (y, m, d) => { const t = new Date(y, m, d); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };

/** The first and last day of a period (the reader's calendar days), or nulls for all time. */
function periodSpan(p) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const o = p.offset || 0;
  if (p.unit === 'month') return [isoDay(y, m + o, 1), isoDay(y, m + o + 1, 0)];
  if (p.unit === 'quarter') { const q = m - (m % 3) + 3 * o; return [isoDay(y, q, 1), isoDay(y, q + 3, 0)]; }
  if (p.unit === 'year') return [isoDay(y + o, 0, 1), isoDay(y + o, 11, 31)];
  // Year to date steps back by years to the same day: "2025 to Dec 12".
  if (p.unit === 'ytd') return [isoDay(y + o, 0, 1), isoDay(y + o, m, now.getDate())];
  if (p.unit === 'custom') return [p.from || '0000-01-01', p.to || '9999-12-31'];
  return [null, null];
}

/** How a period reads in the bar. */
function periodLabel(p) {
  const [from, to] = periodSpan(p);
  if (p.unit === 'all') return 'All time';
  // Always with the year, so stepping back across January stays clear.
  if (p.unit === 'month') return new Date(`${from}T12:00:00`).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  if (p.unit === 'quarter') return `Q${Math.floor(Number(from.slice(5, 7)) / 3) + 1} ${from.slice(0, 4)}`;
  if (p.unit === 'year') return from.slice(0, 4);
  if (p.unit === 'ytd') return p.offset ? `${from.slice(0, 4)} to ${day(to).replace(/,? \d{4}$/, '')}` : 'Year to date';
  const f = p.from && day(p.from); const t = p.to && day(p.to);
  return f && t ? `${f} – ${t}` : f ? `From ${f}` : t ? `Until ${t}` : 'Custom dates';
}

/**
 * The period bar. p is changed in place and onChange() redraws. units are the kinds offered (in order); with a single
 * unit the kind row is left out and only ‹ date › shows.
 */
function periodBar(p, onChange, units = ['month', 'quarter', 'ytd', 'year', 'all']) {
  const WORDS = { month: 'Month', quarter: 'Quarter', ytd: 'YTD', year: 'Year', all: 'All' };
  const set = (changes) => { Object.assign(p, changes); onChange(); };
  const kinds = units.length > 1 && el('div', { class: 'pb-kinds', role: 'group', 'aria-label': 'Range' }, units.map((u) =>
    el('button', { type: 'button', class: 'pb-kind', 'aria-pressed': String(p.unit === u), onclick: () => set({ unit: u, offset: 0 }) }, WORDS[u])));
  const stepping = p.unit !== 'all' && p.unit !== 'custom';
  const arrow = (dir) => iconButton(dir < 0 ? 'left' : 'chevRight', dir < 0 ? 'Earlier' : 'Later', { class: 'pb-arrow', disabled: !stepping || (dir > 0 && (p.offset || 0) >= 0), onclick: () => set({ offset: (p.offset || 0) + dir }) });
  // Tapping the date opens From–To, starting from the period shown.
  // A month-only bar (Statement) has no From–To, so its period name is plain text there.
  const label = units.length === 1 ? el('b', { class: 'pb-label static' }, periodLabel(p)) : p.unit === 'custom'
    ? el('span', { class: 'pb-custom' },
      el('label', { class: 'pill rp-date' }, 'From', el('input', { type: 'date', value: p.from, 'aria-label': 'From', onchange: (e) => set({ from: e.target.value }) })),
      el('label', { class: 'pill rp-date' }, 'To', el('input', { type: 'date', value: p.to, 'aria-label': 'To', onchange: (e) => set({ to: e.target.value }) })))
    : el('button', { type: 'button', class: 'pb-label', 'aria-label': `${periodLabel(p)}: choose dates`, onclick: () => { const [f, t] = periodSpan(p); set({ unit: 'custom', from: f ?? '', to: t ?? today() }); } }, periodLabel(p));
  return el('div', { class: 'card pb', role: 'group', 'aria-label': 'Period' }, kinds, el('div', { class: 'pb-step' }, p.unit !== 'custom' && arrow(-1), label, p.unit !== 'custom' && arrow(1)));
}

/** How the chosen period reads (the Reports headings and downloads use it). */
function periodWords() {
  return periodLabel(reportsView.period);
}

/** Loads the rows both screens work from. Money is null for people who may not see it. */
async function reportData(me) {
  const seesMoney = me.current.permissions.includes('financials.view');
  const [work, money, labels, jobCosts, moneyOut] = await Promise.all([
    api('GET', '/api/reports/work'),
    seesMoney ? api('GET', '/api/reports/money') : null,
    api('GET', '/api/settings/statuses'),
    // Each job's costs counted once (src/services/job-costs.js), for Profit by job; null if it cannot be read.
    seesMoney ? api('GET', '/api/reports/job-costs').catch(() => null) : null,
    // Every dollar out counted once (ledger.moneyOut): the labor sheet, the AMEX ledger, checks, costs typed on jobs and
    // QuickBooks bills, with a check that QuickBooks also holds kept only once. The Costs reports use these rows.
    seesMoney ? api('GET', '/api/reports/money-out').catch(() => null) : null,
  ]);
  // The Costs reports and Profit by month add these rows (owner, 2026-12-18: "Costs by job" counted a check twice when
  // QuickBooks holds it under another number or amount, and left out the labor sheet and the AMEX ledger). The rows
  // /api/reports/money sends are kept only if this reader cannot be read. paidBy names who paid, or the record it came from.
  if (money && moneyOut) {
    const PAYER = { labor: 'Labor sheet', card: 'AMEX card', check: 'Check', sub: 'Sub payment', books: 'QuickBooks' };
    money.costs = moneyOut.rows.map((r) => ({ projectId: r.projectId, title: r.title || r.category || 'Cost', amountCents: r.amountCents, date: r.date, paidBy: PAYER[r.source] ?? r.paidBy ?? '', category: r.category ?? '', source: r.source }));
  }
  const jobs = new Map(work.jobs.map((j) => [j.id, j]));
  const isOver = (j) => j.archived || [j.groupId, j.phaseId].some((id) => { const l = labelById(labels, id); return l && (l.isClosed || OVER_LABEL.test(l.label.trim())); });
  // costById: job id -> its total cost in cents, as Money > Job costs and the job's Money tab count it.
  const costById = jobCosts ? new Map(jobCosts.jobs.map((j) => [j.id, j.costs.total])) : null;
  return { work, money, labels, jobs, isOver, costById };
}

/**
 * When a job was completed: its end date (set by itself when the job is moved to a finished status, or typed on the
 * job), else the day of its last payment received, marked guessed. Jobs finished before end dates filled in by
 * themselves (2026-12-23) mostly have none. { date: 'YYYY-MM-DD' | null, guessed }.
 */
function doneOn(data, id) {
  const j = data.jobs.get(id);
  if (j?.endDate) return { date: j.endDate, guessed: false };
  const last = (data.money?.income ?? []).filter((r) => r.projectId === id && r.date).map((r) => r.date).sort().pop();
  return { date: last ?? null, guessed: Boolean(last) };
}

/** A job's costs to date in cents, counted once as Money > Job costs counts them (the cost rows if that cannot be read). */
function jobCost(data, id) {
  if (data.costById) return data.costById.get(id) ?? 0;
  return (data.money?.costs ?? []).filter((r) => r.projectId === id).reduce((t, r) => t + r.amountCents, 0);
}

/** Adds rows up by a key: Map of key -> { total, count, rows }, largest total first. */
function sumBy(rows, keyOf, amountOf = (r) => r.amountCents) {
  const out = new Map();
  for (const r of rows) {
    const k = keyOf(r) || '';
    const at = out.get(k) ?? { total: 0, count: 0, rows: [] };
    at.total += amountOf(r);
    at.count += 1;
    at.rows.push(r);
    out.set(k, at);
  }
  return new Map([...out].sort((a, b) => b[1].total - a[1].total));
}

/**
 * Every report, built from the loaded rows for the chosen period and status.
 * Each is { key, group, title, value, rows: [{ label, sub, amount, href }],
 * csv: [headings, ...lines] }. "Now" reports (waiting, late, contract value)
 * ignore the period on purpose: they say where things stand today.
 */
function buildReports(data, view) {
  const { work, money, labels, jobs, isOver, costById } = data;
  const [from, to] = periodRange(view.period);
  const inPeriod = (d) => (from === null ? true : Boolean(d) && d >= from && d <= to);
  const jobOk = (id) => { if (!view.status) return true; const j = jobs.get(id); return Boolean(j) && j.groupId === view.status; };
  const name = (id) => jobs.get(id)?.name ?? 'No job';
  const href = (id) => (jobs.has(id) ? `#/jobs/${id}` : null);
  const cash = (cents) => dollars(cents);
  const month = (d) => (d ? monthName(d.slice(0, 7)) : 'No date');
  const now = today();
  const out = [];
  const add = (key, group, title, value, rows, heads) => out.push({ key, group, title, value, rows, csv: [heads, ...rows.map((r) => r.cells ?? [r.label, r.sub ?? '', r.amount ?? ''])] });
  // One line per group of a sumBy result.
  const lines = (map, labelOf, hrefOf = () => null, subOf = (v) => `${v.count} ${v.count === 1 ? 'entry' : 'entries'}`) => [...map].map(([k, v]) => ({ label: labelOf(k), sub: subOf(v, k), amount: cash(v.total), href: hrefOf(k) }));

  if (money) {
    const income = money.income.filter((r) => jobOk(r.projectId) && inPeriod(r.date));
    const costs = money.costs.filter((r) => (r.projectId ? jobOk(r.projectId) : !view.status) && inPeriod(r.date));
    const revenue = income.reduce((s, r) => s + r.amountCents, 0);
    const spent = costs.reduce((s, r) => s + r.amountCents, 0);
    const contractOf = new Map(money.contracts.map((c) => [c.projectId, c.contractCents]));
    const openLines = money.lines.filter((l) => jobOk(l.projectId) && !jobs.get(l.projectId)?.archived);
    const waiting = [...openLines.filter((l) => l.billedOn && !l.receivedOn && l.amountCents > l.paidCents).map((l) => ({ ...l, amountCents: l.amountCents - l.paidCents })), ...money.openInvoices.filter((l) => jobOk(l.projectId))];
    const waitingTotal = waiting.reduce((s, r) => s + r.amountCents, 0);
    const unbilled = openLines.filter((l) => !l.billedOn && !l.receivedOn);
    const changes = money.lines.filter((l) => l.isChangeOrder && jobOk(l.projectId) && inPeriod(l.addedOn));
    const activeContracts = money.contracts.filter((c) => jobOk(c.projectId) && jobs.has(c.projectId) && !isOver(jobs.get(c.projectId)));

    // The highlight tiles show whole dollars so a large figure fits on one line on a phone; the reports keep cents.
    const big = (cents) => `${cents < 0 ? '−' : ''}${USD.format(Math.round(Math.abs(cents) / 100)).replace(/\.00$/, '')}`;
    // The first three tiles lead with the jobs completed in the period (owner, 2026-12-25): their contracts, all their
    // costs to date and the difference, the same jobs and figures as Profit by job. Underneath each, the period's cash:
    // deposits (money received on jobs not complete by the period's end, the 15% deposits), everything received, what
    // left the bank (every bank withdrawal: the AMEX payment, payroll and overhead too) and received less costs.
    const doneHere = (id) => { const j = jobs.get(id); if (!j || !jobOk(id) || !isOver(j)) return false; const d = doneOn(data, id).date; return Boolean(d) && inPeriod(d); };
    const openAtEnd = (id) => { const j = jobs.get(id); if (!j || !isOver(j)) return true; const d = doneOn(data, id).date; return !d || (to !== null && d > to); };
    const completed = money.contracts.filter((c) => doneHere(c.projectId));
    const doneRevenue = completed.reduce((s, c) => s + c.contractCents, 0);
    const doneCost = completed.reduce((s, c) => s + jobCost(data, c.projectId), 0);
    const deposits = income.filter((r) => openAtEnd(r.projectId)).reduce((s, r) => s + r.amountCents, 0);
    const bankOut = (money.bankOut ?? []).filter((r) => !view.status && inPeriod(r.date)).reduce((s, r) => s + r.amountCents, 0);
    const pctOf = (part, whole) => (whole ? ` · ${Math.round((part / whole) * 100)}%` : '');
    out.highlights = [
      ['Revenue · completed jobs', big(doneRevenue), 'profit-job', 'ok', [['Deposits received', big(deposits)], ['Total received', big(revenue)]]],
      ['Costs · completed jobs', big(doneCost), 'profit-job', '', [view.status ? ['Total costs', big(spent)] : ['Money out of the bank', big(bankOut)]]],
      ['Profit · completed jobs', `${big(doneRevenue - doneCost)}${pctOf(doneRevenue - doneCost, doneRevenue)}`, 'profit-job', doneRevenue - doneCost < 0 ? 'bad' : 'ok', [['All received less all costs', `${big(revenue - spent)}${pctOf(revenue - spent, revenue)}`]]],
      ['Billed, waiting', big(waitingTotal), 'waiting', ''],
      ['Open contracts', big(activeContracts.reduce((s, c) => s + c.contractCents, 0)), 'contracts', ''],
      ['Change orders', big(changes.reduce((s, c) => s + c.amountCents, 0)), 'change-orders', ''],
    ];

    const overhead = costs.filter((r) => !r.projectId);
    // Profit comes first on Reports (owner, 2026-12-18: "Add profit by job report"); the groups show in the order added.
    // Profit per job counts everything to date, whatever the period (a job's profit is not a monthly figure): the contract
    // (which change-order lines already raise) less all its costs, as on the job's Money tab; the month view is cash in less cash out.
    // Costs come from Money > Job costs, which counts each dollar once across the labor sheet, the AMEX ledger, checks and
    // QuickBooks (owner, 2026-12-18: UPS 8157 showed $287,788 here against $187,500 on the job, because adding the cost
    // rows below counts a check twice when QuickBooks holds it under another number or amount). The rows are the fallback. (a job's profit is not a monthly figure); the month view is cash in less cash out.
    // Profit by job has its own status (reportsView.profitStatus): by default only the jobs completed in the period
    // (owner, 2026-12-23: "should only show jobs that were completed in December unless I change the status to all").
    // A job's numbers stay to date either way; the period only picks which completed jobs are listed. A row opens the
    // job's P&L (jobPnl), not the job.
    const profitOk = (id) => {
      const j = jobs.get(id);
      if (!j) return false;
      if (view.profitStatus === 'done') { const d = doneOn(data, id); return isOver(j) && Boolean(d.date) && inPeriod(d.date); }
      return !view.profitStatus || j.groupId === view.profitStatus;
    };
    const jobProfit = money.contracts.filter((c) => profitOk(c.projectId)).map((c) => ({ id: c.projectId, contract: c.contractCents, cost: jobCost(data, c.projectId) })).sort((a, b) => (b.contract - b.cost) - (a.contract - a.cost));
    const margin = (j) => (j.contract ? `${Math.round(((j.contract - j.cost) / j.contract) * 100)}%` : '');
    add('profit-job', 'Profit', 'Profit by job', cash(jobProfit.reduce((s, j) => s + j.contract - j.cost, 0)), jobProfit.map((j) => {
      const d = doneOn(data, j.id);
      return {
        label: name(j.id),
        sub: [margin(j) && `${margin(j)} margin`, `${cash(j.contract)} contract`, `${cash(j.cost)} costs`, view.profitStatus === 'done' && d.date && `completed ${day(d.date)}${d.guessed ? ' (last payment)' : ''}`].filter(Boolean).join(' · '),
        amount: cash(j.contract - j.cost),
        href: `#/reports/profit-job/${j.id}`,
        cells: [name(j.id), cash(j.contract), cash(j.cost), cash(j.contract - j.cost), margin(j), d.date ?? ''],
      };
    }), ['Job', 'Contract', 'Costs', 'Profit', 'Margin', 'Completed']);
    const months = [...new Set([...income, ...costs].map((r) => (r.date ?? '').slice(0, 7)))].sort().reverse();
    const inMonth = (rows, k) => rows.filter((r) => (r.date ?? '').slice(0, 7) === k).reduce((s, r) => s + r.amountCents, 0);
    add('profit-month', 'Profit', 'Profit by month (received less costs)', cash(revenue - spent), months.map((k) => ({ label: k ? monthName(k) : 'No date', sub: `${cash(inMonth(income, k))} in · ${cash(inMonth(costs, k))} out`, amount: cash(inMonth(income, k) - inMonth(costs, k)), cells: [k || 'No date', cash(inMonth(income, k)), cash(inMonth(costs, k)), cash(inMonth(income, k) - inMonth(costs, k))] })), ['Month', 'Received', 'Costs', 'Profit']);
    const cashByJob = [...new Set([...income, ...costs.filter((r) => r.projectId)].map((r) => r.projectId))].map((id) => ({ id, inn: income.filter((r) => r.projectId === id).reduce((s, r) => s + r.amountCents, 0), outt: costs.filter((r) => r.projectId === id).reduce((s, r) => s + r.amountCents, 0) })).sort((a, b) => (b.inn - b.outt) - (a.inn - a.outt));
    add('cash-job', 'Profit', 'Cash in and out by job', cash(revenue - overhead.reduce((s, r) => s + r.amountCents, 0) - cashByJob.reduce((s, j) => s + j.outt, 0)), cashByJob.map((j) => ({ label: name(j.id), sub: `${cash(j.inn)} in · ${cash(j.outt)} out`, amount: cash(j.inn - j.outt), href: href(j.id), cells: [name(j.id), cash(j.inn), cash(j.outt), cash(j.inn - j.outt)] })), ['Job', 'Received', 'Costs', 'Net']);

    add('revenue-job', 'Revenue', 'Revenue by job', cash(revenue), lines(sumBy(income, (r) => r.projectId), name, href, (v) => `${v.count} ${v.count === 1 ? 'payment' : 'payments'}`), ['Job', 'Payments', 'Received']);
    add('revenue-month', 'Revenue', 'Revenue by month', cash(revenue), lines(new Map([...sumBy(income, (r) => (r.date ?? '').slice(0, 7))].sort((a, b) => b[0].localeCompare(a[0]))), (k) => (k ? monthName(k) : 'No date')), ['Month', 'Payments', 'Received']);
    add('revenue-client', 'Revenue', 'Revenue by client', cash(revenue), lines(sumBy(income, (r) => jobs.get(r.projectId)?.clientName || 'No client'), (k) => k), ['Client', 'Payments', 'Received']);
    add('revenue-method', 'Revenue', 'Revenue by how it was paid', cash(revenue), lines(sumBy(income, (r) => r.method), (k) => (k === 'books' ? 'QuickBooks invoices' : PAID_BY[k] ?? 'Other')), ['Paid by', 'Payments', 'Received']);
    add('revenue-list', 'Revenue', 'Every payment received', String(income.length), [...income].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).map((r) => ({ label: name(r.projectId), sub: [r.title, r.date && day(r.date)].filter(Boolean).join(' · '), amount: cash(r.amountCents), href: href(r.projectId) })), ['Job', 'Payment', 'Amount']);

    add('costs-job', 'Costs', 'Costs by job', cash(spent), lines(sumBy(costs, (r) => r.projectId), (k) => (k ? name(k) : 'No job (overhead)'), href), ['Job', 'Entries', 'Cost']);
    add('costs-month', 'Costs', 'Costs by month', cash(spent), lines(new Map([...sumBy(costs, (r) => (r.date ?? '').slice(0, 7))].sort((a, b) => b[0].localeCompare(a[0]))), (k) => (k ? monthName(k) : 'No date')), ['Month', 'Entries', 'Cost']);
    add('costs-paidby', 'Costs', 'Costs by who paid', cash(spent), lines(sumBy(costs, (r) => r.paidBy || 'Not said'), (k) => k), ['Paid by', 'Entries', 'Cost']);
    add('costs-category', 'Costs', 'Costs by category', cash(spent), lines(sumBy(costs, (r) => r.category || (r.source === 'cost' ? 'Job costs' : 'No category')), (k) => k), ['Category', 'Entries', 'Cost']);
    add('costs-payee', 'Costs', 'Costs by payee or item', cash(spent), lines(sumBy(costs, (r) => r.title), (k) => k), ['Payee or item', 'Entries', 'Cost']);
    add('costs-source', 'Costs', 'Costs by where they were entered', cash(spent), lines(sumBy(costs, (r) => r.source), (k) => ({ cost: 'Typed on the job', check: 'Check register', sub: 'Sub payments', books: 'QuickBooks', labor: 'Labor sheet', card: 'AMEX card' })[k] ?? 'Other'), ['Source', 'Entries', 'Cost']);
    add('costs-top', 'Costs', 'Largest costs', cash(spent), [...costs].sort((a, b) => b.amountCents - a.amountCents).slice(0, 50).map((r) => ({ label: r.title, sub: [r.projectId ? name(r.projectId) : 'No job', r.date && day(r.date), r.paidBy].filter(Boolean).join(' · '), amount: cash(r.amountCents), href: href(r.projectId) })), ['Cost', 'Job', 'Amount']);
    add('overhead', 'Costs', 'Overhead (costs with no job)', cash(overhead.reduce((s, r) => s + r.amountCents, 0)), overhead.map((r) => ({ label: r.title, sub: [r.category, r.date && day(r.date)].filter(Boolean).join(' · '), amount: cash(r.amountCents) })), ['Cost', 'Detail', 'Amount']);


    add('waiting', 'Billing', 'Waiting on payment (now)', cash(waitingTotal), [...waiting].sort((a, b) => (a.billedOn ?? '').localeCompare(b.billedOn ?? '')).map((l) => ({ label: name(l.projectId), sub: [l.title, l.billedOn && `billed ${day(l.billedOn)}`, l.billedOn && `${daysBetween(l.billedOn, now)} days`].filter(Boolean).join(' · '), amount: cash(l.amountCents), href: href(l.projectId), cells: [name(l.projectId), l.title, l.billedOn ?? '', cash(l.amountCents)] })), ['Job', 'Line', 'Billed', 'Owed']);
    const ages = [['0 to 30 days', 0, 30], ['31 to 60 days', 31, 60], ['61 to 90 days', 61, 90], ['Over 90 days', 91, Infinity]];
    add('aging', 'Billing', 'Waiting on payment by age', cash(waitingTotal), ages.map(([label, lo, hi]) => { const inAge = waiting.filter((l) => { const d = l.billedOn ? daysBetween(l.billedOn, now) : 0; return d >= lo && d <= hi; }); return { label, sub: `${inAge.length} ${inAge.length === 1 ? 'line' : 'lines'}`, amount: cash(inAge.reduce((s, r) => s + r.amountCents, 0)) }; }), ['Age', 'Lines', 'Owed']);
    add('unbilled', 'Billing', 'Not billed yet (now)', cash(unbilled.reduce((s, r) => s + r.amountCents, 0)), unbilled.map((l) => ({ label: name(l.projectId), sub: l.isChangeOrder ? `${l.title} · Change order` : l.title, amount: cash(l.amountCents), href: href(l.projectId) })), ['Job', 'Line', 'Amount']);
    add('change-orders', 'Billing', 'Change orders', cash(changes.reduce((s, c) => s + c.amountCents, 0)), changes.map((l) => ({ label: name(l.projectId), sub: [l.title, l.receivedOn ? 'Received' : l.billedOn ? 'Billed' : 'Not billed'].join(' · '), amount: cash(l.amountCents), href: href(l.projectId) })), ['Job', 'Change order', 'Amount']);
    const paidOf = sumBy(money.income.filter((r) => jobOk(r.projectId)), (r) => r.projectId);
    const contractRows = money.contracts.filter((c) => jobOk(c.projectId) && jobs.has(c.projectId)).sort((a, b) => b.contractCents - a.contractCents);
    add('contracts', 'Billing', 'Contract value and what is left to collect', cash(contractRows.reduce((s, c) => s + c.contractCents, 0)), contractRows.map((c) => { const got = paidOf.get(c.projectId)?.total ?? 0; return { label: name(c.projectId), sub: `${cash(got)} received · ${cash(Math.max(c.contractCents - got, 0))} to collect`, amount: cash(c.contractCents), href: href(c.projectId), cells: [name(c.projectId), cash(c.contractCents), cash(got), cash(Math.max(c.contractCents - got, 0))] }; }), ['Job', 'Contract', 'Received', 'To collect']);
    const bids = money.estimates.filter((e) => jobOk(e.projectId) && jobs.has(e.projectId)).sort((a, b) => b.totalCents - a.totalCents);
    add('estimates', 'Billing', 'Estimates and bids', cash(bids.reduce((s, e) => s + e.totalCents, 0)), bids.map((e) => ({ label: name(e.projectId), sub: [e.kind === 'firm' ? 'Firm' : 'Budget', e.sizeSf && `${e.sizeSf} SF`, e.sizeSf && `${cash(Math.round(e.totalCents / e.sizeSf))} per SF`, e.dueDate && `due ${day(e.dueDate)}`, contractOf.has(e.projectId) ? 'Has a contract' : 'No contract yet'].filter(Boolean).join(' · '), amount: cash(e.totalCents), href: href(e.projectId) })), ['Job', 'Detail', 'Bid']);
  }

  // Work: where jobs and their steps stand. Archived jobs are left out.
  const live = work.jobs.filter((j) => !j.archived && (!view.status || j.groupId === view.status));
  const liveIds = new Set(live.map((j) => j.id));
  const steps = work.tasks.filter((t) => liveIds.has(t.projectId));
  const open = steps.filter((t) => !t.isDone);
  const late = open.filter((t) => t.dueDate && t.dueDate < now);
  const lateBy = sumBy(late, (t) => t.projectId, () => 1);
  add('late', 'Work', 'Late steps by job (now)', String(late.length), [...lateBy].map(([id, v]) => ({ label: name(id), sub: `${v.rows.slice(0, 3).map((t) => t.title).join(', ')}${v.count > 3 ? ` +${v.count - 3}` : ''} · oldest ${day(v.rows[0].dueDate)}`, amount: String(v.count), href: href(id) })), ['Job', 'Steps', 'Late']);
  add('late-list', 'Work', 'Every late step (now)', String(late.length), late.map((t) => ({ label: t.title, sub: `${name(t.projectId)} · ${daysBetween(t.dueDate, now)} days late`, amount: day(t.dueDate), href: href(t.projectId) })), ['Step', 'Job', 'Due']);
  const soon = open.filter((t) => t.dueDate && t.dueDate >= now && t.dueDate <= addDays(now, 30));
  add('coming', 'Work', 'Coming up in 30 days', String(soon.length), soon.map((t) => ({ label: t.title, sub: name(t.projectId), amount: weekday(t.dueDate), href: href(t.projectId) })), ['Step', 'Job', 'Due']);
  const undated = open.filter((t) => !t.dueDate);
  add('undated', 'Work', 'Open steps with no date', String(undated.length), [...sumBy(undated, (t) => t.projectId, () => 1)].map(([id, v]) => ({ label: name(id), sub: v.rows.slice(0, 3).map((t) => t.title).join(', '), amount: String(v.count), href: href(id) })), ['Job', 'Steps', 'Count']);
  add('progress', 'Work', 'Steps done by job', `${steps.filter((t) => t.isDone).length} of ${steps.length}`, live.map((j) => { const mine = steps.filter((t) => t.projectId === j.id); const done = mine.filter((t) => t.isDone).length; return { label: j.name, sub: mine.length ? `${Math.round((done / mine.length) * 100)}% done` : 'No steps', amount: `${done} of ${mine.length}`, href: href(j.id) }; }), ['Job', 'Progress', 'Done']);
  const count = (keyOf, title, key, labelOf) => add(key, 'Jobs', title, String(live.length), [...sumBy(live, keyOf, () => 1)].map(([k, v]) => ({ label: labelOf(k), sub: v.rows.slice(0, 3).map((j) => j.name).join(', ') + (v.count > 3 ? ` +${v.count - 3}` : ''), amount: String(v.count) })), ['Group', 'Jobs', 'Count']);
  count((j) => j.groupId, 'Jobs by status', 'jobs-status', (k) => labelById(labels, k)?.label ?? 'No status');
  count((j) => j.phaseId, 'Jobs by phase', 'jobs-phase', (k) => labelById(labels, k)?.label ?? 'No phase');
  count((j) => j.clientName, 'Jobs by client', 'jobs-client', (k) => k || 'No client');
  count((j) => [j.city, j.state].filter(Boolean).join(', '), 'Jobs by city', 'jobs-city', (k) => k || 'No city');
  const starting = live.filter((j) => inPeriod(j.startDate)).sort((a, b) => (a.startDate ?? '').localeCompare(b.startDate ?? ''));
  add('jobs-starting', 'Jobs', 'Jobs starting in the period', String(starting.length), starting.map((j) => ({ label: j.name, sub: [j.clientName, j.city].filter(Boolean).join(' · '), amount: j.startDate ? day(j.startDate) : '', href: href(j.id) })), ['Job', 'Detail', 'Starts']);
  const gaps = live.map((j) => ({ j, missing: [!j.startDate && 'no construction date', !steps.some((t) => t.projectId === j.id) && 'no steps', !j.address && 'no address', !j.clientName && 'no client', money && !money.contracts.some((c) => c.projectId === j.id) && 'no contract amount'].filter(Boolean) })).filter((x) => x.missing.length > 0 && !isOver(x.j));
  add('gaps', 'Jobs', 'Jobs missing something', String(gaps.length), gaps.map((x) => ({ label: x.j.name, sub: x.missing.join(', '), amount: String(x.missing.length), href: href(x.j.id) })), ['Job', 'Missing', 'Count']);
  return out;
}

/** The period and status pickers, shared by the list of reports and an opened report. */
function reportFilters(labels, redraw, profit = false) {
  const pick = (label, value, options, onPick) => {
    const select = el('select', { 'aria-label': label, onchange: () => { onPick(select.value); redraw(); } }, options.map(([v, words]) => el('option', { value: v, selected: v === value }, words)));
    return el('span', { class: 'pill pick-over' }, el('span', {}, options.find(([v]) => v === value)?.[1] ?? label), select);
  };
  return el(
    'div',
    { class: 'rp-filters' },
    periodBar(reportsView.period, redraw),
    // Profit by job and a job's P&L use their own status, "Completed in <period>" first (reportsView.profitStatus).
    profit
      ? pick('Status', reportsView.profitStatus, [['done', `Completed in ${periodWords()}`], ['', 'All statuses'], ...byLabel(ofKind(labels, 'group')).map((g) => [g.id, g.label])], (v) => { reportsView.profitStatus = v; })
      : pick('Status', reportsView.status, [['', 'All statuses'], ...byLabel(ofKind(labels, 'group')).map((g) => [g.id, g.label])], (v) => { reportsView.status = v; }),
  );
}

/** Saves a report as a .csv file, which Excel and Google Sheets open. Made in the browser; nothing is stored. */
function downloadCsv(title, lines) {
  const cell = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const blob = new Blob([`﻿${lines.map((l) => l.map(cell).join(',')).join('\r\n')}`], { type: 'text/csv' });
  const link = el('a', { href: URL.createObjectURL(blob), download: `${title}.csv` });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

/**
 * One job's profit and loss (Reports > Profit by job > a job; owner, 2026-12-23: "give me a P&L type of report" instead
 * of the job page). Income: the contract as signed, its change orders, what was received and what is left to collect.
 * Costs: to date, by category, from the rows that count each dollar once (labor sheet, AMEX ledger, checks, QuickBooks
 * bills, costs typed on the job); if Money > Job costs counts a different total, the difference shows as its own line
 * so the total always matches the job's Money tab. Then gross profit and margin, and every cost line by category.
 * Amounts are cents. Reads only what reportData loaded; nothing is changed.
 */
function jobPnl(me, data, id) {
  const { money, jobs, labels, isOver } = data;
  const job = jobs.get(id);
  const back = { href: '#/reports/profit-job', label: 'Profit by job' };
  if (!job || !money) {
    return show(header('Job P&L', me, back), nav('reports'), el('main', { class: 'main' }, notice(money ? 'That job is not there any more.' : 'Your role does not show money.', 'error')));
  }
  const cash = (cents) => dollars(cents);
  const contract = money.contracts.find((c) => c.projectId === id)?.contractCents ?? 0;
  const changes = money.lines.filter((l) => l.projectId === id && l.isChangeOrder);
  const changeTotal = changes.reduce((t, l) => t + l.amountCents, 0);
  // The contract amount already includes its change orders, so the signed contract is what is left without them.
  const signed = changeTotal && contract - changeTotal >= 0 ? contract - changeTotal : contract;
  const received = money.income.filter((r) => r.projectId === id).reduce((t, r) => t + r.amountCents, 0);
  const SOURCE = { labor: 'Labor', card: 'Card purchases', check: 'Checks', sub: 'Subcontractors', books: 'QuickBooks bills', cost: 'Typed on the job' };
  const rows = money.costs.filter((r) => r.projectId === id);
  const byCategory = sumBy(rows, (r) => r.category || SOURCE[r.source] || 'Other');
  const listed = rows.reduce((t, r) => t + r.amountCents, 0);
  const total = jobCost(data, id);
  const gap = total - listed;
  const profit = contract - total;
  const pct = (part) => (contract ? `${Math.round((part / contract) * 100)}%` : '');
  const status = labelById(labels, job.groupId)?.label;
  const done = doneOn(data, id);
  const line = (label, cents, opts = {}) => el('div', { class: `js-row rp-row pl-line${opts.sub ? ' pl-sub' : ''}${opts.total ? ' pl-total' : ''}` },
    el('span', { class: 'js-words' }, label, opts.note && el('small', {}, opts.note)),
    el('b', { class: `rp-amt${opts.bad ? ' bad' : ''}` }, cents === null ? '' : cash(cents)));
  const csv = [['Line', 'Amount'], ['Signed contract', cash(signed)], ['Change orders', cash(changeTotal)], ['Contract total', cash(contract)],
    ...[...byCategory].map(([k, v]) => [`Cost: ${k}`, cash(v.total)]), ...(Math.abs(gap) >= 100 ? [['Cost: counted once across sources', cash(gap)]] : []),
    ['Total costs', cash(total)], ['Gross profit', cash(profit)], ['Margin', pct(profit)], ['Received to date', cash(received)], ['Left to collect', cash(Math.max(contract - received, 0))]];
  show(
    header(`${job.name} P&L`, me, back),
    nav('reports'),
    el('main', { class: 'main pl-doc' },
      // Print / PDF (owner, 2026-12-23: "printable 8.5x11 pdf"): the browser's print dialog, Save as PDF being one of its
      // printers; the print styles (styles.css, "Job P&L on paper") lay it on US Letter without the app around it, under
      // a heading that only shows on paper. The saved PDF is named after the page title, so it is set while printing.
      el('div', { class: 'pl-paper-head' },
        el('b', {}, session.current.companyName),
        el('h1', {}, `${job.name}: profit and loss`),
        el('small', {}, `Printed ${day(today())}`)),
      el('div', { class: 'rp-top' },
        el('p', { class: 'meta pl-meta' }, [done.date && isOver(job) ? `${status ?? 'Completed'} ${day(done.date)}${done.guessed ? ' (date of last payment)' : ''}` : status, 'to date'].filter(Boolean).join(' · ')),
        iconButton('print', 'Print / PDF', { class: 'no-print', onclick: () => {
          const before = document.title;
          document.title = `${job.name} P&L`;
          window.addEventListener('afterprint', () => { document.title = before; }, { once: true });
          window.print();
        } }),
        iconButton('down', `Download ${job.name} P&L for Excel`, { class: 'no-print', onclick: () => downloadCsv(`${job.name} P&L`, csv) })),
      // The headline first (owner, 2026-12-24, the approved mockup): gross profit in the highlighted box, margin in a pill.
      el('section', { class: 'pl-hero', 'aria-label': 'Gross profit' },
        el('span', { class: 'pl-hero-words' }, el('small', {}, 'Gross profit'), el('b', { class: profit < 0 ? 'bad' : '' }, cash(profit))),
        contract > 0 && el('span', { class: 'pl-pill' }, `${pct(profit)} margin`)),
      el('section', { class: 'card job-sum', 'aria-label': 'Income' },
        el('h2', { class: 'jc-lab pl-head' }, 'Income'),
        line('Signed contract', signed, { sub: true }),
        line('Change orders', changeTotal, { sub: true, note: changes.length ? `${changes.length} ${changes.length === 1 ? 'change order' : 'change orders'}` : '' }),
        line('Contract total', contract, { total: true })),
      el('section', { class: 'card job-sum', 'aria-label': 'Costs' },
        el('h2', { class: 'jc-lab pl-head' }, 'Costs'),
        [...byCategory].map(([k, v]) => line(k, v.total, { sub: true, note: `${v.count} ${v.count === 1 ? 'entry' : 'entries'} · ${pct(v.total)}` })),
        Math.abs(gap) >= 100 && line('Counted once across sources', gap, { sub: true, note: 'so the total matches the job’s Money tab' }),
        rows.length === 0 && !gap && el('p', { class: 'meta' }, 'No costs yet.'),
        line('Total costs', total, { total: true, note: pct(total) })),
      el('section', { class: 'card job-sum', 'aria-label': 'Collected' },
        line('Received to date', received, { sub: true }),
        line('Left to collect', Math.max(contract - received, 0), { sub: true })),
      rows.length > 0 && el('h2', { class: 'jc-sec' }, el('span', {}, 'Every cost'), el('span', {}, String(rows.length))),
      rows.length > 0 && el('section', { class: 'card job-sum', 'aria-label': 'Every cost' },
        [...byCategory].flatMap(([k, v]) => [
          el('small', { class: 'jc-lab pl-cat' }, `${k} · ${cash(v.total)}`),
          ...[...v.rows].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).map((r) => line(r.title || k, r.amountCents, { sub: true, note: [r.date && day(r.date), r.paidBy].filter(Boolean).join(' · ') })),
        ])),
      el('p', { class: 'meta no-print' }, el('a', { class: 'link', href: `#/jobs/${id}` }, `Open ${job.name}`)),
    ),
  );
}

async function reportsScreen(me, key, jobId = null) {
  const data = await reportData(me);
  if (key === 'profit-job' && jobId) return jobPnl(me, data, jobId);
  const draw = () => {
    const all = buildReports(data, reportsView);
    const one = key && all.find((r) => r.key === key);
    const row = (r) => {
      const inside = [el('span', { class: 'js-words' }, r.label, r.sub && el('small', {}, r.sub)), r.amount && el('b', { class: 'rp-amt' }, r.amount)];
      return r.href ? el('a', { class: 'js-row rp-row', href: r.href }, inside, icon('chevDown')) : el('div', { class: 'js-row rp-row' }, inside);
    };
    if (one) {
      const printable = one.key === 'profit-job';
      return show(
        header(one.title, me, { href: '#/reports', label: 'All reports' }),
        nav('reports'),
        el(
          'main',
          { class: printable ? 'main pl-doc' : 'main' },
          // Profit by job prints on US Letter too (owner, 2026-12-23), with the same print styles as a job's P&L
          // (styles.css, "Job P&L on paper"): a heading naming the period and status, no filters or app around it.
          printable && el('div', { class: 'pl-paper-head' },
            el('b', {}, session.current.companyName),
            el('h1', {}, one.title),
            el('small', {}, `${reportsView.profitStatus === 'done' ? `Completed in ${periodWords()}` : `${periodWords()} · ${labelById(data.labels, reportsView.profitStatus)?.label ?? 'All statuses'}`} · printed ${day(today())}`)),
          el('div', { class: 'rp-top no-print' }, reportFilters(data.labels, draw, printable),
            // Print and Download are stacked icons so the period picker keeps the row's width on a phone (owner, 2026-12-23).
            el('div', { class: 'rp-acts' },
              printable && iconButton('print', 'Print / PDF', { onclick: () => {
                const before = document.title;
                document.title = `${one.title} ${periodWords()}`;
                window.addEventListener('afterprint', () => { document.title = before; }, { once: true });
                window.print();
              } }),
              iconButton('down', `Download ${one.title} for Excel`, { onclick: () => downloadCsv(one.title, one.csv) }))),
          el('section', { class: 'card job-sum', 'aria-label': one.title }, el('div', { class: 'js-row rp-total' }, el('small', { class: 'jc-lab' }, 'Total'), el('b', { class: 'rp-amt' }, one.value)), one.rows.length === 0 ? el('p', { class: 'meta' }, 'Nothing for this period.') : one.rows.map(row)),
        ),
      );
    }
    const groups = [...new Set(all.map((r) => r.group))];
    show(
      header('Reports', me),
      nav('reports'),
      el(
        'main',
        { class: 'main' },
        reportFilters(data.labels, draw),
        all.highlights && el('div', { class: 'db-tiles', 'aria-label': 'Highlights' }, all.highlights.map(([label, value, to, tone, subs]) => el('a', { class: `db-tile ${tone}`.trim(), href: `#/reports/${to}` }, el('b', {}, value), el('small', {}, label),
          subs && el('span', { class: 'db-sub' }, subs.map(([words, amount]) => el('span', {}, el('small', {}, words), el('strong', {}, amount))))))),
        groups.flatMap((g) => [
          el('h2', { class: 'jc-sec' }, el('span', {}, g), el('span', {}, String(all.filter((r) => r.group === g).length))),
          el('section', { class: 'card job-sum', 'aria-label': g }, all.filter((r) => r.group === g).map((r) => el('a', { class: 'js-row rp-row', href: `#/reports/${r.key}` }, el('span', { class: 'js-words' }, r.title), el('b', { class: 'rp-amt' }, r.value), icon('chevDown')))),
        ]),
      ),
    );
  };
  draw();
}

/**
 * The first screen for crew and outside collaborators, and everyone's
 * overview: money for a chosen period (month, year to date or last year; only
 * with financials.view), what is due today, what is late (one line per job)
 * and the week ahead. People limited to their assigned jobs see only those; the database
 * decides. Jobs that are over (archived, or a closed/completed status or
 * phase) are left out of Late, so finished jobs' old steps do not bury live work.
 */

// The Dashboard's money period: one month ('2026-12'), the year so far or last year.
// Kept while the app is open so coming back to the Dashboard shows the same period.
// period: the shared period bar's { unit, offset, from, to }; see periodSpan.
const dashView = { period: { unit: 'month', offset: 0, from: '', to: '' } };

/**
 * What a person has acknowledged on Home: payments waiting and receipts they have seen, which then leave Home
 * (the Money section still lists them). Kept on this device, per company and person, as "pay:<id>" / "rx:<id>".
 */
const homeSeen = {
  key: () => `tectura.seen.${session?.current?.companyId}.${session?.user?.id}`,
  all() { try { return new Set(JSON.parse(localStorage.getItem(this.key()) || '[]')); } catch { return new Set(); } },
  add(id) { const seen = this.all(); seen.add(id); localStorage.setItem(this.key(), JSON.stringify([...seen].slice(-500))); },
};

async function dashboardScreen(me, message, loaded) {
  // Changing the period redraws from the rows already loaded; anything else loads afresh.
  const data = loaded ?? (await reportData(me));
  const { work, money, jobs, isOver } = data;
  const canTick = me.current.permissions.includes('projects.edit');
  const now = today();
  // Someone put on particular jobs sees those first; with none, everything they may see.
  const mineOnly = work.jobs.some((j) => j.mine) || me.current.jobScope === 'assigned';
  const live = work.jobs.filter((j) => !j.archived && (!mineOnly || j.mine));
  const liveIds = new Set(live.map((j) => j.id));
  const open = work.tasks.filter((t) => !t.isDone && t.dueDate && liveIds.has(t.projectId));
  // Today's list starts with what is overdue (tagged Late), oldest first, then today's steps by time of day.
  const late = open.filter((t) => t.dueDate < now && !isOver(jobs.get(t.projectId)));
  const byTime = (a, b) => (a.dueDate + (a.dueTime ?? '99')).localeCompare(b.dueDate + (b.dueTime ?? '99'));
  const dueToday = [...late, ...open.filter((t) => t.dueDate === now)].sort(byTime);
  // The time of day now, as HH:MM, to tell when one of today's timed steps has passed.
  const clockNow = `${String(new Date().getHours()).padStart(2, '0')}:${String(new Date().getMinutes()).padStart(2, '0')}`;
  // Home shows only what is late, due today or due tomorrow, so the list stays short.
  const tomorrow = open.filter((t) => t.dueDate === addDays(now, 1)).sort(byTime);
  const place = (j) => [j.city, j.state].filter(Boolean).join(', ');

  const step = (t, when) => {
    const j = jobs.get(t.projectId);
    return el(
      'div',
      { class: 'js-row' },
      canTick
        ? el('button', { type: 'button', class: 'jc-tick', 'aria-label': `Mark ${t.title} done`, title: 'Mark done', onclick: async () => { try { await api('PATCH', `/api/tasks/${t.id}`, { isDone: true }); toast(`Done: ${t.title}`); } catch (err) { toast(err.message); } dashboardScreen(me); } })
        : el('span', { class: 'jc-tick' }),
      el('a', { class: 'js-words', href: `#/jobs/${t.projectId}` }, t.title, el('small', {}, [j.name, when ?? (t.dueTime ? clock(t.dueTime) : place(j))].filter(Boolean).join(' · '))),
      // What makes a step stand out, in words: it is overdue, or it is a delivery (the same test the schedule uses).
      t.dueDate && (t.dueDate < now || (t.dueDate === now && t.dueTime && t.dueTime < clockNow)) ? el('span', { class: 'db-tag late' }, 'Late') : /(floor|fixture|deliver)/i.test(t.title) && el('span', { class: 'db-tag' }, 'Delivery'),
    );
  };
  const pct = (part, of) => (of > 0 ? `${Math.round((part / of) * 100)}%` : '0%');
  // Whole dollars from cents, for the narrow category lines.
  const whole = (cents) => `$${Math.round(cents / 100).toLocaleString()}`;
  // Money tiles for the chosen period. Received = money that came in during it; Cost = every cost dated in it. Amounts are cents.
  // Open ends (All time, a From–To with one date left empty) cover every day.
  const [from, to] = periodSpan(dashView.period).map((d, i) => d ?? (i ? '9999-12-31' : '0000-01-01'));
  const inPeriod = (d) => Boolean(d) && d >= from && d <= to;
  let revenue = 0;
  let received = 0;
  let billed = 0;
  let owed = 0;
  if (money) {
    // Outstanding = everything billed and still unpaid today, whatever the period: it is what is owed now.
    owed = money.lines.filter((l) => liveIds.has(l.projectId) && l.billedOn && !l.receivedOn).reduce((s, l) => s + l.amountCents - l.paidCents, 0) + money.openInvoices.filter((l) => liveIds.has(l.projectId)).reduce((s, l) => s + l.amountCents, 0);
    // Revenue = contract value (change orders are already inside the contract amount) of every job
    // awarded in the period, started or not. A job counts as awarded once it has a contract amount,
    // typed on the job or, failing that, the total of its QuickBooks invoices (the server sends
    // whichever applies). Its day is the awarded date, else its first QuickBooks invoice day, else
    // the construction date, else today (so a job with none is not lost: it shows in the current
    // month and year). Billed = everything billed so far on those
    // same jobs, whenever it was billed, so the share reaches 100% once they are fully billed. A
    // payment line received without being billed counts as billed; QuickBooks invoices count open and paid.
    const booksDay = new Map(money.contracts.map((c) => [c.projectId, c.booksDate]));
    const started = new Set(live.filter((j) => inPeriod(j.awardedOn ?? booksDay.get(j.id) ?? j.startDate ?? now)).map((j) => j.id));
    revenue = money.contracts.filter((c) => started.has(c.projectId)).reduce((s, c) => s + c.contractCents, 0);
    billed = money.lines.filter((l) => started.has(l.projectId) && (l.billedOn || l.receivedOn)).reduce((s, l) => s + l.amountCents, 0) + money.openInvoices.filter((l) => started.has(l.projectId)).reduce((s, l) => s + l.amountCents, 0) + money.income.filter((r) => r.method === 'books' && started.has(r.projectId)).reduce((s, r) => s + r.amountCents, 0);
    received = money.income.filter((r) => inPeriod(r.date)).reduce((s, r) => s + r.amountCents, 0);
  }
  const period = money && periodBar(dashView.period, () => dashboardScreen(me, null, data));
  // Receipts sent in by crew that nobody has looked over (people who see money only). Asked for once per visit.
  if (money && data.toReview === undefined) data.toReview = await api('GET', '/api/supplier-receipts/review').catch(() => []);
  // Calendar reminders that have gone off for this person with "Tectura" ticked (GET /api/reminders,
  // src/services/calendar.js), newest first; the check closes one (it comes back if its item moves and it goes off again).
  if (data.reminders === undefined) data.reminders = await api('GET', '/api/reminders').catch(() => []);
  const seen = homeSeen.all();
  const toReview = (data.toReview ?? []).filter((r) => !seen.has(`rx:${r.id}`));
  // Collections (owner, 2026-12-24, from the approved mock-up; replaces the Owed tile and the per-invoice "Waiting on
  // payment" list): what is billed and unpaid, grouped by job, oldest bill first, since the office follows up by job,
  // not by invoice. The same bills as the old Owed figure: the job's payment lines, and open QuickBooks invoices for jobs
  // without lines (reports.js sends those only for such jobs, so nothing counts twice). "30+ days" counts from the day
  // billed, not the due date: it is how long the client has had the bill. Amounts are cents.
  const bills = money ? [
    ...money.lines.filter((l) => liveIds.has(l.projectId) && l.billedOn && !l.receivedOn && l.amountCents > l.paidCents + (l.coveredCents ?? 0)).map((l) => ({ projectId: l.projectId, billedOn: l.billedOn, cents: l.amountCents - l.paidCents - (l.coveredCents ?? 0) })),
    ...money.openInvoices.filter((l) => liveIds.has(l.projectId)).map((l) => ({ projectId: l.projectId, billedOn: l.billedOn ?? now, cents: l.amountCents })),
  ] : [];
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const daysSince = (d) => Math.max(0, Math.round((Date.parse(now) - Date.parse(d)) / 86400000));
  const byJob = new Map();
  for (const b of bills) {
    const g = byJob.get(b.projectId) ?? { projectId: b.projectId, count: 0, cents: 0, oldest: b.billedOn };
    g.count += 1;
    g.cents += b.cents;
    if (b.billedOn < g.oldest) g.oldest = b.billedOn;
    byJob.set(b.projectId, g);
  }
  const owedJobs = [...byJob.values()].sort((a, b) => a.oldest.localeCompare(b.oldest));
  const lateOwed = bills.filter((b) => daysSince(b.billedOn) >= 30).reduce((sum, b) => sum + b.cents, 0);
  const canMark = me.current.permissions.includes('financials.edit');
  // The check on a payment or receipt: the person has seen it. A receipt is marked reviewed for everyone when they
  // may change money (POST /api/supplier-receipts/:id/reviewed); otherwise, and for payments, it leaves this person's Home.
  const ack = (key, words, after = null) => el('button', { type: 'button', class: 'hm-ack', 'aria-label': `Acknowledge ${words}`, title: 'Acknowledge', onclick: async () => {
    try { if (after) await after(); else homeSeen.add(key); } catch (err) { return toast(err.message); }
    dashboardScreen(me, null, data);
  } }, icon('check'));
  const first = (me.user?.fullName || me.signedInAs?.name || '').trim().split(/\s+/)[0];
  const hour = new Date().getHours();
  const greeting = `${hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening'}${first ? `, ${first}` : ''}`;
  // A payment or receipt: what it is (a link to its job) and its amount, with the acknowledge check at the right.
  const line = (href, words, under, amount, check) => el('div', { class: 'js-row hm-row' }, el('a', { class: 'js-words', href }, words, el('small', {}, under)), el('b', { class: 'hm-amt' }, amount), check);
  // Costs dated in the chosen period, every source counted once as Money counts them (cents).
  const spent = money ? money.costs.filter((r) => inPeriod(r.date)).reduce((s, r) => s + r.amountCents, 0) : 0;
  // Jobs under way: not archived and not finished (isOver), newest construction date first; each opens its job.
  const active = live.filter((j) => !isOver(j)).sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''));
  const status = (j) => labelById(data.labels, j.groupId)?.label;
  // A section: an uppercase heading with its count, then its rows in one card.
  const section = (label, count, rows, more) => el('section', { class: 'hm-sec', 'aria-label': label },
    el('h2', { class: 'hm-head' }, `${label} · ${count}`),
    el('div', { class: 'card hm-card' }, rows, more));
  const todayWords = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
  // Home (owner, 2026-12-24, from the approved olive mockup): the date and a greeting, the money for the period in three
  // tiles (Received highlighted, Costs), then Today, Collections (what is owed, by job), receipts to check and the
  // active jobs, each a card under its own heading. Every list is open; nothing hides behind a tap.
  show(
    header('Home', me),
    nav('dashboard'),
    el(
      'main',
      { class: 'main hm' },
      message,
      el('div', { class: 'hm-top' }, el('small', {}, todayWords), el('h1', { class: 'hm-hello' }, greeting)),
      money && period,
      money && el('div', { class: 'hm-money', 'aria-label': 'Money for the period' },
        el('a', { class: 'hm-tile hm-hi', href: '#/reports/revenue-list' }, el('small', {}, 'Received'), el('b', {}, whole(received))),
        el('a', { class: 'hm-tile', href: '#/reports/costs-job' }, el('small', {}, 'Costs'), el('b', {}, whole(spent)))),
      money && revenue > 0 && el('a', { class: 'hm-note', href: '#/reports/contracts' }, `${whole(revenue)} in new contracts · ${pct(billed, revenue)} billed`),
      data.reminders.length > 0 && section('Reminders', data.reminders.length,
        data.reminders.map((r) => el('div', { class: 'js-row hm-row' },
          el('span', { class: 'hm-bell', 'aria-hidden': 'true' }, icon('bell')),
          el('a', { class: 'js-words', href: r.item.href ?? '#/jobs' }, r.item.title,
            el('small', {}, [r.item.sub, day(r.item.date), r.item.time ? clock(r.item.time) : 'All day'].filter(Boolean).join(' · '))),
          el('button', { type: 'button', class: 'hm-ack', 'aria-label': `Close reminder: ${r.item.title}`, title: 'Close', onclick: async () => {
            try { await api('POST', `/api/reminders/${r.id}/dismiss`); data.reminders = data.reminders.filter((x) => x.id !== r.id); } catch (err) { return toast(err.message); }
            dashboardScreen(me, null, data);
          } }, icon('check'))))),
      section('Today', dueToday.length, [
        ...dueToday.map((t) => step(t)),
        dueToday.length === 0 && el('p', { class: 'hm-empty' }, 'Nothing late or due today.'),
        tomorrow.length > 0 && el('div', { class: 'hm-sub' }, `Tomorrow · ${tomorrow.length}`),
        ...tomorrow.map((t) => step(t)),
      ]),
      money && owedJobs.length > 0 && section('Collections', plural(owedJobs.length, 'job', 'jobs'), [
        el('div', { class: 'hm-coll' },
          el('a', { class: 'hm-cfig', href: '#/reports/waiting' }, el('small', {}, 'Outstanding'), el('b', {}, whole(owed)), el('small', {}, plural(bills.length, 'invoice', 'invoices'))),
          el('a', { class: 'hm-cfig late', href: '#/reports/waiting' }, el('small', {}, '30+ days since invoiced'), el('b', {}, whole(lateOwed)), el('small', {}, `${pct(lateOwed, owed)} of outstanding`))),
        ...owedJobs.slice(0, 5).map((g) => {
          const d = daysSince(g.oldest);
          const when = g.count === 1 ? `billed ${d === 0 ? 'today' : `${d} ${d === 1 ? 'day' : 'days'} ago`}` : `oldest ${d} ${d === 1 ? 'day' : 'days'}`;
          return el('a', { class: 'js-row hm-row hm-job', href: `#/jobs/${g.projectId}` },
            el('span', { class: 'js-words' }, jobs.get(g.projectId)?.name ?? 'Job', el('small', {}, `${plural(g.count, 'invoice', 'invoices')} · ${when}`)),
            el('b', { class: 'hm-amt' }, whole(g.cents)));
        }),
      ], owedJobs.length > 5 && el('a', { class: 'link hm-more', href: '#/reports/waiting' }, `See all ${owedJobs.length} jobs ›`)),
      money && toReview.length > 0 && section('Receipts to check', toReview.length,
        toReview.slice(0, 6).map((r) => line(r.projectId ? `#/jobs/${r.projectId}` : '#/money', r.supplier, [r.jobName, r.sentBy, r.reimbursement && 'Reimburse'].filter(Boolean).join(' · '), whole(r.totalCents),
          ack(`rx:${r.id}`, r.supplier, canMark ? async () => { await api('POST', `/api/supplier-receipts/${r.id}/reviewed`); data.toReview = data.toReview.filter((x) => x.id !== r.id); } : null))),
        toReview.length > 6 && el('a', { class: 'link hm-more', href: '#/money' }, `See all ${toReview.length} ›`)),
      active.length > 0 && section('Active jobs', active.length,
        active.slice(0, 8).map((j) => el('a', { class: 'js-row hm-row hm-job', href: `#/jobs/${j.id}` },
          el('span', { class: 'hm-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'js-words' }, j.name, el('small', {}, [status(j), place(j)].filter(Boolean).join(' · '))))),
        active.length > 8 && el('a', { class: 'link hm-more', href: '#/jobs' }, `See all ${active.length} ›`)),
    ),
  );
}

// --- Checks (the check register) ------------------------------------------------
// Every check the company writes, each tied to a job. Money, so only people
// with financials.view get here; the server enforces it (src/services/checks.js).
// Reads /api/checks, /api/checks/attachments and /api/projects (for the job
// list); writes /api/checks and /api/checks/:id.

// What the screen is showing: search text, job filter ('' all, 'none' no job,
// or a job id), the check being edited and whether the add form is open.
// status: '' all, 'outstanding', 'cleared' or 'noqb' (not in QuickBooks), from the chips or the Needs you tiles.
const checksView = { query: '', job: '', adding: false, status: '' };

/** "2026-12" -> "December", with the year when it is not this year. */
function monthName(ym) {
  const [y, m] = ym.split('-').map(Number);
  const options = { month: 'long' };
  if (y !== new Date().getFullYear()) options.year = 'numeric';
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, options);
}

/** The add / edit form for one check. Fields follow the spreadsheet register. */
/** A check's tags: its job (or why it has none), category, and where it stands with the bank and QuickBooks. */
function checkTags(c) {
  return el(
    'div',
    { class: 'row' },
        // A company running cost (payroll tax, rent…, src/services/company-expense.js) has no job on purpose: a plain
        // "Company" tag. Red "No job" is kept for job costs where the job is missing.
        // A crew paycheck split over several jobs (src/services/labor-splits.js): one chip per job with its share,
        // taken from the labor sheet lines that add up to the check; with no exact match, a plain "Labor sheet" tag,
        // as the sheet already counts that pay by job. Red "No job" is kept for costs where the job is missing.
        ...(c.projectId ? [el('a', { class: 'chip', href: `#/jobs/${c.projectId}` }, c.projectName)]
          : c.splitJobs ? [el('span', { class: 'chip' }, 'Split'), ...c.splitJobs.map((j) => el('a', { class: 'chip', href: `#/jobs/${j.projectId}`, title: `${dollars(j.cents)} of this check, from the labor sheet` }, `${j.name} ${dollars(j.cents)}`))]
            : c.laborSheet ? [el('span', { class: 'chip', title: 'The labor sheet counts this pay by job' }, 'Split · labor sheet')]
              : c.companyExpense ? [el('span', { class: 'chip' }, 'Company')] : [el('span', { class: 'chip off' }, 'No job')]),
        c.category && el('span', { class: 'chip tint' }, c.category),
        // Where the check stands with the bank and QuickBooks (src/services/accounting.js).
        // A voided check (0066) counts nowhere; one the bank cleared anyway is a problem.
        c.voided && el('span', { class: c.cleared ? 'chip off' : 'chip' }, c.cleared ? 'Void, but cleared' : `Void ${day(c.voidedOn)}`),
        !c.voided && (c.cleared ? el('span', { class: 'chip ok' }, `Cleared ${day(c.clearedOn)}`) : c.outstanding && el('span', { class: 'chip warn' }, 'Outstanding')),
        !c.voided && c.inQuickBooks === false && el('span', { class: 'chip warn' }, 'Not in QuickBooks'),
  );
}

function checkForm(check, jobs, onDone) {
  const input = (name, attrs = {}) => el('input', { name, value: check[name] ?? '', autocomplete: 'off', ...attrs });
  // Active jobs, plus the check's own job if that one has since been archived.
  const options = jobs.some((j) => j.id === check.projectId) || !check.projectId ? jobs : [...jobs, { id: check.projectId, name: check.projectName, jobNumber: check.jobNumber }];
  const job = el(
    'select',
    { name: 'projectId' },
    el('option', { value: '' }, 'No job'),
    options.map((j) => el('option', { value: j.id, selected: j.id === check.projectId }, j.jobNumber ? `${j.jobNumber} · ${j.name}` : j.name)),
  );
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const body = {
            checkDate: form.checkDate.value,
            checkNumber: form.checkNumber.value,
            payee: form.payee.value,
            amountCents: needDollars(form.amount.value, 'the amount'),
            category: form.category.value,
            description: form.description.value,
            invoice: form.invoice.value,
            projectId: job.value || null,
          };
          if (check.id) await api('PATCH', `/api/checks/${check.id}`, body);
          else await api('POST', '/api/checks', body);
          await onDone();
        });
      },
    },
    el('div', { class: 'grid-2' }, el('label', {}, 'Date', input('checkDate', { type: 'date', required: true, value: check.checkDate ?? today() })), el('label', {}, 'Check #', input('checkNumber', { maxlength: 20 }))),
    el('label', {}, 'Payable to', input('payee', { required: true, maxlength: 120 })),
    el('div', { class: 'grid-2' }, el('label', {}, 'Amount ($)', el('input', { name: 'amount', required: true, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', value: check.amountCents == null ? '' : (check.amountCents / 100).toFixed(2) })), el('label', {}, 'Category', input('category', { maxlength: 80 }))),
    el('label', {}, 'Job', job),
    el('div', { class: 'grid-2' }, el('label', {}, 'Description', input('description', { maxlength: 200 })), el('label', {}, 'Invoice', input('invoice', { maxlength: 60 }))),
    el(
      'div',
      { class: 'actions' },
      el('button', { type: 'submit', class: 'primary' }, 'Save'),
      el('button', { type: 'button', onclick: () => onDone() }, 'Cancel'),
      check.id && el('button', {
        type: 'button',
        onclick: async () => {
          if (!check.voided && !confirm(`Void check ${checkTitle(check)}? It stays in the register but counts nowhere.`)) return;
          try { await api('PATCH', `/api/checks/${check.id}`, { voided: !check.voided }); toast(check.voided ? 'Check is live again' : 'Check voided'); await onDone(); } catch (err) { toast(err.message); }
        },
      }, check.voided ? 'Undo void' : 'Void'),
    ),
  );
  return form;
}

/**
 * One check's own page (#/checks/<id>, owner 2026-12-14): its tags, its files, and the form to change, void or remove
 * it (money editors). Data: GET /api/checks and /api/checks/attachments, kept by the data layer.
 */
async function checkPage(me, id) {
  if (!me.current.permissions.includes('financials.view') || !has('checks')) return go('#/jobs');
  const canEdit = me.current.permissions.includes('financials.edit');
  const [checks, files, jobs] = await Promise.all([api('GET', '/api/checks'), api('GET', '/api/checks/attachments'), api('GET', '/api/projects')]);
  const c = checks.find((x) => x.id === id);
  const back = { href: '#/checks', label: 'Checks' };
  if (!c) return show(header('Check', me, back), nav('money'), el('main', { class: 'main narrow' }, el('p', { class: 'empty' }, 'This check is no longer in the register.')));
  const problem = el('div', {});
  const filed = clipFor({ files, reload: () => checkPage(me, id), fail: (err) => problem.replaceChildren(notice(err.message, 'error')) }, 'check', c.id, checkTitle(c), canEdit);
  const leave = () => go('#/checks');
  show(header(checkTitle(c), me, back), nav('money'), el('main', { class: 'main narrow' },
    problem,
    el('section', { class: 'card', 'aria-label': checkTitle(c) },
      el('div', { class: 'row' }, el('span', { class: 'name' }, checkTitle(c)), filed.clip, el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(c.amountCents))),
      checkTags(c),
      el('span', { class: 'meta' }, [day(c.checkDate), c.description, c.invoice && `Inv ${c.invoice}`].filter(Boolean).join(' · ')),
      filed.list),
    canEdit && el('section', { class: 'card', 'aria-label': `Change check ${checkTitle(c)}` }, checkForm(c, jobs, leave)),
    canEdit && el('button', { type: 'button', class: 'link danger', onclick: async () => {
      if (!confirm(`Remove the check "${checkTitle(c)}"?`)) return;
      try { await api('DELETE', `/api/checks/${c.id}`); toast('Check removed'); leave(); } catch (err) { toast(err.message); }
    } }, 'Remove this check')));
}

async function checksScreen(me, message) {
  if (!me.current.permissions.includes('financials.view') || !has('checks')) return go('#/jobs');
  const canEdit = me.current.permissions.includes('financials.edit');
  const [checks, files, jobs] = await Promise.all([api('GET', '/api/checks'), api('GET', '/api/checks/attachments'), api('GET', '/api/projects')]);
  const problem = el('div', {});
  const clips = { files, reload: redraw, fail: (err) => problem.replaceChildren(notice(err.message, 'error')) };
  const done = async () => {
    checksView.adding = false;
    await redraw();
  };

  // The checks left after the job filter and the search words.
  const matching = () => {
    const q = checksView.query.trim().toLowerCase();
    return checks.filter((c) => {
      // A split crew paycheck shows under each job it paid (splitJobs), and not under "No job".
      if (checksView.job === 'none' ? (c.projectId || c.splitJobs) : checksView.job && c.projectId !== checksView.job && !c.splitJobs?.some((j) => j.projectId === checksView.job)) return false;
      if (checksView.status === 'outstanding' && !c.outstanding) return false;
      if (checksView.status === 'cleared' && !c.cleared) return false;
      if (checksView.status === 'noqb' && (c.inQuickBooks || c.voided)) return false;
      if (checksView.status === 'voided' && !c.voided) return false;
      return !q || [c.payee, c.checkNumber, c.invoice, c.description, c.category, c.projectName, c.jobNumber].some((v) => (v ?? '').toLowerCase().includes(q));
    });
  };

  // One choice per job that has checks, plus "No job" when some are untagged, behind a filter icon in the search box.
  const jobsWithChecks = [...new Map([...checks.filter((c) => c.projectId).map((c) => [c.projectId, c.projectName]), ...checks.flatMap((c) => (c.splitJobs ?? []).map((j) => [j.projectId, j.name]))]).entries()];
  const jobPick = (jobsWithChecks.length > 0 || checks.some((c) => !c.projectId)) && filterIcon('Job', [['', 'All jobs'], ...jobsWithChecks, ...(checks.some((c) => !c.projectId) ? [['none', 'No job']] : [])], checksView.job, (v) => { checksView.job = v; redraw(); }, 'jobs');
  const chosen = checksView.job === 'none' ? 'No job' : jobsWithChecks.find(([id]) => id === checksView.job)?.[1];

  const search = el('input', {
    type: 'search',
    value: checksView.query,
    // The placeholder names the job chosen behind the filter icon.
    placeholder: chosen ? `${chosen} · search payee, check #` : 'Search payee, check #, invoice',
    'aria-label': 'Search checks',
    oninput: () => {
      checksView.query = search.value;
      list.replaceChildren(...groups());
    },
  });

  const card = (c) => {
    const filed = clipFor(clips, 'check', c.id, checkTitle(c), canEdit);
    const face = el(
      'section',
      { class: 'card', 'aria-label': checkTitle(c) },
      el('div', { class: 'row' }, el('span', { class: 'name' }, checkTitle(c)), filed.clip, el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(c.amountCents))),
      checkTags(c),
      el('span', { class: 'meta' }, [day(c.checkDate), c.description, c.invoice && `Inv ${c.invoice}`].filter(Boolean).join(' · ')),
      filed.list,
    );
    // A tap opens the check's own page (owner, 2026-12-14: "take it to another page"); links on the card (its job, its
    // files) still open what they name. An editor can also remove it by sliding the card.
    editOnHold(face, () => go(`#/checks/${c.id}`), { words: null });
    if (!canEdit) return face;
    const wrap = swipeToDelete(face, `Delete check ${checkTitle(c)}`, async () => {
      if (!confirm(`Remove the check "${checkTitle(c)}"?`)) return;
      await api('DELETE', `/api/checks/${c.id}`);
      await done();
    });
    wrap.classList.add('card-swipe');
    return wrap;
  };

  // Newest month first, each under its own total.
  const groups = () => {
    const rows = matching();
    if (rows.length === 0) return [el('p', { class: 'card meta center' }, checks.length === 0 ? 'No checks yet.' : 'No checks match.')];
    const months = [...new Set(rows.map((c) => c.checkDate.slice(0, 7)))];
    return months.flatMap((ym) => {
      const inMonth = rows.filter((c) => c.checkDate.startsWith(ym));
      return [
        el('div', { class: 'card sum total' }, el('span', {}, `${monthName(ym)} · ${inMonth.length === 1 ? '1 check' : `${inMonth.length} checks`}`), el('b', {}, dollars(inMonth.filter((c) => !c.voided).reduce((sum, c) => sum + c.amountCents, 0)))),
        ...inMonth.map(card),
      ];
    });
  };
  const list = el('div', { class: 'stack' }, groups());
  // Where checks stand with the bank and QuickBooks, with counts, behind a filter icon (owner, 2026-12-14: no rows of
  // buttons); it sits beside the Job filter in the search box.
  const statusPick = filterIcon('Status', [['', `All · ${checks.length}`], ['outstanding', `Outstanding · ${checks.filter((c) => c.outstanding).length}`], ['cleared', `Cleared · ${checks.filter((c) => c.cleared).length}`], ['noqb', `Not in QuickBooks · ${checks.filter((c) => !c.inQuickBooks && !c.voided).length}`], ...(checks.some((c) => c.voided) ? [['voided', `Voided · ${checks.filter((c) => c.voided).length}`]] : [])], checksView.status, (v) => { checksView.status = v; redraw(); }, 'check');

  show(
    header('Checks', me),
    nav('money'),
    moneyTabs('checks'),
    el(
      'main',
      { class: 'main' },
      message,
      el('div', { class: 'toolbar' }, el('span', { class: `search-wrap${jobPick ? ' two-filters' : ''}` }, search, statusPick, jobPick), canEdit && iconButton('plus', 'Add a check', { class: 'primary', 'aria-pressed': String(checksView.adding), onclick: () => { checksView.adding = !checksView.adding; redraw(); } })),
      canEdit && checksView.adding && el('section', { class: 'card', 'aria-label': 'Add a check' }, checkForm({ projectId: checksView.job && checksView.job !== 'none' ? checksView.job : null }, jobs, done)),
      problem,
      list,
    ),
  );
}

// --- Templates (Settings > Templates) -------------------------------------------
// A company's own wording: documents it sends for signature, and the emails
// Tectura sends for it. Fields are written {{Like this}}. Document fields are
// filled in here when a template is picked on a job; message fields are
// filled in by the server when the email goes out (src/services/templates.js,
// which also holds the same two field lists). Reads/writes /api/templates.

const DOCUMENT_FIELDS = ['Client', 'Client PM', 'Job name', 'Job number', 'Job address', 'Company', 'Company address', 'Today', 'Contract total', 'Amount', 'New contract total', 'Description'];
const MESSAGE_FIELDS = {
  signature_request: ['Client', 'Company', 'Document'],
  invoice: ['Client', 'Company', 'Job name', 'Invoice number', 'Payment', 'Amount'],
  milestone_reminder: ['Client', 'Company', 'Job name', 'Step', 'Date', 'Payment', 'Amount'],
  construction_schedule: ['Job name', 'Job number', 'Client', 'Coordinator', 'Company', 'Start', 'Start date', 'Start +1', 'Start +7', 'Floor delivery', 'Fixture delivery'],
};
const DOC_KIND_WORDS = { contract: 'Contract', change_order: 'Change order', other: 'Other document' };
// One field in braces. Global, so always use it with replace/match, never test().
const FIELD = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** Replaces the fields named in `values`; a field with no value stays as typed. */
function fillFields(text, values) {
  const lookup = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), v]));
  return text.replace(FIELD, (whole, name) => lookup.get(name.toLowerCase()) || whole);
}

/** Fills a document template with what the job already knows. */
function fillTemplate(text, job, money) {
  const place = [job.address, job.city, [job.state, job.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return fillFields(text, {
    Client: job.clientName,
    'Client PM': job.clientPm,
    'Job name': job.name,
    'Job number': job.jobNumber,
    'Job address': place,
    Company: session.current.companyName,
    // The company's own address from Settings > Company, on one line (a change order opens with it).
    'Company address': session.current.companyAddress,
    Today: new Date().toLocaleDateString(undefined, { dateStyle: 'long' }),
    'Contract total': money?.contractAmountCents != null ? dollars(money.contractAmountCents) : '',
  });
}

/** Fills {{Amount}} and {{New contract total}} once a change order amount is known. */
function fillAmounts(text, amountCents, contractCents) {
  if (amountCents == null) return text;
  return fillFields(text, { Amount: dollars(amountCents), 'New contract total': dollars((contractCents ?? 0) + amountCents) });
}

// Which list the Templates screen shows.
const templatesView = { tab: 'document' };

async function templatesScreen(me, which, message) {
  if (!me.current.permissions.includes('settings.manage') || !has('documents')) return go('#/settings');
  const templates = await api('GET', '/api/templates');
  const top = [header('Templates', me, { href: '#/settings', label: 'Settings' }), nav('settings')];

  if (which) {
    const adding = which === 'new';
    const t = adding ? { kind: 'document', name: '', docKind: 'other', body: '' } : templates.find((x) => x.id === which);
    if (!t) return go('#/settings/templates');
    const isMessage = t.kind === 'message';
    const text = el('textarea', { name: 'body', rows: 14, required: true, maxlength: 8000, 'aria-label': 'Text' }, t.body);
    // Puts the field where the cursor is, like typing it.
    const insert = (field) => {
      const at = text.selectionStart ?? text.value.length;
      text.setRangeText(`{{${field}}}`, at, text.selectionEnd ?? at, 'end');
      text.focus();
    };
    const preview = el('div', {});
    const showPreview = async () => {
      if (preview.firstChild) return preview.replaceChildren();
      let filled;
      if (isMessage) {
        filled = fillFields(text.value, { Client: 'Pat Client', Company: me.current.companyName, Document: 'Change order 1', 'Job name': 'UPS 6626', 'Invoice number': '1002', Payment: 'Start (40%)', Amount: '$44,000.00', Step: 'Construction start', Date: 'Jan 14, 2027' });
      } else {
        // A real job makes the preview honest: one with a client if there is one.
        const jobs = await api('GET', '/api/projects');
        const job = jobs.find((j) => j.clientName) ?? jobs[0];
        const money = job && me.current.permissions.includes('financials.view') && has('payments') ? await api('GET', `/api/projects/${job.id}/money`) : null;
        filled = job ? fillTemplate(text.value, job, money) : text.value;
      }
      preview.replaceChildren(el('section', { class: 'card', 'aria-label': 'Preview' }, el('h2', {}, 'Preview'), el('p', { class: 'notes' }, filled)));
    };
    const form = el(
      'form',
      {
        class: 'form',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(form, async () => {
            const body = { name: form.name.value, docKind: form.docKind?.value, subject: form.subject?.value, body: text.value };
            if (adding) await api('POST', '/api/templates', body);
            else await api('PATCH', `/api/templates/${t.id}`, body);
            go('#/settings/templates');
          });
        },
      },
      el('label', {}, 'Name', el('input', { name: 'name', required: true, maxlength: 80, value: t.name, autocomplete: 'off' })),
      isMessage
        ? el('label', {}, 'Subject', el('input', { name: 'subject', required: true, maxlength: 150, value: t.subject, autocomplete: 'off' }))
        : el('label', {}, 'Type', el('select', { name: 'docKind' }, Object.entries(DOC_KIND_WORDS).map(([value, words]) => el('option', { value, selected: value === t.docKind }, words)))),
      el(
        'div',
        { class: 'filters', role: 'group', 'aria-label': 'Insert a field' },
        (isMessage ? MESSAGE_FIELDS[t.slot] ?? [] : DOCUMENT_FIELDS).map((field) => el('button', { type: 'button', class: 'filter', onclick: () => insert(field) }, field)),
      ),
      el('label', {}, 'Text', text),
      el(
        'div',
        { class: 'actions' },
        el('button', { type: 'submit', class: 'primary' }, 'Save'),
        el('a', { class: 'button', href: '#/settings/templates' }, 'Cancel'),
        iconButton('external', 'Preview', { onclick: showPreview }),
      ),
    );
    return show(header(adding ? 'New template' : t.name, me, { href: '#/settings/templates', label: 'Templates' }), nav('settings'), el('main', { class: 'main' }, el('section', { class: 'card', 'aria-label': adding ? 'New template' : `Template ${t.name}` }, form), preview));
  }

  const tab = templatesView.tab;
  const pill = (key, words) => el('button', { type: 'button', class: 'filter', 'aria-pressed': String(tab === key), onclick: () => { templatesView.tab = key; redraw(); } }, words);
  const row = (t) =>
    el(
      'li',
      {},
      // A tap opens the template; a document template is removed by sliding its row (messages are fixed and cannot be removed).
      lineSwipe(t.kind !== 'message', `template ${t.name}`, [
        el(
          'a',
          { class: 'line', href: `#/settings/templates/${t.id}`, 'aria-label': `Edit template ${t.name}` },
          el('div', { class: 'what' }, el('b', {}, t.name), el('span', {}, t.kind === 'message' ? (t.slot === 'milestone_reminder' ? 'To owner and client' : t.slot === 'construction_schedule' ? 'Draft, 6 weeks before construction' : 'To client') : DOC_KIND_WORDS[t.docKind])),
          t.isStarter && el('span', { class: 'chip' }, 'Starter'),
        ),
      ], async () => {
        if (!confirm(`Remove the template "${t.name}"? Documents already sent keep their text.`)) return;
        await api('DELETE', `/api/templates/${t.id}`);
        redraw();
      }, 'face'),
    );
  const shown = templates.filter((t) => t.kind === tab);
  show(
    ...top,
    el(
      'main',
      { class: 'main' },
      message,
      el('div', { class: 'filters', role: 'group', 'aria-label': 'Show' }, pill('document', 'Documents'), pill('message', 'Messages')),
      el(
        'section',
        { class: 'card', 'aria-label': tab === 'message' ? 'Messages' : 'Documents' },
        el('div', { class: 'row' }, el('h2', {}, tab === 'message' ? 'Messages' : 'Documents'), el('span', { class: 'spacer' }), tab === 'document' && el('a', { class: 'icon-btn', href: '#/settings/templates/new', 'aria-label': 'Add a template', title: 'Add a template' }, icon('plus'))),
        el('ul', { class: 'lines', 'aria-label': 'Templates' }, shown.map(row)),
      ),
    ),
  );
}

// --- Modules (Settings) and the Tectura admin --------------------------------
// Three levels (db/migrations/0018_plans_and_modules.sql): Tectura sets what
// each plan includes, a company's owner switches included modules on or off,
// and crew access stays with the company. The server enforces all of it
// (src/modules.js, src/services/plans.js); these screens only show it.

/** An on/off switch. `label` is read out; a disabled one cannot be changed. */
function switchButton(label, on, onToggle, disabled = false) {
  return el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(on), 'aria-label': label, title: label, disabled, onclick: onToggle }, el('span', {}));
}

/**
 * Settings: the modules this company's plan includes. Owners switch them;
 * anything outside the plan is greyed out with the plan that unlocks it.
 * Reads /api/modules, writes /api/modules/:key.
 */
function modulesCard(data, isOwner) {
  const problem = el('div', {});
  const toggle = async (m) => {
    try {
      await api('PUT', `/api/modules/${m.key}`, { on: !m.switchedOn });
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
      return;
    }
    // Tabs and cards depend on the switches, so load the session again.
    const y = window.scrollY;
    await start();
    window.scrollTo(0, y);
  };
  return el(
    'section',
    { class: 'card', 'aria-label': 'Modules', 'data-card': 'modules' },
    el('div', { class: 'row' }, el('h2', {}, 'Modules'), el('span', { class: 'spacer' }), el('span', { class: 'chip plan' }, `${data.plan} plan`)),
    problem,
    el(
      'ul',
      { class: 'lines', 'aria-label': 'Modules' },
      data.modules.map((m) =>
        el(
          'li',
          { class: m.included ? 'line' : 'line locked' },
          el('div', { class: 'what' }, el('b', {}, m.name), el('span', {}, m.about)),
          m.included ? switchButton(m.name, m.switchedOn, () => toggle(m), !isOwner) : el('span', { class: 'chip' }, m.unlockedBy ?? 'Not available'),
        ),
      ),
    ),
  );
}

// What the admin screen is showing: search text and the plan being edited.
const adminView = { query: '', plan: null };

/**
 * The Tectura admin: every client company with its plan, and what each plan
 * includes. Only for the person flagged as platform admin; everyone else gets
 * "not found" from the server. Shows names, plans and counts only, never a
 * client's jobs, money or documents.
 * Reads/writes /api/admin/companies and /api/admin/plans.
 */
/**
 * Admin: invite one person to start a company of their own (/api/admin/company-invites). Sign-up stays closed to
 * everyone else; the person signs up with this e-mail on the sign-up page, and the first sign-in code is texted to
 * this mobile. The link is the same sign-up page for everyone, so it is shown with Copy and, on phones, Share.
 */
function startInvites(pending) {
  const email = el('input', { type: 'email', name: 'email', required: true, autocomplete: 'off', inputmode: 'email' });
  const mobile = el('input', { type: 'tel', name: 'mobile', required: true, autocomplete: 'off', inputmode: 'tel', placeholder: '(503) 555-0100' });
  const out = el('div', {});
  const share = (link, who) => {
    const copied = el('span', { class: 'meta', role: 'status' });
    return el('div', { class: 'form' },
      notice(`${who} can now start one company. Send them this link and tell them to sign up with ${who}. It works for 7 days.`),
      el('input', { class: 'link-box', readonly: true, value: link, 'aria-label': 'Sign-up link', onfocus: (e) => e.target.select() }),
      el('div', { class: 'row' },
        iconButton('copy', 'Copy link', { onclick: async () => {
          try { await navigator.clipboard.writeText(link); copied.textContent = 'Copied'; } catch { copied.textContent = 'Press and hold the link to copy it.'; }
        } }),
        navigator.share && iconButton('send', 'Share link', { onclick: () => navigator.share({ title: 'Try Tectura', text: `Sign up for Tectura with ${who}:`, url: link }).catch(() => {}) }),
        copied));
  };
  const rows = el('ul', { class: 'list', 'aria-label': 'Waiting to start a company' });
  const draw = (list) => rows.replaceChildren(...list.map((inv) => el('li', {}, el('div', { class: 'inv-row' },
    el('div', { class: 'inv-what' }, el('span', { class: 'name' }, inv.email),
      el('span', { class: 'meta' }, `${phoneText(inv.mobile)} · Waiting · expires ${new Date(inv.expiresAt).toLocaleDateString()}`)),
    iconButton('trash', `Cancel the invitation for ${inv.email}`, { onclick: async () => {
      if (!confirm(`Cancel ${inv.email}'s invitation to start a company?`)) return;
      try { await api('DELETE', `/api/admin/company-invites/${inv.id}`); draw(await api('GET', '/api/admin/company-invites')); toast('Invitation cancelled'); } catch (err) { toast(err.message); }
    } })))));
  draw(pending);
  const form = el('form', { class: 'form inline', onsubmit: (e) => {
    e.preventDefault();
    submitting(form, async () => {
      const made = await api('POST', '/api/admin/company-invites', { email: email.value, mobile: mobile.value });
      out.replaceChildren(share(made.link, made.email));
      form.reset();
      draw(await api('GET', '/api/admin/company-invites'));
    });
  } },
  el('label', {}, 'Email', email),
  el('label', {}, 'Mobile', mobile),
  iconButton('plus', 'Invite to start a company', { type: 'submit', class: 'primary' }));
  return el('section', { class: 'card', 'aria-label': 'Start a company' }, el('h2', {}, 'Invite someone to start a company'), form, out, rows);
}

async function adminScreen(me, tab) {
  const onPlans = tab === 'plans';
  const [companies, plans] = await Promise.all([api('GET', '/api/admin/companies'), api('GET', '/api/admin/plans')]);
  const problem = el('div', {});
  const fail = (err) => problem.replaceChildren(notice(err.message, 'error'));
  const top = [
    el('header', { class: 'header' }, brand(), el('h1', { class: 'page-name' }, onPlans ? 'Plans' : 'Companies'), el('span', { class: 'spacer' }), el('span', { class: 'who' }, 'Tectura admin'), iconButton('signout', 'Sign out', { onclick: signOut })),
    el(
      'nav',
      { class: 'tabs', 'aria-label': 'Admin sections' },
      el('a', { class: 'tab', href: '#/admin', 'aria-current': onPlans ? null : 'page' }, 'Companies'),
      el('a', { class: 'tab', href: '#/admin/plans', 'aria-current': onPlans ? 'page' : null }, 'Plans'),
    ),
  ];
  const back = el('a', { class: 'back', href: '#/jobs' }, `‹ ${me.current.companyName}`);

  if (!onPlans) {
    const since = (iso) => new Date(iso).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const card = (c) => {
      const pick = el(
        'select',
        {
          'aria-label': `Plan for ${c.name}`,
          class: 'plan-pick',
          onchange: async () => {
            try {
              await api('PATCH', `/api/admin/companies/${c.id}`, { planId: pick.value });
            } catch (err) {
              fail(err);
            }
            // The admin's own company may be the one that changed.
            await start();
          },
        },
        plans.map((p) => el('option', { value: p.id, selected: p.id === c.planId }, p.name)),
      );
      return el(
        'section',
        { class: 'card', 'aria-label': c.name },
        el('div', { class: 'row' }, el('span', { class: 'name' }, c.name), el('span', { class: 'spacer' }), pick),
        el('span', { class: 'meta' }, `${count(c.people, 'person', 'people')} · ${count(c.jobs, 'job', 'jobs')} · since ${since(c.createdAt)}`),
      );
    };
    const cards = () => {
      const q = adminView.query.trim().toLowerCase();
      const rows = companies.filter((c) => !q || c.name.toLowerCase().includes(q));
      return [
        el('div', { class: 'card sum total' }, el('span', {}, count(rows.length, 'company', 'companies')), el('b', {}, count(rows.reduce((n, c) => n + c.people, 0), 'person', 'people'))),
        ...rows.map(card),
      ];
    };
    const list = el('div', { class: 'stack' }, cards());
    const search = el('input', {
      type: 'search',
      value: adminView.query,
      placeholder: 'Search companies',
      'aria-label': 'Search companies',
      oninput: () => {
        adminView.query = search.value;
        list.replaceChildren(...cards());
      },
    });
    return show(...top, el('main', { class: 'main' }, back, startInvites(await api('GET', '/api/admin/company-invites')), el('div', { class: 'toolbar' }, search), problem, list));
  }

  const plan = plans.find((p) => p.id === adminView.plan) ?? plans[0];
  const box = (key, label, checked, disabled = false) => el('label', { class: 'check' }, el('input', { type: 'checkbox', name: key, checked, disabled }), label);
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          await api('PATCH', `/api/admin/plans/${plan.id}`, {
            name: form.planName.value,
            // Dollars on screen, cents in the database; blank means not set.
            priceCents: form.price.value.trim() === '' ? null : needDollars(form.price.value, 'the price'),
            modules: MODULE_NAMES.map(([key]) => key).filter((key) => form[key].checked),
            isDefault: form.isDefault.checked,
          });
          // The admin's own company may be on this plan.
          await start();
        });
      },
    },
    el('label', {}, 'Plan name', el('input', { name: 'planName', required: true, maxlength: 40, value: plan.name, autocomplete: 'off' })),
    el('label', {}, 'Price per month ($)', el('input', { name: 'price', inputmode: 'decimal', autocomplete: 'off', placeholder: 'Not set', value: plan.priceCents == null ? '' : (plan.priceCents / 100).toFixed(2) })),
    el(
      'fieldset',
      { class: 'boxes' },
      el('legend', {}, 'Modules included'),
      // The core of the app is in every plan and cannot be taken out.
      box('core', 'Jobs, schedule, crew', true, true),
      MODULE_NAMES.map(([key, name]) => box(key, name, plan.modules.includes(key))),
    ),
    // Once it is the starting plan it stays so until another plan takes over.
    box('isDefault', 'New companies start on this plan', plan.isDefault, plan.isDefault),
    el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => redraw() }, 'Cancel')),
  );
  show(
    ...top,
    el(
      'main',
      { class: 'main' },
      back,
      el(
        'div',
        { class: 'filters', role: 'group', 'aria-label': 'Plan' },
        plans.map((p) => el('button', { type: 'button', class: 'filter', 'aria-pressed': String(p.id === plan.id), onclick: () => { adminView.plan = p.id; redraw(); } }, p.name)),
      ),
      el('section', { class: 'card', 'aria-label': `Plan ${plan.name}` }, form),
    ),
  );
}

// Module keys and names for the admin's plan form; the same list as
// src/modules.js on the server, which is the one that is enforced.
const MODULE_NAMES = [
  ['documents', 'Documents and e-sign'],
  ['payments', 'Payments and milestones'],
  ['checks', 'Check register'],
  ['invoicing', 'Invoicing'],
  ['alerts', 'Alerts and reminders'],
  ['email', 'Email on jobs'],
  ['quickbooks', 'QuickBooks'],
  ['bankfeed', 'Bank feed'],
];

// --- Settings ---------------------------------------------------------------
// The company's own lists (owner and office) and company details (owner only).

// The lists shown in Settings, in page order: [kind, heading, word for one].
const LABEL_LISTS = [
  ['group', 'Job statuses', 'status'],
  ['phase', 'Job phases', 'phase'],
  ['type', 'Job types', 'job type'],
  ['signature', 'Signature statuses', 'signature status'],
  ['step', 'Starter schedule', 'step'],
];

// The label row being dragged in Settings > Job steps: its kind (rows only move within their own list), its place,
// and the function that moves it.
let labelDrag = null;

/**
 * Touch reordering of a Settings row (phones, where the browser's own drag does not run): after a short hold on the
 * grip the row lifts and follows the finger; letting go over another row of the same list moves it to that place.
 */
function touchReorder(down, kind, moveTo) {
  const grip = down.currentTarget;
  const row = grip.closest('li.slide-li');
  const rows = [...row.parentElement.children];
  let lifted = false;
  let target = null;
  const hold = setTimeout(() => { lifted = true; row.classList.add('lifted'); navigator.vibrate?.(15); }, 250);
  try { grip.setPointerCapture(down.pointerId); } catch { /* the finger already left */ }
  const move = (e) => {
    if (!lifted) { if (Math.abs(e.clientY - down.clientY) > 8) end(); return; }
    e.preventDefault();
    row.style.setProperty('transform', `translateY(${e.clientY - down.clientY}px)`);
    target = rows.findIndex((r) => r !== row && (() => { const b = r.getBoundingClientRect(); return e.clientY >= b.top && e.clientY <= b.bottom; })());
    rows.forEach((r, i) => r.classList.toggle('over', i === target));
  };
  const end = () => {
    clearTimeout(hold);
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', end);
    grip.removeEventListener('pointercancel', end);
    row.classList.remove('lifted');
    row.style.removeProperty('transform');
    rows.forEach((r) => r.classList.remove('over'));
    if (lifted && target >= 0 && target !== null) moveTo(target);
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
}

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
  // A label is dragged by its grip to a new place (or moved with the arrow keys on the grip). Positions are
  // renumbered from the list as shown, so old gaps or ties cannot get in the way.
  const moveTo = async (to) => {
    if (to < 0 || to >= list.length || to === index) return;
    const order = list.map((l) => l.id);
    const [id] = order.splice(index, 1);
    order.splice(to, 0, id);
    try {
      for (const [i, id] of order.entries()) {
        if (list.find((l) => l.id === id).sortOrder !== i) await api('PATCH', `/api/settings/statuses/${id}`, { sortOrder: i });
      }
    } catch (err) {
      fail(err.message);
    }
    await reload();
  };
  // One compact line: color, name, then move and remove. "Finished" is only
  // offered where it does something: on signature statuses it names the status
  // a job is given when its contract is signed (src/services/documents.js).
  const li = el(
    'li',
    { class: 'phase' },
    el('button', {
      type: 'button', class: 'jb-grip', draggable: 'true', 'aria-label': `Move ${label.label}. Drag, or press the up or down arrow key.`, title: 'Drag to move',
      ondragstart: (e) => { labelDrag = { kind: label.kind, index, move: moveTo }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', label.label); },
      ondragend: () => { labelDrag = null; },
      onkeydown: (e) => { if (e.key === 'ArrowUp') { e.preventDefault(); moveTo(index - 1); } if (e.key === 'ArrowDown') { e.preventDefault(); moveTo(index + 1); } },
      // Phones: hold the grip, then drag the row up or down the list and let go where it should go.
      onpointerdown: (e) => { if (e.pointerType === 'touch') touchReorder(e, label.kind, moveTo); },
    }, icon('grip')),
    el('input', { type: 'color', value: label.color, 'aria-label': `Color for ${label.label}`, onchange: (e) => save({ color: e.target.value }) }),
    el('input', {
      class: 'phase-name',
      value: label.label,
      maxlength: 60,
      'aria-label': `Name of ${word} ${index + 1}`,
      onchange: (e) => (e.target.value.trim() ? save({ label: e.target.value }) : reload()),
    }),
    label.kind === 'signature' && el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: label.isClosed, onchange: (e) => save({ isClosed: e.target.checked }) }), 'Signed'),
    el(
      'span',
      { class: 'phase-actions' },
      iconButton('trash', `Remove ${label.label}`, {
        class: 'mouse-only',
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
      }),
    ),
  );
  // Another row of the same list dropped here takes this row's place (on the finished row: slideLi rebuilds it).
  const row = slideLi(li, `Delete ${label.label}`);
  row.addEventListener('dragover', (e) => { if (labelDrag?.kind === label.kind && labelDrag.index !== index) { e.preventDefault(); row.classList.add('over'); } });
  row.addEventListener('dragleave', (e) => { if (!row.contains(e.relatedTarget)) row.classList.remove('over'); });
  row.addEventListener('drop', (e) => { row.classList.remove('over'); if (labelDrag?.kind !== label.kind) return; e.preventDefault(); const from = labelDrag.move; labelDrag = null; from(index); });
  return row;
}

/** One list of labels with its own "add" box. */
function labelListCard(labels, [kind, heading, word], reload) {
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
    el('button', { type: 'submit' }, 'Save'),
  );
  return el(
    'section',
    { class: 'card', 'aria-label': heading },
    el('h2', {}, heading),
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
// steps: the company's schedule steps, offered as "Invoice when" for each
// milestone; null when the Invoicing module is off.
function milestonesCard(milestones, reload, steps) {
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
    slideLi(el(
      'li',
      { class: 'phase' },
      el(
        'div',
        { class: 'milestone-main' },
        el('input', { value: m.label, maxlength: 60, 'aria-label': `Name of milestone ${index + 1}`, onchange: (e) => (e.target.value.trim() ? save(m, { label: e.target.value }) : reload()) }),
        el('input', { value: String(m.percent), inputmode: 'decimal', 'aria-label': `Percent for ${m.label}`, onchange: (e) => save(m, { percent: Number(e.target.value) }) }),
        el('span', { class: 'meta' }, '%'),
        iconButton('trash', `Remove ${m.label}`, {
            class: 'mouse-only',
            onclick: async () => {
              try {
                await api('DELETE', `/api/settings/milestones/${m.id}`);
              } catch (err) {
                fail(err.message);
              }
              await reload();
            },
        }),
      ),
      steps &&
        el(
          'label',
          { class: 'milestone-when' },
          el('span', { class: 'meta' }, 'Invoice when'),
          el(
            'select',
            { 'aria-label': `Invoice ${m.label} when`, onchange: (e) => save(m, { stepId: e.target.value || null }) },
            el('option', { value: '' }, 'Sent by hand'),
            steps.map((s) => el('option', { value: s.id, selected: s.id === m.stepId }, s.label)),
          ),
        ),
    ), `Delete ${m.label}`);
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
    el('button', { type: 'submit' }, 'Save'),
  );
  return el(
    'section',
    { class: 'card', 'aria-label': 'Payment milestones', 'data-card': 'milestones' },
    el('h2', {}, 'Payment milestones'),
    el('p', { class: 'meta' }, 'How you bill a contract, in order. Each is a share of the contract; a job’s payments are filled in from these and can then be changed on the job.'),
    problem,
    milestones.length > 0 && el('ul', { class: 'list' }, milestones.map(row)),
    milestones.length > 0 &&
      el('p', { class: total === 100 ? 'meta' : 'meta flag' }, total === 100 ? 'Total: 100% of the contract.' : `Total: ${total}%. Milestones usually add up to 100%.`),
    addForm,
  );
}

// Settings > Invoicing: how invoices raised from milestones go out, and the
// heads-up before a milestone's step. Reads/writes /api/settings/invoicing.
// Only an owner can change it; office staff see the choice.
const REMINDER_CHOICES = [[0, 'Off'], [1, '1 day'], [2, '2 days'], [3, '3 days'], [5, '5 days'], [7, '7 days']];

function invoicingCard(settings, isOwner, reload) {
  const problem = el('div', {});
  const save = async (change) => {
    try {
      // The number is only sent when it is the thing being changed, so saving
      // another setting can never move the counter back over a new invoice.
      await api('PUT', '/api/settings/invoicing', { mode: settings.mode, reminderDays: settings.reminderDays, ...change });
      toast('Saved');
    } catch (err) {
      return problem.replaceChildren(notice(err.message, 'error'));
    }
    await reload();
  };
  const choice = (mode, words) =>
    el(
      'button',
      { type: 'button', class: `opt pick ${settings.mode === mode ? 'on' : ''}`.trim(), role: 'radio', 'aria-checked': String(settings.mode === mode), disabled: !isOwner, onclick: () => settings.mode !== mode && save({ mode }) },
      el('span', { class: 'radio' }),
      el('div', {}, el('b', {}, words)),
    );
  return el(
    'section',
    { class: 'card', 'aria-label': 'Invoicing' },
    el('h2', {}, 'Invoicing'),
    problem,
    el('div', { class: 'opts', role: 'radiogroup', 'aria-label': 'Send invoices' }, el('span', { class: 'meta' }, 'Send invoices'), choice('auto', 'Automatically'), choice('approval', 'After my approval')),
    el(
      'label',
      { class: 'setting-row' },
      el('div', {}, el('b', {}, 'Remind owner and client'), el('span', { class: 'meta' }, 'Before the milestone’s scheduled date')),
      el(
        'select',
        { 'aria-label': 'Remind owner and client', disabled: !isOwner, onchange: (e) => save({ reminderDays: Number(e.target.value) }) },
        REMINDER_CHOICES.map(([value, words]) => el('option', { value: String(value), selected: value === settings.reminderDays }, words)),
      ),
    ),
    // The usual markup on materials billed through a change order; the picker on a job starts from it and can use another.
    el('label', { class: 'setting-row' }, el('div', {}, el('b', {}, 'Markup on change-order items (%)')), el('input', { class: 'short', inputmode: 'decimal', autocomplete: 'off', 'aria-label': 'Markup on change-order items (%)', value: String(settings.markupPercent ?? 10), disabled: !isOwner, onchange: (e) => (/^\d{1,3}(\.\d{1,2})?$/.test(e.target.value.trim()) ? save({ markupPercent: Number(e.target.value.trim()) }) : problem.replaceChildren(notice('Enter a percentage, for example 10.', 'error'))) })),
    // Printed at the foot of every invoice a client opens: how to pay (wire and ACH details, where to send a check).
    el('label', { class: 'setting-stack' }, el('b', {}, 'Payment instructions on invoices'), el('textarea', { 'aria-label': 'Payment instructions on invoices', rows: '5', maxlength: '1000', disabled: !isOwner, onchange: (e) => save({ note: e.target.value }) }, settings.note ?? '')),
    el(
      'label',
      { class: 'setting-row' },
      el('div', {}, el('b', {}, 'Next invoice number')),
      el('input', {
        class: 'short', inputmode: 'numeric', autocomplete: 'off', 'aria-label': 'Next invoice number', value: String(settings.nextNumber), disabled: !isOwner,
        onchange: (e) => (/^\d{1,9}$/.test(e.target.value.trim()) ? save({ nextNumber: Number(e.target.value.trim()) }) : problem.replaceChildren(notice('Enter a whole number.', 'error'))),
      }),
    ),
  );
}

async function settingsScreen(me, message, jumpTo) {
  if (!me.current.permissions.includes('settings.manage')) return go('#/jobs');
  const isOwner = me.current.role === 'owner';
  const [labels, company, milestones, modules, invoicing, linked] = await Promise.all([api('GET', '/api/settings/statuses'), api('GET', '/api/company'), has('payments') ? api('GET', '/api/settings/milestones') : null, api('GET', '/api/modules'), has('invoicing') ? api('GET', '/api/settings/invoicing') : null, api('GET', '/api/connections')]);
  // Redrawing after a change keeps the reader where they were on this long page.
  const reload = async () => {
    const y = window.scrollY;
    await settingsScreen(me, null, jumpTo);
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
          await settingsScreen(session, notice('Company details saved.'), jumpTo);
        });
      },
    },
    fields.nodes,
    el('button', { type: 'submit', class: 'primary' }, 'Save'),
  );
  // Office staff can see the details but only an owner can change them.
  if (!isOwner) for (const control of companyForm.querySelectorAll('input, button')) control.disabled = true;

  // #/settings/<area> opens one area; a job's "Setup Milestone Payments" link (#/settings/milestones) opens Money.
  const area = jumpTo === 'milestones' ? 'money' : jumpTo;
  const cardsOf = {
    jobs: LABEL_LISTS.map((entry) => labelListCard(labels, entry, reload)),
    money: [
      invoicing && invoicingCard(invoicing, isOwner, reload),
      milestones && milestonesCard(milestones, reload, invoicing && labels.filter((l) => l.kind === 'step')),
      has('documents') && el('section', { class: 'card', 'aria-label': 'Templates' }, el('a', { class: 'line', href: '#/settings/templates' }, el('div', { class: 'what' }, el('b', {}, 'Templates'), el('span', {}, 'Documents and messages')), icon('right'))),
      // Where the check register is kept. The Google Sheet choice is shown so
      // owners know it is coming; it cannot be picked until the Google
      // connection exists, and the server has no setting for it yet.
      has('checks') && el(
        'section',
        { class: 'card', 'aria-label': 'Check register' },
        el('h2', {}, 'Check register'),
        el('div', { class: 'opt on', role: 'img', 'aria-label': 'Kept in Tectura: selected' }, el('span', { class: 'radio' }), el('div', {}, el('b', {}, 'Kept in Tectura'))),
        el('div', { class: 'opt', role: 'img', 'aria-label': 'Synced from a Google Sheet: not connected yet' }, el('span', { class: 'radio' }), el('div', {}, el('b', {}, 'Synced from a Google Sheet'), el('span', { class: 'meta' }, 'Not connected'))),
      ),
    ],
    company: [
      el(
        'section',
        { class: 'card' },
        el('h2', {}, 'Company details'),
        !isOwner && el('p', { class: 'meta' }, 'Only an owner can change these.'),
        logoRow(company, isOwner, reload),
        companyForm,
      ),
      modulesCard(modules, isOwner),
      textAlertsCard(),
    ],
  };
  // Settings opens on one card per area, each saying in a line what is inside (the approved design, after Tobi);
  // an area opens on its own page with the header's back arrow to Settings.
  const connected = linked.filter((c) => c.connected).length;
  const areas = [
    ['company', 'Company', 'Name, logo, address, modules and text alerts.', cardsOf.company],
    ['jobs', 'Job steps', 'Statuses, phases, types and the steps every new job starts with.', cardsOf.jobs],
    // Built only when opened: the card loads its own data.
    me.current.permissions.includes('settings.manage') && ['crew-check', 'Morning crew check', 'A text to each foreman on the days you pick, asking who is on site, and their answers.', area === 'crew-check' ? [crewCheckCard()] : []],
    ['money', 'Money', [invoicing && 'Invoicing', milestones && 'milestone payments', has('checks') && 'the check register'].filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase()).concat('.') || 'Money settings.', cardsOf.money.filter(Boolean)],
    me.current.permissions.includes('financials.view') && ['price-book', 'Price book', 'Unit costs, assemblies and markup rules for estimates.', null, '#/settings/price-book'],
    ['file-labels', 'File labels', 'The labels on job files: names, colours and who sees them.', null, '#/settings/file-labels'],
    has('documents') && ['templates', 'Templates', 'Change order, invoice and e-mail wording.', null, '#/settings/templates'],
    ['internal-docs', 'Internal documents', 'W-4s, insurance, wire instructions and more, ready to send.', null, '#/settings/internal-docs'],
    seesTeam(me) && ['team', 'Team', 'People, roles and who sees money.', null, '#/team'],
    ['connections', 'Connections', `QuickBooks, Gmail, Google Drive, Dropbox${connected ? ` · ${connected} connected` : ''}.`, connectionsPanel(linked)],
    ['security', 'Security', 'Your two-step sign-in (authenticator app or texted codes) and sign out everywhere.', null, '#/security'],
  ].filter(Boolean);
  const open = areas.find(([key, , , cards]) => key === area && cards);
  if (open) {
    show(header(open[1], me, { href: '#/settings', label: 'Settings' }), nav('settings'), el('main', { class: 'main' }, message, open[3]));
    if (jumpTo === 'milestones') document.querySelector('[data-card="milestones"]')?.scrollIntoView();
    return;
  }
  show(header('Settings', me), nav('settings'), el('main', { class: 'main' }, message, areas.map(([key, title, words, , href]) =>
    el('a', { class: 'card set-card', href: href ?? `#/settings/${key}` }, el('h2', {}, title), el('p', {}, words), el('span', { class: 'set-go', 'aria-hidden': 'true' }, icon('chevRight')))),
  // Appearance is chosen right here, one tap, with no page of its own.
  appearanceCard()));
}

// --- Internal documents (Settings > Internal documents) -------------------------
// The company's own papers (W-4, W-9, insurance, wire instructions, licences), kept once and sent from the paper
// airplane (owner, 2026-12-22). Reads/writes /api/internal-documents*; the rules (who may, one message per person,
// secure documents as a 7-day link) are in src/services/internaldocs.js. Owners and office managers only.

const DOC_KINDS = [['w4', 'W-4'], ['w9', 'W-9'], ['insurance', 'Insurance'], ['wire', 'Wire instructions'], ['license', 'License'], ['other', 'Other']];
/** A first guess at the kind from the file's name, so adding a file is one tap; the card's picker changes it. */
const guessDocKind = (name) => {
  const n = name.toLowerCase();
  if (/w-?4\b/.test(n)) return 'w4';
  if (/w-?9\b/.test(n)) return 'w9';
  if (/wire|bank|ach|routing/.test(n)) return 'wire';
  if (/insur|coi\b|certificate|liability|workers.?comp/.test(n)) return 'insurance';
  if (/licen[cs]e|cslb/.test(n)) return 'license';
  return 'other';
};
const sizeLabel = (bytes) => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

async function internalDocsScreen(me) {
  if (!me.current.permissions.includes('settings.manage')) return go('#/settings');
  const docs = await api('GET', '/api/internal-documents');
  const redraw = () => internalDocsScreen(me);
  const picker = el('input', { type: 'file', accept: '.pdf,.jpg,.jpeg,.png,.doc,.docx,.xls,.xlsx', multiple: true, hidden: true, onchange: async () => {
    for (const file of [...picker.files]) {
      const kind = guessDocKind(file.name);
      // The file goes as it is (not JSON), as job files do (uploadFile).
      const headers = { accept: 'application/json', 'content-type': 'application/octet-stream' };
      const companyId = localStorage.getItem(COMPANY_KEY);
      if (companyId) headers['x-company-id'] = companyId;
      try {
        const res = await upload(`/api/internal-documents?name=${encodeURIComponent(file.name)}&kind=${kind}`, { method: 'POST', headers, body: file });
        if (!res.ok) toast((await res.json().catch(() => null))?.message ?? `${file.name} could not be added.`);
      } catch { toast('Tectura could not be reached. Check your connection and try again.'); }
    }
    redraw();
  } });

  const card = (d) => {
    // The name is edited by tapping it (in-place standard): Enter or leaving the box saves, Escape puts it back.
    const title = el('button', { type: 'button', class: 'idoc-name', 'aria-label': `Rename ${d.name}`, onclick: () => {
      const box = el('input', { class: 'inplace', value: d.name, maxlength: 120, 'aria-label': 'Document name' });
      let done = false;
      const finish = async (keep) => {
        if (done) return; done = true;
        const name = box.value.trim();
        if (keep && name && name !== d.name) await api('PATCH', `/api/internal-documents/${d.id}`, { name }).then(redraw, (err) => { toast(err.message); redraw(); });
        else box.replaceWith(title);
      };
      box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } if (e.key === 'Escape') finish(false); });
      box.addEventListener('blur', () => finish(true));
      title.replaceWith(box);
      box.focus(); box.select();
    } }, d.name);
    const kind = el('select', { class: 'idoc-kind', 'aria-label': `${d.name}: kind`, onchange: () => api('PATCH', `/api/internal-documents/${d.id}`, { kind: kind.value, ...(kind.value === 'wire' ? { secure: true } : {}) }).then(redraw, (err) => toast(err.message)) },
      DOC_KINDS.map(([v, w]) => el('option', { value: v, selected: v === d.kind }, w)));
    const secure = el('input', { type: 'checkbox', checked: d.secure, onchange: () => api('PATCH', `/api/internal-documents/${d.id}`, { secure: secure.checked }).then(() => { d.secure = secure.checked; toast(secure.checked ? 'Sent as a secure link from now on' : 'Sent as an attachment from now on'); }, (err) => { secure.checked = d.secure; toast(err.message); }) });
    return el('li', { class: 'idoc' },
      el('div', { class: 'idoc-top' }, title, kind,
        el('div', { class: 'idoc-acts' },
          iconButton('send', `Send ${d.name}`, { onclick: () => sendDocSheet(d) }),
          iconButton('trash', `Delete ${d.name}`, { class: 'danger', onclick: () => confirm(`Delete “${d.name}”? Links already sent stop working.`) && api('DELETE', `/api/internal-documents/${d.id}`).then(redraw, (err) => toast(err.message)) }))),
      el('div', { class: 'idoc-meta' },
        el('a', { href: `/api/internal-documents/${d.id}/file`, target: '_blank', rel: 'noopener' }, d.fileName),
        el('span', {}, `${sizeLabel(d.sizeBytes)} · added ${day(d.addedOn)}`)),
      el('label', { class: 'check idoc-secure' }, secure, 'Send as a secure link (works 7 days)'));
  };

  show(header('Internal documents', me, { href: '#/settings', label: 'Settings' }), nav('settings'), el('main', { class: 'main' },
    el('section', { class: 'card' },
      el('div', { class: 'row rt-head' }, el('h2', {}, 'Documents'), iconButton('plus', 'Add documents', { onclick: () => picker.click() })),
      picker,
      docs.length === 0
        ? el('p', { class: 'meta' }, 'No documents yet. Tap + to add W-4s, insurance certificates, wire instructions and more.')
        : el('ul', { class: 'idocs', 'aria-label': 'Documents' }, docs.map(card)))));
}

/**
 * The paper airplane: a To box (up to 10 addresses, commas between them) that suggests names and addresses as the last
 * one is typed (GET /api/internal-documents/recipients), an optional message, and Send.
 */
/** Settings → Internal documents: one document, attached or as a secure link. */
function sendDocSheet(doc) {
  mailSheet({
    title: `Send ${doc.name}`,
    recipients: '/api/internal-documents/recipients',
    placeholder: `Please find ${doc.name} from ${session.current.companyName}.`,
    about: doc.secure ? `Each person gets their own secure link to ${doc.fileName}; it works for 7 days.` : `${doc.fileName} is attached. Each person gets their own e-mail, sent from your Gmail.`,
    send: (to, note) => api('POST', `/api/internal-documents/${doc.id}/send`, { to, note }),
  });
}

/**
 * The Send box (owner, 2026-12-22): a To field that suggests names and addresses from Tectura and the sender's own
 * mail as they type (o.recipients answers ?q=), up to 10 addresses with commas between them, and a message. Used by
 * Internal documents and by a job's Files (several files at once). o: { title, recipients, placeholder, about
 * (words or an element under the message), send(addresses, note) -> { sent, total }, onSent? }.
 */
function mailSheet(o) {
  const sheet = el('dialog', { class: 'ev-sheet', 'aria-label': o.title });
  const to = el('input', { type: 'text', inputmode: 'email', autocapitalize: 'none', autocomplete: 'off', spellcheck: 'false', placeholder: 'Start typing a name or address', role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'to-matches', 'aria-autocomplete': 'list' });
  const list = el('div', { class: 'cp-list', id: 'to-matches', role: 'listbox', 'aria-label': 'Suggestions', hidden: true });
  const count = el('small', { class: 'meta', 'aria-live': 'polite' });
  const problem = el('div', {});
  const parts = () => to.value.split(',').map((p) => p.trim());
  const typedCount = () => parts().filter(Boolean).length;
  const close = () => { list.hidden = true; to.setAttribute('aria-expanded', 'false'); };
  let asked = 0;
  const suggest = async () => {
    const n = typedCount();
    count.textContent = n ? `${Math.min(n, 99)} of 10` : '';
    const last = parts().pop() ?? '';
    if (last.length < 1) return close();
    const ask = ++asked;
    const found = await api('GET', `${o.recipients}?q=${encodeURIComponent(last)}`).catch(() => []);
    if (ask !== asked) return;
    const already = parts().slice(0, -1).map((p) => p.toLowerCase());
    const rows = found.filter((r) => !already.includes(r.email)).map((r) => el('button', { type: 'button', class: 'cp-row', role: 'option', onmousedown: (e) => e.preventDefault(), onclick: () => {
      const kept = parts().slice(0, -1).filter(Boolean);
      to.value = `${[...kept, r.email].join(', ')}, `;
      close(); to.focus(); suggest();
    } }, el('span', {}, r.name || r.email), r.name && el('small', {}, r.email)));
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
    to.setAttribute('aria-expanded', String(rows.length > 0));
  };
  to.addEventListener('input', suggest);
  to.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !list.hidden) { e.stopPropagation(); e.preventDefault(); close(); } });
  to.addEventListener('blur', () => setTimeout(close, 200));
  const note = el('textarea', { rows: 3, maxlength: 2000, placeholder: o.placeholder });
  const form = el('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); submitting(form, async () => {
    const addresses = parts().filter(Boolean);
    if (addresses.length === 0) throw new Error('Add at least one e-mail address.');
    if (addresses.length > 10) throw new Error('Send to up to 10 addresses at a time.');
    const out = await o.send(addresses, note.value);
    sheet.close();
    o.onSent?.();
    toast(out.sent === out.total ? `Sent to ${out.sent} ${out.sent === 1 ? 'person' : 'people'}` : `Sent to ${out.sent} of ${out.total}; the rest could not be sent`);
  }, problem); } },
    problem,
    el('label', {}, el('span', { class: 'row to-head' }, 'To', count), to),
    list,
    el('label', {}, 'Message (optional)', note),
    typeof o.about === 'string' ? el('p', { class: 'meta' }, o.about) : o.about,
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Send'), el('button', { type: 'button', onclick: () => sheet.close() }, 'Cancel')));
  sheet.append(el('div', { class: 'ev-top' }, iconButton('x', 'Close', { onclick: () => sheet.close() }), el('b', {}, o.title), el('span')), el('div', { class: 'ev-body' }, form));
  sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
  sheet.addEventListener('close', () => sheet.remove());
  document.body.append(sheet);
  sheet.showModal();
  to.focus();
}

// --- Connections (Settings > Connections) --------------------------------------
// Every outside service in one place: Dropbox, Box, Google Drive, Gmail,
// QuickBooks, Plaid. Reads/writes /api/connections; the rules (who may connect
// what, how tokens are kept) are in src/services/connections.js. Connect sends
// the browser to the service's own sign-in page and it comes back to
// #/settings/connections/<service>.

/** The colored letter that stands for a service in the list. */
const serviceMark = (c) => el('span', { class: `service-mark ${c.provider}`, 'aria-hidden': 'true' }, c.label[0]);
const serviceState = (c) => el('span', { class: c.connected ? 'chip ok' : 'chip' }, c.connected ? 'Connected' : 'Not connected');

function connectionsPanel(linked, base = '#/settings/connections') {
  const groups = [...new Set(linked.map((c) => c.group))];
  return groups.map((group) =>
    el(
      'section',
      { class: 'card', 'aria-label': group },
      el('h2', {}, group),
      el('ul', { class: 'lines' }, linked.filter((c) => c.group === group).map((c) =>
        el('li', {}, el('a', { class: 'line', href: `${base}/${c.provider}` }, serviceMark(c), el('div', { class: 'what' }, el('b', {}, c.label), c.accountLabel && el('span', { class: 'wrap' }, c.accountLabel)), serviceState(c), icon('right'))))),
    ));
}

/** One connection: what it is used for, Connect, and Disconnect once connected. */
/**
 * The QuickBooks part of its connection screen (GET /api/quickbooks): when it
 * last synced, sync now, and which QuickBooks customer or project each job is.
 * Tectura matches jobs by project number; a person can change any of them.
 */
/** The Google connection's check register: when the sheet was last read, and a sync icon (GET /api/sheets, POST /api/sheets/sync). */
async function sheetSync(redraw) {
  const s = await api('GET', '/api/sheets');
  if (!s.hasSheet) return [];
  const problem = el('div', {}, s.syncError && notice(s.syncError, 'error'));
  const button = iconButton('refresh', 'Read the check register now', {
    onclick: async () => {
      button.disabled = true;
      try {
        const done = await api('POST', '/api/sheets/sync');
        toast(`${done.added} added · ${done.duplicates} already there${done.linked ? ` · ${done.linked} tied to jobs` : ''}${done.skipped ? ` · ${done.skipped} skipped` : ''}`);
        await redraw();
      } catch (err) {
        button.disabled = false;
        problem.replaceChildren(notice(err.message, 'error'));
      }
    },
  });
  const when = s.syncedAt ? `Read ${new Date(s.syncedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Not read yet';
  return [el('section', { class: 'card', 'aria-label': 'Check register' }, el('div', { class: 'row' }, el('h2', {}, 'Check register'), el('span', { class: 'meta' }, when), el('span', { class: 'spacer' }), button), problem)];
}

/** The Monday.com connection's boards, each with an icon that brings its items in as jobs and then fetches their files (GET /api/monday, POST /api/monday/import, POST /api/monday/files). */
async function mondayBoards() {
  const problem = el('div', {});
  const chips = el('span', { class: 'row' });
  let boards = [];
  const showFiles = (f) => chips.replaceChildren(...[f.copied > 0 && el('span', { class: 'chip ok' }, `${f.copied} files`), f.waiting > 0 && el('span', { class: 'chip' }, `${f.waiting} waiting`), f.skipped > 0 && el('span', { class: 'chip' }, `${f.skipped} not kept`)].filter(Boolean));
  // Files come over a few per request (POST /api/monday/files) until none are waiting.
  const fetchFiles = async () => {
    for (let round = 0, left = 1; left > 0 && round < 400; round += 1) {
      const f = await api('POST', '/api/monday/files');
      showFiles(f);
      left = f.waiting;
    }
  };
  try {
    const got = await api('GET', '/api/monday');
    boards = got.boards;
    showFiles(got.files);
  } catch (err) {
    problem.replaceChildren(notice(err.message, 'error'));
  }
  const line = (b) => {
    const button = iconButton('down', `Import ${b.name}`, {
      onclick: async () => {
        button.disabled = true;
        problem.replaceChildren();
        try {
          const done = await api('POST', '/api/monday/import', { boardId: b.id });
          toast(`${done.added} jobs added · ${done.updated} completed · ${done.files} files`);
          if (done.missing.length > 0) problem.replaceChildren(notice(`Monday.com does not allow reading ${done.missing.join(' and ')} yet.`, 'error'));
          await fetchFiles();
        } catch (err) {
          problem.replaceChildren(notice(err.message, 'error'));
        }
        button.disabled = false;
      },
    });
    return el('li', { class: 'line' }, el('span', { class: 'what' }, el('b', {}, b.name), el('span', {}, `${b.items} items`)), button);
  };
  return [el('section', { class: 'card', 'aria-label': 'Boards' }, el('div', { class: 'row' }, el('h2', {}, 'Boards'), el('span', { class: 'spacer' }), chips), problem, boards.length === 0 ? el('span', { class: 'meta' }, 'None') : el('ul', { class: 'lines' }, boards.map(line)))];
}

/**
 * The Dropbox connection's job folders: how many jobs are linked, their files copied and still waiting, the last
 * problem (GET /api/dropbox), and Find job folders, which links every job to its folder at once.
 */
async function dropboxCopies() {
  const s = await api('GET', '/api/dropbox');
  return [el(
    'a',
    { class: 'card set-card', href: '#/settings/connections/dropbox/folders', 'aria-label': 'Job folders' },
    el('h2', {}, 'Job folders'),
    el('p', {}, [`${s.linked} ${s.linked === 1 ? 'job' : 'jobs'} linked`, `${s.copied} ${s.copied === 1 ? 'file' : 'files'} in Dropbox`, s.waiting > 0 && `${s.waiting} waiting`].filter(Boolean).join(' · ')),
    s.error && notice(s.error, 'error'),
    el('span', { class: 'set-go', 'aria-hidden': 'true' }, icon('chevRight')),
  )];
}

/**
 * Settings > Connections > Dropbox > Job folders (owner, 2026-12-22): every folder under the company's jobs folder
 * (Ventures/Tectura/<client>/Approved|Completed) matched to its job by store number (GET /api/dropbox/job-folders).
 * New matches come ticked; Link links them all (POST), then each job brings in its files, a job at a time, with the
 * progress shown (POST /api/projects/:id/dropbox/sync, asked again while a job has more).
 */
async function dropboxFoldersScreen(me) {
  const back = { href: '#/settings/connections/dropbox', label: 'Dropbox' };
  if (!me.current.permissions.includes('settings.manage')) return go('#/settings/connections/dropbox');
  const problem = el('div', {});
  show(header('Job folders', me, back), nav('settings'), el('main', { class: 'main narrow' }, el('p', { class: 'meta' }, 'Looking through Dropbox…')));
  let found;
  try { found = await api('GET', '/api/dropbox/job-folders', undefined, { fresh: true }); } catch (err) {
    show(header('Job folders', me, back), nav('settings'), el('main', { class: 'main narrow' }, notice(err.message, 'error')));
    return;
  }
  // Each job: a tick and, when several folders share its store number, which one.
  const rows = found.jobs.map((j) => {
    const already = j.folders.find((f) => f.path.toLowerCase() === (j.linked ?? '').toLowerCase());
    const pick = j.folders.length > 1
      ? el('select', { 'aria-label': `${j.name}: folder` }, j.folders.map((f) => el('option', { value: f.path, selected: f === (already ?? j.folders[0]) }, `${f.name} · ${f.where}`)))
      : null;
    const tick = el('input', { type: 'checkbox', checked: !already, 'aria-label': `Link ${j.name}` });
    const one = j.folders[0];
    return { j, tick, pick, already, node: el('label', { class: 'idoc dbx-match' },
      el('div', { class: 'idoc-top' }, tick, el('b', { class: 'dbx-job-name' }, j.name), already ? el('span', { class: 'chip ok' }, 'Linked') : j.linked ? el('span', { class: 'chip' }, 'Linked elsewhere') : null),
      pick ?? el('div', { class: 'idoc-meta' }, el('span', {}, one.name), el('span', {}, one.where))) };
  });
  const chosen = () => rows.filter((r) => r.tick.checked);
  const progress = el('p', { class: 'meta', 'aria-live': 'polite' });
  const linkButton = el('button', { type: 'button', class: 'primary', onclick: async () => {
    const picked = chosen();
    if (picked.length === 0) return;
    linkButton.disabled = true;
    problem.replaceChildren();
    try {
      await api('POST', '/api/dropbox/job-folders', { links: picked.map((r) => ({ jobId: r.j.id, path: r.pick ? r.pick.value : r.j.folders[0].path })) });
      // Files come in a job at a time, 25 a request, so a long list never runs into the server's limits.
      let added = 0;
      for (const [i, r] of picked.entries()) {
        progress.textContent = `Bringing in files · ${r.j.name} (${i + 1} of ${picked.length})`;
        for (let more = true; more;) {
          const out = await api('POST', `/api/projects/${r.j.id}/dropbox/sync`);
          added += out.added;
          more = out.more && out.added > 0;
        }
      }
      toast(`${picked.length} ${picked.length === 1 ? 'job' : 'jobs'} linked · ${added} ${added === 1 ? 'file' : 'files'} brought in`);
      return dropboxFoldersScreen(me);
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
      progress.textContent = '';
      linkButton.disabled = false;
    }
  } }, 'Link');
  const count = () => { const n = chosen().length; linkButton.textContent = n ? `Link ${n} ${n === 1 ? 'job' : 'jobs'}` : 'Link'; linkButton.disabled = n === 0; };
  rows.forEach((r) => r.tick.addEventListener('change', count));
  count();
  show(header('Job folders', me, back), nav('settings'), el('main', { class: 'main narrow' },
    el('section', { class: 'card' },
      el('div', { class: 'row rt-head' }, el('h2', {}, found.root.split('/').filter(Boolean).join(' / ')), iconButton('refresh', 'Look again', { onclick: () => dropboxFoldersScreen(me) })),
      el('p', { class: 'meta' }, `${found.jobs.length} ${found.jobs.length === 1 ? 'job has' : 'jobs have'} a folder${found.unmatched ? ` · ${found.unmatched} ${found.unmatched === 1 ? 'folder matches' : 'folders match'} no job` : ''}`),
      problem,
      rows.length ? el('div', { class: 'idocs' }, rows.map((r) => r.node)) : el('p', { class: 'meta' }, 'No folder names start with a job’s store number, such as “UPS 6626”.'),
      rows.length > 0 && el('div', { class: 'row' }, linkButton),
      progress)));
}

async function quickbooksLinks(redraw) {
  const data = await api('GET', '/api/quickbooks');
  const problem = el('div', {}, data.syncError && notice(data.syncError, 'error'));
  const sync = async (button) => {
    button.disabled = true;
    try {
      const done = await api('POST', '/api/quickbooks/sync');
      toast(`${done.invoices} invoices · ${done.costs} cost lines`);
      await redraw();
    } catch (err) {
      button.disabled = !agree.checked;
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const syncButton = iconButton('refresh', 'Sync now', { onclick: () => sync(syncButton) });
  const when = data.syncedAt ? `Synced ${new Date(data.syncedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Not synced yet';
  const linkedCount = data.jobs.filter((j) => j.customerId).length;
  return [
    el('section', { class: 'card', 'aria-label': 'Sync' }, el('div', { class: 'row' }, el('span', { class: 'meta' }, when), el('span', { class: 'spacer' }), syncButton), problem),
    data.customers.length > 0 && el(
      'section',
      { class: 'card', 'aria-label': 'Jobs linked' },
      el('div', { class: 'row' }, el('h2', {}, 'Jobs linked'), el('span', { class: 'spacer' }), el('span', { class: 'chip' }, `${linkedCount} of ${data.jobs.length}`)),
      el('ul', { class: 'lines' }, data.jobs.map((job) => {
        const pick = el(
          'select',
          {
            class: job.customerId ? 'qb-pick' : 'qb-pick unset',
            'aria-label': `QuickBooks project for ${job.name}`,
            onchange: async () => {
              try {
                await api('PUT', `/api/quickbooks/links/${job.id}`, { customerId: pick.value || null });
                // The new link's numbers come in with a sync, so one follows straight away.
                await api('POST', '/api/quickbooks/sync');
                toast('Linked');
                await redraw();
              } catch (err) {
                problem.replaceChildren(notice(err.message, 'error'));
              }
            },
          },
          el('option', { value: '' }, 'Not linked'),
          data.customers.map((c) => el('option', { value: c.id, selected: c.id === job.customerId }, c.name)),
        );
        return el('li', { class: 'line qb-link' }, el('span', { class: 'what' }, el('b', {}, job.name)), pick);
      })),
    ),
  ];
}

async function connectionScreen(me, provider) {
  const linked = await api('GET', '/api/connections');
  const manages = me.current.permissions.includes('settings.manage');
  const back = manages ? { href: '#/settings/connections', label: 'Connections' } : { href: '#/more', label: 'More' };
  const c = linked.find((x) => x.provider === provider);
  // "failed" is where a sign-in that did not complete comes back to.
  if (!c) return show(header('Connections', me, back), nav('settings'), el('main', { class: 'main' }, provider === 'failed' && notice('That sign-in could not be completed. Try again.', 'error'), connectionsPanel(linked)));
  if (provider === 'plaid') return plaidScreen(me, c, back);
  const problem = el('div', {});
  // The company's automatic e-mails (invitations, sign-in codes) could not go from this mailbox: Google refused its
  // sign-in, or sending was not allowed when it was connected; either way it has to be connected again (src/services/companymail.js notes the failure).
  if (c.sendFailedAt && c.connected) problem.append(notice('Tectura could not send e-mail from this mailbox. Tap Disconnect, then connect Gmail again and tick every box on Google’s screen, including “Send email on your behalf”. Invitations and sign-in codes are e-mailed again after that.', 'error'));
  // Formatted options (the signature) are written in a rich text box, kept here by key.
  const rich = {};
  const read = () => Object.fromEntries(c.options.map((o) => [o.key, o.kind === 'switch' ? form.elements[o.key].checked : o.kind === 'rich' ? (rich[o.key].text() ? rich[o.key].html() : '') : form.elements[o.key].value]));
  const form = el(
    'form',
    {
      class: 'form',
      'aria-label': c.label,
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          await api('PUT', `/api/connections/${provider}`, read());
          // A changed signature is fetched afresh by the next message written.
          mailSignature = null;
          toast('Saved');
        });
      },
    },
    c.options.map((o) => (o.kind === 'switch'
      ? el('label', { class: 'check' }, el('input', { type: 'checkbox', name: o.key, checked: o.value === true }), o.label)
      : o.kind === 'rich'
        ? el('div', { class: 'mail-field' }, el('span', {}, o.label), (rich[o.key] = richEditor(o.label, asHtml(o.value))).node)
        : o.kind === 'text'
          ? el('label', {}, o.label, el('textarea', { name: o.key, rows: 5, maxlength: 1000 }, o.value))
        // An empty job-folders box means Ventures/Tectura (src/services/dropbox.js DEFAULT_JOBS_FOLDER), shown as a hint.
        : el('label', {}, o.label, el('input', { name: o.key, maxlength: 300, autocomplete: 'off', autocapitalize: 'none', value: o.value, placeholder: o.key === 'jobsFolder' ? '/Ventures/Tectura' : o.key === 'bidFolder' ? '/UPS Bids' : null })))),
    el(
      'div',
      { class: 'row' },
      // A service with nothing to choose (Monday.com) has nothing to save.
      c.options.length > 0 && el('button', { type: 'submit', class: 'primary' }, 'Save'),
      !c.connected && el('button', {
        type: 'button',
        onclick: async () => {
          try {
            // The choices are kept first, so they are there when the service sends the person back.
            await api('PUT', `/api/connections/${provider}`, read());
            location.assign((await api('POST', `/api/connections/${provider}/connect`)).url);
          } catch (err) {
            problem.replaceChildren(notice(err.message, 'error'));
          }
        },
      }, 'Connect'),
      c.connected && el('button', {
        type: 'button',
        class: 'danger',
        onclick: async () => {
          if (!confirm(`Disconnect ${c.label}?`)) return;
          try {
            await api('DELETE', `/api/connections/${provider}`);
            await connectionScreen(me, provider);
          } catch (err) {
            problem.replaceChildren(notice(err.message, 'error'));
          }
        },
      }, 'Disconnect'),
    ),
  );
  show(
    header(c.label, me, back),
    nav('settings'),
    el(
      'main',
      { class: 'main narrow' },
      el(
        'section',
        { class: 'card', 'aria-label': c.label },
        el('div', { class: 'head' }, el('div', { class: 'row' }, serviceMark(c), el('h2', {}, c.label)), serviceState(c)),
        c.connected && el('span', { class: 'meta wrap' }, [c.accountLabel, `connected ${day(c.connectedOn)}`, c.connectedBy && `by ${c.connectedBy}`].filter(Boolean).join(' · ')),
        // What Google Calendar does, both ways (src/services/gcal.js): nothing to choose, so it is said here.
        provider === 'gcal' && el('p', { class: 'meta wrap' }, 'Your dated job steps go to a "Tectura" calendar in your Google account and update when a date changes here. Your own Google events show on Jobs > Calendar, for you only.'),
        problem,
        form,
      ),
      ...(provider === 'quickbooks' && c.connected && manages ? await quickbooksLinks(() => connectionScreen(me, provider)) : []),
      ...(provider === 'dropbox' && c.connected && manages ? await dropboxCopies() : []),
      ...(provider === 'monday' && c.connected && manages ? await mondayBoards() : []),
      ...(provider === 'gdrive' && c.connected && manages ? await sheetSync(() => connectionScreen(me, provider)) : []),
    ),
  );
}

/**
 * Settings > Connections > Plaid: the bank feed (owner, 2026-12-12; src/services/plaid.js). "Connect a bank" opens
 * Plaid Link, Plaid's own window loaded from cdn.plaid.com (allowed for scripts and frames in public/_headers), where
 * the bank sign-in happens; Tectura only receives a one-time token (POST /api/plaid/items). Each bank shows its
 * accounts, the Reconcile account each feeds, when it last synced and any problem, with Sync now and Disconnect.
 */
async function plaidScreen(me, c, back) {
  const data = await api('GET', '/api/plaid');
  const problem = el('div', {});
  const redraw = () => plaidScreen(me, c, back);
  const linkScript = () => new Promise((resolve, reject) => {
    if (window.Plaid) return resolve(window.Plaid);
    const tag = el('script', { src: 'https://cdn.plaid.com/link/v2/stable/link-initialize.js' });
    tag.addEventListener('load', () => resolve(window.Plaid));
    tag.addEventListener('error', () => reject(new Error('Plaid could not be loaded. Check your connection and try again.')));
    document.head.append(tag);
  });
  const connect = async (button) => {
    button.disabled = true;
    try {
      const [{ linkToken }, Plaid] = await Promise.all([api('POST', '/api/plaid/link-token', { consent: agree.checked }), linkScript()]);
      // Plaid sizes its window with inline styles, which this site's content security policy blocks (style-src
      // 'self'), so the window showed as a small box (owner, 2026-12-14). styles.css places it full screen instead,
      // only while <html> has .plaid-open; when Link ends, its window is taken away (destroy) so none stays behind.
      let handler = null;
      const finish = () => { document.documentElement.classList.remove('plaid-open'); handler?.destroy(); handler = null; };
      handler = Plaid.create({
        token: linkToken,
        onSuccess: async (publicToken) => {
          finish();
          try {
            const made = await api('POST', '/api/plaid/items', { publicToken });
            toast(made.added ? `Bank connected · ${made.added} transactions added to Statement` : 'Bank connected');
          } catch (err) { toast(err.message); }
          redraw();
        },
        onExit: () => { finish(); button.disabled = !agree.checked; },
      });
      document.documentElement.classList.add('plaid-open');
      handler.open();
    } catch (err) {
      button.disabled = false;
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const item = (it) => el('li', { class: 'line pl-item' },
    el('div', { class: 'what' },
      el('b', {}, it.institution || 'Bank'),
      ...it.accounts.map((a) => el('span', {}, `${a.name} ••${a.mask}${a.reconAccount ? ` → Statement: ${a.reconAccount}` : ''}`)),
      el('span', { class: 'meta' }, it.lastSynced ? `Last synced ${it.lastSynced}` : 'Not synced yet'),
      it.lastError && notice(it.lastError, 'error')),
    iconButton('refresh', `Sync ${it.institution || 'bank'} now`, { onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { const r = await api('POST', `/api/plaid/items/${it.id}/sync`); toast(r.added ? `${r.added} new transactions in Statement` : 'Up to date'); } catch (err) { toast(err.message); }
      redraw();
    } }),
    iconButton('trash', `Disconnect ${it.institution || 'bank'}`, { onclick: async () => {
      if (!confirm(`Disconnect ${it.institution || 'this bank'}? Transactions already in Statement stay.`)) return;
      try { await api('DELETE', `/api/plaid/items/${it.id}`); } catch (err) { toast(err.message); }
      redraw();
    } }));
  // The owner's consent comes first (recorded by the server); Connect stays off until the box is ticked.
  const agree = el('input', { type: 'checkbox', onchange: () => { if (connectButton) connectButton.disabled = !agree.checked; } });
  const consent = data.available && el('label', { class: 'check pl-consent' }, agree, el('span', {}, data.consentText.replace('Privacy Policy.', ''), el('a', { href: '/privacy.html#3a', target: '_blank', rel: 'noopener' }, 'Privacy Policy'), '.'));
  const connectButton = data.available && el('button', { type: 'button', class: 'primary', disabled: true, onclick: (e) => connect(e.currentTarget) }, data.items.length ? 'Connect another bank or card' : 'Connect a bank');
  show(
    header(c.label, me, back),
    nav('settings'),
    el('main', { class: 'main narrow' },
      el('section', { class: 'card', 'aria-label': c.label },
        el('div', { class: 'head' }, el('div', { class: 'row' }, serviceMark(c), el('h2', {}, 'Bank feed')), el('span', { class: data.items.length ? 'chip ok' : 'chip' }, data.items.length ? 'Connected' : 'Not connected')),
        !data.available && notice('The bank feed is waiting on the Plaid account. Once its keys are added, Connect a bank appears here.'),
        problem,
        data.items.length > 0 && el('ul', { class: 'lines', 'aria-label': 'Connected banks' }, data.items.map(item)),
        data.sandbox && data.available && notice('Test mode: banks connected here are Plaid test banks. Their made-up transactions go to their own "Sandbox ·" account in Statement and are never matched.'),
        consent,
        connectButton && el('div', { class: 'row' }, connectButton))),
  );
}

// --- Reconcile ----------------------------------------------------------------
// More -> Reconcile and one statement's screen (GET /api/reconcile,
// /api/reconcile/statements/...; rules in src/services/reconcile.js). A bank
// or card statement is read here in the browser (CSV or Excel) and only its
// rows are sent. Each line then shows where else it was found: the check
// register, QuickBooks, a job. For people who may see money only.

/** What the Reconcile screens remember while the app is open. */
// view: 'accounts' (balances and every line, owner 2026-12-22; the first view), 'statements' (the list), 'deposits'
// (every dollar in) or 'month-end' (the checklist), owner 2026-12-12. account: the account open in Accounts.
const reconView = { month: null, adding: false, filter: 'open', editing: null, view: 'accounts', account: null, accountQuery: '' };

/** The views of Money > Statement, as chips at the top: the accounts, the statements, every deposit, and the month-end checklist. */
function statementViews(me) {
  return el('div', { class: 'chips', role: 'group', 'aria-label': 'Statement view' }, [['accounts', 'Accounts'], ['statements', 'Statements'], ['deposits', 'Deposits'], ['month-end', 'Month-end']].map(([k, label]) =>
    el('button', { type: 'button', class: 'chip-btn', 'aria-pressed': String(reconView.view === k), onclick: () => { reconView.view = k; reconView.account = null; reconCache = null; reconcileScreen(me); } }, label)));
}
/**
 * Money > Statement > Accounts (owner, 2026-12-22): each bank and card account with its balance from the bank, and,
 * tapped, every one of its lines (uploaded statements and the bank feed alike), newest first by month, with search.
 * GET /api/bank-accounts and /api/bank-accounts/:id/lines (src/services/bankaccounts.js). A line opens its month's
 * statement, where it is explained. Amounts are cents; money out is negative, as in Reconcile.
 */
async function statementAccounts(me) {
  const list = await api('GET', '/api/bank-accounts');
  const monthOf = (d) => new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, 1).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  const synced = (t) => t && new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const account = list.find((a) => a.id === reconView.account);
  if (!account) {
    reconView.account = null;
    // A card says what is owed on it; a bank account what is in it.
    const card = (a) => el('button', { type: 'button', class: 'ac-card', onclick: () => { reconView.account = a.id; reconView.accountQuery = ''; statementAccounts(me); } },
      el('div', { class: 'ac-top' }, el('b', {}, a.name), el('span', { class: 'ac-pill' }, [a.kind === 'card' ? 'Card' : 'Bank', a.mask && `••${a.mask}`].filter(Boolean).join(' '))),
      a.balance?.currentCents != null
        ? el('div', { class: 'ac-bal' }, el('small', {}, a.kind === 'card' ? 'Owed' : 'Balance'), el('strong', {}, dollars(a.balance.currentCents)),
          a.balance.availableCents != null && el('span', { class: 'meta' }, `${a.kind === 'card' ? 'Available credit' : 'Available'} ${dollars(a.balance.availableCents)}`))
        : el('div', { class: 'ac-bal' }, el('span', { class: 'meta' }, 'No balance: not connected to the bank')),
      el('span', { class: 'meta' }, [`${a.lines} ${a.lines === 1 ? 'transaction' : 'transactions'}`, a.firstDate && `${monthOf(a.firstDate)} – ${monthOf(a.lastDate)}`, a.open > 0 && `${a.open} to explain`].filter(Boolean).join(' · ')),
      a.lastSynced && el('span', { class: 'meta' }, `Bank feed synced ${synced(a.lastSynced)}`));
    show(
      header('Statement', me), nav('money'), moneyTabs('reconcile'),
      el('main', { class: 'main' }, statementViews(me),
        list.length ? el('div', { class: 'ac-grid' }, list.map(card)) : el('p', { class: 'card meta center' }, 'No bank or card accounts yet. Connect one under Settings > Connections > Plaid, or upload a statement.')),
    );
    return;
  }
  // One account: search, then its lines by month, 200 at a time.
  const lines = [];
  let more = false;
  const body = el('div', { class: 'ac-lines' });
  const load = async (fresh) => {
    if (fresh) lines.length = 0;
    const last = lines[lines.length - 1];
    const q = encodeURIComponent(reconView.accountQuery ?? '');
    const page = await api('GET', `/api/bank-accounts/${account.id}/lines?q=${q}${last ? `&before=${last.date}|${last.id}` : ''}`);
    lines.push(...page.lines);
    more = page.more;
    paint();
  };
  const paint = () => {
    const months = [];
    for (const l of lines) {
      const key = l.date.slice(0, 7);
      if (months[months.length - 1]?.key !== key) months.push({ key, rows: [] });
      months[months.length - 1].rows.push(l);
    }
    body.replaceChildren(
      ...months.map((m) => el('section', { class: 'card', 'aria-label': monthOf(m.key) },
        el('div', { class: 'row' }, el('h2', {}, new Date(Number(m.key.slice(0, 4)), Number(m.key.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })), el('span', { class: 'spacer' }),
          el('span', { class: 'meta' }, `In ${dollars(m.rows.filter((l) => l.amountCents > 0).reduce((s, l) => s + l.amountCents, 0))} · Out ${dollars(-m.rows.filter((l) => l.amountCents < 0).reduce((s, l) => s + l.amountCents, 0))}`)),
        el('ul', { class: 'lines' }, m.rows.map((l) => el('li', {}, el('a', { class: 'line', href: `#/reconcile/${l.statementId}` },
          tick(l.explained ? 'done' : '', l.explained ? 'Explained' : 'Not explained yet', null),
          el('div', { class: 'what' }, el('b', {}, l.description), el('span', {}, [day(l.date), l.checkNumber && `Check ${l.checkNumber}`, l.fromFeed ? 'Bank feed' : 'Statement'].filter(Boolean).join(' · '))),
          el('span', { class: `when amount${l.amountCents > 0 ? ' in' : ''}` }, dollars(l.amountCents)))))))),
      ...[!lines.length && el('p', { class: 'card meta center' }, reconView.accountQuery ? 'Nothing matches.' : 'No transactions yet.'),
        more && el('button', { type: 'button', class: 'button', onclick: () => load(false) }, 'Show more')].filter(Boolean),
    );
  };
  let wait = null;
  const search = el('input', { type: 'search', 'aria-label': `Search ${account.name}`, placeholder: 'Search description, check # or amount', value: reconView.accountQuery ?? '', oninput: (e) => {
    reconView.accountQuery = e.target.value;
    clearTimeout(wait);
    wait = setTimeout(() => load(true).catch((err) => toast(err.message)), 250);
  } });
  show(
    header('Statement', me), nav('money'), moneyTabs('reconcile'),
    el('main', { class: 'main' }, statementViews(me),
      el('div', { class: 'ac-head' },
        iconButton('left', 'All accounts', { onclick: () => { reconView.account = null; statementAccounts(me); } }),
        el('div', { class: 'ac-title' }, el('b', {}, account.name),
          el('span', { class: 'meta' }, account.balance?.currentCents != null ? `${account.kind === 'card' ? 'Owed' : 'Balance'} ${dollars(account.balance.currentCents)}${account.balance.availableCents != null ? ` · Available ${dollars(account.balance.availableCents)}` : ''}` : `${account.lines} transactions`))),
      el('span', { class: 'search-wrap' }, search),
      body),
  );
  await load(true);
}

let reconCache = null;

/**
 * Money > Statement > Deposits: every dollar in on the bank statements (uploaded or from the bank feed), what explains
 * it (a QuickBooks payment or deposit, a job, a category or note), with the unidentified ones first.
 * GET /api/money/deposits (src/services/accounting.js). A deposit opens its statement, where it is explained.
 */
async function statementDeposits(me) {
  const d = await api('GET', '/api/money/deposits');
  const show2 = (rows) => rows.map((r) => el('li', {}, el('a', { class: 'line', href: `#/reconcile/${r.statementId}` },
    tick(r.open ? '' : 'done', r.open ? 'Not identified' : 'Explained', null),
    el('div', { class: 'what' }, el('b', {}, r.description), el('span', { class: r.open ? 'flag' : '' }, [day(r.date), r.account, r.open ? 'Not identified' : r.matched, r.fromFeed && 'Bank feed'].filter(Boolean).join(' · '))),
    el('span', { class: 'when amount' }, dollars(r.amountCents)))));
  const open = d.rows.filter((r) => r.open);
  const done = d.rows.filter((r) => !r.open);
  show(
    header('Statement', me),
    nav('money'),
    moneyTabs('reconcile'),
    el('main', { class: 'main' },
      statementViews(me),
      el('div', { class: 'db-tiles', role: 'group', 'aria-label': 'Deposits' },
        el('div', { class: 'db-tile' }, el('small', {}, 'All deposits'), el('b', {}, dollars(d.total)), el('span', { class: 'db-words' }, `${d.rows.length} deposits`)),
        el('div', { class: d.unidentified.count ? 'db-tile bad' : 'db-tile' }, el('small', {}, 'Not identified'), el('b', {}, dollars(d.unidentified.cents)), el('span', { class: 'db-words' }, `${d.unidentified.count} to identify`))),
      open.length > 0 && el('section', { class: 'card', 'aria-label': 'Deposits not identified' }, el('h2', {}, 'Not identified'), el('ul', { class: 'lines' }, show2(open))),
      el('section', { class: 'card', 'aria-label': 'Deposits explained' }, el('h2', {}, 'Explained'), done.length ? el('ul', { class: 'lines' }, show2(done)) : el('span', { class: 'meta' }, 'None yet'))),
  );
}

/** Statement's month as a month-only period bar: reconView.month ("YYYY-MM") <-> months back from now. */
function statementMonthBar(redraw) {
  const now = new Date();
  const [y, m] = reconView.month.split('-').map(Number);
  const p = { unit: 'month', offset: (y - now.getFullYear()) * 12 + (m - 1 - now.getMonth()) };
  return periodBar(p, () => { reconView.month = periodSpan(p)[0].slice(0, 7); redraw(); }, ['month']);
}

/**
 * Money > Statement > Month-end: what is still open for a month (last month first), as a checklist; each line opens its
 * record, and an empty list means the month is done. GET /api/money/month-end (src/services/accounting.js).
 */
async function statementMonthEnd(me, months) {
  const m = await api('GET', `/api/money/month-end?month=${reconView.month}`);
  const monthName = (x) => new Date(Number(x.slice(0, 4)), Number(x.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const item = (i) => el('section', { class: 'card', 'aria-label': i.label },
    el('div', { class: 'td-head' }, tick(i.count === 0 ? 'done' : '', i.count === 0 ? 'Done' : 'Open', null), el('b', {}, i.label), el('span', { class: `jb-chip static${i.count ? ' late' : ''}` }, i.count ? `${i.count}${i.cents ? ` · ${dollars(i.cents)}` : ''}` : 'Done')),
    i.count > 0 && el('ul', { class: 'lines' }, i.rows.slice(0, 25).map((r) => el('li', {}, el('a', { class: 'line', href: r.href },
      el('div', { class: 'what' }, el('b', {}, r.title), el('span', {}, r.sub.map(asDay).join(' · '))),
      r.cents != null && el('span', { class: 'when amount' }, dollars(Math.abs(r.cents))))))),
    i.count > 25 && el('span', { class: 'meta' }, `and ${i.count - 25} more`));
  show(
    header('Statement', me),
    nav('money'),
    moneyTabs('reconcile'),
    el('main', { class: 'main' },
      statementViews(me),
      el('div', { class: 'row' },
        statementMonthBar(() => reconcileScreen(me)),
        el('span', { class: 'spacer' }),
        el('span', { class: m.done ? 'chip ok' : 'chip warn' }, m.done ? `${monthName(m.month)} is done` : `${m.items.filter((i) => i.count).length} of ${m.items.length} open`)),
      ...m.items.map(item)),
  );
}

/** A CSV file as rows of cells; quoted cells may hold commas and line breaks. */
function parseCsv(source) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) { row.push(cell); rows.push(row); }
  return rows;
}

/** The first sheet of an Excel workbook as rows of cells (text or numbers), by column position. */
async function sheetRows(file) {
  const parts = await unzipParts(await file.arrayBuffer(), (name) => /^xl\/(sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/.test(name));
  const xml = (source) => new DOMParser().parseFromString(source, 'application/xml');
  const strings = parts.has('xl/sharedStrings.xml') ? [...xml(parts.get('xl/sharedStrings.xml')).getElementsByTagName('si')].map((si) => [...si.getElementsByTagName('t')].map((t) => t.textContent).join('')) : [];
  const first = [...parts.keys()].filter((n) => n.includes('worksheets/')).sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
  if (!first) throw new Error('That file has no sheet to read.');
  const column = (ref) => [...ref.replace(/\d+/g, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  return [...xml(parts.get(first)).getElementsByTagName('row')].map((row) => {
    const cells = [];
    for (const c of row.getElementsByTagName('c')) {
      const v = c.getElementsByTagName('v')[0]?.textContent;
      const type = c.getAttribute('t');
      cells[column(c.getAttribute('r'))] = type === 's' ? strings[Number(v)] : type === 'inlineStr' ? c.textContent : type === 'str' ? v : v === undefined ? '' : Number(v);
    }
    return Array.from(cells, (value) => value ?? '');
  });
}

/**
 * Reads a bank or card statement into lines. A PDF is read in the browser by public/statement-pdf.js (nothing is
 * sent anywhere), which also finds the statement's period and its opening and closing balance. A CSV or Excel
 * file carries neither, so its month is the one most of its lines fall in. For CSV or Excel: finds the heading
 * row by its Date and Amount (or Debit/Credit) columns, whatever the bank
 * calls them. Money out is made negative: a bank file already shows it that
 * way or in a debit column; a card file lists charges as plain positive
 * amounts, so when most amounts are positive on a card they are flipped.
 * @returns {{ rows: { date, description, amountCents, checkNumber }[], month, openingCents, closingCents }}
 */
async function readStatement(file, kind) {
  if (/\.pdf$/i.test(file.name)) return (await import('/statement-pdf.js')).readPdfStatement(file, kind);
  const table = /\.xlsx$/i.test(file.name) ? await sheetRows(file) : parseCsv(await file.text());
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const find = (heads, ...patterns) => { for (const p of patterns) { const i = heads.findIndex((h) => p.test(h)); if (i >= 0) return i; } return -1; };
  const top = table.slice(0, 40).findIndex((r) => r.some((c) => /date/i.test(clean(c))) && r.some((c) => /amount|debit|credit|withdrawal|deposit|charge/i.test(clean(c))));
  if (top < 0) throw new Error('No Date and Amount columns were found in that file.');
  const heads = table[top].map(clean);
  const at = {
    date: find(heads, /^(transaction |trans\.? |posting |posted |post )?date$/i, /date/i),
    description: find(heads, /description/i, /payee|merchant|name/i, /memo|details/i),
    amount: find(heads, /^amount/i, /amount/i),
    debit: find(heads, /debit|withdrawal|charge/i),
    credit: find(heads, /credit|deposit/i),
    check: find(heads, /check|chk/i, /^(ref|reference)( number| no\.?| #)?$/i),
  };
  const money = (value) => {
    if (typeof value === 'number') return Math.round(value * 100);
    const raw = clean(value);
    if (raw === '') return null;
    const n = Number(raw.replace(/[$,\s()]/g, '').replace(/^-|-$|^\+/g, ''));
    if (Number.isNaN(n)) return null;
    return Math.round(n * 100) * (/^\(.*\)$|^-|-$/.test(raw.replace(/\$/g, '')) ? -1 : 1);
  };
  const pad = (n) => String(n).padStart(2, '0');
  const date = (value) => {
    // Excel keeps a date as a count of days since 1900.
    if (typeof value === 'number' && value > 20000 && value < 80000) return new Date(Math.round((value - 25569) * 86400000)).toISOString().slice(0, 10);
    const raw = clean(value);
    let m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
    m = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/);
    if (m) return `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${pad(m[1])}-${pad(m[2])}`;
    return null;
  };
  const lines = [];
  for (const r of table.slice(top + 1)) {
    const day = date(r[at.date]);
    let cents = at.amount >= 0 ? money(r[at.amount]) : null;
    // Separate columns: what came in less what went out.
    if (cents === null && (at.debit >= 0 || at.credit >= 0)) cents = Math.abs(money(r[at.credit]) ?? 0) - Math.abs(money(r[at.debit]) ?? 0);
    if (!day || !cents) continue;
    lines.push({ date: day, description: clean(r[at.description]).slice(0, 300), amountCents: cents, checkNumber: at.check >= 0 ? clean(r[at.check]).replace(/\.0+$/, '').slice(0, 20) : '' });
  }
  if (lines.length === 0) throw new Error('No transactions were found in that file.');
  if (kind === 'card' && at.amount >= 0 && lines.filter((l) => l.amountCents > 0).length > lines.length / 2) for (const l of lines) l.amountCents = -l.amountCents;
  // The statement's month is the one most of its lines fall in.
  const counts = {};
  for (const r of lines) counts[r.date.slice(0, 7)] = (counts[r.date.slice(0, 7)] ?? 0) + 1;
  return { rows: lines, month: Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0], openingCents: null, closingCents: null };
}

async function reconcileScreen(me) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const canEdit = me.current.permissions.includes('financials.edit');
  // Statements arrive after the month ends, so the screen opens on last month.
  const now = new Date();
  const months = Array.from({ length: 18 }, (_, i) => { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  if (!reconView.month) [, reconView.month] = months;
  if (reconView.view === 'accounts') return statementAccounts(me);
  if (reconView.view === 'deposits') return statementDeposits(me);
  if (reconView.view === 'month-end') return statementMonthEnd(me, months);
  const data = await api('GET', `/api/reconcile?month=${reconView.month}`);
  const redraw = () => reconcileScreen(me);
  const problem = el('div', {});
  const monthName = (m) => new Date(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const tile = (value, label, bad) => el('div', { class: bad ? 'tile bad' : 'tile' }, el('b', {}, value), el('span', {}, label));
  const t = data.totals;

  const form = reconView.adding && el(
    'form',
    {
      class: 'form',
      'aria-label': 'Upload a statement',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const isNew = form.elements.account.value === '';
          const kind = isNew ? form.elements.kind.value : data.accounts.find((a) => a.id === form.elements.account.value).kind;
          // Several statements can be chosen at once (twenty-four at most: two years of one account). Each is read,
          // placed in the month it closes in and saved on its own, so one that cannot be read does not stop the rest.
          const chosen = [...form.elements.file.files].slice(0, 24);
          if (chosen.length === 0) throw new Error('Choose the statement file.');
          const balance = (field) => (form.elements[field].value.trim() === '' ? null : needDollars(form.elements[field].value, 'the balance'));
          // The balance boxes belong to a single statement: for one file what is typed (or was read into them) is used.
          const typed = chosen.length === 1 ? { openingCents: balance('opening'), closingCents: balance('closing') } : null;
          const accountId = isNew ? (await api('POST', '/api/reconcile/accounts', { name: form.elements.name.value, kind })).id : form.elements.account.value;
          const done = [];
          for (const file of chosen) {
            try {
              const read = await readStatement(file, kind);
              // A PDF whose lines do not reach its closing balance was misread somewhere. Saying what was read (how
              // many lines, how much in and out, and by how much it is off) usually shows where: a difference equal
              // to the checks, say, means the checks were missed.
              const [opening, closing] = typed ? [typed.openingCents, typed.closingCents] : [read.openingCents, read.closingCents];
              const sum = read.rows.reduce((n, r) => n + r.amountCents, 0);
              if (read.layout && opening != null && closing != null && opening + sum !== closing) {
                const moneyIn = read.rows.filter((r) => r.amountCents > 0).reduce((n, r) => n + r.amountCents, 0);
                throw Object.assign(new Error(`Read ${read.rows.length} lines: ${dollars(moneyIn)} in, ${dollars(moneyIn - sum)} out. Opening ${dollars(opening)}, closing ${dollars(closing)}. Off by ${dollars(Math.abs(closing - opening - sum))}.`), { layout: read.layout });
              }
              const made = await api('POST', '/api/reconcile/statements', { accountId, month: read.month, fileName: file.name, openingCents: typed ? typed.openingCents : read.openingCents, closingCents: typed ? typed.closingCents : read.closingCents, rows: read.rows });
              done.push({ file: file.name, month: read.month, made });
            } catch (err) {
              done.push({ file: file.name, problem: err.message, layout: err.layout });
            }
          }
          const saved = done.filter((d) => d.made);
          // One file that failed: its result is shown like a bulk upload's, so the layout can be copied from it.
          if (saved.length === 0 && chosen.length === 1 && !done[0].layout) throw new Error(done[0].problem);
          reconView.adding = false;
          reconView.filter = 'open';
          if (saved.length > 0) reconView.month = saved.map((d) => d.month).sort().pop();
          if (chosen.length === 1 && saved.length === 1) {
            toast(`${saved[0].made.lines} lines · ${saved[0].made.matched} matched`);
            return go(`#/reconcile/${saved[0].made.id}`);
          }
          // After a bulk upload the list says what became of each file.
          reconView.results = done;
          if (chosen.length > 1) toast(`${saved.length} of ${chosen.length} statements saved`);
          await reconcileScreen(me);
        });
      },
    },
    el('label', {}, 'Account', el('select', { name: 'account', onchange: () => { newAccount.hidden = form.elements.account.value !== ''; } }, data.accounts.map((a) => el('option', { value: a.id }, a.name)), el('option', { value: '' }, 'New account'))),
  );
  const newAccount = form && el('div', { class: 'form', hidden: data.accounts.length > 0 }, el('label', {}, 'Name', el('input', { name: 'name', maxlength: 60, autocomplete: 'off' })), el('label', {}, 'Type', el('select', { name: 'kind' }, el('option', { value: 'bank' }, 'Bank'), el('option', { value: 'card' }, 'Card'))));
  const balances = form && el('div', { class: 'grid-2' }, el('label', {}, 'Opening balance', el('input', { name: 'opening', inputmode: 'decimal', autocomplete: 'off' })), el('label', {}, 'Closing balance', el('input', { name: 'closing', inputmode: 'decimal', autocomplete: 'off' })));
  if (form) {
    form.append(
      newAccount,
      el('label', {}, 'Statement files', el('input', {
        name: 'file', type: 'file', accept: '.csv,.xlsx,.pdf', required: true, multiple: true,
        // One PDF: its balances are read straight away and shown, to be checked before saving. Several files: each
        // statement's own balances are used, so the two boxes are put away.
        onchange: async () => {
          const files = [...form.elements.file.files];
          balances.hidden = files.length > 1;
          if (files.length !== 1 || !/\.pdf$/i.test(files[0].name)) return;
          try {
            const isNew = form.elements.account.value === '';
            const read = await readStatement(files[0], isNew ? form.elements.kind.value : data.accounts.find((a) => a.id === form.elements.account.value).kind);
            const show = (cents) => (cents == null ? '' : (cents / 100).toFixed(2));
            form.elements.opening.value = show(read.openingCents);
            form.elements.closing.value = show(read.closingCents);
            problem.replaceChildren();
          } catch (err) {
            problem.replaceChildren(notice(err.message, 'error'));
          }
        },
      })),
      balances,
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => { reconView.adding = false; redraw(); } }, 'Cancel')),
    );
  }

  show(
    header('Statement', me),
    nav('money'),
    moneyTabs('reconcile'),
    el(
      'main',
      { class: 'main' },
      statementViews(me),
      el(
        'div',
        { class: 'row' },
        statementMonthBar(redraw),
        el('span', { class: 'spacer' }),
        canEdit && !reconView.adding && iconButton('up', 'Upload a statement', { onclick: () => { reconView.adding = true; redraw(); } }),
      ),
      problem,
      form && el('section', { class: 'card', 'aria-label': 'Upload a statement' }, form),
      // What became of each file of the last bulk upload; the x puts the list away.
      reconView.results && el('section', { class: 'card', 'aria-label': 'Upload results' },
        el('div', { class: 'row' }, el('b', {}, 'Uploaded'), el('span', { class: 'spacer' }), iconButton('x', 'Close the upload results', { onclick: () => { reconView.results = null; redraw(); } })),
        el('ul', { class: 'lines' }, reconView.results.map((d) => el('li', { class: 'line' },
          d.made
            ? el('a', { class: 'what', href: `#/reconcile/${d.made.id}` }, el('b', {}, monthName(d.month)), el('span', {}, `${d.file} · ${d.made.lines} lines · ${d.made.matched} matched`))
            : [el('div', { class: 'what' }, el('b', {}, d.file), el('span', { class: 'flag' }, d.problem)),
              // The statement's shape with every name and number blanked, to send to whoever is tuning the reader.
              d.layout && iconButton('file', `Copy the layout of ${d.file} (no names or numbers)`, { onclick: async () => {
                try { await navigator.clipboard.writeText(d.layout); toast('Layout copied: no names or numbers in it'); } catch { toast('The layout could not be copied.'); }
              } })])))),
      el(
        'div',
        { class: 'tiles', role: 'group', 'aria-label': 'Totals' },
        tile(`${t.matched} of ${t.lines}`, 'Lines matched'),
        tile(String(t.open), 'Need review', t.open > 0),
        tile(String(t.notInBooks), 'Not in QuickBooks', t.notInBooks > 0),
        tile(dollars(t.outstandingCents), `${t.outstandingCount} ${t.outstandingCount === 1 ? 'check' : 'checks'} outstanding`),
      ),
      el(
        'section',
        { class: 'card', 'aria-label': 'Statements' },
        el('h2', {}, 'Statements'),
        data.statements.length === 0
          ? el('span', { class: 'meta' }, 'None')
          // A statement that is still open is removed by sliding its row (a closed one is reopened first).
          : el('ul', { class: 'lines' }, data.statements.map((s) => el('li', {}, lineSwipe(canEdit && !s.closed, `statement ${s.accountName}`, [el(
            'a',
            { class: 'line', href: `#/reconcile/${s.id}` },
            el('span', { class: 'what' }, el('b', {}, s.accountName), el('span', {}, `${s.kind === 'card' ? 'Card' : 'Bank'} · ${s.lines} lines`)),
            // The account's balance at the end of the statement (reconcile.js overview); each day's is on the statement.
            s.balanceCents != null && el('span', { class: 'when amount' }, dollars(s.balanceCents), el('small', {}, s.lastDay ? `${day(s.lastDay)} balance` : 'Balance')),
            el('span', { class: s.closed ? 'chip ok' : s.open > 0 ? 'chip off' : 'chip' }, s.closed ? 'Closed' : s.open > 0 ? `${s.open} open` : 'Ready'),
          )], async () => {
            if (!confirm('Remove this statement?')) return;
            try { await api('DELETE', `/api/reconcile/statements/${s.id}`); } catch (err) { toast(err.message); }
            redraw();
          }, 'face')))),
      ),
      data.outstanding.length > 0 && el(
        'section',
        { class: 'card', 'aria-label': 'Checks outstanding' },
        el('div', { class: 'row' }, el('h2', {}, 'Checks outstanding'), el('span', { class: 'spacer' }), el('span', { class: 'amount' }, dollars(t.outstandingCents))),
        el('ul', { class: 'lines' }, data.outstanding.map((c) => el('li', { class: 'line' }, el('span', { class: 'what' }, el('b', {}, `#${c.checkNumber} · ${c.payee}`), el('span', {}, [day(c.checkDate), c.projectName].filter(Boolean).join(' · '))), el('span', { class: 'when amount' }, dollars(c.amountCents))))),
      ),
    ),
  );
}

/**
 * The account's balance at the end of each day of a statement (owner, 2026-12-18: "Show Daily Balance here, like
 * tobi"), newest day first, with that day's change. Worked out from the statement itself: its opening balance plus
 * each line in date order (a statement is only saved when opening plus its lines equals closing, so with only the
 * closing balance the opening is closing less the lines). Nothing shows when the statement has neither balance.
 * Amounts are cents, signed as on the statement.
 */
function dailyBalanceCard(s) {
  const net = s.lines.reduce((total, l) => total + l.amountCents, 0);
  const start = s.openingCents ?? (s.closingCents == null ? null : s.closingCents - net);
  if (start == null || s.lines.length === 0) return null;
  const byDay = new Map();
  for (const l of s.lines) byDay.set(l.txnDate, (byDay.get(l.txnDate) ?? 0) + l.amountCents);
  let running = start;
  const days = [...byDay].sort(([x], [y]) => x.localeCompare(y)).map(([date, change]) => { running += change; return { date, change, balance: running }; }).reverse();
  return el(
    'section',
    { class: 'card', 'aria-label': 'Daily balance' },
    el('div', { class: 'row' }, el('h2', {}, 'Daily balance'), el('span', { class: 'spacer' }), el('span', { class: 'meta' }, `Opening ${dollars(start)}`)),
    el('ul', { class: 'lines daily-bal' }, days.map((d) => el('li', { class: 'line' },
      el('span', { class: 'what' }, el('b', {}, day(d.date)), el('span', {}, `${d.change >= 0 ? '+' : '−'}${dollars(Math.abs(d.change))} that day`)),
      el('span', { class: 'when amount' }, dollars(d.balance))))),
  );
}

async function statementScreen(me, id) {
  if (!me.current.permissions.includes('financials.view')) return go('#/jobs');
  const canEdit = me.current.permissions.includes('financials.edit');
  const [s, jobs] = await Promise.all([api('GET', `/api/reconcile/statements/${id}`), api('GET', '/api/projects')]);
  const redraw = async () => { const y = window.scrollY; await statementScreen(me, id); window.scrollTo(0, y); };
  const problem = el('div', {});
  const attempt = async (work) => {
    try {
      await work();
      await redraw();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
      window.scrollTo(0, 0);
    }
  };
  const settled = (l) => l.checkId || l.qbPaymentId || l.projectId || l.splits.length > 0 || l.category || l.note;
  const shown = { all: s.lines, open: s.lines.filter((l) => !settled(l)), matched: s.lines.filter((l) => l.checkId || l.qbPaymentId) };
  const may = canEdit && !s.closed;
  // The company's QuickBooks categories and earlier answers come with the statement (GET /api/reconcile/statements/:id).
  const categories = [...new Set([...(s.categories ?? []), ...s.lines.flatMap((l) => [l.category, l.qbCategory])].filter(Boolean))].sort((a, b) => a.localeCompare(b));

  const lineCard = (l) => {
    const job = l.projectName || l.qbProjectName;
    const what = l.category || l.qbCategory;
    const chips = el(
      'div',
      { class: 'trail' },
      l.checkId && el('span', { class: 'src ok' }, `Check #${l.registerNumber}`),
      el('span', { class: l.qbPaymentId ? 'src ok' : 'src no' }, l.qbPaymentId ? 'QuickBooks' : 'Not in QuickBooks'),
      (job || what) && el('span', { class: 'src job' }, [job, what].filter(Boolean).join(' · ')),
      // Split across jobs (0067): each job and its share.
      ...l.splits.map((p) => el('span', { class: 'src job' }, `${p.jobName} ${dollars(p.cents)}`)),
      l.note && el('span', { class: 'src' }, l.note),
    );
    const editing = may && (reconView.editing === l.id || !settled(l));
    // Split across jobs (owner, 2026-12-14): "Split" turns the one job into rows of job + amount that must add up to
    // the line; "One job" turns it back. Amounts are typed in dollars and sent in cents (PUT { splits }).
    const jobOptions = (selected) => [el('option', { value: '' }, 'Choose a job'), ...jobs.map((j) => el('option', { value: j.id, selected: j.id === selected }, j.name))];
    const left = el('span', { class: 'meta split-left', role: 'status' });
    const rows = el('div', { class: 'split-rows' });
    const cents = (text) => Math.round(Number(String(text ?? '').replace(/[$,\s]/g, '')) * 100);
    const recount = () => {
      const used = [...rows.querySelectorAll('input[name="share"]')].reduce((t, i) => t + (Number.isFinite(cents(i.value)) ? cents(i.value) : 0), 0);
      const rest = Math.abs(l.amountCents) - used;
      // The real figures (owner, 2026-12-14): what the parts come to, against the line's own amount.
      left.textContent = `${dollars(used)} of ${dollars(Math.abs(l.amountCents))}${rest === 0 ? ' · adds up' : ` · ${dollars(Math.abs(rest))} ${rest > 0 ? 'left' : 'too much'}`}`;
      left.classList.toggle('flag', rest !== 0);
    };
    const addRow = (projectId = '', amount = '') => {
      const row = el('div', { class: 'split-row' },
        el('select', { name: 'shareJob', 'aria-label': 'Job for this part' }, jobOptions(projectId)),
        el('input', { name: 'share', 'aria-label': 'Amount for this job', inputmode: 'decimal', placeholder: '$0.00', value: amount, autocomplete: 'off', oninput: recount }),
        iconButton('x', 'Remove this job', { onclick: () => { row.remove(); recount(); } }));
      rows.append(row);
      recount();
    };
    const splitting = { on: l.splits.length > 0 };
    const splitBox = el('div', { class: 'split-box', hidden: !splitting.on }, rows, el('div', { class: 'row' }, el('button', { type: 'button', class: 'link', onclick: () => addRow() }, 'Add a job'), el('span', { class: 'spacer' }), left));
    const oneJob = el('select', { name: 'job', 'aria-label': 'Job', hidden: splitting.on }, el('option', { value: '' }, 'No job'), jobs.map((j) => el('option', { value: j.id, selected: j.id === l.projectId }, j.name)));
    const toggleSplit = el('button', { type: 'button', class: 'link', onclick: () => {
      splitting.on = !splitting.on;
      if (splitting.on && rows.childElementCount === 0) { addRow(oneJob.value); addRow(); }
      splitBox.hidden = !splitting.on; oneJob.hidden = splitting.on;
      toggleSplit.textContent = splitting.on ? 'One job' : 'Split';
      if (splitting.on) rows.querySelector('select')?.focus();
    } }, splitting.on ? 'One job' : 'Split');
    for (const p of l.splits) addRow(p.projectId, (Math.abs(p.cents) / 100).toFixed(2));
    // Split sits with the line's tags, beside "Not in QuickBooks" (owner, 2026-12-14), not squeezed next to the job.
    if (editing) chips.append(toggleSplit);
    const editor = editing && el(
      'form',
      {
        class: 'recon-edit',
        'aria-label': `Settle ${l.description}`,
        onsubmit: (e) => {
          e.preventDefault();
          attempt(async () => {
            const f = e.target.elements;
            const sign = Math.sign(l.amountCents);
            const parts = splitting.on ? [...rows.querySelectorAll('.split-row')].map((r) => ({ projectId: r.querySelector('select').value, amountCents: sign * cents(r.querySelector('input').value) })) : null;
            if (parts && parts.some((p) => !p.projectId || !Number.isFinite(p.amountCents) || p.amountCents === 0)) throw new Error('Choose a job and an amount for each part.');
            await api('PUT', `/api/reconcile/lines/${l.id}`, {
              qbPaymentId: f.qb ? f.qb.value || null : undefined,
              ...(parts ? { splits: parts } : { projectId: f.job.value || null, ...(l.splits.length > 0 ? { splits: [] } : {}) }),
              category: f.category.value,
              note: f.note.value,
            });
            reconView.editing = null;
          });
        },
      },
      (l.qbPaymentId || l.candidates.length > 0) && el(
        'select',
        { name: 'qb', 'aria-label': 'In QuickBooks' },
        el('option', { value: '' }, 'Not in QuickBooks'),
        l.qbPaymentId && el('option', { value: l.qbPaymentId, selected: true }, [l.qbPayee || l.qbCategory, 'matched'].filter(Boolean).join(' · ')),
        l.candidates.map((c) => el('option', { value: c.id }, [c.payee || c.category, day(c.txnDate), c.docNumber && `#${c.docNumber}`].filter(Boolean).join(' · '))),
      ),
      oneJob,
      el('input', { name: 'category', 'aria-label': 'Category', placeholder: 'Category', maxlength: 80, list: 'recon-categories', value: l.category, autocomplete: 'off' }),
      splitBox,
      el('input', { name: 'note', 'aria-label': 'Note', placeholder: 'Note', maxlength: 200, value: l.note, autocomplete: 'off' }),
      el('button', { type: 'submit', class: 'primary' }, 'Save'),
    );
    const node = el(
      'li',
      { class: 'tx' },
      el(
        'div',
        { class: 'row' },
        el('span', { class: 'what' }, el('b', {}, l.description), el('span', { class: 'meta' }, [day(l.txnDate), l.checkNumber && `check ${l.checkNumber}`].filter(Boolean).join(' · '))),
        el('span', { class: l.amountCents > 0 ? 'amount in' : 'amount' }, dollars(l.amountCents)),
      ),
      chips,
      editor,
    );
    // A settled line opens again when its words are clicked.
    if (may && settled(l) && reconView.editing !== l.id) editOnHold(node, () => { reconView.editing = l.id; redraw(); }, { words: '.row' });
    return node;
  };

  const filter = (key, label) => el('button', { type: 'button', class: 'filter', 'aria-pressed': String(reconView.filter === key), onclick: () => { reconView.filter = key; redraw(); } }, label, el('span', { class: 'count' }, String(shown[key].length)));
  if (!shown[reconView.filter]) reconView.filter = 'open';
  const list = shown[reconView.filter];
  show(
    header(s.accountName, me, { href: '#/reconcile', label: 'Statement' }),
    nav('money'),
    el(
      'main',
      { class: 'main' },
      el(
        'div',
        { class: 'row' },
        el('div', { class: 'filters', role: 'group', 'aria-label': 'Show' }, filter('open', 'Open'), filter('matched', 'Matched'), filter('all', 'All')),
        el('span', { class: 'spacer' }),
        s.closed && el('span', { class: 'chip ok' }, 'Closed'),
        canEdit && !s.closed && iconButton('check', 'Close statement', { onclick: () => attempt(() => api('POST', `/api/reconcile/statements/${id}/close`)) }),
        canEdit && s.closed && iconButton('restore', 'Reopen statement', { onclick: () => attempt(() => api('POST', `/api/reconcile/statements/${id}/reopen`)) }),
      ),
      problem,
      el('datalist', { id: 'recon-categories' }, categories.map((c) => el('option', { value: c }))),
      dailyBalanceCard(s),
      el('section', { class: 'card', 'aria-label': 'Lines' }, list.length === 0 ? el('span', { class: 'meta' }, 'None') : el('ul', { class: 'lines' }, list.map(lineCard))),
      el('span', { class: 'meta' }, [new Date(Number(s.month.slice(0, 4)), Number(s.month.slice(5)) - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' }), s.openingCents !== null && `Opening ${dollars(s.openingCents)}`, s.closingCents !== null && `Closing ${dollars(s.closingCents)}`].filter(Boolean).join(' · ')),
    ),
  );
}

/**
 * A record table (owner, 2026-12-22: Clients and Team "as database tables"): one row per record with its columns,
 * the whole row opens the record (click, Enter or Space; the name is also a link). On a phone (styles.css, .rt) each
 * row becomes a card with its column names beside the values, so nothing is lost and nothing scrolls sideways.
 * columns: [{ head, cell(row) -> node|string, cls }]; first column is the name. open(row): where the row goes.
 */
function recordTable(label, columns, rows, open) {
  return el('table', { class: 'rt', 'aria-label': label },
    el('thead', {}, el('tr', {}, columns.map((c) => el('th', { class: c.cls ?? '', scope: 'col' }, c.head)))),
    el('tbody', {}, rows.map((r) => el('tr', {
      tabindex: '0',
      onclick: (e) => { if (!e.target.closest('a, button, input, label')) open(r); },
      onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); open(r); } },
    }, columns.map((c) => el('td', { class: c.cls ?? '', 'data-label': c.head }, c.cell(r) ?? ''))))));
}

// --- Clients ------------------------------------------------------------------
// The Clients tab and one client's profile, for the people who run jobs
// (projects.edit). Reads/writes /api/clients (src/services/clients.js). The
// server leaves the money parts out for people who may not see money, so
// those cards simply do not appear for them.

// selecting / picked: the list's multi-select (archive or restore several clients at once); cleared on leaving it.
const clientsView = { query: '', archived: false, selecting: false, picked: new Set() };

async function clientsScreen(me) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  const clients = await api('GET', '/api/clients');
  const list = el('div', { class: 'groups' });
  // Selecting several: the select icon turns every card into a tick row; the bar that appears archives
  // (or, among archived clients, restores) all that are ticked. PATCH /api/clients/:id, one client at a time.
  const bar = el('div', { class: 'pick-bar', role: 'group', 'aria-label': 'Selected clients' });
  const drawBar = () => {
    const n = clientsView.picked.size;
    bar.hidden = !clientsView.selecting;
    const verb = clientsView.archived ? 'Restore' : 'Archive';
    bar.replaceChildren(
      el('b', {}, `${n} selected`),
      el('span', { class: 'spacer' }),
      iconButton(clientsView.archived ? 'restore' : 'archive', `${verb} selected clients`, {
        disabled: n === 0,
        onclick: async () => {
          if (!confirm(`${verb} ${n === 1 ? '1 client' : `${n} clients`}?`)) return;
          let done = 0;
          try {
            for (const id of clientsView.picked) { await api('PATCH', `/api/clients/${id}`, { archived: !clientsView.archived }); done += 1; }
          } catch (err) {
            toast(err.message);
          }
          if (done > 0) toast(`${done === 1 ? '1 client' : `${done} clients`} ${clientsView.archived ? 'restored' : 'archived'}`);
          clientsView.selecting = false;
          clientsView.picked.clear();
          clientsScreen(me);
        },
      }),
      iconButton('x', 'Stop selecting', { onclick: () => { clientsView.selecting = false; clientsView.picked.clear(); clientsScreen(me); } }),
    );
  };
  const draw = () => {
    const q = clientsView.query.trim().toLowerCase();
    const found = clients.filter((c) => c.archived === clientsView.archived && (!q || [c.name, c.contact ?? '', c.phone, c.email].some((v) => v.toLowerCase().includes(q))));
    const face = (c) => [
      el('div', { class: 'row' }, el('span', { class: 'name' }, c.name), el('span', { class: 'chip' }, c.jobs === 1 ? '1 job' : `${c.jobs} jobs`)),
      (c.contact || c.phone || c.email) && el('span', { class: 'meta' }, [c.contact, c.phone || c.email].filter(Boolean).join(' · ')),
      c.owesCents !== undefined && el('div', { class: 'row' }, el('span', { class: 'meta' }, 'Owes'), el('b', {}, dollars(c.owesCents))),
    ];
    // The table (Name, Phone, Address, Email, and for money people Contract price and Collected); a row opens the
    // client's profile (Profile, Jobs, Payments). Selecting several still uses the tick cards.
    const money = clients.some((c) => c.contractCents !== undefined);
    if (!clientsView.selecting && found.length) {
      list.replaceChildren(recordTable('Clients', [
        { head: 'Name', cls: 'name', cell: (c) => el('span', {}, el('a', { href: `#/clients/${c.id}` }, c.name), el('span', { class: 'chip' }, c.jobs === 1 ? '1 job' : `${c.jobs} jobs`)) },
        { head: 'Phone', cell: (c) => c.phone },
        { head: 'Address', cell: (c) => c.address },
        { head: 'Email', cls: 'wrap', cell: (c) => c.email },
        ...(money ? [
          { head: 'Contract price', cls: 'num', cell: (c) => (c.contractCents ? dollars(c.contractCents) : '—') },
          { head: 'Collected', cls: 'num', cell: (c) => (c.collectedCents ? dollars(c.collectedCents) : '—') },
        ] : []),
      ], found, (c) => go(`#/clients/${c.id}`)));
      drawBar();
      return;
    }
    list.replaceChildren(
      ...found.map((c) => (clientsView.selecting
        // While selecting, the whole card is the tick: tapping it never opens the client.
        ? el('label', { class: clientsView.picked.has(c.id) ? 'card job pick on' : 'card job pick' }, el('input', { type: 'checkbox', 'aria-label': `Select ${c.name}`, checked: clientsView.picked.has(c.id), onchange: (e) => { if (e.target.checked) clientsView.picked.add(c.id); else clientsView.picked.delete(c.id); e.target.closest('.pick').classList.toggle('on', e.target.checked); drawBar(); } }), el('div', { class: 'pick-face' }, face(c)))
        : el('a', { class: 'card job', href: `#/clients/${c.id}` }, face(c)))),
      ...(found.length === 0 ? [el('p', { class: 'meta' }, clientsView.archived ? 'No archived clients.' : clients.length === 0 ? 'No clients yet.' : 'No clients match.')] : []),
    );
    drawBar();
  };
  const search = el('input', { type: 'search', 'aria-label': 'Search clients', placeholder: 'Search clients', value: clientsView.query, oninput: (e) => { clientsView.query = e.target.value; draw(); } });
  show(header('Clients', me), nav('clients'), el('main', { class: 'main clients-main' }, peopleSwitch('clients'), el('div', { class: 'row search-row' }, search, clients.some((c) => c.archived === clientsView.archived) && iconButton('select', 'Select clients', { 'aria-pressed': String(clientsView.selecting), onclick: () => { clientsView.selecting = !clientsView.selecting; clientsView.picked.clear(); draw(); } }), clients.some((c) => c.archived) && iconButton('archive', clientsView.archived ? 'Show active clients' : 'Show archived clients', { 'aria-pressed': String(clientsView.archived), onclick: () => { clientsView.archived = !clientsView.archived; clientsView.selecting = false; clientsView.picked.clear(); clientsScreen(me); } }), iconButton('plus', 'Add a client', { href: '#/clients/new' })), bar, list));
  draw();
}

/**
 * The E-mail card of a job, a coordinator or a client: conversations read from and sent with
 * the signed-in person's own Gmail through `path` (/api/projects/:id/mail,
 * /api/coordinators/:id/mail or /api/clients/:id/mail; src/services/mail.js). Three views in
 * the one card: the list of conversations, one conversation, and the form to write or answer.
 * `subject` starts a new message's subject (a job's name, so the message is filed with the job).
 * Nothing is asked of Gmail until the card is first on screen, so opening the page stays
 * quick, and nothing read is kept by Tectura. Message text is shown as plain text. Without a
 * connected Gmail the card is one line that leads to the Gmail connection.
 */
function mailCard(path, subject = '', opts = {}) {
  // The Mail section passes opts: where to read and send (its own routes), which conversation
  // to start on (or a new message), and where "back" leads (its list, a page of its own).
  const readAt = opts.readPath ?? path;
  const sendAt = opts.sendPath ?? path;
  const card = el('section', { class: 'card job-sum', 'aria-label': 'E-mail', 'aria-busy': 'true' });
  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  const head = (...children) => el('div', { class: 'js-row mail-head' }, ...children);
  const home = () => (opts.onBack ? opts.onBack() : list());
  const fail = (err) => { card.replaceChildren(head(iconButton('left', 'Back to conversations', { onclick: home })), el('p', { class: 'meta' }, err.message)); };

  // Writing. `m` says what kind: { to, cc, bcc, subject } to start from; `thread` for an answer
  // (Gmail keeps it in that conversation, and it quotes the message it answers); `forward`
  // ({ threadId, messageId, files }) to pass a message on with its files; `html` and `draftId`
  // to carry on with a draft. Files are read in the browser and sent with the message.
  const write = (m = {}) => {
    const thread = m.thread ?? null;
    const back = () => (thread ? open(thread.id) : home());
    const input = (name, label, attrs) => el('label', {}, label, el('input', { name, autocomplete: 'off', inputmode: name === 'subject' ? null : 'email', autocapitalize: name === 'subject' ? null : 'none', ...attrs }));
    // An answer carries the message it answers underneath, the way mail programs do.
    const last = thread && !m.html ? [...thread.messages].reverse().find((x) => !x.draft) : null;
    const quoted = last ? `<br><div>On ${when(last.at)}, ${asText(last.sent ? 'you' : last.from)} wrote:</div><blockquote>${asText(last.text.slice(0, 5000))}</blockquote>` : '';
    // m.text: words handed in by an e-mail button elsewhere (mailHref), put above the signature.
    const lead = m.text ? `<div>${asText(m.text)}</div>` : '';
    const blank = m.html ?? `${lead}<div><br></div>${quoted}`;
    const editor = richEditor('Message', blank);
    let draftId = m.draftId ?? null;

    // Files to send: chosen with the paper clip, shown as chips that can be taken off again.
    const files = [];
    const chips = el('div', { class: 'mail-files' });
    const drawChips = () => chips.replaceChildren(
      ...(m.forward?.files ?? []).map((f) => el('span', { class: 'mail-file' }, icon('clip'), el('span', {}, f.name))),
      ...files.map((f) => el('span', { class: 'mail-file' }, icon('clip'), el('span', {}, f.name), iconButton('x', `Remove ${f.name}`, { class: 'mail-unclip', onclick: () => { files.splice(files.indexOf(f), 1); drawChips(); } }))),
    );
    const picker = el('input', { type: 'file', multiple: true, hidden: true, 'aria-label': 'Attach files', onchange: async () => {
      for (const file of picker.files) {
        // 18 MB together is what one e-mail can carry; the server checks again.
        if (files.reduce((sum, f) => sum + f.size, 0) + file.size > 18 * 1024 * 1024) { toast('Those files are too large to send together (18 MB at most).'); break; }
        const url = await new Promise((done, failed) => { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.onerror = failed; reader.readAsDataURL(file); }).catch(() => null);
        if (url) files.push({ name: file.name, mime: file.type, size: file.size, base64: String(url).split(',')[1] ?? '' });
      }
      picker.value = '';
      drawChips();
    } });
    drawChips();

    // --- The AI helper (owner, 2026-12-17: "add Ai assistant to help compose emails"; POST /api/mail/assist) ---
    // "AI" opens a small panel: say what to write and press Write, or rework what is written (Improve, Shorter,
    // Formal, Friendly). The answer replaces the words above the signature; Undo puts the earlier text back.
    // Nothing is sent: the person reads and changes it, then presses Send.
    let before = null;
    const ask = el('textarea', { rows: 2, maxlength: 1000, 'aria-label': 'What should the e-mail say?', placeholder: thread ? 'What should the reply say? (or leave empty for a helpful reply)' : 'What should the e-mail say? e.g. ask for the permit status and next inspection date' });
    const undo = el('button', { type: 'button', class: 'ai-undo', hidden: true, onclick: () => { if (before !== null) editor.set(before); before = null; undo.hidden = true; } }, 'Undo');
    const status = el('span', { class: 'meta ai-status', role: 'status' });
    // Only the words above the signature are the draft (the server also cuts any quoted earlier mail).
    const draftWords = async () => {
      let text = editor.text();
      const sig = await (mailSignature ?? Promise.resolve('')).catch(() => '');
      const first = sig ? String(sig).replace(/<[^>]+>/g, '\n').split('\n').map((l) => l.trim()).find(Boolean) : '';
      if (first && text.includes(first)) text = text.slice(0, text.indexOf(first));
      return text.trim();
    };
    const assist = async (mode, button) => {
      const buttons = [...aiPanel.querySelectorAll('button')];
      buttons.forEach((b) => { b.disabled = true; });
      button.classList.add('busy');
      status.textContent = 'Writing…';
      try {
        const got = await api('POST', '/api/mail/assist', { mode, instruction: ask.value.trim(), subject: form.subject.value, to: form.to.value, draft: await draftWords(), threadId: thread?.id });
        before = editor.html();
        const sig = await (mailSignature ?? Promise.resolve('')).catch(() => '');
        editor.set(`<div>${asText(got.body)}</div><div><br></div>${sig ? `<div>${asHtml(sig)}</div>` : ''}${quoted}`);
        if (!form.subject.value.trim() && got.subject) form.subject.value = got.subject;
        undo.hidden = false;
        status.textContent = 'Check it, then Send.';
      } catch (err) {
        status.textContent = '';
        toast(err.message);
      } finally {
        buttons.forEach((b) => { b.disabled = false; });
        button.classList.remove('busy');
      }
    };
    const aiButton = (mode, words, cls = '') => el('button', { type: 'button', class: `ai-chip ${cls}`.trim(), onclick: (e) => assist(mode, e.currentTarget) }, words);
    const aiPanel = el('div', { class: 'ai-panel', hidden: true },
      ask,
      el('div', { class: 'ai-row' },
        aiButton('write', thread ? 'Write reply' : 'Write', 'primary'),
        aiButton('improve', 'Improve'), aiButton('shorter', 'Shorter'), aiButton('formal', 'Formal'), aiButton('friendly', 'Friendly'),
        undo, status));
    const aiToggle = el('button', { type: 'button', class: 'ai-toggle', 'aria-expanded': 'false', onclick: (e) => {
      aiPanel.hidden = !aiPanel.hidden;
      e.currentTarget.setAttribute('aria-expanded', String(!aiPanel.hidden));
      if (!aiPanel.hidden) ask.focus();
    } }, icon('spark'), el('span', {}, 'AI help'));
    const body = () => ({ ...Object.fromEntries(new FormData(form)), text: editor.text(), html: editor.html(), threadId: thread?.id, draftId, files: files.map(({ name, mime, base64 }) => ({ name, mime, base64 })) });
    const more = el('div', { class: 'mail-more-fields', hidden: !(m.cc || m.bcc) }, input('cc', 'Cc', { value: m.cc ?? '', maxlength: 600 }), input('bcc', 'Bcc', { value: m.bcc ?? '', maxlength: 600 }));
    const form = el(
      'form',
      {
        class: 'form',
        'aria-label': m.forward ? 'Forward' : thread ? 'Reply' : 'New e-mail',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(form, async () => {
            const data = body();
            if (!data.text) { toast('Write a message.'); return; }
            const sent = await api('POST', sendAt, { ...data, forward: m.forward ? { threadId: m.forward.threadId, messageId: m.forward.messageId } : undefined });
            toast('Sent');
            // From the New e-mail page, the sent conversation opens as its own page (its header then says Mail).
            if (opts.compose && !thread) return go(`#/mail/${encodeURIComponent(sent.threadId)}`);
            await open(sent.threadId);
          });
        },
      },
      el('div', { class: 'mail-to' }, input('to', 'To', { value: (m.to ?? []).join(', '), required: true, maxlength: 600 }), el('button', { type: 'button', class: 'mail-ccbcc', hidden: !more.hidden, onclick: (e) => { more.hidden = false; e.currentTarget.hidden = true; form.cc.focus(); } }, 'Cc Bcc')),
      more,
      input('subject', 'Subject', { value: m.subject ?? '', required: true, maxlength: 250 }),
      el('div', { class: 'mail-field' }, el('div', { class: 'mail-field-head' }, el('span', {}, 'Message'), aiToggle), aiPanel, editor.node),
      chips,
      el(
        'div',
        { class: 'row' },
        el('button', { type: 'submit', class: 'primary' }, 'Send'),
        el('button', { type: 'button', onclick: back }, 'Cancel'),
        el('span', { class: 'spacer' }),
        picker,
        iconButton('clip', 'Attach files', { onclick: () => picker.click() }),
        // Kept in Gmail's own Drafts, so it can be finished here or in Gmail. Files are not kept with a draft.
        iconButton('file', 'Save as draft', { onclick: async () => {
          try {
            const { files: left, ...data } = body();
            draftId = (await api('POST', '/api/mail/drafts', data)).draftId;
            toast(left.length > 0 ? 'Draft saved without its files' : 'Draft saved');
          } catch (err) {
            toast(err.message);
          }
        } }),
      ),
    );
    card.classList.remove('mail-conv');
    card.replaceChildren(form);
    for (const name of ['to', 'cc', 'bcc']) addressSuggest(form[name]);
    if (!(m.to ?? []).length) form.to.focus(); else if (!m.subject) form.subject.focus(); else setTimeout(() => editor.focus(), 300);
    // The person's signature goes at the foot, two lines down, with the cursor left at the top to
    // write above it. A draft being carried on already has whatever it was given.
    if (m.html) return;
    mailSignature ??= api('GET', '/api/mail/signature').then((got) => got.signature, () => '');
    mailSignature.then((sig) => {
      // Only while nothing has been written yet.
      if (!sig || !form.isConnected || editor.html() !== blank) return;
      editor.set(`${lead}<div><br></div><div><br></div><div>${asHtml(sig)}</div>${quoted}`);
    });
  };
  const re = (subject) => (/^re:/i.test(subject) ? subject : `Re: ${subject}`);
  const reply = (thread, all) => write({ to: thread.replyTo, cc: all ? thread.replyAllCc.join(', ') : '', subject: re(thread.subject), thread });
  // Passing a message on: its words underneath, its files sent along by the server.
  const forward = (thread) => {
    const last = [...thread.messages].reverse().find((x) => !x.draft) ?? thread.messages[thread.messages.length - 1];
    write({
      subject: /^fwd?:/i.test(thread.subject) ? thread.subject : `Fwd: ${thread.subject}`,
      html: `<div><br></div><div>---------- Forwarded message ----------</div><div>From: ${asText(last.sent ? 'me' : last.from)}</div><div>Date: ${when(last.at)}</div><div>Subject: ${asText(thread.subject)}</div><br><blockquote>${asText(last.text.slice(0, 20000))}</blockquote>`,
      forward: { threadId: thread.id, messageId: last.id, files: last.files },
    });
  };

  // One conversation, oldest message first; what this mailbox sent is tinted.
  const open = async (threadId) => {
    card.setAttribute('aria-busy', 'true');
    let thread;
    try {
      thread = await api('GET', `${readAt}/${encodeURIComponent(threadId)}`);
      opts.onOpen?.(thread, { reply: () => reply(thread, false) });
    } catch (err) {
      card.removeAttribute('aria-busy');
      return fail(err);
    }
    // The conversation in the Mail list's look (owner, 2026-12-16): the subject with the job and invoice chips and a
    // date tile under it, each message with its sender's coloured initial, photos as a grid of pictures that open the
    // gallery, other files as tiles, and Reply, Reply all and Forward as buttons along the bottom.
    const h = thread.row?.hints ?? {};
    allPhotos.length = 0;
    const chips = [
      thread.row?.jobName && el('a', { class: 'mr-chip', href: `#/jobs/${thread.row.projectId}` }, thread.row.jobName),
      h.invoice && el('a', { class: 'mr-chip money', href: `#/invoices/${h.invoice.id}` }, `Invoice ${h.invoice.number}${h.invoice.linkLive ? '' : ' · closed'}`),
      h.date && el('span', { class: 'mr-chip date' }, `${h.date.word} ${new Date(`${h.date.day}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })}`),
    ].filter(Boolean);
    const replyBar = el('div', { class: 'mail-replybar', role: 'toolbar', 'aria-label': 'Answer' },
      el('button', { type: 'button', class: 'mrb-btn primary', onclick: () => reply(thread, false) }, icon('reply'), el('span', {}, 'Reply')),
      // Reply all only when there is someone besides the sender to include.
      thread.replyAllCc.length > 0 && el('button', { type: 'button', class: 'mrb-btn', onclick: () => reply(thread, true) }, icon('replyAll'), el('span', {}, 'Reply all')),
      el('button', { type: 'button', class: 'mrb-btn', onclick: () => forward(thread) }, icon('forward'), el('span', {}, 'Forward')));
    card.classList.add('mail-conv');
    card.replaceChildren(
      head(
        // In the Mail section the header's back arrow leads to the list; the E-mail tabs need this one.
        !opts.thread && iconButton('left', 'Back to conversations', { onclick: home }),
        el('div', { class: 'mc-title' }, el('b', { class: 'mail-subject' }, thread.subject || 'No subject'), chips.length > 0 && el('div', { class: 'mr-chips' }, chips)),
      ),
      ...thread.messages.map((m) => {
        const at = `${readAt}/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(m.id)}`;
        // A formatted message is its own page in a frame (the server sends it with scripts and
        // loading forbidden); the frame is made as tall as the message so the page scrolls, not the frame.
        const frame = m.formatted && el('iframe', { class: 'mail-frame', title: `Message from ${m.sent ? 'you' : m.from}`, src: `${at}/html`, sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox' });
        if (frame) {
          const fit = () => { try { frame.style.height = `${Math.max(40, frame.contentDocument.documentElement.scrollHeight)}px`; } catch { /* left at its starting height */ } };
          frame.addEventListener('load', () => { fit(); setTimeout(fit, 400); setTimeout(fit, 1500); });
        }
        // Pictures from the internet stay off until asked for: loading them tells the sender the mail was opened.
        const pictures = frame && m.remoteImages && iconButton('image', 'Show pictures', { onclick: () => { frame.src = `${at}/html?images=1`; pictures.hidden = true; } });
        const who = m.draft ? 'Draft' : m.sent ? 'You' : m.from;
        const avatar = el('span', { class: 'mr-av mm-av', 'aria-hidden': 'true' }, (String(who).match(/[A-Za-z0-9]/)?.[0] ?? '?').toUpperCase());
        avatar.style.backgroundColor = m.sent ? 'var(--green)' : mailColour(who);
        // Photos as pictures (tap: the gallery, through all the conversation's photos); the rest as tiles to open.
        const isPhoto = (f) => /^image\/(jpeg|png|webp|gif)$/i.test(f.mime);
        const photos = m.files.filter(isPhoto).map((f) => ({ id: `${at}/files/${f.index}`, src: `${at}/files/${f.index}`, fileName: f.name, mime: f.mime }));
        const others = m.files.filter((f) => !isPhoto(f));
        const grid = photos.length > 0 && el('div', { class: 'mm-photos' }, photos.map((p, i) => {
          const tile = el('button', { type: 'button', class: 'mm-photo', 'aria-label': `Open ${p.fileName}`, onclick: () => openGallery(allPhotos, allPhotos.indexOf(p), { caption: (x) => el('span', {}, el('b', {}, x.fileName)) }) });
          mailPicture(p.src).then((url) => { if (url) { thumbCache.set(p.id, url); tile.replaceChildren(el('img', { src: url, alt: '' })); } });
          return tile;
        }));
        allPhotos.push(...photos);
        return el(
          'article',
          { class: m.sent ? 'mail-msg mm me' : 'mail-msg mm' },
          el(
            'div',
            { class: 'mail-from mm-from' },
            avatar,
            el('span', { class: 'mm-who' }, el('b', {}, who), el('small', {}, [when(m.at), m.sent && m.to && `to ${m.to}`].filter(Boolean).join(' · '))),
            pictures,
            // An unsent message opens in the writing form again, to be finished and sent.
            m.draft?.id && iconButton('pencil', 'Edit draft', { onclick: () => write({ to: m.to ? m.to.split(', ') : [], cc: m.cc, bcc: m.draft.bcc, subject: m.draft.subject, html: m.draft.html || asHtml(m.text), thread: thread.messages.some((x) => !x.draft) ? thread : null, draftId: m.draft.id }) }),
          ),
          frame || el('p', {}, m.text),
          grid,
          others.length > 0 && el('div', { class: 'mail-files mm-files' }, others.map((f) => {
            const pdf = f.mime === 'application/pdf' || /\.pdf$/i.test(f.name);
            return el('a', { class: 'mail-file mm-file', href: `${at}/files/${f.index}`, target: '_blank', rel: 'noopener' }, el('span', { class: pdf ? 'mm-kind pdf' : 'mm-kind' }, pdf ? 'PDF' : icon('file')), el('span', {}, f.name));
          })),
        );
      }),
      replyBar,
    );
    card.removeAttribute('aria-busy');
  };
  // Every photo of the open conversation, in order, for the gallery.
  const allPhotos = [];

  async function list() {
    card.classList.remove('mail-conv');
    card.setAttribute('aria-busy', 'true');
    let got;
    try {
      got = await api('GET', path);
    } catch (err) {
      card.replaceChildren(el('p', { class: 'meta' }, err.message));
      card.removeAttribute('aria-busy');
      return;
    }
    card.replaceChildren(...(!got.connected
      ? [el('a', { class: 'js-row rp-row', href: '#/settings/connections/gmail' }, el('span', { class: 'js-words' }, 'Connect Gmail'), icon('chevDown'))]
      : [
        head(el('small', { class: 'jc-lab' }, 'E-mail'), el('span', { class: 'spacer' }), iconButton('plus', 'New e-mail', { onclick: () => write({ to: got.to, subject }) })),
        got.threads.length === 0 && el('p', { class: 'meta' }, 'No e-mail yet.'),
        ...got.threads.map((t) => el(
          'button',
          { type: 'button', class: 'js-row js-jump', 'aria-label': `Open ${t.subject || 'conversation'}`, onclick: () => open(t.id) },
          el('span', { class: 'js-words' }, t.subject || 'No subject', el('small', {}, [t.on && day(t.on), t.sent ? 'you wrote' : t.from, t.count > 1 && `${t.count} messages`, t.jobName].filter(Boolean).join(' · '))),
          icon('chevDown'),
        )),
      ].filter(Boolean)));
    card.removeAttribute('aria-busy');
  }
  const start = () => (opts.thread ? open(opts.thread) : opts.compose ? (card.removeAttribute('aria-busy'), write({ subject, to: opts.start?.to, text: opts.start?.body || undefined })) : list());
  const seen = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { seen.disconnect(); start(); } });
  seen.observe(card);
  return card;
}

// --- Mail ----------------------------------------------------------------------------------------
// The person's own Gmail as a section of Tectura (src/services/mailbox.js, /api/mail). The list
// comes from Tectura's index of the mailbox, which a sync keeps in step with Gmail: on opening
// the section, then once a minute while it is open, and in pieces while a mailbox is first
// being read. Search is Gmail's own. Opening a conversation marks it read; archive, Trash,
// star, unread and filing under a job change Gmail and the index together. Only people who
// run jobs (projects.edit) have it, and each sees only their own mailbox.
const MAIL_FOLDERS = [['inbox', 'Inbox'], ['unread', 'Unread'], ['starred', 'Starred'], ['sent', 'Sent'], ['drafts', 'Drafts'], ['all', 'All'], ['trash', 'Trash']];
const mailView = { folder: 'inbox', q: '' };
let mailTimer = null;

/** Today as a time, this year as "Dec 4", older with the year: the way a mail list shows dates. */
function mailWhen(iso) {
  const at = new Date(iso);
  const now = new Date();
  if (at.toDateString() === now.toDateString()) return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return at.toLocaleDateString(undefined, at.getFullYear() === now.getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Two-way swipe on a list row (Mail): drag left past a third of the row (or 110px) to run `onLeft` (delete,
 * red behind the row), right to run `onRight` (archive, green). Left deletes, as every slide-to-delete row in the
 * app does (owner, 2026-12-15). A short drag springs back. A drag never counts as
 * a tap, so the row's link does not open. Pointer events, so it works with a finger or a mouse.
 */
function mailSwipe(row, onRight, onLeft) {
  const wrap = el('div', { class: 'mail-swipe' },
    el('span', { class: 'ms-right', 'aria-hidden': 'true' }, icon('archive'), 'Archive'),
    el('span', { class: 'ms-left', 'aria-hidden': 'true' }, 'Delete', icon('trash')),
    row);
  let from = null; let dx = 0; let sideways = null; let dragged = false;
  const place = (x, glide) => { row.style.transition = glide ? 'transform .18s ease' : 'none'; row.style.transform = x ? `translateX(${x}px)` : ''; wrap.dataset.dir = x > 0 ? 'right' : x < 0 ? 'left' : ''; };
  row.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; from = { x: e.clientX, y: e.clientY }; dx = 0; sideways = null; dragged = false; });
  row.addEventListener('pointermove', (e) => {
    if (!from) return;
    const mx = e.clientX - from.x; const my = e.clientY - from.y;
    if (sideways === null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) { sideways = Math.abs(mx) > Math.abs(my); if (sideways) row.setPointerCapture(e.pointerId); }
    if (!sideways) return;
    dragged = true; dx = mx; place(dx, false);
  });
  const end = () => {
    if (!from) return;
    from = null;
    if (!sideways) return;
    const far = Math.min(110, wrap.getBoundingClientRect().width / 3);
    if (dx > far) { place(wrap.getBoundingClientRect().width, true); setTimeout(() => { place(0, false); onRight(); }, 180); }
    else if (dx < -far) { place(-wrap.getBoundingClientRect().width, true); setTimeout(() => { place(0, false); onLeft(); }, 180); }
    else place(0, true);
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', () => { from = null; place(0, true); });
  // A drag is not a tap: the link stays closed.
  row.addEventListener('click', (e) => { if (dragged) { e.preventDefault(); e.stopPropagation(); dragged = false; } }, true);
  return wrap;
}

// The mail list's look (owner, 2026-12-16, from a design they sent, mockups approved): one row on top (Folders behind
// the menu icon, the search box, the mailbox's initial), mail grouped by when it came (this morning, afternoon or
// evening, yesterday, earlier this week, then by month), each row with a coloured initial and a small badge for what
// it is about, an orange dot while unread, the job and invoice chips, and on the right a picture of its first photo
// (with how many), a PDF tile, or a date tile for a delivery, a meeting or an invoice's due date. Compose floats above
// the bottom bar. The hints come with the list (src/services/mailhints.js); the photo tile is read once per
// conversation as it scrolls into view (GET /api/mail/threads/:id/files, then the photo itself) and kept on this
// device as a small picture.

/**
 * Which group a conversation falls in: This morning / afternoon / evening, Yesterday, Earlier this week, then the
 * month. In the device's own time, the same clock the times on the rows use.
 */
function mailGroup(iso) {
  const at = new Date(iso);
  const now = new Date();
  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000);
  if (days <= 0) return at.getHours() < 12 ? 'This morning' : at.getHours() < 17 ? 'This afternoon' : 'This evening';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Earlier this week';
  return at.toLocaleString('en-US', { month: 'long', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}

/** A steady colour for a sender's initial, from their name. */
const MAIL_COLOURS = ['#2f6b3c', '#b45309', '#1d4ed8', '#7c3aed', '#be185d', '#0f766e', '#b91c1c', '#4b5563', '#a16207', '#4338ca'];
const mailColour = (name) => MAIL_COLOURS[[...String(name)].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 7) % MAIL_COLOURS.length];

// Photo tiles: the conversation's files once read, and its first photo as a small picture, kept on this device.
const mailFiles = new Map();
const MAIL_THUMBS = 'tectura.mailThumbs';
const mailThumbs = (() => { try { return new Map(Object.entries(JSON.parse(localStorage.getItem(MAIL_THUMBS) ?? '{}'))); } catch { return new Map(); } })();
// Each kept as { url, photos } (the small picture and how many photos the conversation has).
const keepThumb = (id, url, photos) => {
  mailThumbs.set(id, { url, photos });
  // The newest 120 are kept, so the store stays small.
  while (mailThumbs.size > 120) mailThumbs.delete(mailThumbs.keys().next().value);
  try { localStorage.setItem(MAIL_THUMBS, JSON.stringify(Object.fromEntries(mailThumbs))); } catch { /* storage full: shown this time only */ }
};
/** A small picture (160px) of one e-mail photo, read with the company header; kept for this visit. */
const mailPictures = new Map();
function mailPicture(src) {
  if (!mailPictures.has(src)) {
    mailPictures.set(src, (async () => {
      const res = await fetch(src, { headers: withCompany() });
      if (!res.ok) return null;
      const picture = await createImageBitmap(await res.blob());
      const side = 160;
      const canvas = el('canvas', { width: side, height: side });
      const scale = Math.max(side / picture.width, side / picture.height);
      canvas.getContext('2d').drawImage(picture, (side - picture.width * scale) / 2, (side - picture.height * scale) / 2, picture.width * scale, picture.height * scale);
      return canvas.toDataURL('image/jpeg', 0.75);
    })().catch(() => null));
  }
  return mailPictures.get(src);
}

async function mailThumb(threadId) {
  const kept = mailThumbs.get(threadId);
  if (kept?.url) return kept;
  if (!mailFiles.has(threadId)) mailFiles.set(threadId, api('GET', `/api/mail/threads/${encodeURIComponent(threadId)}/files`).catch(() => null));
  const files = await mailFiles.get(threadId);
  if (!files?.first) return files;
  const res = await fetch(`/api/mail/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(files.first.messageId)}/files/${files.first.index}`, { headers: withCompany() });
  if (!res.ok) return files;
  const picture = await createImageBitmap(await res.blob());
  const side = 112;
  const canvas = el('canvas', { width: side, height: side });
  const scale = Math.max(side / picture.width, side / picture.height);
  canvas.getContext('2d').drawImage(picture, (side - picture.width * scale) / 2, (side - picture.height * scale) / 2, picture.width * scale, picture.height * scale);
  const url = canvas.toDataURL('image/jpeg', 0.72);
  keepThumb(threadId, url, files.photos);
  return { ...files, url };
}

async function mailScreen(me, id) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  clearInterval(mailTimer);
  if (id) return mailThreadScreen(me, id);

  const list = el('section', { class: 'card job-sum mail-list', 'aria-label': 'Conversations', 'aria-busy': 'true' });
  let shown = [];
  let more = false;
  // Swiping a conversation: to the right deletes it (Gmail's trash), to the left archives it; Undo brings it back
  // for a few seconds (undoable). Not in Trash, where neither applies.
  const act = (t, node, action, words) => {
    const wrap = node.closest('.mail-swipe') ?? node;
    wrap.hidden = true;
    undoable(`mail:${t.id}`, `${words} "${(t.subject || 'No subject').slice(0, 40)}"`, async () => {
      await api('PATCH', `/api/mail/threads/${encodeURIComponent(t.id)}`, { action });
      shown = shown.filter((x) => x.id !== t.id);
    }, () => { wrap.hidden = false; });
  };
  const row = (t) => {
    const node = mailRow(t);
    return mailView.folder === 'trash' && !mailView.q ? node : mailSwipe(node, () => act(t, node, 'archive', 'Archived'), () => act(t, node, 'trash', 'Deleted'));
  };
  const BADGES = { security: 'shield', money: 'money', delivery: 'box', meeting: 'calendar', photo: 'image', document: 'file' };
  const mailRow = (t) => {
    const who = (t.senders || 'No sender').split(',')[0].trim();
    const h = t.hints ?? {};
    const badge = el('span', { class: 'mr-badge', hidden: !BADGES[h.kind] }, BADGES[h.kind] && icon(BADGES[h.kind]));
    const avatar = el('span', { class: 'mr-av', 'aria-hidden': 'true' }, (who.match(/[A-Za-z0-9]/)?.[0] ?? '?').toUpperCase(), badge);
    // Set through the script, not a style attribute: the page's Content-Security-Policy allows no inline styles.
    avatar.style.backgroundColor = mailColour(who);
    // The tile on the right: a date tile when the words give one; otherwise a photo or PDF tile once the files are read.
    const tile = el('span', { class: 'mr-tile', hidden: true });
    if (h.date) {
      const d = new Date(`${h.date.day}T12:00:00Z`);
      tile.hidden = false;
      tile.className = 'mr-tile mr-date';
      tile.setAttribute('aria-label', `${h.date.word} ${d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' })}`);
      tile.append(el('small', {}, d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' })), el('b', {}, String(d.getUTCDate())), el('small', { class: 'mr-word' }, h.date.word));
    } else if (t.hasAttachment) {
      tileQueue.push([t, tile, badge]);
    }
    const node = el(
      'a',
      { class: t.unread ? 'mail-row mr unread' : 'mail-row mr', href: `#/mail/${encodeURIComponent(t.id)}` },
      avatar,
      el('span', { class: 'mr-txt' },
        el('span', { class: 'mr-top' },
          el('span', { class: 'mail-who' }, t.senders || 'No sender', t.count > 1 && el('small', {}, ` ${t.count}`)),
          el('span', { class: 'mail-when' }, t.unread && el('i', { class: 'mr-dot', 'aria-label': 'Unread' }), t.starred && el('span', { class: 'mail-star', 'aria-label': 'Starred' }, icon('star')), mailWhen(t.at))),
        el('span', { class: 'mail-sub' }, t.subject || 'No subject'),
        el('span', { class: 'mail-snip' }, t.snippet),
        (t.jobName || h.invoice) && el('span', { class: 'mr-chips' },
          t.jobName && el('span', { class: 'mr-chip' }, t.jobName),
          h.invoice && el('span', { class: 'mr-chip money' }, `Invoice ${h.invoice.number}${h.invoice.linkLive ? '' : ' · closed'}`))),
      tile,
    );
    return node;
  };
  // Photo and PDF tiles are read as their rows come into view, a few at a time.
  let tileQueue = [];
  const watcher = 'IntersectionObserver' in window ? new IntersectionObserver((seen) => {
    for (const e of seen) {
      if (!e.isIntersecting) continue;
      watcher.unobserve(e.target);
      const job = e.target._tile;
      if (job) fillTile(...job);
    }
  }, { rootMargin: '200px' }) : null;
  const fillTile = async (t, tile, badge) => {
    const got = await mailThumb(t.id).catch(() => null);
    if (!got || !tile.isConnected) return;
    if (got.url) {
      tile.hidden = false;
      tile.className = 'mr-tile mr-photo';
      // replaceChildren would print a false as text, so the count is only added when there is one.
      tile.replaceChildren(...[el('img', { src: got.url, alt: '' }), got.photos > 1 && el('span', { class: 'mr-n' }, String(got.photos))].filter(Boolean));
      tile.setAttribute('aria-label', `${got.photos} photo${got.photos === 1 ? '' : 's'}`);
      if (badge.hidden) { badge.hidden = false; badge.replaceChildren(icon('image')); }
    } else if (got.pdfs > 0) {
      tile.hidden = false;
      tile.className = 'mr-tile mr-pdf';
      tile.replaceChildren(...[el('b', {}, 'PDF'), got.pdfs > 1 && el('span', { class: 'mr-n' }, String(got.pdfs))].filter(Boolean));
      tile.setAttribute('aria-label', `${got.pdfs} PDF${got.pdfs === 1 ? '' : 's'}`);
      if (badge.hidden) { badge.hidden = false; badge.replaceChildren(icon('file')); }
    }
  };
  const watchTiles = () => {
    for (const [t, tile, badge] of tileQueue) {
      const row = tile.closest('.mail-row');
      if (!row) continue;
      if (mailThumbs.get(t.id)?.url) { fillTile(t, tile, badge); continue; }
      row._tile = [t, tile, badge];
      if (watcher) watcher.observe(row); else fillTile(t, tile, badge);
    }
    tileQueue = [];
  };
  const draw = (got) => {
    mailBadge.unread = got.counts.inbox;
    mailBadge.at = Date.now();
    const counted = (key, label) => (key === 'inbox' && got.counts.inbox > 0 ? `${label} (${got.counts.inbox})` : key === 'unread' && got.counts.unread > 0 ? `${label} (${got.counts.unread})` : key === 'drafts' && got.counts.drafts > 0 ? `${label} (${got.counts.drafts})` : label);
    // Folders behind the menu icon on the left (the native picker opens straight away), with their counts.
    folderPick.replaceChildren(...MAIL_FOLDERS.map(([key, label]) => el('option', { value: key, selected: key === mailView.folder }, counted(key, label))));
    // The box's placeholder names the folder showing.
    search.placeholder = `Search ${counted(mailView.folder, MAIL_FOLDERS.find(([k]) => k === mailView.folder)?.[1] ?? 'mail').toLowerCase()}`;
    list.replaceChildren(...(!got.connected
      ? [el('a', { class: 'js-row rp-row', href: '#/settings/connections/gmail' }, el('span', { class: 'js-words' }, 'Connect Gmail'), icon('chevDown'))]
      : [
        // Grouped by when it came: a heading wherever the group changes.
        ...shown.filter((t) => !gone.has(`mail:${t.id}`)).flatMap((t, i, all) => {
          const g = mailGroup(t.at);
          return i === 0 || mailGroup(all[i - 1].at) !== g ? [el('h3', { class: 'mr-group' }, g), row(t)] : [row(t)];
        }),
        shown.length === 0 && el('p', { class: 'meta' }, reading ? 'Reading your mailbox…' : mailView.q ? 'No mail matches.' : 'No mail here.'),
        more && iconButton('down', 'Show older mail', { class: 'mail-more', onclick: () => load(shown[shown.length - 1].at) }),
      ].filter(Boolean)));
    list.removeAttribute('aria-busy');
    watchTiles();
    // The badge on the menu follows the list.
    const badge = document.querySelector('.menu-badge');
    if (badge) { badge.textContent = String(got.counts.inbox); badge.hidden = got.counts.inbox === 0; }
  };
  // `before` continues the folder with older mail; without it the list starts over.
  async function load(before = null) {
    const query = new URLSearchParams(mailView.q ? { q: mailView.q } : { folder: mailView.folder });
    if (before) query.set('before', before);
    let got;
    try {
      got = await api('GET', `/api/mail?${query}`);
    } catch (err) {
      list.replaceChildren(el('p', { class: 'meta' }, err.message));
      list.removeAttribute('aria-busy');
      return;
    }
    shown = before ? [...shown, ...got.threads] : got.threads;
    more = got.more;
    draw(got);
  }
  // A sync is a few small calls; the list is drawn again after each while a mailbox is first read.
  let reading = false;
  let syncing = false;
  const sync = async () => {
    if (syncing || !list.isConnected) return;
    syncing = true;
    try {
      for (let i = 0; i < 40 && list.isConnected; i += 1) {
        const got = await api('POST', '/api/mail/sync', undefined, { forget: '/api/mail' });
        reading = got.more;
        // Only the first page is redrawn, and not while the person is searching or has paged back.
        if (!mailView.q && shown.length <= 50) await load();
        if (!got.connected || !got.more) break;
      }
    } catch {
      // The list still shows what the index holds; the next minute tries again.
    }
    reading = false;
    syncing = false;
  };
  let typing = null;
  const search = el('input', { type: 'search', 'aria-label': 'Search mail', placeholder: 'Search mail', value: mailView.q, oninput: () => { clearTimeout(typing); typing = setTimeout(() => { mailView.q = search.value.trim(); list.setAttribute('aria-busy', 'true'); load(); }, 400); } });
  const folderPick = el('select', { 'aria-label': 'Folder', onchange: () => { mailView.folder = folderPick.value; mailView.q = ''; search.value = ''; list.setAttribute('aria-busy', 'true'); load(); } });
  const initial = ((me.user?.fullName || me.user?.email || 'Me').trim()[0] ?? 'M').toUpperCase();
  const bar = el('div', { class: 'mail-bar' },
    el('span', { class: 'icon-btn mb-round pick-over', title: 'Folders' }, icon('menu'), folderPick),
    el('span', { class: 'search-wrap mb-search' }, search),
    el('a', { class: 'mb-me', href: '#/settings/connections/gmail', 'aria-label': 'Your mailbox settings' }, initial));
  const compose = el('a', { class: 'mail-compose', href: '#/mail/new', 'aria-label': 'New e-mail' }, icon('pencil'), el('span', {}, 'Compose'));
  show(header('Mail', me), nav('mail'), el('main', { class: 'main mail-main' }, bar, list, compose));
  await load();
  sync();
  mailTimer = setInterval(() => { if (list.isConnected) sync(); else clearInterval(mailTimer); }, 60000);
}

/**
 * Gmail-style suggestions under an address box (To, Cc, Bcc) as the person types (owner, 2026-12-17): clients,
 * client PMs, coordinators, subcontractors, team and people already mailed (GET /api/mail/contacts). Works on the
 * last address in a comma-separated list. Arrow keys move, Enter or Tab picks, Escape closes; a tap picks.
 */
function addressSuggest(input) {
  const list = el('ul', { class: 'addr-list', role: 'listbox', hidden: true });
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('autocomplete', 'off');
  let items = [];
  let active = -1;
  let timer = null;
  let asked = 0;
  const part = () => { const v = input.value; const i = Math.max(v.lastIndexOf(','), v.lastIndexOf(';')); return { head: v.slice(0, i + 1), word: v.slice(i + 1).trim() }; };
  const close = () => { list.hidden = true; items = []; active = -1; input.setAttribute('aria-expanded', 'false'); };
  const pick = (c) => { const { head } = part(); input.value = `${head ? `${head.trimEnd()} ` : ''}${c.email}, `; close(); input.focus(); };
  const draw = () => {
    list.replaceChildren(...items.map((c, i) => el('li', { role: 'option', class: i === active ? 'on' : '', 'aria-selected': String(i === active),
      // mousedown, not click: the box would lose focus (and the list close) before a click lands.
      onmousedown: (e) => { e.preventDefault(); pick(c); } },
    el('span', { class: 'addr-av', 'aria-hidden': 'true' }, (c.name || c.email).slice(0, 1).toUpperCase()),
    el('span', { class: 'addr-words' }, el('b', {}, c.name || c.email), el('small', {}, c.name ? `${c.email} · ${c.from}` : c.from)))));
    list.hidden = items.length === 0;
    input.setAttribute('aria-expanded', String(!list.hidden));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const { word } = part();
    if (!word) return close();
    timer = setTimeout(async () => {
      const mine = ++asked;
      const got = await api('GET', `/api/mail/contacts?q=${encodeURIComponent(word)}`).catch(() => ({ contacts: [] }));
      if (mine !== asked || part().word !== word) return;
      items = got.contacts ?? [];
      active = items.length > 0 ? 0 : -1;
      draw();
    }, 150);
  });
  input.addEventListener('keydown', (e) => {
    if (list.hidden || items.length === 0) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; draw(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(); }
    else if ((e.key === 'Enter' || e.key === 'Tab') && active >= 0) { e.preventDefault(); pick(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  input.after(list);
}

/** One conversation of the Mail section (or a new message for #/mail/new), with its actions. */
async function mailThreadScreen(me, id) {
  const back = () => go('#/mail');
  if (id === 'new' || id.startsWith('new?')) {
    // An e-mail button elsewhere (mailHref) fills in who it goes to, the subject and the text.
    const q = new URLSearchParams(id.slice(4));
    const start = { to: q.get('to') ? [q.get('to')] : [], body: q.get('body') ?? '' };
    return show(header('New e-mail', me, { href: '#/mail', label: 'Mail' }), nav('mail'), el('main', { class: 'main mail-write' }, mailCard('/api/mail', q.get('subject') ?? '', { sendPath: '/api/mail/send', readPath: '/api/mail/threads', compose: true, start, onBack: back })));
  }
  const actions = el('div', { class: 'mail-actions', role: 'toolbar', 'aria-label': 'Conversation actions' });
  // Jobs for the "file under a job" picker; an empty list just leaves the picker out.
  const jobs = await api('GET', '/api/projects').catch(() => []);
  const drawActions = (row, tools) => {
    if (!row) return actions.replaceChildren();
    const act = async (action, leave) => {
      try {
        const next = await api('PATCH', `/api/mail/threads/${encodeURIComponent(id)}`, { action });
        if (leave) { toast(leave); return back(); }
        drawActions(next, tools);
      } catch (err) {
        toast(err.message);
      }
    };
    const inTrash = row.labels.includes('TRASH');
    const pick = el('select', { 'aria-label': 'File under a job', onchange: async () => { try { drawActions(await api('PATCH', `/api/mail/threads/${encodeURIComponent(id)}`, { projectId: pick.value || null }), tools); toast(pick.value ? 'Filed' : 'Taken off the job'); } catch (err) { toast(err.message); } } },
      el('option', { value: '' }, 'No job'),
      jobs.filter((j) => !j.archived || j.id === row.projectId).map((j) => el('option', { value: j.id, selected: j.id === row.projectId }, j.name)));
    // replaceChildren would print a false as text, so the buttons that do not apply are dropped first.
    actions.replaceChildren(...[
      row.labels.includes('INBOX') ? iconButton('archive', 'Archive', { onclick: () => act('archive', 'Archived') }) : !inTrash && iconButton('up', 'Move to Inbox', { onclick: () => act('inbox', 'Moved to Inbox') }),
      inTrash ? iconButton('restore', 'Take out of Trash', { onclick: () => act('untrash', 'Restored') }) : iconButton('trash', 'Move to Trash', { onclick: () => act('trash', 'Moved to Trash') }),
      iconButton('mail', 'Mark unread', { onclick: () => act('unread', 'Marked unread') }),
      iconButton('star', row.starred ? 'Remove star' : 'Star', { class: row.starred ? 'on' : '', 'aria-pressed': String(row.starred), onclick: () => act(row.starred ? 'unstar' : 'star') }),
      jobs.length > 0 && el('span', { class: row.projectId ? 'icon-btn pick-over on' : 'icon-btn pick-over', title: 'File under a job' }, icon('tag'), pick),
      // The job itself shows as a chip under the subject (mailCard), so it is not repeated here.
    ].filter(Boolean));
  };
  const card = mailCard('/api/mail', '', { sendPath: '/api/mail/send', readPath: '/api/mail/threads', thread: id, onBack: back, onOpen: (thread, tools) => drawActions(thread.row, tools) });
  show(header('Mail', me, { href: '#/mail', label: 'Mail' }), nav('mail'), el('main', { class: 'main' }, actions, card));
}

/** Clients | Coordinators: both lists sit under the Clients tab of the menu. */
function peopleSwitch(active) {
  const seg = (key, words) => el('a', { class: 'db-seg', href: `#/${key}`, 'aria-current': active === key ? 'page' : null }, words);
  return el('nav', { class: 'db-period two', 'aria-label': 'Clients or coordinators' }, seg('clients', 'Clients'), seg('coordinators', 'Coordinators'));
}

// --- Project coordinators ----------------------------------------------------------------------
// People who coordinate jobs without working for the client (src/services/coordinators.js,
// /api/coordinators). The list, the profile (details, then their jobs) and the form. Only the
// people who run jobs (projects.edit) get here; no money is shown.
const coordinatorsView = { query: '' };

async function coordinatorsScreen(me) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  const all = await api('GET', '/api/coordinators');
  const list = el('div', { class: 'groups' });
  const draw = () => {
    const q = coordinatorsView.query.trim().toLowerCase();
    const found = all.filter((k) => !q || [k.name, k.organization, k.phone, k.email].some((v) => v.toLowerCase().includes(q)));
    list.replaceChildren(
      ...found.map((k) =>
        el(
          'a',
          { class: 'card job', href: `#/coordinators/${k.id}` },
          el('div', { class: 'row' }, el('span', { class: 'name' }, k.name), el('span', { class: 'chip' }, k.jobs === 1 ? '1 job' : `${k.jobs} jobs`)),
          (k.organization || k.phone || k.email) && el('span', { class: 'meta' }, [k.organization, k.phone || k.email].filter(Boolean).join(' · ')),
        ),
      ),
      ...(found.length === 0 ? [el('p', { class: 'meta' }, all.length === 0 ? 'No coordinators yet.' : 'No coordinators match.')] : []),
    );
  };
  const search = el('input', { type: 'search', 'aria-label': 'Search coordinators', placeholder: 'Search coordinators', value: coordinatorsView.query, oninput: (e) => { coordinatorsView.query = e.target.value; draw(); } });
  show(header('Coordinators', me), nav('clients'), el('main', { class: 'main' }, peopleSwitch('coordinators'), el('div', { class: 'row search-row' }, search, iconButton('plus', 'Add a coordinator', { href: '#/coordinators/new' })), list));
  draw();
}

function coordinatorForm(coordinator, onSave) {
  const input = (name, attrs = {}) => el('input', { name, value: coordinator[name] ?? '', autocomplete: 'off', ...attrs });
  const form = el(
    'form',
    { class: 'form', onsubmit: (e) => { e.preventDefault(); submitting(form, () => onSave(Object.fromEntries(new FormData(form)))); } },
    el('label', {}, 'Name', input('name', { required: true, maxlength: 120 })),
    el('label', {}, 'Organization', input('organization', { maxlength: 120 })),
    el('div', { class: 'grid-2' }, el('label', {}, 'Phone', input('phone', { maxlength: 40, type: 'tel', inputmode: 'tel' })), el('label', {}, 'E-Mail', input('email', { maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none' }))),
    el('label', {}, 'Notes', el('textarea', { name: 'notes', rows: 3, maxlength: 2000 }, coordinator.notes ?? '')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('a', { class: 'button', href: coordinator.id ? `#/coordinators/${coordinator.id}` : '#/coordinators' }, 'Cancel')),
  );
  return form;
}

async function coordinatorScreen(me, id, isEditing) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  if (id === 'new') {
    return show(header('New coordinator', me), nav('clients'), el('main', { class: 'main narrow' }, el('section', { class: 'card' }, coordinatorForm({}, async (data) => {
      const made = await api('POST', '/api/coordinators', data);
      go(`#/coordinators/${made.id}`);
    }))));
  }
  const who = await api('GET', `/api/coordinators/${id}`);
  if (isEditing) {
    return show(header(who.name, me), nav('clients'), el('main', { class: 'main narrow' }, el('section', { class: 'card' }, coordinatorForm(who, async (data) => {
      await api('PATCH', `/api/coordinators/${id}`, data);
      toast('Saved');
      go(`#/coordinators/${id}`);
    }))));
  }
  const fact = (heading, value, ...icons) => el('div', { class: 'js-row' }, el('div', { class: 'js-fact' }, el('small', { class: 'jc-lab' }, heading), el('span', { class: 'js-val' }, value)), ...icons);
  // Removing a coordinator only takes them off their jobs; the jobs stay as they are.
  const remove = async () => {
    if (!confirm(`Remove the coordinator "${who.name}"?${who.jobs.length > 0 ? ' They will be taken off their jobs.' : ''}`)) return;
    try {
      await api('DELETE', `/api/coordinators/${id}`);
      toast('Removed');
      go('#/coordinators');
    } catch (err) {
      toast(err.message);
    }
  };
  const details = el(
    'section',
    { class: 'card', 'aria-label': 'Coordinator details' },
    holdHead(true, `#/coordinators/${id}/edit`, 'Edit coordinator details', [el('h2', {}, who.name), el('span', { class: 'spacer' }), iconButton('trash', 'Remove coordinator', { onclick: remove })]),
    el(
      'div',
      { class: 'job-sum' },
      who.organization && fact('Organization', who.organization),
      who.phone && fact('Phone', who.phone, iconButton('phone', `Call ${who.phone}`, { href: telHref(who.phone) })),
      who.email && fact('E-mail', who.email, iconButton('mail', `Email ${who.email}`, { href: mailHref(who.email) })),
      who.notes && el('div', { class: 'js-row' }, el('div', { class: 'js-fact' }, el('small', { class: 'jc-lab' }, 'Notes'), el('span', { class: 'js-val notes' }, who.notes))),
    ),
  );
  const jobs = el(
    'section',
    { class: 'card job-sum', 'aria-label': 'Jobs' },
    who.jobs.length === 0 && el('p', { class: 'meta' }, 'No jobs yet.'),
    who.jobs.map((j) => el(
      'a',
      { class: 'js-row rp-row', href: `#/jobs/${j.id}` },
      el('span', { class: 'js-words' }, j.name, el('small', {}, [j.archived ? 'Archived' : j.phase, [j.city, j.state].filter(Boolean).join(', ')].filter(Boolean).join(' · '))),
      icon('chevDown'),
    )),
  );
  const { row: tabRow, panels } = tabbed(`coordinator:${id}`, [['profile', 'Profile', [details]], ['jobs', 'Jobs', [jobs]], ['mail', 'E-mail', [mailCard(`/api/coordinators/${id}/mail`)]]]);
  show(header(who.name, me, { href: '#/coordinators', label: 'All coordinators' }), nav('clients'), tabRow, el('main', { class: 'main' }, panels));
}

/** The client Jobs card's +: New job or New bid, each opening with this client already chosen. */
function newForClient(client) {
  const sheet = el('dialog', { class: 'who-sheet add-sheet', 'aria-label': `New for ${client.name}` });
  sheet.append(el('div', { class: 'two-way' },
    el('a', { class: 'way', href: `#/jobs/new/${client.id}`, onclick: () => sheet.close() }, icon('plus'), el('b', {}, 'New job')),
    el('a', { class: 'way', href: `#/bids/new/${client.id}`, onclick: () => sheet.close() }, icon('tag'), el('b', {}, 'New bid'))));
  sheet.addEventListener('close', () => sheet.remove());
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });
  document.body.append(sheet);
  sheet.showModal();
}

/** The client details form: a new client, or the pencil on a profile. */
function clientForm(me, client, onSave) {
  const input = (name, attrs = {}) => el('input', { name, value: client[name] ?? '', autocomplete: 'off', ...attrs });
  const form = el(
    'form',
    // The texting switch is sent as true or false (a form would send "on" or leave it out).
    { class: 'form', onsubmit: (e) => { e.preventDefault(); submitting(form, () => onSave({ ...Object.fromEntries(new FormData(form)), smsOk: form.smsOk.checked })); } },
    // Contact name (owner, 2026-12-22) beside the client's name: saved as the client's first contact (saveMainContact).
    el('div', { class: 'grid-2' },
      el('label', {}, 'Client name', input('name', { required: true, maxlength: 120 })),
      el('label', {}, 'Contact name', el('input', { name: 'contactName', maxlength: 120, autocomplete: 'off', value: client.contacts?.[0]?.name ?? '' }))),
    el('div', { class: 'grid-2' }, el('label', {}, 'Phone', input('phone', { maxlength: 40, type: 'tel', inputmode: 'tel' })), el('label', {}, 'E-Mail', input('email', { maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none' }))),
    // Text alerts go to the mobile number (or the phone above) only when the client agreed to them.
    el('div', { class: 'grid-2' }, el('label', {}, 'Mobile', input('mobile', { maxlength: 40, type: 'tel', inputmode: 'tel' })), el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'smsOk', checked: client.smsOk === true }), 'Text alerts')),
    el('label', {}, 'Corp address', input('addressLine', { maxlength: 200 })),
    el('label', {}, 'City', input('city', { maxlength: 80 })),
    el('div', { class: 'grid-2' }, el('label', {}, 'State', input('region', { maxlength: 40, autocapitalize: 'characters' })), el('label', {}, 'ZIP', input('postalCode', { maxlength: 20, inputmode: 'numeric' }))),
    el('label', {}, 'Billing e-mail', input('billingEmail', { maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none' })),
    el('div', { class: 'grid-2' }, el('label', {}, 'Payment terms', input('paymentTerms', { maxlength: 80, placeholder: 'Net 15' })), me.current.permissions.includes('financials.edit') && el('label', {}, 'Tax ID', input('taxId', { maxlength: 40 }))),
    el('label', {}, 'Notes', el('textarea', { name: 'notes', rows: 3, maxlength: 2000 }, client.notes ?? '')),
    el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('a', { class: 'button', href: client.id ? `#/clients/${client.id}` : '#/clients' }, 'Cancel')),
  );
  return form;
}

async function clientScreen(me, id, isEditing) {
  if (!me.current.permissions.includes('projects.edit')) return go('#/jobs');
  if (id === 'new') {
    return show(header('New client', me), nav('clients'), el('main', { class: 'main narrow' }, el('section', { class: 'card' }, clientForm(me, {}, async (data) => {
      const made = await api('POST', '/api/clients', data);
      go(`#/clients/${made.id}`);
    }))));
  }
  const [client, filed] = await Promise.all([api('GET', `/api/clients/${id}`), api('GET', `/api/clients/${id}/files`)]);
  const top = [header(client.name, me), nav('clients')];
  if (isEditing) {
    return show(...top, el('main', { class: 'main narrow' }, el('section', { class: 'card' }, clientForm(me, client, async (data) => {
      await api('PATCH', `/api/clients/${id}`, data);
      toast('Saved');
      go(`#/clients/${id}`);
    }))));
  }
  const reload = async () => {
    const y = window.scrollY;
    await clientScreen(me, id);
    window.scrollTo(0, y);
  };
  const problem = el('div', {});
  const act = async (work) => {
    try {
      await work();
      await reload();
    } catch (err) {
      problem.replaceChildren(notice(err.message, 'error'));
    }
  };
  const key = `client:${id}`;
  const where = [client.addressLine, [client.city, [client.region, client.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join(', ');
  // Call and e-mail buttons for a contact, named for the person so a screen reader says who.
  const reach = (name, phone, email) => [phone && iconButton('phone', `Call ${name}`, { href: telHref(phone) }), email && iconButton('mail', `E-mail ${name}`, { href: mailHref(email) })].filter(Boolean);

  // A contact's own small form: used to add one and, with the pencil on, to change one.
  const contactForm = (contact) => {
    const f = el(
      'form',
      {
        class: 'form add',
        'aria-label': contact ? `Edit ${contact.name}` : 'Add a contact',
        onsubmit: (e) => {
          e.preventDefault();
          submitting(f, async () => {
            const data = Object.fromEntries(new FormData(f));
            await (contact ? api('PATCH', `/api/client-contacts/${contact.id}`, data) : api('POST', `/api/clients/${id}/contacts`, data));
            adding.delete(key);
            if (contact) editing.delete(`contact:${contact.id}`);
            await reload();
          });
        },
      },
      el('div', { class: 'grid-2' }, el('label', {}, 'Name', el('input', { name: 'name', required: true, maxlength: 120, autocomplete: 'off', value: contact?.name ?? '' })), el('label', {}, 'Role', el('input', { name: 'title', maxlength: 80, autocomplete: 'off', value: contact?.title ?? '' }))),
      el('div', { class: 'grid-2' }, el('label', {}, 'Phone', el('input', { name: 'phone', maxlength: 40, type: 'tel', inputmode: 'tel', autocomplete: 'off', value: contact?.phone ?? '' })), el('label', {}, 'E-Mail', el('input', { name: 'email', maxlength: 200, type: 'email', inputmode: 'email', autocapitalize: 'none', autocomplete: 'off', value: contact?.email ?? '' }))),
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => { adding.delete(key); if (contact) editing.delete(`contact:${contact.id}`); reload(); } }, 'Cancel')),
    );
    return f;
  };

  const details = el(
    'section',
    { class: 'card', 'aria-label': 'Client details' },
    holdHead(true, `#/clients/${id}/edit`, 'Edit client details', [
      el('h2', {}, client.name),
      client.archived && el('span', { class: 'chip off' }, 'Archived'),
      el('span', { class: 'spacer' }),
      // Archiving hides the client from the list and the job form; its jobs and history stay.
      iconButton(client.archived ? 'restore' : 'archive', client.archived ? 'Restore client' : 'Archive client', { onclick: () => act(async () => { await api('PATCH', `/api/clients/${id}`, { archived: !client.archived }); toast(client.archived ? 'Restored' : 'Archived'); }) }),
    ]),
    problem,
    // Compact rows, the same as the Job tab (detailLine): label left, value middle, actions right.
    el(
      'div',
      { class: 'job-sum detail-lines' },
      client.phone && detailLine('Phone', client.phone, iconButton('phone', `Call ${client.name}`, { href: telHref(client.phone) })),
      client.mobile && detailLine('Mobile', [client.mobile, client.smsOk && el('small', { class: 'js-sub' }, 'Text alerts on')], iconButton('phone', `Call ${client.name} mobile`, { href: telHref(client.mobile) })),
      client.email && detailLine('E-mail', client.email, iconButton('mail', `E-mail ${client.name}`, { href: mailHref(client.email) })),
      client.billingEmail && detailLine('Billing', client.billingEmail, iconButton('mail', `E-mail ${client.name} billing`, { href: mailHref(client.billingEmail) })),
      where && detailLine('Corp address', where,
        iconButton('pin', 'Open the address in maps', { href: `https://maps.apple.com/?q=${encodeURIComponent(where)}`, target: '_blank', rel: 'noopener' })),
      client.paymentTerms && detailLine('Terms', client.paymentTerms),
      // Tax ID is on the client only for people allowed to see it (the server leaves it out otherwise).
      client.taxId && detailLine('Tax ID', client.taxId),
      client.notes && detailLine('Notes', el('span', { class: 'notes' }, client.notes)),
    ),
  );

  // A contact opens for changes when its words are clicked and is removed by sliding it.
  const contactRow = (k) => {
    const rowKey = `contact:${k.id}`;
    if (editing.has(rowKey)) return el('li', {}, contactForm(k));
    const node = el('li', {}, lineSwipe(true, k.name, [
      // The same compact row as the details: role on the left, name with phone and e-mail, buttons on the right.
      el('small', { class: 'jc-lab' }, k.title || 'Contact'),
      el('div', { class: 'js-val' }, el('b', { class: 'js-name' }, k.name), contactWords(k.phone, k.email)),
      reach(k.name, k.phone, k.email).length > 0 && el('span', { class: 'js-icons' }, reach(k.name, k.phone, k.email)),
    ], () => confirm(`Remove the contact "${k.name}"?`) && act(() => api('DELETE', `/api/client-contacts/${k.id}`)), 'line face js-line'));
    editOnHold(node, () => { editing.add(rowKey); reload(); }, LINE_HOLD);
    return node;
  };

  const contacts = el(
    'section',
    { class: 'card', 'aria-label': 'Contacts' },
    el(
      'div',
      { class: 'head' },
      el('div', { class: 'row' }, el('h2', {}, 'Contacts')),
      iconButton('plus', 'Add a contact', { onclick: () => { adding.add(key); reload(); } }),
    ),
    adding.has(key) && contactForm(null),
    client.contacts.length > 0 &&
      el('ul', { class: 'lines detail-lines', 'aria-label': 'Contacts' }, client.contacts.map((k) =>
        contactRow(k))),
  );

  const sum = (label, cents, cls = '') => el('div', { class: `sum ${cls}`.trim() }, el('span', {}, label), el('b', {}, dollars(cents)));
  const money = client.money &&
    el(
      'section',
      { class: 'card', 'aria-label': 'Money' },
      el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Money'), hiddenChip())),
      sum('Contracts + change orders', client.money.contractCents),
      sum('Invoiced', client.money.invoicedCents),
      sum('Paid', client.money.paidCents),
      sum('Owes now', client.money.owesCents, client.money.owesCents > 0 ? 'total over' : 'total'),
    );

  const jobs = el(
    'section',
    { class: 'card', 'aria-label': 'Jobs' },
    // + opens New job or New bid with this client already filled in (owner, 2026-12-22; newJobScreen's clientId).
    el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Jobs')), iconButton('plus', `New job or bid for ${client.name}`, { onclick: () => newForClient(client) })),
    client.jobs.length === 0 && el('p', { class: 'meta' }, 'No jobs yet. Tap + to add a job or bid.'),
    client.jobs.length > 0 &&
      el('ul', { class: 'lines', 'aria-label': 'Jobs' }, client.jobs.map((j) =>
        el('li', {}, el(
          'a',
          { class: 'line', href: `#/jobs/${j.id}` },
          // The job's status sits beside its name (owner, 2026-12-18), as on the Jobs list; phase and steps below.
          el('div', { class: 'what' }, el('b', { class: 'inv-name' }, j.name, (j.archived || j.status) && el('span', { class: 'chip tint' }, j.archived ? 'Archived' : j.status)), el('span', {}, [j.jobNumber && `#${j.jobNumber}`, !j.archived && j.phase, j.steps > 0 && `${j.stepsDone} of ${j.steps} steps`].filter(Boolean).join(' · '))),
          j.contractCents != null && el('span', { class: 'when amount' }, dollars(j.contractCents)),
        )))),
  );

  // The client's invoices, one row each: number, job, amount and whether it is paid (owner, 2026-12-18: "Show invoice #,
  // amounts, and Paid or unpaid. Don't need to show individual lines"). Every invoice shows at once, newest number
  // first, so nothing needs a filter tap. A row opens the invoice itself.
  const invoiceList = () => el(
    'section',
    { class: 'card', 'aria-label': 'Invoices' },
    el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Invoices'), hiddenChip())),
    client.invoices.length === 0 && el('p', { class: 'meta' }, 'No invoices yet.'),
    client.invoices.length > 0 &&
      el('ul', { class: 'lines', 'aria-label': 'Invoices' }, client.invoices.map((i) => {
        const paid = i.amountCents > 0 && i.paidCents >= i.amountCents;
        return el('li', {}, el(
          'a',
          { class: 'line', href: `#/invoices/${i.id}` },
          el('div', { class: 'what' },
            el('b', { class: 'inv-name' }, `Invoice ${i.number}`, el('span', { class: paid ? 'chip ok' : 'chip warn' }, paid ? 'Paid' : 'Unpaid')),
            el('span', {}, [i.jobName, i.status === 'sent' ? `Sent ${day(i.issuedOn)}` : 'Not sent yet', !paid && i.paidCents > 0 && `${dollars(i.paidCents)} paid`].filter(Boolean).join(' · '))),
          el('span', { class: 'when amount' }, dollars(i.amountCents), !paid && i.paidCents > 0 && el('small', {}, `${dollars(i.amountCents - i.paidCents)} due`)),
        ));
      })),
  );

  const DOC_STATE = { sent: 'Waiting for signature', void: 'Cancelled', expired: 'Expired' };
  // Estimates across the client's jobs (one per job). Money, so only sent to people who see money.
  const estimates = client.estimates?.length > 0 &&
    el(
      'section',
      { class: 'card', 'aria-label': 'Estimates' },
      el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Estimates'), hiddenChip())),
      el('ul', { class: 'lines', 'aria-label': 'Estimates' }, client.estimates.map((e) =>
        el('li', {}, el(
          'a',
          { class: 'line', href: `#/jobs/${e.projectId}`, onclick: () => { pageTab[`job:${e.projectId}`] = 'estimate'; } },
          el('div', { class: 'what' }, el('b', {}, e.jobName), el('span', {}, [e.kind === 'firm' ? 'Firm' : 'Budget', e.sizeSf && `${e.sizeSf} SF`, e.dueDate && `due ${day(e.dueDate)}`].filter(Boolean).join(' · '))),
          el('span', { class: 'when amount' }, dollars(e.totalCents)),
        )))),
    );

  // Everything sent to this client, newest first: documents for signature and invoices that went out.
  const sentRows = [
    ...(client.documents ?? []).map((d) => ({ on: d.sentOn, title: `${d.title} · ${d.jobName}`, sub: d.status === 'signed' ? `Signed ${day(d.signedAt.slice(0, 10))} by ${d.signedName}` : DOC_STATE[d.status] ?? d.status, cents: d.amountCents, href: `#/jobs/${d.projectId}/docs/${d.id}` })),
    ...(client.invoices ?? []).filter((i) => i.status === 'sent').map((i) => ({ on: i.issuedOn, title: `Invoice ${i.number} · ${i.jobName}`, sub: i.paidCents >= i.amountCents ? 'Paid' : i.paidCents > 0 ? `${dollars(i.paidCents)} paid` : 'Not paid', cents: i.amountCents, href: `#/jobs/${i.projectId}` })),
  ].sort((x, y) => (y.on ?? '').localeCompare(x.on ?? ''));
  const sent = el(
    'section',
    { class: 'card', 'aria-label': 'Sent' },
    el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Sent'), hiddenChip())),
    sentRows.length === 0 && el('p', { class: 'meta' }, 'Nothing sent yet.'),
    sentRows.length > 0 && el('ul', { class: 'lines', 'aria-label': 'Sent' }, sentRows.map((r) =>
      el('li', {}, el('a', { class: 'line', href: r.href }, el('div', { class: 'what' }, el('b', {}, r.title), el('span', {}, [r.on && day(r.on), r.sub].filter(Boolean).join(' · '))), r.cents != null && el('span', { class: 'when amount' }, dollars(r.cents)))))),
  );

  // W-9s and lien notices are money paperwork: the card is only for people who see money.
  const seesMoney = me.current.permissions.includes('financials.view');
  const editsMoney = me.current.permissions.includes('financials.edit');
  const clientFiles = seesMoney && filesCard({ key: `${key}:files`, title: 'Client files', chip: hiddenChip(), path: `/api/clients/${id}/files`, folders: CLIENT_FOLDERS, files: filed.files, canAdd: editsMoney ? Object.keys(CLIENT_FOLDERS) : [], canRemove: () => editsMoney, hidden: [], reload });
  // One row per job that has files, with its count in each folder; opens the job.
  const byJob = new Map();
  for (const r of filed.jobs) byJob.set(r.projectId, [...(byJob.get(r.projectId) ?? []), r]);
  const jobFiles = byJob.size > 0 &&
    el(
      'section',
      { class: 'card', 'aria-label': 'Job files' },
      el('div', { class: 'head' }, el('div', { class: 'row' }, el('h2', {}, 'Job files'))),
      el('ul', { class: 'lines', 'aria-label': 'Job files' }, [...byJob].map(([projectId, rows]) => {
        const total = rows.reduce((n, r) => n + r.n, 0);
        return el('li', {}, el('a', { class: 'line', href: `#/jobs/${projectId}`, onclick: () => { pageTab[`job:${projectId}`] = 'files'; } }, el('span', { class: 'file-icon dir' }, icon('archive')), el('div', { class: 'what' }, el('b', {}, rows[0].name), el('span', {}, [`${total} ${total === 1 ? 'file' : 'files'}`, ...Object.keys(JOB_FOLDERS).flatMap((k) => rows.filter((r) => r.folder === k).map((r) => `${JOB_FOLDERS[k]} ${r.n}`))].join(' · ')))));
      })),
    );

  // Tabs instead of one long page; Payments only for people who see money.
  const { row: tabRow, panels } = tabbed(key, [
    ['profile', 'Profile', [details, contacts]],
    ['jobs', 'Jobs', [jobs, estimates]],
    seesMoney && ['payments', 'Payments', [money, client.invoices && invoiceList()]],
    seesMoney && ['sent', 'Sent', [sent]],
    ['files', 'Files', [clientFiles, jobFiles]],
    ['mail', 'E-mail', [mailCard(`/api/clients/${id}/mail`)]],
  ].filter(Boolean));
  show(header(client.name, me, { href: '#/clients', label: 'All clients' }), nav('clients'), tabRow, el('main', { class: 'main' }, problem, panels));
}

// --- Text alerts ---------------------------------------------------------------------------
// Texts to crew and clients (src/services/sms.js). Settings holds one switch per alert
// (/api/settings/texts); who may be texted is set per person on Team and on the client form;
// a job lists the texts sent about it (/api/projects/:id/texts).

/** Settings card: one switch per alert, saved as it is flipped. Loads itself. */
function textAlertsCard() {
  const card = el('section', { class: 'card job-sum', 'aria-label': 'Text alerts', 'aria-busy': 'true' }, el('h2', {}, 'Text alerts'));
  api('GET', '/api/settings/texts').then((got) => {
    // The same switch the Modules card uses.
    const row = (a) => {
      const flip = el('button', { type: 'button', class: 'switch', role: 'switch', 'aria-checked': String(a.on), 'aria-label': a.label, onclick: async () => {
        const next = flip.getAttribute('aria-checked') !== 'true';
        try {
          await api('PUT', '/api/settings/texts', { [a.key]: next });
          flip.setAttribute('aria-checked', String(next));
          toast('Saved');
        } catch (err) {
          toast(err.message);
        }
      } }, el('span', {}));
      return el('div', { class: 'js-row' }, el('span', { class: 'js-words' }, a.label), flip);
    };
    card.append(
      ...[!got.available && el('p', { class: 'meta' }, 'Not connected yet.'), el('small', { class: 'jc-lab' }, 'Crew'), ...got.alerts.filter((a) => a.to === 'crew').map(row), el('small', { class: 'jc-lab' }, 'Clients'), ...got.alerts.filter((a) => a.to === 'client').map(row)].filter(Boolean),
    );
    card.removeAttribute('aria-busy');
  }, () => card.remove());
  return card;
}

/** Job tab card: the texts sent about this job, newest first. Stays hidden until there is one. Loads itself. */
function textsSentCard(projectId) {
  const card = el('section', { class: 'card job-sum', 'aria-label': 'Texts sent', hidden: true }, el('small', { class: 'jc-lab' }, 'Texts sent'));
  api('GET', `/api/projects/${projectId}/texts`).then((texts) => {
    if (texts.length === 0) return;
    card.append(...texts.map((t) => el('div', { class: 'js-row' }, el('span', { class: 'js-words' }, t.label, el('small', {}, [day(t.on), t.to, t.status === 'sent' ? 'sent' : t.status === 'failed' ? 'not delivered' : 'sending'].filter(Boolean).join(' · '))))));
    card.hidden = false;
  }, () => {});
  return card;
}

// --- Morning crew check ------------------------------------------------------
// Settings > Morning crew check (src/services/crewcheck.js, owner 2026-12-21 after ProBlu): on the chosen days and
// time each chosen foreman is texted "Which crew members are on site today?". Every part of the routine saves as it
// changes (PUT /api/crew-check); the answers texted back over the last week sit under it. A job shows its own
// answers in crewAnswersCard (/api/projects/:id/crew-answers). Times are Pacific, like the schedule.

const WEEK = [[1, 'M', 'Monday'], [2, 'T', 'Tuesday'], [3, 'W', 'Wednesday'], [4, 'T', 'Thursday'], [5, 'F', 'Friday'], [6, 'S', 'Saturday'], [7, 'S', 'Sunday']];

/** "Tomorrow, 7:00 AM" / "Today, 7:00 AM" / "Monday, 7:00 AM" for the next run. */
function crewRunLabel(next) {
  if (!next) return 'Not scheduled';
  const [y, m, d] = today().split('-').map(Number);
  const t = new Date(y, m - 1, d + 1);
  const tomorrow = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const [ny, nm, nd] = next.day.split('-').map(Number);
  const name = next.day === today() ? 'Today' : next.day === tomorrow ? 'Tomorrow' : new Date(ny, nm - 1, nd).toLocaleDateString(undefined, { weekday: 'long' });
  return `${name}, ${clock(next.time)}`;
}

/** "Today 6:52 AM" / "Mar 19 6:52 AM": when an answer came in. */
const answerWhen = (a) => `${a.day === today() ? 'Today' : day(a.day)} ${clock(a.at)}`;

/** One answer: who, when, their words, who they named and the jobs (links). */
function crewAnswer(a, showJobs = true) {
  return el('li', { class: 'cc-answer' },
    el('div', { class: 'row' }, el('b', {}, a.name), el('span', { class: 'meta' }, answerWhen(a))),
    el('p', { class: 'cc-words' }, a.body),
    a.onSite.length > 0 && el('p', { class: 'meta' }, `On site: ${a.onSite.join(', ')}`),
    showJobs && a.jobs.length > 0 && el('p', { class: 'meta' }, a.jobs.map((j, i) => [i > 0 && ', ', el('a', { href: `#/jobs/${j.id}` }, j.name)])),
  );
}

/** Settings card: the routine and the last week's answers. Loads itself. */
function crewCheckCard() {
  const wrap = el('div', { class: 'cc-wrap', 'aria-busy': 'true' });
  const save = async (part) => {
    try {
      render(await api('PUT', '/api/crew-check', part));
      toast('Saved');
    } catch (err) {
      toast(err.message);
    }
  };
  const render = (got) => {
    const r = got.routine;
    const time = el('input', { type: 'time', class: 'cc-time', value: r.time, 'aria-label': 'Time (Pacific)', onchange: () => time.value && save({ time: time.value }) });
    const question = el('textarea', { class: 'cc-question', rows: 2, maxlength: 300, 'aria-label': 'Question the text asks', onchange: () => question.value.trim() && save({ question: question.value }) });
    question.value = r.question;
    const routine = el('section', { class: 'card cc-card', 'aria-label': 'Morning crew check' },
      el('div', { class: 'cc-head' },
        el('div', {}, el('h2', {}, 'Morning crew check'), el('span', { class: 'meta' }, 'Routine')),
        el('span', { class: r.on ? 'cc-state on' : 'cc-state' }, r.on ? 'On' : 'Off'),
        switchButton('Morning crew check', r.on, () => save({ on: !r.on }))),
      !got.available && notice('Texting is not connected yet. Checks start going out once Tectura has its texting number.'),
      got.available && !got.replies && notice('Answers come back only with a Twilio number.'),
      el('div', { class: 'cc-when' },
        el('div', { class: 'cc-days', role: 'group', 'aria-label': 'Days' }, WEEK.map(([n, letter, name]) => {
          const on = r.days.includes(n);
          return el('button', { type: 'button', class: on ? 'cc-day on' : 'cc-day', 'aria-pressed': String(on), 'aria-label': name, title: name,
            onclick: () => save({ days: on ? r.days.filter((d) => d !== n) : [...r.days, n] }) }, letter);
        })),
        time),
      el('label', { class: 'cc-line' }, el('span', { class: 'cc-lab' }, 'Asks'), question),
      el('div', { class: 'cc-line' }, el('span', { class: 'cc-lab' }, 'Sends to'),
        got.people.length === 0 ? el('span', { class: 'meta' }, 'Nobody on the team yet.') : el('div', { class: 'cc-people', role: 'group', 'aria-label': 'Who gets the check' }, got.people.map((p) => {
          const on = r.to.includes(p.userId);
          // Someone without a mobile number or with texts switched off is listed, but gets nothing until Team has both.
          const why = !p.hasMobile ? 'no mobile' : !p.smsOk ? 'texts off' : '';
          return el('button', { type: 'button', class: on ? 'cc-person on' : 'cc-person', 'aria-pressed': String(on),
            onclick: () => save({ to: on ? r.to.filter((id) => id !== p.userId) : [...r.to, p.userId] }) }, p.name, why && el('small', {}, `· ${why}`));
        }))),
      el('div', { class: 'cc-line cc-next' }, el('span', { class: 'cc-lab' }, 'Next run'), el('b', {}, r.on ? crewRunLabel(got.nextRun) : 'Off')),
    );
    const answers = el('section', { class: 'card', 'aria-label': 'Answers' },
      el('h2', {}, 'Answers'),
      got.answers.length === 0
        ? el('p', { class: 'meta' }, 'No answers yet. What foremen text back shows here, with the crew members they name.')
        : el('ul', { class: 'cc-answers' }, got.answers.map((a) => crewAnswer(a))));
    wrap.replaceChildren(routine, answers);
    wrap.removeAttribute('aria-busy');
  };
  api('GET', '/api/crew-check').then(render, (err) => wrap.replaceChildren(notice(err.message, 'error')));
  return wrap;
}

/** Job tab card: the crew check answers that name this job, newest first. Stays hidden until there is one. */
function crewAnswersCard(projectId) {
  const card = el('section', { class: 'card job-sum', 'aria-label': 'Crew on site', hidden: true }, el('small', { class: 'jc-lab' }, 'Crew on site'));
  api('GET', `/api/projects/${projectId}/crew-answers`).then((answers) => {
    if (answers.length === 0) return;
    card.append(el('ul', { class: 'cc-answers' }, answers.map((a) => crewAnswer(a, false))));
    card.hidden = false;
  }, () => {});
  return card;
}

// --- Team -------------------------------------------------------------------

function memberItem(member, me, canManage) {
  const isYou = member.userId === me.user.id;
  const name = member.fullName || member.email;
  // People who manage the team open a member's page (memberScreen) from anywhere on the row.
  const body = [
    el('div', { class: 'row' },
      el('span', { class: 'name' }, name),
      isYou && el('span', { class: 'chip you' }, 'You'),
      el('span', { class: 'chip' }, ROLE_LABELS[member.role] ?? member.role),
      member.status !== 'active' && el('span', { class: 'chip off' }, 'Disabled'),
      member.jobScope === 'assigned' && el('span', { class: 'chip' }, SCOPE_LABELS.assigned)),
    el('span', { class: 'meta' }, [member.title, member.email].filter(Boolean).join(' · ')),
  ];
  return el('li', {}, canManage ? el('a', { class: 'member-row', href: `#/team/${member.id}`, 'aria-label': `${name}, ${ROLE_LABELS[member.role] ?? member.role}` }, body, icon('chevRight')) : body);
}

// Which tab a member's page shows.
const memberTab = { tab: 'info' };
// The extra rights an owner can give on top of a role (GRANTABLE in src/permissions.js), in plain words.
const GRANT_WORDS = [['projects.edit', 'Change jobs and steps'], ['financials.view', 'See money'], ['financials.edit', 'Change money'], ['settings.manage', 'Settings'], ['connections.manage', 'Connections'], ['audit.view', 'Activity log']];

/**
 * One member of the team (#/team/<membership id>), for the people who manage it: tabs Info (job title, mobile, text
 * alerts), Jobs (the jobs they are on: PUT/DELETE /api/projects/:id/crew/:userId) and Access (role, which jobs they
 * see, extra rights), with Active / Disabled beside the tabs. Info and Access are saved with Save; a job is ticked
 * on or off at once. Reads /api/members and /api/members/:id/jobs; saves PATCH /api/members/:id. The server keeps
 * at least one active owner and gives someone limited to their own jobs no money rights, whatever is ticked.
 */
async function memberScreen(me, id, message) {
  if (!me.current.permissions.includes('members.manage')) return go('#/team');
  const [members, jobs, on] = await Promise.all([api('GET', '/api/members'), api('GET', '/api/projects'), api('GET', `/api/members/${id}/jobs`)]);
  const m = members.find((x) => x.id === id);
  if (!m) return go('#/team');
  const name = m.fullName || m.email;
  const isYou = m.userId === me.user.id;
  const save = async (change, words = 'Saved') => {
    await api('PATCH', `/api/members/${id}`, change);
    toast(words);
    if (change.role || change.status || change.jobScope || change.grants) session = await api('GET', '/api/me');
    await memberScreen(session, id);
  };
  const status = el('select', { 'aria-label': `${name}: active or disabled`, disabled: isYou, onchange: async () => {
    // Remove from company (owner, 2026-12-22): asks first; their work stays, their access and assignments go.
    if (status.value === 'remove') {
      if (!confirm(`Remove ${name} from the company? They lose access at once. Their past work stays.`)) { status.value = m.status === 'active' ? 'active' : 'disabled'; return; }
      try { await api('DELETE', `/api/members/${id}`); toast(`${name} removed`); go('#/team'); } catch (err) { toast(err.message); status.value = m.status === 'active' ? 'active' : 'disabled'; }
      return;
    }
    save({ status: status.value }, status.value === 'active' ? `${name} can sign in again` : `${name} can no longer sign in`).catch((err) => { status.value = m.status; toast(err.message); });
  } },
    el('option', { value: 'active', selected: m.status === 'active' }, 'Active'), el('option', { value: 'disabled', selected: m.status !== 'active' }, 'Disabled'), el('option', { value: 'remove' }, 'Remove from company…'));
  const tabs = [['info', 'Info'], ['jobs', 'Jobs'], ['access', 'Access']];
  // Cancel goes back to the Team page (owner, 2026-12-22), dropping what was typed.
  const buttons = () => el('div', { class: 'row' }, el('button', { type: 'submit', class: 'primary' }, 'Save'), el('button', { type: 'button', onclick: () => go('#/team') }, 'Cancel'));
  const redraw = () => memberScreen(me, id);

  const info = () => {
    // Pay (migration 0076): shown to money people, changed by those who may change money. Dollars on screen, cents sent.
    const payEdit = me.current.permissions.includes('financials.edit');
    const showPay = 'pay' in m;
    const form = el('form', { class: 'form', onsubmit: (e) => { e.preventDefault(); submitting(form, async () => {
      if (payEdit) {
        const typed = form.pay.value.replace(/[$,\s]/g, '');
        if (typed && !/^\d+(\.\d{1,2})?$/.test(typed)) throw new Error('Enter the pay in dollars, like 32.50.');
        const amountCents = typed ? Math.round(Number(typed) * 100) : null;
        const hoursPerDay = form.per.value === 'day' && form.hours.value.trim() ? Number(form.hours.value) : null;
        if (amountCents !== (m.pay?.amountCents ?? null) || (amountCents !== null && (form.per.value !== m.pay?.per || hoursPerDay !== (m.pay?.hoursPerDay ?? null)))) await api('PUT', `/api/members/${id}/pay`, { amountCents, per: form.per.value, hoursPerDay });
      }
      // Date of birth and address (0079): sent only when something changed.
      if (m.profile) {
        const p = { birthDate: form.birthDate.value || null, addressLine: form.addressLine.value.trim(), city: form.city.value.trim(), region: form.region.value.trim(), postalCode: form.postalCode.value.trim() };
        if (Object.keys(p).some((k) => (p[k] ?? '') !== (m.profile[k] ?? ''))) await api('PUT', `/api/members/${id}/profile`, p);
      }
      // The name is on the person (renameMember): sent only when it changed.
      const typedName = form.fullName.value.trim();
      if (typedName && typedName !== (m.fullName ?? '')) await api('PATCH', `/api/members/${id}`, { name: typedName });
      await save({ title: form.title.value, mobile: form.mobile.value, smsOk: form.smsOk.checked });
    }); } },
      el('label', {}, 'Name', el('input', { name: 'fullName', maxlength: 80, autocomplete: 'off', required: true, value: m.fullName ?? '' })),
      // The e-mail is the person's sign-in address (WorkOS), so it is shown, not edited here.
      el('label', {}, 'Email', el('input', { value: m.email, readonly: true, 'aria-readonly': 'true', class: 'readonly' })),
      el('div', { class: 'pay-row' },
        el('label', {}, 'Phone', el('input', { name: 'mobile', type: 'tel', inputmode: 'tel', maxlength: 40, autocomplete: 'off', value: m.mobile ?? '' })),
        m.profile && el('label', {}, 'Date of birth', el('input', { name: 'birthDate', type: 'date', max: new Date().toISOString().slice(0, 10), value: m.profile.birthDate ?? '' }))),
      m.profile && el('label', {}, 'Address', el('input', { name: 'addressLine', maxlength: 200, autocomplete: 'off', placeholder: 'Street', value: m.profile.addressLine })),
      m.profile && el('div', { class: 'addr-row' },
        el('label', {}, 'City', el('input', { name: 'city', maxlength: 100, autocomplete: 'off', value: m.profile.city })),
        el('label', {}, 'State', el('input', { name: 'region', maxlength: 50, autocomplete: 'off', value: m.profile.region })),
        el('label', {}, 'ZIP', el('input', { name: 'postalCode', maxlength: 20, inputmode: 'numeric', autocomplete: 'off', value: m.profile.postalCode }))),
      el('label', {}, 'Job title', el('input', { name: 'title', maxlength: 60, autocomplete: 'off', value: m.title ?? '' })),
      showPay && el('div', { class: 'pay-row' },
        el('label', {}, 'Pay', el('input', { name: 'pay', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.00', disabled: !payEdit, value: m.pay ? (m.pay.amountCents / 100).toFixed(2) : '' })),
        // Hours in a day (0079): appears only when the pay is per day.
        el('label', {}, 'Per', el('select', { name: 'per', disabled: !payEdit, onchange: (e) => { e.target.form.querySelector('.hours-day').hidden = e.target.value !== 'day'; } }, [['hour', 'Hour'], ['day', 'Day'], ['week', 'Week'], ['month', 'Month'], ['year', 'Year']].map(([v, w]) => el('option', { value: v, selected: v === (m.pay?.per ?? 'hour') }, w)))),
        el('label', { class: 'hours-day', hidden: (m.pay?.per ?? 'hour') !== 'day' }, 'Hours in a day', el('input', { name: 'hours', inputmode: 'decimal', autocomplete: 'off', placeholder: '8', disabled: !payEdit, value: m.pay?.hoursPerDay ?? '' }))),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'smsOk', checked: m.smsOk === true }), 'Text alerts'),
      buttons(redraw));
    // Owner reset (as Tobi's): for someone locked out because their number changed.
    const reset = me.current.role === 'owner' && m.phoneConfirmed && el('div', { class: 'row sign-in-phone' },
      el('span', { class: 'meta' }, 'Sign-in phone confirmed'),
      el('button', { type: 'button', onclick: () => {
        if (!confirm(`Reset ${name}'s sign-in phone? ${isYou ? 'You' : 'They'} will confirm a phone again at the next sign-in.`)) return;
        api('POST', `/api/members/${id}/reset-sign-in-phone`).then(() => { toast('Sign-in phone reset'); redraw(); }, (err) => toast(err.message));
      } }, 'Reset sign-in phone'));
    return el('section', { class: 'card', 'aria-label': 'Info' }, form, reset);
  };
  const jobsTab = () => {
    const mine = new Set(on);
    const row = (j) => el('label', { class: 'check mj-row' }, el('input', { type: 'checkbox', checked: mine.has(j.id), onchange: async (e) => {
      try {
        await api(e.target.checked ? 'PUT' : 'DELETE', `/api/projects/${j.id}/crew/${m.userId}`);
        if (e.target.checked) on.push(j.id); else on.splice(on.indexOf(j.id), 1);
        toast(e.target.checked ? `${name} is on ${j.name}` : `${name} is off ${j.name}`);
      } catch (err) { e.target.checked = !e.target.checked; toast(err.message); }
    } }), el('span', {}, el('b', {}, j.name), (j.clientName || j.city) && el('small', {}, [j.clientName, j.city].filter(Boolean).join(' · '))));
    const sorted = [...jobs].sort((x, y) => Number(mine.has(y.id)) - Number(mine.has(x.id)));
    return el('section', { class: 'card', 'aria-label': 'Jobs' }, el('div', { class: 'td-head' }, el('b', {}, 'On these jobs'), el('span', { class: 'jb-chip static' }, String(on.length))), sorted.length ? sorted.map(row) : el('p', { class: 'meta' }, 'No jobs yet.'));
  };
  const access = () => {
    const form = el('form', { class: 'form', onsubmit: (e) => {
      e.preventDefault();
      const grants = GRANT_WORDS.map(([k]) => k).filter((k) => form[k]?.checked);
      submitting(form, () => save({ role: form.role.value, jobScope: form.jobScope.value, grants }));
    } },
      el('label', {}, 'Role', el('select', { name: 'role', disabled: isYou }, Object.entries(ROLE_LABELS).map(([v, label]) => el('option', { value: v, selected: v === m.role }, label)))),
      el('label', {}, 'Jobs they see', scopeSelect(m.jobScope)),
      el('fieldset', { class: 'grants' }, el('legend', {}, 'Also allowed'), GRANT_WORDS.map(([k, words]) => el('label', { class: 'check' }, el('input', { type: 'checkbox', name: k, checked: (m.grants ?? []).includes(k) }), words))),
      buttons(redraw));
    return el('section', { class: 'card', 'aria-label': 'Access' }, form);
  };
  if (!tabs.some(([k]) => k === memberTab.tab)) memberTab.tab = 'info';
  show(
    header(name, me, { href: '#/team', label: 'Team' }),
    nav('team'),
    el('main', { class: 'main' },
      message,
      el('div', { class: 'mb-top' },
        el('div', { class: 'jb-views', role: 'group', 'aria-label': 'Show' }, tabs.map(([k, label]) => el('button', { type: 'button', 'aria-pressed': String(memberTab.tab === k), onclick: () => { memberTab.tab = k; redraw(); } }, label))),
        el('span', { class: `mb-status pick-over${m.status === 'active' ? '' : ' off'}` }, m.status === 'active' ? 'Active' : 'Disabled', icon('chevDown'), status)),
      memberTab.tab === 'jobs' ? jobsTab() : memberTab.tab === 'access' ? access() : info()),
  );
}

// listOnly: just the pending invitations (Team's invite form now opens from the plus beside Members).
function inviteSection(reload, invitations, created, jobs, { listOnly = false } = {}) {
  return el(
    'section',
    { class: 'card' },
    el('h2', {}, listOnly ? 'Pending invitations' : 'Invite someone'),
    !listOnly && inviteForm((link, email, emailed, texted) => reload({ link, email, emailed, texted }), jobs),
    created && inviteLink(created.link, created.email, created.emailed, created.texted),
    invitations.length > 0 &&
      el(
        'ul',
        { class: 'list', 'aria-label': 'Pending invitations' },
        // An invitation is cancelled by sliding its row.
        invitations.map((inv) =>
          el('li', {}, lineSwipe(true, `invitation for ${inv.email}`, [
            // The address, its role and how long it lasts on the left; re-send and cancel side by side on the right.
            el(
              'div',
              { class: 'inv-row' },
              el('div', { class: 'inv-what' },
                el('span', { class: 'name' }, inv.email),
                el('span', { class: 'inv-chips' }, el('span', { class: 'chip' }, ROLE_LABELS[inv.role] ?? inv.role),
                  inv.role === 'crew' && el('span', { class: 'chip' }, SCOPE_LABELS[inv.jobScope]),
                  inv.jobName && el('span', { class: 'chip' }, inv.jobName)),
                el('span', { class: 'meta' }, [inv.mobile && phoneText(inv.mobile), 'Pending', `expires ${new Date(inv.expiresAt).toLocaleDateString()}`].filter(Boolean).join(' · '))),
              // Re-send makes a new link (the old one stops working) and e-mails it; when the
              // e-mail cannot be sent the new link is shown instead, as for a new invitation.
              iconButton('send', `Re-send the invitation to ${inv.email}`, { onclick: async () => {
                try {
                  const again = await api('POST', `/api/invitations/${inv.id}/resend`);
                  await reload({ link: `${location.origin}/invite?token=${again.token}`, email: again.email, emailed: again.emailed, texted: again.texted });
                } catch (err) {
                  toast(err.message);
                }
              } }),
              iconButton('trash', `Cancel the invitation to ${inv.email}`, { onclick: async () => {
                if (!confirm(`Cancel the invitation to ${inv.email}?`)) return;
                await api('DELETE', `/api/invitations/${inv.id}`).catch(() => {});
                toast('Invitation cancelled');
                await reload();
              } }),
            ),
          ], async () => {
            await api('DELETE', `/api/invitations/${inv.id}`).catch(() => {});
            await reload();
          }, 'face stack')),
        ),
      ),
  );
}

// Who opens the Team page (owner, 2026-12-22): owners, office managers and project managers; crew and outside
// collaborators do not.
function seesTeam(me) {
  return ['owner', 'office', 'pm'].includes(me?.current?.role) && me.current.permissions.includes('members.view');
}

async function teamScreen(me, message, created) {
  if (!seesTeam(me)) return go('#/dashboard');
  const canManage = me.current.permissions.includes('members.manage');
  const [members, invitations, jobs] = await Promise.all([
    api('GET', '/api/members'),
    canManage ? api('GET', '/api/invitations') : [],
    canManage ? api('GET', '/api/projects') : [],
  ]);
  const reload = (justCreated) => teamScreen(me, null, justCreated);
  // The Team table (owner, 2026-12-22): Name, Title, Pay (money people only: the server sends it to no one else), Role
  // and Sees; a row opens the member's page to edit. The plus beside Members opens the invite form (the separate
  // Invite card is gone, per the owner's marked-up screenshot).
  const money = members.some((m) => 'pay' in m);
  const PER = { hour: 'hr', day: 'day', week: 'wk', month: 'mo', year: 'yr' };
  const invite = () => {
    const sheet = el('dialog', { class: 'ev-sheet', 'aria-label': 'Invite someone' });
    sheet.append(el('div', { class: 'ev-top' }, iconButton('x', 'Close', { onclick: () => sheet.close() }), el('b', {}, 'Invite someone'), el('span')),
      el('div', { class: 'ev-body' }, inviteForm((link, email, emailed, texted) => { sheet.close(); reload({ link, email, emailed, texted }); }, jobs, { stacked: true })));
    sheet.addEventListener('click', (ev) => { if (ev.target === sheet) sheet.close(); });
    sheet.addEventListener('close', () => sheet.remove());
    document.body.append(sheet);
    sheet.showModal();
    sheet.querySelector('input')?.focus();
  };
  const nameCell = (m) => el('span', {}, canManage ? el('a', { href: `#/team/${m.id}` }, m.fullName || m.email) : el('b', {}, m.fullName || m.email),
    m.userId === me.user.id && el('span', { class: 'chip you' }, 'You'),
    m.status !== 'active' && el('span', { class: 'chip off' }, 'Disabled'));
  const table = recordTable('Members', [
    { head: 'Name', cls: 'name', cell: nameCell },
    { head: 'Title', cell: (m) => m.title || '—' },
    // Columns by who is looking (owner, 2026-12-22): Pay for owners and office managers (the server sends it to no one
    // else); Role for everyone but project managers; Sees for the company's admin account alone (companies.admin_user_id).
    ...(money ? [{ head: 'Pay', cls: 'num', cell: (m) => (m.pay ? `${dollars(m.pay.amountCents)}/${PER[m.pay.per]}` : '—') }] : []),
    ...(me.current.role !== 'pm' ? [{ head: 'Role', cell: (m) => ROLE_LABELS[m.role] ?? m.role }] : []),
    ...(me.current.companyAdmin === true ? [{ head: 'Sees', cell: (m) => SCOPE_LABELS[m.jobScope] ?? m.jobScope }] : []),
  ], members, (m) => { if (canManage) go(`#/team/${m.id}`); });
  if (!canManage) table.classList.add('static');
  const pending = canManage && invitations.length > 0 && inviteSection(reload, invitations, null, jobs, { listOnly: true });
  show(
    header('Team', me),
    nav('team'),
    el('main', { class: 'main' },
      message,
      created && el('section', { class: 'card' }, inviteLink(created.link, created.email, created.emailed, created.texted)),
      el('section', { class: 'card' },
        el('div', { class: 'row rt-head' }, el('h2', {}, 'Members'), canManage && iconButton('plus', 'Invite someone', { onclick: invite })),
        table),
      pending),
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

/**
 * Light or dark (owner, 2026-12-24). Dark follows the phone or computer setting unless the person picked Light or Dark
 * in Settings > Appearance; the choice is kept on this device only ('tectura.theme': 'light', 'dark' or none) and set
 * as <html data-theme>, which the colour blocks at the top of styles.css read. Paper (invoices, signing sheets, prints)
 * stays light either way.
 */
const THEME_KEY = 'tectura.theme';
function applyTheme(choice = localStorage.getItem(THEME_KEY) || '') {
  if (choice === 'light' || choice === 'dark') document.documentElement.dataset.theme = choice;
  else delete document.documentElement.dataset.theme;
}
applyTheme();

/** Settings > Appearance: Match device, Light or Dark, one tap, applied at once. */
function appearanceCard() {
  const now = localStorage.getItem(THEME_KEY) || '';
  const pick = (value, words) => el('button', { type: 'button', class: 'pb-kind', 'aria-pressed': String(now === value), onclick: (e) => {
    if (value) localStorage.setItem(THEME_KEY, value); else localStorage.removeItem(THEME_KEY);
    applyTheme(value);
    e.currentTarget.parentElement.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === e.currentTarget)));
  } }, words);
  return el('section', { class: 'card set-look', 'aria-label': 'Appearance' }, el('h2', {}, 'Appearance'),
    el('div', { class: 'pb-kinds', role: 'group', 'aria-label': 'Appearance' }, pick('', 'Match device'), pick('light', 'Light'), pick('dark', 'Dark')));
}

async function start() {
  // A client opening a signing link has no account: skip sign-in entirely.
  if (location.pathname === '/sign') return signScreen();
  if (location.pathname === '/bid') return bidScreen();
  if (location.pathname === '/rfi') return rfiAnswerScreen();
  if (location.pathname === '/rfi-ask') return rfiAskScreen();
  if (location.pathname === '/submittal') return submittalReviewScreen();
  if (location.pathname === '/invoice') return invoiceScreen();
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
  // Crew who came in on their password alone confirm their phone first (owner, 2026-12-11, as Tobi does); "Later"
  // skips it for this visit. Owners and office people always confirmed theirs at sign-in.
  if (me.phoneAsk && sessionStorage.getItem(PHONE_LATER_KEY) !== '1') return phoneStep(me);
  flash = message;
  return route();
}

const PHONE_LATER_KEY = 'tectura.phoneLater';
/**
 * Confirm your mobile: a code is texted (POST /api/me/phone/send) and typed back (/api/me/phone/check). The Team
 * profile number is filled in and can be changed. Once confirmed, a code is texted at every sign-in, and only an
 * owner can reset the number. Twilio's reference shows in the message when a text does not go out.
 */
// --- Security (#/security): everyone, crew included ------------------------------------------------------
// The person's own two-step sign-in and devices. Reads GET /auth/security (src/auth/routes.js). Setting up or
// replacing an authenticator app goes through WorkOS (POST /auth/security/authenticator and /verify); changing
// the texted-code number proves the new number with a texted code (POST /api/me/phone/send and /check with
// change: true). The server allows changes only within 10 minutes of signing in, so the screen says so up front
// instead of letting someone fill in a form that will be refused. "Sign out everywhere" is POST
// /auth/logout-everywhere.
async function securityScreen(me) {
  const back = me.current.permissions.includes('settings.manage') ? { href: '#/settings', label: 'Settings' } : { href: '#/more', label: 'More' };
  let s;
  try {
    s = await api('GET', '/auth/security');
  } catch (err) {
    return show(header('Security', me, back), nav('more'), el('main', { class: 'main narrow' }, notice(err.message, 'error')));
  }
  const how = { passkey: 'a passkey', text: 'a texted code', email: 'an e-mailed code', authenticator: 'an authenticator app' }[s.signedInWith];
  const panel = el('div', { class: 'form', hidden: true });
  const closePanel = () => { panel.hidden = true; panel.replaceChildren(); };
  const problem = (err) => notice(err.message, 'error');

  // Authenticator app: QR code to scan (or the key to type), then the first 6-digit code confirms it.
  const setUpApp = async (button) => {
    button.disabled = true;
    try {
      const made = await api('POST', '/auth/security/authenticator', {});
      const code = el('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 7, pattern: '[0-9 ]*', required: true });
      const form = el('form', { class: 'form', onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          await api('POST', '/auth/security/authenticator/verify', { code: code.value });
          toast('Authenticator app set up');
          await securityScreen(me);
        });
      } },
      el('b', {}, 'Scan with your authenticator app'),
      el('p', { class: 'meta' }, 'Use Google Authenticator, Microsoft Authenticator, 1Password or similar. Can’t scan? Type this key instead:'),
      el('img', { class: 'sec-qr', src: made.qrCode, alt: 'QR code for your authenticator app', width: 180, height: 180 }),
      el('code', { class: 'sec-key' }, made.secret),
      el('label', {}, 'Code from the app', code),
      el('div', { class: 'actions' }, el('button', { type: 'submit', class: 'primary' }, 'Confirm'), el('button', { type: 'button', onclick: closePanel }, 'Cancel')));
      panel.replaceChildren(form);
      panel.hidden = false;
      code.focus();
    } catch (err) {
      panel.replaceChildren(problem(err));
      panel.hidden = false;
    }
    button.disabled = false;
  };

  const removeApp = async (id) => {
    if (!confirm('Remove this authenticator app? You will sign in with a texted code instead.')) return;
    try {
      await api('DELETE', `/auth/security/authenticator/${encodeURIComponent(id)}`);
      toast('Authenticator app removed');
      await securityScreen(me);
    } catch (err) {
      panel.replaceChildren(problem(err));
      panel.hidden = false;
    }
  };

  // Texted-code number: the new number is proved with a code before it replaces the old one.
  const changeNumber = () => {
    const mobile = el('input', { name: 'mobile', type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: 40, required: true });
    const code = el('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 10, pattern: '[0-9]*' });
    const codeRow = el('label', { hidden: true }, 'Code from the text', code);
    const status = el('div', {});
    const confirmButton = el('button', { type: 'submit', class: 'primary', hidden: true }, 'Confirm');
    const send = el('button', { type: 'button', class: 'primary', onclick: async () => {
      send.disabled = true; status.replaceChildren();
      try {
        const out = await api('POST', '/api/me/phone/send', { mobile: mobile.value, change: true });
        codeRow.hidden = false; confirmButton.hidden = false; send.textContent = 'Text me a new code'; send.classList.remove('primary');
        toast(`Code texted to the number ending in ${out.last}`); code.focus();
      } catch (err) { status.replaceChildren(problem(err)); }
      send.disabled = false;
    } }, 'Text me a code');
    const form = el('form', { class: 'form', onsubmit: (e) => {
      e.preventDefault();
      submitting(form, async () => {
        await api('POST', '/api/me/phone/check', { mobile: mobile.value, code: code.value, change: true });
        toast('Sign-in number changed');
        await securityScreen(me);
      });
    } },
    el('label', {}, 'New mobile number', mobile), send, codeRow, status,
    el('div', { class: 'actions' }, confirmButton, el('button', { type: 'button', onclick: closePanel }, 'Cancel')));
    panel.replaceChildren(form);
    panel.hidden = false;
    mobile.focus();
  };

  const signOutEverywhere = async (button) => {
    if (!confirm('Sign out on every phone and computer, including this one?')) return;
    button.disabled = true;
    try {
      const out = await api('POST', '/auth/logout-everywhere', {});
      localStorage.removeItem(COMPANY_KEY);
      sessionStorage.removeItem(INVITE_KEY);
      sessionStorage.removeItem(SETUP_KEY);
      location.assign(out?.redirect ?? '/');
    } catch (err) {
      button.disabled = false;
      toast(err.message);
    }
  };

  const apps = s.authenticators ?? [];
  const appLine = el('div', { class: 'line sec-line' },
    el('div', { class: 'what' }, el('b', {}, 'Authenticator app'),
      el('span', {}, s.authenticators === null ? 'Could not be checked just now' : apps.length ? `Set up${apps[0].since ? ` ${day(apps[0].since)}` : ''}` : 'Not set up')),
    el('button', { type: 'button', onclick: (e) => setUpApp(e.currentTarget) }, apps.length ? 'Replace' : 'Set up'),
    ...apps.map((a) => iconButton('trash', 'Remove authenticator app', { onclick: () => removeApp(a.id) })));
  const textLine = el('div', { class: 'line sec-line' },
    el('div', { class: 'what' }, el('b', {}, 'Texted codes'),
      el('span', {}, !s.texting ? 'Texting is not switched on for Tectura yet' : s.textNumberEnd ? `Mobile ending in ${s.textNumberEnd}` : 'No number yet')),
    s.texting && el('button', { type: 'button', onclick: changeNumber }, s.textNumberEnd ? 'Change number' : 'Add number'));

  show(
    header('Security', me, back),
    nav('more'),
    el('main', { class: 'main narrow' },
      el('section', { class: 'card form', 'aria-label': 'Two-step sign-in' },
        el('b', {}, 'Two-step sign-in'),
        el('p', { class: 'meta' }, `You signed in this time with ${how}.`),
        !s.recent && el('div', { class: 'notice' }, 'To change these, sign out and back in, then make the change within 10 minutes. ',
          el('button', { type: 'button', class: 'link', onclick: signOut }, 'Sign out now')),
        appLine, textLine, panel),
      el('section', { class: 'card form', 'aria-label': 'Devices' },
        el('b', {}, 'Devices'),
        el('p', { class: 'meta' }, 'Lost a phone or used a shared computer? End every Tectura sign-in at once. You will need to sign in again here too.'),
        el('button', { type: 'button', onclick: (e) => signOutEverywhere(e.currentTarget) }, 'Sign out everywhere'))));
}

function phoneStep(me) {
  const mobile = el('input', { name: 'mobile', type: 'tel', inputmode: 'tel', autocomplete: 'tel', maxlength: 40, required: true, value: me.phoneOnProfile ?? '' });
  const code = el('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 10, pattern: '[0-9]*' });
  const codeRow = el('label', { hidden: true }, 'Code from the text', code);
  const problem = el('div', {});
  const send = el('button', { type: 'button', class: 'primary', onclick: async () => {
    send.disabled = true; problem.replaceChildren();
    try {
      const out = await api('POST', '/api/me/phone/send', { mobile: mobile.value });
      codeRow.hidden = false; confirm.hidden = false; send.textContent = 'Text me a new code'; send.classList.remove('primary');
      toast(`Code texted to the number ending in ${out.last}`); code.focus();
    } catch (err) { problem.replaceChildren(notice(err.message, 'error')); }
    send.disabled = false;
  } }, 'Text me a code');
  const confirm = el('button', { type: 'submit', class: 'primary', hidden: true }, 'Confirm');
  const form = el('form', { class: 'form', onsubmit: (e) => {
    e.preventDefault();
    submitting(form, async () => {
      await api('POST', '/api/me/phone/check', { mobile: mobile.value, code: code.value });
      toast('Phone confirmed');
      await start();
    });
  } },
  el('h1', {}, 'Confirm your mobile'),
  el('p', {}, 'Tectura texts a code to this number each time you sign in. Check it is yours, then confirm it with the code we text you.'),
  el('label', {}, 'Mobile', mobile), send, codeRow, problem, confirm,
  el('button', { type: 'button', class: 'link', onclick: () => { sessionStorage.setItem(PHONE_LATER_KEY, '1'); start(); } }, 'Later'));
  show(header('', null), el('main', { class: 'main narrow' }, el('section', { class: 'card' }, form)));
  mobile.focus();
}

start().catch(() => show(header('', null), el('main', { class: 'main narrow' }, notice('Tectura could not load. Check your connection and refresh the page.', 'error'))));
