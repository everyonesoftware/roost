'use strict';
const el = id => document.getElementById(id);
const view = el('view');
const buildVersion = document.querySelector('meta[name="roost-version"]')?.content || 'Development build';
const wizard = el('wizard');
const authForm = el('auth-form');
const memberForm = el('member-form');
const urlForm = el('url-form');
const urlControls = el('url-controls');
const urlSettings = 'settings/allowed-urls';
const proxySettingsSupported = true;
const setupCode = authForm.elements.setup_code;
let setup = false;
let session = '';
const rememberSignIn = location.protocol === 'https:';
const signOutKey = context => `roost.sign-out-pending.${context}`;
const pendingSignOut = new Set();
const unsavedSignOut = new Set();
const signOutWarning = 'Sign-out could not be confirmed or saved. Retry before closing Roost, or clear Roost’s site data on this browser.';
let profile = null;
let page = 'home';
let tab = 'integrations';
let generation = 0;
let devices = null;
let scenes = null;
let accountListLoaded = false;
let accountLoading = false;
let urlsBusy = false;
let homeLoading = false;
let mutation = null;
let flow = null;

const owner = () => profile?.role === 'owner';
const selectionLimit = 16;
const roomBytes = 80;
const encoder = new TextEncoder();
const roleName = role => role === 'owner' ? 'Owner' : 'Member';
const text = (id, value = '') => { el(id).textContent = value; };
const entities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
const escape = value => String(value).replace(/[&<>"']/g, char => entities[char]);
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const count = (n, label) => `${n} ${label}${n === 1 ? '' : 's'}`;
const message = e => e.message || 'Request failed.';

async function api(path, method = 'GET', body, context = profile?.browser_session) {
  const headers = {};
  if (rememberSignIn) {
    headers['X-Roost-Browser'] = '1';
    if (context) headers['X-Roost-Session-Context'] = context;
  } else if (session) headers.Authorization = 'Bearer ' + session;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch('/api/v1/' + path, {
    method, headers, mode: 'same-origin', credentials: rememberSignIn ? 'same-origin' : 'omit', cache: 'no-store', redirect: 'error',
    ...(body && {body: JSON.stringify(body)}),
    // Keep the document's no-referrer policy without suppressing Origin on writes.
    ...(method !== 'GET' && {referrerPolicy: 'same-origin'}),
  });
  if (response.status === 204) return;
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error || 'Request failed.'), {status: response.status});
  if (!data) throw new Error('The server returned an invalid response.');
  if (!rememberSignIn && ((path === 'auth/setup' && method === 'POST') || path === 'auth/sign-in')) {
    session = response.headers.get('X-Roost-Session') || '';
    if (!session) throw new Error('The server did not issue a session.');
  }
  return data;
}

function saveSignOut(context) {
  pendingSignOut.add(context);
  try { localStorage.setItem(signOutKey(context), '1'); unsavedSignOut.delete(context); }
  catch { unsavedSignOut.add(context); }
}

function signOutError(error) { return unsavedSignOut.size ? signOutWarning : message(error); }

async function revokeBrowserSession(context) {
  try { await api('auth/sign-out', 'POST', {}, context); }
  catch (e) { if (e.status !== 401) throw e; return false; }
  pendingSignOut.delete(context);
  unsavedSignOut.delete(context);
  // A stale marker cannot restore or authorize anything, even if cleanup fails.
  try { localStorage.removeItem(signOutKey(context)); } catch { /* already revoked */ }
  return true;
}

function resetView() {
  memberForm.reset();
  urlForm.reset(); urlControls.disabled = false;
  urlsBusy = false;
  for (const id of ['allowed-urls', 'url-controls', 'retry-urls', 'url-loading']) el(id).hidden = true;
  for (const id of ['fixed-urls', 'saved-urls', 'url-error']) text(id);
  profile = devices = scenes = mutation = null;
  accountListLoaded = accountLoading = homeLoading = false;
  page = 'home'; tab = 'integrations';
  if (wizard.open) closeWizard(false);
  el('shell').hidden = true;
  el('access-area').hidden = false;
  el('access').hidden = el('retry').hidden = true;
  el('member-details').open = false;
  el('account-list').replaceChildren();
  view.replaceChildren();
  document.title = 'Roost';
  for (const id of ['identity', 'role', 'avatar', 'account-error', 'home-error', 'home-status']) text(id);
}

