export class Problem extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

export async function jsonBody(req: Request, keys: readonly string[]): Promise<Record<string, unknown>> {
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new Problem(415, 'Content-Type must be application/json');
  }
  let value: unknown;
  try { value = await req.json(); }
  catch { throw new Problem(400, 'Expected one valid JSON object'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Problem(400, 'Expected one valid JSON object with recognized fields');
  }
  return value as Record<string, unknown>;
}
