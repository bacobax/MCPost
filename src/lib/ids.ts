import { ObjectId } from 'mongodb';
import { z } from 'zod';

/**
 * Resource ids in the API are MongoDB ObjectIds as 24-character hex strings.
 * A malformed id in a path is a 400 validation_failed (from the params schema),
 * so `new ObjectId()` is never called with bad input.
 */
export const objectIdString = z
  .string()
  .regex(/^[a-f0-9]{24}$/i, 'must be a 24-character hex id');

/** Params schema for routes with a single `:id`. */
export const idParams = z.object({ id: objectIdString });

export function toObjectId(id: string): ObjectId {
  return new ObjectId(id);
}