async function refresh(focus = false) {
  const turn = ++generation;
  resetView();
  try {
    let current;
    try { current = await api('auth/session'); }
    catch (e) { if (e.status !== 401) throw e; if (turn === generation) session = ''; }
    if (turn !== generation) return;
    if (current && rememberSignIn) {
      const context = current.browser_session;
      if (!/^[a-f0-9]{64}$/.test(context)) throw new Error('The server did not confirm a browser session.');
      if (pendingSignOut.has(context) || localStorage.getItem(signOutKey(context))) {
        if (unsavedSignOut.has(context)) saveSignOut(context);
        if (!await revokeBrowserSession(context)) {
          throw new Error('Your browser sign-in changed. Retry to check the current session.');
        }
        if (turn !== generation) return;
        current = null;
      }
    }
    if (current) {
      profile = current;
      text('identity', current.username);
      text('avatar', [...current.username][0]?.toUpperCase());
      text('role', roleName(current.role));
      el('access-area').hidden = true;
      el('shell').hidden = false;
      loadHome(focus);
      return;
    }
    const status = await api('auth/setup');
    if (turn !== generation) return;
    setup = status.needs_setup;
    const remoteSetup = setup && status.setup_code_required === true;
    const title = setup ? 'Create owner account' : 'Sign in';
    text('access-title', title); text('access-submit', title);
    text('access-copy', setup ? 'Choose a local username and a password of at least 15 characters.' : 'Use your local Roost account.');
    el('setup-code').hidden = setupCode.disabled = !remoteSetup;
    setupCode.required = remoteSetup;
    if (!remoteSetup) setupCode.value = '';
    authForm.elements.password.autocomplete = setup ? 'new-password' : 'current-password';
    authForm.elements.password.minLength = setup ? 15 : 0;
    el('access').hidden = false;
    if (focus) el('access-title').focus();
  } catch (e) {
    if (turn !== generation) return;
    resetView(); text('error', signOutError(e)); el('retry').hidden = false;
  }
}

function accountRow(account) {
  const row = document.createElement('li');
  row.textContent = `${account.username} · ${roleName(account.role)}`;
  return row;
}

async function loadAccounts() {
  if (!owner() || accountLoading || accountListLoaded) return;
  const turn = generation;
  accountLoading = true;
  el('retry-accounts').hidden = true;
  el('member-details').hidden = true;
  text('account-error');
  try {
    const list = await api('accounts');
    if (turn !== generation) return;
    el('account-list').replaceChildren(...list.map(accountRow));
    accountListLoaded = true;
    el('member-details').hidden = false;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    text('account-error', message(e));
    el('retry-accounts').hidden = false;
  } finally { if (turn === generation) accountLoading = false; }
}

function urlRow(url, removable, overridden = false) {
  const row = document.createElement('li');
  const address = document.createElement('span'); address.textContent = url;
  row.append(address);
  if (overridden) {
    const note = document.createElement('small'); note.textContent = 'Overridden by server configuration';
    address.append(note);
  }
  if (!overridden && url === location.origin) {
    const current = document.createElement('small'); current.textContent = 'In use';
    row.append(current);
  } else if (removable) {
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'soft'; remove.textContent = 'Remove';
    remove.dataset.removeUrl = url;
    remove.setAttribute('aria-label', `Remove ${url}`);
    row.append(remove);
  }
  return row;
}

async function changeUrls(method = 'GET', url) {
  if (!owner() || urlsBusy || el('allowed-urls').hidden) return;
  const turn = generation;
  const focused = document.activeElement;
  const reading = method === 'GET';
  urlsBusy = urlControls.disabled = true;
  el('url-loading').hidden = !reading;
  el('retry-urls').hidden = true;
  text('url-error');
  try {
    const {fixed_urls, managed_urls} = await api(urlSettings, method, reading ? undefined : {url});
    if (turn !== generation) return;
    el('fixed-urls').replaceChildren(...fixed_urls.map(url => urlRow(url, false)));
    const fixedHosts = new Set(fixed_urls.map(url => new URL(url).host));
    el('saved-urls').replaceChildren(...managed_urls.map(url => urlRow(url, true, fixedHosts.has(new URL(url).host))));
    el('saved-urls').hidden = !managed_urls.length;
    urlControls.hidden = false;
    if (method === 'POST') urlForm.reset();
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    text('url-error', message(e));
    el('retry-urls').hidden = !reading;
  } finally {
    if (turn === generation) {
      urlsBusy = urlControls.disabled = false;
      el('url-loading').hidden = true;
      if (!reading && !el('allowed-urls').hidden &&
          (document.activeElement === focused || document.activeElement === document.body)) el('allowed-url').focus();
    }
  }
}
urlForm.addEventListener('submit', event => {
  event.preventDefault();
  changeUrls('POST', urlForm.elements.url.value.trim());
});
el('saved-urls').addEventListener('click', event => {
  const url = event.target.closest('[data-remove-url]')?.dataset.removeUrl;
  if (url) changeUrls('DELETE', url);
});
el('retry-urls').addEventListener('click', () => changeUrls());

