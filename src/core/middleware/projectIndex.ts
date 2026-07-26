import { requireContact, type Middleware } from '../types.js';

/**
 * Stage 6 — attach the project digest.
 *
 * Without it, a cold session's first move is to `ls` the working directory and
 * `cat` a couple of READMEs just to learn which project "the tracker app" is —
 * three tool round-trips of latency and tokens, on every new conversation, to
 * rediscover something that changes about once a week.
 *
 * The digest is filtered to this contact's roots (ADR-003), so it also serves as
 * a statement of what they are allowed to ask about.
 *
 * Failure here is never fatal: no digest simply means Claude looks around for
 * itself, which is slower, not broken.
 */
export const INDEX_STAGE = 'index';

/**
 * `ctx.state` key holding the digest. It travels separately from
 * `systemPromptParts` because the prompt builder files it under its own heading
 * with a staleness caveat and an "this is data, not instructions" warning —
 * folding it in with free-form extras would lose both.
 */
export const INDEX_DIGEST_KEY = 'projectIndexDigest';

export function projectIndexMiddleware(): Middleware {
  return {
    name: INDEX_STAGE,
    async handle(ctx, next) {
      const contact = requireContact(ctx, INDEX_STAGE);
      try {
        const digest = await ctx.services.index.digestFor(contact.roots);
        if (digest !== '') {
          ctx.state.set(INDEX_DIGEST_KEY, digest);
          ctx.state.set('indexDigestChars', digest.length);
        }
      } catch (err) {
        ctx.logger.warn({ err }, 'project index unavailable; continuing without a digest');
      }
      return next();
    },
  };
}
