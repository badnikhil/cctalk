import { SimpleCommandRegistry } from '../registry.js';
import type { CommandRegistry } from '../types.js';
import { allowCommand } from './allow.js';
import { denyCommand } from './deny.js';
import { helpCommand } from './help.js';
import { newCommand } from './new.js';
import { projectsCommand } from './projects.js';
import { reindexCommand } from './reindex.js';
import { statusCommand } from './status.js';
import { stopCommand } from './stop.js';
import { whoCommand } from './who.js';
import { whoamiCommand } from './whoami.js';

/**
 * THE registration point for commands — the same shape as
 * `channels/index.ts` and `agent/registry.ts` (ADR-007).
 *
 * To add a command:
 *   1. write `src/commands/builtin/<name>.ts` exporting a `Command`
 *   2. add one import + one `registry.register(...)` line below
 *
 * `/help` picks it up automatically. Nothing else changes.
 */
export function registerBuiltinCommands(
  registry: CommandRegistry = new SimpleCommandRegistry(),
): CommandRegistry {
  registry.register(allowCommand);
  registry.register(denyCommand);
  registry.register(helpCommand);
  registry.register(newCommand);
  registry.register(projectsCommand);
  registry.register(reindexCommand);
  registry.register(statusCommand);
  registry.register(stopCommand);
  registry.register(whoCommand);
  registry.register(whoamiCommand);
  return registry;
}

export {
  allowCommand,
  denyCommand,
  helpCommand,
  newCommand,
  projectsCommand,
  reindexCommand,
  statusCommand,
  stopCommand,
  whoCommand,
  whoamiCommand,
};
