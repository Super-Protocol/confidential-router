import { describe, expect, it } from 'vitest';
import { createPinoHttpConfig } from './pino-config.js';

/**
 * The production wiring of the sanitiser, not the sanitiser itself (SUP-1142).
 *
 * `redact` has its own suite; what this pins is that the options every service
 * boots with actually route a log record through it, and that a record carrying
 * raw bytes is summarised rather than rebuilt. The defect was here rather than
 * in either piece alone: `formatters.log` is applied to the record pino is
 * about to write, that record carries the Express request, and on the routes
 * that take a raw body `request.body` is a `Buffer` — an object with one own key
 * per byte. The walk rebuilt it entry by entry, at about 190 bytes of heap per
 * byte of body, so a single 9.5 MiB upload that the route *refused* took
 * `router-api` past the heap limit a 2 GiB container gets and killed it tens of
 * seconds after the client had its `400`. Every other caller then got nginx's
 * HTML until the pod came back.
 */

const formatterFor = (level = 'info'): ((object: Record<string, unknown>) => Record<string, unknown>) =>
  createPinoHttpConfig({ level }).formatters.log;

describe('createPinoHttpConfig', () => {
  it('summarises a raw request body instead of walking it byte by byte', () => {
    const record = formatterFor()({
      req: { method: 'POST', url: '/v1/audio/transcriptions', body: Buffer.alloc(9_920_044) },
    });

    expect(record).toEqual({
      req: { method: 'POST', url: '/v1/audio/transcriptions', body: '[BINARY 9920044 bytes]' },
    });
  });

  it('leaves a record carrying 25 MiB of body cheap enough to write', () => {
    const started = Date.now();

    formatterFor()({ req: { body: Buffer.alloc(25 * 1024 * 1024) }, res: { statusCode: 400 } });

    // Loose on purpose: the claim is that the cost does not scale with the body,
    // not that the formatter hits a particular speed.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('still redacts a credential and still drops content', () => {
    expect(formatterFor()({ req: { headers: { authorization: 'Bearer sk-tee-v1-abc' } }, messages: ['hi'] })).toEqual({
      req: { headers: { authorization: '[REDACTED]' } },
      messages: '[CONTENT REDACTED]',
    });
  });

  it('silences the paths it is asked to and nothing else', () => {
    const { autoLogging } = createPinoHttpConfig({ level: 'info', quietPathPrefixes: ['/health'] });

    expect(typeof autoLogging).toBe('object');
    expect((autoLogging as { ignore: (req: { url: string }) => boolean }).ignore({ url: '/health' })).toBe(true);
    expect(
      (autoLogging as { ignore: (req: { url: string }) => boolean }).ignore({ url: '/v1/audio/transcriptions' }),
    ).toBe(false);
  });
});
