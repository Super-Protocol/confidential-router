import { openAiErrors } from './openai-error.js';

/**
 * How long `POST /v1/audio/transcriptions` may take, and how much audio it
 * accepts — one derivation, so the two can no longer contradict each other
 * (SUP-1143).
 *
 * The route is synchronous: there is no stream, the upstream flushes headers and
 * body together, and so the deadline `postToUpstream` arms is the time to the
 * *whole* transcript rather than the time to a first token it is everywhere else.
 * Left at the chat default that meant the route advertised a 25 MiB upload limit
 * and silently enforced a duration one — about 245 s of audio on the deployment
 * SUP-1129 measured, moving with the model, the thread count and the node, and
 * reported to the caller as `504 upstream_timeout`, which reads like a backend
 * fault for a request that was valid by the published contract.
 *
 * Two changes, and they are the same decision taken from both ends:
 *
 * 1. **The deadline is a function of the audio**, not of a chat default
 *    ({@link transcriptionDeadlineMs}). Audio is metered per second, so the
 *    patience it is owed is measured in seconds too.
 * 2. **Audio the deadline cannot serve is refused at admission**
 *    ({@link assertTranscribableLength}), where `stream` and the subtitle formats
 *    are refused — a fast, honest `400` naming the ceiling instead of a two-minute
 *    wait for an error about somebody else's backend.
 *
 * What is deliberately *not* here is a deadline derived from the upload ceiling.
 * 25 MiB is 13 minutes of 16 kHz mono WAV and the better part of an hour of MP3,
 * so bytes imply a duration only once a bitrate is assumed — which is why the
 * ceiling this route states is a duration and the byte limit keeps its own,
 * separate job of bounding what one request buffers.
 */

/** `config.transcription`, as the two functions below read it. */
export interface TranscriptionLimits {
  /** Longest recording one request may carry, in seconds of audio. */
  maxAudioSeconds: number;
  /** Declared worst case: wall-clock seconds per second of audio. */
  realTimeFactor: number;
  /** The fixed cost of a request, in ms, before any audio is decoded. */
  startupAllowance: number;
}

/**
 * Refuses a recording longer than this router transcribes, before anything is
 * forwarded.
 *
 * `null` — a container this router cannot read a duration out of — is **served**,
 * not refused. The duration read here is the one `audio-duration.ts` performs for
 * the meter: container headers only, five formats, and an honest `null` for
 * anything else. Refusing what it cannot measure would turn a reader gap into a
 * client-visible failure for uploads the route handles perfectly well today; such
 * a request simply gets the full worst-case deadline instead
 * ({@link transcriptionDeadlineMs}).
 *
 * The header fields it reads are chosen by whoever posted the file, as the meter's
 * own notes say at more length. That cuts the right way here: a file claiming more
 * audio than it can hold is refused, and one claiming less is served under a
 * shorter deadline. Neither buys anything.
 *
 * Called from the gateway rather than from `GatewayPolicyService`, where the
 * route's other admission refusals live, because this one is the only check that
 * needs the *bytes*: policy resolves a transcription from the form's text fields,
 * and the duration is in the file part.
 */
export function assertTranscribableLength(audioSeconds: number | null, limits: TranscriptionLimits): void {
  if (audioSeconds === null || audioSeconds <= limits.maxAudioSeconds) {
    return;
  }
  throw openAiErrors.audioTooLong(
    `This router transcribes at most ${describeLimit(limits.maxAudioSeconds)} of audio in one request, and this ` +
      `upload is ${describeUpload(audioSeconds)} long. Nothing was sent to the model. Split the recording and ` +
      'transcribe it in parts.',
  );
}

