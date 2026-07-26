import { defaultGuardLogPath } from '../../util/paths.js';
import type { AgentRunnerRegistration } from '../registry.js';
import { ONE_SHOT_RUNNER_NAME, OneShotCliRunner } from './oneShot.js';
import { PERSISTENT_RUNNER_NAME, PersistentCliRunner } from './persistent.js';

/**
 * The `claude` CLI agent adapter — registrations only.
 *
 * Two runners behind one interface (ADR-005 spawns the binary rather than the
 * Agent SDK, so both of these are process-level):
 *
 *   `claude-cli`          PersistentCliRunner — the default. One process per
 *                         conversation, `--input-format stream-json`, falling
 *                         back to one-shot whenever the process misbehaves.
 *   `claude-cli-oneshot`  OneShotCliRunner — a process per turn. Slower on
 *                         follow-ups but has no long-lived state at all; the
 *                         one to switch to (a single config value) if the
 *                         persistent path is ever suspected.
 *
 * Both enforce the same policy through the same `hooks/guard.mjs`.
 *
 * Both also get a guard log path by default. It is deliberately not optional
 * here: the guard is the layer that stops a chat guest reading a `.env`, and a
 * denial that is never written down cannot be noticed, audited, or debugged.
 */

export const persistentCliRunner: AgentRunnerRegistration = {
  name: PERSISTENT_RUNNER_NAME,
  create: (config, deps) =>
    new PersistentCliRunner({
      name: PERSISTENT_RUNNER_NAME,
      binary: config.binary,
      model: config.model,
      timeoutMs: config.timeoutMs,
      logger: deps.logger,
      guardLogFile: defaultGuardLogPath(),
    }),
};

export const oneShotCliRunner: AgentRunnerRegistration = {
  name: ONE_SHOT_RUNNER_NAME,
  create: (config, deps) =>
    new OneShotCliRunner({
      name: ONE_SHOT_RUNNER_NAME,
      binary: config.binary,
      model: config.model,
      timeoutMs: config.timeoutMs,
      logger: deps.logger,
      guardLogFile: defaultGuardLogPath(),
    }),
};

export { OneShotCliRunner, PersistentCliRunner, ONE_SHOT_RUNNER_NAME, PERSISTENT_RUNNER_NAME };
export type { CliRunnerOptions } from './oneShot.js';
export type { PersistentRunnerOptions } from './persistent.js';
