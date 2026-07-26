/**
 * `src/commands/` — slash commands.
 *
 * Contract in one line: **a command is one file plus one registry line**, it
 * returns text (or replies itself), and `/help` documents it for free.
 * See `agent-docs/05-pipeline.md`.
 */
export {
  SimpleCommandRegistry,
  CommandRegistryError,
  CommandDenied,
  dispatchCommand,
  isCommandWord,
  isOwnerOnly,
} from './registry.js';
export { registerBuiltinCommands } from './builtin/index.js';
export { formatAge, formatDuration, formatWhen, pluralize } from './format.js';
export type {
  AgentInfo,
  Command,
  CommandContext,
  CommandHost,
  CommandRegistry,
  CommandResult,
  OwnerOnly,
  RunSummary,
} from './types.js';
