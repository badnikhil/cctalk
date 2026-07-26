import type { Config } from '../config/schema.js';
import type { Command, CommandContext, CommandRegistry, CommandResult } from './types.js';

/**
 * The command registry.
 *
 * Deliberately mirrors the channel/runner registries (ADR-007): explicit
 * registration, duplicate names are a programming error, and the set of
 * commands is answerable by reading one file (`builtin/index.ts`).
 */

export class CommandRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandRegistryError';
  }
}

/**
 * A bare command word: `/help`, `/re-index`, `/new`.
 *
 * The strictness matters. A question that *starts* with a slash but is not a
 * command word — `/home/nikhil/Desktop/cctalk/src/index.ts what does this do?` —
 * must fall through to the agent rather than produce "unknown command".
 */
const COMMAND_WORD = /^[a-z][a-z0-9_-]{0,31}$/;

export class SimpleCommandRegistry implements CommandRegistry {
  readonly #commands = new Map<string, Command>();
  readonly #aliases = new Map<string, string>();

  register(command: Command): this {
    const name = command.name.toLowerCase();
    if (!COMMAND_WORD.test(name)) {
      throw new CommandRegistryError(`command name "${command.name}" is not a valid command word`);
    }
    if (this.#commands.has(name) || this.#aliases.has(name)) {
      throw new CommandRegistryError(`command "${name}" is already registered`);
    }
    this.#commands.set(name, command);
    for (const rawAlias of command.aliases ?? []) {
      const alias = rawAlias.toLowerCase();
      if (this.#commands.has(alias) || this.#aliases.has(alias)) {
        throw new CommandRegistryError(`command alias "${alias}" collides with an existing command`);
      }
      this.#aliases.set(alias, name);
    }
    return this;
  }

  has(nameOrAlias: string): boolean {
    return this.get(nameOrAlias) !== undefined;
  }

  get(nameOrAlias: string): Command | undefined {
    const key = nameOrAlias.toLowerCase();
    const direct = this.#commands.get(key);
    if (direct) return direct;
    const target = this.#aliases.get(key);
    return target ? this.#commands.get(target) : undefined;
  }

  /** Canonical commands, sorted by name. Aliases are not listed separately. */
  list(): Command[] {
    return [...this.#commands.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  parse(text: string): { name: string; args: string } | undefined {
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('/')) return undefined;
    const body = trimmed.slice(1);
    const match = /^(\S+)\s*([\s\S]*)$/.exec(body);
    if (!match?.[1]) return undefined;
    // Tolerate `/help@bot` (Telegram-style addressing) without knowing about it.
    const word = match[1].split('@')[0] ?? match[1];
    return { name: word.toLowerCase(), args: (match[2] ?? '').trim() };
  }

  match(text: string): Command | undefined {
    const parsed = this.parse(text);
    if (!parsed) return undefined;
    return this.get(parsed.name);
  }
}

/** Is this token shaped like a command word (as opposed to a path or a URL)? */
export function isCommandWord(name: string): boolean {
  return COMMAND_WORD.test(name);
}

export class CommandDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandDenied';
  }
}

/**
 * Is this command owner-only *under this configuration*?
 *
 * The one reader of `Command.ownerOnly`. Both `dispatchCommand` (what may run)
 * and `/help` (what is listed) go through it, so the advertised set and the
 * runnable set cannot drift — a command that is hidden but runnable, or listed
 * but refused, is worse than either.
 */
export function isOwnerOnly(command: Command, config: Config): boolean {
  const rule = command.ownerOnly;
  return typeof rule === 'function' ? rule(config) : rule === true;
}

/**
 * Run a command with the shared policy applied.
 *
 * Owner-only enforcement lives here, not in each command, so a new command
 * cannot forget it and every dispatch path (pipeline, future HTTP admin, tests)
 * enforces it identically.
 */
export async function dispatchCommand(ctx: CommandContext): Promise<CommandResult> {
  if (isOwnerOnly(ctx.command, ctx.config) && ctx.contact.role !== 'owner') {
    throw new CommandDenied(
      ctx.command.ownerOnlyMessage?.(ctx.config) ?? `/${ctx.command.name} is owner-only.`,
    );
  }
  return await ctx.command.run(ctx);
}
