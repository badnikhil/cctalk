import type { ChannelRegistration } from '../registry.js';
import { ConsoleChannel, CONSOLE_CHANNEL_NAME } from './ConsoleChannel.js';
import { ConsoleChannelConfigSchema, type ConsoleChannelConfig } from './config.js';

/**
 * The console channel's registration.
 *
 * Deliberately **not** added to `registerBuiltinChannels()`: a daemon running on
 * a real WhatsApp account has no business listening on stdin, and
 * `src/channels/index.ts` belongs to another agent. `src/cli/console.ts`
 * registers this into a local registry instead — which incidentally demonstrates
 * that the registry is a value, not a global you have to edit.
 */
export const consoleChannel: ChannelRegistration<ConsoleChannelConfig> = {
  name: CONSOLE_CHANNEL_NAME,
  configSchema: ConsoleChannelConfigSchema,
  create: (config, deps) => new ConsoleChannel(config, deps),
};

export { ConsoleChannel, CONSOLE_CHANNEL_NAME } from './ConsoleChannel.js';
export { ConsoleChannelConfigSchema, type ConsoleChannelConfig } from './config.js';