async function submit(form, action) {
  const button = form.querySelector('button');
  const inHousehold = form === memberForm;
  const target = inHousehold ? 'account-error' : 'error';
  if (button.disabled || (inHousehold && !owner())) return;
  const turn = generation;
  button.disabled = true;
  text(target);
  const values = {username: form.elements.username.value, password: form.elements.password.value};
  form.elements.password.value = '';
  try { await action(values); }
  catch (e) {
    if (turn !== generation) return;
    if ((inHousehold && e.status === 401) || (form === authForm && setup && e.status === 409)) {
      await refresh(true);
      text('error', message(e));
    } else text(target, message(e));
  } finally { button.disabled = false; }
}

authForm.addEventListener('submit', event => {
  event.preventDefault();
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
memberForm.addEventListener('submit', event => {
  event.preventDefault();
  const turn = generation;
  submit(memberForm, async credentials => {
    const account = await api('accounts', 'POST', credentials);
    if (turn !== generation) return;
    el('account-list').append(accountRow(account));
    memberForm.reset();
    if (!el('household').hidden) el('member-user').focus();
  });
});
el('sign-out').addEventListener('click', async () => {
  const button = el('sign-out');
  if (button.disabled) return;
  button.disabled = true;
  text('home-error'); text('error');
  if (rememberSignIn && profile?.browser_session) {
    const context = profile.browser_session;
    saveSignOut(context);
    ++generation;
    resetView();
    try { await revokeBrowserSession(context); await refresh(true); }
    catch (e) {
      text('error', signOutError(e));
      el('retry').hidden = false;
    }
    finally { button.disabled = false; }
    return;
  }
  try {
    await api('auth/sign-out', 'POST', {});
    session = '';
    memberForm.reset();
    await refresh(true);
  } catch (e) { if (e.status === 401) await refresh(true); else text('home-error', message(e)); }
  finally { button.disabled = false; }
});
el('retry').addEventListener('click', () => { text('error'); refresh(true); });
el('retry-accounts').addEventListener('click', loadAccounts);
window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });

const plan = '<svg class="plan" aria-hidden="true" viewBox="0 0 165 98"><path fill="#354431" d="M10 12h84v74H10z"/><path d="M94 12h61v74H94M94 12v29m0 18v27M94 51h61M50 86v-9m19 9v-9"/><circle cx="43" cy="42" r="4" fill="#d3e5af"/><circle cx="121" cy="69" r="4"/><path d="M36 54h14m65 23h12"/></svg>';
const header = (eyebrow, title, copy, action = '') => `<div class="pagehead"><div><div class="mono">${eyebrow}</div><h1 tabindex="-1">${title}</h1><p>${copy}</p></div>${action}</div>`;
const addButton = () => owner() ? `<button type="button" class="primary" data-open aria-disabled="${!!mutation || homeLoading}">${icon('plus')}Add devices</button>` : '';
const blank = (title, copy, action = '') => `<section class="panel blank"><h2>${title}</h2><p class="muted">${copy}</p>${action}</section>`;
const retryHome = '<button type="button" class="soft" data-retry-home>Retry</button>';
const isReal = device => device.simulated === false;
const roomFor = device => device.room || 'Unassigned';
const kind = device => device.kind === 'plug' ? 'Smart plug' : device.kind === 'switch' ? 'On/off device' : device.kind;
const provider = device => device.provider === 'kasa' ? 'TP-Link Kasa' : device.provider;
const unavailable = '<p class="muted">Could not load devices.</p>';

