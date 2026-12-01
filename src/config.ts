import {privateFileContract,type PrivateFileContract} from './platform/private-files.js';
import {privateChatSettings,type PrivateChatSettings} from './private-chat.js';
import {workerInputScheduling,type WorkerInputScheduling} from './worker-input-scheduling.js';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { parseEnv } from 'node:util';
import { createHash } from 'node:crypto';
import type { ModelSelection } from './types.js';
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai';
import { validateCapabilities, type SkillSpec, type McpServerSpec } from './capabilities.js';
import { validateBusinessSettings, validateToolPermissions, DEFAULT_BUSINESS_SETTINGS, type BusinessSettings, type ToolPermissions } from './business-config.js';
import { validateMemoryFieldDefinitions, CORE_MEMORY_FIELDS, type MemoryFieldDefinition } from './memory/types.js';
import { validateBrowserConfig, type BrowserConfig } from './tools/public-browser.js';
import type { ScheduleOptions } from './scheduled-tasks/types.js';
import { validateExecutionConfig, type ExecutionConfig } from './tools/execution.js';
import { resolveRouterCompactionSettings, type RouterCompactionSettings } from './runtime/router-compaction-policy.js';

export interface SharedMemoryConfig {
  fields?:MemoryFieldDefinition[];
  enabled:boolean;
  provider:'openviking';
  baseUrl:string;
  namespace:string;
  rootKeyEnv:string;
  timeoutMs:number;
  recallBytes:number;
  /** New ingestion starts at enablement; historical samples are imported explicitly. */
  ingestBatchSize:number;
  /** Maximum coalescing wait from the oldest accepted source; 0 disables waiting. */
  ingestBatchWindowMs?:number;
}

