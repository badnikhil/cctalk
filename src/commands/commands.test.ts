import { describe, expect, it } from 'vitest';

import { registerBuiltinCommands } from './builtin/index.js';
import { makeConfig } from '../core/__tests__/fakes.js';
import type { Config } from '../config/schema.js';
import {
  CommandRegistryError,
  SimpleCommandRegistry,
  isCommandWord,
  isOwnerOnly,
  dispatchCommand,
  CommandDenied,
} from './registry.js';
import type { Command, CommandContext } from './types.js';

const noop: Command = { name: 'noop', description: 'does nothing', run: () => 'ok' };

describe('SimpleCommandRegistry', () => {
  it('resolves by name and by alias', () => {
    const registry = new SimpleCommandRegistry();
    registry.register({ ...noop, name: 'projects', aliases: ['ls', 'repos'] });
    expect(registry.get('projects')?.name).toBe('projects');
    expect(registry.get('LS')?.name).toBe('projects');
    expect(registry.get('nope')).toBeUndefined();
  });

  it('treats a duplicate name or alias as a programming error', () => {
    const registry = new SimpleCommandRegistry();
    registry.register(noop);
    expect(() => registry.register(noop)).toThrow(CommandRegistryError);
    expect(() => registry.register({ ...noop, name: 'other', aliases: ['noop'] })).toThrow(
      CommandRegistryError,
    );
  });

  it('only lists canonical commands, sorted', () => {
    const registry = new SimpleCommandRegistry();
    registry.register({ ...noop, name: 'zulu' });
    registry.register({ ...noop, name: 'alpha', aliases: ['a'] });
    expect(registry.list().map((c) => c.name)).toEqual(['alpha', 'zulu']);
  });

  describe('parse', () => {
    const registry = new SimpleCommandRegistry();

    it('splits the command word from its arguments', () => {
      expect(registry.parse('/projects tracker app')).toEqual({ name: 'projects', args: 'tracker app' });
      expect(registry.parse('  /HELP  ')).toEqual({ name: 'help', args: '' });
    });

    it('is not a command at all without a leading slash', () => {
      expect(registry.parse('what changed yesterday?')).toBeUndefined();
    });

    it('tolerates Telegram-style @addressing', () => {
      expect(registry.parse('/help@cctalkbot')).toEqual({ name: 'help', args: '' });
    });
  });

  it('distinguishes a command word from a path', () => {
    expect(isCommandWord('help')).toBe(true);
    expect(isCommandWord('re-index')).toBe(true);
    expect(isCommandWord('home/nikhil/Desktop')).toBe(false);
    expect(isCommandWord('9lives')).toBe(false);
  });
});

function helpFor(role: 'owner' | 'trusted', config: Config = makeConfig()): string {
  const registry = registerBuiltinCommands();
  const help = registry.get('help');
  if (!help) throw new Error('no /help');
  const ctx = {
    command: help,
    registry,
    config,
    contact: { role },
  } as unknown as CommandContext;
  const result = help.run(ctx);
  return typeof result === 'string' ? result : '';
}

describe('the built-in set', () => {
  const registry = registerBuiltinCommands();

  it('registers exactly the documented commands', () => {
    expect(registry.list().map((c) => c.name)).toEqual([
      'allow',
      'deny',
      'help',
      'new',
      'projects',
      'reindex',
      'status',
      'stop',
      'who',
      'whoami',
    ]);
  });

  it('marks /reindex owner-only and /stop immediate', () => {
    expect(registry.get('reindex')?.ownerOnly).toBe(true);
    expect(registry.get('stop')?.immediate).toBe(true);
  });

  it('marks the allowlist commands owner-only — they hand out access', () => {
    for (const name of ['allow', 'deny', 'who']) {
      const command = registry.get(name);
      if (!command) throw new Error(`no /${name}`);
      expect(isOwnerOnly(command, makeConfig())).toBe(true);
    }
  });

  it('gives every command a one-line description', () => {
    for (const command of registry.list()) {
      expect(command.description.length).toBeGreaterThan(3);
      expect(command.description).not.toContain('\n');
    }
  });
});

