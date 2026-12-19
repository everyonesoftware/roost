// Adapt only the embedded Windows preview page. The deployed web source is unchanged.
function replaceOnce(source, from, to) {
  const first = source.indexOf(from);
  if (first === -1 || source.indexOf(from, first + from.length) !== -1) {
    throw new Error(`Roost native setup could not find a unique browser integration point: ${from.split('\n')[0]}`);
  }
  return source.slice(0, first) + to + source.slice(first + from.length);
}

export function nativeAccountScript(source) {
  source = source.replaceAll('\r\n', '\n');
  source = replaceOnce(source, 'const setupCode = authForm.elements.setup_code;', `let previewSetupGrant = '';
if (location.hash.startsWith('#roost-setup=')) {
  const grant = /^#roost-setup=([0-9a-f]{64})$/.exec(location.hash)?.[1] || '';
  // Never send the grant in a URL or keep it in browser storage/history.
  history.replaceState(null, '', location.pathname + location.search);
  previewSetupGrant = grant;
}`);
  source = replaceOnce(source, `    const remoteSetup = setup && status.setup_code_required === true;
    const title = setup ? 'Create owner account' : 'Sign in';
    text('access-title', title); text('access-submit', title);
    text('access-copy', setup ? 'Choose a local username and a password of at least 15 characters.' : 'Use your local Roost account.');
    el('setup-code').hidden = setupCode.disabled = !remoteSetup;
    setupCode.required = remoteSetup;
    if (!remoteSetup) setupCode.value = '';`, `    if (!setup) previewSetupGrant = '';
    const useTray = setup && !previewSetupGrant;
    const title = setup ? 'Create owner account' : 'Sign in';
    text('access-title', title); text('access-submit', title);
    text('access-copy', useTray ? 'Open Roost from its Windows tray icon to create the owner account.' : setup ? 'Choose a local username and a password of at least 15 characters.' : 'Use your local Roost account.');
    authForm.hidden = useTray;`);
  source = replaceOnce(source, `    if (setup && !setupCode.disabled) {
      credentials.setup_code = setupCode.value.trim();
      setupCode.value = '';
    }
    await api(setup ? 'auth/setup' : 'auth/sign-in', 'POST', credentials);`, `    if (setup) {
      if (!previewSetupGrant) return;
      credentials.setup_code = previewSetupGrant;
    }
    try { await api(setup ? 'auth/setup' : 'auth/sign-in', 'POST', credentials); }
    catch (error) {
      if (setup && (error.status === 401 || error.status === 403)) {
        previewSetupGrant = '';
        await refresh(true);
        return;
      }
      throw error;
    }
    previewSetupGrant = '';`);
  return source;
}

// Service mode uses the production auth UI, including remembered HTTPS sign-in.
// Only first-owner bootstrapping changes: the local Windows tray supplies a grant.
export function serviceAccountScript(source) {
  source = source.replaceAll('\r\n', '\n');
  source = replaceOnce(source, 'const setupCode = authForm.elements.setup_code;', `authForm.elements.setup_code.remove();
const desktopSetupOrigin = location.protocol === 'http:' && location.hostname === '127.0.0.1';
let ownerSetupGrant = '';
if (location.hash.startsWith('#roost-setup=')) {
  if (desktopSetupOrigin) {
    ownerSetupGrant = /^#roost-setup=([0-9a-f]{64})$/.exec(location.hash)?.[1] || '';
  }
  history.replaceState(null, '', location.pathname + location.search);
}`);
  // Keep the document's no-referrer default. The same-origin claim must still
  // send its local Origin; make that request's policy explicit across browsers.
  source = replaceOnce(source, '    ...(body && {body: JSON.stringify(body)}),', `    ...(body && {body: JSON.stringify(body)}),
    ...(path === 'auth/setup' && method === 'POST' && {referrerPolicy: 'same-origin'}),`);
  source = replaceOnce(source, '    const remoteSetup = setup && status.setup_code_required === true;\n', '');
  source = replaceOnce(source, `    el('setup-code').hidden = setupCode.disabled = !remoteSetup;
    setupCode.required = remoteSetup;
    if (!remoteSetup) setupCode.value = '';`, `    if (!setup) ownerSetupGrant = '';
    authForm.hidden = setup && !ownerSetupGrant;
    if (authForm.hidden) text('access-copy', desktopSetupOrigin
      ? 'Open Roost from its Windows tray icon to create the owner account.'
      : 'Finish owner setup on the Windows service host before signing in here.');`);
  source = replaceOnce(source, `    if (setup && !setupCode.disabled) {
      credentials.setup_code = setupCode.value.trim();
      setupCode.value = '';
    }
    await api(setup ? 'auth/setup' : 'auth/sign-in', 'POST', credentials);`, `    if (setup) {
      if (!ownerSetupGrant) return;
      credentials.setup_code = ownerSetupGrant;
    }
    try { await api(setup ? 'auth/setup' : 'auth/sign-in', 'POST', credentials); }
    catch (error) {
      if (setup && (error.status === 403 || error.status === 409)) {
        ownerSetupGrant = '';
        await refresh(true);
        return;
      }
      throw error;
    }
    ownerSetupGrant = '';`);
  return source;
}
