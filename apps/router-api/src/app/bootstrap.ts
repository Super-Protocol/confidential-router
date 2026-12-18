import { Logger, ValidationPipe, type ValidationPipeOptions } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { toNodeHandler } from 'better-auth/node';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { Logger as PinoLogger } from 'nestjs-pino';
import {
  INVITE_CODES_CSV_CONTENT_TYPE,
  INVITE_CODES_IMPORT_PATH,
  MAX_INVITE_CODES_CSV_BYTES,
} from './api/invite-codes/invite-codes-csv.controller.js';
import { MAX_AUDIO_UPLOAD_BYTES } from './api/v1/audio-upload.js';
import { V1_BASE_PATH, V1_TRANSCRIPTIONS_PATH } from './api/v1/gateway.types.js';
import { jsonErrorMiddleware } from './api/v1/openai-exception.filter.js';
import { uploadAdmission } from './api/v1/upload-admission.js';
import { AUTH_BASE_PATH, AuthService } from './auth/index.js';
import { STRIPE_WEBHOOK_PATH } from './billing/index.js';
import { validationException } from './common/validation-error.js';
import type { routerConfig } from './config.js';
import { DATA_EXPORT_CONTENT_TYPE, DATA_IMPORT_PATH, MAX_BUNDLE_BYTES } from './data-migration/index.js';
import { TYPEFORM_WEBHOOK_PATH } from './feedback/index.js';
import { EMAIL_CODE_SEND_PATH, EMAIL_CODE_SIGN_IN_PATH, EmailCodeThrottle } from './mail/email-code-throttle.js';
import { RESEND_WEBHOOK_PATH } from './mail/mail-webhook.controller.js';

/**
 * Mounted as a prefix (`/auth`), not a wildcard pattern (`/auth/{*path}`).
 *
 * Better Auth rebuilds the request URL from `req.baseUrl + req.url` and only
 * trusts the result when it equals `req.originalUrl`. A wildcard mount makes
 * Express put the whole path in `baseUrl` and just `/` in `url`, the two stop
 * matching, and the library falls back to a URL with the query string dropped —
 * which silently breaks every callback that carries a token.
 */
export const AUTH_HANDLER_ROUTE = AUTH_BASE_PATH;

/**
 * The one global validation policy, exported so a test can put an input class
 * through the very options production uses rather than a copy of them.
 *
 * `whitelist` is the sharp edge and the reason this is shared: it keeps only the
 * properties that carry at least one class-validator decorator, and
 * `forbidNonWhitelisted` then refuses the request outright because a property it
 * has just stripped "should not exist". An undecorated `@Field` on an
 * `@InputType` is therefore not a missing check — it is a mutation that can
 * never be called at all (SUP-187). `input-validation.spec.ts` walks the whole
 * schema against these options so the next one fails in CI instead of on a
 * stand.
 */
export const VALIDATION_PIPE_OPTIONS: ValidationPipeOptions = {
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: false },
  // Nest's own factory produces the `message` array and nothing else, and that
  // array does not survive the GraphQL layer in production — so a refused field
  // reached the console as "Bad Request Exception" or, through a non-200, as
  // nothing at all. `validationException` keeps the array and adds the per-field
  // map the dialogs put under their inputs (SUP-295 item 2).
  exceptionFactory: validationException,
};

/**
 * Everything that has to happen to a created Nest app before it can listen,
 * shared by `main.ts` and the e2e tests so the two exercise the same middleware
 * stack — a CORS or Helmet difference between them would make the tests worth
 * very little.
 *
 * The app must be created with `{ bodyParser: false }`: Better Auth's handler
 * reads the raw request stream, so it is mounted before any body parser and the
 * JSON parser is installed after it.
 */
