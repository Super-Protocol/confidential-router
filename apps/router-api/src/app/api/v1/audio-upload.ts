import { openAiErrors } from './openai-error.js';

/**
 * The multipart body of `POST /v1/audio/transcriptions`, read and re-emitted
 * without ever decoding the audio (SUP-1128).
 *
 * The route exists because `/v1` is otherwise JSON-only: `express.json` parses
 * every other body and `postToUpstream` serialises it again on the way out. An
 * audio upload cannot go that way — it is up to 25 MiB of opaque bytes with a
 * boundary around them, and round-tripping it through JSON would both corrupt it
 * and double its cost in memory.
 *
 * So this module does the least that still lets the router do its job. It splits
 * the body into parts, reads the *text* fields (admission needs `model`, shaping
 * needs `response_format`), and re-emits the whole thing with two of those fields
 * rewritten — **the file part copied as a subarray of the original buffer**, never
 * re-encoded, never even examined beyond its container header. One parse, one
 * concat, and the audio is the same bytes the client sent.
 *
 * Why a parser here rather than `busboy` or `multer`: what this needs is not
 * "fields and files" but byte-faithful re-emission, which a streaming parser
 * discards by design — it would hand back decoded values and leave the
 * re-encoding, which is the part that has to be exact, to us anyway. The
 * surface it has to accept is correspondingly narrow: one upload from an OpenAI
 * SDK or a `curl -F`, under a hard byte ceiling and a hard part ceiling.
 */

/** The ceiling on one upload, and the `413` a client is told when it is over. */
export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * How many parts one upload may carry.
 *
 * OpenAI's own form has nine documented fields; sixty-four is far past any
 * honest client and still bounds the work a hostile body can ask for, which a
 * byte ceiling alone does not — 25 MiB of empty parts is a lot of parts.
 */
const MAX_PARTS = 64;

/**
 * How much of a text field is read into `fields`.
 *
 * Only the short ones are ever read — `model`, `response_format`, `language` —
 * and a `prompt` is forwarded rather than inspected. Anything longer than this is
 * recorded as the empty string, which makes admission refuse it on its own terms
 * rather than copying an arbitrary amount of someone's form into a map.
 */
const MAX_FIELD_BYTES = 4096;

/** One part of the body, with its own header block kept verbatim. */
export interface MultipartPart {
  /** `name` from `Content-Disposition`, or null when the part declares none. */
  name: string | null;
  /** `filename` from `Content-Disposition`; present on the audio part. */
  filename: string | null;
  /** The part's header block, byte for byte, without its terminating blank line. */
  headers: Buffer;
  /** The part's content, as a view onto the request buffer. */
  body: Buffer;
}

/** A parsed upload: the parts, the text fields, and the file part if there is one. */
export interface AudioUpload {
  /** The boundary the client chose; reused verbatim so the re-emitted body is its own shape. */
  boundary: string;
  parts: MultipartPart[];
  /** Text fields, by name — `model` and `response_format` among them. */
  fields: Record<string, string>;
  /** The first part with a `filename`: the audio itself. */
  file: { filename: string; bytes: Buffer } | null;
}

/** Bytes to forward verbatim, with the content-type that describes them. */
export interface RawUpstreamBody {
  contentType: string;
  bytes: Buffer;
}

/**
 * Parses one `multipart/form-data` body.
 *
 * Every refusal is the same `400 invalid_multipart`: a body this cannot read is a
 * request the client has to fix, and naming which byte offset disagreed would
 * tell an attacker more than it tells a client. The audio is not read, decoded or
 * copied anywhere — `file.bytes` is a view onto `bytes`.
 */
export function parseAudioUpload(contentType: string | undefined, bytes: Buffer): AudioUpload {
  const boundary = boundaryOf(contentType);
  if (!boundary) {
    throw openAiErrors.invalidMultipart('The request must be multipart/form-data with a boundary parameter.');
  }
  const parts = splitParts(bytes, boundary);

  const fields: Record<string, string> = {};
  let file: AudioUpload['file'] = null;
  for (const part of parts) {
    if (part.name === null) {
      continue;
    }
    if (part.filename !== null) {
      file ??= { filename: part.filename, bytes: part.body };
      continue;
    }
    // Longer than a field this router reads is recorded as absent rather than
    // copied: see MAX_FIELD_BYTES.
    fields[part.name] = part.body.length <= MAX_FIELD_BYTES ? part.body.toString('utf8') : '';
  }
  return { boundary, parts, fields, file };
}

/**
 * The upload as the upstream will receive it: the same parts, with the named
 * text fields replaced or appended.
 *
 * Used for exactly two rewrites (`gateway.service.ts`). `model` becomes the name
 * the upstream knows — the same rewrite every other route makes on the JSON body
 * — and `response_format` becomes `verbose_json`, because the meter needs the
 * `duration` only that shape carries and the client's own choice is honoured on
 * the way back out instead (`response-shaping.ts`).
 *
 * The file part is untouched, by construction: it is concatenated from the same
 * subarray `parseAudioUpload` handed back.
 */
