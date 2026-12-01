import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrivateMcp } from '../src/tools/mcp.js';
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values';
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { confinedPath } from '../src/tools/paths.js';
import { createCapabilitySession, capabilityRevision, validateCapabilities, type CapabilityConfig, type CapabilityContext, type CapabilitySession } from '../src/capabilities.js';
import type { WorkerReport, RouteAction } from '../src/types.js';
import { readOutgoingFile } from '../src/output-files.js';

const roots:string[]=[],sessions:CapabilitySession[]=[];
afterEach(async()=>{for(const session of sessions.splice(0))await session.close().catch(()=>{});for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(){
  const root=await mkdtemp(join(tmpdir(),'chat-capabilities-'));roots.push(root);
  const config:CapabilityConfig={root,skills:[],mcpServers:[],python:'python3'};
  const context:CapabilityContext={threadId:'t-1',runId:'r-1',revision:2,workspace:join(root,'run'),artifactWorkspace:join(root,'artifacts'),historyWorkspace:join(root,'history'),question:'Read the document'};
  await mkdir(context.historyWorkspace!,{recursive:true});
  return {root,config,context};
}
async function open(config:CapabilityConfig,context:CapabilityContext){const session=await createCapabilitySession(config,context);sessions.push(session);return session;}
function tool(session:CapabilitySession,name:string){const value=session.tools.find(t=>t.name===name);if(!value)throw new Error('Missing tool '+name);return value;}
function report(status:WorkerReport['status']='ready'):WorkerReport{return {threadId:'t-1',runId:'r-1',coveredInputSeq:1,basedOnRevision:2,status,shortAnswer:'Answer',assumptions:[],evidenceRefs:[],openQuestions:[]};}


describe('generic capability sessions',()=>{
  it('rejects local fetch and browser navigation before invoking their transports',async()=>{
    const {config,context}=await fixture();
    config.browser={command:'synthetic-mcp',networkIsolation:'external'};
    const fetch=vi.spyOn(globalThis,'fetch'),call=vi.spyOn(PrivateMcp.prototype,'call');
    try{
      const session=await open(config,context);
      await expect(tool(session,'web_fetch').execute({url:'https://127.0.0.1/'})).rejects.toThrow();
      await expect(tool(session,'browser_call').execute({name:'browser_navigate',arguments:{url:'http://127.0.0.1:8092/'}})).rejects.toThrow();
      await expect(tool(session,'browser_call').execute({name:'browser_tabs',arguments:{action:'new',url:'http://localhost/'}})).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();expect(call).not.toHaveBeenCalled();
    }finally{fetch.mockRestore();call.mockRestore();}
  });
  it('keeps domain packages and skill identifiers outside the default host',async()=>{
    const {root}=await fixture(),config=loadConfig(root);
    expect(config.skills).toEqual([]);expect(config.mcpServers).toEqual([]);
    const source=fileURLToPath(new URL('../src/',import.meta.url));
    const importsDomain=/(?:\b(?:from|import)\s+(?:brain_of_exile|poe_crafting)\b|from\s+["'][^"']*(?:brain_of_exile|poe_crafting)|(?:import|require)\s*\(?\s*["'][^"']*(?:brain_of_exile|poe_crafting)|["']poe-(?:chat-runtime|crafting|mechanics-and-data|terminology-translation|ninja|trade-link)["']|["']pob-mcp["'])/;
    const dependencies:string[]=[];
    async function inspect(folder:string,prefix=''):Promise<void>{
      for(const entry of await readdir(folder,{withFileTypes:true})){
        const relative=prefix+entry.name,file=join(folder,entry.name);
        if(entry.isDirectory())await inspect(file,relative+'/');
        else if(/\.(ts|py)$/.test(entry.name)&&importsDomain.test(await readFile(file,'utf8')))dependencies.push(relative);
      }
    }
    await inspect(source);expect(dependencies).toEqual([]);
  });
  it('works without any domain skills, extension, browser or Python installation',async()=>{
    const {config,context}=await fixture();config.python='/not-installed/python';
    const session=await open(config,context);
    expect(await tool(session,'skills_list').execute({})).toEqual([]);
    await tool(session,'artifact_write').execute({path:'answer.txt',text:'Hello'});
    expect(await tool(session,'resource_read').execute({root:'workspace',path:'answer.txt'})).toMatchObject({text:'Hello',truncated:false});
    expect('finalizeReport' in session).toBe(false);expect('prepareInputs' in session).toBe(false);
    expect(session.systemContext).not.toMatch(/PoE|crafting|PoB/i);
  });
  it('exposes only selected skill roots and protects them from writes',async()=>{
    const {root,config,context}=await fixture();const allowed=join(root,'docs'),other=join(root,'other');
    await mkdir(allowed);await mkdir(other);await writeFile(join(allowed,'SKILL.md'),'Document skill');await writeFile(join(other,'SKILL.md'),'Unselected skill');
    config.skills=[{id:'docs',path:allowed}];
    const session=await open(config,context);
    const listing=await tool(session,'skills_list').execute({});
    expect(listing).toStrictEqual([{id:'docs',path:'SKILL.md'}]);
    // This is the actual SDK boundary that rejects undefined-valued properties.
    expect(snapshotJsonValue(listing)).toStrictEqual(listing);
    expect(await tool(session,'resource_read').execute({root:'docs',path:'SKILL.md'})).toMatchObject({text:'Document skill'});
    await expect(tool(session,'resource_read').execute({root:'other',path:'SKILL.md'})).rejects.toThrow('unavailable');
    await expect(tool(session,'artifact_write').execute({root:'docs',path:'SKILL.md',text:'overwrite'})).rejects.toThrow('read-only');
    expect(await readFile(join(allowed,'SKILL.md'),'utf8')).toBe('Document skill');
  });
  it('keeps configured skill descriptions losslessly serializable alongside omitted descriptions',async()=>{
    const {root,config,context}=await fixture();const docs=join(root,'docs');await mkdir(docs);await writeFile(join(docs,'SKILL.md'),'Documentation');
    config.skills=[{id:'plain',path:docs},{id:'described',path:docs,description:'Read supplied documentation'},{id:'empty',path:docs,description:''}];
    const session=await open(config,context),listing=await tool(session,'skills_list').execute({});
    expect(snapshotJsonValue(listing)).toStrictEqual([{id:'plain',path:'SKILL.md'},{id:'described',description:'Read supplied documentation',path:'SKILL.md'},{id:'empty',description:'',path:'SKILL.md'}]);
  });
  it('does not expose run-private files through visible history symlinks',async()=>{
    const {config,context}=await fixture();const prior=join(context.historyWorkspace!,'r-old');await mkdir(join(prior,'.private'),{recursive:true});
    await writeFile(join(prior,'.private','receipt.json'),'private receipt');await symlink(join(prior,'.private','receipt.json'),join(prior,'public.json'));
    const session=await open(config,context);
    await expect(tool(session,'resource_read').execute({root:'history',path:'r-old/public.json'})).rejects.toThrow(/[Pp]rivate/);
  });
  it('does not permit public write aliases into private run directories',async()=>{
    const {config,context}=await fixture();await mkdir(join(context.workspace,'.private'),{recursive:true});await symlink(join(context.workspace,'.private'),join(context.workspace,'alias'));
    const session=await open(config,context);
    await expect(tool(session,'artifact_write').execute({root:'run',path:'alias/injected.txt',text:'bad'})).rejects.toThrow(/[Pp]rivate/);
    await expect(readFile(join(context.workspace,'.private','injected.txt'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
  });
  it('rejects dangling write aliases rather than following them outside the resource root',async()=>{
    const {root,context}=await fixture();await mkdir(context.workspace,{recursive:true});
    const outside=join(root,'outside-new-file');await symlink(outside,join(context.workspace,'dangling'));
    await expect(confinedPath(context.workspace,'dangling',true)).rejects.toMatchObject({code:'ENOENT'});
    await expect(readFile(outside)).rejects.toMatchObject({code:'ENOENT'});
  });
  it('enforces the host cancellation signal even without a per-tool signal',async()=>{
    const {config,context}=await fixture();const abort=new AbortController();context.signal=abort.signal;
    const session=await open(config,context);abort.abort(new Error('Task cancelled'));
    await expect(tool(session,'artifact_write').execute({path:'late.txt',text:'bad'})).rejects.toThrow('cancel');
    await expect(readFile(join(context.artifactWorkspace!,'late.txt'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
  });
  it('prepares generated files for delivery using only current task artifacts',async()=>{
    const {config,context}=await fixture(),session=await open(config,context);
    await tool(session,'artifact_write').execute({path:'translation.md',text:'# Translation\n\nTranslated document.'});
    const prepared=await tool(session,'artifact_publish').execute({path:'translation.md',name:'译文.md'}) as {artifactId:string;name:string};
    const files=await session.resolveFiles!([prepared.artifactId]);
    expect(files[0].name).toBe('译文.md'); expect((await readOutgoingFile(files[0],context.workspace)).toString()).toContain('Translated document.');
    expect(JSON.stringify(prepared)).not.toContain(context.workspace);
    await expect(tool(session,'resource_read').execute({root:'run',path:'.reply-files/'+prepared.artifactId})).rejects.toThrow(/[Pp]rivate/);
    for(const root of ['history','docs','other'])await expect(tool(session,'artifact_publish').execute({root,path:'translation.md'})).rejects.toThrow('Only current task');
    await session.close(); await expect(session.resolveFiles!([prepared.artifactId])).rejects.toThrow('closed');
  });
  it('keeps cancelled file preparation from producing sendable artifacts',async()=>{
    const {config,context}=await fixture(),abort=new AbortController();context.signal=abort.signal;
    const session=await open(config,context);await tool(session,'artifact_write').execute({root:'run',path:'answer.md',text:'# Answer'});
    abort.abort(new Error('Task cancelled'));
    await expect(tool(session,'artifact_publish').execute({root:'run',path:'answer.md'})).rejects.toThrow('cancelled');
    await expect(session.resolveFiles!([])).rejects.toThrow('cancelled');
    expect(await readdir(context.workspace)).toEqual(['answer.md']);
  });
  it('does not launch MCP services until discovery and rejects cancelled sessions before launch',async()=>{
    const {config,context}=await fixture();config.mcpServers=[{id:'demo',command:'/not-installed/mcp'}];
    const session=await open(config,context);
    expect(await tool(session,'mcp_tools').execute({})).toEqual([{id:'demo'}]);
    const abort=new AbortController();abort.abort(new Error('Task cancelled'));
    await expect(createCapabilitySession(config,{...context,signal:abort.signal})).rejects.toThrow('cancel');
    await session.close();await session.close();
    await expect(tool(session,'mcp_tools').execute({server:'demo'})).rejects.toThrow('closed');
  });
  it('rejects duplicate registries without importing arbitrary modules',()=>{
    expect(()=>validateCapabilities([],[{id:'same',command:'node'},{id:'same',command:'node'}])).toThrow('duplicate');
    expect(()=>validateCapabilities([],[{id:'demo',command:'https://example.test/code'}])).toThrow('location');
  });
  it('changes the code fingerprint for script edits while ignoring mutable knowledge',async()=>{
    const {root,config}=await fixture(),skill=join(root,'skill');await mkdir(join(skill,'scripts'),{recursive:true});await mkdir(join(skill,'knowledge'));
    await writeFile(join(skill,'SKILL.md'),'Run scripts/count.py');await writeFile(join(skill,'scripts/count.py'),'print(1)');
    config.skills=[{id:'count',path:skill}];const before=capabilityRevision(config);
    await writeFile(join(skill,'knowledge/topic.md'),'updated evidence');expect(capabilityRevision(config)).toBe(before);
    await writeFile(join(skill,'scripts/count.py'),'print(2)');expect(capabilityRevision(config)).not.toBe(before);
  });
  it('fingerprints external shared code without requiring a skill manifest',async()=>{
    const {root,config}=await fixture(),code=join(root,'support');await mkdir(code);await writeFile(join(code,'stdio.mjs'),'export const version=1;');
    config.mcpServers=[{id:'neutral',command:process.execPath,codeRoots:[code]}];const before=capabilityRevision(config);
    await writeFile(join(code,'stdio.mjs'),'export const version=2;');expect(capabilityRevision(config)).not.toBe(before);
  });
  it('invalidates the capability fingerprint when the browser DNS policy changes',async()=>{
    const {config}=await fixture();config.browser={command:'npx',args:['--yes','@playwright/mcp@0.0.85']};
    const before=capabilityRevision(config);
    config.browser.dns={mode:'doh-json',endpoint:'https://1.1.1.1/dns-query'};
    expect(capabilityRevision(config)).not.toBe(before);
  });
  it('omits web and browser tools when operator permissions disable them',async()=>{
    const {config,context}=await fixture();config.permissions={web:false,browser:false,memory:false};config.browser={command:'must-not-start',networkIsolation:'external'};
    const session=await open(config,context);expect(session.tools.map(tool=>tool.name)).not.toContain('web_fetch');expect(session.tools.map(tool=>tool.name)).not.toContain('browser_call');
  });
  it('discovers only browser schemas the host can actually call',async()=>{
    const {config,context}=await fixture();config.browser={command:'fixture-browser',networkIsolation:'external'};
    const list=vi.spyOn(PrivateMcp.prototype,'list').mockResolvedValue([
      {name:'browser_navigate',inputSchema:{type:'object'}},{name:'browser_evaluate',inputSchema:{type:'object'}},
    ]);
    try{const session=await open(config,context);expect(await tool(session,'browser_tools').execute({})).toEqual([{name:'browser_navigate',inputSchema:{type:'object'}}]);}
    finally{list.mockRestore();}
  });
});
