/**
 * Keys whose *value* is a credential. Matched as substrings, because a
 * credential arrives under a hundred spellings — `apiKey`, `x-api-key`,
 * `clientSecret`, `refreshToken` — and the cost of over-matching one of them is
 * a redacted field nobody needed.
 */
export const DEFAULT_SENSITIVE_KEYS = [
  'apikey',
  'authorization',
  'clientsecret',
  'cookie',
  'password',
  'privatekey',
  'refreshtoken',
  'secret',
  'sessiontoken',
  'signature',
  'token',
];

/**
 * Keys a request or response body carries user content in — the fields of
 * `/v1/chat/completions`, `/v1/completions` and `/v1/embeddings`, plus the
 * `delta` a stream chunk arrives in.
 *
 * This is the sanitiser `/privacy` §5 and §13 name, and it is deliberately a
 * second list rather than more rows in {@link DEFAULT_SENSITIVE_KEYS}: the two
 * concerns answer different questions. A credential must not escape the
 * process; content must not be *retained* — it is handled in enclave memory
 * because that is what inference is, and the log is simply not a place it is
 * allowed to outlive the request.
 *
 * Matched **exactly**, case-insensitively, not as substrings — which is the
 * other reason the lists are separate. Substring matching would take
 * `contextLength` for `text` and `contentType` / `contentLength` for `content`,
 * and those are most of what an operational log is for. Redacting them would
 * turn this change into a reason to turn the sanitiser off.
 *
 * Nothing logs a body today — pino-http writes request and response metadata
 * only. The list is the guarantee that the day something does, the content does
 * not go with it.
 */
export const DEFAULT_CONTENT_KEYS = [
  'choices',
  'completion',
  'content',
  'delta',
  'embedding',
  'input',
  'messages',
  'prompt',
  'text',
];

const MAX_DEPTH = 8;

/**
 * How many values one record may be rebuilt from before the walk gives up
 * (SUP-1142).
 *
 * {@link MAX_DEPTH} bounds how *deep* a record may be and bounded nothing about
 * how *wide*, which is the half that cost a production route. The log line
 * pino writes when a request completes carries the Express request, and on the
 * routes that take a raw body — a transcription upload, a deployment import, a
 * provider webhook — `body` is a `Buffer`. A buffer is an object whose own
 * enumerable keys are its byte indices, so the walk below rebuilt one entry per
 * byte: measured at **190 bytes of heap per byte of body**, 379 MiB and 1.9 s of
 * blocked event loop for a 2 MB upload. A single in-contract 9.5 MiB upload that
 * the route itself refused therefore took `router-api` past the V8 heap limit a
 * 2 GiB container gets and killed it — tens of seconds after the client had its
 * `400`, with every other caller then served nginx's HTML until the pod came
 * back (SUP-1142, QA's acceptance run on 0.21.1).
 *
 * {@link isBinary} is the specific fix; this is the invariant behind it. **No
 * log record can cost unbounded work**, whatever shape someone finds next — a
 * parsed JSON body is an object graph a caller chooses too. 10 000 values is far
 * past any operational record this service writes and small enough that the
 * worst case is microseconds.
 */
const MAX_NODES = 10_000;

const CREDENTIAL_CENSOR = '[REDACTED]';

/**
 * Distinct from {@link CREDENTIAL_CENSOR} on purpose: in an incident review,
 * "a key was nearly logged here" and "a prompt was nearly logged here" are
 * different findings, and the censor is the only thing left to tell them apart.
 */
const CONTENT_CENSOR = '[CONTENT REDACTED]';

/** What a value replaced because the record had already been walked enough says. */
const BUDGET_CENSOR = '[TRUNCATED: record too large]';

/** The key that says an object was cut short, rather than cutting it silently. */
const BUDGET_KEY = '__truncated__';

