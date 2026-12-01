import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { McpServerSpec } from './capabilities.js';
import { ExecutionSession, type ExecutionConfig } from './tools/execution.js';
import { PrivateMcp } from './tools/mcp.js';

const exec = promisify(execFile);
/** Keep this aligned with the PATH in the documented macOS LaunchAgents. */
export const SERVICE_PATH = process.platform === 'darwin'
  ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  : process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';

export interface ExecutableProbe {
  available: boolean;
  path?: string;
  version?: string;
  error?: string;
}

/** A failed command's stderr may contain credentials; expose only its error code. */
function failureCode(error: unknown): string {
  const value = error as { code?: unknown; killed?: boolean };
  return value.killed ? 'TIMEOUT' : typeof value.code === 'string' || typeof value.code === 'number'
    ? String(value.code) : 'EXECUTION_FAILED';
}

async function executablePath(command: string, path: string): Promise<string | undefined> {
  const candidates = isAbsolute(command) || command.includes('/')
    ? [resolve(command)] : path.split(delimiter).filter(Boolean).map(directory => join(directory, command));
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* check the next PATH entry */ }
  }
  return undefined;
}

/** Resolve and actually execute the binary in the service's PATH, without a shell. */
export async function probeExecutable(command: string | undefined, path = SERVICE_PATH, environment:Record<string,string> = {}): Promise<ExecutableProbe> {
  if (!command) return { available: false, error: 'NOT_CONFIGURED' };
  path=environment.PATH??path;
  const file = await executablePath(command, path);
  if (!file) return { available: false, error: 'NOT_FOUND' };
  try {
    const { stdout, stderr } = await exec(file, ['--version'], {
      env: { ...process.env, ...environment, PATH: path }, timeout: 5000, maxBuffer: 16_384,
    });
    return { available: true, path: file, version: (stdout || stderr).split('\n')[0].slice(0, 160) };
  } catch (error) { return { available: false, path: file, error: failureCode(error) }; }
}

/** Exercise the two operations used by resource_files / resource_search on an isolated fixture. */
export async function probeRipgrep(path = SERVICE_PATH): Promise<ExecutableProbe & { files: boolean; search: boolean }> {
  const binary = await probeExecutable('rg', path);
  if (!binary.available || !binary.path) return { ...binary, files: false, search: false };
  const directory = await mkdtemp(join(tmpdir(), 'boe2-doctor-rg-'));
  const fixture = join(directory, 'source.txt');
  try {
    await writeFile(fixture, 'BOE2_DOCTOR_SEARCH_FIXTURE\n');
    const options = { env: { ...process.env, PATH: path }, timeout: 5000, maxBuffer: 16_384 };
    const files = await exec(binary.path, ['--files', directory], options);
    const search = await exec(binary.path, ['--fixed-strings', '--line-number', 'BOE2_DOCTOR_SEARCH_FIXTURE', directory], options);
    const foundFiles = files.stdout.split('\n').includes(fixture);
    const foundSearch = search.stdout.includes('1:BOE2_DOCTOR_SEARCH_FIXTURE');
    return { ...binary, available: foundFiles && foundSearch, files: foundFiles, search: foundSearch,
      ...(!foundFiles || !foundSearch ? { error: 'PROBE_MISMATCH' } : {}) };
  } catch (error) { return { ...binary, available: false, files: false, search: false, error: failureCode(error) }; }
  finally { await rm(directory, { recursive: true, force: true }); }
}

/** A real initialize/list/close exchange in a disposable workspace; never invoke business tools. */
export async function probeMcpServer(spec:McpServerSpec):Promise<{available:boolean;tools?:number;error?:string}> {
  const directory=await mkdtemp(join(tmpdir(),'chatopus-doctor-mcp-'));
  let server:PrivateMcp|undefined;
  try {
    // Operator diagnostics initialize configured services and list schemas only. No business tool is invoked.
    const context:Record<string,string>={run:directory,workspace:directory,threadId:'doctor',runId:'doctor',revision:'1',executionAuthority:'system',scheduleId:'doctor',scheduleRunId:'doctor'};
    const expand=(text:string)=>text.replace(/\{(run|workspace|threadId|runId|revision|executionAuthority|scheduleId|scheduleRunId)\}/g,(_,key)=>context[key]);
    const env:Record<string,string>={...spec.env};
    for(const [key,name] of Object.entries(spec.envFrom??{})) {
      if(env[key]===undefined&&process.env[name]===undefined)return {available:false,error:'MISSING_ENV_REFERENCE'};
      env[key]??=process.env[name]!;
    }
    server=new PrivateMcp({...spec,args:spec.args?.map(expand),env:Object.fromEntries(Object.entries(env).map(([k,v])=>[k,expand(v)])),timeoutMs:Math.min(spec.timeoutMs??15000,15000)},directory,spec.id);
    const tools=await server.list(AbortSignal.timeout(15000));return {available:true,tools:tools.length};
  }catch{return {available:false,error:'MCP_DISCOVERY_FAILED'};}
  finally{await server?.close();await rm(directory,{recursive:true,force:true});}
}

export async function probeExecutionBackend(config:ExecutionConfig):Promise<{enabled:boolean;available:boolean;error?:string}> {
  if(!config.enabled)return {enabled:false,available:true};
  try {
    if(config.backend==='macos-sandbox') return {enabled:true,available:false,error:'NATIVE_MACOS_LIFECYCLE_UNSUPPORTED'};
    if(config.backend==='apple-container') {
      if(process.platform!=='darwin')return {enabled:true,available:false,error:'UNSUPPORTED_PLATFORM'};
      const directory=await mkdtemp(join(tmpdir(),'chatopus-doctor-execution-'));
      const session=new ExecutionSession({...config,timeoutMs:15000,maxProcesses:1}, {run:directory,workspace:directory,readonly:[]});
      try {
        let result=await session.start({command:'printf chatopus-execution-ready',yieldMs:1000});
        while(!result.completed)result=await session.poll(result.processId,0,1000);
        if(result.exitCode!==0||result.stdout!=='chatopus-execution-ready')throw new Error('PROBE_FAILED');
      }finally{await session.close();await rm(directory,{recursive:true,force:true});}
    }else {
      if(process.platform!=='linux')return {enabled:true,available:false,error:'UNSUPPORTED_PLATFORM'};
      await exec('bwrap',['--unshare-all','--ro-bind','/','/','--','/usr/bin/true'],{timeout:5000,env:{PATH:SERVICE_PATH},maxBuffer:1024});
    }
    return {enabled:true,available:true};
  }catch{return {enabled:true,available:false,error:'EXECUTION_BACKEND_UNAVAILABLE'};}
}