async function loadHome(focus = false) {
  if (homeLoading || !profile || mutation || wizard.open) return;
  const turn = generation;
  homeLoading = true;
  render(focus);
  const results = await Promise.allSettled([api('devices'), api('scenes')]);
  if (turn !== generation) return;
  homeLoading = false;
  if (results.some(result => result.reason?.status === 401)) return refresh(true);
  if (Array.isArray(results[0].value)) devices = results[0].value.filter(isReal);
  if (Array.isArray(results[1].value)) scenes = results[1].value;
  render();
}

function reportedState(device) {
  const seen = new Date(device.last_seen_at);
  const reported = Number.isNaN(seen.valueOf()) ? 'Last reported state' : `Last reported ${seen.toLocaleString()}`;
  return device.reachable === false ? `Not confirmed · ${reported}` : reported;
}

let readingStatus = false;
let controlRevision = 0;
const mayReadStatus = () => profile && !document.hidden && !mutation && !homeLoading && !wizard.open && ['home', 'devices'].includes(page) && devices?.some(device => device.provider === 'kasa');
async function readStatus() {
  if (readingStatus || !mayReadStatus()) return;
  const turn = generation, before = devices, revision = controlRevision;
  readingStatus = true;
  try {
    const rows = await api('devices');
    if (turn !== generation || devices !== before || revision !== controlRevision || !mayReadStatus() || !Array.isArray(rows)) return;
    const latest = rows.filter(isReal);
    devices = latest;
    if (latest.length !== before.length || latest.some((next, i) => {
      const prev = before[i];
      return ['id', 'on', 'reachable', 'room', 'name', 'kind', 'provider', 'model', 'outlet'].some(key => prev[key] !== next[key]);
    })) render();
    else {
      const byId = new Map(latest.map(device => [device.id, device]));
      for (const node of view.querySelectorAll('[data-reported]')) {
        const device = byId.get(node.dataset.reported);
        if (!device) continue;
        const reported = reportedState(device);
        if (node.textContent !== reported) node.textContent = reported;
      }
    }
  } catch (error) {
    if (error.status === 401 && turn === generation && revision === controlRevision && mayReadStatus()) refresh(true);
  } finally { readingStatus = false; }
}
setInterval(readStatus, 5000);
document.addEventListener('visibilitychange', readStatus);

function deviceRow(device) {
  const sub = [device.outlet ? `Outlet ${device.outlet}` : kind(device), provider(device), device.model].filter(Boolean).join(' · ');
  const disabled = !!mutation || homeLoading;
  const refreshButton = device.provider === 'kasa' ? `<button type="button" class="ghost icon" data-refresh-device="${escape(device.id)}" aria-label="Refresh ${escape(device.name)}" title="Refresh device state" aria-disabled="${disabled}">${icon('refresh')}</button>` : '';
  const powerButton = typeof device.on === 'boolean' ? `<button type="button" class="power" data-power="${escape(device.id)}" aria-label="Power for ${escape(device.name)} (last reported)" aria-pressed="${device.on}" aria-disabled="${disabled || device.reachable === false}">${icon('power')}${device.on ? 'On' : 'Off'}</button>` : '';
  return `<div class="item"><span class="symbol">${icon(device.outlet || device.kind === 'plug' ? 'plug' : 'switch')}</span><div class="itemtext"><strong>${escape(device.name)}</strong><small>${escape(sub)}</small><small data-reported="${escape(device.id)}">${escape(reportedState(device))}</small></div><div class="device-actions">${refreshButton}${powerButton}</div></div>`;
}

