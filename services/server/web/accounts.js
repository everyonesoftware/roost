'use strict';
const el = id => document.getElementById(id);
const view = el('view');
const buildVersion = document.querySelector('meta[name="roost-version"]')?.content || 'Development build';
const wizard = el('wizard');
const deviceDialog = el('device-dialog');
const authForm = el('auth-form');
const memberForm = el('member-form');
const urlForm = el('url-form');
const urlControls = el('url-controls');
const urlSettings = 'settings/allowed-urls';
const proxySettingsSupported = true;
const logsSupported = document.querySelector('meta[name="roost-logs"]')?.content === 'available';
const mayEnterMysaCode = location.protocol === 'https:' || location.hostname === '127.0.0.1';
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
let automations = null;
let automationLoading = false;
let automationEditor = null;
let automationDraft = null;
let automationPending = null;
let automationError = '';
let schedules = null;
let schedulesLoading = false;
let scheduleEditor = null;
let scheduleDraft = null;
let schedulePending = null;
let scheduleError = '';
let scheduleLocation = null;
let scheduleReadZone = null;
let scheduleLocationDialog = null;
let scheduleReturnId = null;
let stateCatalog = null;
let stateLoading = false;
let stateEditor = null;
let stateDraft = null;
let statePending = null;
let stateError = '';
let stateReturnId = null;
let accountListLoaded = false;
let accountLoading = false;
let urlsBusy = false;
let homeLoading = false;
let mutation = null;
let flow = null;
let deviceAction = null;
let deviceDetail = null;
let logView = null;
let zigbeeScan = null;
let petSafeView = null;
let petSafeOperation = null;
let petSafePairNotice = null;

const petSafePath = 'settings/zigbee/petsafe';
const petSafeLock = {locked:'Locked',unlocked:'Unlocked',not_fully_locked:'Not fully locked'};
const petSafeReadWindow = 60_000;

const owner = () => profile?.role === 'owner';
const selectionLimit = 16;
const roleName = role => role === 'owner' ? 'Owner' : 'Member';
const text = (id, value = '') => { el(id).textContent = value; };
const entities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
const escape = value => String(value).replace(/[&<>"']/g, char => entities[char]);
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
const count = (n, label) => `${n} ${label}${n === 1 ? '' : 's'}`;
const message = e => e.message || 'Request failed.';

async function api(path, method = 'GET', body, context = profile?.browser_session, includeHeaders = false) {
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
  if (!response.ok) throw Object.assign(new Error(data?.error || 'Request failed.'), {
    status:response.status, hasServerError:typeof data?.error === 'string',
    ...(path === 'integrations/mysa/import' && {unconfirmed:data?.unconfirmed}),
    ...(['settings/zigbee/test-connection','settings/zigbee/check-network','settings/zigbee/create-network'].includes(path) && {zigbeeReport:data}),
  });
  if (!data) throw new Error('The server returned an invalid response.');
  if (!rememberSignIn && ((path === 'auth/setup' && method === 'POST') || path === 'auth/sign-in')) {
    session = response.headers.get('X-Roost-Session') || '';
    if (!session) throw new Error('The server did not issue a session.');
  }
  return includeHeaders ? {data, headers:response.headers} : data;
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
  automations = automationDraft = automationPending = null;
  automationEditor = null;
  automationLoading = false;
  automationError = '';
  schedules = scheduleEditor = scheduleDraft = schedulePending = scheduleLocation = scheduleReadZone = scheduleLocationDialog = scheduleReturnId = null;
  schedulesLoading = false;
  scheduleError = '';
  stateCatalog = stateEditor = stateDraft = statePending = stateReturnId = null;
  stateLoading = false;
  stateError = '';
  el('automation-chooser').close();
  el('schedule-location').close();
  el('schedule-location-form').reset();
  accountListLoaded = accountLoading = homeLoading = false;
  page = 'home'; tab = 'integrations';
  deviceDetail = null;
  if (logView) closeLogs();
  petSafePairNotice = null;
  closeZigbee();
  if (wizard.open) closeWizard(false);
  if (deviceDialog.open) closeDeviceDialog(false);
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
      applyRoute(readRoute(), focus, true);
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
    writeRoute('', null, true);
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
    writeRoute('', null, true);
    await refresh(true);
  } catch (e) { if (e.status === 401) await refresh(true); else text('home-error', message(e)); }
  finally { button.disabled = false; }
});
el('retry').addEventListener('click', () => { text('error'); refresh(true); });
el('retry-accounts').addEventListener('click', loadAccounts);
window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });

const header = (eyebrow, title, copy, action = '') => `<div class="pagehead"><div><div class="mono">${eyebrow}</div><h1 tabindex="-1">${title}</h1><p>${copy}</p></div>${action}</div>`;
const addButton = () => owner() ? `<button type="button" class="primary" data-open aria-disabled="${!!mutation || homeLoading}">${icon('plus')}Add devices</button>` : '';
const blank = (title, copy, action = '') => `<section class="panel blank"><h2>${title}</h2><p class="muted">${copy}</p>${action}</section>`;
const retryHome = '<button type="button" class="soft" data-retry-home>Retry</button>';
const isReal = device => device?.simulated === false;
const isVirtual = device => isReal(device) && device.virtual === true && device.provider === 'roost';
const isMysa = device => isReal(device) && device.provider === 'mysa';
const isDaikin = device => isReal(device) && device.provider === 'daikin';
const isThermostat = device => isMysa(device) || isDaikin(device);
const hasDeviceHistory = device => isReal(device) && !device.virtual && device.provider === 'kasa';
const hasDeviceDetail = device => hasDeviceHistory(device) || isThermostat(device);
const isManageableDevice = device => isVirtual(device) || hasDeviceDetail(device);
const deviceIcons = new Map([['default','Default'], ['switch','Switch'], ['plug','Plug'], ['bulb','Light bulb'], ['tree','Christmas tree']]);
const iconChoice = device => deviceIcons.has(device.icon) ? device.icon : 'default';
function deviceGlyph(device, choice = iconChoice(device)) {
  if (isVirtual(device)) return 'sync';
  if (choice !== 'default' && deviceIcons.has(choice)) return choice;
  return device.outlet || device.kind === 'plug' ? 'plug' : 'switch';
}
const roomFor = device => device.room || 'Unassigned';
const kind = device => device.kind === 'plug' ? 'Smart plug' : device.kind === 'switch' ? 'On/off device' : device.kind === 'thermostat' ? 'Thermostat' : device.kind;
const provider = device => sources.find(source => source.id === device.provider)?.name ?? device.provider;
const unavailable = '<p class="muted">Could not load devices.</p>';

async function loadHome(focus = false) {
  if (homeLoading || !profile || mutation || wizard.open || deviceDialog.open) return;
  const turn = generation, before = devices;
  homeLoading = true;
  render(focus);
  const results = await Promise.allSettled([api('devices'), api('scenes')]);
  if (turn !== generation) return;
  if (results.some(result => result.reason?.status === 401)) return refresh(true);
  if (Array.isArray(results[0].value) && devices === before) devices = results[0].value.filter(isReal);
  if (Array.isArray(results[1].value)) scenes = results[1].value;
  if (devices?.some(isVirtual) && !automations && !automationLoading) {
    try {
      const rules = await readAutomationRules();
      if (turn === generation && !automations && !automationLoading) automations = rules;
    } catch (e) {
      if (turn === generation && e.status === 401) return refresh(true);
    }
  }
  if (turn !== generation) return;
  homeLoading = false;
  render();
  if (deviceDetail && hasDeviceDetail(devices?.find(row => row.id === deviceDetail.id))) loadDeviceHistory();
  if (page === 'automations' && !automations) loadAutomations();
  if (page === 'automations' && !schedules) loadSchedules();
  if (page === 'automations' && !stateCatalog) loadStateAutomations();
}

const virtualIsPaused = (device, rules = automations) => rules?.some(rule => rule.virtual_device_id === device.id && !rule.enabled) ?? false;
const fahrenheit = celsius => Math.round(celsius * 9 / 5 + 32);
const celsiusLabel = celsius => `${Math.round(celsius)} °C`;
const temperature = celsius => `${fahrenheit(celsius)} °F (${celsiusLabel(celsius)})`;
const climateModes = new Map([['off','Off'], ['heat','Heating'], ['cool','Cooling'], ['auto','Auto']]);
const swingModes = new Map([['off','Off'], ['vertical','Vertical'], ['horizontal','Horizontal'], ['both','Vertical and horizontal']]);
const advancedModes = new Map([['off','Off'], ['powerful','Powerful'], ['econo','Econo'], ['streamer','Streamer'],
  ['powerful-streamer','Powerful + Streamer'], ['econo-streamer','Econo + Streamer']]);
const numericReading = (label, value, format) => Number.isFinite(value) ? [label, format(value)] : null;
const namedReading = (label, value) => typeof value === 'string' && value ? [label, value] : null;
const flagReading = (label, value, yes = 'On', no = 'Off') => typeof value === 'boolean' ? [label, value ? yes : no] : null;
const readingLabel = ([label, value]) => `<div><dt>${escape(label)}</dt><dd>${escape(value)}</dd></div>`;
function climateDetailSections(device) {
  const daikin = isDaikin(device);
  const percent = value => `${value}%`;
  const degrees = (label, value, missing = '') => Number.isFinite(value) ?
    `<div><dt>${label}</dt><dd><span class="climate-number">${fahrenheit(value)}</span> <span class="climate-unit">°F</span><small>${celsiusLabel(value)}</small></dd></div>` :
    missing ? readingLabel([label, missing]) : '';
  const readings = degrees('Room temperature', device.temperature_c, daikin ? 'Unavailable' : 'No confirmed room reading') +
    degrees('Setpoint', device.setpoint_c, daikin ? 'Unavailable' : '') +
    (daikin ? degrees('Outdoor temperature', device.outdoor_temperature_c, 'Unavailable') : '') +
    (Number.isFinite(device.humidity_percent) ? `<div><dt>Humidity</dt><dd><span class="climate-number">${device.humidity_percent}</span><span class="climate-unit">%</span></dd></div>` : '');
  const operation = daikin ? [
    flagReading('Power setting', device.power_on), ['Mode', climateModes.get(device.reported_mode) ?? device.reported_mode ?? 'Unavailable'],
    namedReading('Fan setting', Number.isInteger(device.fan_setting) ? `Level ${device.fan_setting}` : device.fan_setting === 'auto' ? 'Auto' : device.fan_setting === 'quiet' ? 'Quiet' : ''),
    namedReading('Swing', swingModes.get(device.swing_mode)),
    numericReading('Compressor frequency', device.compressor_frequency_hz, value => `${value} Hz`),
    numericReading('Runtime today', device.today_runtime_minutes, value => `${value} min`),
    numericReading('Energy today', device.energy_today_kwh, value => `${value} kWh`),
    numericReading('Energy yesterday', device.energy_yesterday_kwh, value => `${value} kWh`),
    numericReading('Energy over 7 days', device.energy_last_7_days_kwh, value => `${value} kWh`),
    namedReading('Advanced mode', advancedModes.get(device.advanced_mode)), flagReading('Holiday mode', device.holiday_mode),
  ] : [
    namedReading('Current state', device.current_mode === 'off' ? 'Idle' : climateModes.get(device.current_mode)),
    namedReading('Target mode', climateModes.get(device.target_mode)),
    numericReading('Heating threshold', device.heating_threshold_c, temperature), numericReading('Cooling threshold', device.cooling_threshold_c, temperature),
  ];
  operation.push(numericReading('Target humidity', device.target_humidity_percent, percent));
  const technical = daikin ? [
    namedReading('Diagnostic code', device.diagnostic_code), flagReading('Filter warning', device.filter_dirty, 'Reported', 'None reported'),
    flagReading('Adapter LED', device.adapter_led), numericReading('Wi-Fi signal', device.wifi_signal_dbm, value => `${value} dBm`),
  ] : [
    namedReading('Display units', device.display_units === 'celsius' ? 'Celsius' : device.display_units === 'fahrenheit' ? 'Fahrenheit' : ''),
    flagReading('Fault', device.fault, 'Reported', 'None reported'), namedReading('Hardware revision', device.hardware_revision),
  ];
  technical.push(namedReading('Reported model', device.reported_model), namedReading('Firmware', device.firmware_version));
  return {readings, operation:operation.filter(Boolean).map(readingLabel).join(''), technical:technical.filter(Boolean).map(readingLabel).join('')};
}
function reportedAt(device) {
  const seen = new Date(device.last_seen_at);
  return device.last_seen_at && !Number.isNaN(seen.valueOf()) ? seen : null;
}
function reportedState(device) {
  const seen = reportedAt(device);
  const reported = seen ? `Last reported ${seen.toLocaleString()}` : '';
  if (isMysa(device)) {
    if (!Number.isFinite(device.temperature_c)) return 'No confirmed room reading';
    return [temperature(device.temperature_c), Number.isFinite(device.humidity_percent) ? `${device.humidity_percent}% humidity` : '',
      device.reachable ? '' : 'stale', reported].filter(Boolean).join(' · ');
  }
  if (isDaikin(device)) {
    const reading = value => Number.isFinite(value) ? temperature(value) : 'unavailable';
    return [
      `Room: ${reading(device.temperature_c)}`, `Outdoor: ${reading(device.outdoor_temperature_c)}`,
      `Setpoint: ${reading(device.setpoint_c)}`, `Power setting: ${device.power_on ? 'On' : 'Off'}`,
      `Mode: ${device.reported_mode ?? 'unavailable'}`, device.reachable ? '' : 'stale', reported,
    ].filter(Boolean).join(' · ');
  }
  if (isVirtual(device)) {
    if (virtualIsPaused(device)) return 'Paused';
    if (device.reachable !== true) return 'Unknown · Not confirmed';
    if (typeof device.on !== 'boolean') return 'Mixed';
    return device.on ? 'Confirmed on' : 'Confirmed off';
  }
  const state = reported || 'Last reported state';
  return device.reachable === false ? `Not confirmed · ${state}` : state;
}

function updateClimateDetail(device, previous) {
  const report = view.querySelector('.climate-report');
  if (!report) return;
  if (device.last_seen_at !== previous.last_seen_at) {
    const seen = reportedAt(device), time = report.querySelector('time');
    report.hidden = !seen;
    time.dateTime = seen?.toISOString() ?? '';
    time.textContent = seen?.toLocaleString() ?? '';
  }
  const next = climateDetailSections(device), before = climateDetailSections(previous);
  for (const slot of view.querySelectorAll('[data-climate-section]')) {
    const key = slot.dataset.climateSection;
    if (next[key] !== before[key]) {
      slot.innerHTML = next[key];
      if (key !== 'readings') slot.parentElement.hidden = !next[key];
    }
  }
}

let readingStatus = false;
let controlRevision = 0;
const mayReadStatus = () => profile && !document.hidden && !mutation && !homeLoading && !automationLoading && !wizard.open && !deviceDialog.open && ['home', 'devices'].includes(page) && devices && (deviceDetail || devices.some(isManageableDevice));
async function readStatus() {
  if (readingStatus || !mayReadStatus()) return;
  const turn = generation, before = devices, revision = controlRevision;
  readingStatus = true;
  try {
    const rows = await api('devices');
    const rules = Array.isArray(rows) && rows.some(isVirtual) ? await readAutomationRules() : automations;
    if (turn !== generation || devices !== before || revision !== controlRevision || !mayReadStatus() || !Array.isArray(rows)) return;
    const latest = rows.filter(isReal);
    const previousRules = automations;
    automations = rules;
    devices = latest;
    if (latest.length !== before.length || latest.some((next, i) => {
      const prev = before[i];
      return (isVirtual(next) && virtualIsPaused(next, rules) !== virtualIsPaused(next, previousRules)) ||
        ['id', 'on', 'reachable', 'room', 'name', 'kind', 'provider', 'model', 'outlet', 'virtual', 'icon'].some(key => prev[key] !== next[key]);
    })) render();
    else {
      const byId = new Map(latest.map(device => [device.id, device]));
      for (const node of view.querySelectorAll('[data-reported]')) {
        const device = byId.get(node.dataset.reported);
        if (!device) continue;
        const reported = reportedState(device);
        if (node.textContent !== reported) node.textContent = reported;
      }
      const selected = deviceDetail && byId.get(deviceDetail.id);
      if (isThermostat(selected)) updateClimateDetail(selected, before.find(device => device.id === selected.id));
    }
    if (deviceDetail && devices.some(device => device.id === deviceDetail.id)) loadDeviceHistory(false);
  } catch (error) {
    if (error.status === 401 && turn === generation && revision === controlRevision && mayReadStatus()) refresh(true);
  } finally { readingStatus = false; }
}
setInterval(readStatus, 5000);
document.addEventListener('visibilitychange', readStatus);

function deviceControls(device, manage = false) {
  const virtual = isVirtual(device);
  const disabled = !!mutation || homeLoading;
  const refreshButton = device.provider === 'kasa' ? `<button type="button" class="ghost icon" data-refresh-device="${escape(device.id)}" aria-label="Refresh ${escape(device.name)}" title="Refresh device state" aria-disabled="${disabled}">${icon('refresh')}</button>` : '';
  const powerButton = virtual ? [true, false].map(on => {
    const label = on ? 'On' : 'Off';
    return `<button type="button" class="power" data-power="${escape(device.id)}" data-on="${on}" aria-label="Turn ${escape(device.name)} ${label.toLowerCase()}" aria-disabled="${disabled || !!automationPending || virtualIsPaused(device)}">${label}</button>`;
  }).join('') : !isThermostat(device) && typeof device.on === 'boolean' ? `<button type="button" class="power" data-power="${escape(device.id)}" aria-label="Power for ${escape(device.name)} (last reported)" aria-pressed="${device.on}" aria-disabled="${disabled || device.reachable === false}">${icon('power')}${device.on ? 'On' : 'Off'}</button>` : '';
  const manageButton = manage && page === 'devices' && owner() && isManageableDevice(device) ? `<button type="button" class="ghost icon" data-manage-device="${escape(device.id)}" aria-label="Options for ${escape(device.name)}" title="Device options" aria-haspopup="dialog" aria-disabled="${disabled || automationLoading}">${icon('more')}</button>` : '';
  return `<div class="device-actions">${refreshButton}${powerButton}${manageButton}</div>`;
}

function deviceRow(device) {
  const virtual = isVirtual(device);
  const sub = virtual ? 'Virtual synchronized device' : [device.outlet ? `Outlet ${device.outlet}` : kind(device), provider(device), device.model].filter(Boolean).join(' · ');
  const content = `<span class="symbol">${icon(deviceGlyph(device))}</span><span class="itemtext"><strong>${escape(device.name)}</strong><small>${escape(sub)}</small><small data-reported="${escape(device.id)}">${escape(reportedState(device))}</small></span>`;
  const opener = hasDeviceDetail(device) ? `<button type="button" class="device-link" data-device-detail="${escape(device.id)}" aria-label="${escape(device.name)}" aria-disabled="${!!mutation || homeLoading}">${content}${icon('next')}</button>` : content;
  return `<div class="item${virtual ? ' virtual-device' : ' physical-device'}">${opener}${deviceControls(device, true)}</div>`;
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
  return [...groups].map(([name, group]) => `<section class="panel room"><div class="roomhead"><h3 tabindex="-1" data-device-room="${escape(name)}">${icon('home')}${escape(name)}</h3><small>${count(group.length, 'device')}</small></div>${group.map(deviceRow).join('')}</section>`).join('');
}
function savedScenes() {
  if (!scenes) return homeLoading ? '<p class="muted">Loading scenes…</p>' : '<p class="muted">Could not load scenes.</p>' + retryHome;
  const rows = scenes.map(scene => `<li>${icon('scene')}<span>${escape(scene.name)}</span></li>`).join('');
  return rows ? `<ul class="scene-list">${rows}</ul><p class="muted">Scenes can’t control physical devices yet.</p>` : '<p class="muted">No saved scenes yet. Creating scenes isn’t available here yet.</p>';
}
function connections() {
  if (!devices) return homeLoading ? '<p class="muted">Loading connections…</p>' : unavailable + retryHome;
  return sources.map(({id,name}) => `<p><strong>${escape(name)}</strong></p><small>Local network · ${count(devices.filter(device => device.provider === id).length, 'connected device')}</small>`).join('');
}
const syncWords = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;
const normalizeWord = word => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const wordsIn = value => (value.match(syncWords) ?? []).map(normalizeWord);

function wordMatches(query, word) {
  if (word.includes(query)) return true;
  if (query.length < 4 || Math.abs(query.length - word.length) > 1) return false;
  let i = 0;
  while (i < query.length && query[i] === word[i]) i++;
  if (query.length > word.length) return query.slice(i + 1) === word.slice(i);
  if (query.length < word.length) return query.slice(i) === word.slice(i + 1);
  return query.slice(i + 1) === word.slice(i + 1) ||
    (query[i] === word[i + 1] && query[i + 1] === word[i] && query.slice(i + 2) === word.slice(i + 2));
}

function highlighted(value, query) {
  let html = '', cursor = 0;
  for (const {0:original, index} of value.matchAll(syncWords)) {
    html += escape(value.slice(cursor, index));
    cursor = index + original.length;
    const normalized = normalizeWord(original);
    const ranges = [];
    for (const term of query) {
      if (!wordMatches(term, normalized)) continue;
      if (!normalized.includes(term) || original.length !== normalized.length) {
        ranges.push([0, original.length]);
      } else {
        for (let i = normalized.indexOf(term); i >= 0; i = normalized.indexOf(term, i + term.length)) ranges.push([i, i + term.length]);
      }
    }
    let offset = 0, end = 0;
    for (const [start, stop] of ranges.sort((a, b) => a[0] - b[0])) {
      if (start < end) { end = Math.max(end, stop); continue; }
      if (end > offset) html += `<mark>${escape(original.slice(offset, end))}</mark>`;
      html += escape(original.slice(end, start));
      offset = start;
      end = stop;
    }
    if (end > offset) html += `<mark>${escape(original.slice(offset, end))}</mark>`;
    html += escape(original.slice(end));
  }
  return html + escape(value.slice(cursor));
}

const syncKinds = {plug:'plug', switch:'switch', light:'light'};
function eligibleAutomationDevices(id) {
  const occupied = new Set(automations.filter(rule => rule.id !== id).flatMap(rule => rule.device_ids));
  return devices.filter(device => hasDeviceHistory(device) && typeof device.on === 'boolean' &&
    Object.hasOwn(syncKinds, device.kind) && !occupied.has(device.id));
}

function automationRows() {
  const names = new Map((devices ?? []).map(device => [device.id, device.name]));
  return automations.map(rule => {
    const id = escape(rule.id);
    const label = escape(rule.device_ids.map(id => names.get(id) ?? 'Unavailable device').join(', '));
    const action = rule.enabled ? 'Pause' : 'Resume';
    const locked = !!mutation || !!automationPending || homeLoading;
    return `<div class="item"><span class="symbol">${icon('sync')}</span><div class="itemtext"><div class="automation-name"><strong>Device sync</strong><small class="automation-status${rule.enabled ? ' enabled' : ''}">${rule.enabled ? 'Enabled' : 'Paused'}</small></div><small>${label}</small>${rule.virtual_device_name ? `<small>Virtual device: ${escape(rule.virtual_device_name)}</small>` : ''}</div>${owner() ? `<div class="automation-actions"><button class="soft" type="button" data-toggle-automation="${id}" aria-label="${action} device sync for ${label}" aria-disabled="${locked}">${action}</button><button class="soft" type="button" data-edit-automation="${id}" aria-label="Edit device sync for ${label}" aria-disabled="${locked}">Edit</button></div>` : ''}</div>`;
  }).join('');
}

const automationNotice = '<div class="automation-notice"><p id="automation-status" class="muted" role="status"></p><p id="automation-error" class="error" role="alert"></p><div class="automation-actions"><button class="soft" type="button" data-check-automation hidden>Check again</button><button class="soft" type="button" data-dismiss-automation hidden>Close without confirmation</button></div></div>';

