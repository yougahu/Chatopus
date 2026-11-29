import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {Store} from '../src/store.js';
import {ScheduledTaskService} from '../src/scheduled-tasks/service.js';

const directories:string[]=[];
const stores:Store[]=[];
afterEach(()=>{
  for(const store of stores.splice(0))store.close();
  for(const directory of directories.splice(0))rmSync(directory,{recursive:true,force:true});
});
const pollingQueries=[
  ['messages_status',"SELECT data FROM messages WHERE status='pending' ORDER BY rowid"],
  ['results_status_due',"SELECT data FROM results WHERE status='pending' ORDER BY due"],
  ['outbox_status_due',"SELECT data FROM outbox WHERE status='pending' ORDER BY due"],
  ['outbox_schedule_run',"SELECT data FROM outbox WHERE json_extract(data,'$.scheduleRunId')='run' ORDER BY due"],
  ['outbox_resend_of',"SELECT data FROM outbox WHERE json_extract(data,'$.resendOf')='original' ORDER BY due"],
  ['outbox_thread_due',"SELECT data FROM outbox WHERE json_extract(data,'$.threadId')='thread' ORDER BY due"],
  ['outbox_resend_request',"SELECT data FROM outbox WHERE room='room' AND json_extract(data,'$.resendRequestKey')='request' ORDER BY due"],
  ['outbox_room_due',"SELECT data FROM outbox WHERE room='room' ORDER BY due"],
] as const;

function expectIndexedPolling(store:Store){
  for(const [index,sql] of pollingQueries){
    const plan=store.db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>String(row.detail)).join('\n');
    expect(plan).toContain('USING INDEX '+index);
    expect(plan).not.toMatch(/SCAN |USE TEMP B-TREE/);
  }
}

it('creates usable polling indexes on the first deployment',()=>{
  const directory=mkdtempSync(join(tmpdir(),'chatopus-polling-'));directories.push(directory);
  const store=new Store(join(directory,'state.sqlite'));stores.push(store);
  expectIndexedPolling(store);
  expect(store.pendingMessages()).toEqual([]);
  expect(store.outbox()).toEqual([]);
});

it('adds missing polling indexes to an existing schema without changing delivery facts',()=>{
  const directory=mkdtempSync(join(tmpdir(),'chatopus-polling-upgrade-'));directories.push(directory);
  const path=join(directory,'state.sqlite'),original=new Store(path);
  let before:ReturnType<Store['outbox']>;
  try{
    new ScheduledTaskService(original.db);
    original.enqueue({roomId:'replay:room',text:'Existing result'},{id:'original',scheduleRunId:'run',status:'unknown'});
    original.enqueue({roomId:'replay:room',text:'Replacement result'},{id:'replacement',resendOf:'original',status:'sent'});
    before=original.outbox();
    for(const [index] of pollingQueries)original.db.exec('DROP INDEX '+index);
    expect(original.db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
  }finally{original.close();}
  // Reopen twice: upgrades and ordinary restarts use the same idempotent path.
  for(let attempt=0;attempt<2;attempt++){
    const reopened=new Store(path);
    try{
      expectIndexedPolling(reopened);
      expect(reopened.outbox()).toEqual(before!);
      expect(reopened.outboxForScheduleRun('run')).toEqual([before![0]]);
      expect(reopened.outboxReplacements('original')).toEqual([before![1]]);
      expect(reopened.db.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
    }finally{reopened.close();}
  }
});
