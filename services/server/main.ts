import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { prepareDatabase } from './storage.js';
import { createLocalAuth, pendingSetupCode } from './local-auth.js';
import { deviceHistory, retireSmartThings, routeDeviceManagement, routeHome } from './home.js';
import { createKasaAdapter, type KasaAdapter } from './kasa.js';
import { kasaHome } from './kasa-home.js';
import { automationHome } from './automation-home.js';
import { scheduleHome } from './schedule-home.js';
import { createMysaAdapter, type MysaAdapter } from './mysa.js';
import { mysaHome } from './mysa-home.js';
import { createDaikinAdapter, type DaikinAdapter } from './daikin.js';
import { daikinHome } from './daikin-home.js';
import { listenerPort } from './port.js';
import { allowedUrls, allowedUrlsPath, configuredOrigins } from './origins.js';
import { logsPath, operationalLogs, type RecordOperationalLog } from './operational-logs.js';
import { createZigbeeDiscovery, runPetSafeZigbee, testZigbeeConnection, zigbeeCoordinatorsPath, zigbeeCreatePath, zigbeeNetworkPath, zigbeeTestPath, zigbeeTestReport, type ZigbeeDiscovery, type ZigbeeTarget, type ZigbeeTest } from './zigbee.js';
import { Problem, json, jsonBody } from './http.js';
import { petSafePaths, petSafeSettings, type PetSafeTransport } from './petsafe-zigbee.js';
import { startHerdsmanCandidate, type HerdsmanCandidate } from './zigbee-herdsman.js';
import { stateAutomationHome, type StateObservation } from './state-automation-home.js';

const maxBody = 64 * 1024;
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";
const loopback='127.0.0.1';

function assets() {
  return new Map([['/','accounts.html','text/html'],['/accounts.js','accounts.js','text/javascript'],['/accounts.css','accounts.css','text/css']].map(([route,file,kind])=>[
    route,{body:readFileSync(new URL(`./web/${file}`,import.meta.url),'utf8'),kind},
  ]));
}

