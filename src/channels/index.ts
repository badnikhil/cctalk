import { channelRegistry, type ChannelRegistry } from './registry.js';
import { whatsappChannel } from './whatsapp/index.js';

/**
 * THE registration point. This is the "one registry line" half of
 * "one new directory + one registry line + one config block".
 *
 * To add a channel:
 *   1. build `src/channels/<name>/index.ts` exporting a `ChannelRegistration`
 *   2. import it here and add one `registry.register(...)` line below
 *   3. add its block under `channels` in the config
 *
 * Nothing else in the codebase changes. See `agent-docs/03-adding-a-channel.md`.
 */
export function registerBuiltinChannels(registry: ChannelRegistry = channelRegistry): ChannelRegistry {
  registry.register(whatsappChannel);
  return registry;
}

export { channelRegistry, ChannelRegistry } from './registry.js';
export type {
  ChannelDeps,
  ChannelFactory,
  ChannelRegistration,
} from './registry.js';
export type { Channel, ChannelCapabilities } from './Channel.js';
