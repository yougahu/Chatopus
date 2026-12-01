import { afterEach, expect, it, vi } from 'vitest';
import { PublicBrowser, validateBrowserConfig } from '../src/tools/public-browser.js';
import { PrivateMcp, McpOperationError } from '../src/tools/mcp.js';
import { request } from 'node:http';
import { readFile, stat, access } from 'node:fs/promises';

afterEach(() => vi.restoreAllMocks());
const managed = { command: 'npx', args: ['--yes', '@playwright/mcp@0.0.85', '--headless', '--browser', 'chromium'] };
it('requires a pinned managed server and rejects settings that bypass its network boundary', () => {
  expect(() => validateBrowserConfig(managed)).not.toThrow();
  for (const args of [ ['@playwright/mcp@latest'], ['@playwright/mcp@0.0.85', '--config', '/tmp/override.json'],
    ['@playwright/mcp@0.0.85', '--proxy-bypass', '*'], ['@playwright/mcp@0.0.85', '--cdp-endpoint', 'http://localhost'],
    ['@playwright/mcp@0.0.85', '--browser', 'firefox'] ]) {
    expect(() => validateBrowserConfig({ command: 'npx', args })).toThrow();
  }
  expect(() => validateBrowserConfig({ ...managed, env: { PLAYWRIGHT_MCP_PROXY_SERVER: 'http://localhost' } })).toThrow();
  expect(() => validateBrowserConfig({ command: 'custom-mcp' })).toThrow('networkIsolation');
  expect(() => validateBrowserConfig({ command: 'custom-mcp', networkIsolation: 'external' })).not.toThrow();
  expect(() => validateBrowserConfig({...managed,dns:{mode:'doh-json',endpoint:'https://1.1.1.1/dns-query'}})).not.toThrow();
  expect(() => validateBrowserConfig({command:'custom-mcp',networkIsolation:'external',dns:{mode:'system'}})).toThrow('managed proxy');
});
it('retains MCP error classification and reports the selected proxy DNS',async()=>{
  vi.spyOn(PrivateMcp.prototype,'call').mockRejectedValue(new McpOperationError({code:'MCP_TOOL_ERROR',server:'browser',operation:'browser_navigate',message:'Navigation failed',diagnostics:{processState:'connected',exitCode:null,exitCodeAvailable:false,stderr:'',stderrTruncated:false}}));
  vi.spyOn(PrivateMcp.prototype,'close').mockResolvedValue();
  const dns={mode:'doh-json' as const,endpoint:'https://1.1.1.1/dns-query'},browser=new PublicBrowser({...managed,dns},'/tmp/synthetic-browser-workspace');
  try{await expect(browser.call('browser_navigate',{url:'https://example.org'})).rejects.toMatchObject({code:'MCP_TOOL_ERROR',message:expect.stringContaining('"publicNetwork":{"dns":{"mode":"doh-json"')});}
  finally{await browser.close();}
});
it('starts an authenticated proxy for the MCP process and shuts it down with the session', async () => {
  let captured: any;
  vi.spyOn(PrivateMcp.prototype, 'list').mockImplementation(async function(this: any) { captured = this.config; return []; });
  vi.spyOn(PrivateMcp.prototype, 'close').mockResolvedValue();
  const browser = new PublicBrowser(managed, '/tmp/synthetic-browser-workspace');
  await browser.list();
  const args: string[] = captured.args, file=args[args.indexOf('--config')+1];
  const launch=JSON.parse(await readFile(file,'utf8')),proxy=launch.browser.launchOptions.proxy,url=new URL(proxy.server);
  try {
    expect(args.slice(-2)).toEqual(['--isolated', '--block-service-workers']);
    expect(url.hostname).toBe('127.0.0.1');expect(url.password).toBe('');expect(proxy.password.length).toBe(64);
    expect(proxy).toMatchObject({username:'chatopus',bypass:'<-loopback>'});expect(launch.browser.contextOptions.proxy).toEqual(proxy);
    expect(captured.env.CHATOPUS_PROXY_PASSWORD).toBe(proxy.password);expect(args.join(' ')).not.toContain(proxy.password);
    expect((await stat(file)).mode&0o777).toBe(0o600);
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ hostname: url.hostname, port: url.port, path: 'http://127.0.0.1/' }, res => { res.resume(); resolve(res.statusCode!); });
      req.on('error', reject); req.end();
    });
    expect(status).toBe(407);
  } finally { await browser.close(); }
  await expect(access(file)).rejects.toMatchObject({code:'ENOENT'});
  await expect(browser.list()).rejects.toThrow('closed');
});