function renderAutomations() {
  if (scheduleEditor !== null) return renderScheduleEditor();
  if (stateEditor !== null) return renderStateEditor();
  if (automationEditor !== null && !automationDraft && !automationLoading && !homeLoading && !mutation && !automationPending && automations && devices) {
    const rule = automations.find(row => row.id === automationEditor);
    if (rule || automationEditor === '') automationDraft = makeAutomationDraft(rule);
  }
  if (automationEditor !== null && (!automationDraft || (automationDraft.id ?? '') !== automationEditor)) {
    view.innerHTML = header('Household', automationEditor ? 'Edit device sync' : 'Sync devices', '') +
      `<button class="link automation-back" type="button" data-back-automations>${icon('arrow')}Automations</button>${
        automationLoading || homeLoading || mutation ? '<p class="muted" role="status">Loading automations…</p>' :
        !automations ? '<button class="soft" type="button" data-retry-automations>Retry</button>' :
        !devices ? `<p class="muted">Could not load devices.</p>${retryHome}` :
        !automationPending ? '<p class="muted">This automation is unavailable.</p>' : ''}${automationNotice}`;
  } else if (automationEditor === null) {
    const locked = automationChooserLocked();
    const rows = `${scheduleRows()}${automations ? automationRows() : ''}${stateAutomationRows()}`;
    view.innerHTML = `<section class="automations"><div class="pagehead"><div><h1 tabindex="-1">Automations</h1><p>Set up what Roost should do when something changes.</p></div>${owner() ? `<button class="primary" type="button" data-new-automation aria-disabled="${locked}">${icon('plus')}New automation</button>` : ''}</div>${
      rows ? `<div class="panel automation-list">${rows}</div>` :
      schedules && automations && !stateLoading ? '<div class="panel blank"><h2>No automations yet</h2></div>' : ''
    }${automationLoading ? '<p class="muted" role="status">Loading sync automations…</p>' : !automations ? '<button class="soft" type="button" data-retry-automations>Retry sync automations</button>' : ''}${
      schedulesLoading ? '<p class="muted" role="status">Loading scheduled actions…</p>' : !schedules ? '<button class="soft" type="button" data-retry-schedules>Retry scheduled actions</button>' : ''
    }${stateLoading ? '<p class="muted" role="status">Loading device state automations…</p>' : !stateCatalog ? '<button class="soft" type="button" data-retry-state>Retry device state automations</button>' : ''}${automationNotice}${scheduleNotice}${stateNotice}</section>`;
    renderScheduleNotice();
    renderStateNotice();
  } else {
    if (!el('automation-form')) {
      const draft = automationDraft;
      view.innerHTML = `<section class="automations"><button class="link automation-back" type="button" data-back-automations>${icon('arrow')}Automations</button><div class="pagehead"><h1 tabindex="-1">${draft.id ? 'Edit device sync' : 'Sync devices'}</h1></div>
        <form class="panel" id="automation-form" method="post">
          <div class="automation-body"><fieldset class="device-picker" aria-labelledby="automation-devices-title"><legend><span class="device-heading"><span id="automation-devices-title">Devices</span><small id="selected-count" role="status"></small></span></legend>
            <input id="device-filter" type="search" placeholder="Name, room, or type" aria-label="Search devices" aria-controls="automation-device-options" autocomplete="off" spellcheck="false" value="${escape(draft.query)}">
            <div id="automation-device-options" class="device-options">${draft.options.map((device, i) => `<label class="device-option"><input type="checkbox" name="devices" value="${escape(device.id)}" aria-labelledby="automation-option-${i}"${draft.selected.has(device.id) ? ' checked' : ''}><span><strong id="automation-option-${i}"></strong><small></small></span></label>`).join('')}<p class="automation-filter-empty muted" hidden></p></div>
          </fieldset><div><label class="virtual-option"><input type="checkbox" id="create-virtual" aria-controls="virtual-name-field"${draft.virtual ? ' checked' : ''}>Create virtual synchronized device</label>
          <div id="virtual-name-field" hidden><input id="virtual-name" placeholder="Virtual device name" aria-label="Virtual device name" autocomplete="off" maxlength="64" value="${escape(draft.name)}"></div></div>
          ${automationNotice}</div><footer class="automation-footer"><button class="soft" type="button" data-cancel-automation>Cancel</button><button class="primary" type="submit" data-save-automation>${draft.id ? 'Save changes' : 'Save automation'}</button></footer>
        </form></section>`;
      filterAutomationDevices();
    }
    updateAutomationEditor();
  }
  text('automation-status', automationPending && mutation === automationPending ? 'Checking the automation change…' : '');
  text('automation-error', automationError);
  view.querySelector('[data-check-automation]').hidden = !automationPending?.ack || !!mutation;
  view.querySelector('[data-dismiss-automation]').hidden = !automationPending || !!mutation;
}

const statePath = 'state-automations';
const stateRuleLimit = 16;
const stateProperties = {
  temperature_c:{label:'Temperature', type:'temperature'},
  outdoor_temperature_c:{label:'Outdoor temperature', type:'temperature'},
  humidity_percent:{label:'Humidity', type:'percent'},
  on:{label:'Power', type:'boolean'},
  power_on:{label:'Power', type:'boolean'},
  setpoint_c:{label:'Setpoint', type:'temperature'},
};
const stateOperators = {
  less_than:['Less than', 'Runs on every fresh reading below the value, even if the reading hasn’t changed.'],
  goes_below:['Goes below', 'Runs on the first reading below the value. It can’t run again until a reading goes strictly above the value. A reading exactly at the value doesn’t reset it.'],
  greater_than:['Greater than', 'Runs on every fresh reading above the value, even if the reading hasn’t changed.'],
  goes_above:['Goes above', 'Runs on the first reading above the value. It can’t run again until a reading goes strictly below the value. A reading exactly at the value doesn’t reset it.'],
  equal:['Equal to', 'The new reading matches the value exactly and the previous reading didn’t.'],
  not_equal:['Not equal to', 'The previous reading matched the value exactly and the new reading doesn’t.'],
  any_change:['Any change', 'The new reading differs from the previous one. No comparison value needed.'],
};
const stateActions = {on:'Turn on', off:'Turn off'};
const stateResult = {confirmed:'Confirmed', unconfirmed:'Unconfirmed', conflict:'Conflict'};
const stateOperatorKeys = property => !Object.hasOwn(stateProperties, property) ? [] : stateProperties[property].type === 'boolean' ?
  ['equal', 'not_equal', 'any_change'] : Object.keys(stateOperators);
const validStateRule = rule => rule && validKey(rule.source_id) && validKey(rule.target_id) && rule.source_id !== rule.target_id &&
  stateOperatorKeys(rule.property).includes(rule.operator) && typeof rule.on === 'boolean' && (rule.operator === 'any_change' ?
    rule.value === null : stateProperties[rule.property].type === 'boolean' ? typeof rule.value === 'boolean' : Number.isFinite(rule.value));
const validStateRecord = row => row && validKey(row.id) && Number.isSafeInteger(row.revision) && row.revision > 0 &&
  validKey(row.name) && typeof row.enabled === 'boolean' && Array.isArray(row.rules) && row.rules.length && row.rules.every(validStateRule) &&
  (row.last === null || (row.last && validInstant(row.last.at) && Object.hasOwn(stateResult, row.last.outcome) &&
    Number.isSafeInteger(row.last.rule) && row.last.rule >= 0 && row.last.rule < row.rules.length && typeof row.last.on === 'boolean'));
const uniqueStateIds = rows => new Set(rows.map(row => row.id)).size === rows.length;
const validStateDevice = device => device && validKey(device.id) && validKey(device.name) &&
  (device.room === null || typeof device.room === 'string') && Array.isArray(device.properties) &&
  device.properties.every(property => typeof property === 'string') && Array.isArray(device.actions) &&
  device.actions.every(action => typeof action === 'string');
const stateDevice = id => stateCatalog?.devices.find(device => device.id === id);
const stateDeviceLabel = device => `${device.name}${device.room ? ` · ${device.room}` : ''}`;
const stateSources = () => stateCatalog.devices.filter(device => device.properties.some(property => Object.hasOwn(stateProperties, property)));
const stateTargets = source => stateCatalog.devices.filter(device => device.id !== source && device.actions.some(action => Object.hasOwn(stateActions, action)));
const stateRuleBody = ({source_id, property, operator, value, target_id, on}) => ({source_id, property, operator, value, target_id, on});
const stateBody = ({name, enabled, rules}) => ({name, enabled, rules:rules.map(stateRuleBody)});
function stateDecimalRatio(entry) {
  const [mantissa, exponent = '0'] = entry.toLowerCase().split('e');
  const places = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent);
  const digits = BigInt(mantissa.replace('.', ''));
  return places > 0 ? [digits, 10n ** BigInt(places)] : [digits * 10n ** BigInt(-places), 1n];
}

function stateRoundedRatio(numerator, denominator) {
  // Every binary64 rounding midpoint lies on the 10^-1075 decimal grid.
  // Keep one sticky digit beyond that grid to distinguish a tie from just above it.
  const magnitude = numerator < 0n ? -numerator : numerator;
  const scaled = magnitude * 10n ** 1075n;
  const digits = scaled / denominator;
  const sticky = scaled % denominator === 0n ? '0' : '1';
  return Number(`${numerator < 0n ? '-' : ''}${digits}${sticky}e-1076`);
}

function stateCelsius(entry, number, units) {
  if (units !== 'F' || !Number.isFinite(number)) return number;
  if (number === 0) return -160 / 9; // Includes entries tiny enough to underflow as Fahrenheit.
  const [digits, scale] = stateDecimalRatio(entry);
  return stateRoundedRatio(5n * digits - 160n * scale, 9n * scale);
}
function stateDegrees(value, units) {
  if (units !== 'F' || !Number.isFinite(value)) return value;
  const [digits, scale] = stateDecimalRatio(String(value));
  // C × 9/5 + 32 terminates in decimal. Prefer the shorter number spelling
  // only if re-entering it would reproduce the stored Celsius threshold.
  const numerator = 18n * digits + 320n * scale;
  const places = String(scale).length;
  const magnitude = String(numerator < 0n ? -numerator : numerator).padStart(places + 1, '0');
  const fraction = magnitude.slice(-places).replace(/0+$/, '');
  const exact = `${numerator < 0n ? '-' : ''}${magnitude.slice(0, -places)}${fraction ? `.${fraction}` : ''}`;
  const number = Number(exact), shorter = String(number);
  return shorter.length < exact.length && stateCelsius(shorter, number, 'F') === value ? shorter : exact;
}
const stateEntry = (value, property, units) => value === null ? '' : typeof value === 'boolean' ? (value ? 'on' : 'off') :
  String(stateProperties[property]?.type === 'temperature' ? stateDegrees(value, units) : value);
const newStateRule = (rule = {source_id:'', property:'', operator:'', value:null, target_id:'', on:null}) =>
  ({...stateRuleBody(rule), units:'F', entry:stateEntry(rule.value, rule.property, 'F')});
const hasStatePair = () => stateSources().some(device => stateTargets(device.id).length);
const stateIsLocked = () => !!(mutation || statePending || stateLoading);
const stateRuleSupported = rule => stateDevice(rule.source_id)?.properties.includes(rule.property) &&
  stateDevice(rule.target_id)?.actions.includes(rule.on ? 'on' : 'off');
const stateNotice = `<div class="automation-notice"><p id="state-status" class="muted" role="status"></p><p id="state-error" class="error" role="alert"></p>
  <div class="automation-actions"><button class="soft" type="button" data-check-state hidden>Check again</button><button class="soft" type="button" data-dismiss-state hidden>Close without confirmation</button></div></div>`;

function stateAutomationRows() {
  return (stateCatalog?.automations ?? []).map(row => {
    const toggle = row.enabled ? 'Pause' : 'Resume';
    const rules = row.rules.map(rule => {
      const source = stateDevice(rule.source_id)?.name ?? 'Unavailable device';
      const target = stateDevice(rule.target_id)?.name ?? 'Unavailable device';
      const property = stateProperties[rule.property];
      const value = rule.value === null ? '' : typeof rule.value === 'boolean' ? (rule.value ? ' On' : ' Off') :
        property.type === 'temperature' ? ` ${stateDegrees(rule.value, 'F')} °F (${rule.value} °C)` : ` ${rule.value}%`;
      return `<small>When ${escape(source)} · ${property.label} · ${stateOperators[rule.operator][0]}${escape(value)} → ${stateActions[rule.on ? 'on' : 'off']} ${escape(target)}</small>`;
    }).join('');
    const last = row.last;
    const result = last ? `${stateResult[last.outcome]} · Rule ${last.rule + 1} · ${stateActions[last.on ? 'on' : 'off']} · <time datetime="${escape(last.at)}">${escape(new Date(last.at).toLocaleString())}</time>` : 'No runs yet';
    const canToggle = !stateIsLocked() && (row.enabled || row.rules.every(stateRuleSupported));
    return `<div class="item schedule-item state-item"><span class="symbol">${icon('state')}</span><div class="itemtext"><div class="automation-name"><strong>${escape(row.name)}</strong><small class="automation-status${row.enabled ? ' enabled' : ''}">${row.enabled ? 'Enabled' : 'Paused'}</small></div><small>Device state</small><div class="state-summaries">${rules}</div><small>Last result: ${result}</small></div>${owner() ?
      `<div class="automation-actions"><button class="soft" type="button" data-toggle-state="${escape(row.id)}" aria-label="${toggle} ${escape(row.name)}" aria-disabled="${!canToggle}"${!canToggle && !stateIsLocked() ? ' title="Edit unavailable rules before resuming"' : ''}>${toggle}</button><button class="soft" type="button" data-edit-state="${escape(row.id)}" aria-label="Edit ${escape(row.name)}" aria-disabled="${stateIsLocked()}">Edit</button></div>` : ''}</div>`;
  }).join('');
}

function renderStateNotice() {
  text('state-error', stateError);
  text('state-status', statePending && mutation === statePending ? 'Checking the automation change…' : '');
  view.querySelector('[data-check-state]').hidden = !statePending || !!mutation;
  view.querySelector('[data-dismiss-state]').hidden = !statePending || !!mutation;
}

function stateOptions(entries, selected, placeholder = '') {
  const missing = selected && !entries.some(([id]) => id === selected);
  return `<option value="" disabled${!selected || missing ? ' selected' : ''}>${missing && placeholder ? 'Saved choice unavailable' : placeholder}</option>${
    entries.map(([id, label]) => `<option value="${escape(id)}"${id === selected ? ' selected' : ''}>${escape(label)}</option>`).join('')}`;
}

function stateSelect(name, label, entries, value, placeholder = '', enabled = true, describedBy = '') {
  return `<label class="schedule-field"><span>${label}</span><select name="${name}" required${enabled ? '' : ' disabled'}${describedBy ? ` aria-describedby="${describedBy}"` : ''}>${stateOptions(entries, value, placeholder)}</select></label>`;
}

function stateRuleMarkup(rule, index) {
  const sources = stateSources().map(device => [device.id, stateDeviceLabel(device)]);
  const source = stateDevice(rule.source_id);
  const props = [...new Set(source?.properties)].filter(key => Object.hasOwn(stateProperties, key)).map(key => [key, stateProperties[key].label]);
  const operators = props.some(([key]) => key === rule.property) ? stateOperatorKeys(rule.property).map(key => [key, stateOperators[key][0]]) : [];
  const targets = stateTargets(rule.source_id).map(device => [device.id, stateDeviceLabel(device)]);
  const target = targets.some(([id]) => id === rule.target_id) && stateDevice(rule.target_id);
  const actions = [...new Set(target?.actions)].filter(key => Object.hasOwn(stateActions, key)).map(key => [key, stateActions[key]]);
  const type = stateProperties[rule.property]?.type;
  const chosen = operators.some(([key]) => key === rule.operator);
  const showValue = rule.operator !== 'any_change' && chosen;
  const temperature = type === 'temperature';
  const hintId = chosen ? `state-hint-${index}` : '';
  const hint = chosen ? `<p class="state-hint muted" id="${hintId}">${stateOperators[rule.operator][1]}${temperature && ['equal', 'not_equal'].includes(rule.operator) ?
    ' Temperatures are compared before rounding, so a reading shown as 32°F could be 32.4°F and not match 32°F.' : ''}</p>` : '';
  const value = type === 'boolean' ? stateSelect('value', 'Value', [['on', 'On'], ['off', 'Off']], rule.entry, 'Choose value') :
    `<div class="state-value"><label class="schedule-field"><span>Value${temperature ? '' : ' (%)'}</span><input name="value" type="number" inputmode="decimal" step="any"${temperature ? '' : ' min="0" max="100"'} required value="${escape(rule.entry)}"></label>${temperature ?
      stateSelect('units', 'Units', [['F', '°F'], ['C', '°C']], rule.units) : ''}</div>`;
  return `<section class="state-rule" data-state-rule="${index}" aria-labelledby="state-rule-title-${index}"><header class="state-rulehead"><h3 id="state-rule-title-${index}">Rule ${index + 1}</h3>${
    stateDraft.rules.length > 1 ? `<button type="button" class="ghost icon" data-remove-state-rule="${index}" aria-label="Remove rule ${index + 1}">${icon('close')}</button>` : ''}</header><div class="state-line state-when"><h4>When</h4>${
    stateSelect('source_id', 'Source device', sources, rule.source_id, 'Choose device')}${
    stateSelect('property', 'Property', props, rule.property, 'Choose property', !!props.length)}${
    stateSelect('operator', 'Changes how?', operators, rule.operator, '', !!operators.length, hintId)}${showValue ? value : ''}${hint}</div><div class="state-line state-then"><h4>Then</h4>${
    stateSelect('target_id', 'Target device', targets, rule.target_id, 'Choose device', !!source && !!targets.length)}${
    stateSelect('on', 'Action', actions, rule.on === null ? '' : rule.on ? 'on' : 'off', 'Choose action', !!actions.length)}</div></section>`;
}

function renderStateRules(index) {
  const container = el('state-rule-list');
  container.innerHTML = stateDraft.rules.map(stateRuleMarkup).join('');
  view.querySelector('[data-add-state-rule]').disabled = stateDraft.rules.length >= stateRuleLimit;
  container.children[index]?.querySelector('[name="source_id"]')?.focus();
}

function renderStateEditor() {
  const heading = stateEditor ? 'Edit device state automation' : 'Device state automation';
  const back = `<button class="link automation-back" type="button" data-back-state>${icon('arrow')}Automations</button>`;
  const row = stateCatalog?.automations.find(row => row.id === stateEditor);
  if (!stateDraft && !stateLoading && stateCatalog && (!stateEditor || row)) {
    stateDraft = {name:row?.name ?? '', enabled:row?.enabled ?? false, revision:row?.revision, rules:row ? row.rules.map(newStateRule) : [newStateRule()]};
  }
  if (!stateDraft) {
    view.innerHTML = `<section class="automations state-editor">${back}<div class="pagehead"><h1 tabindex="-1">${heading}</h1></div>${stateLoading ?
      '<p class="muted" role="status">Loading device state automations…</p>' : !stateCatalog ? '<button class="soft" type="button" data-retry-state>Retry device state automations</button>' :
      '<p class="muted">This automation is unavailable.</p>'}${stateNotice}</section>`;
  } else if (!el('state-automation-form')) {
    view.innerHTML = `<section class="automations state-editor">${back}<div class="pagehead"><div><h1 tabindex="-1">${heading}</h1><p>When a property changes on one device, run an action on another.</p></div></div>
      <form class="panel" id="state-automation-form" method="post"><div class="state-body"><fieldset id="state-fields">
        <label class="schedule-field"><span>Name</span><input id="state-name" name="name" value="${escape(stateDraft.name)}" maxlength="64" placeholder="Automation name" required></label>
        ${hasStatePair() ? '' : '<p class="muted">A device state rule needs a readable source and a different device that supports on or off.</p>'}
        <h2>Rules</h2>
        <div id="state-rule-list"></div><div><button class="soft" type="button" data-add-state-rule>${icon('plus')}Add rule</button></div></fieldset>${stateNotice}</div>
        <footer class="automation-footer"><button type="button" class="soft" data-back-state>Cancel</button><button type="submit" class="primary" data-save-state>${stateEditor ? 'Save changes' : 'Save automation'}</button></footer></form></section>`;
    renderStateRules();
  }
  if (stateDraft) {
    el('state-fields').disabled = stateIsLocked();
    view.querySelector('[data-save-state]').disabled = stateIsLocked() || !hasStatePair() || !!stateDraft.stale;
  }
  view.querySelectorAll('[data-back-state]').forEach(button => { button.disabled = !!(mutation || statePending); });
  renderStateNotice();
}

async function readStateCatalog() {
  const result = await api(statePath);
  if (!Array.isArray(result?.automations) || !result.automations.every(validStateRecord) || !uniqueStateIds(result.automations) ||
      !Array.isArray(result.devices) || !result.devices.every(validStateDevice) || !uniqueStateIds(result.devices)) {
    throw new Error('The server returned an invalid device state automation list.');
  }
  return result;
}

async function loadStateAutomations() {
  if (!profile || stateIsLocked()) return;
  const turn = generation;
  stateLoading = true;
  stateError = '';
  if (page === 'automations') render();
  try {
    const result = await readStateCatalog();
    if (turn === generation) stateCatalog = result;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    stateError = 'Could not load device state automations.';
  } finally {
    if (turn === generation) {
      stateLoading = false;
      if (page === 'automations') render();
    }
  }
}

function editStateAutomation(id = '') {
  if (!owner() || stateIsLocked() || !stateCatalog || (id && !stateCatalog.automations.some(row => row.id === id))) return;
  navigate({page:'automations', state:id}, {parent:location.hash});
}

async function saveStateAutomation(write) {
  if (!owner() || page !== 'automations' || mutation || stateLoading || (write ? statePending : !statePending)) return;
  const operation = write ?? statePending, turn = generation;
  const matches = row => validStateRecord(row) && (operation.id ? row.id === operation.id : !stateCatalog?.automations.some(item => item.id === row.id)) &&
    JSON.stringify(stateBody(row)) === JSON.stringify(stateBody(operation.body)) &&
    row.revision === (operation.revision ?? (operation.body.revision ?? 0) + 1);
  statePending = mutation = operation;
  stateError = '';
  controlRevision++;
  render();
  let verified = false;
  try {
    if (write) {
      const row = await api(write.id ? `${statePath}/${encodeURIComponent(write.id)}` : statePath, write.id ? 'PUT' : 'POST', write.body);
      if (turn !== generation) return;
      if (!matches(row)) throw new Error('Unexpected acknowledgement.');
      operation.id = row.id;
      operation.revision = row.revision;
    }
    const result = await readStateCatalog();
    if (turn !== generation) return;
    if (!operation.id) {
      stateCatalog = result;
      throw new Error('The server did not identify the new automation.');
    }
    const row = result.automations.find(item => item.id === operation.id);
    if (!matches(row)) throw new Error('The saved automation did not match the requested change.');
    stateCatalog = result;
    statePending = null;
    verified = true;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    const rejected = write && operation.revision === undefined && e.hasServerError && [400, 403, 404, 409, 422].includes(e.status);
    if (rejected) {
      statePending = null;
      if (e.status === 409) {
        if (operation.draft) operation.draft.stale = true;
        stateError = operation.draft ? 'This automation changed elsewhere. Return to Automations and reopen it before saving.' :
          'This automation changed elsewhere. Review its current settings before trying again.';
        try {
          const result = await readStateCatalog();
          if (turn === generation) stateCatalog = result;
        } catch (failure) {
          if (turn === generation && failure.status === 401) return refresh(true);
        }
      } else stateError = message(e);
    } else {
      stateError = operation.id ? 'Could not confirm the device state automation change. Check again to read it without repeating the write.' :
        'Could not confirm which automation was created. Check the automation list before creating it again.';
    }
  } finally {
    if (turn === generation) {
      mutation = null;
      if (verified && operation.draft === stateDraft && stateEditor !== null && page === 'automations') {
        stateReturnId = operation.id;
        returnTo({page:'automations'});
      } else {
        render();
        if (page === 'automations' && el('state-error') && (stateEditor === null || operation.draft === stateDraft)) {
          if (statePending) view.querySelector('[data-check-state]')?.focus();
          else if (!operation.draft) focusStateButton('toggleState', operation.id);
        }
      }
    }
  }
}

