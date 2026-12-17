const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const domain = `${label}(?:\\.${label})*`;
const httpOrigin = new RegExp(`^https?://(?:${domain}|\\[[a-f0-9:.]+\\])(?::[0-9]{1,5})?/?$`, 'i');

export function configuredOrigins(value = process.env.ROOST_URL): URL[] {
  if (!value) return [];
  const byHost = new Map<string, URL>();
  for (const entry of value.split(',')) {
    const url = entry.trim();
    if (!httpOrigin.test(url) || !URL.canParse(url)) {
      throw new Error('ROOST_URL must contain valid HTTP or HTTPS origins');
    }
    const origin = new URL(url);
    if (origin.port === '0') throw new Error('ROOST_URL must not use port zero');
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
