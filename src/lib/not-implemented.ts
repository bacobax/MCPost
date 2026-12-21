import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Placeholder handler for routes that are specified but not built yet.
 * Answers 501 with the route and the SPEC.md section that describes it.
 */
export function notImplemented(spec: string) {
  return async function notImplementedHandler(request: FastifyRequest, reply: FastifyReply) {
    return reply.code(501).send({
      error: 'not_implemented',
      route: `${request.method} ${request.routeOptions.url ?? request.url}`,
      spec,
    });
  };
}
