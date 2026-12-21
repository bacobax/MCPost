import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';

/*
 * Shared error format — SPEC §9.1. Every error response has this shape:
 *
 *   { "error": "<machine_code>", "message": "<human text>", "requestId": "<id>", ...details }
 *
 * - `error` is a stable snake_case code clients can switch on (e.g. not_found, validation_failed).
 * - 5xx responses never carry internal details: those go to the log, keyed by requestId.
 */

export interface ErrorBody {
  error: string;
  message: string;
  requestId: string;
  [detail: string]: unknown;
}

/** Throw this from handlers and hooks for an expected error with a given status and code. */
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function errorBody(
  request: FastifyRequest,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ErrorBody {
  return { ...details, error: code, message, requestId: request.id };
}

/** Codes for 4xx errors raised by Fastify itself (bad JSON, wrong content type, …). */
const STATUS_CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  406: 'not_acceptable',
  409: 'conflict',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  429: 'rate_limited',
};

/** Installs the root error and not-found handlers. Call once, on the root instance. */
export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((err: FastifyError | AppError, request: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      if (err.statusCode >= 500) request.log.error({ err }, err.message);
      return reply.code(err.statusCode).send(errorBody(request, err.code, err.message, err.details));
    }

    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send(
        errorBody(request, 'validation_failed', 'Request does not match the schema', {
          issues: err.validation.map((issue) => ({
            path: issue.instancePath,
            message: issue.message,
          })),
        }),
      );
    }

    if (isResponseSerializationError(err)) {
      request.log.error({ err }, 'response does not match its schema');
      return reply.code(500).send(errorBody(request, 'internal_error', 'Internal server error'));
    }

    const status = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'unhandled error');
      return reply.code(500).send(errorBody(request, 'internal_error', 'Internal server error'));
    }
    // Fastify's own 4xx errors: their messages are safe to show (e.g. "Body is not valid JSON").
    return reply.code(status).send(errorBody(request, STATUS_CODES[status] ?? 'client_error', err.message));
  });

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0];
    return reply.code(404).send(errorBody(request, 'not_found', `Route ${request.method} ${path} not found`));
  });
}
