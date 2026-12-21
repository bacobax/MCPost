import type { FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

/**
 * Placeholder handler for routes that are specified but not built yet.
 * Answers 501 in the shared error format, with the route and the SPEC.md section that describes it.
 */
export function notImplemented(spec: string) {
  return async function notImplementedHandler(request: FastifyRequest): Promise<never> {
    throw new AppError(501, 'not_implemented', 'Not implemented yet', {
      route: `${request.method} ${request.routeOptions.url ?? request.url}`,
      spec,
    });
  };
}
