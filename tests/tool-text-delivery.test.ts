import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { Coordinator } from '../src/coordinator.js';
import { MemoryPublisher } from '../src/platform/memory.js';
import { parseReport, reportSchema } from '../src/protocol.js';
import type { RuntimePort, GroupMessage } from '../src/types.js';
import type { ToolTextReceipt } from '../src/tools/tool-results.js';
import { DeliveryService } from '../src/delivery-resolution.js';
import { ScheduledTaskService } from '../src/scheduled-tasks/service.js';

const cleanup:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'tool-text-delivery-'));
 const config=loadConfig(root,{apiKey:'',stateDir:join(root,'state'),persistentRouter:false});
 const store=new Store(join(root,'state.sqlite')),publisher=new MemoryPublisher();
 const refresh=vi.fn(async({text}:{text:string})=>'阿明，以下是结果。\n'+text);
 const runtime={route:async()=>[],runWorker:async()=>{throw new Error('Not expected');},steer:async()=>{},cancel:async()=>{},close:async()=>{},refreshReplyPreferences:refresh,
  sharedMemory:{account:()=>'test-account',project:async()=>[{memberId:'a',revision:1,fields:{preferredName:{state:'set',value:'阿明'}},omittedKeys:[]}]}} as unknown as RuntimePort;
 const coordinator=new Coordinator(config,store,runtime,publisher);
 const msg:GroupMessage={id:'m1',messageId:'1',platform:'replay',roomId:'room',authorId:'a',authorName:'A',text:'计算库存比例',timestamp:Date.now(),mentions:[],attachments:[],isMentioned:true,isAdmin:false};
 store.ingest(msg);const thread=store.createThread(msg,'inventory',true);thread.status='idle';store.saveThread(thread);
 const text='合格数量：17；总数：23。\n比例：73.913043%。';
 const reference='[[result:0123456789abcdef0123456789abcdef]]';
 const receipt:ToolTextReceipt={threadId:thread.id,runId:'run',revision:thread.revision,reference,text,sha256:createHash('sha256').update(text).digest('hex'),resultId:'actual-tool-result',pointer:'/answer'};
 const resultId='result-run';
 store.saveResult({id:resultId,threadId:thread.id,roomId:'room',epoch:thread.epoch,status:'queued',dueAt:0,deferrals:0,report:{threadId:thread.id,runId:'run',basedOnRevision:thread.revision,coveredInputSeq:1,status:'ready',shortAnswer:reference,assumptions:[],evidenceRefs:[],openQuestions:[],hostResultTexts:[receipt]}});
 const id=store.enqueue({roomId:'room',replyToMessageId:'1',text:reference},{resultId,threadId:thread.id,revision:thread.revision,epoch:thread.epoch,hostResultTexts:[receipt]});
 cleanup.push(async()=>{await coordinator.close();store.close();rmSync(root,{recursive:true,force:true});});
 return {store,publisher,coordinator,refresh,text,reference,receipt,id};
}
it('delivers captured text unchanged after preference rewriting and SQLite reload',async()=>{
 const f=fixture();expect(f.store.outbox('pending')[0].hostResultTexts).toEqual([f.receipt]);
 await f.coordinator.tick();
 expect(f.publisher.messages[0].message.text).toBe('阿明，以下是结果。\n'+f.text);
 expect(f.store.outbox('sent')[0].hostLinkTemplate).toBe('阿明，以下是结果。\n'+f.reference);
});
it('does not let a preference rewrite replace captured numbers',async()=>{
 const f=fixture();f.refresh.mockImplementation(async()=> '比例：100%。');
 await f.coordinator.tick();expect(f.publisher.messages).toEqual([]);expect(f.store.outbox('pending')).toHaveLength(1);
});
it.each(['text','revision','threadId','runId'] as const)('rejects a corrupted %s receipt',async(field)=>{
 const f=fixture(),row=f.store.outbox('pending')[0],receipt=row.hostResultTexts![0];
 if(field==='revision')receipt.revision++;else receipt[field]+='changed';f.store.saveOutbox(row);
 await f.coordinator.tick();expect(f.publisher.messages).toEqual([]);expect(f.store.outbox('failed')[0].reason).toBe('REPLY_LINK_INVALID');
});
it('rejects a self-consistent rewritten receipt that differs from its persisted tool result',async()=>{
 const f=fixture(),row=f.store.outbox('pending')[0],receipt=row.hostResultTexts![0];
 receipt.text='比例：100%。';receipt.sha256=createHash('sha256').update(receipt.text).digest('hex');f.store.saveOutbox(row);
 await f.coordinator.tick();expect(f.publisher.messages).toEqual([]);expect(f.store.outboxById(f.id)?.reason).toBe('REPLY_LINK_INVALID');
});
it('rejects receipts when the originating worker result is unavailable',async()=>{
 const f=fixture();f.store.db.prepare('DELETE FROM results').run();
 await f.coordinator.tick();expect(f.publisher.messages).toEqual([]);expect(f.store.outboxById(f.id)?.reason).toBe('REPLY_LINK_INVALID');
});
it('retains the original template across deferred send retries',async()=>{
 const f=fixture(),send=f.publisher.send.bind(f.publisher);let calls=0;
 f.publisher.send=async(message,key)=>++calls===1?{status:'deferred',reason:'busy'}:send(message,key);
 await f.coordinator.tick();const row=f.store.outbox('pending')[0];expect(row.message.text).toContain(f.text);row.dueAt=0;f.store.saveOutbox(row);
 await f.coordinator.tick();expect(f.publisher.messages[0].message.text).toBe('阿明，以下是结果。\n'+f.text);
});
it('strips model-supplied receipts but retains host receipts for persisted reports',()=>{
 const f=fixture(),report={threadId:f.receipt.threadId,runId:'run',coveredInputSeq:1,basedOnRevision:1,status:'ready',shortAnswer:f.reference,hostResultTexts:[f.receipt]};
 expect(parseReport(JSON.stringify(report))).not.toHaveProperty('hostResultTexts');
 expect(reportSchema.parse(report).hostResultTexts).toEqual([f.receipt]);
});
it('keeps captured text reproducible when an explicitly requested resend follows an uncertain send',async()=>{
 const f=fixture();await f.coordinator.tick();
 const original=f.store.outbox('sent')[0];original.status='unknown';original.messageDelivery={status:'unknown'};f.store.saveOutbox(original);
 const delivery=new DeliveryService(f.store,new ScheduledTaskService(f.store.db),'/tmp/no-files-needed');
 const id=await delivery.resend({kind:'admin',id:'test-admin'},{outboxId:f.id,key:'explicit-resend',confirmedUnknown:true});
 const queued=f.store.outboxById(id)!;expect(queued.message.text).toContain(f.reference);expect(queued.hostResultTexts).toEqual([f.receipt]);
 await f.coordinator.tick();expect(f.publisher.messages.at(-1)!.message.text).toBe('阿明，以下是结果。\n'+f.text);
 expect(f.store.outboxById(id)?.status).toBe('sent');
});
