import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer, request } from 'node:http';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, argon2Sync } from 'node:crypto';
import { startServer } from './main.js';

const password = 'roost synthetic passphrase only';
const scratch = process.env.ROOST_TEST_TMP ?? resolve('.test-data');

function fixture() { mkdirSync(scratch,{recursive:true,mode:0o700}); const dir=mkdtempSync(join(scratch,'roost-')); return {dir,dbPath:join(dir,'private','roost.sqlite')}; }
function client(base:string) {
 return async (route:string,status:number,method='GET',body?:unknown,token?:string,headers:Record<string,string>={})=>{
  const h={...(body!==undefined?{'Content-Type':'application/json'}:{}),...(token?{Authorization:`Bearer ${token}`} :{}),...headers};
  const r=await fetch(base+route,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),redirect:'error'});
  const text=await r.text(); assert.equal(r.status,status,`${method} ${route}: ${text}`);
  const data: any = text && r.headers.get('content-type')?.includes('application/json') ? JSON.parse(text):text;
  return {data,token:r.headers.get('x-roost-session') ?? undefined,headers:r.headers};
 };
}
const setup='/api/v1/auth/setup', signIn='/api/v1/auth/sign-in', signOut='/api/v1/auth/sign-out', accounts='/api/v1/accounts', devices='/api/v1/devices', dashboard='/api/v1/dashboard', scenes='/api/v1/scenes';

