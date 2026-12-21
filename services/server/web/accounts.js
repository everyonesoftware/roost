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
const provider = device => sources.find(source => source.id === device.provider)?.name ?? device.provider;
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
  const refreshButton = sources.some(source => source.id === device.provider) ? `<button type="button" class="ghost icon" data-refresh-device="${escape(device.id)}" aria-label="Refresh ${escape(device.name)}" title="Refresh device state" aria-disabled="${disabled}">${icon('refresh')}</button>` : '';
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
  const cloud = devices.filter(device => device.provider === 'smartthings').length;
  return `<p><strong>TP-Link Kasa</strong></p><small>Local network · ${count(connected, 'connected device')}</small>${cloud ? `<p><strong>Samsung SmartThings</strong></p><small>Cloud · ${count(cloud, 'added device')}</small>` : ''}`;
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
      <div class="settings-tabs" role="group" aria-label="Settings sections">${Object.entries({integrations:'Integrations', household:'Household', ...(owner() && proxySettingsSupported && {access:'Access'})}).map(([name, label]) => `<button type="button" class="ghost" data-tab="${name}" aria-pressed="${tab === name}">${label}</button>`).join('')}</div>${tab === 'integrations' ? `<section class="panel"><div class="sidehead"><h2>Integrations</h2>${addButton()}</div><div class="settingsbody">${connections()}${owner() ? '<p class="muted">To connect or disconnect Samsung SmartThings, choose it in Add devices.</p>' : ''}</div></section>` : ''}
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

const sources = [
  {id:'kasa', name:'TP-Link Kasa', note:'Scans the local network', pending:'Checking the local network…'},
  {id:'smartthings', name:'Samsung SmartThings', note:'Lists devices from your SmartThings account', pending:'Checking SmartThings…'},
];
const [kasa, smartthings] = sources;
const sourceFor = key => key === 'direct' ? kasa : sources.find(source => source.id === key);
const integrationPath = source => `integrations/${source.id}/`;
const scanQueues = new Map();
const back = '<button type="button" class="soft" data-back>Back</button>';
const add = '<button type="button" class="primary" data-import disabled>Add devices</button>';
const kasaInfo = '<p class="info">Roost supports compatible legacy Kasa plugs and switches already set up in the Kasa app. No TP-Link account credentials are needed.</p>';
const tokenOrigin = location.protocol === 'https:' || (location.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(location.hostname));
const connectionPath = integrationPath(smartthings) + 'connection';
const flowLocked = () => flow?.busy || flow?.changingConnection;
const tokenHelp = '<p id="smartthings-token-help" class="muted">This temporary personal access token expires after 24 hours. Roost holds it only in memory and removes it when the server restarts. Disconnect to remove it sooner.</p>';

function clearSmartThingsToken() {
  const input = el('smartthings-token');
  if (input) input.value = '';
}
window.addEventListener('pagehide', clearSmartThingsToken);