async function httpRequest(incoming: IncomingMessage, port: number, byHost: (host: string) => URL | undefined, localDefault: boolean) {
  const method=incoming.method ?? 'GET';
  const host=incoming.headersDistinct.host?.length===1?incoming.headers.host:undefined;
  const external=host ? byHost(host.toLowerCase()) : undefined;
  const defaultHost=localDefault && (host===`${loopback}:${port}` || host?.toLowerCase()===`localhost:${port}`);
  if (incoming.socket.remoteAddress!==loopback || (!external && !defaultHost)) {
    throw new Problem(403,'Unexpected Roost host');
  }
  const origin=external?.origin ?? `http://${host}`;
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

export async function startServer({dbPath,port,origins=[],kasaAdapter=createKasaAdapter(),mysaAdapter=createMysaAdapter(),mysaPollMs,daikinAdapter=createDaikinAdapter(),daikinPollMs,zigbeeDiscovery=createZigbeeDiscovery(),zigbeeTest=testZigbeeConnection,petSafeTransport,zigbeeHerdsman,windowsServiceOwnerSetup=false,maintenance}: {
  dbPath:string;port:number;origins?:readonly URL[];kasaAdapter?:KasaAdapter;mysaAdapter?:MysaAdapter;mysaPollMs?:number;
  daikinAdapter?:DaikinAdapter;daikinPollMs?:number;zigbeeDiscovery?:ZigbeeDiscovery;zigbeeTest?:ZigbeeTest;petSafeTransport?:PetSafeTransport;zigbeeHerdsman?:HerdsmanCandidate;windowsServiceOwnerSetup?:boolean;maintenance?:()=>boolean
}, scheduleClock: {now?:()=>number;pollMs?:number} = {}) {
  const configured=new Map(origins.map(origin=>[origin.host,origin]));
  let byHost=(host: string)=>configured.get(host);
  const files=assets();
  const index=files.get('/')!;
  index.body=index.body.replace('</head>','<meta name="roost-mysa" content="homekit"><meta name="roost-daikin" content="lan"><meta name="roost-logs" content="available"></head>');
  let held=false;
  let zigbeeBusy=false;
  let zigbeeScannedAt=-Infinity;
  const zigbeeTargets=new Map<string,ZigbeeTarget>();
  const zigbeePairSelections=new Set<string>();
  const maintenanceActive=()=>{
    let blocked=true; // An indeterminate hold must not admit traffic or polling.
    try { blocked=maintenance?.() ?? false; } catch {}
    if (blocked && !held) {
      zigbeeTargets.clear();
      zigbeePairSelections.clear();
      automations?.invalidate();
      schedules?.suspend();
      stateAutomations?.suspend();
      kasa?.suspend();
      mysa?.suspend();
      daikin?.suspend();
    } else if (!blocked && held) kasa?.resume();
    held=blocked;
    return blocked;
  };
  // Better Auth can hold an asynchronous transaction on its connection. Never
  // run app queries on that connection, lest they join an unrelated transaction.
  let authDb:DatabaseSync|undefined;
  let kasa:ReturnType<typeof kasaHome>|undefined;
  let mysa:ReturnType<typeof mysaHome>|undefined;
  let daikin:ReturnType<typeof daikinHome>|undefined;
  let automations:ReturnType<typeof automationHome>|undefined;
  let schedules:ReturnType<typeof scheduleHome>|undefined;
  let stateAutomations:ReturnType<typeof stateAutomationHome>|undefined;
  let historySweep:NodeJS.Timeout|undefined;
  let recordLog:RecordOperationalLog|undefined;
  let actualPort=0;
  let handle:((req:Request,peer:string,extendDeviceDeadline:(milliseconds?:number)=>void)=>Promise<Response>)|undefined;
  const options={maxHeaderSize:16*1024,headersTimeout:3000,requestTimeout:10000,keepAliveTimeout:5000};
  const server=createServer(options);
  const path=prepareDatabase(dbPath);
  const db=new DatabaseSync(path);
  server.on('request',(incoming:IncomingMessage,out:ServerResponse)=>{
    void (async()=>{
      let response:Response;
      try {
        const requiresGate=maintenance!==undefined && !((incoming.method==='GET'||incoming.method==='HEAD') && incoming.url?.split('?',1)[0]==='/healthz');
        if(requiresGate && maintenanceActive()) {
          // Don't read a request body or hand it to the app while held.
          out.setHeader('Connection','close');
          throw new Problem(503,'Roost is in maintenance');
        }
        const peer=incoming.socket.remoteAddress ?? '';
        const req=await httpRequest(incoming,actualPort,byHost,!origins.length);
        // A hold could have been placed while the request body was arriving.
        if(requiresGate && maintenanceActive()) throw new Problem(503,'Roost is in maintenance');
        response=handle?await handle(req,peer,(milliseconds=25_000)=>out.setTimeout(milliseconds)):json({error:'Roost is starting'},503);
      } catch(error) {
        if (!(error instanceof Problem)) {
          recordLog?.('request-failure');
          console.error('Roost request failed:',error instanceof Error?error.name:'unknown error');
        }
        response=error instanceof Problem?json({error:error.message},error.status):json({error:'Internal server error'},500);
      }
      try { await send(out,incoming.method,response); }
      catch { out.destroy(); }
    })();
  });
  server.setTimeout(10_000, socket=>socket.destroy());
  let herdsman: Awaited<ReturnType<typeof startHerdsmanCandidate>> | undefined;
  const shutdown=async()=>{
    clearInterval(historySweep);
    const endingState=stateAutomations?.stop();
    const endingSchedules=schedules?.stop();
    const endingMysa=mysa?.stop();
    const endingDaikin=daikin?.stop();
    const ending=automations?.stop();
    await kasa?.stop();
    await ending;
    await endingSchedules;
    await endingMysa;
    await endingDaikin;
    await endingState;
    if(server.listening) await new Promise<void>((done,reject)=>server.close(e=>e?reject(e):done()));
    await herdsman?.close();
    if(authDb?.isOpen)authDb.close();
    if(db.isOpen)db.close();
  };
  try {
    const desktopSetup = windowsServiceOwnerSetup ? {
      grantFile:join(dirname(path),'desktop-owner-grant.json'),
      pendingFile:join(dirname(path),'pending-owner-setup'),
    } : undefined;
    if (desktopSetup) {
      // The data directory was verified by prepareDatabase. Retire any broker
      // grant left by the previous process before accepting HTTP requests.
      for (const file of [desktopSetup.grantFile,desktopSetup.pendingFile]) rmSync(file,{force:true});
    }
    const listening=once(server,'listening'); server.listen(port,loopback); await listening;
    actualPort=(server.address() as AddressInfo).port;
    const localOrigin=new URL(`http://${loopback}:${actualPort}`);
    const url=origins[0]?.origin ?? `http://${loopback}:${actualPort}`;
    if (desktopSetup && configured.get(localOrigin.host)?.origin!==localOrigin.origin) {
      throw new Error('Windows service owner setup requires the exact HTTP listener origin');
    }
    db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;`);
    const logs=operationalLogs(db);
    recordLog=logs.record;
    const history=deviceHistory(db);
    retireSmartThings(db);
    history.prune();
    historySweep=setInterval(()=>{
      try { if (!maintenanceActive()) history.prune(); }
      catch { logs.record('history-prune'); console.error('Roost could not prune device history'); }
    },60 * 60_000).unref();
    authDb=new DatabaseSync(path);
    authDb.exec('PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON');
    const auth=await createLocalAuth(authDb,url,db,origins.map(origin=>origin.origin),desktopSetup && {
      origin:localOrigin.origin, grantFile:desktopSetup.grantFile,
      onClaim:()=>{
        // Retire the marker first so the broker stops issuing new grants.
        for (const file of [desktopSetup.pendingFile,desktopSetup.grantFile]) {
          try { rmSync(file,{force:true}); }
          catch { logs.record('owner-setup-cleanup'); console.error('Roost could not clear a desktop owner setup file'); }
        }
      },
    });
    if (desktopSetup && auth.needsOwnerSetup()) writeFileSync(desktopSetup.pendingFile,'pending\n',{flag:'wx',mode:0o600});
    const access=allowedUrls(db,origins.length ? origins : [localOrigin,new URL(`http://localhost:${actualPort}`)],!auth.needsOwnerSetup());
    byHost=access.byHost;
    const unavailable=(id: string)=>automations?.invalidate(id);
    const observe: StateObservation=(...args)=>{
      try { stateAutomations?.observe(...args); }
      catch { stateAutomations?.remove(args[0]);console.error('Roost could not process a state automation observation'); }
    };
    const localKasa=kasa=kasaHome(db,kasaAdapter,history,maintenance ? maintenanceActive : undefined,unavailable,logs.record,observe);
    const localMysa=mysa=mysaHome(db,mysaAdapter,{blocked:maintenanceActive,localOrigin:localOrigin.origin,pollMs:mysaPollMs,recordLog:logs.record,observe});
    const localDaikin=daikin=daikinHome(db,daikinAdapter,maintenanceActive,daikinPollMs,logs.record,observe);
    const petSafe=petSafeSettings(db,petSafeTransport ?? (async (target,command,authorize)=>{
      if (herdsman) return herdsman.operate(target,command,authorize);
      if (command.kind === 'configure_reporting') return {stage:'unsupported'};
      const result=await runPetSafeZigbee(target,command,authorize);
      const stage=result.stage==='read_verified' ? 'read' : result.stage==='command_verified' ? 'controlled' :
        result.stage==='command_unconfirmed' ? 'control_unconfirmed' : result.stage;
      return {...result,stage};
    }),Date.now,zigbeeHerdsman?.target,async (ieee,authorize)=>herdsman?.verifyExistingDoor(ieee,authorize),logs.record);
    if (zigbeeHerdsman) {
      if (petSafeTransport) throw new Error('Select one Zigbee transport');
      const {databasePath,databaseBackupPath,backupPath} = zigbeeHerdsman.options;
      if (databasePath !== join(dirname(path),'zigbee-devices.db') || databaseBackupPath !== join(dirname(path),'zigbee-devices.bak') ||
          backupPath !== join(dirname(path),'zigbee-coordinator.json')) throw new Error('Keep the candidate Zigbee files inside the private Roost directory');
      herdsman = await startHerdsmanCandidate(zigbeeHerdsman,report=>{
        if (!maintenanceActive()) petSafe.receiveReport(report);
      });
    }
    const localAutomations=automations=automationHome(db, {
      recordLog:logs.record,
      blocked:maintenanceActive,
      operate:(device,on,guard,expected) => localKasa.operate(device.id,on,guard,expected),
    });
    const localSchedules=schedules=scheduleHome(db,{
      eligible:localAutomations.isScheduleTarget,operate:localAutomations.scheduledPower,
      blocked:maintenanceActive,recordLog:logs.record,...scheduleClock,
    });
    const localStateAutomations=stateAutomations=stateAutomationHome(db,{
      eligible:localAutomations.isScheduleTarget,operate:localAutomations.scheduledPower,blocked:maintenanceActive,
    });
    handle=async(req,peer,extendDeviceDeadline)=>{
      const path=new URL(req.url).pathname, read=req.method==='GET'||req.method==='HEAD';
      if(path==='/healthz'&&read){db.prepare('SELECT 1').get();return json({status:'ok'});}
      const asset=files.get(path);
      if(asset&&read)return new Response(asset.body,{headers:{'Content-Type':`${asset.kind}; charset=utf-8`,'Content-Security-Policy':csp,'Referrer-Policy':'no-referrer'}});
      const authResponse=await auth.route(req,path,peer);
      if(authResponse)return authResponse;
      if(!path.startsWith('/api/v1/'))return json({error:'Not found'},404);
      const session=await auth.session(req);
      if(path===allowedUrlsPath) {
        if(session.role!=='owner') throw new Problem(403,'Only the owner can manage allowed URLs');
        return access.route(req);
      }
      if(path===logsPath) {
        if(session.role!=='owner') throw new Problem(403,'Only the owner can read Roost logs');
        if(!read) return Response.json({error:'Method not allowed'},{status:405,headers:{Allow:'GET, HEAD','Cache-Control':'no-store'}});
        return Response.json({entries:logs.list()},{headers:{'Cache-Control':'no-store'}});
      }
      if(path===zigbeeCoordinatorsPath || path===zigbeeTestPath || path===zigbeeNetworkPath || path===zigbeeCreatePath || petSafePaths.includes(path)) {
        const scan=path===zigbeeCoordinatorsPath;
        const createNetwork=path===zigbeeCreatePath;
        const checkNetwork=path===zigbeeNetworkPath || createNetwork;
        const allowed=scan ? 'GET' : 'POST';
        if(session.role!=='owner') throw new Problem(403,'Only the owner can scan or test Zigbee coordinators');
        const guard=async()=>{
          if((await auth.session(req)).role!=='owner') throw new Problem(403,'Only the owner can scan or test Zigbee coordinators');
          if(maintenanceActive()) throw new Problem(503,'Roost is in maintenance');
        };
        if(zigbeeBusy) throw new Problem(429,'A Zigbee coordinator scan or test is already running');
        zigbeeBusy=true;
        try {
          if(petSafePaths.includes(path)) {
            if(herdsman && req.method==='POST' && path===`${petSafePaths[0]}/pair`) throw new Problem(409,'The Ember candidate cannot pair a door');
            if(req.method==='POST') extendDeviceDeadline(path===`${petSafePaths[0]}/pair` ? 120_000 : 39_000);
            return await petSafe.route(req,path,guard,id=>performance.now()-zigbeeScannedAt<=5*60_000 && zigbeePairSelections.delete(id) ? zigbeeTargets.get(id) : undefined);
          }
          if(req.method!==allowed) return Response.json({error:'Method not allowed'},{status:405,headers:{Allow:allowed}});
          if (herdsman) throw new Problem(409,'The Ember candidate owns the Zigbee coordinator');
          if(scan) {
            zigbeeTargets.clear();
            zigbeePairSelections.clear();
            const {supported,coordinators}=await zigbeeDiscovery().catch(()=>{throw new Problem(503,'Could not scan for Zigbee coordinators');});
            await guard();
            zigbeeScannedAt=performance.now();
            return json({supported,coordinators:coordinators.map(({model,port,instanceId})=>{
              if(!supported || !port || !instanceId) return {model,port};
              const test_id=randomUUID();
              zigbeeTargets.set(test_id,{port,instanceId});
              return {model,port,test_id};
            })});
          }
          const {test_id,confirm,replace}=await jsonBody(req,createNetwork ? ['test_id','confirm','replace'] : ['test_id']);
          if(replace!==undefined && typeof replace!=='boolean') throw new Problem(422,'Confirm whether to replace the saved network');
          if(typeof test_id!=='string'|| !/^[0-9a-f-]{36}$/.test(test_id)) throw new Problem(422,'Select a Zigbee coordinator from a scan');
          if(createNetwork && confirm!==true) throw new Problem(422,'Confirm that you want to create a Zigbee network');
          await guard();
          const target=zigbeeTargets.get(test_id);
          if(!target || performance.now()-zigbeeScannedAt>5*60_000) throw new Problem(409,'Scan for coordinators again before testing');
          if(createNetwork) {
            zigbeeTargets.delete(test_id);
            zigbeePairSelections.delete(test_id);
            extendDeviceDeadline();
          }
          const result=await zigbeeTest(target,checkNetwork,createNetwork,createNetwork ? guard : undefined,replace===true).catch(()=>{throw new Problem(503,'Could not complete the Zigbee coordinator test');});
          const network = result.network_identity ?? (result as typeof result & {network?:string}).network;
          if(createNetwork && result.stage==='formation_verified' && result.ezsp_version===4) petSafe.recordNetwork(target,network,replace===true);
          const report=zigbeeTestReport(target.port,result,checkNetwork);
          if(report.outcome==='changed') zigbeeTargets.delete(test_id);
          await guard();
          if(!report.outcome) return json({error:'Could not complete the Zigbee coordinator test',port:report.port,details:report.details},503);
          if(path!==zigbeeNetworkPath) return json(report);
          const commissioning=result.stage==='network_checked' && result.network_state==='saved' && petSafe.canPair(target,network);
          if(commissioning) zigbeePairSelections.add(test_id);
          else zigbeePairSelections.delete(test_id);
          const commissioning_status=commissioning ? 'ready' : 'not_ready';
          return json({...report,commissioning,commissioning_status});
        } finally { zigbeeBusy=false; }
      }
      const recheck=()=>auth.session(req);
      const stateResponse=await localStateAutomations.route(req,path,session,recheck);
      if(stateResponse)return stateResponse;
      const scheduleResponse=await localSchedules.route(req,path,session,recheck);
      if(scheduleResponse)return scheduleResponse;
      const mysaResponse=await localMysa.route(req,path,session,recheck,extendDeviceDeadline);
      if(mysaResponse)return mysaResponse;
      const daikinResponse=await localDaikin.route(req,path,session,recheck);
      if(daikinResponse)return daikinResponse;
      const managementResponse=await routeDeviceManagement(db,req,path,session,{
        recheck, blocked:maintenanceActive, pruneAutomation:id=>{
          const cleanup=localAutomations.pruneDevice(id);
          return ()=>{cleanup();localStateAutomations.remove(id);};
        },
        changeVirtualDevice:localAutomations.changeVirtualDevice,
        prepareRemoval:(id,provider)=>provider==='daikin' ? localDaikin.prepareRemoval(id) : localKasa.prepareRemoval(id), history,
      });
      if(managementResponse)return managementResponse;
      const automationResponse=await localAutomations.route(req,path,session,recheck);
      if(automationResponse)return automationResponse;
      const kasaResponse=await localKasa.route(req,path,session,recheck);
      if(kasaResponse)return kasaResponse;
      return await routeHome(db,req,localAutomations.virtualDevices)??json({error:'Not found'},404);
    };
    if(!maintenanceActive()) logs.record('server-start');
    return {url, port:actualPort, close:shutdown, setupCode:!desktopSetup && origins.length ? pendingSetupCode(db) : undefined};
  } catch(error) {await shutdown();throw error;}
}

function defaultDatabase() {
  const root=process.platform==='win32'?process.env.APPDATA:process.env.XDG_CONFIG_HOME||join(homedir(),'.config');
  if(!root)throw new Error('Could not locate the user configuration directory');
  return join(root,'Roost','roost.sqlite');
}

async function main() {
  const {values}=parseArgs({options:{port:{type:'string'},db:{type:'string'},'setup-code':{type:'boolean'},help:{type:'boolean',short:'h'}}});
  if(values.help){console.log('Usage: npm start -- [--port PORT] [--db path/to/private/roost.sqlite] [--setup-code]\nListener port defaults to ROOST_PORT or 8080.');return;}
  const port=listenerPort(values.port), origins=configuredOrigins();
  const dbPath=values.db ?? defaultDatabase();
  if(values['setup-code']) {
    if(!origins.length || !existsSync(dbPath)) throw new Error('No pending owner setup. Start Roost with ROOST_URL first.');
    using db=new DatabaseSync(prepareDatabase(dbPath),{readOnly:true});
    const code=pendingSetupCode(db);
    if(!code) throw new Error('No pending owner setup. If an owner exists, sign in normally.');
    console.log(code);
    return;
  }
  if(!values.db) mkdirSync(dirname(dirname(dbPath)),{recursive:true,mode:0o700});
  const server=await startServer({dbPath,port,origins});
  if(server.setupCode) console.log(`Roost owner setup code: ${server.setupCode}`);
  console.log(`Roost listening at http://${loopback}:${server.port}${origins.length?` for ${origins.map(origin=>origin.origin).join(', ')}`:''}`);
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>void server.close().catch(error=>{console.error(error);process.exitCode=1;}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  void main().catch((error:unknown)=>{console.error(error instanceof Error?error.message:'Roost could not start');process.exitCode=1;});
}