/**
 * The deadline for one transcription: what the audio needs, never less than what
 * the leg already allowed.
 *
 * `max`, not a replacement, and the floor is the point. A short clip keeps the
 * leg's own patience — a 10 s voice note is given the configured 125 s rather than
 * the 40 s its length alone implies — because the fixed cost of a request is not
 * the only thing between it and an answer: a CPU upstream serves a handful of
 * threads, and a short clip queued behind a long one waits for the long one.
 * Tightening that would turn a queue into a timeout for requests that succeed
 * today.
 *
 * Above the floor the figure is the audio's: `startupAllowance + seconds ×
 * realTimeFactor`, the deployment's declared worst case for this recording. A
 * recording whose duration this router cannot read is given what the ceiling it
 * just admitted would need, which is the most this route ever waits.
 */
export function transcriptionDeadlineMs(input: {
  /** `connectTimeout + readTimeout` of whichever leg will carry the request. */
  legTimeoutMs: number;
  /** The upload's container-header duration, or null when none could be read. */
  audioSeconds: number | null;
  limits: TranscriptionLimits;
}): number {
  const { legTimeoutMs, audioSeconds, limits } = input;
  const seconds = audioSeconds ?? limits.maxAudioSeconds;
  const needed = limits.startupAllowance + Math.ceil(seconds * limits.realTimeFactor * 1000);
  return Math.max(legTimeoutMs, needed);
}

/**
 * The longest this route will ever wait: the deadline of the longest recording
 * it admits.
 *
 * Every hop in front of the upstream has to be at least this patient, or the
 * deadline derived per request never gets to fire and the caller is answered by
 * whichever hop gave up first. The one that did is the **egress sidecar** — its
 * transport allowed five minutes for an upstream's response headers, which a
 * synchronous transcription flushes with the finished transcript — so
 * `sidecar-config.ts` renders this figure into the gatekeeper config it writes
 * (`defaults.responseHeaderTimeout`) and the two can no longer disagree either.
 *
 * Same arithmetic as {@link transcriptionDeadlineMs} with an unknown duration,
 * and deliberately the same function: two expressions of "the worst case" would
 * be two numbers to keep in step.
 */
export function worstCaseTranscriptionDeadlineMs(legTimeoutMs: number, limits: TranscriptionLimits): number {
  return transcriptionDeadlineMs({ legTimeoutMs, audioSeconds: null, limits });
}

/**
 * What a caller is told when a transcription does run out of deadline.
 *
 * The generic message — "the model backend did not start answering within 125s" —
 * is true of a chat completion and misleading here twice over: this route's
 * upstream never "starts answering", because the answer is one body, and the
 * number names a chat deadline rather than this route's promise. So the
 * transcription path says what actually happened and what the limit is, which is
 * the sentence SUP-1143 asked for in place of one that blames the backend.
 */
export function transcriptionTimeoutMessage(
  input: { audioSeconds: number | null; deadlineMs: number; limits: TranscriptionLimits },
  modelId: string,
): string {
  const { audioSeconds, deadlineMs, limits } = input;
  const subject = audioSeconds === null ? 'this upload' : `${describeUpload(audioSeconds)} of audio`;
  return (
    `The endpoint serving model "${modelId}" did not finish transcribing ${subject} within ` +
    `${Math.round(deadlineMs / 1000)} s. This router transcribes at most ` +
    `${describeLimit(limits.maxAudioSeconds)} of audio in one request; a shorter recording, or the same one split ` +
    'into parts, is the request to retry.'
  );
}

/**
 * The configured ceiling, in seconds and — above two minutes — with the gloss a
 * caller actually thinks in: `300 s (5 minutes)`.
 *
 * Seconds first because that is the unit the refusal compares in and the unit
 * `max_audio_seconds` publishes; the gloss because a deployment configures a round
 * number of minutes and "300 s" alone is the spelling nobody compares against
 * their own recording.
 */
function describeLimit(seconds: number): string {
  if (seconds < 120) {
    return `${seconds} s`;
  }
  const minutes = seconds / 60;
  return `${seconds} s (${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} minutes)`;
}

/**
 * The upload's own duration, in the same unit and **never rounded to the
 * ceiling's value**: a 300.4 s recording refused against a 300 s limit has to read
 * as longer than it, or the refusal reads as a contradiction.
 */
function describeUpload(seconds: number): string {
  return `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(3))} s`;
}
