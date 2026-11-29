import type {DatabaseSync} from 'node:sqlite';
import {scheduledDeliveryOutstanding} from '../delivery-resolution.js';
import {roomMemoryAtomic} from '../room-memory-store.js';
import type {ScheduleRun} from './types.js';

const decode=<T>(row:Record<string,unknown>):T=>JSON.parse(String(row.data));

/** Derived candidates only; raw run and delivery facts remain authoritative.
 * SQL triggers capture writes from older binaries and other connections too. */
export class RunActivityIndex {
  constructor(private readonly db:DatabaseSync){
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_run_activity(run_id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS schedule_run_activity_plan ON schedule_run_activity(schedule_id);
      CREATE TABLE IF NOT EXISTS schedule_run_dirty(run_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS schedule_activity_schema(id INTEGER PRIMARY KEY CHECK(id=1),outbox INTEGER NOT NULL);
      CREATE TRIGGER IF NOT EXISTS schedule_activity_insert AFTER INSERT ON schedule_runs BEGIN
        INSERT INTO schedule_run_dirty VALUES(NEW.id) ON CONFLICT DO NOTHING; END;
      CREATE TRIGGER IF NOT EXISTS schedule_activity_update AFTER UPDATE ON schedule_runs BEGIN
        INSERT INTO schedule_run_dirty VALUES(OLD.id) ON CONFLICT DO NOTHING;
        INSERT INTO schedule_run_dirty VALUES(NEW.id) ON CONFLICT DO NOTHING; END;
      CREATE TRIGGER IF NOT EXISTS schedule_activity_delete AFTER DELETE ON schedule_runs BEGIN
        INSERT INTO schedule_run_dirty VALUES(OLD.id) ON CONFLICT DO NOTHING; END;
    `);
    roomMemoryAtomic(db,()=>{
      if(db.prepare('INSERT OR IGNORE INTO schedule_activity_schema VALUES(1,0)').run().changes)
        db.exec('INSERT OR IGNORE INTO schedule_run_dirty SELECT id FROM schedule_runs');
    });
    this.enableOutbox();
  }
  private enableOutbox(){
    if(this.db.prepare('SELECT outbox FROM schedule_activity_schema WHERE id=1').get()?.outbox===1)return true;
    if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").get())return false;
    roomMemoryAtomic(this.db,()=>{
      for(const [event,aliases] of [['INSERT',['NEW']],['UPDATE',['OLD','NEW']],['DELETE',['OLD']]] as const){
        const changes=aliases.map(alias=>`
          INSERT INTO schedule_run_dirty SELECT json_extract(${alias}.data,'$.scheduleRunId')
            WHERE json_extract(${alias}.data,'$.scheduleRunId') IS NOT NULL ON CONFLICT DO NOTHING;
          INSERT INTO schedule_run_dirty SELECT json_extract(data,'$.scheduleRunId') FROM outbox
            WHERE id=json_extract(${alias}.data,'$.resendOf') AND json_extract(data,'$.scheduleRunId') IS NOT NULL ON CONFLICT DO NOTHING;
        `).join('\n');
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS schedule_activity_outbox_${event.toLowerCase()} AFTER ${event} ON outbox BEGIN ${changes} END;`);
      }
      if(this.db.prepare('UPDATE schedule_activity_schema SET outbox=1 WHERE id=1 AND outbox=0').run().changes)
        this.db.exec('INSERT OR IGNORE INTO schedule_run_dirty SELECT id FROM schedule_runs');
    });
    return true;
  }
  deliveryOutstanding(runId:string):boolean|undefined {
    if(!this.enableOutbox())return;
    return scheduledDeliveryOutstanding(this.db,runId);
  }
  isOutstanding(run:ScheduleRun){
    return ['queued','running'].includes(run.status)||(this.deliveryOutstanding(run.id)??['pending','sending','unknown','deferred'].includes(run.deliveryStatus??''));
  }
  sync(){
    this.enableOutbox();
    while(this.db.prepare('SELECT 1 FROM schedule_run_dirty LIMIT 1').get())roomMemoryAtomic(this.db,()=>{
      this.db.exec('UPDATE schedule_activity_schema SET outbox=outbox WHERE id=1');
      for(const dirty of this.db.prepare('SELECT run_id FROM schedule_run_dirty ORDER BY rowid LIMIT 256').all()){
        const id=String(dirty.run_id),row=this.db.prepare('SELECT data FROM schedule_runs WHERE id=?').get(id);
        const run=row?decode<ScheduleRun>(row):undefined;
        if(run&&this.isOutstanding(run))this.db.prepare('INSERT INTO schedule_run_activity VALUES(?,?) ON CONFLICT(run_id) DO UPDATE SET schedule_id=excluded.schedule_id').run(id,run.scheduleId);
        else this.db.prepare('DELETE FROM schedule_run_activity WHERE run_id=?').run(id);
        this.db.prepare('DELETE FROM schedule_run_dirty WHERE run_id=?').run(id);
      }
    });
  }
  runs(scheduleId?:string):ScheduleRun[]{
    this.sync();
    const where=scheduleId===undefined?'':'WHERE a.schedule_id=?';
    // Pin the small candidate set as the outer loop; ORDER BY rowid must not
    // persuade SQLite to scan all historical runs and probe this index.
    return this.db.prepare(`SELECT r.data FROM schedule_run_activity a CROSS JOIN schedule_runs r ON r.id=a.run_id ${where} ORDER BY r.rowid`).all(...(scheduleId===undefined?[]:[scheduleId])).map(row=>decode<ScheduleRun>(row));
  }
}
