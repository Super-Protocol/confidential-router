import { EventEmitter } from 'node:events';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { describe, expect, it } from 'vitest';
import { UploadBudget, uploadAdmission } from './upload-admission.js';

/**
 * What the transcription route is allowed to be holding (SUP-1142).
 *
 * The defect this covers is not a wrong answer but a dead process: concurrent
 * uploads inside the route's own 25 MiB limit were buffered without a ceiling
 * until the kubelet `OOMKill`ed the container, and every caller — not just the
 * one that sent the audio — got the ingress's HTML error page for a minute. So
 * the claims here are the two that make the difference between a shed request
 * and a restart: the ceiling is enforced *before* the body is read, and a
 * reservation is always given back.
 */

const KEY = { authorization: 'Bearer sk-tee-v1-abcdefghijklmnopqrstuvwxyz' };
const MAX_UPLOAD = 25 * 1024 * 1024;

/** A response that records what the middleware wrote, and can be closed. */
class FakeResponse extends EventEmitter {
  statusCode: number | null = null;
  body: unknown;
  readonly headers: Record<string, string> = {};

  status(code: number): this {
    this.statusCode = code;
    return this;
  }
  type(): this {
    return this;
  }
  send(body: unknown): this {
    this.body = body;
    return this;
  }
  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }
  /** What Node does when the response ends or the socket goes away. */
  close(): void {
    this.emit('close');
  }
}

interface Call {
  response: FakeResponse;
  passed: boolean;
}

function post(middleware: RequestHandler, headers: Record<string, string | undefined>, method = 'POST'): Call {
  const request = { method, headers } as unknown as Request;
  const response = new FakeResponse();
  let passed = false;
  const next: NextFunction = () => {
    passed = true;
  };
  middleware(request, response as unknown as Response, next);
  return { response, passed };
}

/** A budget of `bytes`, and the middleware in front of it. */
function admission(bytes: number): { budget: UploadBudget; middleware: RequestHandler } {
  const budget = new UploadBudget(bytes);
  return {
    budget,
    middleware: uploadAdmission({ maxInFlightBytes: bytes, maxUploadBytes: MAX_UPLOAD, budget }),
  };
}

describe('upload admission', () => {
  it('passes an upload the process has room for', () => {
    const { budget, middleware } = admission(4_000_000);

    const call = post(middleware, { ...KEY, 'content-length': '1000000' });

    expect(call.passed).toBe(true);
    expect(call.response.statusCode).toBeNull();
    expect(budget.inFlightBytes).toBe(1_000_000);
  });

  it("sheds the upload that would not fit, in the router's own error shape", () => {
    const { budget, middleware } = admission(4_000_000);

    const first = post(middleware, { ...KEY, 'content-length': '3000000' });
    const shed = post(middleware, { ...KEY, 'content-length': '2000000' });

    expect(first.passed).toBe(true);
    // Shed before the body is read: the point of the whole middleware.
    expect(shed.passed).toBe(false);
    expect(shed.response.statusCode).toBe(503);
    expect(shed.response.body).toMatchObject({
      error: { type: 'server_error', code: 'upload_capacity' },
    });
    // A 503 an SDK will retry needs to say when; without it the shed reads as an
    // outage rather than as a pause.
    expect(shed.response.headers['retry-after']).toBe('1');
    expect(budget.inFlightBytes).toBe(3_000_000);
  });

  it('gives the reservation back when the response closes, however it closed', () => {
    const { budget, middleware } = admission(4_000_000);

    const first = post(middleware, { ...KEY, 'content-length': '3000000' });
    expect(post(middleware, { ...KEY, 'content-length': '2000000' }).passed).toBe(false);

    // `close` and not `finish`: this is the client that hung up mid-upload.
    first.response.close();

    expect(budget.inFlightBytes).toBe(0);
    expect(post(middleware, { ...KEY, 'content-length': '2000000' }).passed).toBe(true);
  });

  it('charges a body of unstated length the route ceiling, since reading it is what is being decided', () => {
    const { budget, middleware } = admission(MAX_UPLOAD);

    const chunked = post(middleware, KEY);

    expect(chunked.passed).toBe(true);
    expect(budget.inFlightBytes).toBe(MAX_UPLOAD);
    expect(post(middleware, { ...KEY, 'content-length': '1000' }).response.statusCode).toBe(503);
  });

  it('serves a lone in-contract upload whatever the ceiling says', () => {
    // The budget bounds concurrency, not one upload. Refusing the only request in
    // flight would refuse something inside the documented 25 MiB for nobody's
    // benefit — a smaller version of the restart this replaces.
    const { budget, middleware } = admission(1_048_576);

    const call = post(middleware, { ...KEY, 'content-length': String(MAX_UPLOAD) });

    expect(call.passed).toBe(true);
    expect(budget.inFlightBytes).toBe(MAX_UPLOAD);
  });

  it('refuses a request with no credential without reading its body', () => {
    const { budget, middleware } = admission(4_000_000);

    const call = post(middleware, { 'content-length': '1000000' });

    expect(call.passed).toBe(false);
    expect(call.response.statusCode).toBe(401);
    expect(call.response.body).toMatchObject({ error: { code: 'invalid_api_key' } });
    // Nothing was reserved, so an anonymous flood cannot exhaust the budget either.
    expect(budget.inFlightBytes).toBe(0);
  });

  it('leaves an over-ceiling body to the parser, so one 413 names the limit', () => {
    const { budget, middleware } = admission(64 * 1024 * 1024);

    const call = post(middleware, { ...KEY, 'content-length': String(MAX_UPLOAD + 1) });

    expect(call.passed).toBe(true);
    expect(budget.inFlightBytes).toBe(0);
  });

  it('ignores a method the route does not serve', () => {
    const { budget, middleware } = admission(4_000_000);

    const call = post(middleware, { 'content-length': '1000000' }, 'GET');

    expect(call.passed).toBe(true);
    expect(budget.inFlightBytes).toBe(0);
  });
});

describe('UploadBudget', () => {
  it('never lends out capacity a double release would invent', () => {
    const budget = new UploadBudget(1_000);

    expect(budget.tryReserve(600)).toBe(true);
    budget.release(600);
    budget.release(600);

    expect(budget.inFlightBytes).toBe(0);
    expect(budget.tryReserve(600)).toBe(true);
    expect(budget.tryReserve(600)).toBe(false);
  });
});