function roomGroups() {
  const groups = new Map();
  for (const device of devices ?? []) {
    const room = roomFor(device);
    if (!groups.has(room)) groups.set(room, []);
    groups.get(room).push(device);
  }
  return groups;
}
function roomsMarkup(groups) {
  return [...groups].map(([name, group]) => `<section class="panel room"><div class="roomhead"><h3>${icon('home')}${escape(name)}</h3><small>${count(group.length, 'device')}</small></div>${group.map(deviceRow).join('')}</section>`).join('');
}
function savedScenes() {
  if (!scenes) return homeLoading ? '<p class="muted">Loading scenes…</p>' : '<p class="muted">Could not load scenes.</p>' + retryHome;
  const rows = scenes.map(scene => `<li>${icon('scene')}<span>${escape(scene.name)}</span></li>`).join('');
  return rows ? `<ul class="scene-list">${rows}</ul><p class="muted">Scenes can’t control physical devices yet.</p>` : '<p class="muted">No saved scenes yet. Creating scenes isn’t available here yet.</p>';
}
function connections() {
  if (!devices) return homeLoading ? '<p class="muted">Loading connections…</p>' : unavailable + retryHome;
  const connected = devices.filter(device => device.provider === 'kasa').length;
  return `<p><strong>TP-Link Kasa</strong></p><small>Local network · ${count(connected, 'connected device')}</small>`;
}
function render(focus = false) {
  if (!profile) return;
  const previous = document.activeElement;
  const keys = ['power', 'refreshDevice', 'tab', 'open', 'retryHome', 'connect'];
  const active = view.contains(previous) && keys.find(key => Object.hasOwn(previous.dataset, key));
  const activeValue = active && previous.dataset[active];
  const headingFocused = view.querySelector('h1') === previous;
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const household = page === 'settings' && tab === 'household';
  const access = page === 'settings' && tab === 'access' && owner() && proxySettingsSupported;
  const enteringAccess = access && el('allowed-urls').hidden;
  el('household').hidden = !household;
  el('allowed-urls').hidden = !access;
  el('manage').hidden = !owner();
  el('member-info').hidden = owner();
  let roomContent;
  if (!devices) roomContent = homeLoading ? blank('Loading devices…', 'Reading the household’s saved devices.') : blank('Could not load devices', 'Try reading your device list again.', retryHome);
  else if (!devices.length) roomContent = blank(page === 'home' && owner() ? 'Add your first device' : 'No devices yet', owner() ? 'Connect devices already set up in the manufacturer’s app.' : 'Ask the household owner to add compatible devices.', addButton());
  else {
    const groups = roomGroups();
    roomContent = `<div class="sectionhead"><h2>Rooms</h2></div>${roomsMarkup(groups)}`;
    if (page === 'home') {
      const on = devices.filter(device => device.on === true).length;
      const assigned = [...groups.keys()].filter(room => room !== 'Unassigned').length;
      const summary = on ? `${count(on, 'device')} on` : devices.every(device => device.on === false) ? 'Everything is off' : 'No devices reported on';
      roomContent = `<section class="panel summary"><div><div class="mono">At a glance · Last reported</div><h2>${summary}</h2><p class="muted">${count(devices.length, 'device')} · ${count(assigned, 'room')}</p></div>${plan}</section>${roomContent}`;
    }
  }
  if (page === 'home') view.innerHTML = header('Household overview', 'Home', 'See what’s on and control devices by room.', devices?.length ? addButton() : '') +
    `<div class="cols"><div>${roomContent}</div><aside class="right"><section class="panel"><div class="sidehead"><h2>Scenes</h2></div><div class="sidebody">${savedScenes()}</div></section><section class="panel"><div class="sidehead"><h2>Connections</h2></div><div class="sidebody">${connections()}<div><button type="button" class="link" data-connect>Manage integrations →</button></div></div></section></aside></div>`;
  else if (page === 'devices') view.innerHTML = header('Household', 'Devices', 'All connected devices in your home, grouped by room.', devices?.length ? addButton() : '') + `<div class="narrow">${roomContent}</div>`;
  else if (page === 'scenes') view.innerHTML = header('Household', 'Scenes', 'View the household’s saved scenes.') + `<section class="panel settingsbody narrow"><h2>Saved scenes</h2>${savedScenes()}</section>`;
  else view.innerHTML = header(owner() ? 'Owner workspace' : 'Household', 'Settings', 'Manage connections and household access.') +
    `<div class="narrow">
      <section class="panel version-panel" aria-labelledby="current-version"><h2 id="current-version">Current version</h2><span class="muted">${escape(buildVersion)}</span></section>
      <div class="settings-tabs" role="group" aria-label="Settings sections">${Object.entries({integrations:'Integrations', household:'Household', ...(owner() && proxySettingsSupported && {access:'Access'})}).map(([name, label]) => `<button type="button" class="ghost" data-tab="${name}" aria-pressed="${tab === name}">${label}</button>`).join('')}</div>${tab === 'integrations' ? `<section class="panel"><div class="sidehead"><h2>Integrations</h2>${addButton()}</div><div class="settingsbody">${connections()}<p class="muted">Compatible legacy Kasa plugs and switches only.</p></div></section>` : ''}
    </div>`;
  document.title = `${view.querySelector('h1').textContent} · Roost`;
  if (household) loadAccounts();
  if (enteringAccess) changeUrls();
  if (focus) {
    view.querySelector('h1').focus();
    window.scrollTo(0, 0);
  } else if (headingFocused) {
    view.querySelector('h1').focus({preventScroll:true});
  } else if (active && !wizard.open) {
    const equivalent = [...view.querySelectorAll('button')].find(button => button.dataset[active] === activeValue);
    (equivalent || view.querySelector('h1')).focus();
  }
}

