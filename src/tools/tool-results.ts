import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { ReplyLinks, type ReplyLinkBinding } from './reply-links.js';

export interface ToolTextReceipt extends ReplyLinkBinding { reference: string; text: string; sha256: string; resultId: string; pointer: string }
interface CapturedResult { id: string; tool: string; createdAt: string; sha256: string; value: unknown; bytes: number; truncated: boolean }
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const pattern = /\[\[result:([a-f0-9]{32})\]\]/g;
function failure(message: string): Error { return Object.assign(new Error(message), { code: 'REPLY_LINK_INVALID' }); }
function references(text: string): string[] {
  const refs = [...text.matchAll(pattern)].map(match => match[0]);
  if (text.replace(pattern, '').includes('[[result:')) throw failure('Malformed tool result reference');
  return refs;
}
export function assertToolTextReferencesUnchanged(before: string, after: string) {
  if (JSON.stringify(references(before).sort()) !== JSON.stringify(references(after).sort())) throw failure('Reply rewriting changed tool result references');
}
export function renderToolTexts(text: string, receipts: ToolTextReceipt[] = [], binding?: Partial<ReplyLinkBinding>): string {
  if (receipts.length > 12) throw failure('Too many tool text results');
  const selected = new Map<string, ToolTextReceipt>();
  for (const receipt of receipts) {
    if (!receipt || typeof receipt.text !== 'string' || !receipt.text.length || receipt.text.length > 12_000 || receipt.sha256 !== hash(receipt.text)
      || references(receipt.reference)[0] !== receipt.reference || selected.has(receipt.reference) || !receipt.resultId || typeof receipt.pointer !== 'string'
      || !receipt.threadId || !receipt.runId || !Number.isSafeInteger(receipt.revision) || receipt.revision < 1) throw failure('Invalid tool text receipt');
    for (const key of ['threadId', 'runId', 'revision'] as const) if (binding?.[key] !== undefined && binding[key] !== receipt[key]) throw failure('Tool result belongs to another task or revision');
    // A captured string cannot mint more host-owned references through recursive rendering.
    if (/\[\[(?:link|result):/.test(receipt.text)) throw failure('Tool result text contains reserved delivery references');
    selected.set(receipt.reference, receipt);
  }
  const refs = references(text);
  if (refs.some(ref => !selected.has(ref)) || [...selected.keys()].some(ref => !refs.includes(ref))) throw failure('Missing or unknown tool result reference');
  for (const match of text.matchAll(pattern)) {
    const start = match.index!, end = start + match[0].length, lineEnd = text.indexOf('\n', end);
    if (text.slice(text.lastIndexOf('\n', start - 1) + 1, start).trim() || text.slice(end, lineEnd < 0 ? text.length : lineEnd).trim()) throw failure('Place each result reference alone on its own line');
  }
  const result = text.replace(pattern, ref => selected.get(ref)!.text);
  if (receipts.length && result.length > 12_000) throw failure('Rendered reply exceeds the message limit');
  return result;
}
function select(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  if (!pointer.startsWith('/') || pointer.length > 2000) throw new Error('Use an RFC 6901 JSON pointer into the captured result');
  let current = value;
  for (const encoded of pointer.slice(1).split('/')) {
    if (/~(?![01])/u.test(encoded)) throw new Error('Invalid JSON pointer escape');
    const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) throw new Error('Captured result field does not exist');
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Captures actual tool returns. The model can select fields but cannot submit replacement bytes or hashes. */
export class ToolResults {
  private values = new Map<string, CapturedResult>();
  private capturedBytes = 0;
  private texts = new Map<string, ToolTextReceipt>();
  readonly links: ReplyLinks;
  constructor(private readonly workspace: string, private readonly binding: ReplyLinkBinding) { this.links = new ReplyLinks(binding); }

  async capture(tool: string, value: unknown, options: { truncated?: boolean } = {}) {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('Tool returned an unserializable result');
    const bytes = Buffer.byteLength(encoded), max = 16 * 1024 * 1024;
    if (bytes > max) throw new Error('Tool result exceeds the 16 MiB capture limit');
    if (this.values.size >= 200 || this.capturedBytes + bytes > 64 * 1024 * 1024) throw new Error('Task result capture quota exceeded');
    const id = 'result-' + randomUUID(), createdAt = new Date().toISOString(), sha256 = hash(encoded);
    const root = await fs.realpath(this.workspace), directory = join(root, '.tool-results');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(directory); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid result capture directory');
    await fs.writeFile(join(directory, id + '.json'), encoded, { flag: 'wx', mode: 0o400 });
    this.values.set(id, { id, tool, createdAt, sha256, value: JSON.parse(encoded), bytes, truncated: options.truncated ?? false });
    this.capturedBytes += bytes;
    return { resultId: id, tool, createdAt, sha256, bytes, truncated: encoded.length > 16_000 || Boolean(options.truncated),
      ...(encoded.length > 16_000 ? { preview: encoded.slice(0, 16_000), note: 'Use result_read with resultId, pointer and offset to read captured fields.' } : { result: value }) };
  }
  read(id: string, pointer = '', offset = 0, limit = 16_000) {
    const result = this.values.get(id); if (!result) throw new Error('Result ID does not belong to this run');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 16_000) throw new Error('Invalid result read bounds');
    const value = select(result.value, pointer), encoded = typeof value === 'string' ? value : JSON.stringify(value);
    const text = encoded.slice(offset, offset + limit);
    return { resultId: id, pointer, tool: result.tool, createdAt: result.createdAt, sha256: result.sha256, text, nextOffset: offset + text.length,
      totalCharacters: encoded.length, truncated: offset + text.length < encoded.length, sourceTruncated: result.truncated };
  }
  publish(id: string, pointer: string, kind: 'text' | 'link') {
    const result = this.values.get(id); if (!result) throw new Error('Result ID does not belong to this run');
    if (result.truncated) throw new Error('An incomplete tool result cannot be published as a complete result');
    const value = select(result.value, pointer);
    if (typeof value !== 'string' || !value.length || value.length > 12_000) throw new Error('Select a nonempty string field of at most 12000 characters');
    if (kind === 'link') return { reference: this.links.register(value), kind, resultId: id, pointer, note: 'Use this exact reference alone on a line; it binds the captured URL, not its business correctness.' };
    if (kind !== 'text') throw new Error('Invalid publication kind');
    if (/\[\[(?:result|link):/.test(value)) throw new Error('Tool text contains reserved delivery references');
    const reference = `[[result:${randomUUID().replaceAll('-', '')}]]`;
    this.texts.set(reference, { ...this.binding, reference, text: value, sha256: hash(value), resultId: id, pointer });
    return { reference, kind, resultId: id, pointer, note: 'Use this exact reference alone on a line. The captured text is delivered unchanged; the host does not validate its meaning.' };
  }
  resolveTexts(text: string): ToolTextReceipt[] {
    return [...new Set(references(text))].map(reference => {
      const receipt = this.texts.get(reference); if (!receipt) throw failure('Tool result reference is not active in this run'); return { ...receipt };
    });
  }
}
