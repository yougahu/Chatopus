import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ToolResults, renderToolTexts, assertToolTextReferencesUnchanged } from '../src/tools/tool-results.js';
import { renderReplyLinks } from '../src/tools/reply-links.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const binding = { threadId: 'thread', runId: 'run', revision: 2 };
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'chat-results-')); roots.push(root); return new ToolResults(root, binding); }
it('captures immutable tool data, registers exact text and URL fields, and verifies revision binding', async () => {
  const results = await fixture(), value = { calculated: { text: 'Total: 125.5 units', url: 'https://example.org/result' } };
  const captured = await results.capture('neutral-calculator', value); value.calculated.text = 'forged';
  const text = results.publish(captured.resultId, '/calculated/text', 'text'), link = results.publish(captured.resultId, '/calculated/url', 'link');
  const answer = `${text.reference}\n${link.reference}`, texts = results.resolveTexts(answer), links = results.links.resolve(answer);
  expect(renderReplyLinks(renderToolTexts(answer, texts, binding), links, binding)).toBe('Total: 125.5 units\nhttps://example.org/result');
  expect(() => renderToolTexts(answer, texts, { ...binding, revision: 3 })).toThrow('another task');
  expect(() => renderToolTexts(answer, texts.map(receipt => ({ ...receipt, text: 'wrong' })))).toThrow('receipt');
});
it('rejects fabricated, cross-run and incomplete results instead of accepting model-written receipts', async () => {
  const a = await fixture(), b = await fixture(), captured = await a.capture('exec', { stdout: 'partial' }, { truncated: true });
  expect(() => b.publish(captured.resultId, '/stdout', 'text')).toThrow('this run');
  expect(() => a.publish(captured.resultId, '/stdout', 'text')).toThrow('incomplete');
  expect(() => a.resolveTexts('[[result:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa]]')).toThrow('active');
});
it('bounds inline success output and pages retained fields without changing bytes', async () => {
  const results = await fixture(), value = 'x'.repeat(40_000) + 'tail', captured = await results.capture('mcp:test:large', { body: value });
  expect(JSON.stringify(captured).length).toBeLessThan(17_000); expect(captured.truncated).toBe(true);
  expect(results.read(captured.resultId, '/body', 40_000).text).toBe('tail');
});
it('refuses nested references and edits to references during presentation rewriting', async () => {
  const results = await fixture(), captured = await results.capture('test', { text: '[[link:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa]]' });
  expect(() => results.publish(captured.resultId, '/text', 'text')).toThrow('reserved');
  expect(() => assertToolTextReferencesUnchanged('[[result:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa]]', 'rewritten')).toThrow('changed');
});