function focusStateButton(key, id) {
  [...view.querySelectorAll('[data-new-automation], [data-edit-state], [data-toggle-state]')].find(button => button.dataset[key] === id)?.focus();
}

function changeStateRule(target) {
  const card = target.closest('[data-state-rule]');
  if (!card || !stateDraft || stateIsLocked()) return;
  const index = Number(card.dataset.stateRule), rule = stateDraft.rules[index];
  const {name, value} = target;
  if (name === 'value') {
    rule.entry = value;
    const type = stateProperties[rule.property].type;
    const number = target.valueAsNumber;
    rule.value = !value ? null : type === 'boolean' ? value === 'on' : type === 'temperature' ? stateCelsius(value, number, rule.units) : number;
    return;
  }
  if (name === 'units') {
    rule.units = value;
    rule.entry = stateEntry(rule.value, rule.property, value);
  } else if (name === 'source_id') {
    rule.source_id = value;
    if (!stateDevice(value)?.properties.includes(rule.property)) {
      rule.property = rule.operator = rule.entry = '';
      rule.value = null;
    }
    if (rule.target_id === value) { rule.target_id = ''; rule.on = null; }
  } else if (name === 'property') {
    if (rule.property !== value) { rule.value = null; rule.entry = ''; }
    rule.property = value;
    if (!stateOperatorKeys(value).includes(rule.operator)) rule.operator = '';
  } else if (name === 'operator') {
    rule.operator = value;
    if (value === 'any_change') { rule.value = null; rule.entry = ''; }
  } else if (name === 'target_id') {
    rule.target_id = value;
    if (!stateDevice(value)?.actions.includes(rule.on ? 'on' : 'off')) rule.on = null;
  } else if (name === 'on') {
    rule.on = value === '' ? null : value === 'on';
    return;
  } else return;
  card.outerHTML = stateRuleMarkup(rule, index);
  el('state-rule-list').children[index]?.querySelector(`[name="${name}"]`)?.focus({preventScroll:true});
}

function submitStateAutomation(form) {
  if (!owner() || !stateDraft || stateEditor === null || stateIsLocked() || stateDraft.stale) return;
  const name = form.elements.name.value.trim();
  if (!name) {
    text('state-error', 'Enter a name for this automation.');
    form.elements.name.focus();
    return;
  }
  if (new TextEncoder().encode(name).length > 120) {
    text('state-error', 'Enter a shorter name for this automation.');
    form.elements.name.focus();
    return;
  }
  const body = stateBody({...stateDraft, name});
  const incomplete = body.rules.findIndex(rule => !validStateRule(rule) || !stateRuleSupported(rule));
  if (incomplete !== -1) {
    text('state-error', `Complete the source, condition and action for rule ${incomplete + 1}.`);
    el('state-rule-list').children[incomplete]?.querySelector('[name="source_id"]')?.focus();
    return;
  }
  if (stateEditor) body.revision = stateDraft.revision;
  saveStateAutomation({id:stateEditor || null, draft:stateDraft, body});
}

const scheduleRepeats = {daily:'Every day', weekdays:'Weekdays', weekends:'Weekends'};
const solarGroups = [
  ['Morning', [
    ['astronomical_night_end', 'Astronomical night ends', 'The sun reaches 18° below the horizon, rising.'],
    ['civil_dawn', 'Civil dawn', 'Civil twilight begins before sunrise.'],
    ['am_golden_hour_start', 'AM golden hour start', 'Sun reaches 4° below the horizon, rising.'],
    ['sunrise', 'Sunrise'],
    ['am_golden_hour_end', 'AM golden hour end', 'Sun reaches 6° above the horizon, rising.'],
  ]],
  ['Midday', [['solar_noon', 'Solar noon', 'The sun crosses the local meridian.']]],
  ['Evening', [
    ['pm_golden_hour_start', 'PM golden hour start', 'Sun reaches 6° above the horizon, setting.'],
    ['sunset', 'Sunset'],
    ['pm_golden_hour_end', 'PM golden hour end', 'Sun reaches 4° below the horizon, setting.'],
    ['civil_dusk', 'Civil dusk', 'Civil twilight ends after sunset.'],
  ]],
  ['Night', [
    ['astronomical_night_start', 'Astronomical night begins', 'The sun reaches 18° below the horizon, setting. This doesn’t account for moonlight or artificial light.'],
    ['solar_midnight', 'Solar midnight', 'The sun crosses the opposite meridian. For exactly 12:00 AM, choose Time.'],
  ]],
];
const solarDetails = new Map(solarGroups.flatMap(([, entries]) => entries.map(([id, name, note]) => [id, {name, note}])));
const scheduleLocationPath = 'settings/schedule-location';
const homeZone = () => scheduleLocation?.location?.time_zone ?? scheduleReadZone;
const validClockTime = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const validInstant = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validScheduleKind = value => value === 'time' || solarDetails.has(value);
const validScheduleRun = (run, last = false) => run === null || (run && validInstant(run.at) &&
  validScheduleKind(run.kind) && typeof run.on === 'boolean' && (!last || ['confirmed', 'unconfirmed'].includes(run.outcome)));
const validSchedule = row => row && validKey(row.id) && validKey(row.name) && validKey(row.device_id) &&
  Object.hasOwn(scheduleRepeats, row.repeat) && typeof row.enabled === 'boolean' && Array.isArray(row.rules) && row.rules.length > 0 &&
  row.rules.every(rule => rule && typeof rule.on === 'boolean' && Array.isArray(rule.triggers) && rule.triggers.length > 0 &&
    rule.triggers.every(trigger => trigger && validScheduleKind(trigger.kind) && (trigger.kind !== 'time' || validClockTime(trigger.time)))) &&
  validScheduleRun(row.next) && validScheduleRun(row.last, true);
const eligibleScheduleDevice = device => hasDeviceHistory(device) && ['plug', 'switch', 'light'].includes(device.kind) && typeof device.on === 'boolean';
const clockTrigger = (time = '18:00') => ({kind:'time', time});
const newScheduleRule = () => ({on:true, triggers:[clockTrigger()]});
const scheduleBody = ({name, device_id, repeat, enabled, rules}) => ({name, device_id, repeat, enabled,
  rules:rules.map(({on, triggers}) => ({on, triggers:triggers.map(({kind, time}) => kind === 'time' ? clockTrigger(time) : {kind})}))});
const clockLabel = (at, zone) => new Intl.DateTimeFormat('en-US', {timeZone:zone, hour:'numeric', minute:'2-digit'}).format(new Date(at));
const triggerLabel = trigger => trigger.kind === 'time' ? `Time · ${clockLabel(`2000-01-01T${trigger.time}:00Z`, 'UTC')}` : solarDetails.get(trigger.kind).name;
const scheduleNotice = '<div class="schedule-notice automation-notice"><p id="schedule-error" class="error" role="alert"></p><div class="automation-actions"><button class="soft" type="button" data-check-schedule hidden>Check again</button><button class="soft" type="button" data-dismiss-schedule hidden>Close without confirmation</button></div></div>';

function scheduleRows() {
  const runTime = at => {
    const zone = homeZone();
    const label = new Intl.DateTimeFormat('en-US', {timeZone:zone ?? 'UTC', weekday:'short', month:'short', day:'numeric', hour:'numeric', minute:'2-digit', ...(!zone && {timeZoneName:'short'})}).format(new Date(at));
    return `<time datetime="${escape(at)}">${escape(label)}</time>`;
  };
  const label = run => `${solarDetails.has(run.kind) ? `${solarDetails.get(run.kind).name} · ` : ''}${runTime(run.at)}`;
  const locked = !!(mutation || schedulePending || homeLoading || !devices || schedulesLoading);
  return (schedules ?? []).map(row => {
    const target = devices?.find(device => device.id === row.device_id);
    const state = row.enabled ? 'Enabled' : 'Paused', toggle = row.enabled ? 'Pause' : 'Resume';
    const next = !row.enabled ? 'Paused' : row.next ? `${row.next.on ? 'Turn on' : 'Turn off'} · ${label(row.next)}` : 'No upcoming action';
    const last = row.last;
    const lastHeading = last?.outcome === 'confirmed' ? 'Last confirmed result' : 'Last result';
    const result = !last ? 'No runs yet' : `${last.outcome === 'confirmed' ? (last.on ? 'Turned on' : 'Turned off') : `Unconfirmed ${last.on ? 'on' : 'off'}`} · ${label(last)}`;
    return `<div class="item schedule-item"><span class="symbol">${icon('clock')}</span><div class="itemtext"><div class="automation-name"><strong>${escape(row.name)}</strong><small class="schedule-badge${row.enabled ? ' enabled' : ''}">${state}</small></div><small>Scheduled actions · ${escape(target?.name ?? 'Device unavailable')} · ${scheduleRepeats[row.repeat]}</small><dl class="schedule-runinfo"><div class="schedule-next"><dt>Next scheduled action</dt><dd>${next}</dd></div><div><dt>${lastHeading}</dt><dd>${result}</dd></div></dl></div>${owner() ? `<div class="automation-actions"><button class="soft" type="button" data-toggle-schedule="${escape(row.id)}" aria-label="${toggle} ${escape(row.name)}" aria-disabled="${locked}">${toggle}</button><button class="soft" type="button" data-edit-schedule="${escape(row.id)}" aria-label="Edit ${escape(row.name)}" aria-disabled="${locked}">Edit</button></div>` : ''}</div>`;
  }).join('');
}

function renderScheduleNotice() {
  text('schedule-error', scheduleError);
  view.querySelector('[data-check-schedule]').hidden = !schedulePending?.id || !!mutation;
  view.querySelector('[data-dismiss-schedule]').hidden = !schedulePending || !!mutation;
}

function renderScheduleEditor() {
  const row = schedules?.find(row => row.id === scheduleEditor);
  const heading = scheduleEditor ? 'Edit scheduled actions' : 'Scheduled actions';
  const back = `<button class="link automation-back" type="button" data-back-schedule>${icon('arrow')}Automations</button>`;
  if (!scheduleDraft && schedules && devices && (!scheduleEditor || row) && !schedulesLoading) {
    scheduleDraft = row ? scheduleBody(row) : {name:'', device_id:'', repeat:'daily', enabled:true, rules:[newScheduleRule()]};
  }
  if (!scheduleDraft) {
    view.innerHTML = `<section class="automations schedule-editor">${back}<div class="pagehead"><h1 tabindex="-1">${heading}</h1></div>${
      schedulesLoading || homeLoading ? '<p class="muted" role="status">Loading scheduled actions…</p>' :
        !schedules ? '<button class="soft" type="button" data-retry-schedules>Retry scheduled actions</button>' :
        !devices ? retryHome : '<p class="muted">This automation is unavailable.</p>'}${scheduleNotice}</section>`;
  } else if (!el('schedule-form')) {
    const {name, device_id, repeat} = scheduleDraft;
    const options = devices.filter(eligibleScheduleDevice);
    view.innerHTML = `<section class="automations schedule-editor">${back}<div class="pagehead"><h1 tabindex="-1">${heading}</h1></div>
      <form id="schedule-form" class="panel" method="post">
        <div class="schedule-body"><fieldset id="schedule-fields"><div class="schedule-fields">
          <label class="schedule-field"><span>Name</span><input id="schedule-name" name="name" value="${escape(name)}" required maxlength="64" placeholder="Automation name"></label>
          <label class="schedule-field"><span>Device</span><select id="schedule-device" name="device_id" required><option value="">Choose a device</option>${device_id && !options.some(device => device.id === device_id) ? '<option value="" selected disabled>Saved device unavailable</option>' : ''}${options.map(device => `<option value="${escape(device.id)}"${device.id === device_id ? ' selected' : ''}>${escape(device.name)}</option>`).join('')}</select></label>
          <label class="schedule-field"><span>Repeat</span><select id="schedule-repeat" name="repeat">${Object.entries(scheduleRepeats).map(([id, label]) => `<option value="${id}"${id === repeat ? ' selected' : ''}>${label}</option>`).join('')}</select></label>
        </div><div class="schedule-ruleintro"><h2>Rules</h2><p class="muted">Each trigger runs its action independently.</p></div>
        <div id="schedule-rules"></div><div><button type="button" class="soft" data-add-schedule-rule>${icon('plus')}Add rule</button></div></fieldset>
        <div class="schedule-home-note">${icon('sun')}<span id="schedule-home-note"></span><button type="button" class="link" data-open-schedule-location>Home location</button></div>${scheduleNotice}</div>
        <footer class="automation-footer"><button type="button" class="soft" data-back-schedule>Cancel</button><button type="submit" class="primary" data-save-schedule>${scheduleEditor ? 'Save changes' : 'Save automation'}</button></footer>
      </form></section>`;
    renderScheduleRules();
  }
  if (el('schedule-form')) {
    const locked = !!(mutation || schedulePending);
    el('schedule-fields').disabled = locked;
    view.querySelector('[data-save-schedule]').disabled = locked || !devices?.some(eligibleScheduleDevice);
    view.querySelector('[data-open-schedule-location]').disabled = locked;
    for (const button of view.querySelectorAll('[data-back-schedule]')) button.disabled = locked;
    text('schedule-home-note', scheduleLocation?.location?.name ? 'Uses your home location and time zone.' :
      homeZone() ? 'Uses your home time zone. Add a location to use sun events.' : 'Set your home time zone for clock times and a location for sun events.');
  }
  renderScheduleNotice();
}

function schedulePicker(trigger, r, t, noteId) {
  const {kind, time} = trigger, key = `${r}:${t}`, id = `schedule-picker-${r}-${t}`, label = triggerLabel(trigger);
  const choice = ([value, name]) => `<button type="button" data-schedule-solar="${value}" aria-pressed="${kind === value}"><span class="schedule-solar-name">${name}</span><span class="schedule-solar-time" data-solar-time="${value}"></span>${kind === value ? icon('check') : ''}</button>`;
  return `<div class="schedule-trigger-picker"><button type="button" data-schedule-trigger="${key}" popovertarget="${id}" aria-label="Rule ${r + 1} trigger ${t + 1}: ${label}"${noteId ? ` aria-describedby="${noteId}"` : ''}><span>${label}</span>${icon('next')}</button>
    <div id="${id}" class="schedule-picker" popover data-schedule-picker="${key}" role="group" aria-label="Trigger choices">
      <details name="${id}-group"><summary${kind === 'time' ? ' data-current' : ''}><span>Time</span>${icon('next')}</summary><div class="schedule-time-editor"><input type="time" step="60" data-schedule-time disabled value="${time ?? '18:00'}" aria-label="Scheduled time" aria-describedby="${id}-error"><button type="button" data-apply-schedule-time>Set time</button><small id="${id}-error" class="error" hidden>Enter a time.</small></div></details>
      <details name="${id}-group" data-schedule-sun><summary${kind !== 'time' ? ' data-current' : ''}><span>Sun Events</span>${icon('next')}</summary><p class="schedule-solar-context" data-solar-context></p><ul>${solarGroups.map(([group, entries]) => `<li aria-hidden="true">${group}</li>${entries.map(item => `<li>${choice(item)}</li>`).join('')}`).join('')}</ul></details>
    </div></div>`;
}

function renderScheduleRules() {
  const rules = scheduleDraft.rules;
  el('schedule-rules').innerHTML = rules.map(({on, triggers}, r) => `<section class="schedule-rule" aria-labelledby="schedule-rule-title-${r}">
    <header><h3 id="schedule-rule-title-${r}">Rule ${r + 1}</h3><button class="ghost icon" type="button" data-remove-schedule-rule="${r}" aria-label="Remove rule ${r + 1}" title="Remove rule"${rules.length === 1 ? ' disabled' : ''}>${icon('close')}</button></header>
    <div class="schedule-rulebody"><div><p class="muted"><strong>When</strong> any of these happen</p>${triggers.map((trigger, t) => {
      const note = solarDetails.get(trigger.kind)?.note, noteId = `schedule-trigger-note-${r}-${t}`;
      return `${t ? '<small class="schedule-or">or</small>' : ''}<div class="schedule-trigger">${schedulePicker(trigger, r, t, note ? noteId : '')}<button type="button" class="ghost icon" data-remove-schedule-trigger="${r}:${t}" aria-label="Remove trigger ${t + 1} from rule ${r + 1}" title="Remove trigger"${triggers.length === 1 ? ' disabled' : ''}>${icon('close')}</button></div>${note ? `<small class="schedule-trigger-note" id="${noteId}">${note}</small>` : ''}`;
    }).join('')}<button class="link schedule-add-trigger" type="button" data-add-schedule-trigger="${r}">${icon('plus')}Add trigger</button></div>
    <label class="schedule-field"><strong>Do</strong><select data-schedule-action="${r}" aria-label="Rule ${r + 1} action"><option value="true"${on ? ' selected' : ''}>Turn on</option><option value="false"${!on ? ' selected' : ''}>Turn off</option></select></label></div></section>`).join('');
}

function focusScheduleButton(key, value) {
  [...view.querySelectorAll('button')].find(button => button.dataset[key] === String(value))?.focus();
}

function positionSchedulePicker(menu, focus = false) {
  const box = menu.previousElementSibling.getBoundingClientRect(), viewport = document.documentElement, edge = 8;
  const below = viewport.clientHeight - box.bottom - edge * 2, above = box.top - edge * 2;
  const flip = below < 200 && above > below;
  const width = Math.min(Math.max(box.width, 240), viewport.clientWidth - edge * 2);
  for (const [property, value] of Object.entries({
    width:`${width}px`, left:`${Math.max(edge, Math.min(box.left, viewport.clientWidth - width - edge))}px`,
    'max-height':`${Math.max(44, flip ? above : below)}px`, top:flip ? 'auto' : `${box.bottom + 4}px`,
    bottom:flip ? `${viewport.clientHeight - box.top + 4}px` : 'auto',
  })) menu.style.setProperty(property, value);
  if (focus) menu.querySelector('summary[data-current]').focus({preventScroll:true});
}

function renderSolarPreview(group) {
  const preview = scheduleLocation, home = preview?.location;
  const context = group.querySelector('[data-solar-context]');
  if (home?.name && preview.day) {
    const day = new Intl.DateTimeFormat('en-US', {timeZone:'UTC', weekday:'short', month:'short', day:'numeric'}).format(new Date(`${preview.day}T12:00:00Z`));
    context.textContent = `${home.name} · ${day} · Estimated local times`;
  } else context.textContent = preview ? 'Set a home location to see estimated local times.' : 'Estimated local times unavailable.';
  for (const node of group.querySelectorAll('[data-solar-time]')) {
    const at = preview?.events?.[node.dataset.solarTime];
    const time = document.createElement(at ? 'time' : 'span');
    time.className = node.className;
    time.dataset.solarTime = node.dataset.solarTime;
    time.textContent = at ? clockLabel(at, home.time_zone) : home?.name && preview.day ? 'No event today' : '';
    if (at) time.dateTime = at;
    node.replaceWith(time);
  }
}

async function loadSchedules() {
  if (!profile || schedulesLoading || schedulePending || mutation) return;
  const turn = generation;
  schedulesLoading = true;
  scheduleError = '';
  const current = () => turn === generation;
  const previousLocation = scheduleLocation;
  try {
    const [response, preview] = await Promise.allSettled([api('schedules', 'GET', undefined, undefined, true), owner() ? readScheduleLocation() : null]);
    if (!current()) return;
    if (response.reason?.status === 401 || preview.reason?.status === 401) return refresh(true);
    if (preview.value && scheduleLocation === previousLocation) scheduleLocation = preview.value;
    if (response.status === 'rejected') throw response.reason;
    const {data:rows, headers} = response.value;
    if (!Array.isArray(rows) || !rows.every(validSchedule) || new Set(rows.map(row => row.id)).size !== rows.length) throw new Error('The server returned an invalid schedule list.');
    const timeZone = headers.get('X-Roost-Schedule-Time-Zone');
    scheduleReadZone = validScheduleZone(timeZone) ? timeZone : null;
    schedules = rows;
  } catch (e) {
    if (current()) scheduleError = `Could not load scheduled actions. ${message(e)}`;
  } finally {
    if (current()) {
      schedulesLoading = false;
      updateAutomationChooser();
      if (page === 'automations') render();
    }
  }
}

function editSchedule(id = '') {
  if (!owner() || mutation || schedulePending || !schedules || schedulesLoading || !devices || homeLoading) return;
  if (id && !schedules.some(row => row.id === id)) return;
  navigate({page:'automations', schedule:id}, {parent:location.hash});
}

async function saveSchedule(write) {
  if (!owner() || page !== 'automations' || mutation || (write ? schedulePending || schedulesLoading : !schedulePending?.id)) return;
  const operation = write ?? schedulePending, turn = generation;
  const matches = row => validSchedule(row) && (!operation.id || row.id === operation.id) &&
    JSON.stringify(scheduleBody(row)) === JSON.stringify(operation.body);
  schedulePending = mutation = operation;
  scheduleError = '';
  controlRevision++;
  render();
  let verified = false;
  try {
    if (write) {
      const row = await api(write.id ? `schedules/${encodeURIComponent(write.id)}` : 'schedules', write.id ? 'PUT' : 'POST', write.body);
      if (turn !== generation) return;
      if (!matches(row)) throw new Error('The server did not return the expected schedule.');
      operation.id = row.id;
      operation.ack = true;
    }
    const row = await api(`schedules/${encodeURIComponent(operation.id)}`);
    if (turn !== generation) return;
    if (!matches(row)) throw new Error('The saved schedule did not match the requested change.');
    schedules = schedules?.some(item => item.id === row.id) ? schedules.map(item => item.id === row.id ? row : item) : [...(schedules ?? []), row];
    schedulePending = null;
    verified = true;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    const rejected = write && !operation.ack && e.hasServerError && [400, 403, 404, 409, 422].includes(e.status);
    if (rejected) schedulePending = null;
    scheduleError = rejected ? message(e) : `Could not confirm the schedule change. ${message(e)}${operation.id ? '' : ' Check the schedule list before creating it again.'}`;
  } finally {
    if (turn === generation) {
      mutation = null;
      if (verified && scheduleEditor !== null && scheduleDraft === operation.draft && page === 'automations') {
        scheduleReturnId = operation.id;
        returnTo({page:'automations'});
      } else {
        render();
        if (page === 'automations' && el('schedule-error')) {
          if (verified) focusScheduleButton(operation.draft ? 'editSchedule' : 'toggleSchedule', operation.id);
          else if (schedulePending) view.querySelector(operation.id ? '[data-check-schedule]' : '[data-dismiss-schedule]')?.focus();
        }
      }
    }
  }
}

function validScheduleZone(zone) {
  if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(zone) || zone.length > 128) return false;
  try { new Intl.DateTimeFormat('en-US', {timeZone:zone}); return true; }
  catch { return false; }
}

async function readScheduleLocation() {
  const preview = await api(scheduleLocationPath);
  const {location:home, day, events} = preview;
  const validHome = home === null || (home && validScheduleZone(home.time_zone) &&
    (home.name === null ? home.latitude === null && home.longitude === null :
      validKey(home.name) && Number.isFinite(home.latitude) && Math.abs(home.latitude) <= 90 && Number.isFinite(home.longitude) && Math.abs(home.longitude) <= 180));
  if (!validHome || (day !== null && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !validInstant(`${day}T12:00:00Z`))) ||
    !events || typeof events !== 'object' || Array.isArray(events) ||
    !Object.entries(events).every(([kind, at]) => solarDetails.has(kind) && (at === null || (home?.name && validInstant(at))))) {
    throw new Error('The server returned invalid home location settings.');
  }
  return preview;
}

