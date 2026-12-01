import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, chmod, readdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExecutionSession, executionAvailable, validateExecutionConfig, type ExecutionConfig } from '../src/tools/execution.js';

const config: ExecutionConfig = { enabled: true, backend: process.platform === 'darwin' ? 'macos-sandbox' : 'bubblewrap', network: 'none', timeoutMs: 3000 };
const roots: string[] = [], sessions: ExecutionSession[] = [];
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(async () => { Object.defineProperty(process, 'platform', platformDescriptor); await Promise.all(sessions.splice(0).map(session => session.close())); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
async function fixture(overrides: Partial<ExecutionConfig> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chat-execution-')); roots.push(root);
  const run = join(root, 'run'), workspace = join(root, 'artifacts'), skill = join(root, 'skill');
  for (const folder of [run, workspace, skill]) await mkdir(folder);
  const session = new ExecutionSession({ ...config, ...overrides }, { run, workspace, readonly: [skill] }); sessions.push(session);
  return { root, run, workspace, skill, session };
}
const isolated = it.runIf(executionAvailable(config));
isolated('runs a neutral skill script and permits current task artifacts while denying other files and skill writes', async () => {
  const { root, run, workspace, skill, session } = await fixture();
  await writeFile(join(root, 'host-secret'), 'service-secret'); await mkdir(join(root, 'other-run')); await writeFile(join(root, 'other-run/input'), 'other-task');
  await writeFile(join(skill, 'count.sh'), 'printf "count=3\\n"');
  await symlink(join(root, 'host-secret'), join(run, 'alias'));
  const command = `sh '${join(skill, 'count.sh')}'; printf ok > '${join(workspace, 'answer')}'; cat '${join(root, 'host-secret')}'; cat '${join(root, 'other-run/input')}'; cat '${join(run, 'alias')}'; printf bad > '${join(skill, 'count.sh')}'`;
  const result = await session.start({ command, yieldMs: 1000 });
  expect(result.stdout).toContain('count=3'); expect(result.stdout).not.toContain('service-secret'); expect(result.stdout).not.toContain('other-task');
  expect(result.stderr).toMatch(/permitted|denied/i); expect(await readFile(join(workspace, 'answer'), 'utf8')).toBe('ok');
  expect(await readFile(join(skill, 'count.sh'), 'utf8')).toBe('printf "count=3\\n"');
});
isolated('protects host result receipts even when a script guesses their path', async () => {
  const { run, session } = await fixture(); await mkdir(join(run, '.tool-results')); await writeFile(join(run, '.tool-results/receipt'), 'verified-output');
  const result = await session.start({ command: `cat '${join(run, '.tool-results/receipt')}'; printf forged > '${join(run, '.tool-results/receipt')}'`, yieldMs: 1000 });
  expect(result.stdout).not.toContain('verified-output'); expect(await readFile(join(run, '.tool-results/receipt'), 'utf8')).toBe('verified-output');
});
isolated('does not inherit service credentials and supports bounded streaming input', async () => {
  const old = process.env.CHATOPUS_TEST_SECRET; process.env.CHATOPUS_TEST_SECRET = 'must-not-inherit';
  try {
    const { session } = await fixture(); const first = await session.start({ command: 'read word; printf "%s:%s" "$word" "$CHATOPUS_TEST_SECRET"', keepStdinOpen: true, yieldMs: 10 });
    expect(first.status).toBe('running'); const result = await session.poll(first.processId, 0, 1000, 'hello\n', true);
    expect(result.stdout).toBe('hello:'); expect(result.exitCode).toBe(0);
  } finally { if (old === undefined) delete process.env.CHATOPUS_TEST_SECRET; else process.env.CHATOPUS_TEST_SECRET = old; }
});
isolated('cancels owned process groups and rejects another run process handle', async () => {
  const a = await fixture(), b = await fixture();
  const started = await a.session.start({ command: 'sleep 30 & printf "%s" "$!"; wait', yieldMs: 30 }); expect(started.status).toBe('running');
  const childPid = Number(started.stdout); expect(childPid).toBeGreaterThan(1);
  await expect(b.session.cancel(started.processId)).rejects.toThrow('this run');
  const ended = await a.session.cancel(started.processId); expect(ended.status).toBe('cancelled'); expect(ended.signal).not.toBeNull();
  expect(() => process.kill(childPid, 0)).toThrow();
});
isolated('enforces deadlines and output quotas while preserving readable captured output', async () => {
  const { session } = await fixture({ maxOutputBytes: 1024 });
  const timeout = await session.start({ command: 'sleep 30', timeoutMs: 30, yieldMs: 1000 }); expect(timeout.status).toBe('timed_out');
  const huge = await session.start({ command: "while :; do printf '1234567890'; done", yieldMs: 1000 });
  expect(huge.status).toBe('output_limit'); expect(huge.truncated).toBe(true); expect(huge.outputBytes).toBeLessThanOrEqual(1024);
  expect(session.output(huge.processId).stdout.length).toBe(1024);
});
it('fails closed when the selected OS isolation backend is unavailable', async () => {
  const { session } = await fixture({ backend: process.platform === 'darwin' ? 'bubblewrap' : 'macos-sandbox' });
  await expect(session.start({ command: 'printf unsafe' })).rejects.toThrow('not started');
});

const image = 'registry.example/worker@sha256:' + 'a'.repeat(64);
it('requires an operator executable and immutable image, and disables native macOS execution', () => {
  expect(() => validateExecutionConfig({enabled:true,backend:'apple-container',network:'none'})).toThrow('digest-pinned');
  expect(() => validateExecutionConfig({enabled:true,backend:'apple-container',network:'none',appleContainer:{executable:'/usr/local/bin/container',image:'node:latest'}})).toThrow('digest-pinned');
  expect(executionAvailable({enabled:true,backend:'macos-sandbox',network:'none'})).toBe(false);
});

// A neutral CLI protocol fixture exercises lifecycle ownership without requiring a VM installation.
// Real VM smoke tests are separately run on the deployment candidate.
async function containerFixture(overrides: Partial<ExecutionConfig> = {}) {
  Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' });
  const root = await mkdtemp(join(tmpdir(), 'chat-container-protocol-')); roots.push(root);
  const state = join(root, 'state'), log = join(root, 'calls.jsonl'), executable = join(root, 'container');
  await mkdir(state);
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2), state = ${JSON.stringify(state)}, log = ${JSON.stringify(log)};
fs.appendFileSync(log, JSON.stringify({args, env:process.env})+'\\n');
if(args[0] === 'run') {
  const id=args[args.indexOf('--name')+1];fs.writeFileSync(path.join(state,id),'');
  const command=args.at(-1);
  if(command==='fail-start')process.exit(2);
  else if(command==='input')process.stdin.on('data',chunk=>{process.stdout.write(chunk);process.exit(0)});
  else if(command==='sleep')setInterval(()=>{},1000);
  else if(command==='large')process.stdout.write('x'.repeat(20000));
  else process.stdout.write('hello');
} else if(args[0]==='delete')fs.rmSync(path.join(state,args.at(-1)),{force:true});
else if(args[0]==='list')process.stdout.write(JSON.stringify(fs.readdirSync(state).map(id=>({configuration:{id}}))));
`);
  await chmod(executable, 0o700);
  const f=await fixture({backend:'apple-container',appleContainer:{executable,image},...overrides});
  return {...f,state,log,executable};
}
async function complete(session:ExecutionSession,result:Awaited<ReturnType<ExecutionSession['start']>>) {
  for(let i=0;i<20&&!result.completed;i++) result=await session.poll(result.processId,0,1000);
  expect(result.completed).toBe(true);return result;
}
it('uses explicit container mounts/env and waits for named VM deletion before completion', async () => {
  const {session,run,workspace,skill,state,log}=await containerFixture({env:{TASK_SETTING:'selected'}});
  const result=await complete(session,await session.start({command:'hello',yieldMs:1000}));
  expect(result.stdout).toBe('hello');expect(result.exitCode).toBe(0);expect(await readdir(state)).toEqual([]);
  expect((await session.poll(result.processId,0,0,'')).completed).toBe(true);
  const calls=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  const args=calls[0].args as string[];
  expect(args).toEqual(expect.arrayContaining(['--rm','--init','--interactive','--read-only','none',image]));
  expect(args).toContain(`type=bind,source=${await realpath(skill)},target=${await realpath(skill)},readonly`);
  for(const root of [run,workspace]) {
    const real=await realpath(root);
    expect(args).toContain(`type=tmpfs,target=${real}/.tool-results,readonly,size=1M`);
  }
  expect(args).toEqual(expect.arrayContaining(['/usr/bin/timeout','--signal=TERM','--kill-after=2s','3s','/bin/sh']));
  expect(args).toContain('TASK_SETTING=selected');expect(calls[0].env.TASK_SETTING).toBeUndefined();
  const id=args[args.indexOf('--name')+1];expect(id).toMatch(/^chatopus-exec-/);
  expect(calls.slice(1).map(row=>row.args)).toEqual([['stop','--time','1',id],['delete','--force',id],['list','--all','--format','json']]);
});
it('cleans failed starts, input processes, cancellations and deadlines using separate container IDs', async () => {
  const {session,state,log}=await containerFixture();
  const failed=await complete(session,await session.start({command:'fail-start'}));expect(failed.exitCode).toBe(2);
  const input=await session.start({command:'input',keepStdinOpen:true,yieldMs:10});
  const read=await complete(session,await session.poll(input.processId,0,1000,'hello input',true));expect(read.stdout).toBe('hello input');
  const background=await session.start({command:'sleep',yieldMs:10});
  expect((await complete(session,await session.cancel(background.processId))).status).toBe('cancelled');
  const timed=await complete(session,await session.start({command:'sleep',timeoutMs:100,yieldMs:1000}));expect(timed.status).toBe('timed_out');
  expect(await readdir(state)).toEqual([]);
  const calls=(await readFile(log,'utf8')).trim().split('\n').map(line=>JSON.parse(line).args as string[]);
  const ids=calls.filter(args=>args[0]==='delete').map(args=>args.at(-1));expect(new Set(ids).size).toBe(4);
});
it('pages container output and tears down the VM on the output limit', async () => {
  const {session,state}=await containerFixture({maxOutputBytes:30000});
  const result=await complete(session,await session.start({command:'large'}));
  expect(result.stdout.length).toBe(16000);expect(result.truncated).toBe(true);
  expect((await session.poll(result.processId,result.nextOffset)).stdout.length).toBe(4000);
  const small=await containerFixture({maxOutputBytes:1024});
  const limited=await complete(small.session,await small.session.start({command:'large'}));
  expect(limited.status).toBe('output_limit');expect(limited.outputBytes).toBe(1024);
  expect(await readdir(state)).toEqual([]);expect(await readdir(small.state)).toEqual([]);
});

it('mounts an explicitly operator-authorized project writable with private receipt paths hidden', async () => {
  const project=await mkdtemp(join(tmpdir(),'chat-authorized-project-'));roots.push(project);
  const {session,log}=await containerFixture({writeRoots:[project]});
  expect((await complete(session,await session.start({command:'hello'}))).exitCode).toBe(0);
  const args=JSON.parse((await readFile(log,'utf8')).split('\n')[0]).args;
  const actual=await realpath(project);
  expect(args).toContain(`type=bind,source=${actual},target=${actual}`);
  expect(args).toContain(`type=tmpfs,target=${actual}/.execution,readonly,size=1M`);
});
