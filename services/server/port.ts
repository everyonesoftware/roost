export function listenerPort(cli?: string, env = process.env.ROOST_PORT): number {
  const value = cli ?? env ?? '8080';
  const minimum = cli === undefined ? 1 : 0;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < minimum || port > 65535) {
    throw new Error(`${cli === undefined ? 'ROOST_PORT' : '--port'} must be an integer from ${minimum} to 65535`);
  }
  return port;
}