function updateScheduleLocationDialog() {
  const state = scheduleLocationDialog, form = el('schedule-location-form');
  const show = form.elements.include_location.checked;
  el('schedule-coordinates').hidden = !show;
  for (const name of ['name', 'latitude', 'longitude']) {
    form.elements[name].disabled = !show;
    form.elements[name].required = show;
  }
  el('schedule-location-fields').disabled = state.busy || !state.loaded || !!state.pending;
  el('schedule-location-loading').hidden = !state.busy;
  el('schedule-location-loading').textContent = state.pending ? 'Checking home location…' : 'Loading home location…';
  form.querySelector('[data-save-schedule-location]').hidden = !state.loaded || !!state.pending;
  form.querySelector('[data-check-schedule-location]').hidden = state.busy || (state.loaded && !state.pending);
  for (const button of el('schedule-location').querySelectorAll('[data-close-schedule-location]')) button.disabled = state.busy && !!state.pending;
}

function openScheduleLocation(launcher) {
  if (!owner() || mutation || scheduleLocationDialog) return;
  const form = el('schedule-location-form');
  form.reset();
  text('schedule-location-error');
  scheduleLocationDialog = {launcher, origin:location.hash, loaded:false, busy:false, pending:null};
  el('schedule-location').showModal();
  el('schedule-location-title').focus();
  void updateScheduleLocation();
}

function closeScheduleLocation(restore = true) {
  const state = scheduleLocationDialog;
  scheduleLocationDialog = null;
  el('schedule-location').close();
  el('schedule-location-form').reset();
  if (restore && state?.origin === location.hash) {
    (state.launcher.isConnected ? state.launcher : view.querySelector('[data-open-schedule-location]'))?.focus();
  }
}

async function updateScheduleLocation(body) {
  const state = scheduleLocationDialog, form = el('schedule-location-form');
  if (!state || state.busy || !owner() || (body && (!state.loaded || state.pending || mutation))) return;
  const turn = generation, current = () => turn === generation && scheduleLocationDialog === state;
  const expected = body ?? state.pending;
  if (body) {
    state.pending = body;
    mutation = state;
    controlRevision++;
  }
  state.busy = true;
  text('schedule-location-error');
  updateScheduleLocationDialog();
  let saved = false;
  try {
    if (body) await api(scheduleLocationPath, 'PUT', body);
    if (!current()) return;
    const preview = await readScheduleLocation();
    if (!current()) return;
    scheduleLocation = preview;
    if (expected) {
      if (!preview.location || !Object.entries(expected).every(([key, value]) => preview.location[key] === value)) {
        throw new Error('The saved home location did not match the requested change.');
      }
      saved = true;
    } else {
      for (const key of ['name', 'latitude', 'longitude', 'time_zone']) form.elements[key].value = preview.location?.[key] ?? '';
      form.elements.include_location.checked = !!preview.location?.name;
      state.loaded = true;
    }
  } catch (e) {
    if (!current()) return;
    if (e.status === 401) return refresh(true);
    const rejected = body && e.hasServerError && [400, 403, 422].includes(e.status);
    if (rejected) state.pending = null;
    text('schedule-location-error', expected && !rejected ? `Could not confirm the home location change. ${message(e)}` : message(e));
  } finally {
    if (turn === generation && mutation === state) mutation = null;
    if (current()) {
      state.busy = false;
      if (saved) {
        if (scheduleEditor !== null) scheduleError = '';
        render();
        closeScheduleLocation();
      } else {
        updateScheduleLocationDialog();
        if (!state.loaded || state.pending) form.querySelector('[data-check-schedule-location]').focus();
        else if (document.activeElement === el('schedule-location-title')) form.elements.time_zone.focus();
      }
    } else if (turn === generation && body) render();
  }
}

function chooseScheduleTrigger(menu, trigger) {
  if (!scheduleDraft || mutation || schedulePending) return;
  const key = menu.dataset.schedulePicker, [r, t] = key.split(':');
  scheduleDraft.rules[r].triggers[t] = trigger;
  menu.hidePopover();
  renderScheduleRules();
  focusScheduleButton('scheduleTrigger', key);
}

function applyScheduleTime(menu) {
  const input = menu.querySelector('[data-schedule-time]');
  if (!validClockTime(input.value) || !input.validity.valid) {
    input.setAttribute('aria-invalid', 'true');
    menu.querySelector('.schedule-time-editor .error').hidden = false;
    input.focus();
    return;
  }
  chooseScheduleTrigger(menu, clockTrigger(input.value));
}

function filterAutomationDevices() {
  const query = wordsIn(automationDraft.query);
  let visible = 0;
  view.querySelectorAll('.device-option').forEach((row, i) => {
    const device = automationDraft.options[i];
    const detail = `${roomFor(device)} · ${provider(device)} ${syncKinds[device.kind]}`;
    const words = wordsIn(`${device.name} ${detail}`);
    row.hidden = !query.every(part => words.some(word => wordMatches(part, word)));
    if (row.hidden) return;
    visible++;
    row.querySelector('strong').innerHTML = highlighted(device.name, query);
    row.querySelector('small').innerHTML = highlighted(detail, query);
  });
  const empty = view.querySelector('.automation-filter-empty');
  empty.hidden = visible > 0;
  empty.textContent = automationDraft.options.length ? 'No matching devices.' : 'No eligible devices.';
}

function updateAutomationEditor() {
  const draft = automationDraft;
  const locked = !!mutation || !!automationPending;
  text('selected-count', `${draft.selected.size} selected`);
  el('virtual-name-field').hidden = !draft.virtual;
  el('virtual-name').disabled = locked || !draft.virtual;
  el('virtual-name').required = draft.virtual;
  el('create-virtual').disabled = el('device-filter').disabled = locked;
  for (const button of view.querySelectorAll('[data-back-automations], [data-cancel-automation], [name=devices]')) button.disabled = locked;
  view.querySelector('[data-save-automation]').disabled = locked || draft.selected.size < 2 || (draft.virtual && !draft.name.trim());
}

function editAutomation(rule) {
  if (!owner() || mutation || automationPending || automationLoading || homeLoading || !automations || !devices) return;
  navigate({page:'automations', editor:rule?.id ?? ''}, {parent:location.hash});
}

function automationChooserLocked() {
  const existingReady = !!(automations || schedules) && !!devices && !homeLoading;
  const stateReady = !!stateCatalog && !stateLoading;
  return !!(mutation || automationPending) || (!existingReady && !stateReady);
}

function openAutomationChooser() {
  if (!owner() || automationChooserLocked() || page !== 'automations') return;
  const chooser = el('automation-chooser');
  updateAutomationChooser();
  chooser.showModal();
}

function updateAutomationChooser() {
  const chooser = el('automation-chooser');
  chooser.querySelector('[data-choose-schedule]').disabled = !schedules || schedulesLoading || !!schedulePending || !devices || homeLoading;
  chooser.querySelector('[data-choose-sync]').disabled = !automations || automationLoading || !!automationPending || !devices || homeLoading;
  chooser.querySelector('[data-choose-state]').disabled = !stateCatalog || stateLoading || !!statePending;
}

function makeAutomationDraft(rule) {
  const id = rule?.id;
  const options = eligibleAutomationDevices(id);
  return {id, options, query:'', virtual:!!rule?.virtual_device_name, name:rule?.virtual_device_name ?? '',
    selected:new Set(options.filter(device => rule?.device_ids.includes(device.id)).map(device => device.id))};
}

function leaveAutomationEditor() {
  returnTo({page:'automations'});
}

const validKey = value => typeof value === 'string' && value.length > 0;
const validRule = row => row && validKey(row.id) && Array.isArray(row.device_ids) && row.device_ids.length >= 2 &&
  row.device_ids.every(validKey) && new Set(row.device_ids).size === row.device_ids.length && typeof row.enabled === 'boolean' &&
  ((row.virtual_device_name === null && row.virtual_device_id === null) || (validKey(row.virtual_device_name) && validKey(row.virtual_device_id)));

async function readAutomationRules() {
  const rows = await api('automations');
  if (!Array.isArray(rows) || !rows.every(validRule) || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error('The server returned an invalid automation list.');
  }
  return rows;
}

async function automationSnapshot() {
  const [rows, deviceRows] = await Promise.all([readAutomationRules(), api('devices')]);
  if (!Array.isArray(deviceRows)) throw new Error('The server returned an invalid device list.');
  return [rows, deviceRows.filter(isReal)];
}

async function loadAutomations(focus = false) {
  if (automationLoading || mutation || automationPending || automationDraft || !profile) return;
  const turn = generation, revision = controlRevision;
  automationLoading = true;
  automationError = '';
  render(focus);
  try {
    const snapshot = await automationSnapshot();
    if (turn === generation) {
      automations = snapshot[0];
      if (!mutation && revision === controlRevision) devices = snapshot[1];
    }
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    automations = null;
    automationError = `Could not load automations. ${message(e)}`;
  } finally {
    if (turn === generation) { automationLoading = false; render(); }
  }
}

function sameRule(row, expected) {
  return row.enabled === expected.enabled && row.virtual_device_name === expected.virtual_device_name &&
    row.device_ids.length === expected.device_ids.length && expected.device_ids.every(id => row.device_ids.includes(id));
}

async function saveAutomation(write) {
  if (!owner() || page !== 'automations' || mutation || automationLoading || homeLoading) return;
  if (write ? automationPending : !automationPending?.ack) return;
  const turn = generation;
  const operation = write ?? automationPending;
  automationPending = operation;
  mutation = operation;
  controlRevision++;
  let verified = false;
  automationError = '';
  render();
  try {
    if (write) {
      const response = await api(write.id ? `automations/${encodeURIComponent(write.id)}` : 'automations', write.id ? 'PUT' : 'POST', write.body);
      if (turn !== generation) return;
      if (!validRule(response) || (write.id && write.id !== response.id) || !sameRule(response, write.body)) {
        throw new Error('The server did not return the expected automation.');
      }
      operation.ack = response;
    }
    const [rows, deviceRows] = await automationSnapshot();
    if (turn !== generation) return;
    const record = rows.find(row => row.id === operation.ack.id);
    if (!record || !sameRule(record, operation.body) || record.virtual_device_id !== operation.ack.virtual_device_id) {
      throw new Error('The saved automation did not match the list.');
    }
    const virtual = deviceRows.find(device => device.id === record.virtual_device_id);
    if ((record.virtual_device_id && (!virtual || !isVirtual(virtual) || virtual.name !== record.virtual_device_name)) ||
        (operation.previousVirtualId && operation.previousVirtualId !== record.virtual_device_id && deviceRows.some(device => device.id === operation.previousVirtualId))) {
      throw new Error('The virtual device list did not match the saved automation.');
    }
    automations = rows;
    devices = deviceRows;
    automationPending = null;
    verified = true;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    const rejected = write && !operation.ack && e.hasServerError && [400, 403, 404, 409, 422].includes(e.status);
    if (rejected) automationPending = null;
    automationError = rejected ? message(e) : `Could not confirm the automation change. ${message(e)}`;
  } finally {
    if (turn === generation) {
      mutation = null;
      if (verified && automationDraft) {
        if (page === 'automations' && automationEditor !== null && (automationDraft.id ?? '') === automationEditor) leaveAutomationEditor();
        else { automationDraft = null; render(); }
      } else {
        if (!automationPending && automationDraft && (automationDraft.id ?? '') !== automationEditor) {
          automationDraft = null;
          if (automationEditor !== null) automationError = '';
        }
        render();
        if (page === 'automations' && automationPending) view.querySelector(automationPending.ack ? '[data-check-automation]' : '[data-dismiss-automation]').focus();
      }
    }
  }
}

function openDeviceDetail(id) {
  if (deviceDetail || mutation || homeLoading || !['home', 'devices'].includes(page) || !hasDeviceDetail(devices?.find(device => device.id === id))) return;
  navigate({page, id}, {parent:location.hash});
}

function leaveDeviceDetail() {
  if (!deviceDetail || mutation) return;
  returnTo({page});
}

function deviceDetailMarkup() {
  const device = devices?.find(row => row.id === deviceDetail.id);
  const back = `<button type="button" class="link automation-back" data-back-device aria-disabled="${!!mutation}">${icon('arrow')}Back to ${page === 'home' ? 'Home' : 'Devices'}</button>`;
  if (!devices) return `${back}<div class="pagehead"><h1 tabindex="-1">Device</h1></div>${homeLoading ?
    '<p class="muted" role="status">Loading device…</p>' : blank('Could not load devices', 'Try reading your device list again.', retryHome)}`;
  if (!hasDeviceDetail(device)) return `${back}<div class="pagehead"><h1 tabindex="-1">Device unavailable</h1></div>`;
  const appearance = iconChoice(device);
  const climate = isThermostat(device) ? climateDetailSections(device) : null;
  const edit = owner() ? `<button type="button" class="soft" data-edit-device aria-haspopup="dialog" aria-disabled="${!!mutation || homeLoading}">Edit device</button>` : '';
  const heading = `${back}<div class="pagehead device-detail-heading${climate ? ' climate-heading' : ''}"><div><h1 tabindex="-1">${escape(device.name)}</h1><p>${escape(device.outlet ? `Outlet ${device.outlet}` : kind(device))} · ${escape(roomFor(device))}</p></div>${climate ? edit : ''}</div>`;
  const details = `<section class="panel device-facts" aria-labelledby="device-facts-title">
    <div class="sidehead"><h2 id="device-facts-title">Device details</h2>${climate ? '' : edit}</div>
    <dl class="settingsbody" data-device-facts>
      <div><dt>Integration</dt><dd>${escape(provider(device))}${device.model ? `<small>${escape(device.model)}</small>` : ''}</dd></div>
      <div><dt>Name</dt><dd>${escape(device.name)}</dd></div>
      <div><dt>Room</dt><dd>${escape(roomFor(device))}</dd></div>
      <div><dt>Icon</dt><dd>${icon(deviceGlyph(device))} ${deviceIcons.get(appearance)}</dd></div>
    </dl>
    ${climate ? `<div class="climate-technical"${climate.technical ? '' : ' hidden'}><h3>Technical properties</h3><dl class="settingsbody" data-climate-section="technical">${climate.technical}</dl></div>` : ''}
  </section>`;
  if (climate) {
    const daikin = isDaikin(device), seen = reportedAt(device);
    return `${heading}<div class="climate-detail">
      <div class="climate-overview">
        <section class="panel climate-readings" aria-labelledby="device-current-title">
          <header class="sidehead"><h2 id="device-current-title">${daikin ? 'Heat pump readings' : 'Room readings'}</h2>
            <p class="climate-report"${seen ? '' : ' hidden'}>${device.reachable ? '' : '<strong>Stale</strong> · '}Last reported <time datetime="${seen?.toISOString() ?? ''}">${escape(seen?.toLocaleString() ?? '')}</time></p>
          </header>
          <dl class="climate-metrics" data-climate-section="readings">${climate.readings}</dl>
        </section>
        <section class="panel climate-operation" aria-labelledby="device-operation-title"${climate.operation ? '' : ' hidden'}>
          <div class="sidehead"><h2 id="device-operation-title">${daikin ? 'Heat pump settings and activity' : 'Thermostat state'}</h2></div>
          <dl class="climate-state" data-climate-section="operation">${climate.operation}</dl>
        </section>
      </div>
      ${details}
    </div>`;
  }
  return `${heading}<section class="panel device-current" aria-labelledby="device-current-title">
      <span class="symbol">${icon(deviceGlyph(device))}</span><div class="itemtext"><h2 id="device-current-title">Current state</h2><small data-reported="${escape(device.id)}">${escape(reportedState(device))}</small></div>${deviceControls(device)}
    </section>
    <div class="device-detail-grid">
      <section class="panel" aria-labelledby="device-history-title">
        <div class="sidehead"><h2 id="device-history-title">State history</h2><select id="device-history-range" class="device-field history-range" aria-label="History range"><option value="1">Last 24 hours</option><option value="7"${deviceDetail.days === 7 ? ' selected' : ''}>Last 7 days</option></select></div>
        <div data-history-content>${historyMarkup(deviceDetail)}</div>
      </section>
      ${details}
    </div>`;
}

const knownState = value => value === null || typeof value === 'boolean';
function parseDeviceHistory(data, id) {
  const start = Date.parse(data?.from), end = Date.parse(data?.to);
  if (data?.id !== id || !Number.isFinite(start) || !Number.isFinite(end) || start >= end || !knownState(data.initial) ||
      typeof data.truncated !== 'boolean' || !Array.isArray(data.events)) throw new Error('Invalid device history.');
  let last = start;
  const events = data.events.map(entry => {
    const at = Date.parse(entry?.at);
    if (!Number.isFinite(at) || at < last || at > end || !knownState(entry.on)) throw new Error('Invalid device history event.');
    last = at;
    return {at, on:entry.on};
  });
  return {start, end, events, initial:data.initial, truncated:data.truncated};
}

