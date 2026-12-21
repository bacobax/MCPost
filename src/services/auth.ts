import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { jwtVerify, SignJWT } from 'jose';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { consumeInvite, releaseInvite } from '../repositories/invites.js';
import {
  isFamilyActive,
  isSessionRevoked,
  issueRefreshToken,
  revokeAllSessions,
  revokeFamily,
  revokeFamilyOfToken,
  revokeOtherSessions,
  rotateRefreshToken,
} from '../repositories/sessions.js';
import {
  findActiveUser,
  findPasswordHash,
  findUserForLogin,
  insertUser,
  isUserActive,
  setPasswordHash,
  type UserView,
} from '../repositories/users.js';

/**
 * Registration, login and session tokens — SPEC §1.2, §1.3.
 * Routes validate input and call these; all the security decisions live here.
 */

/** Claims of the session access token. `sid` is the refresh-token family (one per login). */
export const ACCESS_TOKEN_ISSUER = 'mcpost';
export const ACCESS_TOKEN_AUDIENCE = 'mcpost:session';

export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  /** Access token lifetime, in seconds. */
  expiresIn: number;
}

/** Who a valid access token belongs to, and which login (token family) it came from. */
export interface SessionPrincipal {
  user: { id: ObjectId; username: string; createdAt: Date };
  familyId: ObjectId;
}

export interface AuthService {
  register(input: { inviteCode: string; username: string; password: string }): Promise<UserView>;
  login(input: { username: string; password: string }): Promise<SessionTokens>;
  refresh(refreshToken: string): Promise<SessionTokens>;
  logout(refreshToken: string): Promise<void>;
  /**
   * Checks a session access token (SPEC §1.3): a valid signature, issuer, audience and expiry, a user
   * who still exists and is enabled, and a session family that has not been revoked. Returns null
   * for anything else, without saying which check failed.
   */
  verifyAccessToken(token: string): Promise<SessionPrincipal | null>;
  /**
   * Changes the password of a logged-in user and revokes all their other sessions; the family the
   * caller logged in with stays valid. Wrong current password → 401 invalid_credentials.
   */
  changePassword(input: {
    userId: ObjectId;
    familyId: ObjectId;
    currentPassword: string;
    newPassword: string;
  }): Promise<void>;
}

const OBJECT_ID = /^[0-9a-f]{24}$/;

const invalidCredentials = () => new AppError(401, 'invalid_credentials', 'Invalid username or password');
const invalidRefresh = () => new AppError(401, 'invalid_refresh_token', 'Refresh token is invalid or expired');

