import { describe, expect, it } from 'vitest';
import { OpenAiApiError } from './openai-error.js';
import {
  assertTranscribableLength,
  type TranscriptionLimits,
  transcriptionDeadlineMs,
  transcriptionTimeoutMessage,
  worstCaseTranscriptionDeadlineMs,
} from './transcription-limits.js';

/**
 * SUP-1143: the route advertised a 25 MiB upload and enforced an undeclared
 * duration ceiling — roughly 245 s of audio on the deployment SUP-1129 measured,
 * moving with the model, the thread count and the node. These are the two halves
 * of making the enforced limit the declared one.
 */

/** The schema defaults, which is the configuration every deployment starts from. */
const LIMITS: TranscriptionLimits = { maxAudioSeconds: 300, realTimeFactor: 1, startupAllowance: 30_000 };

/** The external leg's configured deadline on production: `5s + 120s`. */
const LEG_MS = 125_000;

describe('the ceiling on one recording', () => {
  it('serves audio inside it', () => {
    expect(() => assertTranscribableLength(300, LIMITS)).not.toThrow();
    expect(() => assertTranscribableLength(0.4, LIMITS)).not.toThrow();
  });

  it('refuses a longer recording as a 400 the client can act on, naming the limit', () => {
    let refusal: OpenAiApiError | null = null;
    try {
      assertTranscribableLength(820, LIMITS);
    } catch (error) {
      refusal = error as OpenAiApiError;
    }

    // A 400, not the 413 a size refusal is: this route's binding limit is time,
    // and the fix is to split the recording rather than to compress it.
    expect(refusal?.status).toBe(400);
    expect(refusal?.code).toBe('audio_too_long');
    expect(refusal?.param).toBe('file');
    expect(refusal?.message).toContain('at most 300 s (5 minutes)');
    expect(refusal?.message).toContain('820 s');
    // The sentence the issue asked for: what the router does, not what the
    // backend failed to do.
    expect(refusal?.message).toMatch(/Nothing was sent to the model/);
  });

  /**
   * The figures are compared in seconds, so they are printed in seconds: rounding
   * 300.4 s to "5 minutes" against a ceiling of "5 minutes" would read as a
   * refusal contradicting itself.
   */
  it('prints a recording just over the ceiling as longer than it', () => {
    let refusal: OpenAiApiError | null = null;
    try {
      assertTranscribableLength(300.4, LIMITS);
    } catch (error) {
      refusal = error as OpenAiApiError;
    }

    expect(refusal?.message).toContain('at most 300 s');
    expect(refusal?.message).toContain('300.4 s');
  });

  /**
   * A container this router has no reader for — WebM from a browser, say — is
   * served, not refused. The duration read is the meter's own container-header
   * read, and turning a reader gap into a client-visible 400 would refuse uploads
   * the route handles perfectly well today.
   */
  it('serves an upload whose duration it cannot read', () => {
    expect(() => assertTranscribableLength(null, LIMITS)).not.toThrow();
  });
});

describe('the deadline one transcription is given', () => {
  it('is what the audio needs: the startup allowance plus the declared worst case', () => {
    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 240, limits: LIMITS })).toBe(270_000);
    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 300, limits: LIMITS })).toBe(330_000);
  });

  /**
   * The failing row of the SUP-1129 table: 300 s of audio decoded in 172.9 s
   * direct, and the request died at the 125 s the chat default allowed. The same
   * request now has 330 s.
   */
  it('covers the sample that used to answer 504 on a healthy upstream', () => {
    const deadline = transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 300, limits: LIMITS });

    expect(deadline).toBeGreaterThan(172_900);
  });

  /**
   * The floor, and it is the point: a short clip keeps the leg's own patience.
   * A CPU upstream serves a few threads, so a voice note queued behind a long
   * recording waits for the long one — tightening that would turn a queue into a
   * timeout for requests that succeed today.
   */
  it('never gives a short clip less than the leg already allowed', () => {
    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 10, limits: LIMITS })).toBe(LEG_MS);
    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 0.5, limits: LIMITS })).toBe(LEG_MS);
  });

  it('gives an unreadable container what the ceiling it just admitted would need', () => {
    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: null, limits: LIMITS })).toBe(330_000);
  });

  it('scales with a deployment that declares a slower upstream', () => {
    const slow: TranscriptionLimits = { ...LIMITS, realTimeFactor: 2 };

    expect(transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: 300, limits: slow })).toBe(630_000);
  });
});

/**
 * Every hop in front of the upstream has to be at least as patient as the
 * gateway, or the gateway's deadline never fires. The egress sidecar was the one
 * that was not: its transport allowed five minutes for response headers, which a
 * synchronous transcription flushes with the finished transcript, so it answered
 * `502` while the upstream was still decoding (SUP-1143, CTO pre-review of
 * PR #204). `sidecar-config.ts` renders this figure into its config.
 */
describe('the worst case the route ever waits', () => {
  it('is the deadline of the longest recording the route admits', () => {
    expect(worstCaseTranscriptionDeadlineMs(LEG_MS, LIMITS)).toBe(330_000);
    expect(worstCaseTranscriptionDeadlineMs(LEG_MS, { ...LIMITS, maxAudioSeconds: 900, realTimeFactor: 2 })).toBe(
      1_830_000,
    );
  });

  it('is the same number the gateway arms for an upload it cannot measure', () => {
    // One function, so the figure the sidecar is configured with and the figure
    // the gateway waits for cannot drift apart.
    expect(worstCaseTranscriptionDeadlineMs(LEG_MS, LIMITS)).toBe(
      transcriptionDeadlineMs({ legTimeoutMs: LEG_MS, audioSeconds: null, limits: LIMITS }),
    );
  });

  it('never drops below the leg the gateway itself waits on', () => {
    expect(worstCaseTranscriptionDeadlineMs(LEG_MS, { ...LIMITS, maxAudioSeconds: 1, realTimeFactor: 0.1 })).toBe(
      LEG_MS,
    );
  });
});

describe('what a transcription that does run out of deadline says', () => {
  it('names this route’s promise and what was uploaded, not a backend that never answered', () => {
    const message = transcriptionTimeoutMessage(
      { audioSeconds: 290, deadlineMs: 330_000, limits: LIMITS },
      'openai/whisper-large-v3-turbo:snp',
    );

    expect(message).toContain('openai/whisper-large-v3-turbo:snp');
    expect(message).toContain('290 s of audio');
    expect(message).toContain('within 330 s');
    expect(message).toContain('at most 300 s (5 minutes)');
    // The generic wording is what SUP-1143 is about: a route answered in one body
    // has no "started answering" to miss.
    expect(message).not.toContain('did not start answering');
  });

  it('does not claim a duration for an upload it could not read one from', () => {
    const message = transcriptionTimeoutMessage(
      { audioSeconds: null, deadlineMs: 330_000, limits: LIMITS },
      'openai/whisper-large-v3-turbo:snp',
    );

    expect(message).toContain('this upload');
  });
});
