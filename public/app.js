// public/app.js
// All GroundUp screens so far, drawn in the browser from the API:
//   signed out            -> Welcome: Sign in / Create account (links to
//                            /auth/login and /auth/signup)
//   signed in, no company -> Set up, step 1: company details (POST /api/signup)
//   just created company  -> Set up, step 2: invite your team, or Skip
//                            (POST /api/invitations)
//   invitation link       -> /invite?token=...  (POST /api/invitations/accept)
//   signed in             -> Team: members, and for owners the invite form
//                            (GET /api/me, /api/members, /api/invitations;
//                            POST/DELETE /api/invitations)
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
// localStorage: '1' when this device chose "Keep me signed in" on the welcome screen.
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
  return el('span', { class: 'brand' }, el('img', { src: '/logo-dark.svg', alt: '', width: 28, height: 28 }), 'GroundUp');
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
          'Keep me signed in on this device for 30 days',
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
function companyStep(me, message) {
  const name = field('Company name', { name: 'companyName', required: true, maxlength: 120, autocomplete: 'organization' });
  const trade = field('Type of work', { name: 'trade', maxlength: 60, list: 'trade-list', autocomplete: 'off' }, 'optional');
  const phone = field('Phone', { name: 'phone', type: 'tel', maxlength: 30, autocomplete: 'tel', inputmode: 'tel' }, 'optional');
  const address = field('Street address', { name: 'addressLine', maxlength: 120, autocomplete: 'street-address' }, 'optional');
  const city = field('City', { name: 'city', maxlength: 80, autocomplete: 'address-level2' });
  const region = field('State', { name: 'region', maxlength: 40, autocomplete: 'address-level1' });
  const postal = field('ZIP', { name: 'postalCode', maxlength: 12, autocomplete: 'postal-code', inputmode: 'numeric' });
  const license = field('Contractor license number', { name: 'licenseNumber', maxlength: 40, autocomplete: 'off' }, 'optional');

  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const result = await api('POST', '/api/signup', {
            companyName: name.input.value,
            trade: trade.input.value,
            phone: phone.input.value,
            addressLine: address.input.value,
            city: city.input.value,
            region: region.input.value,
            postalCode: postal.input.value,
            licenseNumber: license.input.value,
          });
          localStorage.setItem(COMPANY_KEY, result.company.id);
          sessionStorage.setItem(SETUP_KEY, result.company.id);
          await start();
        });
      },
    },
    name.node,
    trade.node,
    el('datalist', { id: 'trade-list' }, TRADE_SUGGESTIONS.map((t) => el('option', { value: t }))),
    phone.node,
    address.node,
    el('div', { class: 'grid-3' }, city.node, region.node, postal.node),
    license.node,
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
  name.input.focus();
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
    return teamScreen(me, notice(message));
  };
  const skip = el('button', { type: 'button', class: 'quiet small', onclick: () => finish(`${me.current.companyName} is set up. You can invite people any time from this page.`) }, 'Skip');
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

  if (sessionStorage.getItem(SETUP_KEY) === me.current.companyId && me.current.permissions.includes('members.manage')) {
    return inviteStep(me);
  }
  sessionStorage.removeItem(SETUP_KEY);
  return teamScreen(me, message);
}

start().catch(() => show(header('', null), el('main', { class: 'main narrow' }, notice('GroundUp could not load. Check your connection and refresh the page.', 'error'))));