export interface Config {
  scheduledTasks?:Omit<ScheduleOptions,'now'|'allowedRoomIds'> & {enabled:boolean;scanIntervalMs?:number;concurrency?:number};
  attachments?:{retentionDays:number;maxStorageBytes:number;minFreeDiskBytes:number};
  root: string;
  stateDir: string;
  router: ModelSelection;
  worker: ModelSelection;
  baseUrl: string;
  apiKey: string;
  routerApiKey: string;
  workerApiKey: string;
  providers?:Record<string,PiAiProviderProfile>;
  botCallNames:string[];
  execution?:ExecutionConfig;
  permissions?:ToolPermissions;
  memory?:SharedMemoryConfig;
  memoryApiKey?:string;
  concurrency: number;
  workerTimeoutMs: number;
  workerInputScheduling?:WorkerInputScheduling;
  routerTimeoutMs: number;
  routerTurnTimeoutMs?:number;
  routerQueueTimeoutMs?:number;
  routerCompaction?:RouterCompactionSettings;
  routerContextChars: number;
  routerSessionMaxBytes:number;
  persistentRouter?:boolean;
  maxWorkerSteps: number;
  recentMessageLimit: number;
  threadCardLimit: number;
  threadIdleTtlMs: number;
  routerBatchWindowMs: number;
  routerBatchSize: number;
  business?: BusinessSettings;
  skills: SkillSpec[];
  mcpServers: McpServerSpec[];
  python: string;
  browser?: BrowserConfig;
  qq: { enabled: boolean; selfId: string; accessToken: string; allowedGroupIds: string[]; host: string; port: number; imageCacheRoot?:string; privateChat?:PrivateChatSettings; privateFiles?:PrivateFileContract };
}
export function validateBusinessReferences(config:Pick<Config,'business'|'skills'|'mcpServers'|'memory'>):void {
  for(const profile of Object.values(config.business?.profiles??{})){
    for(const id of profile.skillIds)if(!config.skills.some(s=>s.id===id))throw new Error('Unregistered skill: '+id);
    for(const id of profile.mcpIds)if(!config.mcpServers.some(e=>e.id===id&&e.enabled!==false))throw new Error('Unavailable MCP server: '+id);
    const fields=[...CORE_MEMORY_FIELDS,...(config.memory?.fields??[])];
    for(const key of profile.memoryFields??[])if(!fields.some(field=>field.key===key))throw new Error('Unregistered member field: '+key);
  }
}
function resolveMcpEnvironment(servers:McpServerSpec[],env:NodeJS.ProcessEnv):McpServerSpec[] {
  return servers.map(server=>{
    if(server.enabled===false)return {...server};
    const values={...server.env};
    for(const [key,reference] of Object.entries(server.envFrom??{})) {
      if(env[reference]===undefined)throw new Error('Missing MCP environment reference for '+server.id+': '+key);
      values[key]=env[reference]!;
    }
    return {...server,env:values};
  });
}
function readSettings(root:string) {
  const envFile=join(root,'.env'),configFile=join(root,'config.local.json');
  const envText=existsSync(envFile)?readFileSync(envFile,'utf8'):'';
  const configText=existsSync(configFile)?readFileSync(configFile,'utf8'):'';
  // The local admin writes .env; its explicit values must replace older inherited values.
  return {env:{...process.env,...parseEnv(envText)},disk:configText?JSON.parse(configText):{},revision:createHash('sha256').update(envText).update('\0').update(configText).digest('hex')};
}
function modelDefaults(role:'router'|'worker',selection:Partial<ModelSelection>={}):ModelSelection {
  return {provider:'boe-'+role,model:'YOUR_MODEL_ID',reasoningEffort:role==='router'?'low':'high',maxTokens:role==='router'?1200:16000,...selection};
}
function roleCredential(config:Pick<Config,'router'|'worker'|'providers'|'apiKey'>,role:'router'|'worker',env:NodeJS.ProcessEnv):string {
  const selection=config[role];
  const ref=selection.apiKeyEnv??config.providers?.[selection.provider]?.apiKeyEnv??(selection.provider==='boe-openai'?'OPENAI_API_KEY':role.toUpperCase()+'_API_KEY');
  return env[ref]??(selection.provider==='boe-openai'&&ref==='OPENAI_API_KEY'?config.apiKey:'');
}
function validateModels(config:Pick<Config,'router'|'worker'>) {
  for(const role of ['router','worker'] as const){
    const selection=config[role];
    for(const key of ['provider','model'] as const)if(typeof selection[key]!=='string'||!selection[key].trim())throw new Error(`Invalid ${role} ${key}`);
    if(selection.apiKeyEnv!==undefined&&!/^[A-Za-z_][A-Za-z0-9_]*$/.test(selection.apiKeyEnv))throw new Error(`Invalid ${role} API key environment reference`);
    if(selection.baseUrl!==undefined){const url=new URL(selection.baseUrl);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw new Error(`Invalid ${role} API base URL`);}
  }
}
/** Hash only: callers never receive private file contents. */
export function agentSettingsRevision(root:string):string{return readSettings(root).revision;}
/** Agent, business and capability configuration reloads for new calls; transport and storage stay fixed. */
export function reloadAgentConfig(initial:Config):{config:Config;revision:string} {
  const {disk,env,revision}=readSettings(initial.root);
  rejectLegacyCapabilities(disk);
  const localPath=(value:string)=>value.startsWith('~/')?join(homedir(),value.slice(2)):resolve(initial.root,value);
  const config:Config={...initial,
    router:modelDefaults('router',disk.router??initial.router),worker:modelDefaults('worker',disk.worker??initial.worker),
    providers:disk.providers??initial.providers,
    routerCompaction:resolveRouterCompactionSettings(disk.routerCompaction===undefined?initial.routerCompaction:disk.routerCompaction),
    business:disk.business??initial.business,
    skills:disk.skills===undefined?initial.skills:disk.skills.map((s:SkillSpec)=>({...s,path:localPath(s.path)})),
    mcpServers:disk.mcpServers??initial.mcpServers,
    execution:disk.execution??initial.execution,
    permissions:disk.permissions??initial.permissions,
    memory:initial.memory?{...initial.memory,fields:disk.memory?.fields??initial.memory.fields}:undefined,
    baseUrl:env.OPENAI_BASE_URL??disk.baseUrl??initial.baseUrl,apiKey:env.OPENAI_API_KEY??initial.apiKey,
  };
  config.mcpServers=resolveMcpEnvironment(config.mcpServers,env);
  config.routerApiKey=roleCredential(config,'router',env);config.workerApiKey=roleCredential(config,'worker',env);
  validateBusinessSettings(config.business??DEFAULT_BUSINESS_SETTINGS);validateToolPermissions(config.permissions);
  validateCapabilities(config.skills,config.mcpServers,config.execution);validateMemoryFieldDefinitions(config.memory?.fields??[]);
  validateBusinessReferences(config);validateModels(config);return {config,revision};
}
export function loadConfig(root = process.cwd(), overrides: Partial<Config> = {}): Config {
  root = resolve(root);
  const localPath=(value:string)=>value.startsWith('~/')?join(homedir(),value.slice(2)):resolve(root,value);
  const {env,disk}=readSettings(root);
  rejectLegacyCapabilities(disk);rejectLegacyCapabilities(overrides);
  const config: Config = {
    root, stateDir: localPath(disk.stateDir ?? '.runtime'),
    router: modelDefaults('router',disk.router),
    worker: modelDefaults('worker',disk.worker),
    baseUrl: env.OPENAI_BASE_URL ?? disk.baseUrl ?? 'https://api.openai.com/v1',
    apiKey: env.OPENAI_API_KEY ?? '',
    routerApiKey:'',workerApiKey:'',
    providers: disk.providers,
    botCallNames: disk.botCallNames ?? ['机器人'],
    execution: disk.execution,
    permissions: disk.permissions,
    scheduledTasks:{enabled:false,defaultTimezone:'Asia/Shanghai',minIntervalMs:3_600_000,scanIntervalMs:1000,concurrency:1,
      maxPerOwner:20,maxPerRoom:100,maxSchedules:1000,failureThreshold:3,catchUpWindowMs:86_400_000,timeoutMs:3_600_000,
      commandTtlMs:300_000,roleMaxAgeMs:300_000,...disk.scheduledTasks},
    memory: {
      enabled:false,provider:'openviking',baseUrl:'http://127.0.0.1:1933',namespace:'brain-of-exile-2',
      rootKeyEnv:'OPENVIKING_ROOT_API_KEY',timeoutMs:15_000,recallBytes:6000,ingestBatchSize:32,ingestBatchWindowMs:300_000,
      ...disk.memory,
    },
    attachments:{retentionDays:7,maxStorageBytes:10*1024**3,minFreeDiskBytes:512*1024**2,...disk.attachments},
    concurrency: disk.concurrency ?? 5,
    workerTimeoutMs: disk.workerTimeoutMs ?? 3_600_000,
    workerInputScheduling:workerInputScheduling(disk.workerInputScheduling),
    routerTimeoutMs: disk.routerTimeoutMs ?? 30_000,
    routerTurnTimeoutMs: disk.routerTurnTimeoutMs ?? 120_000,
    routerQueueTimeoutMs: disk.routerQueueTimeoutMs ?? 180_000,
    routerCompaction:resolveRouterCompactionSettings(disk.routerCompaction),
    routerContextChars: disk.routerContextChars ?? 48_000,
    routerSessionMaxBytes: disk.routerSessionMaxBytes ?? 4_000_000,
    persistentRouter: disk.persistentRouter ?? false,
    maxWorkerSteps: disk.maxWorkerSteps ?? 96,
    recentMessageLimit: disk.recentMessageLimit ?? 16,
    threadCardLimit: disk.threadCardLimit ?? 12,
    threadIdleTtlMs: disk.threadIdleTtlMs ?? 6 * 60 * 60 * 1000,
    routerBatchWindowMs: disk.routerBatchWindowMs ?? 150,
    routerBatchSize: disk.routerBatchSize ?? 8,
    business: disk.business ?? structuredClone(DEFAULT_BUSINESS_SETTINGS),
    skills: (disk.skills??[]).map((skill:SkillSpec)=>({...skill,path:localPath(skill.path)})),
    mcpServers: disk.mcpServers ?? [],
    python: disk.python ?? 'python3',
    browser: disk.browser,
    qq: { privateFiles:privateFileContract(disk.qq?.privateFiles),privateChat:privateChatSettings(disk.qq?.privateChat), enabled: disk.qq?.enabled ?? false, selfId: env.QQ_SELF_ID ?? disk.qq?.selfId ?? '',
      accessToken: env.ONEBOT_ACCESS_TOKEN ?? '', allowedGroupIds: disk.qq?.allowedGroupIds ?? [],
      imageCacheRoot:(env.QQ_IMAGE_CACHE_ROOT||disk.qq?.imageCacheRoot)?localPath(env.QQ_IMAGE_CACHE_ROOT||disk.qq.imageCacheRoot):undefined,
      host: '127.0.0.1', port: disk.qq?.port ?? 8083 },
    ...overrides,
  };
  config.mcpServers=resolveMcpEnvironment(config.mcpServers,env);
  config.qq={...config.qq,privateChat:privateChatSettings(config.qq.privateChat),privateFiles:privateFileContract(config.qq.privateFiles)};
  if(config.attachments){
    const a=config.attachments;
    if(!Number.isSafeInteger(a.retentionDays)||a.retentionDays<1||a.retentionDays>3650||!Number.isSafeInteger(a.maxStorageBytes)||a.maxStorageBytes<20*1024**2||!Number.isSafeInteger(a.minFreeDiskBytes)||a.minFreeDiskBytes<0)throw new Error('Invalid attachments configuration');
  }
  config.routerApiKey=overrides.routerApiKey??roleCredential(config,'router',env);
  if(config.scheduledTasks){
    const tasks=config.scheduledTasks;
    if(typeof tasks.enabled!=='boolean')throw new Error('Invalid scheduledTasks.enabled');
    for(const key of ['minIntervalMs','scanIntervalMs','concurrency','maxPerOwner','maxPerRoom','maxSchedules','failureThreshold','catchUpWindowMs','timeoutMs','commandTtlMs','roleMaxAgeMs'] as const)
      if(tasks[key]!==undefined&&(!Number.isSafeInteger(tasks[key])||tasks[key]!<1))throw new Error('Invalid scheduledTasks.'+key);
    if((tasks.minIntervalMs??3_600_000)<3_600_000)throw new Error('Periodic tasks require at least one hour between executions');
    if((tasks.roleMaxAgeMs??300_000)>300_000)throw new Error('Task role verification must expire within five minutes');
    try{new Intl.DateTimeFormat('en',{timeZone:tasks.defaultTimezone??'Asia/Shanghai'});}catch{throw new Error('Invalid scheduledTasks.defaultTimezone');}
  }
  config.workerApiKey=overrides.workerApiKey??roleCredential(config,'worker',env);
  if(config.memory){
    const memory=config.memory;
    if(memory.provider!=='openviking'||typeof memory.enabled!=='boolean'||!memory.namespace||memory.namespace.length>120)
      throw new Error('Invalid shared memory configuration');
    if(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(memory.rootKeyEnv))throw new Error('Invalid memory key environment reference');
    const url=new URL(memory.baseUrl);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw new Error('Invalid memory endpoint');
    for(const key of ['timeoutMs','recallBytes','ingestBatchSize'] as const)
      if(!Number.isSafeInteger(memory[key])||memory[key]<1)throw new Error('Invalid memory '+key);
    if(memory.ingestBatchSize>100||memory.recallBytes<4||memory.recallBytes>32_000||memory.timeoutMs>120_000)throw new Error('Shared memory bounds exceeded');
    if(memory.ingestBatchWindowMs!==undefined&&(!Number.isSafeInteger(memory.ingestBatchWindowMs)||memory.ingestBatchWindowMs<0||memory.ingestBatchWindowMs>3_600_000))
      throw new Error('Invalid memory ingestBatchWindowMs');
    config.memoryApiKey=overrides.memoryApiKey??env[memory.rootKeyEnv]??'';
    if(memory.enabled&&!config.memoryApiKey)throw new Error('OpenViking root API key is not configured');
  }
  validateBusinessSettings(config.business??DEFAULT_BUSINESS_SETTINGS);validateToolPermissions(config.permissions);
  validateCapabilities(config.skills,config.mcpServers,config.execution);
  validateMemoryFieldDefinitions(config.memory?.fields??[]);
  validateBusinessReferences(config);validateModels(config);
  config.routerCompaction=resolveRouterCompactionSettings(config.routerCompaction);
  for(const key of ['routerTurnTimeoutMs','routerQueueTimeoutMs'] as const)if(!Number.isSafeInteger(config[key])||config[key]!<=0)throw new Error(`Invalid ${key}`);
  if(typeof config.persistentRouter!=='boolean')throw new Error('Invalid persistentRouter');
  if(!Array.isArray(config.botCallNames)||config.botCallNames.length>32||config.botCallNames.some(name=>typeof name!=='string'||!name.trim()||name!==name.trim()||name.length>80))throw new Error('Invalid botCallNames');
  for (const key of ['concurrency','workerTimeoutMs','routerTimeoutMs','routerContextChars','routerSessionMaxBytes','maxWorkerSteps','recentMessageLimit','threadCardLimit','threadIdleTtlMs','routerBatchSize'] as const) {
    if (!Number.isInteger(config[key]) || config[key] <= 0) throw new Error(`Invalid positive integer: ${key}`);
  }
  config.workerInputScheduling=workerInputScheduling(config.workerInputScheduling);
  if(!Number.isInteger(config.routerBatchWindowMs)||config.routerBatchWindowMs<0)throw new Error('Invalid batch window');
  if(config.routerBatchSize>20)throw new Error('routerBatchSize must be at most 20');
  validateExecutionConfig(config.execution);
  if(config.browser)validateBrowserConfig(config.browser);
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  return config;
}
/** Old runtime modules must be migrated explicitly; never silently discard their behavior. */
export function rejectLegacyCapabilities(value:Record<string,unknown>):void {
  for(const key of ['extensions','plugins'])if(Object.hasOwn(value,key))throw new Error(`Unsupported legacy ${key}; run the skills/MCP configuration migration before starting`);
}
export function safeConfig(config: Config) {
  const {apiKey,routerApiKey,workerApiKey,memoryApiKey,qq,browser,providers,mcpServers,execution,...rest}=config;
  return {...rest,memoryApiKeyConfigured:!!memoryApiKey,
    mcpServers:mcpServers.map(s=>({id:s.id,description:s.description,version:s.version,enabled:s.enabled!==false,command:s.command,codeRoots:s.codeRoots,allowedTools:s.allowedTools,envKeys:Object.keys(s.env??{}),envFromKeys:Object.keys(s.envFrom??{})})),
    execution:execution?{...execution,env:undefined,envKeys:Object.keys(execution.env??{})}:undefined,
    browser:browser?{command:browser.command,args:browser.args,networkIsolation:browser.networkIsolation??'managed',dns:browser.dns??{mode:'system'},envKeys:Object.keys(browser.env??{})}:undefined,
    apiKeyConfigured:!!apiKey,routerApiKeyConfigured:!!routerApiKey,workerApiKeyConfigured:!!workerApiKey,
    providers:Object.fromEntries(Object.entries(providers??{}).map(([name,p])=>[name,{api:p.api,baseURL:p.baseURL,models:p.models?.map(m=>m.id),apiKeyEnv:p.apiKeyEnv}])),
    qq:{...qq,accessToken:qq.accessToken?'[configured]':''}};
}
