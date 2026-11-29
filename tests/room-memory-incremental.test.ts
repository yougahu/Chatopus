import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {Store} from '../src/store.js';
import {RoomMemoryStore} from '../src/room-memory-store.js';
import type {GroupMessage} from '../src/types.js';
const cleanup:Array<()=>unknown>=[];afterEach(()=>{vi.restoreAllMocks();for(const fn of cleanup.splice(0).reverse())fn();});
const message=(id:string,text='HTTP cache report',roomId='room'):GroupMessage=>({id,messageId:id,roomId,platform:'replay',authorId:'owner',authorName:'Member',text,timestamp:1,mentions:[],attachments:[],isMentioned:false,isAdmin:false});
function file(){const dir=mkdtempSync(join(tmpdir(),'chatopus-index-'));cleanup.push(()=>rmSync(dir,{recursive:true,force:true}));return join(dir,'state.sqlite');}
function open(path=':memory:'){const store=new Store(path);cleanup.push(()=>store.close());return store;}
function insert(db:DatabaseSync,m:GroupMessage,received=1){db.prepare('INSERT INTO messages(id,room,at,data,received_at) VALUES(?,?,?,?,?)').run(m.id,m.roomId,m.timestamp,JSON.stringify(m),received);}

it('captures direct insert, correction, move, identity change and deletion across connections',()=>{
 const path=file(),store=open(path),writer=new DatabaseSync(path);cleanup.push(()=>writer.close());
 insert(writer,message('original'));expect(store.roomMemory.events('room')[0].text).toBe('HTTP cache report');
 const seq=store.roomMemory.latestSeq('room'),epoch=store.roomMemory.currentEpoch('room');
 writer.prepare('UPDATE messages SET data=? WHERE id=?').run(JSON.stringify(message('original','Corrected cache policy')),'original');
 expect(store.roomMemory.events('room')[0]).toMatchObject({seq,text:'Corrected cache policy'});expect(store.roomMemory.currentEpoch('room')).toBeGreaterThan(epoch);
 writer.prepare('UPDATE messages SET room=?,data=? WHERE id=?').run('other',JSON.stringify(message('original','Moved report','other')),'original');
 expect(store.roomMemory.events('room')).toEqual([]);expect(store.roomMemory.events('other')[0].text).toBe('Moved report');
 writer.prepare('UPDATE messages SET id=?,data=? WHERE id=?').run('renamed',JSON.stringify(message('renamed','Renamed report','other')),'original');
 expect(store.roomMemory.events('other').map(e=>e.sourceId)).toEqual(['renamed']);
 writer.prepare('DELETE FROM messages WHERE id=?').run('renamed');expect(store.roomMemory.events('other')).toEqual([]);
});

it('tracks direct reply status changes without treating unknown receipts as memories',()=>{
 const store=open(),db=store.db,row={id:'reply',status:'sent',dueAt:1,sentAt:10,message:{roomId:'room',text:'Confirmed response'}};
 db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?)').run(row.id,'room','sent',1,JSON.stringify(row));
 const first=store.roomMemory.events('room')[0];expect(first.reply?.text).toBe('Confirmed response');
 db.prepare('UPDATE outbox SET status=?,data=? WHERE id=?').run('unknown',JSON.stringify({...row,status:'unknown'}),row.id);
 expect(store.roomMemory.events('room')).toEqual([]);
 db.prepare('UPDATE outbox SET status=?,data=? WHERE id=?').run('sent',JSON.stringify(row),row.id);
 expect(store.roomMemory.events('room')[0].seq).toBe(first.seq);
});

it.each([1000,10000])('does not revisit %i indexed originals on an unchanged read',count=>{
 const store=open();store.transaction(()=>{for(let i=0;i<count;i++)store.ingest(message('history-'+i),i);});
 const read=vi.spyOn(store.roomMemory as any,'source'),prepare=vi.spyOn(store.db,'prepare');
 for(let i=0;i<3;i++)expect(store.roomMemory.latestSeq('room')).toBe(count);
 expect(read).not.toHaveBeenCalled();
 expect(prepare.mock.calls.some(([sql])=>sql.includes('NOT EXISTS'))).toBe(false);
 insert(store.db,message('new'),count+1);expect(store.roomMemory.latestSeq('room')).toBe(count+1);
 expect(read).toHaveBeenCalledTimes(1);expect(store.db.prepare('SELECT count(*) n FROM room_memory_dirty').get()?.n).toBe(0);
});

it('resumes an interrupted legacy backfill without renumbering committed sources',()=>{
 const path=file(),original=new Store(path);
 original.db.exec('DROP TRIGGER room_memory_messages_inserted; DELETE FROM room_memory_index_state');
 original.transaction(()=>{for(let i=0;i<600;i++)insert(original.db,message('m-'+String(i).padStart(4,'0')),i);});original.close();
 const db=new DatabaseSync(path);
 db.exec("CREATE TRIGGER interrupt_backfill BEFORE INSERT ON room_memory_events WHEN NEW.source_id='m-0300' BEGIN SELECT RAISE(ABORT,'interrupted migration'); END");
 try{
  expect(()=>new RoomMemoryStore(db)).toThrow('interrupted migration');
  expect(db.prepare('SELECT count(*) n FROM room_memory_events').get()?.n).toBe(256);
  expect(db.prepare('SELECT complete FROM room_memory_index_state').get()?.complete).toBe(0);
  expect(db.prepare('SELECT count(*) n FROM room_memory_backfill').get()?.n).toBe(344);
 }finally{db.exec('DROP TRIGGER interrupt_backfill');db.close();}
 const resumed=open(path),events=resumed.roomMemory.events('room',{inputBudgetBytes:1000000});
 expect(events).toHaveLength(600);expect(events[0]).toMatchObject({seq:1,sourceId:'m-0000'});expect(events[255]).toMatchObject({seq:256,sourceId:'m-0255'});
 expect(resumed.db.prepare('SELECT complete FROM room_memory_index_state').get()?.complete).toBe(1);
 const reopened=open(path);expect(reopened.roomMemory.events('room',{inputBudgetBytes:1000000})).toEqual(events);
 expect(reopened.db.prepare('SELECT count(*) n FROM room_memory_backfill').get()?.n).toBe(0);
});

it('repairs explicitly missing sources without resetting existing sequence identities',()=>{
 const store=open();store.ingest(message('existing'));const before=store.roomMemory.events('room')[0];
 store.db.exec('DROP TRIGGER room_memory_messages_inserted');insert(store.db,message('untracked'));
 store.roomMemory.repairMissingSources();
 expect(store.roomMemory.events('room').map(e=>e.sourceId)).toEqual(['existing','untracked']);
 expect(store.roomMemory.events('room')[0]).toEqual(before);
 store.roomMemory.repairMissingSources();expect(store.roomMemory.events('room')).toHaveLength(2);
});

it('coalesces repeated direct UPSERTs before synchronization without uniqueness failures',()=>{
 const store=open(),db=store.db,upsert=db.prepare('INSERT INTO messages(id,room,at,data,received_at) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
 for(const text of ['first','second','final'])upsert.run('changed','room',1,JSON.stringify(message('changed',text)),1);
 expect(store.roomMemory.events('room').map(e=>e.text)).toEqual(['final']);
 const replies=db.prepare('INSERT INTO outbox VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
 for(const text of ['first','final'])replies.run('reply','room','sent',1,JSON.stringify({id:'reply',status:'sent',sentAt:2,message:{roomId:'room',text}}));
 expect(store.roomMemory.events('room').at(-1)?.text).toBe('final');
});
