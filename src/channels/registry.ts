import type * as z from 'zod';

import { ConfigError, formatZodIssues } from '../config/load.js';
import type { ChannelConfig, MentionConfig } from '../config/schema.js';
import type { Store } from '../store/Store.js';
import type { Logger } from '../util/logger.js';
import type { Channel } from './Channel.js';

/**
 * The channel registry.
 *
 * Adding a channel is: one new directory under `src/channels/`, one
 * `registry.register(...)` line in `src/channels/index.ts`, and one config
 * block. Core never learns the channel's name.
 *
 * Explicitly **not** a plugin loader: no dynamic `require`, no filesystem
 * scanning, no auto-discovery. The predecessor tool silently auto-loaded any
 * plugin it found on disk, which meant "what is actually running?" had no
 * answer you could read in the source. Here the answer is one file.
 */

/** Everything a channel is allowed to depend on. Keep this list short. */
export interface ChannelDeps {
  logger: Logger;
  store: Store;
  /** Root for runtime state (`~/.cctalk` by default). Channels should use `config.authDir` first. */
  dataDir: string;
  /**
   * The mention trigger, for the *one* thing a channel may legitimately do with
   * it: decide whether traffic it would otherwise drop is a request at all.
   *
   * On WhatsApp that is the owner's own `fromMe` message in a chat with
   * somebody else — the channel cannot emit it "and let core decide", because
   * emitting it would also record that chat as repliable (ADR-010, ADR-029). A
   * channel must **not** use this for anything else: who may use the trigger,
   * when it is required, and stripping it are core's, decided from the resolved
   * contact (ADR-031).
   *
   * Optional, and absent means **disabled** — a caller that has no opinion
   * (the login CLI) gets the old, strictly narrower behaviour rather than a
   * feature it never asked for.
   */
  mention?: MentionConfig;
}

export type ChannelFactory<C extends ChannelConfig = ChannelConfig> = (
  config: C,
  deps: ChannelDeps,
) => Channel;

export interface ChannelRegistration<C extends ChannelConfig = ChannelConfig> {
  /** Must equal the `Channel.name` the factory produces and the config key. */
  name: string;
  /**
   * Optional zod schema for this channel's own config block. Core validates
   * `enabled`/`authDir`; anything channel-specific is validated here, at
   * startup, so a bad value never surfaces mid-conversation.
   */
  configSchema?: z.ZodType<C, ChannelConfig> | z.ZodType<C, never> | z.ZodType<C>;
  create: ChannelFactory<C>;
}

/* eslint-disable-next-line @typescript-eslint/no-explicit-any */
type AnyChannelRegistration = ChannelRegistration<any>;

export class ChannelRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelRegistryError';
  }
}

export class ChannelRegistry {
  readonly #entries = new Map<string, AnyChannelRegistration>();

  /** Register a channel implementation. Duplicate names are a programming error. */
  register<C extends ChannelConfig>(registration: ChannelRegistration<C>): this {
    if (this.#entries.has(registration.name)) {
      throw new ChannelRegistryError(`channel "${registration.name}" is already registered`);
    }
    this.#entries.set(registration.name, registration as AnyChannelRegistration);
    return this;
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  names(): string[] {
    return [...this.#entries.keys()].sort();
  }

  get(name: string): AnyChannelRegistration | undefined {
    return this.#entries.get(name);
  }

  /**
   * Validate the channel's config block and build the instance.
   * Throws `ConfigError` (loud, human-readable) on a bad block.
   */
  create(name: string, rawConfig: ChannelConfig, deps: ChannelDeps): Channel {
    const entry = this.#entries.get(name);
    if (!entry) {
      throw new ChannelRegistryError(
        `no channel named "${name}" is registered (registered: ${
          this.names().join(', ') || '(none)'
        })`,
      );
    }

    let config: ChannelConfig = rawConfig;
    if (entry.configSchema) {
      const parsed = entry.configSchema.safeParse(rawConfig);
      if (!parsed.success) {
        throw new ConfigError(
          `channel "${name}" config is invalid`,
          formatZodIssues(parsed.error).map((detail) => `channels.${name}.${detail}`),
        );
      }
      config = parsed.data as ChannelConfig;
    }

    const channel = entry.create(config, deps);
    if (channel.name !== name) {
      throw new ChannelRegistryError(
        `channel registered as "${name}" reports name "${channel.name}" — these must match`,
      );
    }
    return channel;
  }
}

/** Process-wide registry. `registerBuiltinChannels()` in `index.ts` fills it. */
export const channelRegistry = new ChannelRegistry();
