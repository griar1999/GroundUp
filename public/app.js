// public/app.js
// All GroundUp screens so far, drawn in the browser from the API:
//   signed out            -> Sign in / Create account (links to /auth/login, /auth/signup)
//   signed in, no company -> Create your company (POST /api/signup)
//   invitation link       -> /invite?token=...  (POST /api/invitations/accept)
//   signed in             -> Team: who you are, members, and for owners the
//                            invite form (GET /api/me, /api/members,
//                            /api/invitations; POST/DELETE /api/invitations)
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

const ROLE_LABELS = { owner: 'Owner', office: 'Office', pm: 'Project manager', crew: 'Crew' };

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
  // Only ever our own address or the login provider's sign-out address, both
  // chosen by our server.
  location.assign(data?.redirect ?? '/');
}

function header(pageName, me) {
  const many = me && me.memberships.length > 1;
  return el(
    'header',
    { class: 'header' },
    el('span', { class: 'brand' }, 'GroundUp'),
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

// --- Signed out --------------------------------------------------------------

function signedOutScreen(hasInvite) {
  show(
    header('', null),
    el(
      'main',
      { class: 'main narrow' },
      el(
        'section',
        { class: 'card' },
        el('h2', {}, hasInvite ? 'You have been invited to GroundUp' : 'Welcome to GroundUp'),
        el(
          'p',
          { class: 'meta' },
          hasInvite
            ? 'Sign in, or create your account with the email address the invitation was sent to.'
            : 'Projects, schedules and job costs in one place.',
        ),
        el(
          'div',
          { class: 'actions' },
          el('a', { class: 'button primary', href: '/auth/login' }, 'Sign in'),
          el('a', { class: 'button', href: '/auth/signup' }, 'Create account'),
        ),
        el('p', { class: 'meta' }, 'Every account uses two-factor sign-in: a passkey, or a password plus an authenticator app.'),
      ),
    ),
  );
}

// --- Signed in, no company yet ---------------------------------------------

function createCompanyScreen(me, message) {
  const input = el('input', { name: 'companyName', required: true, maxlength: 120, autocomplete: 'organization' });
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: (e) => {
        e.preventDefault();
        submitting(form, async () => {
          const result = await api('POST', '/api/signup', { companyName: input.value });
          localStorage.setItem(COMPANY_KEY, result.company.id);
          await start();
        });
      },
    },
    el('label', {}, 'Company name', input),
    el('button', { type: 'submit', class: 'primary' }, 'Create company'),
  );
  show(
    header('Set up', me),
    el(
      'main',
      { class: 'main narrow' },
      message,
      el(
        'section',
        { class: 'card' },
        el('h2', {}, 'Create your company'),
        el('p', { class: 'meta' }, `Signed in as ${me.signedInAs.email}. You will be the owner and can invite your team next.`),
        form,
        el('p', { class: 'meta' }, 'Joining a company that already uses GroundUp? Open the invitation link you were sent instead.'),
      ),
    ),
  );
  input.focus();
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

function inviteSection(reload, invitations, createdLink) {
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
          await reload(`${location.origin}/invite?token=${created.token}`);
        });
      },
    },
    el('label', {}, 'Email', email),
    el('label', {}, 'Role', role),
    el('button', { type: 'submit', class: 'primary' }, 'Invite'),
  );

  const linkInput = createdLink && el('input', { class: 'link-box', readonly: true, value: createdLink, 'aria-label': 'Invitation link', onfocus: (e) => e.target.select() });
  const copied = el('span', { class: 'meta', role: 'status' });
  return el(
    'section',
    { class: 'card' },
    el('h2', {}, 'Invite someone'),
    form,
    createdLink &&
      el(
        'div',
        { class: 'form' },
        // The link is shown once: only a scrambled copy is stored, so it
        // cannot be shown again later.
        notice('Send this link to the person you invited. It works once, only for that email address, for 7 days. It will not be shown again.'),
        linkInput,
        el(
          'div',
          { class: 'row' },
          el(
            'button',
            {
              type: 'button',
              onclick: async () => {
                try {
                  await navigator.clipboard.writeText(createdLink);
                  copied.textContent = 'Copied';
                } catch {
                  linkInput.focus();
                  copied.textContent = 'Press and hold the link to copy it.';
                }
              },
            },
            'Copy link',
          ),
          copied,
        ),
      ),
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

async function teamScreen(me, message, createdLink) {
  const canManage = me.current.permissions.includes('members.manage');
  const [members, invitations] = await Promise.all([
    api('GET', '/api/members'),
    canManage ? api('GET', '/api/invitations') : [],
  ]);
  const reload = (link) => teamScreen(me, null, link);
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
      canManage && inviteSection(reload, invitations, createdLink),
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
    if (err.status === 401) return signedOutScreen(Boolean(sessionStorage.getItem(INVITE_KEY)));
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

  if (me.memberships.length === 0) return createCompanyScreen(me, message);

  if (!me.current) {
    // Several companies and no valid choice stored: start with the first.
    localStorage.setItem(COMPANY_KEY, me.memberships[0].companyId);
    me = await api('GET', '/api/me');
  }
  // Keep the stored choice in step with what the server actually used, so a
  // stale id (for example after being removed from a company) is not sent on.
  localStorage.setItem(COMPANY_KEY, me.current.companyId);
  return teamScreen(me, message);
}

start().catch(() => show(header('', null), el('main', { class: 'main narrow' }, notice('GroundUp could not load. Check your connection and refresh the page.', 'error'))));
