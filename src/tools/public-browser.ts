import { basename, join } from 'node:path';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { PrivateMcp, McpOperationError, type McpConfig } from './mcp.js';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { PublicWebProxy } from './public-web-proxy.js';
import { validatePublicDns, type PublicDnsConfig } from './public-network.js';

export interface BrowserConfig extends McpConfig {
  /** Other trusted MCP implementations require an operator-managed network sandbox. */
  networkIsolation?: 'managed' | 'external';
  dns?: PublicDnsConfig;
}
const packagePattern = /^@playwright\/mcp@\d+\.\d+\.\d+$/;
const flags = new Map([['--headless', false], ['--browser', true], ['--viewport-size', true],
  ['--timeout-action', true], ['--timeout-navigation', true], ['--image-responses', true], ['--executable-path', true]]);

export function validateBrowserConfig(config: BrowserConfig) {
  validatePublicDns(config.dns);
  if(config.networkIsolation==='external'&&config.dns)throw new Error('Browser DNS selection requires the managed proxy');
  if (!['managed', 'external', undefined].includes(config.networkIsolation)) throw new Error('Invalid browser networkIsolation');
  if (config.networkIsolation === 'external') return;
  const args = config.args ?? [], first = args[0] === '--yes' || args[0] === '-y' ? 1 : 0;
  if (!/^npx(?:\.cmd)?$/.test(basename(config.command)) || !packagePattern.test(args[first] ?? '')) {
    throw new Error('Managed browser requires npx --yes @playwright/mcp@EXACT_VERSION; other servers require networkIsolation: external and an isolated network');
  }
  for (let i = first + 1; i < args.length; i++) {
    const takesValue = flags.get(args[i]);
    if (takesValue === undefined || takesValue && (!args[i + 1] || args[i + 1].startsWith('--'))) throw new Error('Unsupported managed browser argument');
    if (args[i] === '--browser' && !['chromium', 'chrome', 'msedge'].includes(args[i + 1])) throw new Error('Managed browser requires Chromium');
    if (takesValue) i++;
  }
  if (Object.keys(config.env ?? {}).some(key => /^(?:PLAYWRIGHT_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$|NODE_OPTIONS$)/i.test(key))) {
    throw new Error('Managed browser network and launch settings are owned by the host');
  }
}

/** A proxy belongs to one task and is closed with its private MCP process. */
export class PublicBrowser {
  private readonly proxy:PublicWebProxy;
  private client?: PrivateMcp;
  private starting?: Promise<PrivateMcp>;
  private configDirectory?: string;
  private closed = false;
  constructor(private config: BrowserConfig, private workspace: string) { validateBrowserConfig(config);this.proxy=new PublicWebProxy(config.dns); }
  private connect() {
    if (this.closed) return Promise.reject(new Error('Browser session is closed'));
    return this.starting ??= (async () => {
      let config = this.config;
      if (config.networkIsolation !== 'external') {
        const url = new URL(await this.proxy.start());
        // Chromium's <-loopback> removes its implicit proxy bypass for local URLs.
        // Playwright strips URL userinfo from proxy.server; credentials must be
        // distinct fields. Keep them out of argv and the task's writable roots.
        const proxy={server:url.origin,username:url.username,password:url.password,bypass:'<-loopback>'};
        this.configDirectory=await fs.mkdtemp(join(tmpdir(),'chatopus-browser-'));
        const file=join(this.configDirectory,'config.json');
        await fs.writeFile(file,JSON.stringify({browser:{launchOptions:{proxy},contextOptions:{proxy}}}),{flag:'wx',mode:0o600});
        config = { ...config, env: { ...config.env, CHATOPUS_PROXY_PASSWORD: url.password },
          args: [...config.args!, '--config', file, '--isolated', '--block-service-workers'] };
      }
      if (this.closed) { await this.proxy.close(); throw new Error('Browser session is closed'); }
      return this.client = new PrivateMcp(config, this.workspace, 'browser');
    })();
  }
  async list(signal?: AbortSignal) { signal?.throwIfAborted(); return (await this.connect()).list(signal); }
  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    try{return await (await this.connect()).call(name,args,signal);}
    catch(error){
      if(error instanceof McpOperationError&&this.config.networkIsolation!=='external'){
        throw new HarnessError(JSON.stringify({...error.report,publicNetwork:this.proxy.diagnostics()}),error.code);
      }
      throw error;
    }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([this.client?.close(), this.proxy.close()]);
    await this.starting?.catch(() => {});
    if(this.configDirectory)await fs.rm(this.configDirectory,{recursive:true,force:true});
  }
}
