/**
 * `src/core/` — the message pipeline.
 *
 * The map:
 *   `types.ts`        the middleware contract (read this first)
 *   `pipeline.ts`     compose() + runPipeline()
 *   `middleware/`     one file per stage; `middleware/index.ts` is the order
 *   `Router.ts`       channels -> pipeline, serial per conversation
 *   `deliver.ts`      the only path from core to a channel
 *   `app.ts`          the composition root
 *
 * See `agent-docs/05-pipeline.md` for the contract in prose and the recipes for
 * adding a middleware or a command.
 */
export { createApp, indexRoots, type App, type CreateAppOptions } from './app.js';
export { Router, DEFAULT_MAX_QUEUE_DEPTH, type RouterOptions } from './Router.js';
export { compose, runPipeline, END_STAGE } from './pipeline.js';
export { buildPipeline, defaultMiddleware, type BuildPipelineOptions } from './middleware/index.js';
export { ChannelDeliverer, type Deliverer, type ReplyOptions } from './deliver.js';
export { RunRegistry, type RunHandle, type RunInfo } from './runs.js';
export { sessionKey, sessionKeyFor, GLOBAL_SESSION_KEY } from './session.js';
export {
  primeGlobalSession,
  warnGlobalSessionScope,
  PRIMING_PROMPT,
  type PrimeGlobalSessionOptions,
} from './globalSession.js';
// The system-prompt builder lives in the agent layer, not core — see ADR-025.
export {
  buildSystemPromptAppend,
  formatSpeakerTurn,
  sanitizeTurnText,
  speakerLabel,
  type MultiPartyContext,
  type PromptContext,
  type SpeakerLabel,
} from '../agent/prompt.js';
export {
  assertPreflight,
  findExecutable,
  preflight,
  PreflightError,
  type PreflightOptions,
  type PreflightReport,
} from './preflight.js';
export {
  JsonDeferredQueue,
  MemoryDeferredQueue,
  defaultDeferredPath,
  type DeferredQueue,
} from './deferred.js';
export {
  drop,
  failed,
  handled,
  replyWith,
  requireContact,
  type CoreServices,
  type Middleware,
  type Next,
  type Outcome,
  type Pipeline,
  type PipelineContext,
} from './types.js';