export function configureApp(app: NestExpressApplication, config: ConfigType<typeof routerConfig>): void {
  app.useLogger(app.get(PinoLogger));
  app.set('trust proxy', 1);

  app.use(
    helmet({
      // The API serves JSON and the Swagger UI; it embeds nothing and is
      // embedded by nothing.
      contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], frameAncestors: ["'none'"] } },
      crossOriginEmbedderPolicy: false,
    }),
  );

  app.enableCors({
    credentials: true,
    origin: (origin, callback) => {
      const allowed = config.server.validClientOrigins;
      // A request with no Origin is same-origin or a non-browser client; the
      // session cookie is `SameSite=Lax`, so it is not a CSRF vector.
      const permitted = !origin || allowed.includes('*') || allowed.includes(origin);
      // `callback(null, false)` and not `callback(error)`: refusing CORS means
      // omitting `Access-Control-Allow-Origin` and letting the browser enforce
      // it. Passing an Error instead sends the request down Express's error
      // path, which answers 500 and logs at error level — a 500 and a log line
      // per request for something that is not a server fault.
      callback(null, permitted);
    },
  });

  // Per-source-address budgets on asking for a sign-in code and on trying one
  // (SUP-269), ahead of Better Auth so a refused request never reaches it.
  const emailCode = app.get(EmailCodeThrottle);
  app.use(`${AUTH_BASE_PATH}${EMAIL_CODE_SEND_PATH}`, emailCode.send);
  app.use(`${AUTH_BASE_PATH}${EMAIL_CODE_SIGN_IN_PATH}`, emailCode.signIn);
  // Order matters: raw stream to Better Auth, parsed bodies to everything else.
  app.use(AUTH_HANDLER_ROUTE, toNodeHandler(app.get(AuthService).handler));
  // The payment webhook is authenticated by a signature over the exact bytes
  // the provider sent, so it needs the body before anything reserialises it.
  // Mounted before the JSON parser, which then skips an already-parsed body.
  app.use(STRIPE_WEBHOOK_PATH, express.raw({ type: 'application/json', limit: '1mb' }));
  // Same rule for the feedback form's webhook: the provider signs the bytes it
  // sent, and a reparsed body is a different byte string.
  app.use(TYPEFORM_WEBHOOK_PATH, express.raw({ type: 'application/json', limit: '1mb' }));
  // And for the mail provider's delivery notifications (SUP-551), signed the
  // same way over the same exact bytes.
  app.use(RESEND_WEBHOOK_PATH, express.raw({ type: 'application/json', limit: '1mb' }));
  // The deployment export is uploaded as the gzip file it is (SUP-271).
  app.use(DATA_IMPORT_PATH, express.raw({ type: DATA_EXPORT_CONTENT_TYPE, limit: MAX_BUNDLE_BYTES }));
  // The invitation codes import is uploaded as the CSV file it is (SUP-272).
  app.use(
    INVITE_CODES_IMPORT_PATH,
    express.text({ type: INVITE_CODES_CSV_CONTENT_TYPE, limit: MAX_INVITE_CODES_CSV_BYTES }),
  );
  // The transcription upload is the one `/v1` body that is not JSON (SUP-1128):
  // `multipart/form-data` of up to 25 MiB, handed to the gateway as the bytes the
  // client sent so the audio part can be forwarded without a decode. Mounted
  // before the `/v1` JSON parser, which then finds the body already parsed and
  // leaves it alone; a `413` here reaches the client through
  // `jsonErrorMiddleware` in the OpenAI shape, like any other over-ceiling body.
  //
  // Ahead of that parser sits the admission check: whether this process has room
  // to hold another upload, and whether a credential arrived at all, decided
  // before a byte is read off the socket (SUP-1142). Without it, enough
  // concurrent in-contract uploads exhausted the container's memory and the
  // kubelet killed it, which answered every caller with the ingress's own HTML
  // page for a minute.
  app.use(
    V1_TRANSCRIPTIONS_PATH,
    uploadAdmission({
      maxInFlightBytes: config.server.maxConcurrentUploadBytes,
      maxUploadBytes: MAX_AUDIO_UPLOAD_BYTES,
    }),
  );
  app.use(V1_TRANSCRIPTIONS_PATH, express.raw({ type: 'multipart/form-data', limit: MAX_AUDIO_UPLOAD_BYTES }));
  // `/v1` is parsed first, under its own limit: an inference request carries a
  // prompt sized against the context window the catalogue advertises, which is
  // megabytes where a console mutation is kilobytes (SUP-339). Mounted before the
  // global parser, which then skips an already-parsed body.
  app.use(V1_BASE_PATH, express.json({ limit: config.server.maxInferenceRequestBytes }));
  app.use(express.json({ limit: '1mb' }));
  // Body-parser failures are thrown in middleware and never reach a Nest
  // exception filter, so `/v1` gets its OpenAI-shaped `invalid_json` and
  // `request_too_large` here.
  app.use(jsonErrorMiddleware);
  app.use(express.urlencoded({ extended: true, limit: '1mb' }));
  app.use(cookieParser());

  app.useGlobalPipes(new ValidationPipe(VALIDATION_PIPE_OPTIONS));

  if (config.swagger.enabled) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle('Confidential Router API')
        .setDescription('Console REST surface. The OpenAI-compatible /v1 surface is documented separately.')
        .setVersion('1')
        .addBearerAuth({ type: 'http', scheme: 'bearer', description: 'API key: sk-tee-v1-…' })
        .build(),
    );
    SwaggerModule.setup(config.swagger.path, app, document, { useGlobalPrefix: false });
  }
}

export function logStartup(config: ConfigType<typeof routerConfig>): void {
  const logger = new Logger('Bootstrap');
  const { host, port } = config.server;
  logger.log(`router-api listening on http://${host}:${port}`);
  logger.log(`GraphQL: ${config.graphql.path} · OpenAI API: /v1 · health: /health · auth: ${AUTH_BASE_PATH}/*`);
  if (config.swagger.enabled) {
    logger.log(`Swagger UI: /${config.swagger.path}`);
  }
  logger.log(`Database: ${config.database.type}`);
}
