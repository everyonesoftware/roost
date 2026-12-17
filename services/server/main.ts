import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { prepareDatabase } from './storage.js';
import { createLocalAuth, pendingSetupCode } from './local-auth.js';
import { routeHome } from './home.js';
import { createKasaAdapter, type KasaAdapter } from './kasa.js';
import { kasaHome } from './kasa-home.js';
import { Problem, json } from './http.js';

const maxBody = 64 * 1024;
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const loopback='127.0.0.1';
type ExternalOrigin = {origin:URL};
function assets() {
  return new Map([['/','accounts.html','text/html'],['/accounts.js','accounts.js','text/javascript'],['/accounts.css','accounts.css','text/css']].map(([route,file,kind])=>[
    route,{body:readFileSync(new URL(`./web/${file}`,import.meta.url),'utf8'),kind},
  ]));
}

async function httpRequest(incoming: IncomingMessage, port: number, external: ExternalOrigin | undefined) {
  const method=incoming.method ?? 'GET';
  const host=incoming.headersDistinct.host?.length===1?incoming.headers.host:undefined;
  if (incoming.socket.remoteAddress!==loopback || (external ? host?.toLowerCase()!==external.origin.host :
    host!==`${loopback}:${port}` && host?.toLowerCase()!==`localhost:${port}`)) {
    throw new Problem(403,external?'Unexpected Roost host':'Roost is local-only');
  }
  const origin=external?.origin.origin ?? `http://${host}`;
  const origins=incoming.headersDistinct.origin;
  if ((origins && (origins.length!==1 || origins[0]!==origin)) ||
    (!['GET','HEAD'].includes(method) && ['cross-site','same-site'].includes(String(incoming.headers['sec-fetch-site'])))) {
    throw new Problem(403,'Cross-origin requests are not allowed');
  }
  const path=incoming.url ?? '/';
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new Problem(400,'Invalid request path');
  if (['CONNECT','TRACE','TRACK'].includes(method)) throw new Problem(405,'Method not allowed');
  if (Number(incoming.headers['content-length'] ?? 0)>maxBody) throw new Problem(413,'Request body exceeds 64 KiB');
  const headers=new Headers();
  for(const [key,values] of Object.entries(incoming.headersDistinct)) for(const value of values ?? []) headers.append(key,value);
  let body:string|undefined;
  if (!['GET','HEAD'].includes(method)) {
    const chunks:Buffer[]=[];let size=0;
    for await(const chunk of incoming.iterator({destroyOnReturn:false})) {
      const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
      size+=bytes.length;if (size>maxBody) throw new Problem(413,'Request body exceeds 64 KiB');
      chunks.push(bytes);
    }
    if(size>0) {
      try { body = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,size)); }
      catch { throw new Problem(400,'Request body must be UTF-8'); }
    }
  }
  return new Request(`${origin}${path}`, {method,headers,body});
}

async function send(out:ServerResponse, method:string|undefined, response:Response) {
  const body=Buffer.from(await response.arrayBuffer());
  for(const [name,value] of response.headers) {
    if(name.toLowerCase()!=='set-cookie') out.setHeader(name,value);
  }
  // Only Roost's HTTP auth routes create cookie responses; Better Auth's raw
  // responses and auxiliary cookies are not forwarded.
  const cookies=response.headers.getSetCookie();
  if(cookies.length)out.setHeader('Set-Cookie',cookies);
  out.setHeader('Cache-Control','no-store');out.setHeader('X-Content-Type-Options','nosniff');
  if(response.status===413) out.setHeader('Connection','close');
  if(response.status!==204) out.setHeader('Content-Length',body.length);
  out.writeHead(response.status);
  out.end(method==='HEAD'?undefined:body);
}

