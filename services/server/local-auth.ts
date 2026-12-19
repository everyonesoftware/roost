import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { betterAuth } from 'better-auth';
import { admin, bearer } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import { Problem, json, jsonBody } from './http.js';

const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const duration = 12 * 60 * 60;
const browserDuration = 7 * 24 * 60 * 60;
const browserCookie = '__Host-roost-session';
const signedToken = /^[A-Za-z0-9.%_+\-/=]{1,256}$/;
const cookieValue = (token:string, age:number) => `${browserCookie}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}`;
const emailFor = (username: string) => `${Buffer.from(username).toString('hex')}@roost.invalid`;
const storedHash = (salt: Uint8Array, hash: Uint8Array) => `roost-argon2id-v1:${Buffer.from(salt).toString('hex')}:${Buffer.from(hash).toString('hex')}`;
function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => argon2('argon2id', {
    message: password, nonce: salt, memory: 19 * 1024, passes: 2, parallelism: 1, tagLength: 32,
  }, (error, result) => error ? reject(error) : resolve(result)));
}
async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return storedHash(salt, await derive(password, salt));
}
async function verifyPassword({hash,password}: {hash:string;password:string}) {
  const m = /^roost-argon2id-v1:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(hash);
  return !!m && timingSafeEqual(Buffer.from(m[2], 'hex'), await derive(password, Buffer.from(m[1], 'hex')));
}
function authSecret(db: DatabaseSync) {
  db.exec('CREATE TABLE IF NOT EXISTS roost_config (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
  db.prepare("INSERT OR IGNORE INTO roost_config VALUES ('better_auth_secret', ?)").run(randomBytes(32).toString('base64url'));
  const row = db.prepare("SELECT value FROM roost_config WHERE key='better_auth_secret'").get();
  if (typeof row?.value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.value)) throw new Error('Invalid Better Auth secret in database');
  return row.value;
}
function moveLegacyAccounts(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    // Another startup may have completed the migration while acquiring the lock.
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get()) {
      db.exec('COMMIT'); return;
    }
    const legacy = db.prepare('SELECT id,username,role,password_hash,password_salt,created_at FROM users ORDER BY id').all();
    if (legacy.length > 0 && (legacy.filter(u => u.role === 'owner').length !== 1 || db.prepare('SELECT 1 FROM "user" LIMIT 1').get())) {
      throw new Error('Cannot safely merge existing and legacy account sets');
    }
    const user = db.prepare('INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt,role,banned) VALUES (?,?,?,0,?,?,?,0)');
    const publicId = db.prepare('INSERT INTO roost_public_ids (id,user_id) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET id=excluded.id');
    const account = db.prepare(`INSERT INTO account (id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES (?,?,'credential',?,?,?,?)`);
    for (const u of legacy) {
      const { id, username, role, password_hash: hash, password_salt: salt, created_at: created } = u;
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof created !== 'number' || typeof username !== 'string' || !usernamePattern.test(username) || (role !== 'owner' && role !== 'member') || !(hash instanceof Uint8Array) || hash.length !== 32 || !(salt instanceof Uint8Array) || salt.length !== 16) {
        throw new Error('Unsupported legacy account record; migration aborted');
      }
      const userId = String(id), time = new Date(created * 1000).toISOString();
      user.run(userId, username, emailFor(username), time, time, role === 'owner' ? 'admin' : 'user');
      publicId.run(id, userId);
      account.run(`legacy-${userId}`, userId, userId, storedHash(salt, hash), time, time);
    }
    db.exec('DROP TABLE IF EXISTS sessions; DROP TABLE users; COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const unauthenticated = () => new Problem(401, 'Sign-in required');
const roleError = () => new Problem(403, 'Only the owner can manage accounts');
type User = { id:string; name:string; role?:string|null };
const profile = (id:number, u: Pick<User,'name'|'role'>) => ({id, username:u.name, role:u.role === 'admin' ? 'owner' : 'member'});
function bearerHeaders(req:Request) {
  const h = new Headers();
  const token = req.headers.get('authorization');
  if (token && /^Bearer [A-Za-z0-9.%_+\-/=]{1,256}$/.test(token)) h.set('Authorization', token);
  return h;
}
function isSetupCode(value:unknown): value is string {
  return typeof value==='string' && value.length===64 && !/[^0-9a-f]/.test(value);
}
export type WindowsServiceOwnerSetup = { origin:string; grantFile:string; onClaim:()=>void };

function desktopGrantCode(path:string) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>256) return undefined;
    const grant = JSON.parse(readFileSync(path,'utf8'));
    if (!grant || typeof grant!=='object' || Object.keys(grant).length!==2 ||
      !isSetupCode(grant.code) || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt<=Date.now()) return undefined;
    return grant.code;
  } catch {
    // A missing or unreadable broker grant is never a reason to fall back.
    return undefined;
  }
}

