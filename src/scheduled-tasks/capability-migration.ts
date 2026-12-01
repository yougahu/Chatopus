import type { ScheduledTaskService } from './service.js';
import type { Schedule } from './types.js';

export interface CapabilityMigration { id:string; expectedVersion:number; requiredCapabilityIds:string[] }
/** Prepare a reviewable mapping without editing stored run snapshots or task identity. */
export function planCapabilityMigration(schedules:Schedule[], mapping:Record<string,string[]>, available:ReadonlySet<string>):CapabilityMigration[] {
  return schedules.filter(s=>s.executionKind==='worker'&&!s.archivedAt&&['active','paused','blocked'].includes(s.status)).map(schedule=>{
    const required = [...new Set((schedule.requiredCapabilityIds??[]).flatMap(id=>{
      if (/^(skill|mcp):/.test(id)) return [id];
      if (!Object.hasOwn(mapping,id)) throw new Error('Unmapped scheduled capability: '+id);
      return mapping[id];
    }))];
    for(const id of required)if(!/^(skill|mcp):[a-z][a-z0-9-]{0,79}$/.test(id)||!available.has(id))throw new Error('Unavailable scheduled replacement: '+id);
    return {id:schedule.id,expectedVersion:schedule.version,requiredCapabilityIds:required};
  });
}
/** Call with intake/scheduler stopped and active runs drained. Service update cancels queued occurrences. */
export function applyCapabilityMigration(service:ScheduledTaskService, plan:CapabilityMigration[], migrationId:string):Schedule[] {
  if(!/^[a-zA-Z0-9._-]{1,100}$/.test(migrationId))throw new Error('Invalid migration ID');
  return service.transaction(()=>{
    const ids=new Set(plan.map(item=>item.id));
    if(service.activeRuns().some(run=>ids.has(run.scheduleId)&&run.status==='running'))throw new Error('Drain running scheduled tasks before migration');
    return plan.map(item=>service.update({kind:'admin',id:'capability-migration'},item.id,item.expectedVersion,
      {requiredCapabilityIds:item.requiredCapabilityIds},`${migrationId}:${item.id}`));
  });
}