export function rewriteUploadFields(upload: AudioUpload, rewrites: Record<string, string>): RawUpstreamBody {
  const written = new Set<string>();
  const parts: MultipartPart[] = [];
  for (const part of upload.parts) {
    const rewrite = part.name !== null && part.filename === null ? rewrites[part.name] : undefined;
    if (rewrite === undefined) {
      parts.push(part);
      continue;
    }
    // Exactly one part per rewritten name, however many the client sent. A form
    // with two `model` fields used to come out with the rewritten one *and* the
    // original, which leaves the upstream to pick — and the one it does not pick
    // is the only name it knows the model by. Last-wins is what
    // `parseAudioUpload` recorded in `fields`, and what admission resolved the
    // model from; the value written here is the router's own either way, so the
    // first part's place in the form is kept and the duplicates are dropped.
    if (written.has(part.name as string)) {
      continue;
    }
    written.add(part.name as string);
    // The part's own headers are kept: a client that sent a `Content-Type` with
    // its `model` field gets the same one forwarded, and only the value moves.
    parts.push({ ...part, body: Buffer.from(rewrite, 'utf8') });
  }
  for (const [name, value] of Object.entries(rewrites)) {
    if (written.has(name)) {
      continue;
    }
    parts.push({
      name,
      filename: null,
      headers: Buffer.from(`Content-Disposition: form-data; name="${name}"`, 'utf8'),
      body: Buffer.from(value, 'utf8'),
    });
  }
  return {
    contentType: `multipart/form-data; boundary=${upload.boundary}`,
    bytes: encodeMultipart(parts, upload.boundary),
  };
}

/** The parts back into a body, in order, with the boundary the client chose. */
export function encodeMultipart(parts: readonly MultipartPart[], boundary: string): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`, 'utf8'), part.headers, CRLF_CRLF, part.body, CRLF);
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(chunks);
}

const CRLF = Buffer.from('\r\n', 'utf8');
const CRLF_CRLF = Buffer.from('\r\n\r\n', 'utf8');

/**
 * The `boundary` parameter of a `multipart/form-data` content type, quoted or
 * not — or null for any other media type.
 *
 * RFC 2046 caps a boundary at 70 characters, and the pattern holds it to the
 * characters the grammar allows: a boundary with a `\r\n` in it would let a
 * caller choose where this parser thinks the parts are.
 */
function boundaryOf(contentType: string | undefined): string | null {
  if (!contentType || !/^multipart\/form-data\s*(;|$)/i.test(contentType.trim())) {
    return null;
  }
  const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s"]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || boundary.length > 70 || !/^[0-9A-Za-z'()+_,\-./:=?]+$/.test(boundary)) {
    return null;
  }
  return boundary;
}

/**
 * Splits the body on its boundary delimiters.
 *
 * Strict about the two things that decide where a part ends: a body starts with
 * `--boundary`, and a part's content runs to the next `CRLF--boundary`. A body
 * that does not is refused rather than guessed at — a lenient multipart reader is
 * how one parser's idea of the parts comes to differ from the next one's, and
 * there is another parser one hop downstream.
 */
function splitParts(bytes: Buffer, boundary: string): MultipartPart[] {
  const dashBoundary = Buffer.from(`--${boundary}`, 'utf8');
  const delimiter = Buffer.concat([CRLF, dashBoundary]);
  if (!bytes.subarray(0, dashBoundary.length).equals(dashBoundary)) {
    throw openAiErrors.invalidMultipart('The multipart body does not start with its boundary.');
  }

  const parts: MultipartPart[] = [];
  let index = 0;
  for (;;) {
    let cursor = index + dashBoundary.length;
    if (bytes.subarray(cursor, cursor + 2).toString('utf8') === '--') {
      return parts;
    }
    if (!bytes.subarray(cursor, cursor + 2).equals(CRLF)) {
      throw openAiErrors.invalidMultipart('A multipart boundary is not followed by a part.');
    }
    cursor += 2;

    const headerEnd = bytes.indexOf(CRLF_CRLF, cursor);
    if (headerEnd < 0) {
      throw openAiErrors.invalidMultipart('A multipart part has no header block.');
    }
    const bodyStart = headerEnd + CRLF_CRLF.length;
    const bodyEnd = bytes.indexOf(delimiter, bodyStart);
    if (bodyEnd < 0) {
      throw openAiErrors.invalidMultipart('The multipart body ends inside a part.');
    }
    if (parts.length >= MAX_PARTS) {
      throw openAiErrors.invalidMultipart(`A transcription request carries at most ${MAX_PARTS} form parts.`);
    }

    const headers = bytes.subarray(cursor, headerEnd);
    parts.push({ ...dispositionOf(headers), headers, body: bytes.subarray(bodyStart, bodyEnd) });
    index = bodyEnd + CRLF.length;
  }
}

/** `name` and `filename` off a part's `Content-Disposition`, or nulls. */
function dispositionOf(headers: Buffer): { name: string | null; filename: string | null } {
  const line = headers
    .toString('utf8')
    .split('\r\n')
    .find((header) => /^content-disposition\s*:/i.test(header));
  if (!line) {
    return { name: null, filename: null };
  }
  return { name: parameterOf(line, 'name'), filename: parameterOf(line, 'filename') };
}

/**
 * One `Content-Disposition` parameter, quoted or as a bare token.
 *
 * `filename*` (RFC 5987) is deliberately not read: the value is only ever used to
 * pick a container parser by extension, and a percent-encoded UTF-8 name adds a
 * decoder for no gain — a `filename` is present beside it in every client that
 * sends one.
 */
function parameterOf(line: string, parameter: string): string | null {
  const match = new RegExp(`;\\s*${parameter}\\s*=\\s*(?:"([^"]*)"|([^;\\s"]+))`, 'i').exec(line);
  const value = match?.[1] ?? match?.[2];
  return value === undefined ? null : value;
}