describe('/help generation', () => {
  it('lists every visible command, straight from the registry', () => {
    const text = helpFor('owner');
    for (const command of registerBuiltinCommands().list()) {
      expect(text).toContain(command.usage ?? `/${command.name}`);
      expect(text).toContain(command.description);
    }
  });

  it('hides owner-only commands from everyone else', () => {
    expect(helpFor('trusted')).not.toContain('/reindex');
    expect(helpFor('owner')).toContain('/reindex');
  });

  it('picks up a newly registered command with no code change', () => {
    const registry = registerBuiltinCommands();
    registry.register({ name: 'ping', description: 'say pong', run: () => 'pong' });
    const help = registry.get('help');
    const ctx = {
      command: help,
      registry,
      config: makeConfig(),
      contact: { role: 'owner' },
    } as unknown as CommandContext;
    expect(String(help?.run(ctx))).toContain('/ping — say pong');
  });
});

describe('dispatchCommand', () => {
  const perChat = makeConfig();
  const globalScope = makeConfig({ session: { scope: 'global' } });

  it('enforces ownerOnly centrally', async () => {
    const command: Command = { name: 'x', description: 'x', ownerOnly: true, run: () => 'ran' };
    const ctx = { command, config: perChat, contact: { role: 'trusted' } } as unknown as CommandContext;
    await expect(dispatchCommand(ctx)).rejects.toThrow(CommandDenied);

    const ownerCtx = { command, config: perChat, contact: { role: 'owner' } } as unknown as CommandContext;
    expect(await dispatchCommand(ownerCtx)).toBe('ran');
  });

  /**
   * ADR-032: `ownerOnly` may depend on config, because a command's blast radius
   * can. `/new` is the case that forced it.
   */
  it('evaluates a conditional ownerOnly against the config', async () => {
    const command: Command = {
      name: 'x',
      description: 'x',
      ownerOnly: (config) => config.session.scope === 'global',
      run: () => 'ran',
    };
    const guest = { role: 'trusted' };

    expect(
      await dispatchCommand({ command, config: perChat, contact: guest } as unknown as CommandContext),
    ).toBe('ran');
    await expect(
      dispatchCommand({ command, config: globalScope, contact: guest } as unknown as CommandContext),
    ).rejects.toThrow(CommandDenied);
  });

  it('uses the command\'s own refusal wording when it has one', async () => {
    const command: Command = {
      name: 'x',
      description: 'x',
      ownerOnly: true,
      ownerOnlyMessage: () => 'because it would wipe everyone.',
      run: () => 'ran',
    };
    const ctx = { command, config: perChat, contact: { role: 'trusted' } } as unknown as CommandContext;
    await expect(dispatchCommand(ctx)).rejects.toThrow('because it would wipe everyone.');
  });
});

/**
 * `/new` — ADR-032 made it owner-only under `session.scope: "global"` because
 * one session served everybody. ADR-036 gave every non-owner their own session,
 * which removed the hazard the rule existed for, so the rule went with it.
 * These tests exist to stop it coming back by accident.
 */
describe('/new is open to everyone again (ADR-036 revising ADR-032)', () => {
  const registry = registerBuiltinCommands();

  it('is open to everyone in per-chat scope — you only reset yourself', () => {
    const command = registry.get('new');
    if (!command) throw new Error('no /new');
    expect(isOwnerOnly(command, makeConfig())).toBe(false);
  });

  it('is open to everyone in global scope too, because a guest has their own session', () => {
    const command = registry.get('new');
    if (!command) throw new Error('no /new');
    expect(isOwnerOnly(command, makeConfig({ session: { scope: 'global' } }))).toBe(false);
  });

  it('is listed in /help for a non-owner in both scopes', () => {
    expect(helpFor('trusted', makeConfig({ session: { scope: 'global' } }))).toContain('/new');
    expect(helpFor('trusted', makeConfig())).toContain('/new');
  });
});