export async function startServer({dbPath,port,external,kasaAdapter=createKasaAdapter()}: {dbPath:string;port:number;external?:ExternalOrigin;kasaAdapter?:KasaAdapter}) {
  const files=assets();
  // Better Auth can hold an asynchronous transaction on its connection. Never
  // run app queries on that connection, lest they join an unrelated transaction.
  let authDb:DatabaseSync|undefined;
  let actualPort=0;
  let handle:((req:Request,peer:string)=>Promise<Response>)|undefined;
  const options={maxHeaderSize:16*1024,headersTimeout:3000,requestTimeout:10000,keepAliveTimeout:5000};
  const server=createServer(options);
  const path=prepareDatabase(dbPath);
  const db=new DatabaseSync(path);
  server.on('request',(incoming:IncomingMessage,out:ServerResponse)=>{
    void (async()=>{
      let response:Response;
      try {
        const peer=incoming.socket.remoteAddress ?? '';
        const req=await httpRequest(incoming,actualPort,external);
        response=handle?await handle(req,peer):json({error:'Roost is starting'},503);
      } catch(error) {
        if (!(error instanceof Problem)) console.error('Roost request failed:',error instanceof Error?error.name:'unknown error');
        response=error instanceof Problem?json({error:error.message},error.status):json({error:'Internal server error'},500);
      }
      try { await send(out,incoming.method,response); }
      catch { out.destroy(); }
    })();
  });
  server.setTimeout(10_000, socket=>socket.destroy());
  const shutdown=async()=>{
    if(server.listening) await new Promise<void>((done,reject)=>server.close(e=>e?reject(e):done()));
    if(authDb?.isOpen)authDb.close();
    if(db.isOpen)db.close();
  };
  try {
    const listening=once(server,'listening'); server.listen(port,loopback); await listening;
    actualPort=(server.address() as AddressInfo).port;
    const url=external?.origin.origin ?? `http://${loopback}:${actualPort}`;
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;`);
    authDb=new DatabaseSync(path);
    authDb.exec('PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON');
    const auth=await createLocalAuth(authDb,url,db,!!external);
    const kasa=kasaHome(db,kasaAdapter);
    handle=async(req,peer)=>{
      const path=new URL(req.url).pathname, read=req.method==='GET'||req.method==='HEAD';
      if(path==='/healthz'&&read){db.prepare('SELECT 1').get();return json({status:'ok'});}
      const asset=files.get(path);
      if(asset&&read)return new Response(asset.body,{headers:{'Content-Type':`${asset.kind}; charset=utf-8`,'Content-Security-Policy':csp,'Referrer-Policy':'no-referrer'}});
      const authResponse=await auth.route(req,path,peer);
      if(authResponse)return authResponse;
      if(!path.startsWith('/api/v1/'))return json({error:'Not found'},404);
      const session=await auth.session(req);
      const kasaResponse=await kasa.route(req,path,session,()=>auth.session(req));
      if(kasaResponse)return kasaResponse;
      return await routeHome(db,req)??json({error:'Not found'},404);
    };
    return {url, port:actualPort, close:shutdown, setupCode:external ? pendingSetupCode(db) : undefined};
  } catch(error) {await shutdown();throw error;}
}

function defaultDatabase() {
  const root=process.platform==='win32'?process.env.APPDATA:process.env.XDG_CONFIG_HOME||join(homedir(),'.config');
  if(!root)throw new Error('Could not locate the user configuration directory');
  return join(root,'Roost','roost.sqlite');
}

function externalOrigin(): ExternalOrigin | undefined {
  const url=process.env.ROOST_URL;
  if(!url) return;
  const label='[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const domain=`${label}(?:\\.${label})*`;
  if(url!==url.trim() || !new RegExp(`^https://${domain}(?::[0-9]{1,5})?/?$`,'i').test(url) || !URL.canParse(url)) {
    throw new Error('ROOST_URL must be an HTTPS origin, for example https://roost.example.com');
  }
  const origin=new URL(url);
  if(origin.port==='0') throw new Error('ROOST_URL must not use port zero');
  return {origin};
}

async function main() {
  const {values}=parseArgs({options:{port:{type:'string'},db:{type:'string'},'setup-code':{type:'boolean'},help:{type:'boolean',short:'h'}}});
  if(values.help){console.log('Usage: npm start -- [--port PORT] [--db path/to/private/roost.sqlite] [--setup-code]');return;}
  if(values.port!==undefined && (!/^\d+$/.test(values.port) || Number(values.port)>65535))throw new Error('Port must be an integer from 0 to 65535');
  const port=Number(values.port ?? '8080'), external=externalOrigin();
  const dbPath=values.db ?? defaultDatabase();
  if(values['setup-code']) {
    if(!external || !existsSync(dbPath)) throw new Error('No pending owner setup. Start Roost with ROOST_URL first.');
    using db=new DatabaseSync(prepareDatabase(dbPath),{readOnly:true});
    const code=pendingSetupCode(db);
    if(!code) throw new Error('No pending owner setup. If an owner exists, sign in normally.');
    console.log(code);
    return;
  }
  if(!values.db) mkdirSync(dirname(dirname(dbPath)),{recursive:true,mode:0o700});
  const server=await startServer({dbPath,port,external});
  if(server.setupCode) console.log(`Roost owner setup code: ${server.setupCode}`);
  console.log(`Roost listening at http://${loopback}:${server.port}${external?` for ${server.url}`:''}`);
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>void server.close().catch(error=>{console.error(error);process.exitCode=1;}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error:unknown)=>{console.error(error instanceof Error?error.message:'Roost could not start');process.exitCode=1;});
}
