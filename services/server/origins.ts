import type { DatabaseSync } from 'node:sqlite';
import { Problem, json, jsonBody } from './http.js';

const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const domain = `${label}(?:\\.${label})*`;
const httpOrigin = new RegExp(`^https?://(?:${domain}|\\[[a-f0-9:.]+\\])(?::[0-9]{1,5})?/?$`, 'i');

export function parseOrigin(value: string): URL {
  const url = value.trim();
  if (!httpOrigin.test(url) || !URL.canParse(url)) {
    throw new Error('Enter a valid HTTP or HTTPS URL with no path, query, fragment, or credentials');
  }
  const origin = new URL(url);
  if (origin.port === '0') throw new Error('URLs must not use port zero');
  return origin;
}

export function configuredOrigins(value = process.env.ROOST_URL): URL[] {
  if (!value) return [];
  const byHost = new Map<string, URL>();
  for (const entry of value.split(',')) {
    let origin: URL;
    try { origin = parseOrigin(entry); }
    catch (error) { throw new Error(`ROOST_URL: ${(error as Error).message}`); }
    const previous = byHost.get(origin.host);
    // The loopback proxy connection cannot tell us the public scheme, and we do
    // not trust forwarded headers to distinguish two schemes on one Host.
    if (previous && previous.protocol !== origin.protocol) {
      throw new Error('ROOST_URL cannot use different schemes for the same host and port');
    }
    byHost.set(origin.host, origin);
  }
  return [...byHost.values()];
}

export const allowedUrlsPath = '/api/v1/settings/allowed-urls';
const maxUrls = 32;
const maxUrlLength = 512;

export function allowedUrls(db: DatabaseSync, fixedUrls: readonly URL[], hasOwner: boolean) {
  const fixed = new Map(fixedUrls.map(url => [url.host, url]));
  // The config table is initialized by local auth. Never enable saved proxy
  // URLs for a database that does not have an owner.
  const row = hasOwner ? db.prepare("SELECT value FROM roost_config WHERE key='allowed_urls'").get() : undefined;
  let managed = new Map(configuredOrigins(String(row?.value ?? '')).map(url => [url.host, url]));
  const byHost = (host: string) => fixed.get(host) ?? managed.get(host);
  const entries = (urls: Iterable<URL>) => [...urls].map(url => url.origin);
  const snapshot = () => json({
    fixed_urls: entries(fixed.values()),
    managed_urls: entries(managed.values()),
  });

  async function route(req: Request) {
    if (req.method === 'GET') return snapshot();
    if (req.method !== 'POST' && req.method !== 'DELETE') throw new Problem(405, 'Method not allowed');
    const current = new URL(req.url);
    if (req.headers.get('origin') !== current.origin) throw new Problem(403, 'Cross-origin requests are not allowed');
    const {url} = await jsonBody(req, ['url']);
    if (byHost(current.host)?.origin !== current.origin) throw new Problem(403, 'Unexpected Roost host');
    if (typeof url !== 'string' || url.length > maxUrlLength) throw new Problem(422, 'Enter one HTTP or HTTPS URL');
    let target: URL;
    try { target = parseOrigin(url); }
    catch (error) { throw new Problem(422, (error as Error).message); }
    const serverConfigured = fixed.has(target.host);
    const previous = managed.get(target.host);
    if (req.method === 'POST') {
      if (serverConfigured) throw new Problem(409, 'That host and port are already configured by the server');
      if (previous?.origin === target.origin) return snapshot();
      if (previous) throw new Problem(409, 'A URL with a different scheme already uses that host and port');
      if (managed.size >= maxUrls) throw new Problem(422, `You can add up to ${maxUrls} URLs`);
    } else {
      if (previous?.origin !== target.origin) {
        if (serverConfigured) throw new Problem(409, 'Server-configured URLs can’t be removed in Settings');
        return snapshot();
      }
      if (!serverConfigured && target.origin === current.origin) {
        throw new Problem(409, 'Open Roost from another allowed URL before removing this one');
      }
    }
    const next = new Map(managed);
    if (req.method === 'POST') next.set(target.host, target);
    else next.delete(target.host);
    db.prepare(`INSERT INTO roost_config (key,value) VALUES ('allowed_urls',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(entries(next.values()).join(','));
    managed = next;
    return snapshot();
  }
  return {byHost, route};
}
