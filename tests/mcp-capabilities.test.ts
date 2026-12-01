import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapabilitySession, type CapabilitySession } from '../src/capabilities.js';
import { renderToolTexts } from '../src/tools/tool-results.js';

const roots: string[] = [], sessions: CapabilitySession[] = [];
afterEach(async () => { for (const session of sessions.splice(0)) await session.close(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const script = `let state=0;const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const r=JSON.parse(line);if(r.id===undefined)return;
let result;if(r.method==='initialize')result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'neutral-fixture',version:'1'}};
else if(r.method==='tools/list')result={tools:['read','large','failure','increment','inspect','hidden'].map(name=>({name,description:'Neutral '+name,inputSchema:{type:'object',properties:{},additionalProperties:false}}))};
else if(r.method==='tools/call'){const name=r.params.name;result=name==='failure'?{isError:true,content:[{type:'text',text:'A real protocol failure'}]}:{content:[{type:'text',text:name==='large'?'x'.repeat(50000):'captured text'}],structuredContent:name==='inspect'?{task:process.env.TASK,authority:process.env.AUTHORITY,unexpectedSecret:process.env.CHATOPUS_INTERNAL_SECRET??null}:{state:name==='increment'?++state:state,text:'Count: '+state,url:'https://example.org/result'}};}
emit({jsonrpc:'2.0',id:r.id,result});});`;
async function fixture(run = 'run') {
  const root = await mkdtemp(join(tmpdir(), 'chat-mcp-capability-')); roots.push(root); const workspace = join(root, run); await mkdir(workspace);
  const session = await createCapabilitySession({ root, skills: [], python: 'python3', mcpServers: [{ id: 'counter', command: process.execPath, args: ['-e', script],
    env: { TASK: '{threadId}/{runId}/{revision}', AUTHORITY: '{executionAuthority}' }, allowedTools: ['read', 'large', 'failure', 'increment', 'inspect'], timeoutMs: 1000 }] },
  { threadId: 'thread', runId: run, revision: 2, workspace, question: 'count', execution: { kind: 'scheduled', authority: 'system', scheduleId: 'schedule', scheduleRunId: 'occurrence' } });
  sessions.push(session);
  return { session, call: (name: string, args: unknown) => session.tools.find(tool => tool.name === name)!.execute(args) as Promise<any> };
}
it('discovers summaries and schemas lazily, enforces enabled tools, and passes only configured context', async () => {
  process.env.CHATOPUS_INTERNAL_SECRET = 'must-not-pass';
  try {
    const { call } = await fixture();
    expect(await call('mcp_tools', {})).toEqual([{ id: 'counter' }]);
    const listing = await call('mcp_tools', { server: 'counter' }); expect(listing.tools).toHaveLength(5); expect(JSON.stringify(listing)).not.toContain('inputSchema');
    const schema = await call('mcp_schema', { server: 'counter', names: ['read', 'inspect'] }); expect(schema.result.tools[0].inputSchema.type).toBe('object');
    await expect(call('mcp_call', { server: 'counter', name: 'hidden', arguments: {} })).rejects.toThrow('unavailable');
    const result = await call('mcp_call', { server: 'counter', name: 'inspect', arguments: {} });
    expect(result.result.structuredContent).toEqual({ task: 'thread/run/2', authority: 'system', unexpectedSecret: null });
  } finally { delete process.env.CHATOPUS_INTERNAL_SECRET; }
});
it('isolates service state per run and registers only its actual result text', async () => {
  const a = await fixture('first'), b = await fixture('second');
  const changed = await a.call('mcp_call', { server: 'counter', name: 'increment', arguments: {} });
  expect(changed.result.structuredContent.state).toBe(1);
  const other = await b.call('mcp_call', { server: 'counter', name: 'read', arguments: {} }); expect(other.result.structuredContent.state).toBe(0);
  await expect(b.call('result_publish', { resultId: changed.resultId, pointer: '/structuredContent/text', kind: 'text' })).rejects.toThrow('this run');
  const selected = await a.call('result_publish', { resultId: changed.resultId, pointer: '/structuredContent/text', kind: 'text' });
  expect(renderToolTexts(selected.reference, a.session.resolveTextResults!(selected.reference), { threadId: 'thread', runId: 'first', revision: 2 })).toBe('Count: 1');
});
it('bounds successful MCP output without losing the full paginated content and preserves protocol failures', async () => {
  const { call } = await fixture(); const large = await call('mcp_call', { server: 'counter', name: 'large', arguments: {} });
  expect(large.truncated).toBe(true); expect(JSON.stringify(large).length).toBeLessThan(17_000);
  expect((await call('result_read', { resultId: large.resultId, pointer: '/content/0/text', offset: 49_990 })).text).toBe('x'.repeat(10));
  await expect(call('mcp_call', { server: 'counter', name: 'failure', arguments: {} })).rejects.toMatchObject({ code: 'MCP_TOOL_ERROR' });
}, 15_000);
