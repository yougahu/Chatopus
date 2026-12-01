import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, reloadAgentConfig, safeConfig } from '../src/config.js';
import { DEFAULT_BUSINESS_SETTINGS, resolveBusinessProfile } from '../src/business-config.js';
import { ScheduledTaskService } from '../src/scheduled-tasks/service.js';
import { planCapabilityMigration, applyCapabilityMigration } from '../src/scheduled-tasks/capability-migration.js';
// @ts-expect-error Standalone operator CLI intentionally has no TypeScript runtime dependency.
import { migrateCapabilities } from '../scripts/migrate-capabilities.mjs';
const directories:string[]=[];
afterEach(()=>{for(const p of directories.splice(0))rmSync(p,{recursive:true,force:true});});
function root(){const p=mkdtempSync(join(tmpdir(),'capability-migration-'));directories.push(p);return p;}
it('requires explicit mappings and preserves unrelated private configuration',()=>{
 const input={stateDir:'unchanged',skills:[{id:'reader',path:'./reader'}],extensions:[{id:'legacy',module:'old.mjs'}],plugins:[],business:structuredClone(DEFAULT_BUSINESS_SETTINGS)};
 (input.business.profiles.default as any).extensionIds=['legacy'];delete (input.business.profiles.default as any).mcpIds;
 expect(()=>migrateCapabilities(input)).toThrow('Explicit replacement');
 const mapped=migrateCapabilities(input,{extensions:{legacy:{skillIds:['reader'],mcpIds:['store']}},mcpServers:[{id:'store',command:'node'}]});
 expect(mapped.config).toMatchObject({stateDir:'unchanged',business:{profiles:{default:{skillIds:['reader'],mcpIds:['store']}}}});
 expect(mapped.config).not.toHaveProperty('extensions');expect(mapped.config).not.toHaveProperty('plugins');
 expect(input.extensions).toHaveLength(1);expect(()=>migrateCapabilities({...input,plugins:[{module:'unknown'}]})).toThrow('manual replacement');
});
it('rejects legacy live configurations and resolves MCP environment from deployment env without exposing it',()=>{
 const dir=root(),file=join(dir,'config.local.json');writeFileSync(file,JSON.stringify({extensions:[]}));expect(()=>loadConfig(dir)).toThrow('legacy');
 writeFileSync(file,JSON.stringify({mcpServers:[{id:'store',command:'node',envFrom:{TOKEN:'PRIVATE_STORE_TOKEN'}}]}));writeFileSync(join(dir,'.env'),'PRIVATE_STORE_TOKEN=secret-in-env\n');
 const config=loadConfig(dir);expect(config.mcpServers[0].env?.TOKEN).toBe('secret-in-env');expect(JSON.stringify(safeConfig(config))).not.toContain('secret-in-env');
 writeFileSync(join(dir,'.env'),'PRIVATE_STORE_TOKEN=new-secret\n');expect(reloadAgentConfig(config).config.mcpServers[0].env?.TOKEN).toBe('new-secret');
});
it('uses an explicitly selected system profile while ordinary room resolution remains unchanged',()=>{
 const business=structuredClone(DEFAULT_BUSINESS_SETTINGS);business.profiles.maintenance={...business.profiles.default,name:'Maintenance',execution:{enabled:false,backend:'macos-sandbox',network:'none'}};
 expect(resolveBusinessProfile({business},'room').id).toBe('default');expect(resolveBusinessProfile({business},'room','maintenance').id).toBe('maintenance');
 expect(()=>resolveBusinessProfile({business},'room','missing')).toThrow('unavailable');
});
it('migrates future schedule versions atomically while preserving original run snapshots and identity',()=>{
 const db=new DatabaseSync(':memory:');let now=10_000;const service=new ScheduledTaskService(db,{now:()=>now});const actor={kind:'admin' as const};
 try{
  const schedule=service.create(actor,{roomId:'room',title:'Report',executionKind:'worker',content:'Summarize notes',scheduleSpec:{kind:'interval',anchorAt:now+1000,intervalMs:3_600_000},timezone:'UTC',requiredCapabilityIds:['legacy'],recipientIds:['123']},'create');
  now+=1000;const run=service.dispatchDue(()=>({threadId:'old-thread'}))[0];
  const before=JSON.stringify(run.snapshot),plan=planCapabilityMigration([service.get(actor,schedule.id)],{legacy:['skill:reader','mcp:store']},new Set(['skill:reader','mcp:store']));
  const [next]=applyCapabilityMigration(service,plan,'v2');expect(next.id).toBe(schedule.id);expect(next.version).toBe(2);expect(next.timezone).toBe('UTC');expect(next.recipientIds).toEqual(['123']);
  expect(JSON.stringify(service.getRun(run.id)?.snapshot)).toBe(before);expect(service.getRun(run.id)?.status).toBe('cancelled');
  expect(applyCapabilityMigration(service,plan,'v2')[0].version).toBe(2);expect(service.dispatchDue(()=>({threadId:'duplicate'}))).toHaveLength(0);
  expect(()=>planCapabilityMigration([schedule],{},new Set())).toThrow('Unmapped');
 }finally{db.close();}
});

it('does not require credentials for disabled MCP services and rejects permissive profile mistakes',()=>{
 const dir=root();writeFileSync(join(dir,'config.local.json'),JSON.stringify({mcpServers:[{id:'disabled',enabled:false,command:'not-installed',envFrom:{TOKEN:'ABSENT_MCP_TOKEN'}}]}));
 expect(loadConfig(dir).mcpServers[0].enabled).toBe(false);
 for(const permissions of [{web:'false'},{unknown:false}])expect(()=>loadConfig(root(),{permissions} as any)).toThrow('permissions');
 const business=structuredClone(DEFAULT_BUSINESS_SETTINGS);(business.profiles.default as any).execution={enabled:false,backend:'macos-sandbox',network:'none',env:{TOKEN:'secret'}};
 expect(()=>loadConfig(root(),{business})).toThrow('credentials');
});
