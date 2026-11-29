import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {Store} from '../src/store.js';
import {Coordinator} from '../src/coordinator.js';
import {loadConfig} from '../src/config.js';
import {MemoryPublisher} from '../src/platform/memory.js';
import type {GroupMessage,PublisherPort,RuntimePort} from '../src/types.js';
const cleanup:Array<()=>unknown>=[];
afterEach(async()=>{vi.restoreAllMocks();for(const fn of cleanup.splice(0).reverse())await fn();});
function fixture(publisher:PublisherPort=new MemoryPublisher()){
 const root=mkdtempSync(join(tmpdir(),'chatopus-bounded-'));cleanup.push(()=>rmSync(root,{recursive:true,force:true}));
 const config=loadConfig(root,{stateDir:join(root,'state'),apiKey:'',botCallNames:['Assistant'],routerBatchWindowMs:0});
 const store=new Store(':memory:');cleanup.push(()=>store.close());
 const runtime:RuntimePort={route:vi.fn(async()=>[]),runWorker:vi.fn(async()=>{throw new Error('Unexpected worker');}),steer:async()=>{},cancel:async()=>{},close:async()=>{}};
 const coordinator=new Coordinator(config,store,runtime,publisher);cleanup.push(()=>coordinator.close());
 return {store,coordinator,runtime,publisher:publisher as MemoryPublisher};
}
const message=(id:string,patch:Partial<GroupMessage>={}):GroupMessage=>({id:'room:'+id,platform:'replay',roomId:'room',messageId:id,authorId:'owner',authorName:'Member',text:'HTTP cache conditions',timestamp:Date.now(),mentions:[],attachments:[],isMentioned:true,isAdmin:false,...patch});

it('looks up scoped historical replies without reading unrelated delivery bodies',async()=>{
 const {store,coordinator,runtime}=fixture();
 for(let i=0;i<1000;i++)store.enqueue({roomId:'other',text:'Archived response'},{id:'history-'+i,status:'sent',platformMessageId:'p-'+i,sentAt:1});
 store.enqueue({roomId:'room',text:'Earlier response'},{id:'match',status:'sent',platformMessageId:'quoted',sentAt:10});
 store.enqueue({roomId:'room',text:'Future response'},{id:'future',status:'sent',platformMessageId:'quoted',sentAt:30});
 const outbox=store.outbox.bind(store);vi.spyOn(store,'outbox').mockImplementation(status=>{if(!status||status==='sent')throw new Error('Unbounded history read');return outbox(status);});
 expect(store.referencedReplies('room',['quoted','quoted'],20).map(r=>r.id)).toEqual(['match']);
 expect(store.referencedReplies('room',[],20)).toEqual([]);
 expect(store.outboxById('match')?.message.text).toBe('Earlier response');
 expect(store.outboxById('match','pending')).toBeUndefined();
 await coordinator.receive(message('chatter',{text:'Good morning',isMentioned:false}));
 expect(runtime.route).not.toHaveBeenCalled();
});

it('advances past a full page of held replies without releasing their failed correction',async()=>{
 const {store,coordinator,publisher}=fixture(),original=message('original');store.ingest(original);store.messageStatus(original.id,'routed');
 const thread=store.createThread(original,'Cache report',true);thread.status='idle';store.saveThread(thread);
 const correction=message('correction',{replyToMessageId:'original'});store.ingest(correction);store.messageStatus(correction.id,'failed');
 for(let i=0;i<100;i++)store.enqueue({roomId:'room',text:'Old answer'},{id:'held-'+i,threadId:thread.id,epoch:thread.epoch,revision:thread.revision,dueAt:1});
 store.enqueue({roomId:'room',text:'Unrelated ready reply'},{id:'ready',dueAt:2});
 store.enqueue({roomId:'room',text:'Future reply'},{id:'later',dueAt:Date.now()+60000});
 await coordinator.tick();expect(publisher.messages).toHaveLength(0);
 await coordinator.tick();expect(publisher.messages.map(m=>m.dedupeKey)).toEqual(['ready']);
 expect(store.outboxById('held-0')).toMatchObject({status:'pending',reason:'related_input_unresolved'});
 expect(store.outboxById('later')?.status).toBe('pending');
});

it('pages due results across equal timestamps, wraps, and excludes future work',()=>{
 const {store}=fixture();
 const insert=store.db.prepare('INSERT INTO results VALUES(?,?,?,?,?)');
 for(let i=0;i<205;i++)insert.run('r-'+i,'thread','pending',1,JSON.stringify({id:'r-'+i,status:'pending',dueAt:1}));
 insert.run('future','thread','pending',100,JSON.stringify({id:'future',dueAt:100}));
 const a=store.dueResults(10),b=store.dueResults(10,a.next),c=store.dueResults(10,b.next);
 expect([a.items.length,b.items.length,c.items.length]).toEqual([100,100,5]);
 expect(new Set([...a.items,...b.items,...c.items].map(r=>r.id)).size).toBe(205);expect(c.next).toBeUndefined();
 expect(store.dueResults(10,c.next).items[0].id).toBe('r-0');
});

it('rechecks the explicit parent and file key at the delivery guard',()=>{
 let guard:Parameters<NonNullable<PublisherPort['setDeliveryGuard']>>[0]=()=>false;
 const publisher:PublisherPort={send:async()=>({status:'sent'}),setDeliveryGuard:fn=>{guard=fn;}};
 const {store}=fixture(publisher);
 store.enqueue({roomId:'room',text:'',files:[{kind:'file',artifactId:'artifact',name:'report.txt',file:'/unused/report.txt',bytes:1,sha256:'a'.repeat(64)}]},{id:'parent:file:in-id',status:'sending'});
 vi.spyOn(store,'outbox').mockImplementation(()=>{throw new Error('Unbounded lookup');});
 const key='parent:file:in-id:file:artifact';
 expect(guard(key,'room','parent:file:in-id')).toBe(true);
 expect(guard(key,'other','parent:file:in-id')).toBe(false);
 expect(guard(key+'-wrong','room','parent:file:in-id')).toBe(false);
 const row=store.outboxById('parent:file:in-id')!;row.status='stale';store.saveOutbox(row);
 expect(guard(key,'room',row.id)).toBe(false);
});
