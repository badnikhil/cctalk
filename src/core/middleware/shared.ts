import type { Command } from '../../commands/types.js';
import type { PipelineContext } from '../types.js';

/** Key under which the router marks a message that is being replayed. */
export const REPLAY_FLAG = 'replay';

/** True when this message is a quiet-hours message being delivered late. */
export function isReplay(ctx: PipelineContext): boolean {
  return ctx.state.get(REPLAY_FLAG) === true;
}

/** The registered command this message would dispatch to, if any. */
export function matchedCommand(ctx: PipelineContext): Command | undefined {
  return ctx.services.commands.match(ctx.message.text);
}

/**
 * True for `/stop` and anything else marked `immediate`.
 *
 * Immediate commands bypass the serial queue (they must reach a *running*
 * conversation), the rate limiter (being unable to cancel because you are rate
 * limited is backwards) and quiet hours (stopping a run is not "traffic").
 */
export function isImmediateCommand(ctx: PipelineContext): boolean {
  return matchedCommand(ctx)?.immediate === true;
}
