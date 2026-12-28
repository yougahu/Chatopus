import { AsyncLocalStorage } from 'node:async_hooks';
import type { Context } from '@deepseek-ai/cordis';
import type { Options } from '@deepseek-ai/dsh-llm-pi-ai';

// Some gateways send named events with no payload between real deltas.
// Keep all data-bearing frames and leave completion/tool validation to pi-ai.
const emptyDelta = /^event: ?response\.(?:output_text|function_call_arguments|reasoning_summary_text|reasoning_text)\.delta$/;

function isEmptyDelta(frame: string): boolean {
  let found = false;
  for (const line of frame.split(/\r\n|\r|\n/)) {
    if (!line || line.startsWith(':') || /^(?:id:|retry:)/.test(line) || /^data(?::[ \t]*)?$/.test(line)) continue;
    if (found || !emptyDelta.test(line)) return false;
    found = true;
  }
  return found;
}

export function filterResponsesStream(response: Response): Response {
  if (!response.ok || !response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    return response;
  }
  // Retain at most a short candidate frame. Large JSON payloads pass through
  // as they arrive, even when a single line spans many network chunks.
  let candidate = '';
  let passthrough = false;
  let lineStart = true;
  let pendingCR = false;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      let start = 0;
      function emit(end: number, complete: boolean) {
        const bytes = chunk.subarray(start, end);
        start = end;
        if (passthrough || candidate.length + bytes.length > 1024) {
          if (candidate) controller.enqueue(Buffer.from(candidate, 'latin1'));
          if (bytes.length) controller.enqueue(bytes);
          passthrough = !complete;
          candidate = '';
          return;
        }
        candidate += Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
        if (complete) {
          if (!isEmptyDelta(candidate)) controller.enqueue(Buffer.from(candidate, 'latin1'));
          candidate = '';
        }
      }
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i];
        // A CR can be a complete newline or the first byte of CRLF.
        if (pendingCR && byte !== 10) {
          if (lineStart) emit(i, true);
          lineStart = true;
        }
        pendingCR = byte === 13;
        if (pendingCR) continue;
        if (lineStart && byte === 10) emit(i + 1, true);
        lineStart = byte === 10;
      }
      if (start < chunk.length) emit(chunk.length, false);
    },
    flush(controller) {
      if (candidate && !(pendingCR && lineStart && isEmptyDelta(candidate))) {
        controller.enqueue(Buffer.from(candidate, 'latin1'));
      }
    },
  }));
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(body, { headers, status: response.status, statusText: response.statusText });
}

// dsh's pi-ai profile does not expose the SDK fetch option. Scope the shared
// hook to the async iterator of a Responses call, including prepared calls.
const responsesCall = new AsyncLocalStorage<boolean>();
let hosts = 0;
let restore: (() => void) | undefined;

function installFetch() {
  if (hosts++ === 0) {
    const original = globalThis.fetch;
    const wrapped: typeof fetch = (input, init) => {
      if (!responsesCall.getStore() || init?.method !== 'POST') return original(input, init);
      const url = URL.parse(input instanceof Request ? input.url : input);
      const result = original(input, init);
      return url?.pathname.endsWith('/responses') ? result.then(filterResponsesStream) : result;
    };
    globalThis.fetch = wrapped;
    restore = () => { if (globalThis.fetch === wrapped) globalThis.fetch = original; };
  }
  return () => {
    if (--hosts === 0) {
      restore?.();
      restore = undefined;
    }
  };
}

export function mountResponsesStream(ctx: Context, providers: NonNullable<Options['providers']>) {
  const routes = new Set(Object.keys(providers).filter(name => providers[name].api === 'openai-responses'));
  if (!routes.size) return;
  ctx.effect(installFetch);
  ctx.on('llm/stream', (request, next) => {
    if (!routes.has(request.provider)) return next();
    const source = next();
    return {
      [Symbol.asyncIterator]() {
        const iterator = source[Symbol.asyncIterator]();
        return {
          next: () => responsesCall.run(true, () => iterator.next()),
          return: iterator.return?.bind(iterator),
        };
      },
    };
  });
}
