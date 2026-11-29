import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {Store} from '../src/store.js';
import {ScheduledTaskService,type Schedule,type ScheduleRun} from '../src/scheduled-tasks/service.js';

const clean:Array<()=>void>=[],admin={kind:'admin'} as const;
afterEach(()=>{vi.restoreAllMocks();for(const close of clean.splice(0).reverse())close();});
function fixture(){
 const dir=mkdtempSync(join(tmpdir(),'schedule-polling-'));clean.push(()=>rmSync(dir,{recursive:true,force:true}));
 const path=join(dir,'state.sqlite'),store=new Store(path);clean.push(()=>store.close());
 const service=new ScheduledTaskService(store.db,{now:()=>1000});
 const schedule=service.create(admin,{roomId:'room',title:'ÉTUDE %_ notes',content:'Saved notes',executionKind:'worker',scheduleSpec:{kind:'once',at:2000}},'plan');
 return {path,store,service,schedule};
}
function insertRun(db:DatabaseSync,s:Schedule,id:string,patch:Partial<ScheduleRun>={}){
 const r:ScheduleRun={id,scheduleId:s.id,triggerKey:id,trigger:'automatic',scheduleVersion:1,generation:1,scheduledAt:2000,createdAt:2000,status:'succeeded',deliveryStatus:'sent',snapshot:s,...patch};
 db.prepare('INSERT INTO schedule_runs VALUES(?,?,?,?,?,?,?)').run(id,s.id,id,r.status,r.threadId??null,2000,JSON.stringify(r));return r;
}
function measuredReads(db:DatabaseSync){
 const prepare=db.prepare.bind(db),reads:{sql:string;rows:number}[]=[];
 vi.spyOn(db,'prepare').mockImplementation(sql=>{
  const statement=prepare(sql);
  return new Proxy(statement,{get(target,key){
   if(key==='all'||key==='get')return (...args:Parameters<typeof statement.all>)=>{
    const result=key==='all'?target.all(...args):target.get(...args);
    reads.push({sql,rows:Array.isArray(result)?result.length:result?1:0});return result;
   };
   const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
  }});
 });return reads;
}
it.each([2000,20000])('reads only outstanding candidates among %i completed runs',count=>{
 const f=fixture();f.store.transaction(()=>{for(let i=0;i<count;i++)insertRun(f.store.db,f.schedule,'old-'+i);insertRun(f.store.db,f.schedule,'active',{status:'queued'});});
 expect(f.service.activeRuns().map(r=>r.id)).toEqual(['active']);
 const reads=measuredReads(f.store.db);
 for(let i=0;i<3;i++){expect(f.service.activeRuns().map(r=>r.id)).toEqual(['active']);expect(f.service.expiredDeliveries(5000)).toEqual([]);}
 expect(reads.filter(r=>/SELECT (?:r\.)?data FROM/.test(r.sql)).reduce((sum,r)=>sum+r.rows,0)).toBe(3);
 expect(f.service.runs(admin,f.schedule.id,{offset:10,limit:25})).toMatchObject({total:count+1,hasMore:true});
 expect(reads.at(-1)?.rows).toBe(25);
 const sql=reads.find(r=>r.sql.startsWith('SELECT r.data'))!.sql;
 const plan=f.store.db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail).join(' ');
 expect(plan).toContain('SEARCH r USING INDEX');expect(plan).not.toContain('SCAN r');
});
it.each([1000,10000])('paginates %i ended plans in SQL and excludes them from host validation',count=>{
 const f=fixture();f.store.transaction(()=>{
  for(let i=0;i<count;i++){const s={...f.schedule,id:'old-'+i,status:'completed',nextRunAt:null};f.store.db.prepare('INSERT INTO schedules VALUES(?,?,?,?,?,?,?,?)').run(s.id,s.roomId,null,'system',s.status,null,1,JSON.stringify(s));}
 });
 const manage=vi.spyOn(f.service,'canManage'),reads=measuredReads(f.store.db);
 const page=f.service.list(admin,{includeEnded:true,offset:20,limit:25,q:'étude %_'});
 expect(page).toMatchObject({total:count+1,nextOffset:45});expect(page.items).toHaveLength(25);expect(manage).toHaveBeenCalledTimes(25);
 expect(reads.find(r=>r.sql.startsWith('SELECT data FROM schedules'))?.rows).toBe(25);
 expect(f.service.executionSchedules().map(s=>s.id)).toEqual([f.schedule.id]);
 expect(f.service.list(admin,{includeEnded:true,from:1}).total).toBe(1);
 expect(f.service.list(admin,{includeEnded:true,q:'missing%'}).total).toBe(0);
});
it('keeps unresolved parts and dependent resends outstanding across direct writes and restarts',()=>{
 const f=fixture(),db=new DatabaseSync(f.path);clean.push(()=>db.close());
 insertRun(db,f.schedule,'run',{deliveryStatus:'unknown'});
 const root={id:'root',scheduleRunId:'run',status:'unknown' as const,dueAt:1,message:{roomId:'room',text:'notes'},deliveryResolutions:[] as any[]};
 f.store.enqueue(root.message,root);expect(f.service.activeRuns()).toHaveLength(1);
 root.deliveryResolutions=[{partId:'message',reason:'abandoned'}];
 db.prepare('UPDATE outbox SET data=? WHERE id=?').run(JSON.stringify(root),root.id);
 expect(f.service.activeRuns()).toEqual([]);expect(f.service.getRun('run')?.deliveryStatus).toBe('unknown');
 // No scheduleRunId on a replacement: its parent is the dependency.
 f.store.enqueue({roomId:'room',text:'replacement'},{id:'replacement',resendOf:'root'});
 expect(f.service.activeRuns().map(r=>r.id)).toEqual(['run']);
 const restarted=new ScheduledTaskService(db);expect(restarted.activeRuns()).toHaveLength(1);
 const replacement=f.store.outboxById('replacement')!;replacement.independentResend=true;f.store.saveOutbox(replacement);
 expect(restarted.activeRuns()).toEqual([]);
 replacement.independentResend=false;replacement.status='sending';f.store.saveOutbox(replacement);expect(restarted.activeRuns()).toHaveLength(1);
 db.prepare('DELETE FROM outbox WHERE id=?').run(replacement.id);expect(restarted.activeRuns()).toEqual([]);
 root.message={roomId:'room',text:'',files:[{artifactId:'file',name:'notes.txt',path:'notes.txt',bytes:1,sha256:'a'.repeat(64)}]} as any;
 (root as any).fileDeliveries=[{artifactId:'file',status:'unknown'}];
 db.prepare('UPDATE outbox SET data=? WHERE id=?').run(JSON.stringify(root),root.id);expect(restarted.activeRuns()).toHaveLength(1);
 db.prepare('DELETE FROM schedule_runs WHERE id=?').run('run');expect(restarted.activeRuns()).toEqual([]);
});
it('rebuilds legacy candidates once and preserves raw facts on repeat initialization',()=>{
 const f=fixture();insertRun(f.store.db,f.schedule,'queued',{status:'queued'});
 const before=f.store.db.prepare('SELECT * FROM schedule_runs').all();
 for(const row of f.store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'schedule_activity_%'").all())f.store.db.exec('DROP TRIGGER '+row.name);
 f.store.db.exec('DROP TABLE schedule_activity_schema; DROP TABLE schedule_run_activity; DROP TABLE schedule_run_dirty; DROP INDEX schedule_runs_status; DROP INDEX schedule_runs_expiring; DROP INDEX outbox_expiring;');
 const store=new Store(f.path);clean.push(()=>store.close());
 for(let attempt=0;attempt<2;attempt++){
  const service=new ScheduledTaskService(store.db);expect(service.activeRuns().map(r=>r.id)).toEqual(['queued']);
  expect(store.db.prepare('SELECT * FROM schedule_runs').all()).toEqual(before);
  for(const index of ['schedule_runs_status','schedule_runs_expiring','outbox_expiring'])expect(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index)).toBeTruthy();
 }
 const queries=measuredReads(store.db);store.expiredOutbox(5000);new ScheduledTaskService(store.db).expiredDeliveries(5000);
 for(const {sql} of queries.filter(q=>q.sql.startsWith('SELECT data FROM')&&q.sql.includes('deliveryExpiresAt'))){
  const plan=store.db.prepare('EXPLAIN QUERY PLAN '+sql).all(5000).map(row=>row.detail).join(' ');
  expect(plan).toMatch(/USING INDEX (outbox_expiring|schedule_runs_expiring)/);expect(plan).not.toContain('SCAN');
 }
});
it('keeps ended plans with outstanding work in execution validation and resumes interrupted indexing',()=>{
 const f=fixture(),ended={...f.schedule,status:'completed' as const,nextRunAt:null};
 f.store.db.prepare('UPDATE schedules SET status=?,next_run_at=NULL,data=? WHERE id=?').run('completed',JSON.stringify(ended),ended.id);
 f.store.transaction(()=>{for(let i=0;i<600;i++)insertRun(f.store.db,ended,'queued-'+String(i).padStart(4,'0'),{status:'queued'});});
 f.store.db.exec("CREATE TRIGGER interrupt_activity BEFORE INSERT ON schedule_run_activity WHEN NEW.run_id='queued-0300' BEGIN SELECT RAISE(ABORT,'interrupted activity'); END;");
 expect(()=>f.service.activeRuns()).toThrow('interrupted activity');
 expect(f.store.db.prepare('SELECT count(*) n FROM schedule_run_activity').get()?.n).toBe(256);
 f.store.db.exec('DROP TRIGGER interrupt_activity');
 const service=new ScheduledTaskService(f.store.db);expect(service.activeRuns()).toHaveLength(600);
 expect(service.executionSchedules().map(s=>s.id)).toEqual([ended.id]);
 service.disable();expect(service.getRun('queued-0000')?.status).toBe('cancelled');expect(service.activeRuns()).toEqual([]);
});
