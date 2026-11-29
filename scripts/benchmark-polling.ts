/** Neutral, disposable benchmark. Usage: npx tsx scripts/benchmark-polling.ts [source-root]
 * Use the same script/runtime against a baseline checkout and the candidate.
 * No platform connections, models, user configuration or production data. */
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir,cpus} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {monitorEventLoopDelay,performance} from 'node:perf_hooks';
import {setTimeout as delay} from 'node:timers/promises';

const source=resolve(process.argv[2]??'.');
const moduleAt=(name:string)=>import(pathToFileURL(join(source,'src',name+'.ts')).href);
const [{Store},{ScheduledTaskService},{loadConfig},{AttachmentService},{Coordinator}]=await Promise.all([
  moduleAt('store'),moduleAt('scheduled-tasks/service'),moduleAt('config'),moduleAt('attachments'),moduleAt('coordinator'),
]);
const percentile=(values:number[],p:number)=>[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.ceil(p*values.length)-1)];
const stats=(values:number[])=>({medianMs:percentile(values,.5),p95Ms:percentile(values,.95)});
async function measure(fn:()=>unknown,count=20){
  await fn();const samples:number[]=[];
  for(let i=0;i<count;i++){const start=performance.now();await fn();samples.push(performance.now()-start);}
  return stats(samples);
}
async function benchmark(history:number){
  const dir=mkdtempSync(join(tmpdir(),'chatopus-polling-bench-'));
  const store=new Store(join(dir,'state.sqlite')),db=store.db;
  let files:any,coordinator:any;
  try{
    const service=new ScheduledTaskService(db),now=Date.now();
    const plan=service.create({kind:'admin'},{roomId:'room',title:'Saved notes',content:'Summarize saved notes',executionKind:'worker',scheduleSpec:{kind:'once',at:now+3600000}},'plan');
    store.transaction(()=>{
      for(let i=0;i<history;i++){
        store.ingest({id:'message-'+i,platform:'replay',roomId:'room',messageId:String(i),authorId:'owner',authorName:'Member',text:'Saved note '+i,timestamp:now,mentions:[],attachments:[],isAdmin:false,isMentioned:false},now+i);
        const outbox={id:'outbox-'+i,status:'sent',sentAt:now,platformMessageId:String(i),dueAt:i,attempts:1,message:{roomId:'room',text:'Archived response'}};
        db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run(outbox.id,'room','sent',i,JSON.stringify(outbox));
        const run={id:'run-'+i,scheduleId:plan.id,scheduleVersion:1,generation:1,triggerKey:'run-'+i,trigger:'automatic',scheduledAt:now,createdAt:now,status:'succeeded',deliveryStatus:'sent',snapshot:plan};
        db.prepare('INSERT INTO schedule_runs VALUES(?,?,?,?,?,?,?)').run(run.id,plan.id,run.id,run.status,null,now,JSON.stringify(run));
        if(i<history/2){const ended={...plan,id:'plan-'+i,status:'completed',nextRunAt:null};db.prepare('INSERT INTO schedules VALUES(?,?,?,?,?,?,?,?)').run(ended.id,'room',null,'system','completed',null,1,JSON.stringify(ended));}
      }
    });
    db.exec("UPDATE messages SET status='routed'");
    // Finish startup catch-up outside steady-state measurements on both versions.
    store.roomMemory.latestSeq('room');service.activeRuns();
    const result:Record<string,unknown>={history,endedPlans:history/2};
    result.deliveryLookup=await measure(()=>store.outboxById?store.outboxById('outbox-0'):store.outbox().find((row:any)=>row.id==='outbox-0'));
    result.memoryLatest=await measure(()=>store.roomMemory.latestSeq('room'));
    result.activeRuns=await measure(()=>service.activeRuns());
    result.schedulePage=await measure(()=>service.list({kind:'admin'},{includeEnded:true,limit:100}));
    result.hostValidation=await measure(()=>{
      if(service.executionSchedules)return service.executionSchedules();
      for(let offset=0;;offset+=100)if(!service.list({kind:'admin'},{includeEnded:true,offset,limit:100}).hasMore)break;
    },3);
    const config=loadConfig(dir,{stateDir:join(dir,'state'),apiKey:'',attachments:{retentionDays:7,maxStorageBytes:1024**3,minFreeDiskBytes:0}});
    files=new AttachmentService(config,store);
    for(let i=0;i<50;i++)await files.write(join(config.stateDir,'attachments','file-'+i),Buffer.from('notes'),{roomId:'room',artifactId:'artifact-'+i});
    result.sweep50=await measure(()=>files.sweep(true),3);
    for(let i=50;i<200;i++)await files.write(join(config.stateDir,'attachments','file-'+i),Buffer.from('notes'),{roomId:'room',artifactId:'artifact-'+i});
    result.sweep200=await measure(()=>files.sweep(true),3);
    await files.close();files=undefined;
    // Real Coordinator dispatch at its retained 100 ms cadence, fake transport.
    const queued=new Map<string,number>(),waits:number[]=[];
    const publisher={send:async(_message:unknown,id:string)=>{waits.push(performance.now()-queued.get(id)!);return {status:'sent',platformMessageId:id};}};
    const runtime={route:async()=>[],runWorker:async()=>{throw new Error('Unexpected worker');},steer:async()=>{},cancel:async()=>{},close:async()=>{}};
    coordinator=new Coordinator(config,store,runtime,publisher);
    await coordinator.tick();
    const lag=monitorEventLoopDelay({resolution:10});lag.enable();
    let cpu=process.cpuUsage(),started=performance.now();
    for(let i=0;i<15;i++){await delay(Math.max(0,started+(i+1)*100-performance.now()));store.roomMemory.latestSeq('room');await coordinator.tick();}
    let used=process.cpuUsage(cpu),elapsed=performance.now()-started;
    result.idle={cpuPercent:(used.user+used.system)/1000/elapsed*100,eventLoopP95Ms:lag.percentile(95)/1e6};lag.reset();
    cpu=process.cpuUsage();started=performance.now();
    for(let i=0;i<15;i++){
      await delay(Math.max(0,started+i*100+30-performance.now()));const id='ready-'+i;queued.set(id,performance.now());store.enqueue({roomId:'room',text:'Ready response'},{id});
      await delay(Math.max(0,started+(i+1)*100-performance.now()));store.roomMemory.latestSeq('room');await coordinator.tick();
    }
    used=process.cpuUsage(cpu);elapsed=performance.now()-started;
    result.dispatch={sent:waits.length,...stats(waits),cpuPercent:(used.user+used.system)/1000/elapsed*100,eventLoopP95Ms:lag.percentile(95)/1e6};lag.disable();
    return result;
  }finally{await coordinator?.close();await files?.close();store.close();rmSync(dir,{recursive:true,force:true});}
}
for(const history of [2000,20000])console.log(JSON.stringify({node:process.version,platform:process.platform,arch:process.arch,cpu:cpus()[0]?.model,...await benchmark(history)}));
