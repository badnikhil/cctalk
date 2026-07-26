import {
  drop,
  failed,
  type Middleware,
  type Next,
  type Outcome,
  type Pipeline,
  type PipelineContext,
} from './types.js';

/**
 * The composer.
 *
 * `compose([a, b, c])` gives `a(ctx, () => b(ctx, () => c(ctx, end)))`, so a
 * middleware can act before the rest of the chain, after it, or instead of it.
 * That is the whole mechanism: ordering is the array, behaviour is the file.
 *
 * The end of the chain drops. A chain whose last element is not terminal (the
 * agent stage) would otherwise silently answer nothing, which is the hardest
 * class of bug to see from a chat window.
 */

export const END_STAGE = 'end';

export function compose(middlewares: readonly Middleware[]): Pipeline {
  const names = new Set<string>();
  for (const middleware of middlewares) {
    if (names.has(middleware.name)) {
      throw new Error(`duplicate middleware name "${middleware.name}" in the pipeline`);
    }
    names.add(middleware.name);
  }

  return async function run(ctx: PipelineContext): Promise<Outcome> {
    let lastIndex = -1;

    const dispatch = async (index: number): Promise<Outcome> => {
      if (index <= lastIndex) {
        const name = middlewares[index - 1]?.name ?? END_STAGE;
        throw new Error(`middleware "${name}" called next() more than once`);
      }
      lastIndex = index;

      const middleware = middlewares[index];
      if (!middleware) {
        return drop(END_STAGE, 'no terminal middleware handled the message');
      }

      const next: Next = () => dispatch(index + 1);
      return await middleware.handle(ctx, next);
    };

    return await dispatch(0);
  };
}

/**
 * Run a composed pipeline for one message and perform any short-circuit
 * delivery. This is the only place a `reply` outcome becomes bytes on a socket,
 * and the only place a thrown middleware error is contained.
 */
export async function runPipeline(pipeline: Pipeline, ctx: PipelineContext): Promise<Outcome> {
  let outcome: Outcome;
  try {
    outcome = await pipeline(ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.logger.error({ err, conversationId: ctx.message.conversationId }, 'pipeline failed');
    await ctx.store.audit({
      kind: 'pipeline_error',
      channel: ctx.message.channel,
      conversationId: ctx.message.conversationId,
      senderId: ctx.message.senderId,
      messageId: ctx.message.messageId,
      detail: { error: message },
    });
    return failed('pipeline', message);
  }

  if (outcome.status === 'reply') {
    try {
      await ctx.deliver.reply(outcome.text, {
        ...(outcome.paced !== undefined ? { paced: outcome.paced } : {}),
        ...(outcome.quote !== undefined ? { quote: outcome.quote } : {}),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      ctx.logger.error({ err, stage: outcome.stage }, 'could not deliver reply');
      return failed(outcome.stage, message);
    }
  }

  if (outcome.status === 'drop') {
    ctx.logger.debug(
      { stage: outcome.stage, reason: outcome.reason, conversationId: ctx.message.conversationId },
      'message dropped',
    );
  }

  return outcome;
}
