import { describe, expect, it } from 'vitest';
import {
  type AudioUpload,
  encodeMultipart,
  MAX_AUDIO_UPLOAD_BYTES,
  parseAudioUpload,
  type RawUpstreamBody,
  rewriteUploadFields,
} from './audio-upload.js';
import { OpenAiApiError } from './openai-error.js';

/**
 * The transcription upload, read and re-emitted (SUP-1128).
 *
 * The property that matters most here is byte fidelity: the audio part has to
 * come out of `rewriteUploadFields` as exactly the bytes that went in, including
 * the ones that look like structure — a payload containing the boundary string,
 * a `\r\n` run, or a NUL. A parser that normalised any of that would corrupt
 * every recording that happened to contain it, and the corruption would reach a
 * transcriber one hop away rather than a test.
 */

const BOUNDARY = '----WebKitFormBoundary7MA4YWxkTrZu0gW';

interface Part {
  name: string;
  filename?: string;
  contentType?: string;
  body: Buffer | string;
}

/** A body in the shape an OpenAI SDK or `curl -F` sends. */
function body(parts: Part[], boundary = BOUNDARY): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const disposition =
      `Content-Disposition: form-data; name="${part.name}"` +
      (part.filename ? `; filename="${part.filename}"` : '') +
      (part.contentType ? `\r\nContent-Type: ${part.contentType}` : '');
    chunks.push(
      Buffer.from(`--${boundary}\r\n${disposition}\r\n\r\n`, 'utf8'),
      Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, 'utf8'),
      Buffer.from('\r\n', 'utf8'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

const contentType = `multipart/form-data; boundary=${BOUNDARY}`;

/** A rewritten body read back through the parser, which is the round trip under test. */
function reparse(rewritten: RawUpstreamBody): AudioUpload {
  return parseAudioUpload(rewritten.contentType, rewritten.bytes);
}

describe('parseAudioUpload', () => {
  it('reads the text fields and keeps the file part as the bytes it arrived as', () => {
    const audio = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x0d, 0x0a, 0x00]);
    const upload = parseAudioUpload(
      contentType,
      body([
        { name: 'model', body: 'whisper-large-v3-turbo' },
        { name: 'language', body: 'en' },
        { name: 'file', filename: 'sample.wav', contentType: 'audio/wav', body: audio },
      ]),
    );

    expect(upload.fields).toEqual({ model: 'whisper-large-v3-turbo', language: 'en' });
    expect(upload.file?.filename).toBe('sample.wav');
    expect(upload.file?.bytes.equals(audio)).toBe(true);
  });

  it('accepts a quoted boundary and one the client chose with punctuation in it', () => {
    const odd = "abc-123:_'()+,./=?";
    const upload = parseAudioUpload(
      `multipart/form-data; boundary="${odd}"`,
      body([{ name: 'model', body: 'whisper' }], odd),
    );

    expect(upload.boundary).toBe(odd);
    expect(upload.fields.model).toBe('whisper');
  });

  it('refuses a content type that is not multipart, or carries no boundary', () => {
    for (const header of [undefined, 'application/json', 'multipart/form-data', 'multipart/form-data; boundary=']) {
      expect(() => parseAudioUpload(header, Buffer.alloc(0))).toThrowError(
        expect.objectContaining({ code: 'invalid_multipart', status: 400 }),
      );
    }
  });

  /**
   * Strictness is the point: there is another multipart parser one hop
   * downstream, and a lenient reader here is how the two come to disagree about
   * where the parts are.
   */
  it('refuses a body that does not start with its boundary, or ends inside a part', () => {
    const whole = body([{ name: 'model', body: 'whisper' }]);

    expect(() => parseAudioUpload(contentType, Buffer.concat([Buffer.from('junk'), whole]))).toThrowError(
      OpenAiApiError,
    );
    expect(() => parseAudioUpload(contentType, whole.subarray(0, whole.length - 30))).toThrowError(OpenAiApiError);
  });

  it('refuses a part with no header block', () => {
    const truncated = Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="model"\r\n`, 'utf8');

    expect(() => parseAudioUpload(contentType, truncated)).toThrowError(OpenAiApiError);
  });

  it('refuses more parts than any honest client sends', () => {
    const many = Array.from({ length: 65 }, (_, index) => ({ name: `field-${index}`, body: 'x' }));

    expect(() => parseAudioUpload(contentType, body(many))).toThrowError(
      expect.objectContaining({ code: 'invalid_multipart' }),
    );
  });

  /**
   * A long field is recorded as absent rather than copied: the router reads
   * `model`, `response_format` and `language` and nothing else, and a megabyte
   * of someone's `prompt` has no business in a map this process holds.
   */
  it('does not read a text field longer than the fields it needs', () => {
    const upload = parseAudioUpload(
      contentType,
      body([
        { name: 'prompt', body: 'x'.repeat(5000) },
        { name: 'model', body: 'whisper' },
      ]),
    );

    expect(upload.fields.prompt).toBe('');
    expect(upload.fields.model).toBe('whisper');
  });
});

describe('rewriteUploadFields', () => {
  it('replaces the named fields and leaves the audio byte-identical', () => {
    // Bytes that look like structure: the boundary itself, a CRLF run and a NUL.
    const audio = Buffer.concat([
      Buffer.from('ID3'),
      Buffer.from(`--${BOUNDARY}`, 'utf8'),
      Buffer.from([0x00, 0x0d, 0x0a, 0x0d, 0x0a]),
      Buffer.from('tail'),
    ]);
    const upload = parseAudioUpload(
      contentType,
      body([
        { name: 'model', body: 'whisper-large-v3-turbo' },
        { name: 'response_format', body: 'text' },
        { name: 'file', filename: 'a.mp3', contentType: 'audio/mpeg', body: audio },
      ]),
    );

    const rewritten = rewriteUploadFields(upload, {
      model: 'Systran/faster-whisper-large-v3',
      response_format: 'verbose_json',
    });
    const reread = reparse(rewritten);

    expect(rewritten.contentType).toBe(contentType);
    expect(reread.fields).toEqual({ model: 'Systran/faster-whisper-large-v3', response_format: 'verbose_json' });
    expect(reread.file?.filename).toBe('a.mp3');
    expect(reread.file?.bytes.equals(audio)).toBe(true);
  });

  it('appends a field the client did not send', () => {
    const upload = parseAudioUpload(contentType, body([{ name: 'model', body: 'whisper' }]));

    const reread = reparse(rewriteUploadFields(upload, { model: 'upstream-name', response_format: 'verbose_json' }));

    expect(reread.fields).toEqual({ model: 'upstream-name', response_format: 'verbose_json' });
  });

  /** A field part's own headers travel with it; only the value moves. */
  it('keeps a text part’s own content type', () => {
    const upload = parseAudioUpload(
      contentType,
      body([{ name: 'model', contentType: 'text/plain; charset=utf-8', body: 'whisper' }]),
    );

    const rewritten = rewriteUploadFields(upload, { model: 'upstream-name' });

    expect(rewritten.bytes.toString('utf8')).toContain('Content-Type: text/plain; charset=utf-8');
  });

  /**
   * A form with the same field twice used to come out with the rewritten value
   * *and* the client's original, leaving the upstream to choose — and the one it
   * did not choose is the only name it knows the model by.
   */
  it('emits one part per rewritten field, however many the client sent', () => {
    const upload = parseAudioUpload(
      contentType,
      body([
        { name: 'model', body: 'first' },
        { name: 'response_format', body: 'text' },
        { name: 'model', body: 'second' },
        { name: 'file', filename: 'a.wav', body: Buffer.from('RIFFaudio') },
      ]),
    );

    const rewritten = rewriteUploadFields(upload, { model: 'upstream-name', response_format: 'verbose_json' });

    expect(rewritten.bytes.toString('utf8').match(/name="model"/g)).toHaveLength(1);
    expect(rewritten.bytes.toString('utf8')).not.toContain('first');
    expect(rewritten.bytes.toString('utf8')).not.toContain('second');
    expect(reparse(rewritten).fields).toEqual({ model: 'upstream-name', response_format: 'verbose_json' });
  });

  it('never rewrites the file part, even when its field name is one of the rewrites', () => {
    const upload = parseAudioUpload(
      contentType,
      body([{ name: 'model', filename: 'model.wav', body: Buffer.from('RIFFaudio') }]),
    );

    const reread = reparse(rewriteUploadFields(upload, { model: 'upstream-name' }));

    expect(reread.file?.bytes.toString('utf8')).toBe('RIFFaudio');
    expect(reread.fields.model).toBe('upstream-name');
  });
});

describe('encodeMultipart', () => {
  it('round-trips a body this module parsed', () => {
    const original = body([
      { name: 'model', body: 'whisper' },
      { name: 'file', filename: 'a.wav', contentType: 'audio/wav', body: Buffer.from('RIFF....WAVE') },
    ]);

    const upload = parseAudioUpload(contentType, original);

    expect(encodeMultipart(upload.parts, upload.boundary).equals(original)).toBe(true);
  });
});

describe('MAX_AUDIO_UPLOAD_BYTES', () => {
  /** The figure the parent epic set, and the one the 413 message quotes. */
  it('is the 25 MiB the route advertises', () => {
    expect(MAX_AUDIO_UPLOAD_BYTES).toBe(26_214_400);
  });
});
