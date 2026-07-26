import type { AgentConfig } from '../config/schema.js';
import type { Logger } from '../util/logger.js';
import type { AgentRunner } from './AgentRunner.js';
import { oneShotCliRunner, persistentCliRunner } from './claude-cli/index.js';

/**
 * The runner registry — same idea as the channel registry, so that
 * `agent.runner: "claude-cli"` in config resolves to an implementation without
 * a `switch` statement anywhere in core.
 */

export interface AgentDeps {
  logger: Logger;
}

export type AgentRunnerFactory = (config: AgentConfig, deps: AgentDeps) => AgentRunner;

export interface AgentRunnerRegistration {
  /** Must equal the `AgentRunner.name` the factory produces and the config value. */
  name: string;
  create: AgentRunnerFactory;
}

export class AgentRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRegistryError';
  }
}

export class AgentRunnerRegistry {
  readonly #entries = new Map<string, AgentRunnerRegistration>();

  register(registration: AgentRunnerRegistration): this {
    if (this.#entries.has(registration.name)) {
      throw new AgentRegistryError(`agent runner "${registration.name}" is already registered`);
    }
    this.#entries.set(registration.name, registration);
    return this;
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  names(): string[] {
    return [...this.#entries.keys()].sort();
  }

  create(name: string, config: AgentConfig, deps: AgentDeps): AgentRunner {
    const entry = this.#entries.get(name);
    if (!entry) {
      throw new AgentRegistryError(
        `no agent runner named "${name}" is registered (registered: ${
          this.names().join(', ') || '(none)'
        })`,
      );
    }
    const runner = entry.create(config, deps);
    if (runner.name !== name) {
      throw new AgentRegistryError(
        `runner registered as "${name}" reports name "${runner.name}" — these must match`,
      );
    }
    return runner;
  }
}

export const agentRunnerRegistry = new AgentRunnerRegistry();

/**
 * THE registration point for agent runners (mirrors `channels/index.ts`).
 * The Claude-CLI agent adds its one line here.
 */
export function registerBuiltinRunners(
  registry: AgentRunnerRegistry = agentRunnerRegistry,
): AgentRunnerRegistry {
  // Idempotent: `src/core/app.ts` calls this on the module-level singleton, so a
  // second App in the same process (tests, the console harness) would otherwise
  // throw "already registered" at startup.
  for (const registration of [persistentCliRunner, oneShotCliRunner]) {
    if (!registry.has(registration.name)) registry.register(registration);
  }
  return registry;
}
