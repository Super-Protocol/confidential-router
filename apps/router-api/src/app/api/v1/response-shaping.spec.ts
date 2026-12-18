import { describe, expect, it } from 'vitest';
import type { GatewayContext } from './gateway.types.js';
import {
  deltaTextOf,
  finishReasonOf,
  hasAssistantOutput,
  readUsage,
  shapeResponse,
  shapeTranscription,
  upstreamAudioSeconds,
} from './response-shaping.js';

const context = {
  generationId: 'gen-01J6TEST',
  model: { id: 'meta/llama-3.3-70b-instruct:tdx', endpoint: { name: 'llama-33-70b' } },
} as GatewayContext;

const extension = { costMicros: 5_450, endpoint: 'llama-33-70b', evidenceDigest: 'sha256/abc' };

describe('readUsage', () => {
  it('reads the OpenAI usage block', () => {
    expect(readUsage({ usage: { prompt_tokens: 11, completion_tokens: 7 } })).toEqual({
      promptTokens: 11,
      completionTokens: 7,
    });
  });

  it('treats a half-reported block as zero on the missing side', () => {
    expect(readUsage({ usage: { prompt_tokens: 11 } })).toEqual({ promptTokens: 11, completionTokens: 0 });
  });

  it('is null when the backend reported nothing usable', () => {
    expect(readUsage({})).toBeNull();
    expect(readUsage({ usage: null })).toBeNull();
    expect(readUsage({ usage: { total_tokens: 18 } })).toBeNull();
    expect(readUsage({ usage: { prompt_tokens: 'many' } })).toBeNull();
  });
});

describe('deltaTextOf', () => {
  it('reads streaming deltas, non-streaming messages and legacy text', () => {
    expect(deltaTextOf({ choices: [{ delta: { content: 'Hel' } }] })).toBe('Hel');
    expect(deltaTextOf({ choices: [{ message: { content: 'Hello' } }] })).toBe('Hello');
    expect(deltaTextOf({ choices: [{ text: 'Hello' }] })).toBe('Hello');
  });

  it('is empty for a chunk with no text — a role opener or a tool call', () => {
    expect(deltaTextOf({ choices: [{ delta: { role: 'assistant' } }] })).toBe('');
    expect(deltaTextOf({ choices: [] })).toBe('');
    expect(deltaTextOf({})).toBe('');
  });
});

describe('hasAssistantOutput', () => {
  const chunk = (delta: Record<string, unknown>) => ({ choices: [{ index: 0, delta, finish_reason: null }] });

  it('is true for a text delta', () => {
    expect(hasAssistantOutput(chunk({ content: 'Hello' }))).toBe(true);
  });

  it('is true for a tool call, which streams no content at all', () => {
    // The whole of SUP-424's missing time-to-first-token: an agent's turn opens
    // with `tool_calls` and never sets `content`.
    const toolCall = chunk({
      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '' } }],
    });

    expect(hasAssistantOutput(toolCall)).toBe(true);
  });

  it('is true for reasoning, under either spelling', () => {
    expect(hasAssistantOutput(chunk({ reasoning_content: 'Let me think' }))).toBe(true);
    expect(hasAssistantOutput(chunk({ reasoning: 'Let me think' }))).toBe(true);
  });

  it('is true for a refusal and for a legacy text completion', () => {
    expect(hasAssistantOutput(chunk({ refusal: 'I cannot help with that.' }))).toBe(true);
    expect(hasAssistantOutput({ choices: [{ index: 0, text: 'Hello' }] })).toBe(true);
  });

  it('is false for the opener, which announces the role before anything is generated', () => {
    expect(hasAssistantOutput(chunk({ role: 'assistant', content: '' }))).toBe(false);
    expect(hasAssistantOutput(chunk({ tool_calls: [] }))).toBe(false);
  });

  it('is false for a chunk that carries no choices', () => {
    expect(hasAssistantOutput({ choices: [], usage: { completion_tokens: 7 } })).toBe(false);
    expect(hasAssistantOutput({})).toBe(false);
    expect(hasAssistantOutput(null)).toBe(false);
  });
});

describe('finishReasonOf', () => {
  it('reads the first reason present, and null while the stream runs', () => {
    expect(finishReasonOf({ choices: [{ finish_reason: 'stop' }] })).toBe('stop');
    expect(finishReasonOf({ choices: [{ finish_reason: null }] })).toBeNull();
    expect(finishReasonOf({})).toBeNull();
  });
});

