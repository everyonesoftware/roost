import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function createOwnerInBrowser(browser, profile, origin, grant, credentials, setupHint = 'Windows tray icon') {
  const child = spawn(browser, ['--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  const closed = new Promise(resolve => child.once('close', resolve));
  let spawnError, socket;
  child.on('error', error => { spawnError = error; });
  try {
    const wait = async (description, fn) => {
      for (let i = 0; i < 100; i++) {
        assert.ifError(spawnError);
        const value = await fn();
        if (value) return value;
        await delay(50);
      }
      assert.fail(description);
    };
    const port = await wait('browser did not start', async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).trim().split(/\r?\n/)[0]);
    const page = await wait('browser tab not found', async () => {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return pages.find(candidate => candidate.type === 'page' && candidate.url === 'about:blank');
    });
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open');
    const pending = new Map();
    let sequence = 0;
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    };
    const send = async (method, params) => {
      const id = ++sequence;
      const reply = new Promise(resolve => pending.set(id, resolve));
      socket.send(JSON.stringify({ id, method, params }));
      const result = await reply;
      if (result.error) throw new Error(`Browser command failed: ${method}`);
      return result.result;
    };
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (result.exceptionDetails) throw new Error('Browser evaluation failed');
      return result.result.value;
    };
    const navigate = async url => {
      const response = await send('Page.navigate', { url });
      assert.ok(!response.errorText, 'could not open preview page');
    };
    await navigate(origin);
    await wait('direct browser entry did not block owner setup', () => evaluate(`document.querySelector('#auth-form')?.hidden && document.querySelector('#access-copy')?.textContent.includes(${JSON.stringify(setupHint)})`));
    // Use a fresh document to test the exact URL the Windows shell will open.
    await navigate('about:blank');
    await wait('document did not unload', () => evaluate(`location.href === 'about:blank'`));
    await navigate(`${origin}/#roost-setup=${grant}`);
    await wait('tray entry did not unlock setup and strip the grant from the URL', () => evaluate(`document.querySelector('#access')?.hidden === false && document.querySelector('#auth-form')?.hidden === false && !location.hash && document.querySelector('#setup-code')?.hidden`));
    await evaluate(`(() => {
      const credentials = ${JSON.stringify(credentials)};
      const form = document.querySelector('#auth-form');
      form.elements.username.value = credentials.username;
      form.elements.password.value = credentials.password;
      form.requestSubmit();
    })()`);
    await wait('dashboard did not open after owner setup', () => evaluate(`document.querySelector('#shell')?.hidden === false && document.querySelector('#identity')?.textContent === ${JSON.stringify(credentials.username)}`));
    assert.ok(await evaluate('sessionStorage.length === 0 && localStorage.length === 0 && !document.cookie'));
  } finally {
    socket?.close();
    child.kill();
    await closed;
  }
}
