import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const containerPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const launcherEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };

export interface ExecutionConfig {
  enabled: boolean;
  backend: 'macos-sandbox' | 'bubblewrap' | 'apple-container';
  /** Operator-owned CLI and immutable OCI image reference, never model arguments. */
  appleContainer?: { executable: string; image: string };
  network: 'none' | 'all';
  /** Operator-selected roots, never supplied by the model. */
  readRoots?: string[];
  /** Small installed dependency code directories; readable and included in the capability fingerprint. */
  codeRoots?: string[];
  writeRoots?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxProcesses?: number;
}
export function validateExecutionConfig(value: unknown): asserts value is ExecutionConfig | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid execution configuration');
  const config = value as ExecutionConfig;
  if (typeof config.enabled !== 'boolean' || !['macos-sandbox', 'bubblewrap', 'apple-container'].includes(config.backend)
    || !['none', 'all'].includes(config.network)) throw new Error('Execution requires an explicit isolation backend and network policy');
  if (config.backend === 'apple-container') {
    const runtime = config.appleContainer;
    if (!runtime || typeof runtime.executable !== 'string' || !isAbsolute(runtime.executable) || /[\0\r\n]/.test(runtime.executable)
      || typeof runtime.image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*@sha256:[a-f0-9]{64}$/.test(runtime.image))
      throw new Error('Apple container requires an absolute executable and digest-pinned image');
  }
  for (const roots of [config.readRoots, config.writeRoots, config.codeRoots]) if (roots !== undefined && (!Array.isArray(roots) || roots.length > 64
    || roots.some(root => typeof root !== 'string' || !isAbsolute(root) || root === '/' || /[\0\r\n]/.test(root)))) throw new Error('Invalid execution roots');
  for (const [key, min, max] of [['timeoutMs', 1, 3_600_000], ['maxOutputBytes', 1024, 16 * 1024 * 1024], ['maxProcesses', 1, 16]] as const)
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key]! < min || config[key]! > max)) throw new Error(`Invalid execution ${key}`);
  if (config.env !== undefined && (!config.env || typeof config.env !== 'object' || Array.isArray(config.env)
    || Object.entries(config.env).some(([key, val]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof val !== 'string' || val.includes('\0')))) throw new Error('Invalid execution environment');
  if (config.env && Object.keys(config.env).some(key => /^(?:LD_|DYLD_|NODE_OPTIONS$|BASH_ENV$|ENV$)/.test(key))) throw new Error('Runtime injection environment variables are disabled');
}
export function executionAvailable(config: ExecutionConfig): boolean {
  // The native macOS sandbox has unresolved descendant lifecycle behavior. Do not enable it.
  if (config.backend === 'macos-sandbox') return false;
  if (config.backend === 'apple-container') return process.platform === 'darwin' && !!config.appleContainer && existsSync(config.appleContainer.executable);
  return process.platform === 'linux' && ['/usr/bin/bwrap', '/bin/bwrap'].some(existsSync);
}
const inside = (root: string, file: string) => { const part = relative(root, file); return !part || part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part); };
const privateNames = ['.reply-files', '.reply-images', '.tool-results', '.mcp-diagnostics', '.execution'];
export interface ExecutionRoots { run: string; workspace: string; readonly: string[] }
export interface ExecutionStatus {
  processId: string; status: 'running' | 'exited' | 'cancelled' | 'timed_out' | 'output_limit';
  completed: boolean;
  exitCode: number | null; signal: string | null; stdout: string; stderr: string;
  outputBytes: number; truncated: boolean; nextOffset: number;
}
interface Running {
  id: string; child: ChildProcessWithoutNullStreams; chunks: { stream: 'stdout' | 'stderr'; text: string; offset: number }[];
  bytes: number; chars: number; status: ExecutionStatus['status']; exitCode: number | null; signal: string | null; finished: boolean;
  container?: { executable: string; id: string };
  done: Promise<void>; finish: () => void; timer: NodeJS.Timeout; killTimer?: NodeJS.Timeout; cleanup: () => void;
}

