import { describe, expect, it } from 'vitest';
import { DEFAULT_CONTENT_KEYS, redact } from './redact.js';

describe('redact', () => {
  it('masks values of sensitive keys at any depth', () => {
    expect(redact({ auth: { clientSecret: 's3cret', clientId: 'public' }, apiKey: 'sk-tee-v1-abc' })).toEqual({
      auth: { clientSecret: '[REDACTED]', clientId: 'public' },
      apiKey: '[REDACTED]',
    });
  });

  it('matches key names case-insensitively and as substrings', () => {
    expect(redact({ Authorization: 'Bearer x', sessionToken: 'y' })).toEqual({
      Authorization: '[REDACTED]',
      sessionToken: '[REDACTED]',
    });
  });

  it('walks arrays', () => {
    expect(redact({ keys: [{ token: 'a' }, { token: 'b' }] })).toEqual({
      keys: [{ token: '[REDACTED]' }, { token: '[REDACTED]' }],
    });
  });

  it('survives a circular reference', () => {
    const node: Record<string, unknown> = { name: 'root' };
    node.self = node;
    expect(redact(node)).toEqual({ name: 'root', self: '[CIRCULAR]' });
  });

  it('honours a custom key list', () => {
    expect(redact({ token: 'keep', custom: 'hide' }, ['custom'])).toEqual({ token: 'keep', custom: '[REDACTED]' });
  });

  it('summarises a buffer instead of walking it byte by byte', () => {
    // The defect that killed a production container (SUP-1142). A `Buffer` is an
    // object whose own enumerable keys are its byte indices, so the walk used to
    // rebuild one entry per byte — 190 bytes of heap per byte of body, and a
    // single refused 9.5 MiB upload took `router-api` past the heap limit a
    // 2 GiB container gets, tens of seconds after the client had its 400.
    expect(redact({ body: Buffer.from('audio bytes') })).toEqual({ body: '[BINARY 11 bytes]' });
  });

  it('summarises every other shape of raw bytes too', () => {
    expect(
      redact({ view: new Uint16Array(4), raw: new ArrayBuffer(16), dv: new DataView(new ArrayBuffer(2)) }),
    ).toEqual({ view: '[BINARY 8 bytes]', raw: '[BINARY 16 bytes]', dv: '[BINARY 2 bytes]' });
  });

  it('costs a bounded amount of work for a buffer of any size', () => {
    const started = Date.now();
    const heapBefore = process.memoryUsage().heapUsed;

    expect(redact({ body: Buffer.alloc(16 * 1024 * 1024) })).toEqual({ body: '[BINARY 16777216 bytes]' });

    // Before the fix this allocated about 3 GiB and took tens of seconds; the
    // numbers are loose on purpose, because what is being pinned is the
    // *absence* of a per-byte cost rather than a particular speed.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(process.memoryUsage().heapUsed - heapBefore).toBeLessThan(64 * 1024 * 1024);
  });

  it('cuts a record short rather than rebuilding an unbounded one, and says so', () => {
    const wide = Object.fromEntries(Array.from({ length: 20_000 }, (_, index) => [`k${index}`, index]));

    const result = redact(wide) as Record<string, unknown>;

    // The ceiling is on the record, so the invariant holds for any shape someone
    // finds next — a buffer was only the one that was reachable.
    expect(Object.keys(result).length).toBeLessThan(11_000);
    expect(result.__truncated__).toBe('[TRUNCATED: record too large]');
    expect(result.k0).toBe(0);
  });

  it('spends the same ceiling on a long array, and marks where it stopped', () => {
    const result = redact({ items: Array.from({ length: 20_000 }, (_, index) => index) }) as {
      items: unknown[];
    };

    expect(result.items.length).toBeLessThan(11_000);
    expect(result.items.at(-1)).toBe('[TRUNCATED: record too large]');
    expect(result.items[0]).toBe(0);
  });

  it('still sanitises content when the credential list is overridden', () => {
    expect(redact({ custom: 'hide', messages: [{ role: 'user', content: 'secret prompt' }] }, ['custom'])).toEqual({
      custom: '[REDACTED]',
      messages: '[CONTENT REDACTED]',
    });
  });
});

