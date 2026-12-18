import { describe, expect, it } from 'vitest';
import { computeCostMicros, tokensPerSecond } from './pricing.js';

const PRICING = { promptPer1mMicros: 280_000, completionPer1mMicros: 420_000 };

describe('computeCostMicros', () => {
  it('prices prompt and completion tokens per million', () => {
    // 1M prompt tokens at 280000 micros/M plus 1M completion at 420000/M.
    expect(computeCostMicros({ promptTokens: 1_000_000, completionTokens: 1_000_000 }, PRICING)).toBe(700_000);
  });

  it('rounds the total up, so a metered request is never free', () => {
    // 1 × 0.28 + 1 × 0.42 = 0.7 micro-USD.
    expect(computeCostMicros({ promptTokens: 1, completionTokens: 1 }, PRICING)).toBe(1);
  });

  it('rounds the sum once rather than each side separately', () => {
    const together = computeCostMicros({ promptTokens: 5, completionTokens: 5 }, PRICING);
    const separately =
      computeCostMicros({ promptTokens: 5, completionTokens: 0 }, PRICING) +
      computeCostMicros({ promptTokens: 0, completionTokens: 5 }, PRICING);

    expect(together).toBe(4);
    expect(separately).toBe(5);
  });

  it('is zero for a request that consumed nothing', () => {
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0 }, PRICING)).toBe(0);
  });

  it('is free when the model is priced at zero', () => {
    const free = { promptPer1mMicros: 0, completionPer1mMicros: 0 };

    expect(computeCostMicros({ promptTokens: 10_000, completionTokens: 10_000 }, free)).toBe(0);
  });

  it('ignores negative counts rather than crediting them back', () => {
    expect(computeCostMicros({ promptTokens: -100, completionTokens: 1_000_000 }, PRICING)).toBe(420_000);
  });

  it('stays exact at realistic volumes', () => {
    // A 128k-token prompt with a 4k answer: exercised as one integer product.
    expect(computeCostMicros({ promptTokens: 131_072, completionTokens: 4_096 }, PRICING)).toBe(
      Math.ceil((131_072 * 280_000 + 4_096 * 420_000) / 1_000_000),
    );
  });
});

/**
 * The audio unit (SUP-1128): micro-USD per second, in the same sum and under the
 * same single `ceil`.
 */
describe('computeCostMicros, per second of audio', () => {
  /** $0.006 a minute — the figure Whisper pricing is usually quoted at. */
  const AUDIO = { promptPer1mMicros: 0, completionPer1mMicros: 0, audioPerSecondMicros: 100 };

  it('prices a transcription by its seconds', () => {
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds: 30 }, AUDIO)).toBe(3_000);
  });

  it('rounds a fractional second up once, rather than rounding the seconds first', () => {
    // 3.52 s × 100 micros = 352 exactly; 3.521 s = 352.1 → 353.
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds: 3.52 }, AUDIO)).toBe(352);
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds: 3.521 }, AUDIO)).toBe(353);
  });

  it('costs nothing on a model that serves no audio route, whatever the seconds say', () => {
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds: 30 }, PRICING)).toBe(0);
  });

  it('leaves a token-metered request unpriced for audio it never had', () => {
    expect(
      computeCostMicros({ promptTokens: 1_000_000, completionTokens: 0 }, { ...PRICING, audioPerSecondMicros: 100 }),
    ).toBe(280_000);
  });

  it('never charges for a negative duration', () => {
    expect(computeCostMicros({ promptTokens: 0, completionTokens: 0, audioSeconds: -10 }, AUDIO)).toBe(0);
  });
});

describe('tokensPerSecond', () => {
  it('reports the generation rate', () => {
    expect(tokensPerSecond(100, 2_000)).toBe(50);
  });

  it('is null when there is nothing to divide', () => {
    expect(tokensPerSecond(0, 2_000)).toBeNull();
    expect(tokensPerSecond(100, 0)).toBeNull();
  });

  it('is null when no first token was timed, rather than a rate over the whole latency', () => {
    // A request that was not streamed: counting prefill as generation reported a
    // model that got slower the longer the prompt was (SUP-424).
    expect(tokensPerSecond(12, null)).toBeNull();
  });

  it('says nothing about a two-token completion instead of 2000 tok/s', () => {
    // The row from production: 2 tokens, one millisecond after the first one.
    expect(tokensPerSecond(2, 1)).toBeNull();
  });

  it('needs a window the wall clock can resolve', () => {
    expect(tokensPerSecond(400, 24)).toBeNull();
    expect(tokensPerSecond(400, 25)).toBe(16_000);
  });

  it('needs enough tokens that the first one is not most of the sample', () => {
    expect(tokensPerSecond(3, 1_000)).toBeNull();
    expect(tokensPerSecond(4, 1_000)).toBe(4);
  });
});