/** Every command is confined by an OS backend. Missing backends never fall back to an ordinary shell. */
export class ExecutionSession {
  private processes = new Map<string, Running>();
  private closed = false;
  private starting = 0;
  private prepared?: Promise<{ reads: string[]; writes: string[]; home: string; tmp: string }>;
  constructor(private readonly config: ExecutionConfig, private readonly roots: ExecutionRoots) { validateExecutionConfig(config); }

  private prepare() {
    return this.prepared ??= (async () => {
      if (!this.config.enabled || !executionAvailable(this.config)) throw new Error('Configured execution isolation backend is unavailable; command was not started');
      const home = join(this.roots.run, 'process-home'), tmp = join(this.roots.run, 'process-tmp');
      await fs.mkdir(home, { recursive: true, mode: 0o700 }); await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
      const writes = await Promise.all([this.roots.run, this.roots.workspace, ...(this.config.writeRoots ?? [])].map(path => fs.realpath(path)));
      const reads = await Promise.all([...this.roots.readonly, ...(this.config.readRoots ?? []), ...(this.config.codeRoots ?? [])].map(path => fs.realpath(path)));
      for (const root of reads) if (writes.some(write => inside(write, root))) throw new Error('A read-only skill/resource root overlaps an execution write root');
      return { reads: [...new Set(reads)], writes: [...new Set(writes)], home: await fs.realpath(home), tmp: await fs.realpath(tmp) };
    })();
  }
  private async launcher(cwd: string, timeout: number) {
    const paths = await this.prepare(), actualCwd = await fs.realpath(cwd);
    if (![...paths.reads, ...paths.writes].some(root => inside(root, actualCwd))) throw new Error('Command working directory is outside enabled roots');
    const system = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc/ld.so.cache', '/etc/localtime',
      ...(this.config.network === 'all' ? ['/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf'] : [])].filter(existsSync);
    const reads = [...new Set([...system, ...paths.reads])];
    const env: Record<string, string> = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', ...this.config.env,
      HOME: paths.home, TMPDIR: paths.tmp, TMP: paths.tmp, TEMP: paths.tmp };
    if (this.config.backend === 'apple-container') {
      const runtime = this.config.appleContainer!, id = 'chatopus-exec-' + randomUUID();
      const guestEnv = { ...env, PATH: this.config.env?.PATH ?? containerPath };
      const args = ['run', '--name', id, '--rm', '--init', '--interactive', '--progress', 'none',
        '--cpus', '1', '--memory', '512M', '--read-only', '--cap-drop', 'ALL'];
      if (this.config.network === 'none') args.push('--network', 'none', '--no-dns');
      // Equal host/guest paths let portable skills use the same task paths as resource tools.
      for (const path of [...paths.reads, ...paths.writes]) {
        if (path.includes(',')) throw new Error('Apple container mount paths cannot contain commas');
        args.push('--mount', `type=bind,source=${path},target=${path}${paths.reads.includes(path) ? ',readonly' : ''}`);
      }
      for (const root of paths.writes) for (const name of privateNames) {
        const hidden = join(root, name);
        await fs.mkdir(hidden, { recursive: true, mode: 0o700 });
        args.push('--mount', `type=tmpfs,target=${hidden},readonly,size=1M`);
      }
      args.push('--mount', 'type=tmpfs,target=/tmp,size=64M,mode=1777');
      for (const [key, value] of Object.entries(guestEnv)) args.push('--env', `${key}=${value}`);
      // The guest deadline also bounds VM lifetime if the host service disappears.
      args.push('--workdir', actualCwd, '--entrypoint', '/usr/bin/timeout', runtime.image,
        '--signal=TERM', '--kill-after=2s', `${timeout / 1000}s`, '/bin/sh');
      return { command: runtime.executable, args, cwd: actualCwd, env: launcherEnv, container: { executable: runtime.executable, id } };
    }
    const args = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL'];
    if (this.config.network === 'all') args.push('--share-net');
    args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
    for (const path of reads) args.push('--ro-bind', path, path);
    for (const path of paths.writes) args.push('--bind', path, path);
    // Mount an inaccessible empty filesystem over host-created receipt stores.
    for (const root of paths.writes) for (const name of privateNames) {
      const hidden = join(root, name); await fs.mkdir(hidden, { recursive: true, mode: 0o700 }); args.push('--tmpfs', hidden, '--remount-ro', hidden);
    }
    args.push('--chdir', actualCwd, '--', '/bin/sh');
    return { command: existsSync('/usr/bin/bwrap') ? '/usr/bin/bwrap' : '/bin/bwrap', args, cwd: actualCwd, env, container: undefined };
  }
  async start(input: { command: string; cwd?: string; stdin?: string; keepStdinOpen?: boolean; timeoutMs?: number; yieldMs?: number }, signal?: AbortSignal): Promise<ExecutionStatus> {
    signal?.throwIfAborted(); if (this.closed) throw new Error('Execution session is closed');
    if (typeof input.command !== 'string' || !input.command || input.command.length > 100_000 || input.command.includes('\0')) throw new Error('Invalid command');
    if (input.stdin !== undefined && (typeof input.stdin !== 'string' || input.stdin.length > 1_000_000)) throw new Error('Invalid process input');
    if (this.starting + [...this.processes.values()].filter(process => !process.finished).length >= (this.config.maxProcesses ?? 4)) throw new Error('Task process concurrency limit exceeded');
    const timeout = input.timeoutMs ?? this.config.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > (this.config.timeoutMs ?? 120_000)) throw new Error('Command timeout exceeds execution policy');
    this.starting++;
    let launch: Awaited<ReturnType<ExecutionSession['launcher']>>;
    try { launch = await this.launcher(input.cwd ?? this.roots.run, timeout); } finally { this.starting--; }
    signal?.throwIfAborted(); if (this.closed) throw new Error('Execution session is closed');
    const id = 'process-' + randomUUID();
    const child = spawn(launch.command, [...launch.args, '-c', input.command], { cwd: launch.cwd, env: launch.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let finish!: () => void; const done = new Promise<void>(resolve => { finish = resolve; });
    const cancel = () => this.stop(id, 'cancelled');
    const running: Running = { id, child, chunks: [], bytes: 0, chars: 0, status: 'running', exitCode: null, signal: null, finished: false, done, finish, container: launch.container,
      timer: setTimeout(() => this.stop(id, 'timed_out'), timeout), cleanup: () => signal?.removeEventListener('abort', cancel) };
    this.processes.set(id, running); signal?.addEventListener('abort', cancel, { once: true });
    const capture = (stream: 'stdout' | 'stderr', chunk: string) => {
      const remaining = (this.config.maxOutputBytes ?? 4 * 1024 * 1024) - running.bytes;
      const bytes = Buffer.from(chunk); let retained = bytes.subarray(0, Math.max(0, remaining)).toString('utf8');
      while (Buffer.byteLength(retained) > remaining) retained = retained.slice(0, -1);
      if (retained) {
        const last = running.chunks.at(-1);
        if (last?.stream === stream && last.text.length + retained.length <= 64_000) last.text += retained;
        else running.chunks.push({ stream, text: retained, offset: running.chars });
        running.chars += retained.length; running.bytes += Buffer.byteLength(retained);
      }
      if (bytes.length > remaining) this.stop(id, 'output_limit');
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => capture('stdout', chunk)); child.stderr.on('data', chunk => capture('stderr', chunk));
    child.stdin.on('error', () => {});
    child.on('error', error => { capture('stderr', error.message); });
    child.on('exit', () => this.kill(running, 'SIGKILL'));
    child.on('close', (code, exitSignal) => {
      running.exitCode = code; running.signal = exitSignal;
      clearTimeout(running.timer); if (running.killTimer) clearTimeout(running.killTimer); running.cleanup();
      this.kill(running, 'SIGKILL');
      // A CLI exit is not proof that its VM stopped. Finish only after named runtime cleanup.
      void (async () => {
        if (running.container) {
          try { await this.cleanupContainer(running.container); }
          catch { capture('stderr', '\nContainer cleanup could not be confirmed; operator inspection is required.\n'); running.exitCode = 1; this.closed = true; }
        }
        if (running.status === 'running') running.status = 'exited';
        running.finished = true; running.finish();
      })();
    });
    if (input.stdin !== undefined) child.stdin.write(input.stdin);
    if (!input.keepStdinOpen) child.stdin.end();
    signal?.throwIfAborted();
    return this.poll(id, 0, input.yieldMs ?? 1000);
  }
  private async cleanupContainer(container: { executable: string; id: string }) {
    const options = { env: launcherEnv, timeout: 10_000, killSignal: 'SIGKILL' as const, maxBuffer: 64_000 };
    // --rm may already have removed it. Confirm absence independently, without parsing error wording.
    try { await exec(container.executable, ['stop', '--time', '1', container.id], options); } catch { /* Delete and inspect determine final state. */ }
    try { await exec(container.executable, ['delete', '--force', container.id], options); } catch { /* Already removed or a genuine failure, checked below. */ }
    const { stdout } = await exec(container.executable, ['list', '--all', '--format', 'json'], options);
    const remaining: unknown = JSON.parse(stdout);
    if (!Array.isArray(remaining) || remaining.some(item => item?.configuration?.id === container.id || item?.id === container.id))
      throw new Error('Container remains after cleanup');
  }
  private kill(process: Running, signal: NodeJS.Signals) {
    if (process.container) { if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill(signal); return; }
    if (process.child.pid) try { globalThis.process.kill(-process.child.pid, signal); } catch { /* Already reaped. */ }
  }
  private stop(id: string, status: 'cancelled' | 'timed_out' | 'output_limit') {
    const process = this.processes.get(id); if (!process || process.status !== 'running') return;
    process.status = status; this.kill(process, 'SIGTERM'); process.killTimer = setTimeout(() => this.kill(process, 'SIGKILL'), 250); process.killTimer.unref();
  }
  async poll(id: string, offset = 0, waitMs = 0, stdin?: string, closeStdin = false): Promise<ExecutionStatus> {
    const process = this.processes.get(id); if (!process) throw new Error('Process ID does not belong to this run');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > process.chars || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 30_000) throw new Error('Invalid process cursor or wait');
    if (stdin !== undefined && stdin !== '') { if (typeof stdin !== 'string' || stdin.length > 1_000_000 || process.status !== 'running') throw new Error('Process input is unavailable'); process.child.stdin.write(stdin); }
    if (closeStdin) process.child.stdin.end();
    if (waitMs && !process.finished) await new Promise<void>(resolve => { const timer = setTimeout(resolve, waitMs); process.done.then(() => { clearTimeout(timer); resolve(); }); });
    let stdout = '', stderr = '', count = 0;
    for (const chunk of process.chunks) {
      if (chunk.offset + chunk.text.length <= offset || count >= 16_000) continue;
      const part = chunk.text.slice(Math.max(0, offset - chunk.offset), Math.max(0, offset - chunk.offset) + 16_000 - count);
      if (chunk.stream === 'stdout') stdout += part; else stderr += part; count += part.length;
    }
    return { processId: id, status: process.status, completed: process.finished, exitCode: process.exitCode, signal: process.signal, stdout, stderr,
      outputBytes: process.bytes, nextOffset: offset + count, truncated: offset + count < process.chars || process.status === 'output_limit' };
  }
  output(id: string) {
    const process = this.processes.get(id); if (!process) throw new Error('Process ID does not belong to this run');
    const stdout = process.chunks.filter(chunk => chunk.stream === 'stdout').map(chunk => chunk.text).join('');
    const stderr = process.chunks.filter(chunk => chunk.stream === 'stderr').map(chunk => chunk.text).join('');
    let json: unknown; try { json = JSON.parse(stdout); } catch { /* Ordinary text output. */ }
    return { stdout, stderr, exitCode: process.exitCode, status: process.status, ...(json === undefined ? {} : { json }) };
  }
  async cancel(id: string) { if (!this.processes.has(id)) throw new Error('Process ID does not belong to this run'); this.stop(id, 'cancelled'); return this.poll(id, 0, 1000); }
  async close() { this.closed = true; for (const id of this.processes.keys()) this.stop(id, 'cancelled'); await Promise.all([...this.processes.values()].map(process => process.done)); }
}
