'use strict';
const el = id => document.getElementById(id);
const authForm = el('auth-form');
const memberForm = el('member-form');
const setupCode = authForm.elements.setup_code;
let setup = false;
let session = '';
async function api(path, method = 'GET', body) {
  const headers = {};
  if (session) headers.Authorization = 'Bearer ' + session;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/v1/' + path, {
    method, headers, mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error',
    ...(body && { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed.'), {status: response.status});
  if ((path === 'auth/setup' && method === 'POST') || path === 'auth/sign-in') {
    session = response.headers.get('X-Roost-Session') || '';
    if (!session) throw new Error('The server did not issue a session.');
  }
  return data;
}
function error(message) { el('error').textContent = message; }
function resetView() {
  for (const id of ['retry', 'access', 'profile', 'manage']) el(id).hidden = true;
  el('identity').textContent = '';
  el('account-list').replaceChildren();
}
async function accounts() {
  const list = await api('accounts');
  el('account-list').replaceChildren(...list.map(account => {
    const row = document.createElement('li');
    row.textContent = account.username + (account.role === 'owner' ? ' · Owner' : ' · Member');
    return row;
  }));
}
async function refresh(focus = false) {
  resetView();
  try {
    let profile;
    try { profile = await api('auth/session'); }
    catch (e) { if (e.status !== 401) throw e; session = ''; }
    if (profile) {
      el('identity').textContent = profile.username + (profile.role === 'owner' ? ' · Owner' : ' · Member');
      if (profile.role === 'owner') { await accounts(); el('manage').hidden = false; }
      el('profile').hidden = false;
      if (focus) el('profile-title').focus();
      return;
    }
    const status = await api('auth/setup');
    setup = status.needs_setup;
    const remoteSetup = setup && status.setup_code_required === true;
    const title = setup ? 'Create owner account' : 'Sign in';
    el('access-title').textContent = el('access-submit').textContent = title;
    el('access-copy').textContent = setup ? 'Choose a local username and a password of at least 15 characters.' : 'Use your local Roost account.';
    el('setup-code').hidden = setupCode.disabled = !remoteSetup;
    setupCode.required = remoteSetup;
    if (!remoteSetup) setupCode.value = '';
    authForm.elements.password.autocomplete = setup ? 'new-password' : 'current-password';
    authForm.elements.password.minLength = setup ? 15 : 0;
    el('access').hidden = false;
    if (focus) el('access-title').focus();
  } catch (e) { resetView(); error(e.message); el('retry').hidden = false; }
}
async function submit(form, action) {
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  error('');
  const values = {username: form.elements.username.value, password: form.elements.password.value};
  form.elements.password.value = '';
  try { await action(values); }
  catch (e) {
    if ((form === memberForm && e.status === 401) || (form === authForm && setup && e.status === 409)) await refresh(true);
    error(e.message);
  } finally { button.disabled = false; }
}
authForm.addEventListener('submit', e => {
  e.preventDefault();
  submit(authForm, async credentials => {
    if (setup && !setupCode.disabled) {
      credentials.setup_code = setupCode.value.trim();
      setupCode.value = '';
    }
    await api(setup ? 'auth/setup' : 'auth/sign-in', 'POST', credentials);
    authForm.reset();
    await refresh(true);
  });
});
memberForm.addEventListener('submit', e => {
  e.preventDefault();
  submit(memberForm, async credentials => {
    const account = await api('accounts', 'POST', credentials);
    const row = document.createElement('li');
    row.textContent = account.username + ' · Member';
    el('account-list').append(row);
    memberForm.reset();
    el('member-user').focus();
  });
});
el('sign-out').addEventListener('click', async () => {
  const button = el('sign-out');
  if (button.disabled) return;
  button.disabled = true;
  error('');
  try { await api('auth/sign-out', 'POST', {}); session = ''; memberForm.reset(); await refresh(true); }
  catch (e) { if (e.status === 401) await refresh(true); else error(e.message); }
  finally { button.disabled = false; }
});
el('retry').addEventListener('click', () => { error(''); refresh(true); });
window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
refresh();