test('owner manages proxy URLs without changing the listener or weakening auth',async()=>{
 const f=fixture(); let server;
 const settings='/api/v1/settings/allowed-urls';
 const url='https://roost.example.test:8080', host=new URL(url).host;
 const credentials={username:'owner',password};
 const options={dbPath:f.dbPath,port:0};
 const remote=(path:string, method='GET', headers:Record<string,string>={}, body?:unknown)=>new Promise<{status:number;headers:import('node:http').IncomingHttpHeaders;body:string}>((resolve,reject)=>{
  const content=body===undefined?undefined:JSON.stringify(body);
  const req=request({hostname:'127.0.0.1',port:server!.port,path,method,headers:{Host:host,...(content!==undefined?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(content)}:{}),...headers},signal:AbortSignal.timeout(5000)},async res=>{
   try { const chunks=[]; for await (const chunk of res) chunks.push(chunk); resolve({status:res.statusCode!,headers:res.headers,body:Buffer.concat(chunks).toString()}); }
   catch (error) { reject(error); }
  });
  req.on('error',reject); req.end(content);
 });
 try {
  server=await startServer(options);
  let local=client(server.url);
  assert.equal((await remote('/')).status,403);
  await local(settings,401);
  await local(settings,401,'POST',{url},undefined,{Origin:server.url});
  const owner=(await local(setup,201,'POST',credentials)).token!;
  await local(accounts,201,'POST',{username:'member',password},owner);
  const member=(await local(signIn,200,'POST',{username:'member',password})).token!;
  await local(settings,403,'GET',undefined,member);
  await local(settings,403,'POST',{url},member,{Origin:server.url});
  await local(settings,403,'POST',{url},owner);
  await local(settings,403,'POST',{url},owner,{Origin:url});
  for (const bad of ['https://*.example.test','https://user@example.test','https://example.test/path','https://example.test?query','https://example.test:0',`${url}, https://other.test`]) {
   await local(settings,422,'POST',{url:bad},owner,{Origin:server.url});
  }
  assert.deepEqual((await local(settings,200,'GET',undefined,owner)).data.managed_urls,[]);
  assert.deepEqual((await local(settings,200,'POST',{url:url+'/'},owner,{Origin:server.url})).data.managed_urls,[url]);
  await local(settings,409,'POST',{url:url.replace('https:','http:')},owner,{Origin:server.url});
  assert.equal((await remote('/')).status,200);
  assert.equal((await remote('/','GET',{Host:'roost.example.test:8081','X-Forwarded-Host':host})).status,403);
  assert.equal((await remote(devices)).status,401);
  const browser={Origin:url,'X-Roost-Browser':'1'};
  const loggedIn=await remote(signIn,'POST',browser,credentials);
  assert.equal(loggedIn.status,200);
  const [cookie]=loggedIn.headers['set-cookie'] ?? [];
  assert.match(cookie ?? '',/^__Host-roost-session=.*; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/);
  const cookieHeaders={Cookie:cookie.split(';')[0],'X-Roost-Browser':'1'};
  const session=await remote('/api/v1/auth/session','GET',cookieHeaders);
  assert.equal(session.status,200);
  const bound={...browser,...cookieHeaders,'X-Roost-Session-Context':JSON.parse(session.body).browser_session};
  assert.equal((await remote(settings,'DELETE',{...browser,...cookieHeaders},{url})).status,401);
  assert.equal((await remote(settings,'DELETE',bound,{url})).status,409);
  await server.close(); server=await startServer(options); local=client(server.url);
  assert.equal((await remote(devices,'GET',cookieHeaders)).status,200);
  assert.deepEqual((await local(settings,200,'GET',undefined,owner)).data.managed_urls,[url]);
  await local(settings,200,'DELETE',{url},owner,{Origin:server.url});
  assert.equal((await remote('/','GET',cookieHeaders)).status,403);
  await local('/healthz',200);
  await server.close(); server=await startServer(options);
  assert.equal((await remote('/')).status,403);
 } finally {await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('an owner can remove a saved URL overridden by a fixed URL',async()=>{
 const f=fixture(); let server;
 const settings='/api/v1/settings/allowed-urls', url='https://roost.example.test:8080';
 try {
  server=await startServer({dbPath:f.dbPath,port:0});
  let api=client(server.url);
  const noReuse={Connection:'close'};
  const token=(await api(setup,201,'POST',{username:'owner',password},undefined,noReuse)).token;
  await api(settings,200,'POST',{url},token,{...noReuse,Origin:server.url});
  const local=server.url, port=server.port;
  await server.close();
  const fixed=[local,url.replace('https:','http:')];
  server=await startServer({dbPath:f.dbPath,port,origins:fixed.map(value=>new URL(value))});
  api=client(server.url);
  assert.deepEqual((await api(settings,200,'GET',undefined,token,noReuse)).data,{fixed_urls:fixed,managed_urls:[url]});
  await api(settings,409,'DELETE',{url:fixed[1]},token,{...noReuse,Origin:local});
  assert.deepEqual((await api(settings,200,'DELETE',{url},token,{...noReuse,Origin:local})).data,{fixed_urls:fixed,managed_urls:[]});
  await server.close();
  server=await startServer({dbPath:f.dbPath,port});
  assert.deepEqual((await client(server.url)(settings,200,'GET',undefined,token,noReuse)).data.managed_urls,[]);
 } finally {await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('startup atomically retires actual SmartThings rows and prunes only affected sync groups',async()=>{
 const f=fixture(); let server;
 const legacy='smartthings.'+'a'.repeat(32), legacy2='smartthings.'+'b'.repeat(32);
 const kasaIds=['kasa.'+'c'.repeat(32),'kasa.'+'d'.repeat(32),'kasa.'+'e'.repeat(32),'kasa.'+'f'.repeat(32),'kasa.'+'1'.repeat(32)];
 const plugs=kasaIds.map((id,i)=>({key:`key${i}`,address:`192.168.1.${40+i}`,name:id,model:'Fixture',kind:'switch' as const,on:false}));
 const writes:string[]=[];
 const options={dbPath:f.dbPath,port:0,kasaAdapter:{
  async discover(){assert.fail('Upgrade must not discover devices');},
  async read(){throw new Error('Fixture device is offline');},
  async power(address:string,key:string,on:boolean,beforeWrite?:(current:boolean)=>void|Promise<void>){
   const plug=plugs.find(item=>item.address===address)!;
   assert.equal(plug.key,key);
   await beforeWrite?.(plug.on);
   writes.push(key); plug.on=on;
   return {...plug};
  },
 }};
 const sim='samsung-sim', rules='/api/v1/automations';
 const rule=(key:string,device_ids:string[])=>{
  const uuid=`00000000-0000-4000-8000-00000000000${key}`;
  return {id:`sync.${uuid}`,device_ids,enabled:false,virtual_device_name:`Control ${key}`,virtual_device_id:`virtual.${uuid}`};
 };
 const keep=rule('2',[kasaIds[0],legacy,kasaIds[1]]), dissolve=rule('1',[legacy2,kasaIds[2]]), untouched=rule('3',kasaIds.slice(3));
 const layout={sections:[{id:'top',name:'Favorites',device_ids:[legacy,kasaIds[0],sim,legacy2]},{id:'bottom',name:'Also pinned',device_ids:[legacy]}]};
 const remainingLayout={sections:[{...layout.sections[0],device_ids:[kasaIds[0],sim]},{...layout.sections[1],device_ids:[]}]};
 const at=Date.now()-1000;
 const row=(id:string,provider:string)=>({id,provider,kind:'switch',simulated:false,on:false,reachable:false,name:id,room:'Office',icon:'bulb'});
 const inspect=(db:DatabaseSync)=>({records:db.prepare('SELECT kind,id,body FROM records ORDER BY kind,id').all(),history:db.prepare('SELECT * FROM device_state_history ORDER BY sequence').all()});
 try {
  server=await startServer(options); let api=client(server.url);
  const owner=(await api(setup,201,'POST',{username:'owner',password})).token!;
  await api(accounts,201,'POST',{username:'member',password},owner);
  const member=(await api(signIn,200,'POST',{username:'member',password})).token!;
  const simulation=(await api(devices,201,'POST',{id:sim,provider:'samsung',kind:'switch',name:'Samsung fixture'},owner)).data;
  await server.close(); server=undefined;
  {
   using db=new DatabaseSync(f.dbPath);
   const insert=db.prepare('INSERT INTO records(kind,id,body) VALUES(?,?,?)');
   const save=(kind:string,id:string,value:unknown)=>insert.run(kind,id,Buffer.from(JSON.stringify(value)));
   for(const [i,id] of kasaIds.entries()) {
    save('device',id,row(id,'kasa'));
    const {key,address}=plugs[i];
    save('kasa-binding',id,{key,address});
   }
   for(const id of [legacy,legacy2]) {
    save('device',id,row(id,'smartthings'));
    save('smartthings-binding',id,{uuid:'fixture'});
    db.prepare('INSERT INTO device_state_history(device_id,at_ms,state) VALUES(?,?,?)').run(id,at,0);
   }
   db.prepare('INSERT INTO device_state_history(device_id,at_ms,state) VALUES(?,?,?)').run(kasaIds[0],at,1);
   save('dashboard','home',layout);
   for(const item of [keep,dissolve,untouched]) save('automation',item.id,item);
   const before=inspect(db);
   db.exec(`CREATE TRIGGER block_retirement BEFORE DELETE ON records WHEN OLD.kind='device' AND OLD.id='${legacy2}' BEGIN SELECT RAISE(ABORT, 'test retirement failure'); END;`);
   try {
    await assert.rejects(async()=>{
     const candidate=await startServer(options);
     await candidate.close();
    }, /test retirement failure/);
    assert.deepEqual(inspect(db),before);
   } finally {db.exec('DROP TRIGGER block_retirement');}
  }
  const check=async()=>{
   await api(devices,401);
   const listed=(await api(devices,200,'GET',undefined,member)).data;
   assert.deepEqual(listed.map(({id}:{id:string})=>id).sort(),[...kasaIds,sim,keep.virtual_device_id,untouched.virtual_device_id].sort());
   assert.deepEqual(listed.find(({id}:{id:string})=>id===sim),simulation);
   assert.deepEqual((await api(`${devices}/${kasaIds[0]}/metadata`,200,'GET',undefined,member)).data,row(kasaIds[0],'kasa'));
   assert.deepEqual((await api(`${devices}/${kasaIds[0]}/history`,200,'GET',undefined,member)).data.events,[{at:new Date(at).toISOString(),on:true}]);
   assert.deepEqual((await api(dashboard,200,'GET',undefined,owner)).data,remainingLayout);
   assert.deepEqual((await api(rules,200,'GET',undefined,member)).data,[{...keep,device_ids:kasaIds.slice(0,2)},untouched]);
   await api(`${devices}/${dissolve.virtual_device_id}`,404,'PATCH',{on:true},member);
   using db=new DatabaseSync(f.dbPath,{readOnly:true});
   assert.deepEqual(db.prepare("SELECT id FROM records WHERE kind='smartthings-binding'").all(),[]);
   assert.deepEqual(db.prepare("SELECT id FROM records WHERE kind='kasa-binding' ORDER BY id").all().map(r=>r.id),[...kasaIds].sort());
   assert.deepEqual(db.prepare('SELECT device_id FROM device_state_history').all().map(r=>r.device_id),[kasaIds[0]]);
   return inspect(db);
  };
  server=await startServer(options); api=client(server.url);
  const upgraded=await check();
  await server.close(); server=await startServer(options); api=client(server.url);
  assert.deepEqual(await check(),upgraded);
  assert.deepEqual(writes,[],'startup must not send commands');
  await api(`${rules}/${keep.id}`,200,'PUT',{device_ids:kasaIds.slice(0,2),enabled:true,virtual_device_name:keep.virtual_device_name},owner);
  await api(`${devices}/${keep.virtual_device_id}`,200,'PATCH',{on:true},member);
  assert.deepEqual(writes.sort(),['key0','key1']);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('retired SmartThings routes stay behind auth and cannot mutate a simulation',async()=>{
 const f=fixture(); let server;
 const id='smartthings.'+'a'.repeat(32), integration='/api/v1/integrations/smartthings', path=`${devices}/${id}`;
 try {
  server=await startServer({dbPath:f.dbPath,port:0,kasaAdapter:{
   async discover(){assert.fail('Retired route must not discover devices');},
   async read(){assert.fail('Retired route must not read hardware');},
   async power(){assert.fail('Retired route must not command hardware');},
  }});
  const api=client(server.url);
  const owner=(await api(setup,201,'POST',{username:'owner',password})).token!;
  await api(accounts,201,'POST',{username:'member',password},owner);
  const member=(await api(signIn,200,'POST',{username:'member',password})).token!;
  const simulation={id,provider:'samsung',kind:'switch',simulated:true,name:'Legacy simulation',on:false};
  {
   using db=new DatabaseSync(f.dbPath);
   db.prepare("INSERT INTO records(kind,id,body) VALUES('device',?,?)").run(id,Buffer.from(JSON.stringify(simulation)));
  }
  await api(integration+'/connection',401);
  await api(path,401,'PATCH',{on:true});
  for(const token of [owner,member]) {
   for(const [suffix,method,body] of [['connection','GET'],['connection','POST',{token:'synthetic-unused'}],['connection','PUT',{}],['connection','DELETE'],['discover','POST',{}],['import','POST',{}]] as const) {
    await api(`${integration}/${suffix}`,404,method,body,token);
   }
   await api(path,404,'PATCH',{on:true},token);
   await api(path,404,'DELETE',undefined,token);
   await api(path+'/refresh',404,'POST',undefined,token);
   await api(path+'/name',404,'PUT',{name:'Not saved'},token);
   await api(path+'/metadata',404,'GET',undefined,token);
   await api(path+'/history',404,'GET',undefined,token);
   await api(`${devices}/${encodeURIComponent(id).replace('.', '%2E')}`,404,'PATCH',{on:true},token);
  }
  assert.deepEqual((await api(devices,200,'GET',undefined,owner)).data,[simulation]);
  const catalog=(await api('/api/v1/integrations',200,'GET',undefined,owner)).data;
  assert.equal(catalog.mode,'simulation');
  assert.ok(catalog.providers.some(({id}:{id:string})=>id==='samsung'));
  await api(devices,201,'POST',{id:'samsung-sim',provider:'samsung',kind:'switch',name:'New simulation'},owner);
  assert.equal((await api(`${devices}/samsung-sim`,200,'PATCH',{on:true},member)).data.on,true);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('Kasa discovery rejects a public address and checks the owner before probing',async()=>{
 const f=fixture();let server;
 try {
  server=await startServer({dbPath:f.dbPath,port:0}); const call=client(server.url);
  const owner=(await call(setup,201,'POST',{username:'owner',password})).token;
  await call(accounts,201,'POST',{username:'member',password},owner);
  const member=(await call(signIn,200,'POST',{username:'member',password})).token;
  const discover='/api/v1/integrations/kasa/discover';
  await call(discover,401,'POST',{address:'8.8.8.8'});
  await call(discover,403,'POST',{address:'8.8.8.8'},member);
  await call(discover,422,'POST',{address:'8.8.8.8'},owner);
  assert.deepEqual((await call(devices,200,'GET',undefined,owner)).data,[]);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('selected Kasa devices and confirmed power state survive restart',async()=>{
 const f=fixture();let server;
 const lamp={key:'fixture-lamp',address:'192.168.1.40',name:'Desk lamp',model:'HS103',kind:'switch' as const,on:false};
 const kitchen={...lamp,key:'fixture-kitchen',address:'192.168.1.41',name:'Kitchen plug'};
 let discoveryCalls=0,powerCalls=0,offline=false;
 const kasaAdapter={
  async discover(){discoveryCalls++;return [lamp,kitchen];},
  async read(address:string){if(offline)throw Error('offline');return address===lamp.address?lamp:kitchen;},
  async power(address:string,key:string,on:boolean){assert.equal(address,lamp.address);assert.equal(key,lamp.key);if(offline)throw Error('offline');powerCalls++;lamp.on=on;return lamp;},
 };
 try {
  const options={dbPath:f.dbPath,port:0,kasaAdapter};
  server=await startServer(options);let call=client(server.url);
  const owner=(await call(setup,201,'POST',{username:'owner',password})).token;
  await call(accounts,201,'POST',{username:'member',password},owner);
  const member=(await call(signIn,200,'POST',{username:'member',password})).token;
  const discover='/api/v1/integrations/kasa/discover',add='/api/v1/integrations/kasa/import';
  await call(discover,403,'POST',{},member);assert.equal(discoveryCalls,0);
  const {data:found}=await call(discover,200,'POST',{},owner);
  assert.deepEqual(found.devices.map((d:{name:string})=>d.name),['Desk lamp','Kitchen plug']);
  assert.equal('address' in found.devices[0],false);
  assert.deepEqual((await call(devices,200,'GET',undefined,member)).data,[]);
  const {id}=found.devices[0];
  await call(devices,422,'POST',{id,name:'Collision',provider:'kasa',kind:'switch'},member);
  const {data:replacement}=await call(discover,200,'POST',{},owner);
  assert.notEqual(found.scan_id,replacement.scan_id);
  const picked={scan_id:replacement.scan_id,devices:[{id,room:' Office '}]};
  await call(add,403,'POST',picked,member);
  await call(add,409,'POST',{...picked,scan_id:found.scan_id},owner);
  await call(add,409,'POST',{...picked,devices:[...picked.devices,{id:'unseen',room:'Office'}]},owner);
  assert.deepEqual((await call(devices,200,'GET',undefined,owner)).data,[]);
  const imported=(await call(add,201,'POST',picked,owner)).data.devices[0];
  assert.equal(imported.id,id);assert.equal(imported.room,'Office');assert.equal(imported.simulated,false);
  assert.equal('address' in imported,false);assert.equal('key' in imported,false);
  await call(add,409,'POST',picked,owner);
  await call(devices+'/'+id,401,'PATCH',{on:true});assert.equal(powerCalls,0);
  assert.equal((await call(devices+'/'+id,200,'PATCH',{on:true},member)).data.on,true);
  assert.equal(powerCalls,1);
  offline=true;
  await call(devices+'/'+id,503,'PATCH',{on:false},member);
  assert.equal((await call(devices,200,'GET',undefined,member)).data[0].on,true);
  offline=false;lamp.on=false;
  assert.equal((await call(devices+'/'+id+'/refresh',200,'POST',undefined,member)).data.on,false);
  await call(scenes+'/evening',422,'PUT',{name:'Evening',actions:[{device_id:id,on:true}]},owner);
  await server.close();server=await startServer(options);call=client(server.url);
  const saved=(await call(devices,200,'GET',undefined,member)).data;
  assert.deepEqual(saved.map((d:{id:string;room:string;on:boolean})=>[d.id,d.room,d.on]),[[id,'Office',false]]);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('enrolled Kasa polling pauses during maintenance and follows external changes after release',async()=>{
 const {KasaTcpCapacity}=await import('./kasa.js');
 const f=fixture();let server;
 const plug={key:'poll-fixture',address:'192.168.1.40',name:'Desk lamp',model:'HS103',kind:'switch' as const,on:false};
 const other={...plug,key:'other-fixture',address:'192.168.1.41'};
 let reads=0,offline=false,busy=false,held=false;
 const kasaAdapter={
  async discover(){return [plug,other];},
  async read(address:string){assert.equal(address,plug.address);reads++;if(busy) throw new KasaTcpCapacity('local TCP pool full');if(offline) throw Error('offline');return {...plug};},
  async power():Promise<never>{assert.fail('Polling must not send a power command');},
 };
 try {
  server=await startServer({dbPath:f.dbPath,port:0,kasaAdapter,maintenance:()=>held});const call=client(server.url);
  const owner=(await call(setup,201,'POST',{username:'owner',password})).token;
  const found=(await call('/api/v1/integrations/kasa/discover',200,'POST',{},owner)).data;
  const imported=(await call('/api/v1/integrations/kasa/import',201,'POST',{scan_id:found.scan_id,devices:[{id:found.devices[0].id,room:'Office'}]},owner)).data.devices[0];
  assert.equal(reads,1);
  const path=devices+'/'+imported.id;
  const history=async()=>(await call(path+'/history',200,'GET',undefined,owner)).data.events.map(({on}:{on:boolean|null})=>on);
  const readLogs=async()=>(await call('/api/v1/settings/logs',200,'GET',undefined,owner)).data.entries
   .filter(({event}:{event:string})=>event.startsWith('kasa-read-'));
  const until=async (predicate:(row:typeof imported)=>boolean)=>{
   const end=Date.now()+6750;
   do {
    const [row]=(await call(devices,200,'GET',undefined,owner)).data;
    if(predicate(row))return row;
    await new Promise(resolve=>setTimeout(resolve,100));
   }while(Date.now()<end);
   assert.fail('Enrolled state did not update within one poll interval');
  };
  plug.on=true;
  held=true;
  await call(path+'/metadata',503,'PUT',{name:'Held edit',room:'Kitchen',icon:'bulb'},owner);
  await new Promise(resolve=>setTimeout(resolve,5250));
  assert.equal(reads,1,'background polling must not contact enrolled devices during maintenance');
  {
   using db=new DatabaseSync(f.dbPath,{readOnly:true});
   assert.deepEqual(db.prepare('SELECT state FROM device_state_history WHERE device_id=?').all(imported.id).map(row=>row.state),[0], 'the maintenance hold itself must not write history');
  }
  held=false;
  const unconfirmed=(await call(path+'/metadata',200,'GET',undefined,owner)).data;
  assert.equal(unconfirmed.reachable,false);
  assert.equal(unconfirmed.last_seen_at,imported.last_seen_at);
  const confirmed=await until(row=>row.on===true);
  assert.notEqual(confirmed.last_seen_at,imported.last_seen_at);
  assert.deepEqual(await history(),[false,null,true]);
  assert.equal((await call(path+'/metadata',200,'GET',undefined,owner)).data.name,imported.name);
  busy=true;
  const count=reads;
  const unchanged=await until(()=>reads>count);
  assert.equal(unchanged.reachable,true);assert.equal(unchanged.last_seen_at,confirmed.last_seen_at);
  assert.deepEqual(await history(),[false,null,true]);
  assert.deepEqual(await readLogs(),[],'Maintenance and local capacity cannot manufacture failed reads');
  busy=false;
  offline=true;plug.on=false;
  const stale=await until(row=>row.reachable===false);
  assert.equal(stale.on,true);assert.equal(stale.last_seen_at,confirmed.last_seen_at);
  assert.deepEqual((await readLogs()).map(({event,detail}:{event:string;detail:string})=>[event,detail]),[
   ['kasa-read-failed',`Device ${imported.id} · Read could not be confirmed`],
  ]);
  offline=false;
  assert.equal((await until(row=>row.on===false)).reachable,true);
  assert.deepEqual(await history(),[false,null,true,null,false]);
  assert.deepEqual((await readLogs()).map(({event}:{event:string})=>event),['kasa-read-recovered','kasa-read-failed']);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('ROOST_PORT sets the loopback listener and Docker health check without changing the HTTPS origin',async()=>{
 const f=fixture();
 const reserve=createServer().listen(0,'127.0.0.1');await once(reserve,'listening');
 const {port}=reserve.address() as {port:number};
 await new Promise<void>(resolve=>reserve.close(()=>resolve()));
 const origin='https://roost.example.com:8443';
 const env={...process.env,ROOST_URL:origin,ROOST_PORT:String(port)};
 const child=spawn(process.execPath,['dist/main.js','--db',f.dbPath],{env,stdio:['ignore','pipe','ignore'],signal:AbortSignal.timeout(15000)});
 const closed=once(child,'close');void closed.catch(()=>{});
 const lines=createInterface({input:child.stdout});
 try {
  let started='';
  for await(const line of lines)if(line.startsWith('Roost listening at ')){started=line;break;}
  assert.equal(started,`Roost listening at http://127.0.0.1:${port} for ${origin}`);
  const probe=spawnSync(process.execPath,['scripts/healthcheck.mjs'],{env,encoding:'utf8',timeout:5000});
  assert.ifError(probe.error);assert.equal(probe.status,0,probe.stderr);
 }finally{lines.close();child.kill();await closed;rmSync(f.dir,{recursive:true,force:true});}
});

test('invalid ROOST_PORT fails before opening SQLite and explicit --port takes precedence',async()=>{
 const f=fixture();
 try {
  const env={...process.env,ROOST_URL:'',ROOST_PORT:'65536'};
  const probe=spawnSync(process.execPath,['dist/main.js','--db',f.dbPath],{env,encoding:'utf8',timeout:5000});
  assert.ifError(probe.error);assert.equal(probe.status,1);assert.match(probe.stderr,/ROOST_PORT/);
  assert.equal(existsSync(f.dbPath),false);
  const child=spawn(process.execPath,['dist/main.js','--db',f.dbPath,'--port','0'],{env,stdio:['ignore','pipe','ignore'],signal:AbortSignal.timeout(12000)});
  const closed=once(child,'close');void closed.catch(()=>{});
  const lines=createInterface({input:child.stdout});
  try {
   let started='';for await(const line of lines)if(line.startsWith('Roost listening at ')){started=line;break;}
   assert.match(started,/^Roost listening at http:\/\/127\.0\.0\.1:[1-9]\d*$/);
   await client(started.slice('Roost listening at '.length))('/healthz',200);
  }finally{lines.close();child.kill();await closed;}
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});

test('invalid external origins fail before opening the database', ()=>{
 const f=fixture();
 try {
  const env={...process.env,ROOST_URL:'https://roost.example.com'};
  for(const [overrides,message] of [[{ROOST_URL:'http://*.example.com:8080'},/ROOST_URL/],
   [{ROOST_URL:'https://roost.example.com, http://192.168.1.10/path'},/ROOST_URL/],
   [{ROOST_URL:'https://roost.example.com,'},/ROOST_URL/],
   [{ROOST_URL:'http://localhost:8181, https://localhost:8181'},/ROOST_URL/],
   [{ROOST_URL:'http://roost.example.com:65536'},/ROOST_URL/],
   [{ROOST_URL:'http://roost.example.com:0'},/ROOST_URL/],
   [{ROOST_URL:'http://user@roost.example.com:8080'},/ROOST_URL/],
   [{ROOST_URL:'http://localhost:8080/path'},/ROOST_URL/],
   [{ROOST_URL:'https://roost.example.com:0'},/ROOST_URL/],
   [{ROOST_URL:'https://roost.example.com:8080/path'},/ROOST_URL/],
   [{ROOST_URL:'https://roost.example.com?x'},/ROOST_URL/]] as const) {
   const run=spawnSync(process.execPath,['dist/main.js','--db',f.dbPath],{env:{...env,...overrides},encoding:'utf8',timeout:30000});
   assert.ifError(run.error); assert.equal(run.status,1); assert.match(run.stderr,message);
  }
  assert.equal(existsSync(f.dbPath),false);
 }finally{rmSync(f.dir,{recursive:true,force:true});}
});

test('mixed ROOST_URL origins enforce same-origin requests and HTTPS-only remembered sign-in',async()=>{
 const f=fixture();
 const origin='http://roost.example.ts.net:8181';
 const child=spawn(process.execPath,['dist/main.js','--db',f.dbPath,'--port','0'],{
  env:{...process.env,ROOST_URL:`${origin}, https://roost.example.com`},stdio:['ignore','pipe','ignore'],signal:AbortSignal.timeout(15000),
 });
 const closed=once(child,'close');void closed.catch(()=>{});
 const lines=createInterface({input:child.stdout});
 try {
  let bound='',code='';
  for await(const line of lines) {
   if(line.startsWith('Roost owner setup code: '))code=line.slice('Roost owner setup code: '.length);
   const found=/^Roost listening at (http:\/\/127\.0\.0\.1:\d+) for http:\/\/roost\.example\.ts\.net:8181, https:\/\/roost\.example\.com$/.exec(line);
   if(found){bound=found[1];break;}
  }
  assert.ok(bound,'Roost did not start with a hostname and port in its HTTP origin');
  const health=spawnSync(process.execPath,['scripts/healthcheck.mjs'],{env:{...process.env,ROOST_PORT:new URL(bound).port,ROOST_URL:`${origin}, https://roost.example.com`},timeout:5000});
  assert.ifError(health.error);assert.equal(health.status,0);
  assert.ok(/^[a-f0-9]{64}$/.test(code),'Expected the configured-origin setup code');
  const host={Host:new URL(origin).host};
  const api=(route:string,status:number,method='GET',body?:unknown,token?:string,headers:Record<string,string>={})=>new Promise<{data: any;token?:string;headers:import('node:http').IncomingHttpHeaders}>((resolve,reject)=>{
   const req=request(new URL(route,bound),{method,headers:{...headers,...(body!==undefined?{'Content-Type':'application/json'}:{}),...(token?{Authorization:`Bearer ${token}`}:{})},signal:AbortSignal.timeout(5000)},async res=>{
    try {
     res.setEncoding('utf8');let text='';for await(const chunk of res)text+=chunk;
     assert.equal(res.statusCode,status,`${method} ${route}: ${text}`);
     resolve({data:JSON.parse(text),token:res.headers['x-roost-session'] as string|undefined,headers:res.headers});
    }catch(error){reject(error);}
   });
   req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  });
  await api('/healthz',200,'GET',undefined,undefined,host);
  await api('/healthz',200,'GET',undefined,undefined,{Host:'roost.example.com'});
  await api('/healthz',403,'GET',undefined,undefined,{...host,Origin:'https://roost.example.com'});
  assert.equal((await api(setup,200,'GET',undefined,undefined,host)).data.setup_code_required,true);
  await api('/healthz',403);
  await api('/healthz',403,'GET',undefined,undefined,{Host:'roost.example.ts.net:8182','X-Forwarded-Host':host.Host});
  const credentials={username:'owner',password,setup_code:code};
  await api(setup,403,'POST',credentials,undefined,{...host,Origin:'http://127.0.0.1:8181'});
  const {token,headers}=await api(setup,201,'POST',credentials,undefined,{...host,Origin:origin,'X-Roost-Browser':'1'});
  assert.ok(token);assert.equal(headers['set-cookie'],undefined);
  const remote=await api(signIn,200,'POST',{username:'owner',password},undefined,{Host:'roost.example.com',Origin:'https://roost.example.com','X-Roost-Browser':'1'});
  assert.equal(remote.token,undefined);
  const cookie=remote.headers['set-cookie']?.[0];
  assert.match(cookie ?? '',/^__Host-roost-session=.*; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/);
  const browser={Cookie:cookie!.split(';')[0],'X-Roost-Browser':'1'};
  await api('/api/v1/auth/session',200,'GET',undefined,undefined,{...browser,Host:'roost.example.com'});
  await api('/api/v1/auth/session',401,'GET',undefined,undefined,{...browser,...host});
  await api(devices,200,'GET',undefined,token,host);
  await api(devices,401,'GET',undefined,undefined,{...host,'X-Roost-Browser':'1',Cookie:`__Host-roost-session=${token}`});
 }finally{lines.close();child.kill();await closed;rmSync(f.dir,{recursive:true,force:true});}
});

test('first-run setup behind a private HTTPS proxy preserves the account boundary', async()=>{
 const f=fixture(); let server;
 try {
  const domain='roost.example.com', origin=`https://${domain}`;
  const options={dbPath:f.dbPath,port:0,origins:[new URL(origin)]};
  const readCode=()=>spawnSync(process.execPath,['dist/main.js','--db',f.dbPath,'--setup-code'],
   {env:{...process.env,ROOST_URL:origin},encoding:'utf8',timeout:30000});
  const missing=readCode(); assert.equal(missing.status,1); assert.equal(missing.stdout,'');
  assert.equal(existsSync(f.dbPath),false);
  async function startupCode() {
   const child=spawn(process.execPath,['dist/main.js','--db',f.dbPath,'--port','0'],
    {env:{...process.env,ROOST_URL:origin},stdio:['ignore','pipe','ignore'],signal:AbortSignal.timeout(15000)});
   const exited=once(child,'close');
   void exited.catch(()=>{});
   const lines=createInterface({input:child.stdout});
   let code:string|undefined;
   try {
    for await(const line of lines) {
     if(line.startsWith('Roost listening at ')) return code;
     const match=/^Roost owner setup code: ([a-f0-9]{64})$/.exec(line);
     if(match) { assert.equal(code,undefined,'printed more than one setup code'); code=match[1]; }
    }
    throw new Error('Roost exited before startup completed');
   }finally{lines.close();child.kill();await exited;}
  }
  const logged=await startupCode();
  assert.ok(logged,'first startup did not print the owner setup code');
  server=await startServer(options);
  const code=readCode();
  assert.ifError(code.error); assert.equal(code.status,0);
  const setupCode=code.stdout.trim(); assert.ok(/^[0-9a-f]{64}$/.test(setupCode));
  assert.ok(logged===setupCode,'startup logged a different code');
  await server.close();
  server=await startServer(options);
  assert.ok(readCode().stdout.trim()===setupCode,'setup code changed after restart');
  assert.equal(server.url,origin);
  const call=(path:string,params:{method?:string;headers?:Record<string,string>;body?:unknown;localAddress?:string}={})=>new Promise<{status:number;headers:import('node:http').IncomingHttpHeaders;body:string}>((resolve,reject)=>{
   const req=request({hostname:'127.0.0.1',port:server!.port,path,method:params.method,localAddress:params.localAddress,
    headers:{Host:domain,...(params.body!==undefined?{'Content-Type':'application/json'}:{}),...params.headers}},res=>{
    res.setEncoding('utf8'); let body=''; res.on('data',chunk=>body+=chunk);
    res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,body}));
   });
   req.on('error',reject); req.setTimeout(5000,()=>req.destroy(new Error('HTTP test timed out')));
   req.end(params.body===undefined?undefined:JSON.stringify(params.body));
  });
  assert.equal((await call('/healthz')).status,200);
  assert.equal((await call('/',{headers:{Host:'other.example.com','X-Forwarded-Host':domain}})).status,403);
  assert.equal((await call('/',{localAddress:'127.0.0.2',headers:{'X-Forwarded-For':'127.0.0.1'}})).status,403);
  assert.equal((await call(devices)).status,401);
  const credentials={username:'owner',password}, post={method:'POST',body:credentials};
  const remotePost={...post,body:{...credentials,setup_code:setupCode},headers:{Origin:origin}};
  assert.deepEqual(JSON.parse((await call(setup)).body),{needs_setup:true,setup_code_required:true});
  assert.equal((await call(setup,{...post,headers:{Origin:origin}})).status,403);
  assert.equal((await call(setup,{...remotePost,body:{...credentials,setup_code:'ba'.repeat(32)}})).status,403);
  assert.equal((await call(setup,{...remotePost,headers:{Origin:'https://other.example.com:8443'}})).status,403);
  assert.equal((await call(setup,{...remotePost,headers:{Origin:origin,Host:'other.example.com:8443'}})).status,403);
  assert.deepEqual(JSON.parse((await call(setup)).body),{needs_setup:true,setup_code_required:true});
  const created=await call(setup,remotePost);
  assert.equal(created.status,201,created.body);
  assert.equal(JSON.parse(created.body).role,'owner');
  assert.equal(typeof created.headers['x-roost-session'],'string');
  assert.equal(created.headers['set-cookie'],undefined);
  assert.equal((await call(setup,remotePost)).status,409);
  const claimed=readCode(); assert.equal(claimed.status,1); assert.equal(claimed.stdout,'');
  {
   using db=new DatabaseSync(f.dbPath,{readOnly:true});
   assert.equal(db.prepare("SELECT 1 FROM roost_config WHERE key='owner_setup_code'").get(),undefined);
  }
  assert.deepEqual(JSON.parse((await call(setup)).body),{needs_setup:false});
  await server.close();
  assert.ok(!await startupCode(),'startup logged a code after the owner was created');
  server=await startServer(options);
  assert.equal((await call(setup,remotePost)).status,409);
  const disallowed:Record<string,string>[]=[{Origin:`http://${domain}:8443`},{Origin:'https://other.example.com:8443'},
   {Origin:'null'},{Origin:origin,'Sec-Fetch-Site':'same-site'}];
  for(const headers of disallowed) {
   assert.equal((await call(signIn,{...post,headers})).status,403);
  }
  const login=await call(signIn,{...post,headers:{Origin:origin}});
  assert.equal(login.status,200,login.body); assert.equal(login.headers['set-cookie'],undefined);
  const browser={'X-Roost-Browser':'1',Origin:origin};
  const remembered=await call(signIn,{...post,headers:browser});
  assert.equal(remembered.status,200);
  const cookies=remembered.headers['set-cookie'];
  assert.equal(cookies?.length,1);
  assert.match(cookies![0],/^__Host-roost-session=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/);
  assert.equal(remembered.headers['x-roost-session'],undefined);
  const cookie=cookies![0].split(';')[0];
  const useCookie={...browser,Cookie:cookie};
  const restored=await call('/api/v1/auth/session',{headers:useCookie});
  assert.equal(restored.status,200);
  const marker=JSON.parse(restored.body).browser_session;
  assert.match(marker,/^[a-f0-9]{64}$/);
  const ownerBrowser={...useCookie,'X-Roost-Session-Context':marker};
  assert.equal((await call(devices,{headers:{Cookie:cookie}})).status,401);
  assert.equal((await call(accounts,{...post,headers:useCookie})).status,401);
  assert.equal((await call(accounts,{...post,headers:{...ownerBrowser,'X-Roost-Session-Context':'0'}})).status,401);
  assert.equal((await call(signOut,{method:'POST',headers:{...ownerBrowser,Origin:'https://elsewhere.example'}})).status,403);
  const {Origin:_,...withoutOrigin}=ownerBrowser;
  assert.equal((await call(signOut,{method:'POST',headers:withoutOrigin})).status,403);
  {
   using db=new DatabaseSync(f.dbPath);
   const latest=db.prepare('SELECT id, createdAt, expiresAt FROM session ORDER BY expiresAt DESC LIMIT 1').get()!;
   const expiry=new Date(String(latest.expiresAt)).getTime()-new Date(String(latest.createdAt)).getTime();
   assert.ok(Math.abs(expiry-7*24*60*60*1000)<2000);
   db.prepare('UPDATE session SET expiresAt=? WHERE id=?').run(new Date(Date.now()-1000).toISOString(),latest.id!);
  }
  assert.equal((await call('/api/v1/auth/session',{headers:useCookie})).status,401);
  const next=await call(signIn,{...post,headers:browser});
  const nextCookie=next.headers['set-cookie']![0].split(';')[0];
  const nextBrowser={...browser,Cookie:nextCookie};
  assert.equal((await call(signOut,{method:'POST',headers:{...ownerBrowser,Cookie:nextCookie}})).status,401);
  const nextMarker=JSON.parse((await call('/api/v1/auth/session',{headers:nextBrowser})).body).browser_session;
  assert.notEqual(nextMarker,marker);
  const nextHeaders={...nextBrowser,'X-Roost-Session-Context':nextMarker};
  await server.close(); server=await startServer(options);
  assert.equal((await call(devices,{headers:nextHeaders})).status,200);
  {
   using db=new DatabaseSync(f.dbPath);
   db.exec(`CREATE TRIGGER block_browser_logout BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'test revocation failure'); END;`);
   try {
    const failedLogout=await call(signOut,{method:'POST',headers:nextHeaders});
    assert.equal(failedLogout.status,503);
    assert.equal(failedLogout.headers['set-cookie'],undefined);
    assert.equal((await call(devices,{headers:nextHeaders})).status,200);
   } finally { db.exec('DROP TRIGGER block_browser_logout'); }
  }
  const signedOut=await call(signOut,{method:'POST',headers:nextHeaders});
  assert.equal(signedOut.status,204);
  assert.equal(signedOut.headers['set-cookie'],undefined);
  assert.equal((await call(devices,{headers:nextHeaders})).status,401);
  const token=login.headers['x-roost-session']; assert.equal(typeof token,'string');
  assert.equal((await call(devices,{headers:{Cookie:`__Secure-better-auth.session_token=${token}`}})).status,401);
  const headers={Authorization:`Bearer ${token}`,Origin:origin};
  assert.equal((await call(accounts,{headers})).status,200);
  assert.equal((await call(signOut,{method:'POST',headers})).status,204);
  assert.equal((await call(devices,{headers})).status,401);
  const failed={...post,body:{...credentials,password:'incorrect'}};
  for(let i=0;i<5;i++) {
   assert.equal((await call(signIn,{...failed,body:{...failed.body,username:`unknown-${i}`}})).status,401);
  }
  assert.equal((await call(signIn,{...post,headers:{'X-Forwarded-For':'127.0.0.3'}})).status,429);
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('Better Auth HTTP lifecycle, authorization, origin, and existing home contract', async()=>{
 const f=fixture(); let server;
 try {
  server=await startServer({dbPath:f.dbPath,port:0}); let api=client(server.url);
  await api('/healthz',200); await api('/accounts.js',200);
  const html=await fetch(server.url);
  assert.equal(html.status,200);
  assert.equal((await html.text()).match(/<meta name="roost-version" content="([^"]*)">/)?.[1],process.env.ROOST_BUILD_VERSION ?? '');
  assert.equal((await api(setup,200)).data.needs_setup,true);
  await api(devices,401); await api('/api/v1/integrations',401); await api('/api/auth/sign-up/email',404,'POST',{email:'x@localhost.invalid',name:'x',password});
  await api(setup,403,'POST',{username:'owner',password},undefined,{Origin:'http://127.0.0.1:12345'});
  await api(setup,413,'POST',{username:'owner',password:'a'.repeat(66_000)});
  const created=await api(setup,201,'POST',{username:'Owner',password}); const owner=created.token!;
  assert.ok(owner); assert.equal(created.headers.get('set-cookie'),null); assert.equal(created.data.role,'owner'); assert.equal(created.data.username,'owner');
  await api(setup,409,'POST',{username:'duplicate',password});
  await api(accounts,201,'POST',{username:'Guest',password},owner);
  await api(accounts,409,'POST',{username:'GUEST',password},owner);
  await api(signIn,401,'POST',{username:'guest',password:'incorrect'});
  const guest=(await api(signIn,200,'POST',{username:'guest',password})).token!;
  await api(accounts,403,'GET',undefined,guest); await api(accounts,403,'POST',{username:'nope',password},guest);
  await api(devices,201,'POST',{id:'down',name:'Downstairs',provider:'daikin',kind:'thermostat'},guest);
  await api(devices,201,'POST',{id:'up',name:'Upstairs',provider:'mysa',kind:'thermostat'},owner);
  const layout={sections:[{id:'temp',name:'Temperature',device_ids:['down','up']}]};
  await api(dashboard,200,'PUT',layout,owner);
  await api(dashboard,422,'PUT',{sections:[{id:'x',name:'Invalid',device_ids:['unknown']}]},owner);
  await api(scenes+'/night',200,'PUT',{name:'Night Cooling',actions:[{device_id:'down',mode:'cool',setpoint_f:73},{device_id:'up',mode:'cool',setpoint_f:70}]},owner);
  assert.deepEqual((await api(scenes+'/night/run',200,'POST',undefined,guest)).data.devices.map((d:{setpoint_f:number})=>d.setpoint_f),[73,70]);
  const fault=new DatabaseSync(f.dbPath);
  try {
   fault.exec(`CREATE TRIGGER block_test_logout BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT, 'test revocation failure'); END;`);
   await api(signOut,503,'POST',{},guest);
   await api(devices,200,'GET',undefined,guest);
   fault.exec('DROP TRIGGER block_test_logout');
  } finally {fault.close()}
  await api(signOut,204,'POST',{},guest); await api(devices,401,'GET',undefined,guest);
  const db=new DatabaseSync(f.dbPath); try {
   assert.equal((db.prepare('SELECT count(*) AS n FROM "user"').get() as {n:number}).n,2);
   const row=db.prepare('SELECT password FROM account LIMIT 1').get() as {password:string}; assert.ok(row.password); assert.notEqual(row.password,password);
   const sessions=db.prepare('SELECT token FROM session').all() as {token:string}[];
   assert.equal(sessions.length,1);
   await api(devices,401,'GET',undefined,sessions[0].token);
   await api(devices,401,'GET',undefined,undefined,{Cookie:`better-auth.session_token=${owner}`});
  } finally {db.close()}
  await server.close();server=await startServer({dbPath:f.dbPath,port:0});api=client(server.url);
  assert.deepEqual((await api(dashboard,200,'GET',undefined,owner)).data,layout);
  assert.deepEqual((await api(devices,200,'GET',undefined,owner)).data.map((d:{setpoint_f:number})=>d.setpoint_f),[73,70]);
  await api(signIn,200,'POST',{username:'guest',password});
 } finally {await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('concurrent first-run setup admits only one owner and keeps sign-in throttled',async()=>{
 const f=fixture(); let server; try {
  server=await startServer({dbPath:f.dbPath,port:0}); const api=client(server.url);
  const create=(username:string)=>fetch(server!.url+setup,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username,password})});
  const attempts=await Promise.all([create('first'),create('second')]);
  const statuses=attempts.map(r=>r.status).sort();
  assert.equal(statuses[0],201);assert.ok([409,429].includes(statuses[1]));
  const owner=attempts.find(r=>r.status===201)!.headers.get('x-roost-session')!;
  assert.equal((await api(accounts,200,'GET',undefined,owner)).data.length,1);
  for(let i=0;i<5;i++) await api(signIn,401,'POST',{username:'missing',password});
  await api(signIn,429,'POST',{username:'missing',password});
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('Go database imports owner, member, passwords and home rows, but not legacy sessions',async()=>{
 const f=fixture(); let server; try {
  // Provision private storage through the actual entry point, then install a synthetic legacy schema.
  server=await startServer({dbPath:f.dbPath,port:0}); await server.close(); server=undefined;
  const db=new DatabaseSync(f.dbPath); const legacyRaw=Buffer.alloc(32,8);
  try {
   db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY, username TEXT, role TEXT, password_hash BLOB, password_salt BLOB, created_at INTEGER);CREATE TABLE sessions(token_digest BLOB PRIMARY KEY,user_id INTEGER,expires_at INTEGER);`);
   const salt=Buffer.alloc(16,9), hash=argon2Sync('argon2id',{message:password,nonce:salt,memory:19*1024,passes:2,parallelism:1,tagLength:32});
   for(const [id,name,role] of [[3,'owner','owner'],[9,'member','member']]) db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?)').run(id,name,role,hash,salt,1700000000);
   db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(createHash('sha256').update(legacyRaw).digest(),3,9999999999);
   db.prepare('INSERT INTO records VALUES(?,?,?)').run('device','old',Buffer.from('{"id":"old","name":"Legacy Plug","provider":"kasa","kind":"switch","on":true,"simulated":true}'));
  }finally{db.close()}
  server=await startServer({dbPath:f.dbPath,port:0}); const api=client(server.url);
  assert.equal((await api(setup,200)).data.needs_setup,false);
  await api(devices,401,'GET',undefined,legacyRaw.toString('base64url'));
  const owner=(await api(signIn,200,'POST',{username:'owner',password})).token!;
  const member=(await api(signIn,200,'POST',{username:'member',password})).token!;
  assert.equal((await api(devices,200,'GET',undefined,member)).data[0].name,'Legacy Plug');
  await api(accounts,403,'GET',undefined,member);
  assert.deepEqual((await api(accounts,200,'GET',undefined,owner)).data.map((u:{id:number})=>u.id),[3,9]);
  assert.equal((await api('/api/v1/auth/session',200,'GET',undefined,member)).data.id,9);
  assert.equal((await api(accounts,201,'POST',{username:'new-member',password},owner)).data.id,10);
 } finally {await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});

test('sessions expire in twelve hours and issuance keeps only 32 live sessions',async()=>{
 const f=fixture(); let server; try {
  server=await startServer({dbPath:f.dbPath,port:0});const api=client(server.url);
  const first=(await api(setup,201,'POST',{username:'owner',password})).token!;
  const db=new DatabaseSync(f.dbPath);
  try {
   const life=db.prepare('SELECT expiresAt,createdAt FROM session').get() as {expiresAt:string;createdAt:string};
   const ms=new Date(life.expiresAt).getTime()-new Date(life.createdAt).getTime();
   assert.ok(Math.abs(ms-12*60*60*1000)<2000,`expected a 12-hour lifetime, got ${ms} ms`);
   db.prepare('UPDATE session SET expiresAt=?').run(new Date(Date.now()-1000).toISOString());
   await api(devices,401,'GET',undefined,first);
   const oldest=(await api(signIn,200,'POST',{username:'owner',password})).token!;
   assert.equal((db.prepare('SELECT count(*) n FROM session').get() as {n:number}).n,1);
   let newest=oldest;
   for(let i=0;i<32;i++)newest=(await api(signIn,200,'POST',{username:'owner',password})).token!;
   assert.equal((db.prepare('SELECT count(*) n FROM session').get() as {n:number}).n,32);
   await api(devices,401,'GET',undefined,oldest);
   await api(devices,200,'GET',undefined,newest);
  } finally { db.close(); }
 }finally{await server?.close();rmSync(f.dir,{recursive:true,force:true});}
});