export function createAuthService(db: Db, config: AppConfig, log: FastifyBaseLogger): AuthService {
  const { jwtSecret, accessTokenTtlSeconds, refreshTokenTtlDays, argon2 } = config.auth;
  const key = new TextEncoder().encode(jwtSecret);
  const hashOptions = { memoryCost: argon2.memoryCost, timeCost: argon2.timeCost, parallelism: 1 };

  // Login verifies unknown usernames against this hash, so they take as long as wrong passwords.
  // Computed once, at startup, so the first unknown-username login isn't slower than the rest.
  const dummyHash = argon2Hash('mcpost-dummy-password', hashOptions);
  dummyHash.catch(() => {}); // a failure surfaces at the first login that awaits it

  async function issueTokens(userId: ObjectId, familyId: ObjectId): Promise<SessionTokens> {
    const accessToken = await new SignJWT({ sid: familyId.toHexString() })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId.toHexString())
      .setIssuer(ACCESS_TOKEN_ISSUER)
      .setAudience(ACCESS_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${accessTokenTtlSeconds}s`)
      .sign(key);
    const refreshToken = await issueRefreshToken(db, userId, familyId, refreshTokenTtlDays);
    return { accessToken, refreshToken, expiresIn: accessTokenTtlSeconds };
  }

  return {
    /**
     * Order matters (no transactions on a standalone mongod):
     * 1. hash the password; 2. take the invite atomically; 3. insert the user;
     * 4. if the username is taken, give the invite back.
     * Checking the invite first means nobody without a valid invite can probe which usernames exist.
     */
    async register({ inviteCode, username, password }) {
      const passwordHash = await argon2Hash(password, hashOptions);
      const userId = new ObjectId();

      const inviteId = await consumeInvite(db, inviteCode, userId);
      if (!inviteId) throw new AppError(400, 'invalid_invite', 'Invite code is invalid, used, revoked or expired');

      try {
        const user = await insertUser(db, {
          _id: userId,
          username,
          passwordHash,
          disabled: false,
          createdAt: new Date(),
        });
        log.info({ userId: user.id, inviteId: inviteId.toHexString() }, 'user registered');
        return user;
      } catch (err) {
        await releaseInvite(db, inviteId, userId);
        if (err instanceof MongoServerError && err.code === 11000) {
          throw new AppError(409, 'username_taken', 'Username is already taken');
        }
        throw err;
      }
    },

    async login({ username, password }) {
      const user = await findUserForLogin(db, username);
      const ok = await argon2Verify(user?.passwordHash ?? (await dummyHash), password);
      if (!user || !ok) throw invalidCredentials();
      // Checked only after the password, so a disabled account isn't revealed to someone guessing.
      if (user.disabled) throw new AppError(403, 'account_disabled', 'This account is disabled');

      const tokens = await issueTokens(user._id, new ObjectId());
      log.info({ userId: user._id.toHexString() }, 'login');
      return tokens;
    },

    async refresh(refreshToken) {
      const result = await rotateRefreshToken(db, refreshToken);
      if (result.kind === 'reused') {
        // A rotated token came back: someone else may hold this user's tokens. Log everyone out.
        const revoked = await revokeAllSessions(db, result.userId);
        log.warn({ userId: result.userId.toHexString(), revoked }, 'refresh token reuse detected: all sessions revoked');
        throw invalidRefresh();
      }
      if (result.kind === 'invalid') throw invalidRefresh();

      if (!(await isUserActive(db, result.userId))) {
        await revokeFamily(db, result.familyId);
        throw invalidRefresh();
      }
      const tokens = await issueTokens(result.userId, result.familyId);

      // Race guard: if a concurrent request reused this token, it revoked all sessions — possibly
      // just before our new token was inserted, which would let it survive. Re-check the parent
      // AFTER inserting: either the revocation already covered the new token, or we see it here.
      if (await isSessionRevoked(db, result.sessionId)) {
        await revokeFamily(db, result.familyId);
        throw invalidRefresh();
      }
      return tokens;
    },

    async logout(refreshToken) {
      await revokeFamilyOfToken(db, refreshToken);
    },

    async verifyAccessToken(token) {
      let sub: unknown;
      let sid: unknown;
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ['HS256'],
          issuer: ACCESS_TOKEN_ISSUER,
          audience: ACCESS_TOKEN_AUDIENCE,
        });
        ({ sub, sid } = payload);
      } catch {
        return null;
      }
      if (typeof sub !== 'string' || typeof sid !== 'string' || !OBJECT_ID.test(sub) || !OBJECT_ID.test(sid)) {
        return null;
      }
      const userId = new ObjectId(sub);
      const familyId = new ObjectId(sid);
      // Both checked on every request: an access token outlives a disabled user or a logout otherwise.
      const [user, familyActive] = await Promise.all([findActiveUser(db, userId), isFamilyActive(db, familyId, userId)]);
      if (!user || !familyActive) return null;
      return { user: { id: user._id, username: user.username, createdAt: user.createdAt }, familyId };
    },

    async changePassword({ userId, familyId, currentPassword, newPassword }) {
      const currentHash = await findPasswordHash(db, userId);
      // Verified against the dummy hash when the user vanished, so the timing stays the same.
      const ok = await argon2Verify(currentHash ?? (await dummyHash), currentPassword);
      if (!currentHash || !ok) throw new AppError(401, 'invalid_credentials', 'Current password is incorrect');

      await setPasswordHash(db, userId, await argon2Hash(newPassword, hashOptions));
      // After the new hash is stored. A refresh racing with this is caught by the guard in refresh().
      const revoked = await revokeOtherSessions(db, userId, familyId);
      log.info({ userId: userId.toHexString(), revoked }, 'password changed: other sessions revoked');
    },
  };
}
