import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIPv4 } from 'node:net';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { prepareDatabase } from './storage.js';
import { createLocalAuth } from './local-auth.js';
import { routeHome } from './home.js';
import { Problem, json } from './http.js';

const maxBody = 64 * 1024;
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
type DirectTLS = {origin:URL;address:string;cert:Buffer;key:Buffer;setupCode?:string};
function assets() {
  return new Map([['/','accounts.html','text/html'],['/accounts.js','accounts.js','text/javascript'],['/accounts.css','accounts.css','text/css']].map(([route,file,kind])=>[
    route,{body:readFileSync(new URL(`./web/${file}`,import.meta.url),'utf8'),kind},
  ]));
}

async function httpRequest(incoming: IncomingMessage, port: number, tls: DirectTLS | undefined) {
  const method=incoming.method ?? 'GET';
  const host=incoming.headersDistinct.host?.length===1?incoming.headers.host:undefined;
  if (tls ? host?.toLowerCase()!==tls.origin.host :
    incoming.socket.remoteAddress!=='127.0.0.1' || (host!==`127.0.0.1:${port}` && host?.toLowerCase()!==`localhost:${port}`)) {
    throw new Problem(403,tls?'Unexpected Roost host':'Roost is local-only');
  }
  const origin=tls?.origin.origin ?? `http://${host}`;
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
    // Better Auth credentials are opt-in bearer headers, never ambient cookies.
    if(name.toLowerCase()!=='set-cookie') out.setHeader(name,value);
  }
  out.setHeader('Cache-Control','no-store');out.setHeader('X-Content-Type-Options','nosniff');
  if(response.status===413) out.setHeader('Connection','close');
  if(response.status!==204) out.setHeader('Content-Length',body.length);
  out.writeHead(response.status);
  out.end(method==='HEAD'?undefined:body);
}

export async function startServer({dbPath,port,tls}: {dbPath:string;port:number;tls?:DirectTLS}) {
  const files=assets();
  // Better Auth can hold an asynchronous transaction on its connection. Never
  // run app queries on that connection, lest they join an unrelated transaction.
  let authDb:DatabaseSync|undefined;
  let actualPort=0;
  let handle:((req:Request,peer:string)=>Promise<Response>)|undefined;
  const options={maxHeaderSize:16*1024,headersTimeout:3000,requestTimeout:10000,keepAliveTimeout:5000};
  const server=tls?createHttpsServer({...options,cert:tls.cert,key:tls.key,handshakeTimeout:5000}):createServer(options);
  const path=prepareDatabase(dbPath);
  const db=new DatabaseSync(path);
  server.on('request',(incoming:IncomingMessage,out:ServerResponse)=>{
    void (async()=>{
      let response:Response;
      try {
        const peer=incoming.socket.remoteAddress ?? '';
        const req=await httpRequest(incoming,actualPort,tls);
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
    if(!tls) {
      const listening=once(server,'listening'); server.listen(port,'127.0.0.1'); await listening;
      actualPort=(server.address() as AddressInfo).port;
    }
    const url=tls?.origin.origin ?? `http://127.0.0.1:${actualPort}`;
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;`);
    authDb=new DatabaseSync(path);
    authDb.exec('PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON');
    const auth=await createLocalAuth(authDb,url,db,tls&&{code:tls.setupCode});
    handle=async(req,peer)=>{
      const path=new URL(req.url).pathname, read=req.method==='GET'||req.method==='HEAD';
      if(path==='/healthz'&&read){db.prepare('SELECT 1').get();return json({status:'ok'});}
      const asset=files.get(path);
      if(asset&&read)return new Response(asset.body,{headers:{'Content-Type':`${asset.kind}; charset=utf-8`,'Content-Security-Policy':csp,'Referrer-Policy':'no-referrer'}});
      const authResponse=await auth.route(req,path,peer);
      if(authResponse)return authResponse;
      if(!path.startsWith('/api/v1/'))return json({error:'Not found'},404);
      await auth.session(req);
      return await routeHome(db,req)??json({error:'Not found'},404);
    };
    if(tls) {
      const listening=once(server,'listening'); server.listen(port,tls.address); await listening;
      actualPort=(server.address() as AddressInfo).port;
    }
    return {url, port:actualPort, close:shutdown};
  } catch(error) {await shutdown();throw error;}
}

function defaultDatabase() {
  const root=process.platform==='win32'?process.env.APPDATA:process.env.XDG_CONFIG_HOME||join(homedir(),'.config');
  if(!root)throw new Error('Could not locate the user configuration directory');
  return join(root,'Roost','roost.sqlite');
}

function tailscaleTLS(explicitPort:number|undefined): (DirectTLS & {port:number}) | undefined {
  const {ROOST_URL:url,ROOST_TAILSCALE_HOST:host,ROOST_TAILSCALE_IP:address,ROOST_TLS_DIR:dir,ROOST_SETUP_CODE:setupCode}=process.env;
  if(!url && !host && !address && !dir) return;
  const label='[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  const domain=`${label}\\.${label}\\.ts\\.net`;
  if(url && (url!==url.trim() || !new RegExp(`^https://${domain}(?::[0-9]{1,5})?/?$`,'i').test(url) || !URL.canParse(url))) {
    throw new Error('ROOST_URL must be an HTTPS MagicDNS origin, for example https://machine.tailnet.ts.net:8080');
  }
  if(!url && (!host || host!==host.trim() || !new RegExp(`^${domain}$`,'i').test(host))) {
    throw new Error('ROOST_TAILSCALE_HOST must be the full machine name (machine.tailnet.ts.net)');
  }
  const origin=new URL(url || `https://${host}:${explicitPort ?? 8080}`);
  const port=Number(origin.port || 443);
  if(url && explicitPort!==undefined && explicitPort!==port) throw new Error('ROOST_URL port must match --port');
  if(!address || !isIPv4(address) || !address.startsWith('100.') ||
    Number(address.split('.')[1])<64 || Number(address.split('.')[1])>127) {
    throw new Error('ROOST_TAILSCALE_IP must be this machine’s Tailscale IPv4 address (tailscale ip -4)');
  }
  if(!dir || !port) throw new Error('Tailscale HTTPS requires ROOST_TLS_DIR and a nonzero port');
  return {origin,port,address,cert:readFileSync(join(dir,'cert.pem')),key:readFileSync(join(dir,'key.pem')),setupCode};
}

async function main() {
  const {values}=parseArgs({options:{port:{type:'string'},db:{type:'string'},help:{type:'boolean',short:'h'}}});
  if(values.help){console.log('Usage: npm start -- [--port PORT] [--db path/to/private/roost.sqlite]');return;}
  if(values.port!==undefined && (!/^\d+$/.test(values.port) || Number(values.port)>65535))throw new Error('Port must be an integer from 0 to 65535');
  const explicitPort=values.port===undefined ? undefined : Number(values.port);
  const tls=tailscaleTLS(explicitPort), port=tls?.port ?? explicitPort ?? 8080;
  const dbPath=values.db ?? defaultDatabase();
  if(!values.db) mkdirSync(dirname(dirname(dbPath)),{recursive:true,mode:0o700});
  const server=await startServer({dbPath,port,tls});
  console.log(`Roost listening at ${server.url} (simulation only)`);
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>void server.close().catch(error=>{console.error(error);process.exitCode=1;}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error:unknown)=>{console.error(error instanceof Error?error.message:'Roost could not start');process.exitCode=1;});
}
