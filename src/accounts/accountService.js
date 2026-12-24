import { hashPassword, verifyPassword } from './passwords.js';
import { getTier, benefitsFor, defaultTierId } from './membership.js';

// Deliberately permissive: a lightweight shape check, not RFC 5322. Delivery is
// the real validator once email verification lands in a later phase.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// A NUL in particular cannot be stored in Postgres.
const CONTROL_CHARS = /\p{Cc}/u;

// A fixed decoy hash so login runs the same scrypt work whether or not the
// email exists, closing the timing oracle that would otherwise enumerate
// accounts. Computed once at module load (top-level await).
const DECOY_HASH = await hashPassword('decoy-account-benchmark-value');

// Orchestrates the account lifecycle over an AccountStore and a session manager.
// Public results never carry the password hash: publicUser() is the only shape
// that leaves this service toward a response.
export class AccountService {
  constructor({ store, sessions, loginLimiter = null, deviceTokens = null, resetTokens = null, resetLimiter = null, mailer = null, appUrl = null, contactEmail = null, logger = null }) {
    this.store = store;
    this.sessions = sessions;
    // Password reset by email. Without all three of these it is refused, see
    // requestReset.
    this.resetTokens = resetTokens;
    this.mailer = mailer;
    this.appUrl = appUrl;
    this.resetLimiter = resetLimiter;
    this.contactEmail = contactEmail;
    this.logger = logger;
    // Counts wrong passwords per email address, whichever addresses they come
    // from. The per-IP limit in the router cannot see a distributed attempt.
    this.loginLimiter = loginLimiter;
    // Marks browsers that have signed in before, see login().
    this.deviceTokens = deviceTokens;
  }

  async signup(input = {}) {
    const email = normalizeEmail(input.email);
    const passwordHash = await hashPassword(input.password);
    const user = await this.store.create({ email, passwordHash, tier: defaultTierId(), role: 'member' });
    return this.signedIn(user);
  }

  // `device` is the deviceToken of an earlier sign-in with the same browser. For
  // that account it has attempts of its own, so guesses made elsewhere cannot keep
  // the member out of a browser they use.
  async login(input = {}, { device = null } = {}) {
    const email = normalizeEmail(input.email);
    const user = await this.checkPassword(email, input.password, await this.isKnownDevice(device, email) ? `device:${device}` : email);
    if (!user) throw unauthorized('Invalid email or password');
    return this.signedIn(user);
  }

  async isKnownDevice(device, email) {
    const claim = this.deviceTokens?.verify(device) ?? null;
    return claim !== null && (await this.store.findByEmail(email))?.id === claim.userId;
  }

  // What every way of signing in returns.
  signedIn(user) {
    return {
      user: publicUser(user),
      token: this.sessions.issue(user.id, user.tokenGeneration),
      deviceToken: this.deviceTokens?.issue(user.id) ?? null
    };
  }

  // For steps that a signed-in member has to confirm.
  async confirmPassword(user, password) {
    // Counted on its own: somebody guessing at the sign-in page must not keep a
    // member who is signed in from confirming.
    if (await this.checkPassword(user.email, password, `confirm:${user.id}`)) return;
    const err = new Error('That is not your password. Nothing was changed.');
    err.statusCode = 403;
    throw err;
  }

  // The member with this email and password, or null.
  //
  // The limit is a tradeoff. Counting per account stops guesses that come from
  // many addresses, but it also lets anybody who knows an email address use up the
  // attempts, and then the right password has to wait as well in a browser that
  // never signed in before. A password reset gives the attempts back. See
  // LOGIN_FAILURE_LIMIT in .env.example.
  async checkPassword(email, password, limitKey = email) {
    // Taken before the password is checked, so parallel guesses all count, and
    // given back on success. An unknown address is limited just the same, so the
    // limit does not reveal which ones are registered.
    if (this.loginLimiter && !this.loginLimiter.consume(limitKey)) {
      const err = new Error('Too many password attempts for this account. Please wait a few minutes and try again.');
      err.statusCode = 429;
      err.retryAfter = this.loginLimiter.retryAfterSeconds();
      throw err;
    }
    const user = await this.store.findByEmail(email);
    // Always verify against a real hash (the decoy when the user is absent) so
    // both branches do equal scrypt work and cannot be timed apart.
    const passwordOk = await verifyPassword(password ?? '', user ? user.passwordHash : DECOY_HASH);
    if (!user || !passwordOk) return null;
    this.loginLimiter?.reset(limitKey);
    return user;
  }

