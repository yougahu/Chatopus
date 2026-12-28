import { describe, expect, it, vi } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { LlmAdapter, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { filterResponsesStream, mountResponsesStream } from '../src/runtime/responses-stream.js';

function stream(input: string, chunkSize: number) {
  const bytes = Buffer.from(input);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.subarray(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return filterResponsesStream(new Response(body, {
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'content-length': String(bytes.length), 'x-request-id': 'test' },
  }));
}

describe('Responses SSE compatibility', () => {
  it('isolates concurrent model and ordinary requests across runtime disposal', async () => {
    const wire = 'event: response.output_text.delta\n\ndata: {}\n\n';
    const original = vi.fn(async () => new Response(wire, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', original);
    const url = 'https://example.invalid/v1/responses';
    const request = async () => (await fetch(url, { method: 'POST' })).text();
    class Reader extends LlmAdapter {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: await request() };
      }
    }
    const first = new Context();
    const second = new Context();
    try {
      for (const ctx of [first, second]) {
        await ctx.plugin(LlmRuntime);
        ctx.llm.registerAdapter(['responses', 'other'], new Reader());
        mountResponsesStream(ctx, { responses: { api: 'openai-responses' }, other: { api: 'openai-completions' } });
      }
      async function read(provider: string) {
        for await (const chunk of second.llm.stream({ provider, model: 'test', messages: [] })) {
          if (chunk.type === 'text-delta') return chunk.text;
        }
      }
      await first.fiber.dispose();
      expect(await Promise.all([read('responses'), read('other'), request()])).toEqual(['data: {}\n\n', wire, wire]);
      await second.fiber.dispose();
      expect(globalThis.fetch).toBe(original);
    } finally {
      await Promise.all([first.fiber.dispose(), second.fiber.dispose()]);
      vi.unstubAllGlobals();
    }
  });

  it.each(['\n', '\r\n', '\r'])('handles split fields and %j delimiters without changing valid bytes', async eol => {
    const valid = ['event: response.output_text.delta', 'data: {"delta":"文本🟢"}', '', ''].join(eol);
    const empty = [
      ': heartbeat', 'event: response.output_text.delta', '', 'event:response.function_call_arguments.delta',
      'data: ', '', 'event: response.reasoning_summary_text.delta', 'data:', '', '',
    ].join(eol);
    const tail = 'data: {"type":"response.completed"}';
    for (const size of [1, 7, 1000]) {
      const result = stream(valid + empty + valid + tail, size);
      expect(result.headers.has('content-length')).toBe(false);
      expect(result.headers.get('x-request-id')).toBe('test');
      expect(await result.text()).toBe(valid + valid + tail);
    }
  });

  it('preserves errors, corrupt JSON, partial events, and nonempty multiline data', async () => {
    const frames = [
      'event: error', 'event: response.failed', 'event: response.completed', 'event: unknown.delta',
      'event: response.output_text.delta\ndata: {broken', 'event: response.output_text.delta\ndata:\ndata: {}',
      'event: response.function_call_arguments.delta\nmalformed',
      'data: [DONE]', 'event: response.output_text.delta',
    ].join('\n\n');
    expect(await stream(frames, 3).text()).toBe(frames);
  });

  it('passes through large frames, then resumes filtering at the next boundary', async () => {
    const valid = 'data: ' + JSON.stringify({ text: '文'.repeat(6000) }) + '\r\n\r\n';
    const empty = 'event: response.output_text.delta\n\n';
    expect(await stream(valid + empty + valid, 347).text()).toBe(valid + valid);
  });

  it('leaves HTTP errors and other content types untouched', () => {
    const error = new Response('error', { status: 429, headers: { 'content-type': 'text/event-stream' } });
    const json = Response.json({ status: 'completed' });
    expect(filterResponsesStream(error)).toBe(error);
    expect(filterResponsesStream(json)).toBe(json);
  });

  it('delivers complete events before EOF and forwards cancellation', async () => {
    let cancelled = false;
    const frame = 'data: {"type":"response.created"}\n\n';
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(frame)); },
      cancel() { cancelled = true; },
    });
    const result = filterResponsesStream(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    const reader = result.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);
    await reader.cancel();
    await new Promise(resolve => setImmediate(resolve));
    expect(cancelled).toBe(true);
  });
});