function upsertDevices(updated) {
  const byId = new Map((devices ?? []).map(device => [device.id, device]));
  for (const device of updated.filter(isReal)) byId.set(device.id, device);
  devices = [...byId.values()];
}

async function control(button, check = false) {
  if (mutation || homeLoading || !devices) return;
  const target = devices.find(device => device.id === (check ? button.dataset.refreshDevice : button.dataset.power));
  if (!target || (!check && target.reachable === false)) return;
  const id = encodeURIComponent(target.id);
  const turn = generation;
  controlRevision++;
  mutation = target;
  text('home-error'); text('home-status', `Contacting ${target.name}…`);
  render();
  try {
    const data = check ? await api(`devices/${id}/refresh`, 'POST') : await api(`devices/${id}`, 'PATCH', {on: !target.on});
    if (turn !== generation) return;
    if (!isReal(data) || data.id !== target.id || typeof data.on !== 'boolean') throw new Error('The server could not confirm the device state. Try refreshing it.');
    upsertDevices([data]);
    text('home-status', `${target.name}: ${data.on ? 'On' : 'Off'}.`);
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    text('home-status'); text('home-error', `${target.name}: ${message(e)}`);
  } finally {
    if (turn === generation) { mutation = null; render(); }
  }
}

const back = '<button type="button" class="soft" data-back>Back</button>';
const scan = '<button type="button" class="primary" data-scan="normal">Scan local network</button>';
const kasaPath = 'integrations/kasa/';
function closeWizard(restore = true) {
  const launch = flow?.launch;
  flow = null;
  if (wizard.open) wizard.close();
  if (restore) {
    if (launch?.isConnected) launch.focus();
    else (view.querySelector('[data-open]') || view.querySelector('h1'))?.focus();
  }
}
function openWizard(launch) {
  if (!owner() || wizard.open || mutation || homeLoading) return;
  flow = {stage:'source', launch, found:[], selected:new Set(), rooms:new Map(), address:'', request:null, message:''};
  renderWizard();
  wizard.showModal();
  el('wizard-title').focus();
}
function renderWizard(focus = false) {
  const {stage, found, selected, rooms, address, message} = flow;
  const step = stage === 'source' ? 0 : ['review', 'importing', 'stale'].includes(stage) ? 2 : 1;
  const titles = ['Add devices', 'Find Kasa devices', 'Review devices'];
  text('wizard-title', titles[step]);
  el('steps').innerHTML = ['Source', 'Find &amp; select', 'Review'].map((name, index) => `<li class="step${index < step ? ' done' : ''}"${index === step ? ' aria-current="step"' : ''}>${index + 1}. ${name}</li>`).join('');
  const body = el('flow');
  const foot = el('foot');
  wizard.querySelector('[data-close]').setAttribute('aria-disabled', String(stage === 'importing'));
  wizard.setAttribute('closedby', stage === 'importing' ? 'none' : 'closerequest');
  text('wizard-error', message);
  if (stage === 'source') {
    body.innerHTML = `<h3>How do you want to add devices?</h3><p class="muted">Choose a connection. You can review devices before adding them.</p><button type="button" class="choice" data-kasa><span class="symbol">${icon('plug')}</span><span><strong>TP-Link Kasa</strong><small>Find devices on your local network</small></span><span class="chev">${icon('arrow')}</span></button>`;
    foot.innerHTML = '<button type="button" class="soft" data-close>Cancel</button>';
  } else if (stage === 'prepare') {
    body.innerHTML = `<h3>Find devices already set up in Kasa</h3><p class="muted">Set up new hardware in the Kasa app first. Keep devices powered on and reachable from the Roost server’s local network.</p><p class="info">This first version supports legacy Kasa plugs and switches only. No TP-Link account credentials are needed.</p><details class="options"${address ? ' open' : ''}><summary>Can’t use discovery? Enter an IP address</summary><div class="entry"><label for="address">Device IP address<input id="address" value="${escape(address)}" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="15" placeholder="192.168.1.24"></label><button type="button" class="soft" data-scan="manual">Check address</button></div></details>`;
    foot.innerHTML = back + scan;
  } else if (stage === 'scanning') {
    body.innerHTML = '<h3 role="status">Checking the local network…</h3><p class="muted">Nothing will be added until you confirm.</p>';
    foot.innerHTML = back;
  } else if (stage === 'empty') {
    body.innerHTML = '<h3>No compatible devices found</h3><p class="muted">Check that your devices are powered on and reachable from the Roost server. You can also go back and enter a known IP address.</p>';
    foot.innerHTML = back + scan;
  } else if (stage === 'results') {
    const grouped = new Map();
    for (const device of found) {
      const key = device.group_id || device.id;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(device);
    }
    const row = device => `<div class="result"><label><input type="checkbox" data-select="${escape(device.id)}"${selected.has(device.id) ? ' checked' : ''}${device.added ? ' disabled' : ''}><span><strong>${escape(device.name)}</strong><small>${escape([device.outlet ? `Outlet ${device.outlet}` : kind(device), !device.outlet && device.model, device.outlet && typeof device.on === 'boolean' && (device.on ? 'On' : 'Off'), device.added && 'Already added'].filter(Boolean).join(' · '))}</small></span></label></div>`;
    const results = [...grouped.values()].map(group => group[0].group_id ? `<section class="outlet-group" aria-label="Kasa Outdoor Plug"><div class="outlet-head"><span class="symbol">${icon('plug')}</span><span><strong>Kasa Outdoor Plug</strong><small>${escape(group[0].model)} · ${count(group.length, 'outlet')}</small></span></div>${group.map(row).join('')}</section>` : group.map(row).join(''));
    body.innerHTML = found.some(device => device.outlet) ? `<h3>Choose devices and outlets</h3><p class="muted">Choose up to ${selectionLimit}. You can add either outlet or both.</p>${results.join('')}` : `<h3>${count(found.length, 'device')} found</h3><p class="muted">Choose up to ${selectionLimit} devices. Unselected devices stay in Kasa.</p>${results.join('')}`;
    foot.innerHTML = back + '<button type="button" class="primary" data-review></button>';
    updateSelection();
  } else if (stage === 'stale') {
    body.innerHTML = '<h3>Find devices again</h3><p class="muted">The discovery results expired or a device was already added. Scan again before importing.</p>';
    foot.innerHTML = back;
  } else {
    const picked = found.filter(device => selected.has(device.id));
    const busy = stage === 'importing';
    const locations = [...new Set([...(devices ?? []).map(device => device.room).filter(Boolean), 'Living room', 'Hallway', 'Office', 'Kitchen', 'Entry'])];
    body.innerHTML = `<h3>${count(picked.length, 'device')} selected</h3><p class="muted">Choose where each device should appear in Roost. Leave the room blank for Unassigned.</p>${picked.map(device => `<div class="result"><div><strong>${escape(device.name)}</strong><small>${escape([device.outlet ? `Outlet ${device.outlet}` : kind(device), device.model].filter(Boolean).join(' · '))}</small></div><input data-room="${escape(device.id)}" aria-label="Room for ${escape(device.name)}" list="rooms" placeholder="Unassigned" autocomplete="off" maxlength="${roomBytes}" value="${escape(rooms.get(device.id) || '')}"${busy ? ' disabled' : ''}></div>`).join('')}<datalist id="rooms">${locations.map(room => `<option value="${escape(room)}"></option>`).join('')}</datalist><p class="info">Only the selected devices will appear in Roost. This doesn’t change anything in the Kasa app.</p>`;
    foot.innerHTML = busy ? '<p role="status">Adding devices…</p>' : back + `<button type="button" class="primary" data-import>Add ${count(picked.length, 'device')}</button>`;
  }
  if (focus) el('wizard-title').focus();
}
function wizardStage(stage, message = '') {
  flow.stage = stage;
  flow.message = message;
  renderWizard(true);
}
function updateSelection() {
  const button = wizard.querySelector('[data-review]');
  button.disabled = !flow.selected.size;
  button.textContent = flow.selected.size ? `Review ${flow.selected.size} selected` : 'Review selection';
}
async function discover(manual) {
  if (!owner() || !flow || !['prepare', 'empty'].includes(flow.stage)) return;
  const address = flow.address.trim();
  if (manual && (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || address.split('.').some(part => +part > 255))) {
    text('wizard-error', 'Enter a valid IPv4 address for the device.');
    el('address').focus();
    return;
  }
  const request = flow.request = {};
  wizardStage('scanning');
  try {
    const result = await api(kasaPath + 'discover', 'POST', manual ? {address} : {});
    if (flow?.request !== request) return;
    if (typeof result.scan_id !== 'string' || !Array.isArray(result.devices)) throw new Error('The server returned invalid discovery results.');
    flow.scanId = result.scan_id;
    flow.found = result.devices;
    flow.selected.clear();
    flow.rooms.clear();
    wizardStage(flow.found.length ? 'results' : 'empty');
  } catch (e) {
    if (flow?.request !== request) return;
    if (e.status === 401) return refresh(true);
    wizardStage('prepare', message(e));
  }
}
async function importSelected() {
  if (!owner() || flow?.stage !== 'review' || !flow.selected.size) return;
  const picked = flow.found.filter(device => flow.selected.has(device.id) && !device.added);
  const payload = {scan_id: flow.scanId, devices: picked.map(device => ({id:device.id, room:flow.rooms.get(device.id)?.trim() || 'Unassigned'}))};
  const invalidRoom = payload.devices.find(({room}) => encoder.encode(room).length > roomBytes || /[\x00-\x1f\x7f]/.test(room));
  if (invalidRoom) {
    text('wizard-error', `Use a shorter room name, without control characters (${roomBytes} UTF-8 bytes maximum).`);
    [...wizard.querySelectorAll('[data-room]')].find(input => input.dataset.room === invalidRoom.id)?.focus();
    return;
  }
  const request = flow.request = {};
  wizardStage('importing');
  try {
    const result = await api(kasaPath + 'import', 'POST', payload);
    if (flow?.request !== request) return;
    upsertDevices(result.devices);
    closeWizard(false);
    openPage('devices');
    text('home-status', `Added ${count(result.devices.length, 'device')}.`);
  } catch (e) {
    if (flow?.request !== request) return;
    if (e.status === 401) return refresh(true);
    wizardStage(e.status === 409 ? 'stale' : 'review', message(e));
  }
}
function openPage(next) {
  page = next;
  text('home-status'); text('home-error');
  render(true);
}