/**
 * Replaces the value of any key whose name looks sensitive with `[REDACTED]`,
 * and of any key that holds request or response content with
 * `[CONTENT REDACTED]`.
 *
 * Applied to every structured log record: this service handles API keys, OAuth
 * client secrets and session tokens, and a log line is the easiest place for one
 * to escape the process — and it relays prompts and completions it has promised
 * never to write down.
 */
export function redact(
  value: unknown,
  sensitiveKeys: string[] = DEFAULT_SENSITIVE_KEYS,
  contentKeys: string[] = DEFAULT_CONTENT_KEYS,
): unknown {
  return walk(value, {
    sensitiveKeys,
    contentKeys,
    depth: 0,
    seen: new WeakSet<object>(),
    budget: { left: MAX_NODES },
  });
}

interface WalkState {
  sensitiveKeys: string[];
  contentKeys: string[];
  depth: number;
  seen: WeakSet<object>;
  /** Shared by the whole walk, not per branch: the ceiling is on the record. */
  budget: { left: number };
}

/**
 * Bytes, not a structure — a `Buffer`, any typed array, a `DataView`, a raw
 * `ArrayBuffer` (SUP-1142).
 *
 * Walked, every one of these is an object with one own key per element, and
 * rebuilding it is what killed a container (see {@link MAX_NODES}). Summarised
 * instead of copied, and the summary is the length: "the body was 9 920 044
 * bytes" is the whole of what an operational log wants from an upload, and the
 * bytes themselves are content this service has promised not to write down.
 *
 * `ArrayBuffer.isView` covers `Buffer` too — it is a `Uint8Array` — so nothing
 * here has to import `node:buffer`, and a library that may run in a browser
 * keeps working.
 */
function isBinary(value: object): boolean {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

/** `[BINARY 9920044 bytes]` — what {@link isBinary} is rendered as. */
function describeBinary(value: object): string {
  const bytes = value instanceof ArrayBuffer ? value.byteLength : (value as ArrayBufferView).byteLength;
  return `[BINARY ${bytes} bytes]`;
}

function isSensitive(key: string, sensitiveKeys: string[]): boolean {
  const lower = key.toLowerCase();
  return sensitiveKeys.some((candidate) => lower.includes(candidate.toLowerCase()));
}

function isContent(key: string, contentKeys: string[]): boolean {
  const lower = key.toLowerCase();
  return contentKeys.some((candidate) => lower === candidate.toLowerCase());
}

function censorFor(key: string, state: WalkState): string | null {
  if (isSensitive(key, state.sensitiveKeys)) {
    return CREDENTIAL_CENSOR;
  }
  return isContent(key, state.contentKeys) ? CONTENT_CENSOR : null;
}

function walk(value: unknown, state: WalkState): unknown {
  const { sensitiveKeys, contentKeys, depth, seen, budget } = state;
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return '[TRUNCATED]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  // Before the keys are read, not after: `Object.entries` of a buffer *is* the
  // allocation this guard exists to prevent, so a check that ran afterwards
  // would already have paid for it.
  if (isBinary(value)) {
    return describeBinary(value);
  }
  seen.add(value);

  const next: WalkState = { sensitiveKeys, contentKeys, depth: depth + 1, seen, budget };
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      if (budget.left <= 0) {
        items.push(BUDGET_CENSOR);
        break;
      }
      budget.left -= 1;
      items.push(walk(item, next));
    }
    return items;
  }

  // A loop rather than `Object.entries(...).map(...)`: both intermediate arrays
  // are built in full before the first value is looked at, so the budget could
  // only ever have bounded the recursion and not the copy. Iterating stops at
  // the ceiling, which is what makes it a ceiling.
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (budget.left <= 0) {
      result[BUDGET_KEY] = BUDGET_CENSOR;
      break;
    }
    const censor = censorFor(key, state);
    if (censor) {
      result[key] = censor;
      continue;
    }
    budget.left -= 1;
    result[key] = walk(source[key], next);
  }
  return result;
}
