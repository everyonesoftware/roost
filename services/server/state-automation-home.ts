import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { json, jsonBody, Problem } from './http.js';
import { evaluateStateTrigger, type StateOperator, type StateValue } from './state-automation-rules.js';

const path = '/api/v1/state-automations';
const detailPath = /^\/api\/v1\/state-automations\/(state\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const properties = {
  kasa:['on'],
  mysa:['temperature_c','humidity_percent','setpoint_c'],
  daikin:['temperature_c','outdoor_temperature_c','humidity_percent','setpoint_c','power_on'],
} as const;
type Provider = keyof typeof properties;
type Property = (typeof properties)[Provider][number];
type Sample = Partial<Record<Property,StateValue|null>>;
export type StateObservation = (id: string, provider: Provider, sample?: Sample, context?: {known?: Sample; commandReadback?: boolean}) => void;
type Rule = {source_id:string; property:Property; operator:StateOperator; value:StateValue|null; target_id:string; on:boolean};
type Plan = {name:string; enabled:boolean; rules:Rule[]};
type Outcome = 'confirmed' | 'unconfirmed' | 'conflict';
type Last = {at:string; outcome:Outcome; rule:number; on:boolean};
type Automation = Plan & {id:string; revision:number; last:Last|null};
type Session = {id:number; role:string};
type Descriptor = {id:string; name:string; room:string; properties:Property[]; actions:string[]};
type Observation = {value:StateValue; generation:object};
type ObservedSource = {sequence:number; properties:Map<Property,Observation>; crossings:Map<string,object>};
type Intent = {id:string; revision:number; index:number; rule:Rule; generation:object};
type Sync = {id:string; device_ids:string[]; enabled:boolean};
type Operation = {on:boolean; intents:Map<string,Intent>; canceled:boolean; promise?:Promise<void>};

const numericOnly = new Set<unknown>(['less_than','goes_below','greater_than','goes_above']);
const changes = new Set<unknown>(['equal','not_equal','any_change']);
const fields = ['source_id','property','operator','value','target_id','on'];
const maxAutomations = 64, maxRules = 16, maxQueuedTargets = 64, workers = 4;
const unpack = <T>(data: unknown) => JSON.parse(typeof data === 'string' ? data : Buffer.from(data as Uint8Array).toString()) as T;
const unavailable = () => new Problem(503,'Roost is unavailable');
const invalidRule = () => new Problem(422,'Choose supported source properties, comparisons and target actions');
const revisionConflict = () => new Problem(409,'This automation changed. Reload it before saving.');
const ownerOnly = () => new Problem(403,'Only the owner can manage state automations');
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isBoolean = (prop: Property) => prop === 'on' || prop === 'power_on';
const isLevel = (rule: Rule) => rule.operator === 'less_than' || rule.operator === 'greater_than';
const isCrossing = (rule: Rule) => rule.operator === 'goes_below' || rule.operator === 'goes_above';
const validValue = (prop: Property, value: unknown): value is StateValue => isBoolean(prop)
  ? typeof value === 'boolean' : typeof value === 'number' && Number.isFinite(value);

export function stateAutomationHome(db: DatabaseSync, options: {
  eligible:(id:string)=>boolean;
  operate:(id:string,on:boolean,authorize:()=>void)=>Promise<unknown>;
  blocked:()=>boolean;
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS state_automations(
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL, last TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS state_automation_rules(
      automation_id TEXT NOT NULL, position INTEGER NOT NULL, source_id TEXT NOT NULL, target_id TEXT NOT NULL,
      rule TEXT NOT NULL, waiting INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(automation_id,position)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS state_rules_by_source ON state_automation_rules(source_id);
    CREATE INDEX IF NOT EXISTS state_rules_by_target ON state_automation_rules(target_id);
    CREATE TABLE IF NOT EXISTS state_source_properties(
      device_id TEXT NOT NULL, property TEXT NOT NULL, PRIMARY KEY(device_id,property)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS pause_state_automation_for_removed_device AFTER DELETE ON records
    WHEN OLD.kind='device' BEGIN
      UPDATE state_automations SET enabled=0, revision=revision+1 WHERE id IN (
        SELECT automation_id FROM state_automation_rules WHERE source_id=OLD.id OR target_id=OLD.id
      );
      DELETE FROM state_source_properties WHERE device_id=OLD.id;
    END;
  `);
  const listPlans = db.prepare('SELECT * FROM state_automations ORDER BY id');
  const planById = db.prepare('SELECT * FROM state_automations WHERE id=?');
  const getRules = db.prepare('SELECT rule,waiting FROM state_automation_rules WHERE automation_id=? ORDER BY position');
  const triggeredRules = db.prepare(`SELECT a.id,a.revision,r.position,r.rule,r.waiting
    FROM state_automation_rules r JOIN state_automations a ON a.id=r.automation_id WHERE r.source_id=? AND a.enabled=1
    ORDER BY a.id,r.position`);
  const setWaiting = db.prepare('UPDATE state_automation_rules SET waiting=? WHERE automation_id=? AND position=?');
  const setLast = db.prepare('UPDATE state_automations SET last=? WHERE id=? AND revision=? AND enabled=1');
  const insertPlan = db.prepare('INSERT INTO state_automations(id,revision,name,enabled) VALUES(?,1,?,?)');
  const updatePlan = db.prepare('UPDATE state_automations SET revision=revision+1,name=?,enabled=?,last=? WHERE id=? AND revision=?');
  const insertRule = db.prepare('INSERT INTO state_automation_rules(automation_id,position,source_id,target_id,rule,waiting) VALUES(?,?,?,?,?,?)');
  const deleteRules = db.prepare('DELETE FROM state_automation_rules WHERE automation_id=?');
  const deletePlan = db.prepare('DELETE FROM state_automations WHERE id=? AND revision=?');
  const devices = db.prepare(`SELECT id,body FROM records d WHERE kind='device' AND (
    EXISTS(SELECT 1 FROM records b WHERE b.id=d.id AND b.kind IN ('kasa-binding','daikin-binding'))
    OR (substr(d.id,1,5)='mysa.' AND EXISTS(SELECT 1 FROM mysa_bindings m WHERE m.id=d.id
      AND NOT EXISTS(SELECT 1 FROM mysa_attempts j WHERE j.id=m.id AND j.phase IN ('unpairing','unpaired'))))
  ) ORDER BY id`);
  const findProperties = db.prepare('SELECT property FROM state_source_properties WHERE device_id=?');
  const addProperty = db.prepare('INSERT OR IGNORE INTO state_source_properties(device_id,property) VALUES(?,?)');
  const readSync = db.prepare("SELECT body FROM records WHERE kind='automation' ORDER BY id");
  const samples = new Map<string,ObservedSource>();
  const revisedAt = new Map<string,number>();
  const pending = new Map<string,Operation>();
  const active = new Map<string,Operation>();
  let scheduled = false, stopped = false;
  let observationSequence = 0;

  function atomic<T>(work:()=>T): T {
    db.exec('BEGIN');
    try { const result=work(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }

  function record(row: NonNullable<ReturnType<typeof planById.get>>): Automation {
    const id = String(row.id);
    return {id,revision:Number(row.revision),name:String(row.name),enabled:row.enabled === 1,
      rules:getRules.all(id).map(({rule})=>unpack<Rule>(rule)),last:row.last === null ? null : unpack<Last>(row.last)};
  }

  function descriptors(): Descriptor[] {
    return devices.all().flatMap(({id: key,body})=>{
      const id = String(key);
      const device = unpack<Record<string,unknown>>(body);
      const provider = device.provider as Provider;
      if (!Object.hasOwn(properties,provider) || !id.startsWith(`${provider}.`) || device.id !== id || device.simulated !== false ||
          typeof device.name !== 'string' || typeof device.room !== 'string') return [];
      const known = new Set(findProperties.all(id).map(row=>row.property));
      return [{id,name:device.name,room:device.room,properties:properties[provider].filter(prop=>known.has(prop) || validValue(prop,device[prop])),
        actions:provider === 'kasa' && options.eligible(id) ? ['on','off'] : []}];
    });
  }

  function parsePlan(raw: Record<string,unknown>, current?: Automation): Plan {
    const {enabled,rules} = raw;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || Buffer.byteLength(name) > 120 || /[\p{Cc}\p{Cs}]/u.test(name) || typeof enabled !== 'boolean' ||
        !Array.isArray(rules) || !rules.length || rules.length > maxRules) throw new Problem(422,'Provide a name, enabled state and 1–16 rules');
    const devices = new Map(descriptors().map(device=>[device.id,device]));
    return {name,enabled,rules:rules.map((item: unknown,index): Rule=>{
      if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== fields.length ||
          fields.some(field=>!Object.hasOwn(item,field))) throw invalidRule();
      const {source_id,property,operator,value,target_id,on} = item as Rule;
      if (typeof source_id !== 'string' || typeof target_id !== 'string' || source_id === target_id || typeof on !== 'boolean' ||
          (!numericOnly.has(operator) && !changes.has(operator)) || !Object.values(properties).some(list=>(list as readonly string[]).includes(property)) ||
          (numericOnly.has(operator) && isBoolean(property)) || (operator === 'any_change' ? value !== null : !validValue(property,value))) throw invalidRule();
      const rule = {source_id,property,operator,value,target_id,on};
      const supported = devices.get(source_id)?.properties.includes(property) && devices.get(target_id)?.actions.length;
      // Let the owner pause or rename a dangling rule, but never enable it or create another one.
      if (!supported && (enabled || !current || JSON.stringify(rule) !== JSON.stringify(current.rules[index]))) throw invalidRule();
      return rule;
    })};
  }

  function topology() {
    const groups = readSync.all().map(({body})=>unpack<Sync>(body)).filter(group=>group.enabled);
    const keys = new Map(groups.flatMap(group=>group.device_ids.map(id=>[id,group.id] as const)));
    return {key:(id:string)=>keys.get(id) ?? id,signature:JSON.stringify(groups.map(({id,device_ids})=>[id,[...device_ids].sort()]))};
  }

  // Collapse enabled sync groups: a write to any member may change every member.
  function hasCycle(plans: Plan[], key: (id:string)=>string) {
    const edges = new Map<string,Set<string>>();
    for (const plan of plans) if (plan.enabled) for (const rule of plan.rules) {
      const from = key(rule.source_id), to = key(rule.target_id);
      const set = edges.get(from) ?? new Set<string>();
      set.add(to); edges.set(from,set);
    }
    const visiting = new Set<string>(), complete = new Set<string>();
    function visit(id: string): boolean {
      if (visiting.has(id)) return true;
      if (complete.has(id)) return false;
      visiting.add(id);
      for (const to of edges.get(id) ?? []) if (visit(to)) return true;
      visiting.delete(id); complete.add(id);
      return false;
    }
    return [...edges.keys()].some(visit);
  }

  function opposingLevel(plans: Automation[], key:(id:string)=>string, target:string, on:boolean) {
    return plans.some(plan=>plan.enabled && plan.rules.some(rule=>{
      if (!isLevel(rule) || rule.on === on || key(rule.target_id) !== target || !options.eligible(rule.target_id)) return false;
      const latest = samples.get(rule.source_id);
      // An unobserved opposing rule may already be true. Wait for the first
      // observation in this revision, but a reported gap is not a demand.
      if (!latest || latest.sequence <= (revisedAt.get(plan.id) ?? 0)) return true;
      const value = latest.properties.get(rule.property)?.value;
      return value !== undefined && evaluateStateTrigger(rule.operator,rule.value,undefined,value,false).run;
    }));
  }

  async function route(req: Request, pathname: string, session: Session, recheck:()=>Promise<Session>) {
    const id = detailPath.exec(pathname)?.[1];
    if (pathname !== path && !id) return null;
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!id) return json({automations:listPlans.all().map(record),devices:descriptors()});
      const row = planById.get(id);
      if (!row) throw new Problem(404,'State automation not found');
      return json(record(row));
    }
    const deleting = req.method === 'DELETE' && id !== undefined;
    if (!deleting && req.method !== (id ? 'PUT' : 'POST')) return new Response(null,{status:405,
      headers:{Allow:id ? 'GET, HEAD, PUT, DELETE' : 'GET, HEAD, POST'}});
    if (session.role !== 'owner') throw ownerOnly();
    const raw = deleting ? undefined : await jsonBody(req,id ? ['name','enabled','rules','revision'] : ['name','enabled','rules']);
    const current = await recheck();
    if (current.id !== session.id || current.role !== 'owner') throw ownerOnly();
    if (stopped || options.blocked()) throw unavailable();
    const row = id ? planById.get(id) : undefined;
    if (id && !row) throw new Problem(404,'State automation not found');
    const rev = deleting ? new URL(req.url).searchParams.getAll('revision') : [];
    const revision = deleting ? (rev.length === 1 && /^[1-9]\d*$/.test(rev[0]) ? Number(rev[0]) : undefined) : raw!.revision;
    if (id && !isRevision(revision)) throw new Problem(422,'Provide the current automation revision');
    if (row && row.revision !== revision) throw revisionConflict();
    if (deleting && id) {
      const prior = getRules.all(id).map(item=>unpack<Rule>(item.rule));
      atomic(()=>{ if (!deletePlan.run(id,revision as number).changes) throw revisionConflict(); deleteRules.run(id); });
      revisedAt.delete(id);
      retireUnused(prior);
      return new Response(null,{status:204});
    }
    const existing = row && record(row);
    const plan = parsePlan(raw!,existing);
    const other = listPlans.all().filter(row=>row.id !== id).map(record);
    if (!id && other.length >= maxAutomations) throw new Problem(422,'Roost has reached the state automation limit');
    if (plan.enabled && hasCycle([...other,plan],topology().key)) throw new Problem(422,'State rules and sync groups cannot form a cycle');
    const savedId = id ?? `state.${randomUUID()}`;
    atomic(()=>{
      const oldRules = id ? getRules.all(id) : [];
      const waiting = new Map(oldRules.map(item=>[String(item.rule),Number(item.waiting)]));
      const sameRules = JSON.stringify(plan.rules) === JSON.stringify(existing?.rules);
      if (id) {
        if (!updatePlan.run(plan.name,Number(plan.enabled),sameRules ? row!.last : null,id,revision as number).changes) throw revisionConflict();
        deleteRules.run(id);
      } else insertPlan.run(savedId,plan.name,Number(plan.enabled));
      plan.rules.forEach((rule,index)=>{
        const text = JSON.stringify(rule);
        insertRule.run(savedId,index,rule.source_id,rule.target_id,text,waiting.get(text) ?? 0);
      });
    });
    // A newly enabled rule starts observing on the next fresh sample; no cached
    // state is evaluated here, and persisted threshold latches are unchanged.
    if (plan.enabled) revisedAt.set(savedId,observationSequence);
    else revisedAt.delete(savedId);
    retireUnused(existing?.rules ?? []);
    return json(record(planById.get(savedId)!),id ? 200 : 201);
  }

  function retireUnused(rules: Rule[]) {
    for (const {source_id} of rules) if (samples.has(source_id) && !triggeredRules.get(source_id)) samples.delete(source_id);
  }

  function valid(intent: Intent) {
    const row = planById.get(intent.id);
    const source = samples.get(intent.rule.source_id);
    const generation = isCrossing(intent.rule) ? source?.crossings.get(intentKey(intent)) :
      source?.properties.get(intent.rule.property)?.generation;
    return row?.enabled === 1 && row.revision === intent.revision &&
      generation === intent.generation && options.eligible(intent.rule.target_id);
  }

  function result(intents: Iterable<Intent>, outcome: Outcome) {
    if (stopped || options.blocked()) return;
    const at = new Date().toISOString();
    for (const intent of intents) if (valid(intent)) {
      const last: Last = {at,outcome,rule:intent.index,on:intent.rule.on};
      setLast.run(JSON.stringify(last),intent.id,intent.revision);
    }
  }

  function schedule() {
    if (scheduled || stopped) return;
    scheduled = true;
    queueMicrotask(()=>{
      scheduled=false;
      try { dispatch(); }
      catch { suspend(); console.error('Roost could not dispatch state automations'); }
    });
  }

  function cancelConflictingWrite(target:string, key:(id:string)=>string, executing:Operation, intents:Intent[]) {
    if (!intents.some(intent=>key(intent.rule.target_id) === target && intent.rule.on !== executing.on)) return false;
    executing.canceled=true;
    result([...executing.intents.values(),...intents],'conflict');
    return true;
  }

  function dispatch() {
    if (stopped || options.blocked() || !pending.size) return;
    const {key,signature} = topology();
    const plans = listPlans.all().map(record);
    const cyclic = hasCycle(plans,key);
    for (const [target,job] of pending) {
      const executing = active.get(target);
      // Capacity limits new writes, not conflict resolution for held writes.
      // A canceled job cannot absorb a fresh intent; its exit will reschedule it.
      if (executing?.canceled || (!executing && active.size >= workers)) continue;
      pending.delete(target);
      const intents = [...job.intents.values()].filter(valid);
      if (!intents.length) continue;
      job.on = intents[0].rule.on;
      // An opposite request must retire an in-flight write even when the new
      // request would itself be suppressed by a conflicting level demand.
      if (executing && cancelConflictingWrite(target,key,executing,intents)) continue;
      if (cyclic || intents.some(intent=>key(intent.rule.target_id) !== target || intent.rule.on !== job.on) ||
          opposingLevel(plans,key,target,job.on)) {
        result(intents,'conflict'); continue;
      }
      if (executing) {
        for (const intent of intents) executing.intents.set(intentKey(intent),intent);
        continue;
      }
      job.intents = new Map(intents.map(intent=>[intentKey(intent),intent]));
      active.set(target,job);
      const first = intents[0];
      const current = () => {
        if (stopped || options.blocked() || job.canceled || !valid(first) || topology().signature !== signature) throw unavailable();
      };
      job.promise = (async()=>{
        let outcome: Outcome = 'unconfirmed';
        const guard = () => {
          current();
          // The transport may reach its write guard before the scheduled
          // dispatch microtask has considered a freshly queued opposite action.
          const queued = pending.get(target);
          if (queued && cancelConflictingWrite(target,key,job,[...queued.intents.values()].filter(valid))) {
            pending.delete(target);
            throw unavailable();
          }
          if (outcome === 'conflict' || opposingLevel(listPlans.all().map(record),key,target,job.on)) {
            outcome='conflict';
            throw unavailable();
          }
        };
        try {
          guard();
          const readback = await options.operate(first.rule.target_id,job.on,guard) as {id?:unknown; on?:unknown; reachable?:unknown} | undefined;
          current();
          if (readback?.id === first.rule.target_id && readback.on === job.on && readback.reachable === true) outcome='confirmed';
        } catch { /* An authorization failure or unverified readback is not confirmation. */ }
        if (!job.canceled) result(job.intents.values(),outcome);
      })().finally(()=>{ active.delete(target); schedule(); });
      void job.promise.catch(()=>console.error('Roost could not record the state automation outcome'));
    }
  }

  const intentKey = (intent: Pick<Intent,'id'|'index'>) => `${intent.id}:${intent.index}`;
  const observe: StateObservation = (id,provider,sample,context)=>{
    if (stopped || options.blocked()) return;
    if (!sample) {
      if (triggeredRules.get(id)) samples.set(id,{sequence:++observationSequence,properties:new Map(),crossings:new Map()});
      else samples.delete(id);
      return;
    }
    const prior = samples.get(id);
    const previous = prior?.properties;
    if (context?.commandReadback) {
      // Polling owns the trigger baseline. A confirmed newer command readback
      // can still make the old sample unsafe to use for a queued write.
      if (previous) for (const [prop,old] of previous) {
        if (validValue(prop,sample[prop]) && old.value !== sample[prop]) previous.set(prop,{value:old.value,generation:{}});
      }
      return;
    }
    const rows = triggeredRules.all(id);
    const next = new Map<Property,Observation>();
    const crossings = new Map<string,object>();
    const intents: Intent[] = [];
    for (const prop of properties[provider]) {
      const value = sample[prop];
      if (!validValue(prop,value)) continue;
      const old = previous?.get(prop);
      next.set(prop,old?.value === value ? old : {value,generation:{}});
    }
    atomic(()=>{
      for (const prop of properties[provider]) {
        // Metadata from a previously confirmed enrollment/read can inform the
        // picker even if the field disappeared; it never evaluates a rule.
        if (next.has(prop) || validValue(prop,context?.known?.[prop])) addProperty.run(id,prop);
      }
      for (const row of rows) {
        const rule = unpack<Rule>(row.rule);
        const observation = next.get(rule.property);
        if (!observation) continue;
        const waiting = row.waiting === 1;
        const {run,waiting:updated} = evaluateStateTrigger(rule.operator,rule.value,previous?.get(rule.property)?.value,observation.value,waiting);
        if (updated !== waiting) setWaiting.run(Number(updated),row.id, row.position);
        const intent = {id:String(row.id),revision:Number(row.revision),index:Number(row.position),rule};
        let generation = observation.generation;
        if (isCrossing(rule)) {
          const key = intentKey(intent);
          // A crossing is consumed durably at observation, but its one queued
          // write stays authorized only for this uninterrupted qualifying run.
          // Equality retires the token without rearming the durable latch.
          if (!evaluateStateTrigger(rule.operator,rule.value,undefined,observation.value,false).run) continue;
          const crossing = run ? {} : prior?.crossings.get(key);
          if (!crossing) continue;
          crossings.set(key,crossing);
          generation = crossing;
        }
        if (run) intents.push({...intent,generation});
      }
    });
    if (rows.length) samples.set(id,{sequence:++observationSequence,properties:next,crossings});
    else samples.delete(id);
    if (!intents.length) return;
    const {key} = topology();
    const byTarget = new Map<string,Intent[]>();
    for (const intent of intents) {
      const target = key(intent.rule.target_id);
      const batch = byTarget.get(target) ?? [];
      batch.push(intent); byTarget.set(target,batch);
    }
    for (const [target,batch] of byTarget) {
      const queued = pending.get(target);
      if (!queued && pending.size >= maxQueuedTargets) {
        result(batch,batch.some(intent=>intent.rule.on !== batch[0].rule.on) ? 'conflict' : 'unconfirmed');
        continue;
      }
      const job = queued ?? {on:batch[0].rule.on,intents:new Map<string,Intent>(),canceled:false};
      for (const intent of batch) job.intents.set(intentKey(intent),intent);
      pending.set(target,job);
    }
    schedule();
  };

  function suspend() { samples.clear(); pending.clear(); }
  return {route,observe,suspend,remove:(id:string)=>samples.delete(id),async stop() {
    stopped=true; suspend();
    await Promise.allSettled([...active.values()].map(job=>job.promise));
  }};
}