wizard.addEventListener('cancel', event => {
  event.preventDefault();
  if (flow?.stage !== 'importing') closeWizard();
});
wizard.addEventListener('close', () => {
  if (!wizard.open && flow && flow.stage !== 'importing') closeWizard();
});
wizard.addEventListener('change', ({target}) => {
  if (!target.hasAttribute('data-select')) return;
  if (target.checked && flow.selected.size >= selectionLimit) {
    target.checked = false;
    text('wizard-error', `Select up to ${selectionLimit} devices at a time.`);
    return;
  }
  text('wizard-error');
  if (target.checked) flow.selected.add(target.dataset.select);
  else flow.selected.delete(target.dataset.select);
  updateSelection();
});
wizard.addEventListener('input', ({target}) => {
  if (target.id === 'address') flow.address = target.value;
  if (target.hasAttribute('data-room')) flow.rooms.set(target.dataset.room, target.value);
});
wizard.addEventListener('keydown', event => {
  if (event.key === 'Escape' && flow?.stage === 'importing') event.preventDefault();
  if (event.key === 'Enter' && event.target.id === 'address') { event.preventDefault(); discover(true); }
});
document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
  const {dataset} = button;
  const has = key => Object.hasOwn(dataset, key);
  if (has('page')) openPage(dataset.page);
  else if (has('connect')) { tab = 'integrations'; openPage('settings'); }
  else if (has('tab')) { tab = dataset.tab; render(); }
  else if (has('retryHome')) loadHome();
  else if (has('power')) control(button);
  else if (has('refreshDevice')) control(button, true);
  else if (has('open')) openWizard(button);
  else if (has('close')) closeWizard();
  else if (has('kasa')) wizardStage('prepare');
  else if (has('scan')) discover(dataset.scan === 'manual');
  else if (has('back')) {
    flow.request = null;
    wizardStage(flow.stage === 'prepare' ? 'source' : flow.stage === 'review' ? 'results' : 'prepare');
  } else if (has('review')) wizardStage('review');
  else if (has('import')) importSelected();
});
refresh();
