import { afterEach, expect, it } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probeExecutable, probeRipgrep } from '../src/diagnostics.js';

const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function fixture(script?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'boe2-doctor-test-'));
  directories.push(directory);
  if (script) { await writeFile(join(directory, 'rg'), '#!/bin/sh\n' + script); await chmod(join(directory, 'rg'), 0o755); }
  return directory;
}

it('fails a missing service dependency even if the interactive PATH can resolve it', async () => {
  const path = await fixture();
  expect(await probeRipgrep(path)).toEqual({ available: false, error: 'NOT_FOUND', files: false, search: false });
});

it('checks real file discovery and search instead of treating --version as readiness', async () => {
  const path = await fixture('if [ "$1" = "--version" ]; then printf "ripgrep test\n"; exit 0; fi\nprintf "private-error-must-not-leak" >&2\nexit 7\n');
  expect(await probeExecutable('rg', path)).toMatchObject({ available: true, version: 'ripgrep test' });
  const result = await probeRipgrep(path);
  expect(result).toMatchObject({ available: false, files: false, search: false, error: '7' });
  expect(JSON.stringify(result)).not.toContain('private-error-must-not-leak');
});

it('rejects unexpected search output even when a command exits successfully', async () => {
  const path = await fixture('printf "ripgrep test\n"\n');
  expect(await probeRipgrep(path)).toMatchObject({ available: false, files: false, search: false, error: 'PROBE_MISMATCH' });
});

it('reports an unconfigured executable without spawning a process', async () => {
  expect(await probeExecutable(undefined)).toEqual({ available: false, error: 'NOT_CONFIGURED' });
});

it('performs MCP discovery without calling tools and closes the process', async () => {
  const { probeMcpServer }=await import('../src/diagnostics.js');
  const dir=await fixture(),script=join(dir,'server.mjs');
  await writeFile(script,`import readline from 'node:readline';for await(const l of readline.createInterface({input:process.stdin})){
    const r=JSON.parse(l);if(r.id===undefined)continue;
    if(r.method==='tools/call')process.exit(9);
    const result=r.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}}:{tools:[{name:'write',inputSchema:{type:'object'}}]};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');}`);
  expect(await probeMcpServer({id:'fixture',command:process.execPath,args:[script]})).toEqual({available:true,tools:1});
  expect(await probeMcpServer({id:'fixture',command:'/missing-command'})).toEqual({available:false,error:'MCP_DISCOVERY_FAILED'});
});

it('uses the declared executable environment and PATH rather than the SSH shell PATH',async()=>{
 const directory=await fixture('test "$PROBE_FLAG" = configured || exit 9\nprintf "configured-version\\n"\n');
 expect(await probeExecutable('rg','/missing-path',{PATH:directory,PROBE_FLAG:'configured'})).toMatchObject({available:true,version:'configured-version'});
});

it('uses a trusted diagnostic context to discover restricted MCP schemas without invoking them',async()=>{
 const {probeMcpServer}=await import('../src/diagnostics.js');const directory=await fixture(),script=join(directory,'restricted.mjs');
 await writeFile(script,`if(process.env.AUTHORITY!=='system'||process.env.TASK!=='doctor')process.exit(3);
 import readline from 'node:readline';for await(const l of readline.createInterface({input:process.stdin})){
 const r=JSON.parse(l);if(r.id===undefined)continue;if(r.method==='tools/call')process.exit(9);
 const result=r.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'restricted',version:'1'}}:{tools:[]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');}`);
 expect(await probeMcpServer({id:'restricted',command:process.execPath,args:[script],env:{AUTHORITY:'{executionAuthority}',TASK:'{scheduleId}'}})).toEqual({available:true,tools:0});
});