/**
 * The sanitiser `/privacy` §5 and §13 credit with stripping prompt and
 * completion content before a line is written (SUP-497).
 *
 * One test per field name rather than one test over the list: the point of the
 * list is that a reviewer can check a published sentence against it, and a loop
 * would pass just as happily over a list someone had emptied.
 */
describe('redact, on request and response content', () => {
  const CONTENT = '[CONTENT REDACTED]';

  it('drops a chat completions request body whole', () => {
    expect(
      redact({
        model: 'qwen/qwen3-coder-next',
        messages: [{ role: 'user', content: 'the text of my prompt' }],
        stream: true,
      }),
    ).toEqual({ model: 'qwen/qwen3-coder-next', messages: CONTENT, stream: true });
  });

  it('drops `messages`', () => {
    expect(redact({ messages: [{ role: 'user', content: 'hi' }] })).toEqual({ messages: CONTENT });
  });

  it('drops `prompt`', () => {
    expect(redact({ prompt: 'complete this' })).toEqual({ prompt: CONTENT });
  });

  it('drops `input`', () => {
    expect(redact({ input: ['embed this', 'and this'] })).toEqual({ input: CONTENT });
  });

  it('drops `content`', () => {
    expect(redact({ role: 'user', content: 'what I typed' })).toEqual({ role: 'user', content: CONTENT });
  });

  it('drops `choices`', () => {
    expect(redact({ choices: [{ index: 0, message: { content: 'the answer' } }] })).toEqual({ choices: CONTENT });
  });

  it('drops `delta`', () => {
    expect(redact({ index: 0, delta: { content: 'tok' } })).toEqual({ index: 0, delta: CONTENT });
  });

  it('drops `text`', () => {
    expect(redact({ text: 'a completion, or an upstream body quoting one' })).toEqual({ text: CONTENT });
  });

  it('drops `completion`', () => {
    expect(redact({ completion: 'what the model said' })).toEqual({ completion: CONTENT });
  });

  it('drops `embedding`', () => {
    expect(redact({ embedding: [0.1, 0.2] })).toEqual({ embedding: CONTENT });
  });

  it('drops content nested under any key, at any depth', () => {
    expect(redact({ req: { graphql: { variables: { content: 'a chat message' } } } })).toEqual({
      req: { graphql: { variables: { content: CONTENT } } },
    });
  });

  it('drops content case-insensitively', () => {
    expect(redact({ Messages: [], PROMPT: 'x' })).toEqual({ Messages: CONTENT, PROMPT: CONTENT });
  });

  it('matches content keys exactly, so the fields merely named after them survive', () => {
    // The reason the two lists have different matching rules. Substring
    // matching would take `contextLength` for `text`, `contentType` and
    // `contentLength` for `content`, and `promptVersion` for `prompt` — and the
    // first three are most of what an operational log is for. Redacting them
    // would be a reason to turn the sanitiser off.
    expect(
      redact({
        contextLength: 262144,
        contentType: 'application/json',
        contentLength: 410,
        promptVersion: 3,
        finishReason: 'stop',
      }),
    ).toEqual({
      contextLength: 262144,
      contentType: 'application/json',
      contentLength: 410,
      promptVersion: 3,
      finishReason: 'stop',
    });
  });

  it('leaves the token counts to the credential list, which already masks them', () => {
    // Not this change's doing and not this change's to undo: `token` is in
    // `DEFAULT_SENSITIVE_KEYS` and matches as a substring, so the counts have
    // read `[REDACTED]` since that list was written. Pinned here because the
    // test above would otherwise look like it was asserting the opposite.
    expect(redact({ promptTokens: 12, completionTokens: 34 })).toEqual({
      promptTokens: '[REDACTED]',
      completionTokens: '[REDACTED]',
    });
  });

  it('names every field the published pages rely on', () => {
    // `/privacy` §13 says request and response content, not some of it. This is
    // the row `docs/legal/traceability.md` in the landing repository points at,
    // so shrinking the list has to be a deliberate edit here.
    expect([...DEFAULT_CONTENT_KEYS].sort()).toEqual([
      'choices',
      'completion',
      'content',
      'delta',
      'embedding',
      'input',
      'messages',
      'prompt',
      'text',
    ]);
  });
});
