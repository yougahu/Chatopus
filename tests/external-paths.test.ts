import { expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, reloadAgentConfig } from '../src/config.js';
import { capabilityRevision, createCapabilitySession, type CapabilitySession } from '../src/capabilities.js';

const fakeHome = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => fakeHome.path }));

it('runs state, ordinary skills and standard MCP outside the checkout', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'chatopus-external-'));
  const root = join(temporary, 'checkout'); fakeHome.path = join(temporary, 'home');
  const skill = join(fakeHome.path, 'skills', 'document-reader'), tools = join(fakeHome.path, 'tools');
  let session: CapabilitySession | undefined;
  try {
    await Promise.all([mkdir(root), mkdir(skill, { recursive: true }), mkdir(tools, { recursive: true })]);
    await writeFile(join(skill, 'SKILL.md'), '# Document reader\nKeep paragraph references.\n');
    await writeFile(join(tools, 'server.mjs'), `import readline from 'node:readline';
      for await(const line of readline.createInterface({input:process.stdin})) {
        const r=JSON.parse(line);if(r.id===undefined)continue;let result={};
        if(r.method==='initialize')result={protocolVersion:'2024-11-05',serverInfo:{name:'external',version:'1'},capabilities:{tools:{}}};
        if(r.method==='tools/list')result={tools:[{name:'count',description:'Count records',inputSchema:{type:'object',properties:{}}}]};
        if(r.method==='tools/call')result={content:[{type:'text',text:'36'}]};
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');
      }`);
    await writeFile(join(root, 'config.local.json'), JSON.stringify({stateDir:'~/runtime',skills:[{id:'document-reader',path:'~/skills/document-reader'}],mcpServers:[{id:'documents',command:process.execPath,args:[join(tools,'server.mjs')]}]}));
    const config=loadConfig(root);
    expect(config.stateDir).toBe(join(fakeHome.path,'runtime'));expect(config.skills[0].path).toBe(skill);
    expect(reloadAgentConfig(config).config.skills[0].path).toBe(skill);
    expect(await readFile(join(skill,'SKILL.md'),'utf8')).toContain('paragraph references');
    expect(capabilityRevision(config)).toMatch(/^[a-f0-9]{64}$/);
    session=await createCapabilitySession(config,{threadId:'document',runId:'fixture',revision:1,question:'Count records',workspace:join(config.stateDir,'workspaces','document','fixture')});
    const result=await session.tools.find(t=>t.name==='mcp_call')!.execute({server:'documents',name:'count',arguments:{}});
    expect(JSON.stringify(result)).toContain('36');
    await expect(access(join(root,'.runtime'))).rejects.toMatchObject({code:'ENOENT'});
  }finally{await session?.close();await rm(temporary,{recursive:true,force:true});}
});
