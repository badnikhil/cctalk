import { CommandDenied, dispatchCommand, isCommandWord } from '../../commands/registry.js';
import type { CommandContext } from '../../commands/types.js';
import { handled, replyWith, requireContact, type Middleware } from '../types.js';

/**
 * Stage 5 — slash commands.
 *
 * Anything that is not a registered command falls through to the agent, and that
 * fall-through is deliberately generous: `/home/nikhil/Desktop/cctalk/src/index.ts
 * what does this do?` starts with a slash but is obviously a question, so only a
 * bare command *word* (`/help`, `/re-index`) can produce "unknown command".
 *
 * Owner-only enforcement lives in `dispatchCommand`, not here, so every dispatch
 * path enforces it identically.
 */
export const COMMANDS_STAGE = 'commands';

export function commandsMiddleware(): Middleware {
  return {
    name: COMMANDS_STAGE,
    async handle(ctx, next) {
      const contact = requireContact(ctx, COMMANDS_STAGE);
      const parsed = ctx.services.commands.parse(ctx.message.text);
      if (!parsed) return next();

      const command = ctx.services.commands.get(parsed.name);
      if (!command) {
        // Not a command word at all -> it is a question that happens to start
        // with a path. Hand it to the agent.
        if (!isCommandWord(parsed.name)) return next();
        return replyWith(COMMANDS_STAGE, `I don't know /${parsed.name}. Try /help.`, {
          reason: 'unknown command',
        });
      }

      const commandCtx: CommandContext = {
        command,
        invokedAs: parsed.name,
        args: parsed.args,
        argv: parsed.args === '' ? [] : parsed.args.split(/\s+/),
        message: ctx.message,
        contact,
        channel: ctx.channel,
        config: ctx.config,
        store: ctx.store,
        logger: ctx.logger.child({ command: command.name }),
        sessionKey: ctx.sessionKey,
        registry: ctx.services.commands,
        host: ctx.services.host,
        signal: ctx.signal,
        reply: async (text: string) => {
          await ctx.deliver.reply(text);
        },
      };

      await ctx.store.audit({
        kind: 'command',
        channel: ctx.message.channel,
        conversationId: ctx.message.conversationId,
        senderId: contact.id,
        messageId: ctx.message.messageId,
        detail: { command: command.name, invokedAs: parsed.name, hasArgs: parsed.args !== '' },
      });

      try {
        const result = await dispatchCommand(commandCtx);
        if (result === undefined || result.trim() === '') {
          return handled(COMMANDS_STAGE, `command:${command.name}`);
        }
        return replyWith(COMMANDS_STAGE, result, { reason: `command:${command.name}` });
      } catch (err) {
        if (err instanceof CommandDenied) {
          await ctx.store.audit({
            kind: 'command_denied',
            channel: ctx.message.channel,
            senderId: contact.id,
            detail: { command: command.name, role: contact.role },
          });
          return replyWith(COMMANDS_STAGE, err.message, { reason: 'owner only' });
        }
        const message = err instanceof Error ? err.message : String(err);
        ctx.logger.error({ err, command: command.name }, 'command failed');
        await ctx.store.audit({
          kind: 'command_error',
          channel: ctx.message.channel,
          senderId: contact.id,
          detail: { command: command.name, error: message },
        });
        return replyWith(COMMANDS_STAGE, `/${command.name} broke: ${message}`, {
          reason: 'command error',
        });
      }
    },
  };
}