function closeWizard(restore = true) {
  const launch = flow?.launch;
  clearSmartThingsToken();
  flow = null;
  if (wizard.open) wizard.close();
  el('flow').replaceChildren();
  if (restore) {
    if (launch?.isConnected) launch.focus();
    else (view.querySelector('[data-open]') || view.querySelector('h1'))?.focus();
  }
}
function openWizard(launch) {
  if (!owner() || wizard.open || mutation || homeLoading) return;
  flow = {launch, manual:false, address:'', included:new Set(), checks:new Map(), scope:new Set(), networks:null, busy:false};
  renderWizard();
  wizard.showModal();
  el('wizard-title').focus();
}
function picker(id, label, options) {
  return `<details class="picker" id="${id}"><summary aria-labelledby="${id}-label ${id}-chips"><span class="sr-only" id="${id}-label">${label}</span><span class="picker-chips" id="${id}-chips"></span></summary><fieldset class="picker-options" aria-label="${label}">${options}</fieldset></details>`;
}
function pickerOption(attribute, id, name, note) {
  return `<label class="picker-option"><input type="checkbox" ${attribute}="${escape(id)}"><span><strong>${escape(name)}</strong><small>${escape(note)}</small></span></label>`;
}
function pickerChips(id, names, placeholder) {
  el(`${id}-chips`).innerHTML = names.length ? names.map(name => `<span class="chip">${escape(name)}</span>`).join('') : `<span class="picker-placeholder">${placeholder}</span>`;
}
function resultSection(key) {
  return `<section class="live-group" id="live-${key}" aria-label="${sourceFor(key).name}" hidden></section>`;
}
function activeChecks() {
  return flow.manual ? ['direct'] : sources.map(({id}) => id).filter(id => flow.included.has(id));
}
function renderWizard() {
  clearSmartThingsToken();
  text('wizard-title', flow.manual ? 'Enter an IP address' : 'Add devices');
  text('wizard-error');
  el('flow').innerHTML = (flow.manual ? `<h3>Check one Kasa device directly</h3><p class="muted">Use a known IP address the Roost server can reach. The local network selection doesn’t apply.</p><div class="entry"><label for="address">Device IP address<input id="address" value="${escape(flow.address)}" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="15" placeholder="192.168.1.24"></label><button type="button" class="soft" data-scan="manual">Check address</button></div>${kasaInfo}${resultSection('direct')}` :
    `<div class="filterbar"><div><div class="picker-label" aria-hidden="true">Integrations</div>${picker('integration', 'Integrations', sources.map(({id,name,note}) => pickerOption('data-source', id, name, note)).join(''))}</div>
    <div id="local-options" hidden><div class="picker-label" aria-hidden="true">Local networks to scan <small>· TP-Link Kasa only</small></div>${picker('network', 'Local networks to scan (TP-Link Kasa only)', pickerOption('data-automatic', '', 'Automatic', 'Scan all eligible networks') + (flow.networks ?? []).map(({id,name,subnet}) => pickerOption('data-network', id, name, subnet)).join('') + '<p id="network-note" class="muted" role="status"></p>')}</div></div>
    <p id="find-hint" class="muted">Choose an integration to start looking for devices. You can choose more than one.</p>
    <div aria-label="Discovery results">${sources.map(({id}) => resultSection(id)).join('')}</div>
    <div id="kasa-info" hidden>${kasaInfo}</div><div class="setup-alternatives"><button type="button" class="link" data-manual>Enter an IP address</button></div>`) + '<p id="live-status" class="sr-only" role="status"></p>';
  el('foot').innerHTML = (flow.manual ? back : '<button type="button" class="soft" data-close>Cancel</button>') + add;
  if (!flow.manual) updatePickers();
  for (const key of activeChecks()) renderCheck(key);
  updateSelection();
}
function updatePickers() {
  if (flow.manual) return;
  const kasaIncluded = flow.included.has(kasa.id);
  el('local-options').hidden = el('kasa-info').hidden = !kasaIncluded;
  if (!kasaIncluded) el('network').open = false;
  el('find-hint').hidden = !!flow.included.size;
  pickerChips('integration', sources.filter(({id}) => flow.included.has(id)).map(({name}) => name), 'Choose integrations…');
  pickerChips('network', (flow.networks ?? []).filter(({id}) => flow.scope.has(id)).map(({name}) => name), 'Automatic · All eligible networks');
  for (const input of wizard.querySelectorAll('[data-source]')) input.checked = flow.included.has(input.dataset.source);
  for (const input of wizard.querySelectorAll('[data-network]')) input.checked = flow.scope.has(input.dataset.network);
  wizard.querySelector('[data-automatic]').checked = !flow.scope.size;
  const note = flow.networkError || (flow.networks === null ? 'Reading eligible networks…' : flow.networks.length ? '' : 'No specific networks available.');
  text('network-note', note);
  el('network-note').hidden = !note;
}
async function readNetworks() {
  const current = flow;
  if (current.networkLoading || current.networks !== null) return;
  current.networkLoading = true;
  current.networkError = '';
  updatePickers();
  try {
    const {networks} = await api(integrationPath(kasa) + 'networks');
    if (flow !== current) return;
    if (!Array.isArray(networks) || networks.some(network => !network || !['id','name','subnet'].every(field => typeof network[field] === 'string'))) throw new Error('Invalid network list');
    current.networks = networks;
    if (!flow.manual) el('network-note').insertAdjacentHTML('beforebegin', networks.map(({id,name,subnet}) => pickerOption('data-network', id, name, subnet)).join(''));
  } catch (e) {
    if (flow !== current) return;
    if (e.status === 401) return refresh(true);
    current.networkError = 'Could not list specific networks. Automatic discovery is still available.';
  } finally {
    current.networkLoading = false;
    if (flow === current) { updatePickers(); updateSelection(); }
  }
}
function candidateRows(key, check) {
  const row = device => `<div class="result"><label><input type="checkbox" data-check="${key}" data-select="${escape(device.id)}"${check.selected.has(device.id) ? ' checked' : ''}${device.added || flow.busy ? ' disabled' : ''}><span><strong>${escape(device.name)}</strong><small>${escape([device.outlet ? `Outlet ${device.outlet}` : kind(device), !device.outlet && device.model, device.outlet && typeof device.on === 'boolean' && (device.on ? 'On' : 'Off'), device.added && 'Already added'].filter(Boolean).join(' · '))}</small></span></label></div>`;
  const groups = new Map();
  for (const device of check.devices) {
    const group = sourceFor(key) === kasa && device.group_id ? `outlets:${device.group_id}` : `device:${device.id}`;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(device);
  }
  return [...groups.entries()].map(([group, items]) => group.startsWith('outlets:') ? `<section class="outlet-group" aria-label="Kasa Outdoor Plug"><div class="outlet-head"><span class="symbol">${icon('plug')}</span><span><strong>Kasa Outdoor Plug</strong><small>${escape(items[0].model)} · ${count(items.length, 'outlet')}</small></span></div>${items.map(row).join('')}</section>` : items.map(row).join('')).join('');
}
function renderCheck(key, announce = false) {
  const section = el(`live-${key}`);
  if (!section) return;
  const check = flow.checks.get(key);
  if (key === smartthings.id) clearSmartThingsToken();
  section.hidden = !check || !activeChecks().includes(key);
  if (section.hidden) { section.replaceChildren(); return; }
  const source = sourceFor(key);
  if (source === smartthings && check.connection !== true) {
    const status = check.error || (check.connection === false ? 'Not connected' : 'Checking SmartThings connection…');
    let action = '';
    if (check.connection === false) {
      action = tokenHelp + (tokenOrigin && owner() ? `<form data-smartthings-form autocomplete="off"><div class="entry"><label for="smartthings-token">Personal access token<input id="smartthings-token" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" aria-describedby="smartthings-token-help" required></label><button class="soft" type="submit">Connect SmartThings</button></div></form>` : '<p class="info">Open Roost over HTTPS or on this computer’s loopback address to enter a token.</p>');
    } else if (check.error) action = `<button type="button" class="link" data-rescan="${key}">Check connection again</button>`;
    renderCheckContent(section, source, status, check.error, action, announce);
    return;
  }
  const status = check.error || (!check.devices ? (key === 'direct' ? 'Checking the device address…' : source.pending || 'Checking…') : check.devices.length ? `${count(check.devices.length, 'device')} found` : 'No compatible devices found');
  const contents = (check.devices?.length ? candidateRows(key, check) : '') +
    (!check.devices?.length && (check.devices || check.error) ? (key === 'direct' ? '<p class="muted">Check that the device is powered on and reachable from the Roost server.</p>' : `<button type="button" class="link" data-rescan="${key}">Scan again</button>`) : '') +
    (source === smartthings && owner() ? `${tokenHelp}<button type="button" class="link" data-smartthings-disconnect>Disconnect SmartThings</button>` : '');
  renderCheckContent(section, source, status, check.error, contents, announce);
}
function renderCheckContent(section, source, status, error, contents, announce) {
  const focused = section.contains(document.activeElement);
  section.innerHTML = `<header><h3 tabindex="-1">${source.name}</h3><small${error ? ' class="error"' : ''}>${escape(status)}</small></header>${contents}`;
  if (focused) section.querySelector('h3').focus({preventScroll:true});
  if (announce) text('live-status', `${source.name}: ${status}`);
}
function updateSelection() {
  const button = wizard.querySelector('[data-import]');
  const total = activeChecks().reduce((sum, key) => sum + (flow.checks.get(key)?.selected.size ?? 0), 0);
  button.disabled = !total && !flow.busy;
  for (const control of wizard.querySelectorAll('[data-close], [data-back], [data-manual], [data-scan], [data-rescan], [data-import], [data-smartthings-disconnect]')) control.setAttribute('aria-disabled', String(!!flowLocked()));
  for (const group of wizard.querySelectorAll('.picker-options')) group.disabled = !!flowLocked();
  for (const control of wizard.querySelectorAll('[data-smartthings-form] input, [data-smartthings-form] button')) control.disabled = !!flowLocked();
  for (const input of wizard.querySelectorAll('[data-select]')) {
    const device = flow.checks.get(input.dataset.check)?.devices?.find(device => device.id === input.dataset.select);
    input.disabled = !!flowLocked() || device?.added === true;
    input.checked = flow.checks.get(input.dataset.check)?.selected.has(input.dataset.select) ?? false;
  }
  wizard.setAttribute('closedby', flowLocked() ? 'none' : 'closerequest');
  button.textContent = flow.busy ? 'Adding devices…' : total ? `Add ${count(total, 'device')}` : 'Add devices';
  if (el('address')) el('address').readOnly = flow.busy;
}
function scanSource(source) {
  if (source === smartthings) return checkSmartThings();
  const network_ids = [...flow.scope];
  return discover(source.id, source === kasa && network_ids.length ? {network_ids} : {});
}
async function checkSmartThings(method = 'GET', payload) {
  const current = flow, key = smartthings.id;
  if (!owner() || !current || current.manual || !current.included.has(key) || flowLocked()) return;
  const previous = current.checks.get(key);
  const check = {selected:new Set()};
  current.checks.set(key, check);
  current.changingConnection = method !== 'GET';
  renderCheck(key, true);
  updateSelection();
  const latest = () => flow === current && current.checks.get(key) === check;
  try {
    const result = await api(connectionPath, method, payload);
    if (!latest()) return;
    if (typeof result?.connected !== 'boolean' || (method !== 'GET' && result.connected !== (method === 'POST'))) throw new Error('Unexpected connection status');
    check.connection = result.connected;
  } catch (e) {
    if (!latest()) return;
    if (e.status === 401) return refresh(true);
    if (method !== 'GET') check.connection = previous?.connection;
    // Never copy a server response to the token form, even on error.
    check.error = {GET:'Could not check the SmartThings connection.', POST:'Could not connect to SmartThings. Check your token and try again.', DELETE:'Could not disconnect SmartThings. Try again.'}[method];
  } finally {
    if (latest()) {
      current.changingConnection = false;
      if (check.connection && !check.error) discover(key, {});
      else { renderCheck(key, true); updateSelection(); }
    }
  }
}
async function discover(key, body) {
  const current = flow;
  const source = sourceFor(key);
  const check = {selected:new Set()};
  if (source === smartthings) check.connection = true;
  current.checks.set(key, check);
  renderCheck(key, true);
  updateSelection();
  const latest = () => flow === current && current.checks.get(key) === check;
  // The server has one active snapshot per integration. Do not let an old
  // in-flight scan replace the snapshot for newer scope or direct IP results.
  const pending = (scanQueues.get(source.id) ?? Promise.resolve()).then(() => {
    if (latest()) return api(integrationPath(source) + 'discover', 'POST', body);
  });
  const settled = pending.catch(() => {});
  scanQueues.set(source.id, settled);
  try {
    const result = await pending;
    if (!latest()) return;
    if (typeof result?.scan_id !== 'string' || !Array.isArray(result.devices)) throw new Error('The server returned invalid discovery results.');
    Object.assign(check, {scanId:result.scan_id, devices:result.devices});
  } catch (e) {
    if (!latest()) return;
    if (e.status === 401) return refresh(true);
    check.error = message(e);
  } finally {
    if (scanQueues.get(source.id) === settled) scanQueues.delete(source.id);
    if (latest()) { renderCheck(key, true); updateSelection(); }
  }
}
function checkAddress() {
  if (!flow?.manual || flow.busy) return;
  const address = flow.address.trim();
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address) || address.split('.').some(part => +part > 255)) {
    text('wizard-error', 'Enter a valid IPv4 address for the device.');
    el('address').focus();
    return;
  }
  text('wizard-error');
  flow.checks.delete(kasa.id);
  discover('direct', {address});
}
function manualMode(manual) {
  flow.manual = manual;
  if (!manual) flow.checks.delete('direct');
  renderWizard();
  if (manual) el('address').focus();
  else {
    wizard.querySelector('[data-manual]').focus();
    if (flow.included.has(kasa.id) && !flow.checks.has(kasa.id)) scanSource(kasa);
  }
}
async function importSelected() {
  const current = flow;
  if (!owner() || !current || flowLocked()) return;
  const entries = activeChecks().flatMap(key => {
    const check = current.checks.get(key);
    if (!check?.scanId || !check.selected.size) return [];
    const devices = check.devices.filter(device => check.selected.has(device.id) && !device.added).map(({id}) => ({id, room:'Unassigned'}));
    return devices.length ? [{key, check, payload:{scan_id:check.scanId, devices}}] : [];
  });
  if (!entries.length) return;
  current.busy = true;
  text('wizard-error');
  text('live-status', 'Adding devices…');
  updateSelection();
  controlRevision++;
  const results = await Promise.allSettled(entries.map(({key,payload}) => api(integrationPath(sourceFor(key)) + 'import', 'POST', payload)));
  if (flow !== current) return;
  let added = 0;
  const errors = [];
  for (const [index, result] of results.entries()) {
    const {key, check, payload} = entries[index];
    const name = sourceFor(key).name;
    if (result.status === 'rejected') {
      if (result.reason.status === 401) return refresh(true);
      errors.push(`${name}: ${message(result.reason)}`);
      if (result.reason.status === 409) {
        check.error = `${message(result.reason)}. Check for devices again before adding them.`;
        delete check.devices;
        delete check.scanId;
        check.selected.clear();
      }
      continue;
    }
    const requested = new Set(payload.devices.map(device => device.id));
    const confirmed = new Map();
    for (const device of Array.isArray(result.value?.devices) ? result.value.devices : []) {
      if (device && isReal(device) && requested.has(device.id) && device.provider === sourceFor(key).id) confirmed.set(device.id, device);
    }
    upsertDevices([...confirmed.values()]);
    added += confirmed.size;
    for (const device of check.devices) {
      if (confirmed.has(device.id)) { device.added = true; check.selected.delete(device.id); }
    }
    if (confirmed.size !== requested.size) errors.push(`${name}: Roost could not confirm all selected devices. Check again before retrying.`);
    // Require fresh discovery for any unconfirmed selections after a success response.
    if (confirmed.size !== requested.size) {
      check.error = errors.at(-1);
      delete check.devices;
      delete check.scanId;
      check.selected.clear();
    }
  }
  if (!errors.length) {
    closeWizard(false);
    openPage('devices');
    text('home-status', `Added ${count(added, 'device')}.`);
    return;
  }
  current.busy = false;
  if (added) render();
  for (const {key} of entries) renderCheck(key);
  updateSelection();
  text('wizard-error', `${added ? `Added ${count(added, 'device')}. ` : ''}${errors.join(' ')}`);
  if (wizard.querySelector('[data-import]').disabled) (wizard.querySelector('[data-rescan], [data-scan]') || el('wizard-title')).focus();
}
function openPage(next) {
  page = next;
  text('home-status'); text('home-error');
  render(true);
}