describe('shapeResponse', () => {
  it('replaces the backend identity with the router s', () => {
    const shaped = shapeResponse({ id: 'chatcmpl-upstream', model: 'vllm/llama-3.3-70b' }, context, null);

    expect(shaped.id).toBe('gen-01J6TEST');
    expect(shaped.model).toBe('meta/llama-3.3-70b-instruct:tdx');
  });

  it('does not invent fields the backend did not send', () => {
    const shaped = shapeResponse({ object: 'list' }, context, null);

    expect(shaped).toEqual({ object: 'list' });
  });

  it('puts the extension fields inside usage, where OpenAI SDKs ignore them', () => {
    const shaped = shapeResponse({ usage: { prompt_tokens: 11, completion_tokens: 7 } }, context, extension);

    expect(shaped.usage).toEqual({
      prompt_tokens: 11,
      completion_tokens: 7,
      total_tokens: 18,
      cost_micros: 5_450,
      endpoint: 'llama-33-70b',
      evidence_digest: 'sha256/abc',
    });
  });

  it('keeps a total the backend reported rather than recomputing it', () => {
    const shaped = shapeResponse(
      { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 20 } },
      context,
      extension,
    );

    expect((shaped.usage as { total_tokens: number }).total_tokens).toBe(20);
  });

  it('records the absence of evidence as null, never as a verdict', () => {
    const shaped = shapeResponse({ usage: { prompt_tokens: 1, completion_tokens: 1 } }, context, {
      ...extension,
      evidenceDigest: null,
    });

    expect((shaped.usage as { evidence_digest: unknown }).evidence_digest).toBeNull();
    expect(JSON.stringify(shaped)).not.toMatch(/verified|valid|trusted/i);
  });

  it('leaves choices untouched', () => {
    const choices = [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }];
    const shaped = shapeResponse({ id: 'x', choices }, context, null);

    expect(shaped.choices).toEqual(choices);
  });
});

/**
 * The transcription shapes (SUP-1128).
 *
 * One body in — the `verbose_json` the router asks every upstream for — and
 * three out. The property under test is that the trust claim survives all three:
 * the digest is in `usage` for the two JSON shapes, and the `text` shape, which
 * has nowhere to put it, says so by carrying no body for it at all — the caller
 * sets the header instead.
 */
describe('shapeTranscription', () => {
  const verbose = {
    task: 'transcribe',
    language: 'english',
    duration: 3.52,
    text: 'Hello there.',
    segments: [{ id: 0, start: 0, end: 3.52, text: 'Hello there.' }],
  };

  const usage = { ...extension, audioSeconds: 3.52 };

  it('keeps the whole upstream object for verbose_json, with the router’s usage on it', () => {
    const shaped = shapeTranscription({ ...verbose }, 'verbose_json', usage);

    expect(shaped.text).toBeNull();
    expect(shaped.json).toMatchObject({ language: 'english', segments: verbose.segments });
    expect(shaped.json?.usage).toEqual({
      audio_seconds: 3.52,
      cost_micros: 5_450,
      endpoint: 'llama-33-70b',
      evidence_digest: 'sha256/abc',
    });
  });

  it('reduces to { text, usage } for the default json shape', () => {
    const shaped = shapeTranscription({ ...verbose }, 'json', usage);

    expect(Object.keys(shaped.json ?? {})).toEqual(['text', 'usage']);
    expect(shaped.json?.text).toBe('Hello there.');
  });

  it('answers the transcript alone for text, leaving the digest to the header', () => {
    const shaped = shapeTranscription({ ...verbose }, 'text', usage);

    expect(shaped.json).toBeNull();
    expect(shaped.text).toBe('Hello there.');
  });

  it('records the absence of evidence as null, never as a verdict', () => {
    const shaped = shapeTranscription({ ...verbose }, 'json', { ...usage, evidenceDigest: null });

    const reported = (shaped.json as { usage: { evidence_digest: unknown } }).usage;
    expect(reported.evidence_digest).toBeNull();
    expect(JSON.stringify(shaped)).not.toMatch(/verified|valid|trusted/i);
  });

  it('reads an upstream that answered without a transcript as an empty one', () => {
    expect(shapeTranscription({}, 'text', { ...usage, audioSeconds: 0 }).text).toBe('');
    expect(shapeTranscription({}, 'json', { ...usage, audioSeconds: 0 }).json?.text).toBe('');
  });
});

describe('upstreamAudioSeconds', () => {
  it('reads the duration a verbose_json body reports', () => {
    expect(upstreamAudioSeconds({ duration: 3.5219 })).toBe(3.522);
  });

  /**
   * An external endpoint is somebody else's model server, so a figure the meter
   * would bill on is checked rather than trusted: null sends the caller to the
   * container-header fallback.
   */
  it('refuses a duration that is absent, negative, infinite or not a number', () => {
    for (const duration of [undefined, null, 0, -1, Number.POSITIVE_INFINITY, Number.NaN, '12']) {
      expect(upstreamAudioSeconds({ duration })).toBeNull();
    }
    expect(upstreamAudioSeconds(null)).toBeNull();
  });
});
