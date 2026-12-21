const apiOrigin = 'https://api.smartthings.com';
const listPath = '/v1/devices';
const firstPage = `${apiOrigin}${listPath}?capability=switch`;
const maxBytes = 1024 * 1024;
const maxPages = 8;
const maxCandidates = 128;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Switch = {uuid: string; name: string; model: string};

function device(value: unknown, token: string): Switch | undefined {
  const raw = object(value);
  if (!raw || typeof raw.deviceId !== 'string' || !uuid.test(raw.deviceId) || raw.deviceId.toLowerCase() === token.toLowerCase() || !Array.isArray(raw.components)) return;
  const main = raw.components.map(object).filter(c => c?.id === 'main');
  if (main.length !== 1 || !Array.isArray(main[0]?.capabilities) || !main[0].capabilities.some(c => object(c)?.id === 'switch')) return;
  const safe = (text: unknown) => typeof text === 'string' && !/[\u0000-\u001f\u007f]/u.test(text) && Buffer.byteLength(text.trim()) <= 120 ? text.trim() : '';
  // Never persist or project any description that reflects the credential.
  if ([raw.label, raw.name, raw.deviceTypeName].some(text => typeof text === 'string' && text.includes(token))) return;
  return {uuid:raw.deviceId.toLowerCase(), name:safe(raw.label) || safe(raw.name) || 'SmartThings switch', model:safe(raw.deviceTypeName) || 'SmartThings'};
}

// Keep provider error details, response bodies and fetch exceptions private.
export class SmartThingsError extends Error {
  constructor(readonly status?: number, readonly resetMs?: number) { super('SmartThings request failed'); }
}

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new SmartThingsError();
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body.cancel().catch(() => {});
    throw new SmartThingsError();
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once:true});
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new SmartThingsError();
      chunks.push(chunk.value);
    }
    if (signal.aborted) throw new SmartThingsError();
    return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks, size)));
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

// Native fetch aborts its body stream too. The rejection race also bounds an
// injected transport or stalled body reader that doesn't honor AbortSignal.
async function within<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new SmartThingsError();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(new SmartThingsError());
    signal.addEventListener('abort', abort, {once:true});
  });
  try { return await Promise.race([stopped, action()]); }
  finally { signal.removeEventListener('abort', abort); }
}

export function smartThingsClient(outbound: typeof fetch, token: string, signal: AbortSignal) {
  async function call(url: string, body?: unknown) {
    try {
      return await within(signal, async () => {
        const res = await outbound(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {Authorization:`Bearer ${token}`, Accept:'application/json', ...(body !== undefined && {'Content-Type':'application/json;charset=utf-8'})},
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect:'error', cache:'no-store', signal,
        });
        if (!res.ok || res.redirected || signal.aborted) {
          void res.body?.cancel().catch(() => {});
          const reset = Number(res.headers.get('x-ratelimit-reset'));
          throw new SmartThingsError(res.status, Number.isFinite(reset) && reset > 0 ? reset : undefined);
        }
        return boundedJson(res, signal);
      });
    } catch (err) {
      throw err instanceof SmartThingsError ? err : new SmartThingsError();
    }
  }
  async function listPage(url = firstPage) {
    const page = object(await call(url));
    if (!page || !Array.isArray(page.items) || page.items.length > 512) throw new SmartThingsError();
    return {items: page.items as unknown[], next: object(page._links)?.next};
  }
  async function validate() { await listPage(); }
  async function list() {
    const result = new Map<string, Switch>();
    const seen = new Set<string>(), visited = new Set<string>();
    let url = firstPage;
    for (let n = 0; n < maxPages; n++) {
      if (visited.has(url)) throw new SmartThingsError();
      visited.add(url);
      const page = await listPage(url);
      for (const item of page.items) {
        const raw = object(item)?.deviceId;
        if (typeof raw !== 'string' || !uuid.test(raw)) continue;
        const id = raw.toLowerCase();
        if (seen.has(id)) { result.delete(id); continue; }
        seen.add(id);
        const parsed = device(item, token);
        if (parsed) result.set(id, parsed);
        if (result.size > maxCandidates) throw new SmartThingsError();
      }
      if (page.next === undefined || page.next === null) return [...result.values()];
      const href = object(page.next)?.href;
      if (typeof href !== 'string' || href.length > 2048) throw new SmartThingsError();
      const next = URL.canParse(href, url) ? new URL(href, url) : undefined;
      if (!next || next.origin !== apiOrigin || next.pathname !== listPath || next.username || next.password || next.hash ||
        [...next.searchParams].some(([key,value]) => key.includes(token) || value.includes(token))) throw new SmartThingsError();
      url = next.href;
    }
    throw new SmartThingsError();
  }
  function deviceUrl(id: string) {
    if (!uuid.test(id)) throw new SmartThingsError();
    return `${apiOrigin}${listPath}/${id}`;
  }
  async function identity(id: string) {
    const found = device(await call(deviceUrl(id)), token);
    if (found?.uuid !== id) throw new SmartThingsError();
    return found;
  }
  async function state(id: string) {
    const status = object(await call(`${deviceUrl(id)}/components/main/capabilities/switch/status`));
    const attribute = object(status?.switch);
    const value = attribute?.value;
    if (value !== 'on' && value !== 'off') throw new SmartThingsError();
    const timestamp = typeof attribute?.timestamp === 'string' ? Date.parse(attribute.timestamp) : NaN;
    return {on:value === 'on', updatedAt:Number.isFinite(timestamp) ? timestamp : undefined};
  }
  async function command(id: string, on: boolean) {
    const ack = object(await call(`${deviceUrl(id)}/commands`, {commands:[{
      component:'main', capability:'switch', command:on ? 'on' : 'off', arguments:[],
    }]}));
    const result = Array.isArray(ack?.results) && ack.results.length === 1 ? object(ack.results[0]) : undefined;
    if (result?.status !== 'ACCEPTED' && result?.status !== 'COMPLETED') throw new SmartThingsError();
  }
  return {validate, list, identity, state, command, signal};
}