wizard.addEventListener('cancel', event => {
  event.preventDefault();
  if (!flowLocked()) closeWizard();
});
wizard.addEventListener('close', () => {
  if (!wizard.open && flow && !flowLocked()) closeWizard();
});
wizard.addEventListener('change', ({target}) => {
  if (!flow || flowLocked()) return;
  text('wizard-error');
  const {source, network, select, check:key} = target.dataset;
  if (source) {
    if (target.checked) {
      flow.included.add(source);
      scanSource(sourceFor(source));
      if (source === kasa.id) readNetworks();
    } else {
      flow.included.delete(source);
      flow.checks.delete(source);
      renderCheck(source);
      updateSelection();
    }
    updatePickers();
  } else if (target.hasAttribute('data-automatic') || network !== undefined) {
    if (target.hasAttribute('data-automatic')) {
      if (!flow.scope.size) { target.checked = true; return; }
      flow.scope.clear();
    } else if (target.checked) flow.scope.add(network);
    else flow.scope.delete(network);
    updatePickers();
    if (flow.networkError) readNetworks();
    scanSource(kasa);
  } else if (select !== undefined) {
    const check = flow.checks.get(key);
    if (target.checked && check.selected.size >= selectionLimit) {
      target.checked = false;
      text('wizard-error', `Select up to ${selectionLimit} devices per integration at a time.`);
      return;
    }
    if (target.checked) check.selected.add(select);
    else check.selected.delete(select);
    updateSelection();
  }
});
wizard.addEventListener('input', ({target}) => {
  if (target.id !== 'address' || !flow || flow.busy) return;
  flow.address = target.value;
  if (flow.checks.delete('direct')) { renderCheck('direct'); updateSelection(); }
  text('wizard-error');
});
wizard.addEventListener('submit', event => {
  if (!event.target.matches('[data-smartthings-form]')) return;
  event.preventDefault();
  const input = el('smartthings-token');
  const token = input.value.trim();
  input.value = '';
  if (!tokenOrigin || !owner() || flowLocked()) return;
  if (!token) { text('wizard-error', 'Enter a SmartThings personal access token.'); input.focus(); return; }
  text('wizard-error');
  checkSmartThings('POST', {token});
});
wizard.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (flowLocked()) event.preventDefault();
    else {
      const open = wizard.querySelector('.picker[open]');
      if (open) { event.preventDefault(); open.open = false; open.querySelector('summary').focus(); }
    }
  }
  if (event.key === 'Enter' && event.target.id === 'address') { event.preventDefault(); checkAddress(); }
});
document.addEventListener('click', event => {
  for (const picker of wizard.querySelectorAll('.picker[open]')) if (!picker.contains(event.target)) picker.open = false;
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
  else if (has('manual')) manualMode(true);
  else if (has('scan')) checkAddress();
  else if (has('back')) manualMode(false);
  else if (has('smartthingsDisconnect')) checkSmartThings('DELETE');
  else if (has('rescan')) {
    text('wizard-error');
    const source = sourceFor(dataset.rescan);
    if (source === kasa && flow.networkError) readNetworks();
    scanSource(source);
  }
  else if (has('import')) importSelected();
});
refresh();