const historyTime = new Intl.DateTimeFormat(undefined, {hour:'numeric', minute:'2-digit'});
const historyDay = new Intl.DateTimeFormat(undefined, {month:'short', day:'numeric'});
const historyStamp = new Intl.DateTimeFormat(undefined, {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
function historyMarkup(state) {
  const history = state.history;
  const retry = state.error ? `<div class="settingsbody history-message"><p class="error">Could not refresh state history.</p><button type="button" class="soft" data-retry-history>Retry</button></div>` : '';
  if (!history) return retry || '<p class="settingsbody muted" role="status">Loading state history…</p>';
  const {start, end, events, initial, truncated} = history;
  if (!events.length && initial === null) return retry + '<p class="settingsbody muted">No state history recorded in this range yet.</p>';
  const x = at => ((at - start) / (end - start) * 600).toFixed(2);
  const level = on => on ? 10 : 90;
  let line = '', fill = '', from = start, current = initial;
  const rows = [];
  for (const entry of [...events, {at:end, on:null, end:true}]) {
    if (current !== null) {
      line += `M${x(from)} ${level(current)}H${x(entry.at)}`;
      if (entry.on !== null) line += `V${level(entry.on)}`;
      if (current) fill += `M${x(from)} 90V10H${x(entry.at)}V90Z`;
    }
    if (!entry.end) {
      const label = entry.on === null ? 'Not confirmed' : current === null ? (entry.on ? 'Reported on' : 'Reported off') : (entry.on ? 'Turned on' : 'Turned off');
      rows.push(`<li><span class="history-dot${entry.on ? ' on' : ''}" aria-hidden="true"></span><strong>${label}</strong><time datetime="${new Date(entry.at).toISOString()}">${escape(historyStamp.format(entry.at))}</time></li>`);
    }
    current = entry.on;
    from = entry.at;
  }
  const ticks = Array.from({length:5}, (_, i) => `<span>${escape((state.days === 1 ? historyTime : historyDay).format(start + (end - start) * i / 4))}</span>`).join('');
  rows.reverse();
  return `${retry}<div class="settingsbody"><div class="history-chart" aria-hidden="true"><div class="history-axis"><span>On</span><span>Off</span></div><svg viewBox="0 0 600 100" preserveAspectRatio="none"><path class="history-gridline" d="M0 10H600 M0 90H600"/><path class="history-fill" d="${fill}"/><path class="history-line" d="${line}"/></svg><div class="history-times">${ticks}</div></div>
    ${truncated ? '<small>Only the most recent changes in this range are shown.</small>' : ''}${initial === null || events.some(event => event.on === null) ? '<small class="history-gap">Gaps mean the state wasn’t confirmed.</small>' : ''}</div>
    ${rows.length ? `<ul class="history-events" aria-label="Most recent state changes">${rows.slice(0, 5).join('')}</ul>${rows.length > 5 ? `<details class="history-more"><summary>Earlier state changes</summary><ul class="history-events" aria-label="Earlier state changes">${rows.slice(5).join('')}</ul></details>` : ''}` : `<p class="settingsbody muted">No state changes in this range. Last recorded state: ${initial ? 'On' : 'Off'}.</p>`}`;
}

function paintDeviceHistory(state) {
  const content = view.querySelector('[data-history-content]');
  if (!content || state !== deviceDetail) return;
  const details = content.querySelector('details');
  const expanded = details?.open, restore = content.contains(document.activeElement);
  content.innerHTML = historyMarkup(state);
  if (expanded && content.querySelector('details')) content.querySelector('details').open = true;
  if (restore) (content.querySelector('[data-retry-history], summary') || el('device-history-range')).focus({preventScroll:true});
}

async function loadDeviceHistory(interactive = true) {
  const state = deviceDetail;
  if (!state || !hasDeviceHistory(devices?.find(row => row.id === state.id)) || (!interactive && state.pending)) return;
  const request = ++state.request, turn = generation;
  state.pending = true;
  if (interactive) { state.error = ''; paintDeviceHistory(state); }
  try {
    const raw = await api(`devices/${encodeURIComponent(state.id)}/history?days=${state.days}`);
    if (turn !== generation || state !== deviceDetail || request !== state.request) return;
    const history = parseDeviceHistory(raw, state.id);
    state.history = history;
    state.error = '';
  } catch (error) {
    if (turn !== generation || state !== deviceDetail || request !== state.request) return;
    if (error.status === 401) return refresh(true);
    state.error = message(error);
  } finally {
    if (turn === generation && state === deviceDetail && request === state.request) {
      state.pending = false;
      if (!deviceDialog.open) paintDeviceHistory(state);
    }
  }
}

function closeLogs() {
  logView = null;
  el('server-logs').hidden = true;
  el('log-search').value = '';
  for (const id of ['log-error', 'log-status', 'log-results']) text(id);
  el('refresh-logs').removeAttribute('aria-disabled');
}

function paintLogs() {
  if (!logView) return;
  const {entries, pending} = logView;
  const query = el('log-search').value.trim().toLowerCase();
  const filtered = (entries ?? []).filter(row => row.search.includes(query));
  const valid = entries !== null;
  text('log-status', pending ? 'Loading logs…' : !valid ? '' : !entries.length ? 'No logs recorded yet.' :
    !filtered.length ? 'No matching logs.' : `${filtered.length} ${filtered.length === 1 ? 'entry' : 'entries'} · newest first`);
  el('log-results').innerHTML = filtered.map(({occurred_at, source, level, message, detail, displayTime}) =>
    `<li><div class="log-meta muted"><time datetime="${escape(occurred_at)}">${escape(displayTime)}</time><span>${escape(source)} · ${escape(level)}</span></div><strong>${escape(message)}</strong>${detail ? `<code>${escape(detail)}</code>` : ''}</li>`).join('');
}

async function loadLogs() {
  const state = logView;
  if (!state || state.pending) return;
  state.pending = true;
  el('refresh-logs').setAttribute('aria-disabled', 'true');
  text('log-error');
  paintLogs();
  try {
    const {entries} = await api('settings/logs');
    if (state !== logView) return;
    if (!Array.isArray(entries) || entries.length > 500 || entries.some(row => !row ||
        !['occurred_at','source','level','message','event'].every(key => typeof row[key] === 'string') ||
        (row.detail !== null && typeof row.detail !== 'string') || !Number.isFinite(Date.parse(row.occurred_at)))) throw new Error('Invalid log response');
    state.entries = entries.map(row => {
      const displayTime = new Date(row.occurred_at).toLocaleString();
      return {...row, displayTime, search:[row.occurred_at, displayTime, row.source, row.level, row.message, row.event, row.detail].join(' ').toLowerCase()};
    });
  } catch (error) {
    if (state !== logView) return;
    if (error.status === 401) return refresh(true);
    if (error.status === 403) {
      state.entries = null;
      text('log-error', 'Only the owner can read Roost logs.');
      return;
    }
    text('log-error', state.entries ? 'Could not refresh logs. Showing the last loaded entries.' : 'Could not load logs. Try Refresh.');
  } finally {
    if (state === logView) {
      state.pending = false;
      el('refresh-logs').removeAttribute('aria-disabled');
      paintLogs();
    }
  }
}

el('log-search').addEventListener('input', paintLogs);
el('refresh-logs').addEventListener('click', loadLogs);

function closeZigbee() {
  zigbeeScan = null;
  if (petSafeView) {
    clearPetSafeRead(petSafeView);
    clearTimeout(petSafeView.reportTimer);
  }
  petSafeView = null;
  el('petsafe').hidden = true;
  el('petsafe-dialog').onclose = null;
  if (el('petsafe-dialog').open) el('petsafe-dialog').close('cancel');
  if (el('zigbee-create-dialog').open) el('zigbee-create-dialog').close('cancel');
  clearZigbeeReport();
  el('zigbee-coordinators').hidden = true;
  el('zigbee-results').hidden = true;
  for (const id of ['zigbee-status', 'zigbee-results', 'zigbee-error']) text(id);
  el('scan-zigbee').removeAttribute('aria-disabled');
}

function clearZigbeeReport() {
  const panel = el('zigbee-diagnostics');
  panel.hidden = true;
  panel.open = false;
  el('zigbee-report').value = '';
}

const zigbeeStages = {
  check_port: 'Verify Windows port assignment',
  resolve_interface: 'Find the Windows serial device interface',
  open_port: 'Open the port exclusively',
  recheck_port: 'Recheck the open port’s device binding',
  get_settings: 'Read Windows serial settings',
  set_settings: 'Apply serial settings',
  set_timeouts: 'Set serial timeouts',
  clear_input: 'Clear pending serial input',
  write_reset: 'Write the ASH reset request',
  read_reply: 'Read serial data',
  no_bytes: 'Read completed with no serial bytes',
  unexpected_reply: 'Serial data received without a matching reset acknowledgement',
  reset_ack: 'Received a compatible ASH reset acknowledgement',
  version_write: 'Could not complete the EZSP version request write',
  version_read: 'Windows reported a read error during EZSP version verification',
  version_unconfirmed: 'No matching EZSP version response',
  version_verified: 'Verified a matching EZSP version response',
  network_checked: 'Received a matching saved-network status',
  network_unsupported: 'Saved-network check supports EZSP protocol version 4 only',
  network_write: 'Could not complete the saved-network request write',
  network_read: 'Windows reported a read error during the saved-network check',
  network_unconfirmed: 'No conclusive saved-network status',
  network_rejected: 'The radio rejected the saved-network command',
  network_ack: 'Could not acknowledge serial data during the saved-network check',
  formation_blocked: 'Network creation blocked by the fresh coordinator check',
  formation_unconfirmed: 'Network creation was not confirmed',
  formation_verified: 'Radio confirmed the new coordinator network and closed joining',
  worker_timeout: 'Windows test process timed out',
  worker_failed: 'Windows test process failed or returned no usable report',
};

function renderZigbeeReport(port, detail, createNetwork = false) {
  if (!detail || !Object.hasOwn(zigbeeStages, detail.stage)) return;
  const lines = [
    `Roost: ${buildVersion}`,
    `Coordinator: Nortek HUSBZB-1 (Zigbee only, ${port})`,
    'Requested serial settings: 57600 baud, 8N1, XON/XOFF',
    createNetwork ? 'Create network: fresh saved-network check, then form only on an explicit empty reply' :
    detail.network_state ? 'Check saved network: ASH reset, EZSP version query, then a saved-network resume request if EZSP v4 is confirmed' :
      'Test connection: ASH reset, then a read-only EZSP version query if the radio responds',
    `Result: ${zigbeeStages[detail.stage]} (${detail.stage})`,
  ];
  const add = (label, value, unit = '') => {
    if (Number.isSafeInteger(value) && value >= 0) lines.push(`${label}: ${value}${unit}`);
  };
  add('Elapsed', detail.elapsed_ms, ' ms');
  add('Windows error', detail.win32_error);
  add('Bytes written', detail.bytes_written, ' of 5');
  add('Bytes received', detail.bytes_read);
  add('Bytes received while checking EZSP version', detail.version_bytes_read);
  add('Bytes received while checking saved network', detail.network_bytes_read);
  if (['saved','none','unknown'].includes(detail.network_state)) lines.push(`Saved network: ${detail.network_state}`);
  const security = detail.security;
  if (security) {
    const flags = security.state;
    if (flags?.status === 'verified' && ['centralized','distributed'].includes(flags.trust_center) &&
        typeof flags.link_key_present === 'boolean' && typeof flags.hashed_link_key === 'boolean') {
      lines.push(`Security state: ${flags.trust_center}; Trust Center link key ${flags.link_key_present ? 'reported' : 'not reported'}; hashed link-key flag ${flags.hashed_link_key ? 'set' : 'not set'}`);
    } else lines.push('Security state: unavailable');
    const policies = {
      allow_joins:'Allow joins', preconfigured_key_joins:'Preconfigured-key joins', rejoins_only:'Rejoins only',
      reject_unsecured_joins_and_rejoins:'Reject unsecured joins and rejoins',
      allow_joins_rejoins_have_link_key:'Allow joins; link key for rejoins', ignore_trust_center_rejoins:'Ignore Trust Center rejoins',
    };
    const policy = security.trust_center_policy;
    const decision = policy?.status === 'verified' && Object.hasOwn(policies, policy.decision) ? policies[policy.decision] :
      policy?.status === 'unrecognized' ? 'unrecognized' : 'unavailable';
    lines.push(`Trust Center policy: ${decision} (not a pairing-window check)`);
  }
  const formationSteps = {
    configure_stack: 'Configure Zigbee stack', set_join_policy: 'Set join policy', set_security: 'Set network security',
    form_network: 'Form network', wait_network_up: 'Wait for network startup', close_joining: 'Close joining',
    configure_endpoint_behavior: 'Configure endpoint behavior', verify_parameters: 'Verify network parameters', complete: 'Complete',
    leave_network: 'Erase the old network',
  };
  if (Object.hasOwn(formationSteps, detail.formation_step)) lines.push(`Network creation step: ${formationSteps[detail.formation_step]}`);
  add('First byte after read began', detail.first_byte_ms, ' ms');
  add('Rejected or incomplete frame candidates', detail.rejected_frames);
  if (detail.read_limit === 'deadline') lines.push('Read ended at the response deadline.');
  if (detail.read_limit === 'attempts') lines.push('Read ended at the attempt limit.');
  add('EZSP protocol version', detail.ezsp_version);
  if (Number.isInteger(detail.stack_version)) lines.push(`EmberZNet stack version (raw): 0x${detail.stack_version.toString(16).toUpperCase().padStart(4, '0')}`);
  if (['RSTACK', 'ERROR'].includes(detail.ash_frame)) {
    const status = Number.isInteger(detail.ash_version) && Number.isInteger(detail.ash_code) ?
      `version ${detail.ash_version}, code 0x${detail.ash_code.toString(16).toUpperCase().padStart(2, '0')}` : 'unrecognized version or status code';
    const reason = detail.ash_frame === 'RSTACK' ? ({2:' (power-on reset)',11:' (software reset)'}[detail.ash_code] ?? '') : '';
    lines.push(`Last CRC-checked ASH status: ${detail.ash_frame}, ${status}${reason}`);
  }
  el('zigbee-report').value = lines.join('\n');
  el('zigbee-diagnostics').hidden = false;
}

function setZigbeeBusy(busy) {
  for (const button of el('zigbee-coordinators').querySelectorAll('button')) {
    if (busy || button.dataset.stale === 'true') button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
  }
  if (petSafeView) paintPetSafe(petSafeView);
}

async function scanZigbee() {
  if (zigbeeScan || petSafeOperation || !owner() || el('zigbee-coordinators').hidden) return;
  const scan = zigbeeScan = {};
  setZigbeeBusy(true);
  clearZigbeeReport();
  el('zigbee-results').hidden = true;
  text('zigbee-results');
  text('zigbee-error');
  text('zigbee-status', 'Scanning the Roost server…');
  try {
    const {supported, coordinators} = await api('settings/zigbee/coordinators');
    if (scan !== zigbeeScan) return;
    if (typeof supported !== 'boolean' || !Array.isArray(coordinators) || coordinators.length > 32 ||
        (!supported && coordinators.length) || coordinators.some(row => row?.model !== 'Nortek HUSBZB-1' ||
          (row.port !== null && (typeof row.port !== 'string' || !/^COM[1-9][0-9]{0,4}$/.test(row.port))) ||
          (row.test_id !== undefined && (!row.port || typeof row.test_id !== 'string' || !/^[0-9a-f-]{36}$/.test(row.test_id))))) throw new Error('Invalid Zigbee scan');
    text('zigbee-status', !supported ? 'USB coordinator discovery is available on Windows only.' :
      coordinators.length ? `Found ${count(coordinators.length, 'Zigbee interface')}. Port access has not been tested.` :
      'No supported Zigbee coordinator found. Check that the stick is plugged into the Roost server and visible in Windows Device Manager, then scan again.');
    for (const {model, port, test_id} of coordinators) {
      const row = document.createElement('li');
      row.textContent = port ? `${model} · Zigbee port ${port}` : `${model} · No usable COM port reported. Check the Zigbee driver in Windows Device Manager.`;
      if (test_id) {
        const actions = document.createElement('div');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'soft';
        button.dataset.testZigbee = '';
        button.textContent = 'Test connection';
        button.setAttribute('aria-label', `Test connection on ${port}`);
        button.addEventListener('click', () => testZigbee(button, port, test_id));
        const network = document.createElement('button');
        network.type = 'button';
        network.className = 'soft';
        network.dataset.checkZigbeeNetwork = '';
        network.textContent = 'Check saved network';
        network.setAttribute('aria-label', `Check saved network on ${port}`);
        network.addEventListener('click', () => testZigbee(network, port, test_id, true));
        actions.append(button, document.createTextNode(' '), network);
        row.append(actions);
      }
      el('zigbee-results').append(row);
    }
    el('zigbee-results').hidden = !coordinators.length;
  } catch (error) {
    if (scan !== zigbeeScan) return;
    text('zigbee-status');
    if (error.status === 401) return refresh(true);
    text('zigbee-error', error.status === 429 ? 'A scan is already running. Try again in a moment.' : 'Could not scan for Zigbee coordinators. Try again.');
  } finally {
    if (scan === zigbeeScan) {
      zigbeeScan = null;
      setZigbeeBusy(false);
    }
  }
}

async function testZigbee(button, port, test_id, checkNetwork = false, createNetwork = false, replace = false) {
  if (zigbeeScan || petSafeOperation || !owner() || button.dataset.stale === 'true' || el('zigbee-coordinators').hidden) return;
  const test = zigbeeScan = {};
  if (petSafeView) clearPetSafeRead(petSafeView);
  setZigbeeBusy(true);
  clearZigbeeReport();
  for (const action of el('zigbee-results').querySelectorAll('[data-create-zigbee],[data-replace-zigbee],[data-pair-petsafe]')) {
    if (action === button) action.hidden = true;
    else action.remove();
  }
  text('zigbee-error');
  text('zigbee-status', createNetwork ? `Checking ${port} before creating the network…` : checkNetwork ? `Checking for a saved Zigbee network on ${port}…` : `Testing the Zigbee radio on ${port}…`);
  const rescan = () => {
    for (const action of button.parentElement.querySelectorAll('button')) action.dataset.stale = 'true';
    text('zigbee-error', 'That coordinator selection is no longer current. Scan again before testing.');
  };
  try {
    const result = await api(createNetwork ? 'settings/zigbee/create-network' : checkNetwork ? 'settings/zigbee/check-network' : 'settings/zigbee/test-connection', 'POST',
      createNetwork ? {test_id,confirm:true,...(replace && {replace})} : {test_id});
    if (test !== zigbeeScan) return;
    text('zigbee-status');
    if (result.port !== port) throw new Error('Unexpected Zigbee port');
    if (createNetwork && result.outcome !== 'changed') {
      if (result.outcome === 'responded' && result.details?.stage === 'formation_verified') {
        text('zigbee-status', `Network created on ${port}. Joining is closed. Rescan and check the saved network to verify it can resume.`);
      } else if (result.details?.stage === 'formation_blocked' && result.details?.network_state === 'saved') {
        text('zigbee-error', 'An existing Zigbee network was found and preserved.');
      } else text('zigbee-error', 'Creation wasn’t confirmed. Rescan and check the saved network before trying again.');
      renderZigbeeReport(port, result.details, true);
      return;
    }
    if (checkNetwork && result.outcome !== 'changed') {
      const state = result.details?.network_state;
      if (result.outcome === 'responded' && state === 'saved') {
        text('zigbee-status', `Saved Zigbee network found on ${port}. Roost didn’t create or replace a network.`);
        if (result.commissioning === true) {
          const pair = document.createElement('button');
          pair.type = 'button';
          pair.className = 'soft';
          pair.dataset.pairPetsafe = '';
          pair.textContent = 'Pair PetSafe…';
          pair.setAttribute('aria-label', `Pair PetSafe on ${port}`);
          pair.addEventListener('click', () => confirmPetSafe('pair', pair, test_id, port));
          button.parentElement.append(' ', pair);
        }
        button.parentElement.append(' ', networkButton(port, test_id, true));
      } else if (result.outcome === 'responded' && state === 'none') {
        text('zigbee-status', `The radio on ${port} reported no saved Zigbee network.`);
        button.parentElement.append(' ', networkButton(port, test_id, false));
      }
      else text('zigbee-error', `Roost couldn’t determine whether ${port} has a saved Zigbee network. No network was created.`);
      renderZigbeeReport(port, result.details);
      return;
    }
    switch (result.outcome) {
      case 'responded': text('zigbee-status', `Two-way communication verified on ${port}. Check for a saved network to continue.`); break;
      case 'port_unavailable': {
        const stage = result.details?.stage;
        text('zigbee-error', stage === 'resolve_interface' ? `Windows didn’t report a unique active serial interface for ${port}.` :
          stage === 'open_port' || !stage ? `Roost couldn’t open ${port}. It may be in use by another app or unavailable to the Roost service.` :
          `Roost opened ${port}, but Windows couldn’t prepare it for the test.`);
        break;
      }
      case 'no_response': {
        const stage = result.details?.stage;
        text('zigbee-error', stage === 'write_reset' ? `Roost opened ${port}, but Windows didn’t report a complete reset write.` :
          stage === 'read_reply' ? `Windows reported a serial read error on ${port}.` :
          ['reset_ack','version_write','version_read','version_unconfirmed'].includes(stage) ? `Radio detected on ${port}, but two-way communication was not verified.` :
          stage === 'unexpected_reply' ? `Roost received serial data on ${port}, but not a compatible Zigbee reset acknowledgement.` :
          stage === 'no_bytes' ? `Roost got no serial bytes back on ${port} before the test ended.` :
          'Roost couldn’t confirm the result of the Windows test. No test was retried automatically.');
        break;
      }
      case 'changed': rescan(); break;
      default: throw new Error('Invalid Zigbee test response');
    }
    renderZigbeeReport(port, result.details);
  } catch (error) {
    if (test !== zigbeeScan) return;
    text('zigbee-status');
    if (error.status === 401) return refresh(true);
    if (error.status === 409) rescan();
    else text('zigbee-error', error.status === 429 ? 'A scan or test is already running. Try again in a moment.' : createNetwork ?
      'Creation wasn’t confirmed. Rescan and check the saved network before trying again.' : 'Roost couldn’t confirm the test result. No test will be retried automatically.');
    if (error.status === 503 && error.zigbeeReport?.port === port) renderZigbeeReport(port, error.zigbeeReport.details, createNetwork);
  } finally {
    if (test === zigbeeScan) {
      zigbeeScan = null;
      if (createNetwork) {
        for (const action of button.parentElement.querySelectorAll('button')) action.dataset.stale = 'true';
        el('scan-zigbee').focus();
      }
      setZigbeeBusy(false);
    }
  }
}

function networkButton(port, test_id, replace) {
  const create = document.createElement('button');
  create.type = 'button';
  create.className = 'soft';
  create.dataset[replace ? 'replaceZigbee' : 'createZigbee'] = '';
  create.textContent = replace ? 'Replace network…' : 'Create Zigbee network…';
  create.addEventListener('click', () => {
    if (zigbeeScan || petSafeOperation || !owner() || create.dataset.stale === 'true') return;
    const dialog = el('zigbee-create-dialog');
    text('zigbee-create-title', replace ? 'Replace Zigbee network?' : 'Create Zigbee network?');
    text('zigbee-create-confirm', replace ? 'Erase and replace' : 'Create network');
    text('zigbee-create-note', replace ?
      `Erase the network saved on ${port} and create a new Roost network? Every device on the old network stops working until it is paired again. This can’t be undone.` :
      `Create a new network on ${port}? Roost will check again before creating it and will leave joining closed.`);
    dialog.returnValue = 'cancel';
    dialog.onclose = () => {
      if (dialog.returnValue === 'create' && create.isConnected) void testZigbee(create, port, test_id, true, true, replace);
      else if (create.isConnected) create.focus();
    };
    dialog.showModal();
  });
  return create;
}

el('scan-zigbee').addEventListener('click', scanZigbee);

function petSafeDevice({device}) {
  if (device === null) return null;
  if (!device || typeof device !== 'object' || Array.isArray(device)) throw new Error('Invalid PetSafe device');
  const {seen_at, battery_volts, lock_state} = device;
  if ((seen_at !== undefined && (typeof seen_at !== 'string' || !Number.isFinite(Date.parse(seen_at)))) ||
      (battery_volts !== undefined && (!Number.isFinite(battery_volts) || battery_volts < 0)) ||
      (lock_state !== undefined && !Object.hasOwn(petSafeLock, lock_state))) throw new Error('Invalid PetSafe report');
  return {seen_at, battery_volts, lock_state};
}

function clearPetSafeRead(scope) {
  clearTimeout(scope.readTimer);
  scope.readUntil = 0;
}

function petSafeReady(scope) {
  return scope && scope === petSafeView && owner() && !scope.loading && !zigbeeScan && !petSafeOperation;
}

function paintPetSafe(scope) {
  const {device} = scope;
  const ready = petSafeReady(scope);
  const fresh = !!device && scope.readUntil > performance.now();
  for (const pair of el('zigbee-results').querySelectorAll('[data-pair-petsafe]')) {
    pair.hidden = device !== null;
    pair.disabled = !ready;
  }
  text('petsafe-saved', device ? 'PetSafe door saved in Roost.' : device === null ? 'No PetSafe door is paired in Roost.' :
    scope.loadFailed ? 'Saved pairing could not be checked.' : 'Checking for a saved PetSafe door…');
  el('petsafe-migration').hidden = !!device || !!scope.reports;
  el('petsafe-existing').hidden = !scope.reports || device !== null;
  el('petsafe-verify').disabled = !ready;
  el('petsafe-configure-reporting').hidden = !scope.reports;
  el('petsafe-configure-reporting').disabled = !ready;
  el('petsafe-actions').hidden = !device;
  el('petsafe-reload').hidden = !scope.loadFailed;
  el('petsafe-reload').disabled = !ready;
  el('petsafe-read').disabled = !ready;
  el('petsafe-lock').disabled = el('petsafe-unlock').disabled = !ready || !fresh;
  const seen = device?.seen_at ? new Date(device.seen_at) : null;
  el('petsafe-report').hidden = !seen;
  el('petsafe-seen').dateTime = seen?.toISOString() ?? '';
  text('petsafe-seen', seen?.toLocaleString() ?? '');
  text('petsafe-battery', device?.battery_volts !== undefined ? `${device.battery_volts} V` : 'Not reported');
  text('petsafe-lock-state', petSafeLock[device?.lock_state] ?? 'Not reported');
  text('petsafe-operation', scope.status);
  text('petsafe-error', scope.error);
}

async function loadPetSafe(scope) {
  if (scope.loading || petSafeOperation) return;
  scope.loading = true;
  scope.loadFailed = false;
  paintPetSafe(scope);
  try {
    const result = await api(petSafePath);
    if (scope !== petSafeView) return;
    scope.device = petSafeDevice(result);
    scope.reports = result.reports === true;
    if (scope.reports) schedulePetSafeReports(scope);
  } catch (error) {
    if (scope !== petSafeView) return;
    if (error.status === 401) return refresh(true);
    scope.loadFailed = true;
  } finally {
    scope.loading = false;
    if (scope === petSafeView) paintPetSafe(scope);
  }
}

async function updateExistingPetSafe(scope, reporting) {
  if (!petSafeReady(scope) || !scope.reports || (reporting ? !scope.device : scope.device !== null)) return;
  const body = reporting ? {confirm:true} : {confirm:true,ieee:el('petsafe-ieee').value.trim()};
  const operation = petSafeOperation = {};
  clearPetSafeRead(scope);
  scope.error = '';
  scope.status = reporting ? 'Configuring reporting…' : 'Verifying the existing door…';
  paintPetSafe(scope);
  try {
    const result = await api(`${petSafePath}/${reporting ? 'reporting' : 'existing'}`,'POST',body);
    if (scope !== petSafeView) return;
    scope.status = '';
    if (reporting && result.outcome === 'configured') scope.status = 'Reporting configured. Waiting for device reports.';
    else if (!reporting && result.outcome === 'enrolled') {
      scope.device = petSafeDevice(result);
      el('petsafe-existing').reset();
      scope.status = 'Existing door verified and saved.';
      schedulePetSafeReports(scope);
    } else scope.error = reporting ? 'Reporting setup wasn’t confirmed.' : 'Could not verify the door and read its lock state.';
  } catch (error) {
    if (scope !== petSafeView) return;
    scope.status = '';
    scope.error = error.status === 422 ? 'Enter the door’s Zigbee IEEE address.' : 'The PetSafe request could not be completed.';
    if (error.status === 401) void refresh(true);
  } finally {
    if (petSafeOperation === operation) petSafeOperation = null;
    if (scope === petSafeView) paintPetSafe(scope);
  }
}

el('petsafe-existing').addEventListener('submit',event => { event.preventDefault(); void updateExistingPetSafe(petSafeView,false); });
el('petsafe-configure-reporting').addEventListener('click',() => void updateExistingPetSafe(petSafeView,true));

function schedulePetSafeReports(scope) {
  clearTimeout(scope.reportTimer);
  if (!scope.device || scope !== petSafeView) return;
  scope.reportTimer = setTimeout(async () => {
    if (scope !== petSafeView || !owner()) return;
    if (petSafeReady(scope) && !document.hidden) {
      const previous = scope.device;
      try {
        const result = await api(petSafePath); // Reads saved observations, not the radio.
        if (petSafeReady(scope) && scope.device === previous) {
          scope.device = petSafeDevice(result);
          if (scope.device?.lock_state !== previous.lock_state || scope.device?.seen_at !== previous.seen_at) clearPetSafeRead(scope);
          paintPetSafe(scope);
        }
      } catch { /* Leave the last dated report visible. */ }
    }
    schedulePetSafeReports(scope);
  },1000);
}

function confirmPetSafe(action, button, test_id, port) {
  const scope = petSafeView;
  const pair = action === 'pair';
  const dialog = el('petsafe-dialog');
  if (dialog.open || !petSafeReady(scope) || (pair ? scope.device !== null || button.hidden : !scope.device || scope.readUntil <= performance.now())) return;
  const title = {pair:'Pair',lock:'Lock',unlock:'Unlock'}[action];
  text('petsafe-dialog-title', `${title} PetSafe door?`);
  text('petsafe-dialog-note', pair ?
    `Have the door ready, and put it in pairing mode right after you choose Pair. Roost opens joining on ${port} for up to 60 seconds, then tries to verify it closed. The door joins with the public Zigbee key, so someone nearby who is listening during that time could capture your network key.` :
    `Check the door in person before sending this one-time ${action} command.`);
  el('petsafe-safety-label').hidden = pair;
  el('petsafe-safety').checked = false;
  el('petsafe-confirm').disabled = !pair;
  text('petsafe-confirm', title);
  dialog.returnValue = 'cancel';
  dialog.onclose = () => {
    if (scope !== petSafeView) return;
    if (dialog.returnValue === 'confirm' && (pair || el('petsafe-safety').checked)) {
      void runPetSafe(scope, action, button, test_id);
    } else if (button.isConnected) button.focus();
  };
  dialog.showModal();
}

async function runPetSafe(scope, action, button, test_id) {
  const pair = action === 'pair', read = action === 'read';
  if (!petSafeReady(scope) || (pair ? scope.device !== null || !button.isConnected || button.hidden : !scope.device)) return;
  if (!pair && !read && scope.readUntil <= performance.now()) {
    paintPetSafe(scope);
    el('petsafe-read').focus();
    return;
  }
  clearPetSafeRead(scope);
  const turn = generation;
  const operation = petSafeOperation = {};
  const label = {pair:'Pairing',read:'Read',lock:'Lock',unlock:'Unlock'}[action];
  const unconfirmed = `${label} wasn’t confirmed.`;
  const reconcilePair = 'Check the door and coordinator, then rescan and check the saved network before another pairing attempt.';
  let status = '', error = '';
  scope.status = pair ? 'Waiting up to 60 seconds for the PetSafe door. Put it in pairing mode now.' : read ? 'Reading the PetSafe door…' : `Sending ${action} and waiting for readback…`;
  scope.error = '';
  if (pair) {
    button.remove();
    el('scan-zigbee').focus();
  }
  setZigbeeBusy(true);
  try {
    const result = await api(`${petSafePath}/${pair || read ? action : 'control'}`, 'POST',
      pair ? {test_id,confirm:true} : read ? {} : {action,confirm:true});
    if (!['confirmed','unconfirmed'].includes(result.outcome) || typeof result.stage !== 'string' ||
        (result.join_closed !== undefined && typeof result.join_closed !== 'boolean')) throw new Error('Invalid PetSafe outcome');
    const device = petSafeDevice(result);
    const latest = !!device && (!scope.device?.seen_at || (device.seen_at && Date.parse(device.seen_at) >= Date.parse(scope.device.seen_at)));
    if (scope === petSafeView && latest) scope.device = device;
    if (pair) {
      const confirmed = result.outcome === 'confirmed' && !!device;
      const closed = result.join_closed === true ? 'Joining is closed.' : 'Could not verify that joining closed.';
      const reason = {
        network_key_unsupported: 'This network can’t admit the door. Rescan, check the saved network, choose Replace network, then pair.',
        no_device: 'No device joined in time. Rescan, check the saved network and try again with the door in pairing mode.',
        identity_mismatch: 'A device that isn’t the PetSafe door joined. Rescan and replace the network to remove its access.',
        device_unconfirmed: 'A device joined, but Roost couldn’t verify that it is the door. Reset the door before trying again.',
      }[result.stage];
      if (confirmed && result.join_closed === true) status = 'Pairing confirmed. Joining is closed.';
      else if (reason) error = `${reason} ${closed}`;
      else if (result.pairing?.join_opened === false && result.join_closed === true) {
        error = 'Pairing wasn’t confirmed. Roost could not verify that a pairing window opened. Joining is closed. No door was enrolled.';
      }
      else if (result.pairing?.identity_verified === true && result.pairing.lock_state_read === false) {
        error = `The door was identified, but its lock state wasn’t read. Roost did not enroll it. ${result.join_closed === true ? 'Joining is closed.' : 'Could not verify that joining closed.'} ${reconcilePair}`;
      }
      else error = `${confirmed ? 'Pairing confirmed.' : unconfirmed} ${result.join_closed === true ? 'Joining is closed.' : 'Could not verify that joining closed.'} ${reconcilePair}`;
    } else if (read && result.outcome === 'confirmed' && latest && device.seen_at) {
      status = device.lock_state ? 'Door report received.' : 'Door report received, but lock state was not reported.';
      if (scope === petSafeView && device.lock_state) {
        scope.readUntil = performance.now() + petSafeReadWindow;
        scope.readTimer = setTimeout(() => {
          clearPetSafeRead(scope);
          if (scope === petSafeView) paintPetSafe(scope);
        }, petSafeReadWindow);
      }
    } else if (!read && result.outcome === 'confirmed' && latest && device.seen_at && device.lock_state === `${action}ed`) {
      status = `${label} confirmed by door readback.`;
    } else if (!read && result.readback_verified === true && latest && device.seen_at && device.lock_state) {
      error = `${unconfirmed} The door reported its actual position below. Read it again before another command.`;
    } else error = `${unconfirmed} Any displayed values are from the last report. ${read ? 'Check the door in person.' : 'Check the door in person and read it again before another command.'}`;
  } catch (failure) {
    if (failure.status === 401 && turn === generation) void refresh(true);
    if (pair && scope === petSafeView) {
      scope.device = undefined;
      scope.loadFailed = true;
    }
    error = pair ? `${unconfirmed} Could not verify that joining closed. ${reconcilePair}` :
      `${unconfirmed} Any displayed values are from the last report. Check the door in person.`;
  } finally {
    if (pair && turn === generation) petSafePairNotice = {turn,status,error};
    if (petSafeOperation === operation) petSafeOperation = null;
    if (petSafeView && scope !== petSafeView) {
      if (pair && turn === generation) Object.assign(petSafeView, {status,error});
      void loadPetSafe(petSafeView);
    } else if (scope === petSafeView) Object.assign(scope, {status,error});
    if (petSafeView) setZigbeeBusy(!!zigbeeScan);
    if (scope === petSafeView && !pair && (document.activeElement === button || document.activeElement === document.body)) el('petsafe-read').focus();
  }
}

el('petsafe-safety').addEventListener('change', () => { el('petsafe-confirm').disabled = !el('petsafe-safety').checked; });
el('petsafe-reload').addEventListener('click', () => { if (petSafeReady(petSafeView)) void loadPetSafe(petSafeView); });
el('petsafe-read').addEventListener('click', event => runPetSafe(petSafeView, 'read', event.currentTarget));
for (const action of ['lock','unlock']) el(`petsafe-${action}`).addEventListener('click', event => confirmPetSafe(action, event.currentTarget));

function render(focus = false) {
  if (!profile) return;
  if (el('automation-chooser').open) updateAutomationChooser();
  const previous = document.activeElement;
  const keys = ['power', 'refreshDevice', 'manageDevice', 'deviceRoom', 'deviceDetail', 'backDevice', 'editDevice', 'retryHistory', 'tab', 'open', 'retryHome', 'toggleAutomation', 'newAutomation', 'editAutomation', 'retryAutomations', 'toggleSchedule', 'editSchedule', 'retrySchedules', 'toggleState', 'editState', 'retryState', 'checkState', 'dismissState'];
  const active = view.contains(previous) && keys.find(key => Object.hasOwn(previous.dataset, key));
  const activeValue = active && previous.dataset[active];
  const activeOn = active === 'power' ? previous.dataset.on : undefined;
  const headingFocused = view.querySelector('h1') === previous;
  const historyRangeFocused = previous.id === 'device-history-range';
  const historyExpanded = view.querySelector('.history-more')?.open;
  const historySummaryFocused = previous.matches('.history-more summary');
  for (const button of document.querySelectorAll('[data-page]')) {
    if (button.dataset.page === page) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  const household = page === 'settings' && tab === 'household';
  const access = page === 'settings' && tab === 'access' && owner() && proxySettingsSupported;
  const logs = page === 'settings' && tab === 'logs' && owner() && logsSupported;
  const enteringAccess = access && el('allowed-urls').hidden;
  el('household').hidden = !household;
  el('allowed-urls').hidden = !access;
  if (page === 'settings' && tab === 'zigbee' && owner()) {
    el('zigbee-coordinators').hidden = el('petsafe').hidden = false;
    if (!petSafeView) {
      petSafeView = {readUntil:0, ...(petSafePairNotice?.turn === generation && petSafePairNotice)};
      setZigbeeBusy(!!petSafeOperation);
      void loadPetSafe(petSafeView);
    }
  } else if (!el('zigbee-coordinators').hidden) closeZigbee();
  if (logs && !logView) {
    el('server-logs').hidden = false;
    logView = {entries:null, pending:false};
    void loadLogs();
  } else if (!logs && logView) closeLogs();
  el('manage').hidden = !owner();
  el('member-info').hidden = owner();
  const roomsHeading = '<div class="sectionhead"><h2>Rooms</h2></div>';
  let roomContent;
  if (!devices) roomContent = homeLoading ? blank('Loading devices…', 'Reading the household’s saved devices.') : blank('Could not load devices', 'Try reading your device list again.', retryHome);
  else if (!devices.length) roomContent = page === 'home' ? '<div class="panel blank muted">No devices yet</div>' :
    blank('No devices yet', owner() ? 'Connect devices already set up in the manufacturer’s app.' : 'Ask the household owner to add compatible devices.', addButton());
  else roomContent = roomsMarkup(roomGroups());
  if (deviceDetail) {
    view.innerHTML = deviceDetailMarkup();
    if (historyExpanded && view.querySelector('.history-more')) view.querySelector('.history-more').open = true;
  }
  else if (page === 'home') view.innerHTML = `<div class="pagehead"><h1 tabindex="-1">Home</h1></div><section>${roomsHeading}${roomContent}</section>`;
  else if (page === 'devices') view.innerHTML = header('Household', 'Devices', 'All connected devices in your home, grouped by room.', devices?.length ? addButton() : '') + `<div class="narrow">${devices?.length ? roomsHeading : ''}${roomContent}</div>`;
  else if (page === 'scenes') view.innerHTML = header('Household', 'Scenes', 'View the household’s saved scenes.') + `<section class="panel settingsbody narrow"><h2>Saved scenes</h2>${savedScenes()}</section>`;
  else if (page === 'automations') renderAutomations();
  else view.innerHTML = header(owner() ? 'Owner workspace' : 'Household', 'Settings', 'Manage connections and household access.') +
    `<div class="narrow">
      <section class="panel version-panel" aria-labelledby="current-version"><h2 id="current-version">Current version</h2><span class="muted">${escape(buildVersion)}</span></section>
      <div class="settings-tabs" role="group" aria-label="Settings sections">${Object.entries({integrations:'Integrations', ...(owner() && {zigbee:'Zigbee'}), household:'Household', ...(owner() && proxySettingsSupported && {access:'Access'}), ...(owner() && logsSupported && {logs:'Logs'})}).map(([name, label]) => `<button type="button" class="ghost" data-tab="${name}" aria-pressed="${tab === name}">${label}</button>`).join('')}</div>${tab === 'integrations' ? `<section class="panel"><div class="sidehead"><h2>Integrations</h2>${addButton()}</div><div class="settingsbody">${connections()}</div></section>` : ''}
    </div>`;
  if (page === 'settings' && tab === 'integrations' && owner()) {
    const header = view.querySelector('.settings-tabs + .panel > .sidehead');
    const actions = document.createElement('div');
    actions.className = 'automation-actions';
    actions.innerHTML = '<button class="soft" type="button" data-open-schedule-location>Home location</button>';
    actions.append(header.querySelector('[data-open]'));
    header.append(actions);
  }
  document.title = `${view.querySelector('h1').textContent} · Roost`;
  if (household) loadAccounts();
  if (enteringAccess) changeUrls();
  if (focus) {
    view.querySelector('h1').focus({preventScroll:true});
    el('main').scrollTop = 0;
    window.scrollTo(0, 0);
  } else if (headingFocused) {
    view.querySelector('h1').focus({preventScroll:true});
  } else if (historyRangeFocused || historySummaryFocused) {
    (view.querySelector(historySummaryFocused ? '.history-more summary' : '#device-history-range') || view.querySelector('h1')).focus({preventScroll:true});
  } else if (active && !wizard.open && !deviceDialog.open) {
    const equivalent = [...view.querySelectorAll('button, [data-device-room]')].find(node => node.dataset[active] === activeValue && node.dataset.on === activeOn);
    (equivalent || view.querySelector('h1')).focus();
  }
}

function openDeviceDialog(id) {
  if (!owner() || page !== 'devices' || mutation || homeLoading || automationLoading || wizard.open || deviceAction) return;
  const target = devices?.find(device => device.id === id);
  if (!isManageableDevice(target)) return;
  controlRevision++;
  deviceAction = {target, mode:'options', name:target.name, retry:false, origin:location.hash};
  renderDeviceDialog();
  deviceDialog.showModal();
  deviceDialog.querySelector('[data-rename-device]').focus();
}

function openDeviceEditor() {
  if (!deviceDetail || !owner() || mutation || homeLoading || wizard.open || deviceAction) return;
  const target = devices?.find(device => device.id === deviceDetail.id);
  if (!hasDeviceDetail(target)) return;
  controlRevision++;
  deviceAction = {target, mode:'metadata', name:target.name, room:roomFor(target), icon:iconChoice(target), retry:false, origin:location.hash};
  renderDeviceDialog();
  deviceDialog.showModal();
  el('device-name').select();
}

function closeDeviceDialog(restore = true, removed = false) {
  const state = deviceAction;
  deviceAction = null;
  deviceDialog.close();
  deviceDialog.replaceChildren();
  if (restore && state?.mode === 'metadata' && deviceDetail?.id === state.target.id) {
    view.querySelector('[data-edit-device]')?.focus();
    loadDeviceHistory(false);
    return;
  }
  if (!restore || !state || page !== 'devices') return;
  const launcher = [...view.querySelectorAll('[data-manage-device]')].find(button => button.dataset.manageDevice === state.target.id);
  const room = [...view.querySelectorAll('[data-device-room]')].find(heading => heading.dataset.deviceRoom === roomFor(state.target));
  ((!removed && launcher) || room || view.querySelector('h1')).focus();
  if (state.retry && !removed && launcher) loadHome();
}

function renderDeviceDialog(error = '') {
  const {target, mode, name, retry} = deviceAction;
  if (isMysa(target) && (mode === 'remove' || mode === 'forget')) return renderMysaRemoval(error);
  const busy = mutation === deviceAction;
  const renaming = mode === 'rename';
  const removing = mode === 'remove';
  const editing = mode === 'metadata';
  const virtual = isVirtual(target);
  const climate = isMysa(target);
  const removeLabel = climate ? 'Unpair from Roost' : 'Remove from Roost';
  const title = editing ? 'Edit device' : renaming ? 'Rename device' : removing ? `Remove ${target.name}?` : `Options for ${target.name}`;
  const removal = virtual ? '<p>This removes only the virtual switch. The sync group and its physical devices stay as they are.</p>' :
    isDaikin(target) ? '<p>Roost will stop reading this heat pump and remove it from your dashboard. This won’t change any heat pump settings.</p>' :
    `<p>This removes the device from Roost only. It won’t change its power or remove it from ${escape(provider(target))}.</p><p>Roost removes it from any sync group. If fewer than two devices remain, Roost deletes the group and its virtual device, if it has one. Otherwise the group stays.</p>`;
  const locked = busy || retry ? ' disabled' : '';
  const nameField = `<label>${editing ? 'Name' : 'Device name'}<input id="device-name" name="name" autocomplete="off" value="${escape(name)}"${locked}></label>`;
  const body = editing ? `${nameField}<label>Room<input id="device-room" name="room" list="device-rooms" autocomplete="off" value="${escape(deviceAction.room)}"${locked}></label>
    <datalist id="device-rooms">${[...new Set(['Unassigned', ...devices.map(roomFor)])].map(room => `<option value="${escape(room)}"></option>`).join('')}</datalist>
    <div class="device-appearance"><span class="symbol" data-device-icon-preview>${icon(deviceGlyph(target, deviceAction.icon))}</span><label>Icon<select id="device-icon" name="icon" class="device-field"${locked}>${[...deviceIcons].map(([key, label]) => `<option value="${key}"${deviceAction.icon === key ? ' selected' : ''}>${label}</option>`).join('')}</select></label></div>` :
    renaming ? nameField :
    removing ? `<div id="remove-device-description">${removal}</div>` :
    `<div class="device-option-actions"><button class="soft" type="button" data-rename-device>Rename device</button>${virtual ? '<button class="soft" type="button" data-edit-virtual-group>Edit sync group</button>' : ''}<button class="soft danger-text" type="button" data-remove-device${climate && !mayEnterMysaCode ? ' disabled' : ''}>${removeLabel}…</button></div>`;
  deviceDialog.innerHTML = `<form method="post" novalidate><div class="dlghead"><h2 id="device-dialog-title" tabindex="-1">${escape(title)}</h2>${editing ? `<button type="button" class="ghost icon" data-cancel-device aria-label="Close"${busy ? ' disabled' : ''}>${icon('close')}</button>` : ''}</div><div class="dlgbody">${body}<div class="error" id="device-dialog-error" role="alert"></div></div><div class="dlgfoot">
    <button class="soft" type="button" data-cancel-device${busy ? ' disabled' : ''}>${retry && !busy ? 'Close without confirmation' : 'Cancel'}</button>${busy ? '<span role="status">Checking device change…</span>' :
    retry ? '<button class="primary" type="button" data-check-device>Check again</button>' :
    mode === 'options' ? '' : `<button class="${removing ? 'soft danger' : 'primary'}" type="submit" data-confirm-device>${editing ? 'Save changes' : removing ? removeLabel : 'Save name'}</button>`}</div></form>`;
  if (removing) deviceDialog.setAttribute('aria-describedby', 'remove-device-description');
  else deviceDialog.removeAttribute('aria-describedby');
  text('device-dialog-error', error);
  if (deviceDialog.open) (busy ? el('device-dialog-title') : deviceDialog.querySelector(retry ? '[data-check-device]' : renaming || editing ? '#device-name' : '[data-cancel-device]')).focus();
}

function renderMysaRemoval(error) {
  const {target, mode, mysaRemoval, mysaAction} = deviceAction;
  const busy = mutation === deviceAction;
  const forgetting = mode === 'forget';
  const unconfirmed = mysaRemoval === 'unconfirmed' || mysaRemoval === 'still_paired';
  const cleanup = mysaRemoval === 'unpaired_pending_cleanup';
  const title = forgetting ? `Forget ${target.name} from Roost?` : cleanup ? `Finish removing ${target.name}` : `Unpair ${target.name}?`;
  const description = forgetting ? 'This removes the thermostat and its saved pairing keys from Roost only. It does not revoke Roost’s HomeKit access on the thermostat. Roost will no longer be able to use these keys to unpair it.' :
    cleanup ? 'Unpaired in HomeKit. Roost still needs to finish local cleanup. Retrying cleanup won’t contact the thermostat.' :
    mysaRemoval === 'still_paired' ? 'Roost confirmed it is still paired. You can retry unpairing, or forget the thermostat from Roost only.' :
    unconfirmed ? 'Unpairing not confirmed. Roost kept the saved connection. Check whether Roost can still connect to the thermostat before retrying.' :
    mysaRemoval === 'normal' ? 'Roost removes its HomeKit pairing and stops reading this thermostat. This does not reset the thermostat, remove it from the Mysa app, or change heating settings.' :
    'Roost must check its saved removal status before unpairing this thermostat.';
  const buttons = busy ? `<span role="status">${{status:'Checking saved status…', check:cleanup ? 'Retrying local cleanup…' : 'Checking connection…', forget:'Forgetting thermostat…', remove:'Unpairing thermostat…'}[mysaAction]}</span>` :
    forgetting ? '<button class="soft danger" type="submit" data-confirm-device>Forget from Roost</button>' :
    cleanup ? '<button class="primary" type="button" data-check-mysa>Retry local cleanup</button>' :
    unconfirmed ? '<button class="soft danger-text" type="button" data-forget-mysa>Forget from Roost…</button><button class="primary" type="button" data-check-mysa>Check connection</button>' +
      (mysaRemoval === 'still_paired' ? '<button class="soft danger" type="submit" data-confirm-device>Retry unpair</button>' : '') :
    mysaRemoval === 'normal' ? '<button class="soft danger" type="submit" data-confirm-device>Unpair from Roost</button>' :
    '<button class="primary" type="button" data-mysa-status>Check saved status</button>';
  deviceDialog.innerHTML = `<form method="post" novalidate><div class="dlghead"><h2 id="device-dialog-title" tabindex="-1">${escape(title)}</h2></div>
    <div class="dlgbody"><p id="remove-device-description">${description}</p><div class="error" id="device-dialog-error" role="alert"></div></div>
    <div class="dlgfoot"><button class="soft" type="button" ${forgetting && !busy ? 'data-cancel-forget-mysa' : 'data-cancel-device'}${busy ? ' disabled' : ''}>Cancel</button>${buttons}</div></form>`;
  deviceDialog.setAttribute('aria-describedby', 'remove-device-description');
  text('device-dialog-error', error);
  if (deviceDialog.open) (busy ? el('device-dialog-title') : deviceDialog.querySelector(forgetting ? '[data-cancel-forget-mysa]' :
    unconfirmed || cleanup ? '[data-check-mysa]' : '[data-cancel-device]')).focus();
}

function cancelDeviceDialog() {
  if (mutation) return;
  if (deviceAction?.mode !== 'forget') return closeDeviceDialog();
  deviceAction.mode = 'remove';
  renderDeviceDialog();
  deviceDialog.querySelector('[data-forget-mysa]')?.focus();
}

async function recoverMysaRemoval(action) {
  const state = deviceAction;
  if (!state || !owner() || mutation || !isMysa(state.target) || !mayEnterMysaCode || state.origin !== location.hash) return;
  const {target, mode, mysaRemoval} = state;
  const pending = mysaRemoval === 'unconfirmed' || mysaRemoval === 'still_paired';
  const cleanup = mysaRemoval === 'unpaired_pending_cleanup';
  if (action === 'forget' ? mode !== 'forget' || !pending : mode !== 'remove' ||
    (action === 'check' && !pending && !cleanup) || (action === 'remove' && !['normal', 'still_paired'].includes(mysaRemoval))) return;
  const id = target.id;
  const turn = generation;
  const current = () => turn === generation && deviceAction === state;
  const recover = async (action, allowed) => {
    const {status} = await api('integrations/mysa/recovery', 'POST', {id, action});
    if (!allowed.includes(status)) throw new Error('The server returned an invalid Mysa recovery status.');
    return status;
  };
  const readStatus = () => recover('status', ['normal', 'unconfirmed', 'unpaired_pending_cleanup', 'removed']);
  let error = '';
  mutation = state;
  state.mysaAction = action;
  controlRevision++;
  renderDeviceDialog();
  try {
    if (action === 'check') state.mysaRemoval = await recover('check', ['still_paired', 'unconfirmed', 'unpaired_pending_cleanup', 'removed']);
    else if (action === 'status') state.mysaRemoval = await readStatus();
    else {
      if (action === 'forget') await recover('forget', ['forgotten', 'removed']);
      else {
        const response = await api(`devices/${encodeURIComponent(id)}`, 'DELETE');
        if (response?.id !== id) throw new Error('The response did not match this thermostat.');
        if (response.status === 'unpaired_pending_cleanup') {
          state.mysaRemoval = response.status;
          return;
        }
      }
      if (!current()) return;
      state.mysaRemoval = await readStatus();
      if (state.mysaRemoval !== 'removed') throw new Error('Roost could not confirm removal.');
    }
  } catch (e) {
    if (!current()) return;
    if (e.status === 401) return refresh(true);
    error = message(e);
    state.mysaRemoval = cleanup ? mysaRemoval : action === 'check' && e.status !== 409 ? 'unconfirmed' : null;
    if (action === 'remove' || action === 'forget' || (action === 'check' && e.status === 409)) {
      // Reconcile using local status only; never replay the operation after a lost reply.
      try { state.mysaRemoval = await readStatus(); }
      catch (statusError) { if (current() && statusError.status === 401) return refresh(true); }
    }
  } finally {
    if (current()) {
      mutation = null;
      if (state.mysaRemoval === 'removed') {
        devices = devices.filter(device => device.id !== id);
        render();
        closeDeviceDialog(true, true);
      } else {
        state.mode = 'remove';
        showDeviceChangeError(state, error);
      }
    }
  }
}

const validDeviceRow = row => row && validKey(row.id) && validKey(row.name) && validKey(row.provider) && validKey(row.kind) && typeof row.simulated === 'boolean';

function showDeviceChangeError(state, error) {
  render();
  if (!state.retry && state.origin !== location.hash) {
    closeDeviceDialog(false);
    text('home-error', error);
    view.querySelector('h1')?.focus({preventScroll:true});
  } else renderDeviceDialog(error);
}

async function changeDeviceMetadata(state, checking) {
  const {target} = state;
  if (!checking && (deviceDetail?.id !== target.id || !hasDeviceDetail(devices?.find(device => device.id === target.id)))) return;
  if (!checking) {
    const normalize = value => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
    const name = normalize(el('device-name').value), room = normalize(el('device-room').value) || 'Unassigned';
    const choice = el('device-icon').value;
    const valid = value => value && new TextEncoder().encode(value).length <= 120 && !/[\x00-\x1f\x7f]/u.test(value);
    if (!valid(name) || !valid(room) || !deviceIcons.has(choice)) {
      const field = !valid(name) ? 'name' : !valid(room) ? 'room' : 'icon';
      text('device-dialog-error', field === 'icon' ? 'Choose a device icon.' : `Use a ${field} up to 120 UTF-8 bytes without control characters.`);
      el(`device-${field}`).focus();
      return;
    }
    Object.assign(state, {name, room, icon:choice});
  }
  const body = {name:state.name, room:state.room, icon:state.icon};
  const path = `devices/${encodeURIComponent(target.id)}/metadata`;
  const matches = row => validDeviceRow(row) && hasDeviceDetail(row) && row.id === target.id && row.provider === target.provider &&
    row.name === body.name && row.room === body.room && row.icon === body.icon;
  const turn = generation;
  mutation = state;
  controlRevision++;
  renderDeviceDialog();
  let verified = false, error = '';
  try {
    if (!checking) {
      const ack = await api(path, 'PUT', body);
      state.retry = true;
      if (!matches(ack)) throw new Error('The response did not match the device change.');
    }
    if (turn !== generation) return;
    const saved = await api(path);
    if (turn !== generation) return;
    if (!matches(saved)) throw new Error('The device details did not match the requested change.');
    upsertDevices([saved]);
    verified = true;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    const rejected = !checking && !state.retry && e.hasServerError && [400, 403, 404, 409, 422, 503].includes(e.status);
    state.retry = !rejected;
    error = rejected ? message(e) : `Could not confirm the device change. ${message(e)}`;
  } finally {
    if (turn === generation) {
      mutation = null;
      if (verified) { render(); closeDeviceDialog(); }
      else showDeviceChangeError(state, error);
    }
  }
}

async function changeDevice(checking = false) {
  const state = deviceAction;
  if (!state || !owner() || mutation || state.mode === 'options' || state.retry !== checking) return;
  if (state.mode === 'metadata') return changeDeviceMetadata(state, checking);
  if (isMysa(state.target) && (state.mode === 'remove' || state.mode === 'forget')) {
    if (!checking) return recoverMysaRemoval(state.mode);
    return;
  }
  if (!checking && page !== 'devices') return;
  const {target, mode} = state;
  const removing = mode === 'remove';
  const virtual = isVirtual(target);
  if (!checking) {
    if (!isManageableDevice(devices?.find(device => device.id === target.id))) return;
    if (!removing) {
      const input = el('device-name');
      // Match the server's Unicode whitespace normalization before validating or comparing readback.
      state.name = virtual ? input.value.trim() : input.value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
      const limitError = virtual ? (state.name.length > 64 && 'Use a name up to 64 characters.') :
        (new TextEncoder().encode(state.name).length > 120 && 'Use a name up to 120 UTF-8 bytes.');
      const error = !state.name ? 'Enter a device name.' : limitError;
      if (error) { text('device-dialog-error', error); input.focus(); return; }
    }
    state.virtualIds = (automations ?? []).filter(rule => rule.device_ids.includes(target.id) && rule.virtual_device_id).map(rule => rule.virtual_device_id);
  }

  mutation = state;
  controlRevision++;
  renderDeviceDialog();
  const turn = generation;
  let error = '', verified = false, writeAttempted = false;
  try {
    if (!checking) {
      let skipWrite = false;
      if (virtual) {
        // Bind readback to the exact rule before writing, even if initial rule loading failed.
        const currentRules = await readAutomationRules();
        if (turn !== generation) return;
        const current = currentRules.find(rule => rule.virtual_device_id === target.id);
        state.ruleId = current?.id;
        if (!current && !removing) throw new Error('This virtual device is no longer available.');
        skipWrite = !current;
      }
      const path = `devices/${encodeURIComponent(target.id)}`;
      if (!skipWrite) {
        writeAttempted = true;
        const response = removing ? await api(path, 'DELETE') : await api(`${path}/name`, 'PUT', {name:state.name});
        state.retry = true;
        if (response?.id !== target.id || (!removing && (!validDeviceRow(response) || !isManageableDevice(response) || response.provider !== target.provider || response.name !== state.name))) {
          throw new Error('The server response did not match this device change.');
        }
      }
    }
    if (turn !== generation) return;
    const [rows, rules] = await Promise.all([api('devices'), readAutomationRules()]);
    if (turn !== generation) return;
    if (!Array.isArray(rows) || !rows.every(validDeviceRow) || new Set(rows.map(device => device.id)).size !== rows.length) {
      throw new Error('The server returned an invalid device list.');
    }
    const device = rows.find(device => device.id === target.id);
    if (removing ? device || rules.some(rule => rule.device_ids.includes(target.id)) :
      !isManageableDevice(device) || device.provider !== target.provider || device.name !== state.name) {
      throw new Error('The device list or its sync groups did not confirm the change.');
    }
    if (virtual) {
      const rule = rules.find(row => row.id === state.ruleId);
      if (removing ? rules.some(row => row.virtual_device_id === target.id) || (state.ruleId && rule?.virtual_device_id !== null) :
        rule?.virtual_device_id !== target.id || rule.virtual_device_name !== state.name) {
        throw new Error('The sync group did not confirm the virtual device change.');
      }
    }
    for (const id of removing ? state.virtualIds : []) {
      const rule = rules.find(rule => rule.virtual_device_id === id);
      const virtual = rows.find(device => device.id === id);
      if (rule ? !isVirtual(virtual) || virtual.name !== rule.virtual_device_name : virtual) {
        throw new Error('The virtual device list did not match the updated sync groups.');
      }
    }
    devices = rows.filter(isReal);
    automations = rules;
    verified = true;
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    const rejected = !checking && !state.retry && (!writeAttempted || (e.hasServerError && [400, 403, 404, 409, 422].includes(e.status)));
    state.retry = !rejected;
    error = rejected ? message(e) : `Could not confirm the device change. ${message(e)}`;
  } finally {
    if (turn === generation) {
      mutation = null;
      if (verified) {
        state.retry = false;
        render();
        closeDeviceDialog(true, removing);
      } else showDeviceChangeError(state, error);
    }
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
  if (!target || isThermostat(target)) return;
  const virtual = isVirtual(target);
  const on = virtual ? button.dataset.on === 'true' : !target.on;
  if (virtual ? (automationPending || virtualIsPaused(target) || !['true', 'false'].includes(button.dataset.on)) : (!check && target.reachable === false)) return;
  const id = encodeURIComponent(target.id);
  const turn = generation;
  controlRevision++;
  mutation = target;
  let virtualReadback = false;
  text('home-error'); text('home-status', `Contacting ${target.name}…`);
  render();
  try {
    const data = check ? await api(`devices/${id}/refresh`, 'POST') : await api(`devices/${id}`, 'PATCH', {on});
    if (turn !== generation) return;
    if (virtual) {
      const rows = await api('devices');
      if (turn !== generation) return;
      if (!Array.isArray(rows)) throw new Error('The server returned an invalid device list.');
      devices = rows.filter(isReal);
      virtualReadback = true;
      const match = devices.find(device => device.id === target.id);
      if (!data || !isVirtual(data) || data.id !== target.id || data.on !== on ||
          !match || !isVirtual(match) || match.reachable !== true || match.on !== on) {
        throw new Error('The server could not confirm the synchronized state.');
      }
    } else {
      if (!data || !isReal(data) || data.id !== target.id || typeof data.on !== 'boolean') throw new Error('The server could not confirm the device state. Try refreshing it.');
      upsertDevices([data]);
      // A physical command may also change its synchronized peers.
      if (!check) {
        const rows = await api('devices').catch(error => { if (error.status === 401) throw error; });
        if (turn !== generation) return;
        if (Array.isArray(rows)) devices = rows.filter(isReal);
      }
    }
    if (['home', 'devices'].includes(page)) text('home-status', `${target.name}: ${data.on ? 'On' : 'Off'}.`);
  } catch (e) {
    if (turn !== generation) return;
    if (e.status === 401) return refresh(true);
    if (virtual && !virtualReadback) {
      const latest = await api('devices').catch(error => error);
      if (turn !== generation) return;
      if (latest?.status === 401) return refresh(true);
      if (Array.isArray(latest)) devices = latest.filter(isReal);
      else if (devices) devices = devices.map(device => device.id === target.id ? {...device, on:undefined, reachable:false} : device);
    }
    if (!virtual && e.status === 503 && deviceDetail?.id === target.id) {
      const detail = deviceDetail;
      const latest = await api(`devices/${id}/metadata`).catch(error => error);
      if (turn !== generation) return;
      if (latest?.status === 401) return refresh(true);
      if (deviceDetail === detail && validDeviceRow(latest) && hasDeviceDetail(latest) && latest.id === target.id && latest.provider === target.provider) upsertDevices([latest]);
    }
    if (['home', 'devices'].includes(page)) { text('home-status'); text('home-error', `${target.name}: ${message(e)}`); }
  } finally {
    if (turn === generation) {
      mutation = null;
      render();
      if (deviceDetail?.id === target.id) loadDeviceHistory();
    }
  }
}

const kasa = {id:'kasa', name:'TP-Link Kasa', note:'Scans the local network', pending:'Checking the local network…'};
const mysa = {id:'mysa', name:'Mysa HomeKit', note:'Finds Mysa thermostats for room readings', pending:'Looking for HomeKit thermostats…'};
const daikin = {id:'daikin', name:'Daikin', note:'Finds heat pumps for read-only readings', pending:'Looking for Daikin heat pumps…'};
const sources = [kasa];
if (document.querySelector('meta[name="roost-mysa"]')?.content === 'homekit') sources.push(mysa);
if (document.querySelector('meta[name="roost-daikin"]')?.content === 'lan') sources.push(daikin);
const sourceFor = key => key === 'direct' ? kasa : sources.find(source => source.id === key);
const integrationPath = source => `integrations/${source.id}/`;
const scanQueues = new Map();
const back = '<button type="button" class="soft" data-back>Back</button>';
const add = '<button type="button" class="primary" data-import disabled>Add devices</button>';
const kasaInfo = '<p class="info">Roost supports compatible legacy Kasa plugs and switches already set up in the Kasa app. No TP-Link account credentials are needed.</p>';
const flowLocked = () => flow?.busy;

function closeWizard(restore = true) {
  const launch = flow?.launch;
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
  text('wizard-title', flow.manual ? 'Enter an IP address' : 'Add devices');
  text('wizard-error');
  el('flow').innerHTML = (flow.manual ? `<h3>Check one Kasa device directly</h3><p class="muted">Use a known IP address the Roost server can reach. The local network selection doesn’t apply.</p><div class="entry"><label for="address">Device IP address<input id="address" value="${escape(flow.address)}" inputmode="decimal" autocomplete="off" spellcheck="false" maxlength="15" placeholder="192.168.1.24"></label><button type="button" class="soft" data-scan="manual">Check address</button></div>${kasaInfo}${resultSection('direct')}` :
    `<div class="filterbar"><div><div class="picker-label" aria-hidden="true">Integrations</div>${picker('integration', 'Integrations', sources.map(({id,name,note}) => pickerOption('data-source', id, name, note)).join(''))}</div>
    <div id="local-options" hidden><div class="picker-label" aria-hidden="true">Local networks to scan</div>${picker('network', 'Local networks to scan', pickerOption('data-automatic', '', 'Automatic', 'Scan all eligible networks') + (flow.networks ?? []).map(({id,name,subnet}) => pickerOption('data-network', id, name, subnet)).join('') + '<p id="network-note" class="muted" role="status"></p>')}</div></div>
    <p id="find-hint" class="muted">Choose an integration to start looking for devices.</p>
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
  el('kasa-info').hidden = !kasaIncluded;
  el('local-options').hidden = !flow.included.size;
  if (!flow.included.size) el('network').open = false;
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
const candidateSelectable = (key, check, device) => !!check?.scanId && !!device && !device.added &&
  (key !== mysa.id || (!device.pairing_pending_save && device.pairable === true && mayEnterMysaCode));

function candidateRows(key, check) {
  const row = device => {
    const selectable = candidateSelectable(key, check, device);
    const saving = key === mysa.id && !device.added && device.pairing_pending_save === true;
    const pending = key === mysa.id && !device.added && device.pairing_unconfirmed === true;
    const status = device.added ? 'Already added' : saving ? 'Paired in HomeKit · Roost save pending' : pending ? 'Pairing not confirmed' : key === mysa.id && !device.pairable && 'Paired to another controller';
    const guidance = selectable ? 'This thermostat is available to pair. Select it and enter its setup code to try again.' :
      'Make sure the thermostat is online and scan again. You can retry only when it is available to pair.';
    return `<div class="result"><label><input type="checkbox" data-check="${key}" data-select="${escape(device.id)}"${check.selected.has(device.id) ? ' checked' : ''}${!selectable || flow.busy ? ' disabled' : ''}><span><strong>${escape(device.name)}</strong><small>${escape([device.outlet ? `Outlet ${device.outlet}` : kind(device), !device.outlet && device.model, device.outlet && typeof device.on === 'boolean' && (device.on ? 'On' : 'Off'), status].filter(Boolean).join(' · '))}</small>${pending ? `<small>${guidance}</small>` : ''}</span></label>
      ${(key === daikin.id || (key === mysa.id && mayEnterMysaCode)) && device.local_ip ? `<details class="mysa-discovery-details"><summary aria-label="Details for ${escape(device.name)}">Details</summary><small>Local IP: <code>${escape(device.local_ip)}</code></small>${key === mysa.id ? '<small>Match this IP to the Wi-Fi MAC in your router, then check Thermostat Info in the Mysa app.</small>' : ''}</details>` : ''}
      ${saving && mayEnterMysaCode ? `<button type="button" class="link" data-save-mysa="${escape(device.id)}" aria-label="Retry local save for ${escape(device.name)}">Retry local save</button>` : ''}
      ${key === mysa.id && selectable ? `<div data-mysa-code-row hidden><label>Device name (optional)<input type="text" data-mysa-name="${escape(device.id)}" aria-label="Device name for ${escape(device.name)} (optional)" maxlength="120" placeholder="${escape(device.name)}" disabled></label><label>HomeKit setup code for ${escape(device.name)}<input type="password" data-mysa-code="${escape(device.id)}" inputmode="numeric" autocomplete="off" spellcheck="false" maxlength="10" disabled></label></div>` : ''}</div>`;
  };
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
  section.hidden = !check || !activeChecks().includes(key);
  if (section.hidden) { section.replaceChildren(); return; }
  const source = sourceFor(key);
  const devices = key === mysa.id ? check.devices?.filter(device => !device.added) : check.devices;
  const status = check.error || (!devices ? (key === 'direct' ? 'Checking the device address…' : source.pending || 'Checking…') : devices.length ? `${count(devices.length, 'device')} found` : 'No compatible devices found');
  const needsScan = check.error || (devices && (key === mysa.id || !check.scanId || !devices.length));
  const contents = (key === mysa.id && !mayEnterMysaCode ? '<p class="muted">Use Roost’s private HTTPS URL or open 127.0.0.1 on the Roost server to pair.</p>' : '') +
    (devices?.length ? candidateRows(key, {...check, devices}) : '') +
    (needsScan ? (key === 'direct' ? '<p class="muted">Check that the device is powered on and reachable from the Roost server.</p>' : `<button type="button" class="link" data-rescan="${key}">Scan again</button>`) : '');
  const restoreRescan = check.refocusRescan && document.activeElement === section.querySelector('h3');
  renderCheckContent(section, source, status, check.error, contents, announce);
  if (restoreRescan) section.querySelector('[data-rescan]')?.focus({preventScroll:true});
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
  for (const control of wizard.querySelectorAll('[data-close], [data-back], [data-manual], [data-scan], [data-rescan], [data-import], [data-save-mysa]')) control.setAttribute('aria-disabled', String(!!flowLocked()));
  for (const group of wizard.querySelectorAll('.picker-options')) group.disabled = !!flowLocked();
  for (const input of wizard.querySelectorAll('[data-select]')) {
    const key = input.dataset.check, check = flow.checks.get(key);
    const device = check?.devices?.find(device => device.id === input.dataset.select);
    input.disabled = !!flowLocked() || !candidateSelectable(key, check, device);
    input.checked = check?.selected.has(input.dataset.select) ?? false;
  }
  for (const input of wizard.querySelectorAll('[data-mysa-code], [data-mysa-name]')) {
    const selected = !!flow.checks.get(mysa.id)?.selected.has(input.dataset.mysaCode ?? input.dataset.mysaName);
    input.closest('[data-mysa-code-row]').hidden = !selected;
    input.disabled = !!flowLocked() || !selected;
    if (!selected && input.hasAttribute('data-mysa-code')) input.value = '';
  }
  wizard.setAttribute('closedby', flowLocked() ? 'none' : 'closerequest');
  button.textContent = flow.busy === 'save' ? 'Saving pairing…' : flow.busy ? 'Adding devices…' : total ? `Add ${count(total, 'device')}` : 'Add devices';
  if (el('address')) el('address').readOnly = flow.busy;
}
function scanSource(source) {
  const network_ids = [...flow.scope];
  return discover(source.id, network_ids.length ? {network_ids} : {});
}
async function discover(key, body) {
  const current = flow;
  const source = sourceFor(key);
  const check = {selected:new Set(), refocusRescan:document.activeElement?.dataset.rescan === key};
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
    if (key === mysa.id && typeof result.scan_error === 'string') check.error = result.scan_error;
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
function invalidateImportScan(key, check, unconfirmed) {
  delete check.scanId;
  if (key !== mysa.id) delete check.devices;
  else if (Array.isArray(unconfirmed)) {
    const ids = new Set(unconfirmed);
    for (const device of check.devices) {
      if (check.selected.has(device.id) && ids.has(device.id)) device.pairing_unconfirmed = true;
    }
  }
  check.selected.clear();
}

async function saveMysaPairing(button) {
  const current = flow;
  const id = button.dataset.saveMysa;
  const check = current?.checks.get(mysa.id);
  const device = check?.devices?.find(device => device.id === id);
  if (!owner() || !mayEnterMysaCode || flowLocked() || device?.pairing_pending_save !== true || device.added) return;
  current.busy = 'save';
  controlRevision++;
  text('wizard-error');
  text('live-status', 'Retrying local save…');
  updateSelection();
  try {
    const result = await api('integrations/mysa/recovery', 'POST', {id,action:'save'});
    if (current !== flow) return;
    if (result?.status === 'paired_pending_save') {
      text('wizard-error', 'The local save is still pending. You can retry without pairing again.');
      return;
    }
    if (result?.status !== 'added' || !validDeviceRow(result.device) || !isMysa(result.device) || result.device.id !== id) {
      throw new Error('The response did not confirm a local save for this thermostat.');
    }
    upsertDevices([result.device]);
    device.added = true;
    delete device.pairing_pending_save;
    render();
    renderCheck(mysa.id);
    text('live-status', `Added ${device.name}.`);
  } catch (e) {
    if (current !== flow) return;
    if (e.status === 401) return refresh(true);
    text('wizard-error', message(e));
  } finally {
    if (current === flow) {
      current.busy = false;
      updateSelection();
    }
  }
}

async function importSelected() {
  const current = flow;
  if (!owner() || !current || flowLocked()) return;
  const origin = location.hash;
  const names = new Map();
  for (const field of wizard.querySelectorAll('[data-mysa-name]:enabled')) {
    const name = field.value.trim();
    if (!name) continue;
    if (new TextEncoder().encode(name).length > 120 || /[\p{Cc}\p{Cs}]/u.test(name)) {
      text('wizard-error', 'Use a device name up to 120 UTF-8 bytes without control characters.');
      field.focus();
      return;
    }
    names.set(field.dataset.mysaName,name);
  }
  const codes = new Map();
  for (const field of wizard.querySelectorAll('[data-mysa-code]:enabled')) {
    if (!/^(?:\d{8}|\d{3}-\d{2}-\d{3})$/.test(field.value)) {
      text('wizard-error', 'Enter the eight-digit HomeKit setup code for each selected Mysa.');
      field.focus();
      return;
    }
    codes.set(field.dataset.mysaCode,field.value);
  }
  const entries = activeChecks().flatMap(key => {
    const check = current.checks.get(key);
    if (!check?.scanId || !check.selected.size) return [];
    const devices = check.devices.filter(device => check.selected.has(device.id) && candidateSelectable(key, check, device)).map(({id}) => ({id, room:'Unassigned', ...(key === mysa.id && {pin:codes.get(id), name:names.get(id)})}));
    return devices.length ? [{key, check, payload:{scan_id:check.scanId, devices}}] : [];
  });
  if (!entries.length) return;
  for (const input of wizard.querySelectorAll('[data-mysa-code]')) input.value = '';
  codes.clear();
  current.busy = true;
  text('wizard-error');
  text('live-status', 'Adding devices…');
  updateSelection();
  controlRevision++;
  const requests = entries.map(({key,payload}) => api(integrationPath(sourceFor(key)) + 'import', 'POST', payload));
  for (const {payload} of entries) for (const item of payload.devices) delete item.pin;
  const results = await Promise.allSettled(requests);
  if (flow !== current) return;
  let added = 0;
  const errors = [];
  for (const [index, result] of results.entries()) {
    const {key, check, payload} = entries[index];
    const name = sourceFor(key).name;
    if (result.status === 'rejected') {
      if (result.reason.status === 401) return refresh(true);
      errors.push(`${name}: ${message(result.reason)}`);
      if (key === mysa.id || result.reason.status === 409) {
        check.error = key === mysa.id ? message(result.reason) : `${message(result.reason)}. Check for devices again before adding them.`;
        invalidateImportScan(key, check, result.reason.unconfirmed);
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
    const saving = new Set(key === mysa.id && Array.isArray(result.value?.pending_save) ?
      result.value.pending_save.filter(id => requested.has(id) && !confirmed.has(id)) : []);
    for (const device of check.devices) {
      if (confirmed.has(device.id)) { device.added = true; check.selected.delete(device.id); }
      if (saving.has(device.id)) { device.pairing_pending_save = true; delete device.pairing_unconfirmed; }
    }
    // Require fresh discovery for any unconfirmed selections after a success response.
    if (confirmed.size !== requested.size) {
      if (confirmed.size + saving.size !== requested.size) {
        errors.push(`${name}: Roost could not confirm all selected devices. ${key === mysa.id ? 'Scan' : 'Check'} again before retrying.`);
        check.error = errors.at(-1);
      }
      invalidateImportScan(key, check, result.value?.unconfirmed);
    }
  }
  const pendingSave = activeChecks().includes(mysa.id) && current.checks.get(mysa.id)?.devices?.some(device => !device.added && device.pairing_pending_save);
  if (!errors.length && !pendingSave) {
    closeWizard(false);
    if (location.hash === origin && page !== 'devices') navigate({page:'devices'});
    else render(true);
    text('home-status', `Added ${count(added, 'device')}.`);
    return;
  }
  current.busy = false;
  if (added) render();
  for (const {key} of entries) renderCheck(key);
  updateSelection();
  text('wizard-error', [added && `Added ${count(added, 'device')}.`, pendingSave && 'HomeKit pairing confirmed. Retry the pending local save in the results.', ...errors].filter(Boolean).join(' '));
  if (wizard.querySelector('[data-import]').disabled) (wizard.querySelector('[data-save-mysa], [data-rescan], [data-scan]') || el('wizard-title')).focus();
}
// Fragment routes keep reloads on the existing dashboard endpoint, including behind private proxies.
const pages = ['home', 'devices', 'scenes', 'automations', 'settings'];
function readRoute() {
  const hash = location.hash;
  if (!hash.startsWith('#/')) return {page:'home'};
  const [page, section, item, ...extra] = hash.slice(2).split('/');
  if (section === undefined && pages.includes(page)) return {page};
  if (page === 'settings' && item === undefined && ['integrations', 'zigbee', 'household', 'access', 'logs'].includes(section)) return {page, tab:section};
  if (page === 'automations' && section === 'new' && item === undefined) return {page, editor:''};
  if (page === 'automations' && section === 'state' && !extra.length) {
    try { return {page, state:item === undefined ? '' : decodeURIComponent(item)}; }
    catch { return {page}; }
  }
  if (page === 'automations' && section === 'schedule' && item === undefined) return {page, schedule:''};
  if (page === 'automations' && section === 'schedule' && item && !extra.length) {
    try { return {page, schedule:decodeURIComponent(item)}; }
    catch { return {page}; }
  }
  if (page === 'automations' && section === 'edit' && item && !extra.length) {
    try { return {page, editor:decodeURIComponent(item)}; }
    catch { return {page}; }
  }
  const encodedId = page === 'devices' && item === undefined ? section :
    page === 'home' && section === 'devices' && !extra.length ? item : null;
  if (encodedId) {
    try { return {page, id:decodeURIComponent(encodedId)}; }
    catch { /* Ignore malformed fragments. */ }
  }
  return {page:'home'};
}

function routeHash({page, tab, id, editor, schedule, state}) {
  if (id) return `#/${page === 'home' ? 'home/devices' : 'devices'}/${encodeURIComponent(id)}`;
  if (state !== undefined) return state ? `#/automations/state/${encodeURIComponent(state)}` : '#/automations/state';
  if (schedule !== undefined) return schedule ? `#/automations/schedule/${encodeURIComponent(schedule)}` : '#/automations/schedule';
  if (editor !== undefined) return editor ? `#/automations/edit/${encodeURIComponent(editor)}` : '#/automations/new';
  if (page === 'home') return '';
  return `#/${page}${tab && tab !== 'integrations' ? `/${tab}` : ''}`;
}

function writeRoute(hash, state, replace) {
  if (location.hash !== hash) history[replace ? 'replaceState' : 'pushState'](state, '', location.pathname + location.search + hash);
}

function navigate(route, state = null, replace = false) {
  writeRoute(routeHash(route), state, replace);
  return applyRoute(route);
}

function returnTo(route) {
  if (history.state?.parent === routeHash(route)) history.back();
  else navigate(route, null, true);
}

function applyRoute(route, focus = true, initial = false) {
  if (!profile) return;
  const unavailableTab = (route.tab === 'access' && (!owner() || !proxySettingsSupported)) || (route.tab === 'logs' && (!owner() || !logsSupported)) || (route.tab === 'zigbee' && !owner());
  const nextTab = unavailableTab ? 'integrations' : route.tab ?? 'integrations';
  const nextEditor = owner() ? route.editor ?? null : null;
  const nextSchedule = owner() ? route.schedule ?? null : null;
  const nextState = owner() ? route.state ?? null : null;
  const previousPage = page, previousId = deviceDetail?.id, previousEditor = automationEditor, previousSchedule = scheduleEditor;
  const previousState = stateEditor, refreshState = stateDraft?.stale;
  if (!initial && page === route.page && tab === nextTab && previousId === route.id && previousEditor === nextEditor && previousSchedule === nextSchedule && previousState === nextState) return;
  el('automation-chooser').close();
  if (scheduleLocationDialog) closeScheduleLocation(false);
  if (wizard.open && !flowLocked()) closeWizard(false);
  if (deviceDialog.open && mutation !== deviceAction && !deviceAction?.retry) closeDeviceDialog(false);
  if (previousEditor !== nextEditor && !automationPending) {
    automationDraft = null;
    automationError = '';
  }
  page = route.page;
  tab = nextTab;
  automationEditor = nextEditor;
  scheduleEditor = nextSchedule;
  stateEditor = nextState;
  if (previousState !== nextState) {
    stateDraft = null;
    if (!statePending) stateError = '';
    if (el('state-automation-form')) view.replaceChildren();
  }
  if (previousSchedule !== nextSchedule) {
    scheduleDraft = null;
    if (!schedulePending) scheduleError = '';
    if (el('schedule-form')) view.replaceChildren();
  }
  if (previousEditor !== nextEditor && el('automation-form')) view.replaceChildren();
  deviceDetail = route.id ? {id:route.id, days:1, history:null, error:'', pending:false, request:0} : null;
  text('home-status'); text('home-error');
  if (initial) return loadHome(focus);
  if (page === 'automations' && (!stateCatalog || previousPage !== page || refreshState)) loadStateAutomations();
  if (page === 'automations' && (!schedules || previousPage !== page) && !homeLoading) loadSchedules();
  if (page === 'automations' && (!automations || previousPage !== page) && !homeLoading && !automationLoading && !automationPending && !mutation && !automationDraft) return loadAutomations(focus);
  render(focus && (previousPage !== page || previousId !== route.id || previousEditor !== nextEditor || previousSchedule !== nextSchedule || previousState !== nextState));
  if (deviceDetail && hasDeviceDetail(devices?.find(row => row.id === deviceDetail.id))) loadDeviceHistory();
  if (previousPage === page && previousId && !deviceDetail) {
    [...view.querySelectorAll('[data-device-detail]')].find(button => button.dataset.deviceDetail === previousId)?.focus();
  }
  if (page === 'automations' && previousEditor !== null && nextEditor === null) {
    [...view.querySelectorAll('[data-new-automation], [data-edit-automation]')].find(button => previousEditor ?
      button.dataset.editAutomation === previousEditor : button.hasAttribute('data-new-automation'))?.focus();
  }
  if (page === 'automations' && previousSchedule !== null && nextSchedule === null) {
    const previous = scheduleReturnId || previousSchedule;
    scheduleReturnId = null;
    (previous ? [...view.querySelectorAll('[data-edit-schedule]')].find(button => button.dataset.editSchedule === previous) : view.querySelector('[data-new-automation]'))?.focus();
  }
  if (page === 'automations' && previousState !== null && nextState === null && nextSchedule === null && nextEditor === null) {
    const previous = stateReturnId || previousState;
    stateReturnId = null;
    focusStateButton(previous ? 'editState' : 'newAutomation', previous);
  }
}

const restoreRoute = () => applyRoute(readRoute());
window.addEventListener('popstate', restoreRoute);
window.addEventListener('hashchange', restoreRoute);

deviceDialog.addEventListener('cancel', event => {
  event.preventDefault();
  cancelDeviceDialog();
});
deviceDialog.addEventListener('keydown', event => {
  if (event.key === 'Escape' && deviceAction?.mode === 'forget') {
    // This confirmation backs out one step; consume Escape before native dialog dismissal.
    event.preventDefault();
    cancelDeviceDialog();
  }
});
deviceDialog.addEventListener('submit', event => {
  event.preventDefault();
  changeDevice();
});
deviceDialog.addEventListener('change', ({target}) => {
  if (target.id !== 'device-icon' || deviceAction?.mode !== 'metadata' || mutation) return;
  deviceDialog.querySelector('[data-device-icon-preview] use').setAttribute('href', `#i-${deviceGlyph(deviceAction.target, target.value)}`);
});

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
      readNetworks();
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
    for (const source of sources) if (flow.included.has(source.id)) scanSource(source);
  } else if (select !== undefined) {
    const check = flow.checks.get(key);
    const limit = key === mysa.id ? 4 : selectionLimit;
    if (target.checked && check.selected.size >= limit) {
      target.checked = false;
      text('wizard-error', `Select up to ${limit} devices for this integration at a time.`);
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
view.addEventListener('input', ({target}) => {
  if (page !== 'automations' || !automationDraft || mutation || automationPending) return;
  if (target.id === 'device-filter') {
    automationDraft.query = target.value;
    filterAutomationDevices();
  } else if (target.id === 'virtual-name') {
    automationDraft.name = target.value;
    updateAutomationEditor();
  }
});
view.addEventListener('change', ({target}) => {
  if (target.id === 'device-history-range' && deviceDetail && ['1', '7'].includes(target.value)) {
    deviceDetail.days = Number(target.value);
    deviceDetail.history = null;
    loadDeviceHistory();
    return;
  }
  if (page !== 'automations' || !automationDraft || mutation || automationPending) return;
  if (target.id === 'create-virtual') automationDraft.virtual = target.checked;
  else if (target.name === 'devices' && automationDraft.options.some(device => device.id === target.value)) {
    if (target.checked) automationDraft.selected.add(target.value);
    else automationDraft.selected.delete(target.value);
  } else return;
  updateAutomationEditor();
});
view.addEventListener('keydown', event => {
  if (event.target.id === 'device-filter' && event.key === 'Enter' && !event.isComposing) event.preventDefault();
});
view.addEventListener('beforetoggle', event => {
  const menu = event.target;
  if (!menu.matches('[data-schedule-picker]')) return;
  const input = menu.querySelector('[data-schedule-time]');
  input.disabled = event.newState !== 'open';
  if (input.disabled) return;
  for (const group of menu.querySelectorAll('details')) group.open = false;
  input.value = input.defaultValue;
  input.removeAttribute('aria-invalid');
  menu.querySelector('.schedule-time-editor .error').hidden = true;
  menu.scrollTop = 0;
  positionSchedulePicker(menu);
}, true);
view.addEventListener('toggle', event => {
  if (event.newState === 'open' && event.target.matches('[data-schedule-picker]')) positionSchedulePicker(event.target, true);
  if (event.target.matches('[data-schedule-sun][open]')) {
    const group = event.target, turn = generation;
    renderSolarPreview(group);
    // Use the server's home day, even when the browser was left open overnight.
    readScheduleLocation().then(preview => {
      if (turn !== generation || !group.isConnected || !group.open) return;
      scheduleLocation = preview;
      renderSolarPreview(group);
    }).catch(e => { if (turn === generation && group.isConnected && e.status === 401) refresh(true); });
  }
}, true);
window.addEventListener('resize', () => view.querySelectorAll('.schedule-picker:popover-open').forEach(menu => positionSchedulePicker(menu)));
document.addEventListener('scroll', event => {
  view.querySelectorAll('.schedule-picker:popover-open').forEach(menu => { if (!menu.contains(event.target)) positionSchedulePicker(menu); });
}, true);
view.addEventListener('input', ({target}) => {
  if (target.matches('#state-rule-list input[name="value"]')) changeStateRule(target);
  if (!target.matches('[data-schedule-time]')) return;
  target.removeAttribute('aria-invalid');
  target.closest('.schedule-time-editor').querySelector('.error').hidden = true;
});
view.addEventListener('change', ({target}) => {
  if (target.matches('#state-rule-list select')) changeStateRule(target);
  if (scheduleDraft && !mutation && !schedulePending && target.matches('[data-schedule-action]')) {
    scheduleDraft.rules[target.dataset.scheduleAction].on = target.value === 'true';
  }
});
view.addEventListener('keydown', event => {
  if (event.isComposing) return;
  if (event.key === 'Escape' && stateEditor !== null && !event.defaultPrevented && !mutation && !statePending) {
    event.preventDefault();
    returnTo({page:'automations'});
    return;
  }
  const menu = event.target.closest('.schedule-picker:popover-open');
  if (!menu) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    menu.hidePopover();
    menu.previousElementSibling.focus({preventScroll:true});
  } else if (event.key === 'Enter' && event.target.matches('[data-schedule-time]')) {
    event.preventDefault();
    applyScheduleTime(menu);
  }
});
el('automation-chooser').addEventListener('cancel', event => {
  event.preventDefault();
  el('automation-chooser').close();
  view.querySelector('[data-new-automation]')?.focus();
});
el('schedule-location').addEventListener('cancel', event => {
  event.preventDefault();
  if (!(scheduleLocationDialog?.busy && scheduleLocationDialog.pending)) closeScheduleLocation();
});
el('schedule-location-form').addEventListener('change', ({target}) => {
  if (scheduleLocationDialog && target.name === 'include_location') updateScheduleLocationDialog();
});
el('schedule-location-form').addEventListener('submit', event => {
  event.preventDefault();
  const fields = event.currentTarget.elements, solar = fields.include_location.checked;
  const time_zone = fields.time_zone.value.trim();
  if (!validScheduleZone(time_zone)) {
    text('schedule-location-error', 'Enter a named time zone, such as America/Los_Angeles.');
    fields.time_zone.focus();
    return;
  }
  const name = solar ? fields.name.value.trim() : null;
  if (solar && !name) {
    text('schedule-location-error', 'Enter a name for your home location.');
    fields.name.focus();
    return;
  }
  updateScheduleLocation({name, latitude:solar ? fields.latitude.valueAsNumber : null, longitude:solar ? fields.longitude.valueAsNumber : null, time_zone});
});
view.addEventListener('submit', event => {
  if (event.target.id === 'state-automation-form') {
    event.preventDefault();
    submitStateAutomation(event.target);
    return;
  }
  if (event.target.id === 'schedule-form') {
    event.preventDefault();
    if (!scheduleDraft || scheduleEditor === null || mutation || schedulePending || !owner()) return;
    const fields = event.target.elements, name = fields.name.value.trim();
    if (!name) {
      text('schedule-error', 'Enter a name for this automation.');
      fields.name.focus();
      return;
    }
    if (!devices?.some(device => device.id === fields.device_id.value && eligibleScheduleDevice(device))) return;
    if (scheduleDraft.enabled && (!homeZone() || (!scheduleLocation?.location?.name && scheduleDraft.rules.some(rule => rule.triggers.some(trigger => trigger.kind !== 'time'))))) {
      text('schedule-error', homeZone() ? 'Set your home location to use sun events.' : 'Set your home time zone before saving an automation.');
      view.querySelector('[data-open-schedule-location]').focus();
      return;
    }
    saveSchedule({id:scheduleEditor || null, draft:scheduleDraft,
      body:scheduleBody({...scheduleDraft, name, device_id:fields.device_id.value, repeat:fields.repeat.value})});
    return;
  }
  if (event.target.id !== 'automation-form') return;
  event.preventDefault();
  const draft = automationDraft;
  if (!draft || !owner() || mutation || automationPending) return;
  const rule = automations.find(row => row.id === draft.id);
  if (draft.id && !rule) return;
  const device_ids = eligibleAutomationDevices(draft.id).filter(device => draft.selected.has(device.id)).map(device => device.id);
  const virtual_device_name = draft.virtual ? draft.name.trim() : null;
  if (device_ids.length < 2 || device_ids.length !== draft.selected.size || (draft.virtual && !virtual_device_name)) return;
  saveAutomation({id:draft.id, previousVirtualId:rule?.virtual_device_id, body:{device_ids, enabled:rule?.enabled ?? true, virtual_device_name}});
});
document.addEventListener('click', event => {
  for (const picker of wizard.querySelectorAll('.picker[open]')) if (!picker.contains(event.target)) picker.open = false;
  const button = event.target.closest('button');
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
  const {dataset} = button;
  const has = key => Object.hasOwn(dataset, key);
  if (has('page')) navigate({page:dataset.page, ...(dataset.page === 'settings' && page === 'settings' && {tab})});
  else if (has('tab')) navigate({page:'settings', tab:dataset.tab});
  else if (has('retryHome')) loadHome();
  else if (has('retryAutomations')) loadAutomations();
  else if (has('newAutomation')) openAutomationChooser();
  else if (has('closeAutomationChooser')) {
    el('automation-chooser').close();
    view.querySelector('[data-new-automation]')?.focus();
  }
  else if (has('chooseSync') || has('chooseSchedule') || has('chooseState')) {
    el('automation-chooser').close();
    if (has('chooseSync')) editAutomation();
    else if (has('chooseState')) editStateAutomation();
    else editSchedule();
  }
  else if (has('retryState')) loadStateAutomations();
  else if (has('editState')) editStateAutomation(dataset.editState);
  else if (has('toggleState')) {
    const row = stateCatalog?.automations.find(row => row.id === dataset.toggleState);
    if (row && !stateIsLocked() && (row.enabled || row.rules.every(stateRuleSupported))) saveStateAutomation({id:row.id, body:{...stateBody({...row, enabled:!row.enabled}), revision:row.revision}});
  }
  else if (has('checkState')) saveStateAutomation();
  else if (has('dismissState') && !mutation && statePending) {
    statePending = null;
    stateError = '';
    if (stateEditor !== null) returnTo({page:'automations'});
    loadStateAutomations();
  }
  else if (has('backState') && !mutation && !statePending) returnTo({page:'automations'});
  else if (stateDraft && !stateIsLocked() && has('addStateRule') && stateDraft.rules.length < stateRuleLimit) {
    renderStateRules(stateDraft.rules.push(newStateRule()) - 1);
  }
  else if (stateDraft && !stateIsLocked() && has('removeStateRule') && stateDraft.rules.length > 1) {
    const index = Number(dataset.removeStateRule);
    stateDraft.rules.splice(index, 1);
    renderStateRules(Math.min(index, stateDraft.rules.length - 1));
  }
  else if (has('retrySchedules')) loadSchedules();
  else if (has('editSchedule')) editSchedule(dataset.editSchedule);
  else if (has('toggleSchedule')) {
    const row = schedules?.find(item => item.id === dataset.toggleSchedule);
    if (row) saveSchedule({id:row.id, body:scheduleBody({...row, enabled:!row.enabled})});
  }
  else if (has('checkSchedule')) saveSchedule();
  else if (has('dismissSchedule') && !mutation && schedulePending) {
    schedulePending = null;
    scheduleError = '';
    if (scheduleEditor !== null) returnTo({page:'automations'});
    loadSchedules();
  }
  else if (has('backSchedule') && !mutation && !schedulePending) returnTo({page:'automations'});
  else if (has('openScheduleLocation')) openScheduleLocation(button);
  else if (has('closeScheduleLocation')) closeScheduleLocation();
  else if (has('checkScheduleLocation')) updateScheduleLocation();
  else if (has('applyScheduleTime')) applyScheduleTime(button.closest('[data-schedule-picker]'));
  else if (has('scheduleSolar')) chooseScheduleTrigger(button.closest('[data-schedule-picker]'), {kind:dataset.scheduleSolar});
  else if (scheduleDraft && !mutation && !schedulePending && has('addScheduleRule')) {
    const r = scheduleDraft.rules.push(newScheduleRule()) - 1;
    renderScheduleRules();
    focusScheduleButton('scheduleTrigger', `${r}:0`);
  }
  else if (scheduleDraft && !mutation && !schedulePending && has('removeScheduleRule') && scheduleDraft.rules.length > 1) {
    scheduleDraft.rules.splice(Number(dataset.removeScheduleRule), 1);
    renderScheduleRules();
    view.querySelector('[data-add-schedule-rule]').focus();
  }
  else if (scheduleDraft && !mutation && !schedulePending && has('addScheduleTrigger')) {
    const r = dataset.addScheduleTrigger, t = scheduleDraft.rules[r].triggers.push(clockTrigger()) - 1;
    renderScheduleRules();
    focusScheduleButton('scheduleTrigger', `${r}:${t}`);
  }
  else if (scheduleDraft && !mutation && !schedulePending && has('removeScheduleTrigger')) {
    const [r, t] = dataset.removeScheduleTrigger.split(':'), triggers = scheduleDraft.rules[r].triggers;
    if (triggers.length <= 1) return;
    triggers.splice(Number(t), 1);
    renderScheduleRules();
    focusScheduleButton('addScheduleTrigger', r);
  }
  else if (has('editAutomation')) {
    const rule = automations?.find(row => row.id === dataset.editAutomation);
    if (rule) editAutomation(rule);
  }
  else if (has('toggleAutomation')) {
    const rule = automations?.find(row => row.id === dataset.toggleAutomation);
    if (rule) saveAutomation({id:rule.id, previousVirtualId:rule.virtual_device_id, body:{device_ids:rule.device_ids, enabled:!rule.enabled, virtual_device_name:rule.virtual_device_name}});
  }
  else if (has('checkAutomation')) saveAutomation();
  else if (has('dismissAutomation') && !mutation && automationPending) {
    automationDraft = automationPending = null;
    if (automationEditor !== null) leaveAutomationEditor();
    loadAutomations(true);
  }
  else if ((has('backAutomations') || has('cancelAutomation')) && !mutation && !automationPending) leaveAutomationEditor();
  else if (has('deviceDetail')) openDeviceDetail(dataset.deviceDetail);
  else if (has('backDevice')) leaveDeviceDetail();
  else if (has('retryHistory') && deviceDetail) loadDeviceHistory();
  else if (has('editDevice')) openDeviceEditor();
  else if (has('manageDevice')) openDeviceDialog(dataset.manageDevice);
  else if (deviceAction && deviceDialog.contains(button)) {
    if (has('cancelDevice') || has('cancelForgetMysa')) cancelDeviceDialog();
    else if (has('checkMysa')) recoverMysaRemoval('check');
    else if (has('mysaStatus')) recoverMysaRemoval('status');
    else if (has('forgetMysa') && !mutation && deviceAction.mode === 'remove' && ['unconfirmed', 'still_paired'].includes(deviceAction.mysaRemoval)) {
      deviceAction.mode = 'forget';
      renderDeviceDialog();
    }
    else if (has('checkDevice')) changeDevice(true);
    else if (has('editVirtualGroup') && owner() && deviceAction.mode === 'options' && isVirtual(deviceAction.target) && !mutation) {
      const id = deviceAction.target.id;
      closeDeviceDialog(false);
      const turn = generation;
      void Promise.resolve(navigate({page:'automations'})).then(() => {
        if (turn !== generation || page !== 'automations' || automationDraft) return;
        const rule = automations?.find(row => row.virtual_device_id === id);
        if (rule) editAutomation(rule);
      });
    }
    else if ((has('renameDevice') || has('removeDevice')) && deviceAction.mode === 'options' && !mutation) {
      deviceAction.mode = has('renameDevice') ? 'rename' : 'remove';
      if (deviceAction.mode === 'remove' && isMysa(deviceAction.target)) recoverMysaRemoval('status');
      else renderDeviceDialog();
    }
  }
  else if (has('power')) control(button);
  else if (has('refreshDevice')) control(button, true);
  else if (has('open')) openWizard(button);
  else if (has('close')) closeWizard();
  else if (has('manual')) manualMode(true);
  else if (has('scan')) checkAddress();
  else if (has('back')) manualMode(false);
  else if (has('rescan')) {
    text('wizard-error');
    const source = sourceFor(dataset.rescan);
    if (source === kasa && flow.networkError) readNetworks();
    scanSource(source);
  }
  else if (has('saveMysa')) saveMysaPairing(button);
  else if (has('import')) importSelected();
});
refresh();