  // Emails a link that sets a new password. The answer is the same whether or not
  // the address has an account. Where no email can be sent it says so, instead of
  // leaving the member to wait for a message that never comes.
  async requestReset(input = {}) {
    if (!this.mailer || !this.resetTokens || !this.appUrl) {
      const err = new Error(`Passwords cannot be reset here yet, because this site does not send email.${this.contactEmail ? ` Please write to ${this.contactEmail}.` : ''}`);
      err.statusCode = 503;
      err.expose = true;
      throw err;
    }
    const email = normalizeEmail(input.email);
    const accepted = { accepted: true };
    if (this.resetLimiter && !this.resetLimiter.consume(email)) return accepted;
    const user = await this.store.findByEmail(email);
    if (user) {
      const link = `${this.appUrl}/app#account?mode=reset&token=${this.resetTokens.issue(user.id, user.tokenGeneration)}`;
      // Not awaited: the time it takes would tell that the account exists.
      this.mailer.send({
        to: email,
        subject: 'Set a new password for THE Travel Club',
        text: `Somebody asked for a new password for this address at THE Travel Club.\n\nSet one here within 30 minutes:\n${link}\n\nIf it was not you, ignore this message. Your password stays as it is.\n`
      }).catch((err) => this.logger?.warn('Password reset email could not be sent', { userId: user.id, error: err.message }));
    }
    return accepted;
  }

  // Sets the new password, ends every session, and signs the member in.
  async resetPassword(input = {}) {
    const claim = this.resetTokens?.verify(input.token) ?? null;
    const user = claim ? await this.store.get(claim.userId) : null;
    if (!user || (user.tokenGeneration ?? 0) !== claim.gen) {
      throw badRequest('This link has expired or was already used. Please ask for a new one.');
    }
    const updated = await this.store.update(user.id, {
      passwordHash: await hashPassword(input.password),
      tokenGeneration: (user.tokenGeneration ?? 0) + 1
    });
    this.loginLimiter?.reset(user.email);
    return this.signedIn(updated);
  }

  // Resolve a raw session token to the full internal user record (carries the
  // password hash), for the router to attach identity. Returns null when the
  // token is missing, invalid, expired, the user no longer exists, or the
  // token's generation is stale (logged out / password changed).
  async identify(token) {
    const session = this.sessions.verify(token);
    if (!session) return null;
    const user = await this.store.get(session.userId);
    if (!user) return null;
    if ((user.tokenGeneration ?? 0) !== session.gen) return null;
    return { user, session };
  }

  // Invalidate every existing session for a user (logout / password change) by
  // bumping their token generation.
  logout(user) {
    return this.store.update(user.id, { tokenGeneration: (user.tokenGeneration ?? 0) + 1 });
  }

  me(user) {
    return publicUser(user);
  }

  async setTier(userId, tierId) {
    if (!getTier(tierId)) throw badRequest('Unknown membership tier');
    const updated = await this.store.update(userId, { tier: tierId });
    return updated ? publicUser(updated) : null;
  }
}

function normalizeEmail(email) {
  if (typeof email !== 'string' || !EMAIL_RE.test(email.trim()) || CONTROL_CHARS.test(email)) {
    throw badRequest('A valid email address is required');
  }
  return email.trim().toLowerCase();
}

// The only user shape that leaves the service toward a response. Never includes
// passwordHash. Falls back to the default tier if a stored tier id is unknown.
export function publicUser(user) {
  const tier = getTier(user.tier) || getTier(defaultTierId());
  return {
    id: user.id,
    email: user.email,
    role: user.role,
    tier: tier.id,
    tierName: tier.name,
    benefits: benefitsFor(tier.id),
    loyaltyPoints: user.loyaltyPoints ?? 0,
    subscriptionStatus: user.subscriptionStatus ?? null,
    subscriptionTier: user.subscriptionTier ?? null,
    createdAt: user.createdAt
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function unauthorized(message) {
  const err = new Error(message);
  err.statusCode = 401;
  return err;
}