export function pendingSetupCode(db: DatabaseSync) {
  const schema = db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('roost_config','user')`).get();
  if (schema?.n!==2) return undefined;
  const row = db.prepare(`SELECT value FROM roost_config WHERE key='owner_setup_code'
    AND NOT EXISTS (SELECT 1 FROM "user" WHERE role='admin')`).get();
  return isSetupCode(row?.value) ? row.value : undefined;
}
async function credentials(req:Request, create: boolean, setupCode?:()=>string|undefined) {
  const data = await jsonBody(req, setupCode ? ['username', 'password', 'setup_code'] : ['username', 'password']);
  if (setupCode) {
    const expected = setupCode();
    if (!isSetupCode(expected) || !isSetupCode(data.setup_code) ||
      !timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(data.setup_code,'hex'))) {
      throw new Problem(403, 'A valid owner setup code is required');
    }
  }
  const username = typeof data.username === 'string' ? data.username.trim().toLowerCase() : '';
  const password = typeof data.password === 'string' ? data.password : '';
  if (create && (!usernamePattern.test(username) || [...password].length < 15 || Buffer.byteLength(password) > 512)) {
    throw new Problem(422, 'Use a 3–32 character username and a password of at least 15 characters and at most 512 bytes');
  }
  return { username, password };
}

export async function createLocalAuth(db: DatabaseSync, baseURL: string, reads: DatabaseSync, origins: readonly string[], windowsService?:WindowsServiceOwnerSetup) {
  const remote = origins.length > 0;
  const auth = betterAuth({
    database: db, secret: authSecret(db), baseURL, appName: 'Roost', telemetry: {enabled:false},
    trustedOrigins: remote ? [...origins] : [baseURL],
    session: { expiresIn: duration, disableSessionRefresh: true, cookieCache: { enabled:false } },
    emailAndPassword: { enabled:true, disableSignUp:true, minPasswordLength: 15, maxPasswordLength: 512,
      password: { hash:hashPassword, verify:verifyPassword },
    },
    // Roost rate-limits the HTTP entry points before doing password work.
    rateLimit: {enabled:false}, plugins: [admin(), bearer({ requireSignature:true })],
  });
  await (await auth.$context).runMigrations();
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS roost_one_owner ON "user" (role) WHERE role='admin';
    CREATE TABLE IF NOT EXISTS roost_public_ids (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL UNIQUE REFERENCES "user"(id) ON DELETE CASCADE
    );`);
  moveLegacyAccounts(db);
  db.exec(`INSERT INTO roost_public_ids (user_id)
      SELECT id FROM "user" WHERE id NOT IN (SELECT user_id FROM roost_public_ids) ORDER BY createdAt,id;
    CREATE TRIGGER IF NOT EXISTS roost_public_id_for_new_user AFTER INSERT ON "user" BEGIN
      INSERT INTO roost_public_ids (user_id) VALUES (NEW.id);
    END;
    CREATE INDEX IF NOT EXISTS roost_session_expiry ON session(expiresAt);
    CREATE TRIGGER IF NOT EXISTS roost_limit_sessions AFTER INSERT ON session BEGIN
      DELETE FROM session WHERE expiresAt <= NEW.createdAt;
      DELETE FROM session WHERE id IN (
        SELECT id FROM session WHERE userId = NEW.userId AND id <> NEW.id
        ORDER BY createdAt DESC,id DESC LIMIT -1 OFFSET 31
      );
    END;`);
  const ownerExists = () => !!reads.prepare(`SELECT 1 FROM "user" WHERE role='admin'`).get();
  db.exec(`CREATE TRIGGER IF NOT EXISTS roost_clear_setup_code AFTER INSERT ON "user" WHEN NEW.role='admin' BEGIN
    DELETE FROM roost_config WHERE key='owner_setup_code';
  END;`);
  if (!windowsService && remote && !ownerExists()) {
    db.prepare(`INSERT OR IGNORE INTO roost_config (key,value) SELECT 'owner_setup_code', ?
      WHERE NOT EXISTS (SELECT 1 FROM "user" WHERE role='admin')`).run(randomBytes(32).toString('hex'));
    if (!pendingSetupCode(reads) && !ownerExists()) throw new Error('Invalid owner setup code in database');
  }
  const persistentCode = !windowsService && remote ? pendingSetupCode(reads) : undefined;
  const setupCode = windowsService ? () => desktopGrantCode(windowsService.grantFile) : remote ? () => persistentCode : undefined;
  // The HTTP listener constructs this URL from the current exact Host allowlist.
  const browserRequest = (req:Request) => req.url.startsWith('https://') && req.headers.get('x-roost-browser') === '1';
  const requireOrigin = (req:Request) => {
    if (req.headers.get('origin') !== new URL(req.url).origin) throw new Problem(403,'Cross-origin requests are not allowed');
  };
  function sessionHeaders(req:Request) {
    const headers=bearerHeaders(req);
    if (req.headers.has('authorization') || !browserRequest(req)) return {headers,cookie:false};
    const cookies=(req.headers.get('cookie') ?? '').split(';').map(part=>part.trim()).filter(part=>part.startsWith(`${browserCookie}=`));
    const token=cookies.length===1 ? cookies[0].slice(browserCookie.length+1) : '';
    if (!signedToken.test(token)) return {headers,cookie:false};
    if (req.method!=='GET' && req.method!=='HEAD') requireOrigin(req);
    headers.set('Authorization',`Bearer ${token}`);
    return {headers,cookie:true};
  }
  const nameExists = (username:string) => !!reads.prepare(`SELECT 1 FROM "user" WHERE email=?`).get(emailFor(username));
  const publicProfile = (user:User) => {
    const row=reads.prepare('SELECT id FROM roost_public_ids WHERE user_id=?').get(user.id);
    if (typeof row?.id!=='number' || !Number.isSafeInteger(row.id)) throw new Error('Account is missing a valid Roost ID');
    return profile(row.id,user);
  };
  let working = false;
  const failures = new Map<string, { count:number; until:number }>();
  const maxPeers = 4096;
  async function passwordSlot(action:()=>Promise<Response>) {
    if (working) return json({error:'Password verification is busy; try again'},429);
    working = true;
    try { return await action(); } finally { working=false; }
  }
  async function authenticated(req:Request) {
    const {headers,cookie}=sessionHeaders(req);
    if (!headers.has('authorization')) throw unauthenticated();
    const result = await auth.api.getSession({headers});
    if (!result) throw unauthenticated();
    const account=publicProfile(result.user);
    const context=cookie ? createHash('sha256').update(result.session.id).digest('hex') : undefined;
    const expected=req.headers.get('x-roost-session-context');
    if (cookie && ((req.method!=='GET' && req.method!=='HEAD') || expected!==null) && expected!==context) {
      throw new Problem(401,'Your browser sign-in changed. Review the current account before trying again.');
    }
    return {account,headers,context};
  }
  async function session(req:Request) { return (await authenticated(req)).account; }
  async function signIn(username:string,password:string,status:number,remember:boolean) {
    const result = await auth.api.signInEmail({ body:{email:emailFor(username),password,rememberMe:true}, returnHeaders:true });
    const token = result.headers.get('set-auth-token');
    if (!token || !signedToken.test(token)) throw new Error('Better Auth returned no signed session token');
    const response = json(publicProfile(result.response.user),status);
    if (remember) {
      const expiry=new Date(Date.now()+browserDuration*1000).toISOString();
      if (db.prepare('UPDATE session SET expiresAt=? WHERE token=?').run(expiry,result.response.token).changes!==1) {
        throw new Error('Could not set browser session expiry');
      }
      response.headers.set('Set-Cookie',cookieValue(token,browserDuration));
    } else response.headers.set('X-Roost-Session',token);
    return response;
  }
  async function route(req:Request, path:string, peer:string): Promise<Response|null> {
    const method=req.method;
    if (path === '/api/v1/auth/setup' && method === 'GET') {
      const needsSetup=!ownerExists();
      return json({needs_setup:needsSetup,...(needsSetup && setupCode && {setup_code_required:true})});
    }
    if (path === '/api/v1/auth/setup' && method === 'POST') {
      const remember=browserRequest(req);
      if (remember) requireOrigin(req);
      if (windowsService && (peer!=='127.0.0.1' || new URL(req.url).origin!==windowsService.origin ||
        req.headers.get('origin')!==windowsService.origin)) {
        throw new Problem(403,'Windows service owner setup must be completed on this PC');
      }
      if (setupCode && ownerExists()) throw new Problem(409,'Owner is already set up');
      const {username,password}=await credentials(req,true,setupCode);
      return passwordSlot(async()=>{
        if (ownerExists()) throw new Problem(409,'Owner is already set up');
        try { await auth.api.createUser({body:{email:emailFor(username),name:username,password,role:'admin'}}); }
        catch (e) { if (ownerExists()) throw new Problem(409,'Owner is already set up'); throw e; }
        windowsService?.onClaim();
        return signIn(username,password,201,remember);
      });
    }
    if (path === '/api/v1/auth/sign-in' && method === 'POST') {
      const remember=browserRequest(req);
      if (remember) requireOrigin(req);
      const {username,password}=await credentials(req,false);
      return passwordSlot(async()=>{
        const now=Date.now();
        const previous=failures.get(peer);
        const window=previous && previous.until>now ? previous : {count:0,until:now+60_000};
        // Count all usernames together for each direct socket peer; neither
        // a rotating username nor a forwarded header earns a new allowance.
        if(window.count>=5){const response=json({error:'Too many sign-in attempts; try again shortly'},429);response.headers.set('Retry-After',String(Math.max(1,Math.ceil((window.until-now)/1000))));return response;}
        try {
          if(!usernamePattern.test(username)||Buffer.byteLength(password)>512) throw new Problem(401,'Invalid username or password');
          return await signIn(username,password,200,remember);
        } catch(e) {
          if (!(e instanceof Problem) && !(e instanceof APIError && e.statusCode === 401)) throw e;
          if(window.count===0) {
            if(previous) failures.delete(peer);
            // Insertion order tracks window age. Bound memory under a large
            // tailnet without denying all previously unseen peers.
            if(failures.size>=maxPeers) failures.delete(failures.keys().next().value!);
            failures.set(peer,window);
          }
          window.count++;
          throw new Problem(401,'Invalid username or password');
        }
      });
    }
    if (path === '/api/v1/auth/session' && method === 'GET') {
      const {account,context}=await authenticated(req);
      return json({...account,...(context && {browser_session:context})});
    }
    if (path === '/api/v1/auth/sign-out' && method === 'POST') {
      const {headers}=await authenticated(req);
      await auth.api.signOut({headers});
      // The library can clear its cookie even when deleting the session fails.
      if (await auth.api.getSession({headers})) throw new Problem(503,'Could not revoke session; try again');
      // The revoked cookie is inert. An asynchronous clear could erase a
      // replacement sign-in cookie issued by another tab during this request.
      return new Response(null,{status:204});
    }
    if (path === '/api/v1/accounts' && (method === 'GET' || method === 'POST')) {
      const {account,headers}=await authenticated(req);
      if (account.role!=='owner') throw roleError();
      if (method==='GET') {
        const rows=reads.prepare('SELECT p.id,u.name,u.role FROM roost_public_ids p JOIN "user" u ON p.user_id=u.id ORDER BY p.id').all() as {id:number;name:string;role:string|null}[];
        return json(rows.map(row=>profile(row.id,row)));
      }
      const {username,password}=await credentials(req,true);
      return passwordSlot(async()=>{
        if (nameExists(username)) throw new Problem(409,'Username already exists');
        try {
          const result=await auth.api.createUser({headers,body:{email:emailFor(username),name:username,password,role:'user'}});
          return json(publicProfile(result.user),201);
        } catch(e) {
          if (nameExists(username)) throw new Problem(409,'Username already exists');
          if (e instanceof APIError && e.statusCode===401) throw unauthenticated();
          if (e instanceof APIError && e.statusCode===403) throw roleError();
          throw e;
        }
      });
    }
    return null;
  }
  return {route, session, needsOwnerSetup:()=>!ownerExists()};
}
