import type { FastifyRequest } from 'fastify';
import type { ObjectId } from 'mongodb';
import { AppError } from '../lib/errors.js';
import type { AuthUser } from '../types.js';
import type { Scope, SendTo } from './scopes.js';

/**
 * The session a route runs under. The guard has always set it by the time a handler runs;
 * this narrows the types and fails closed (401) if a route is ever registered without the guard.
 */
export function sessionContext(request: FastifyRequest): { user: AuthUser; familyId: ObjectId } {
  const { user, session } = request;
  if (!user || !session) throw new AppError(401, 'unauthorized', 'Missing or invalid session token');
  return { user, familyId: session.familyId };
}

/**
 * The API token a mail route runs under, set by requireApiToken. Like sessionContext, it fails
 * closed (401) if a route is ever registered without the guard.
 */
export function apiTokenContext(request: FastifyRequest): { user: AuthUser; token: { id: ObjectId; scopes: Scope[]; sendTo: SendTo } } {
  const { user, token } = request;
  if (!user || !token) throw new AppError(401, 'unauthorized', 'Missing or invalid API token');
  return { user, token };
}
