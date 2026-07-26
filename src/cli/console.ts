import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import type { AgentEvent, AgentRequest, AgentRunner } from '../agent/AgentRunner.js';
import { AgentRunnerRegistry, registerBuiltinRunners } from '../agent/registry.js';
import { ChannelRegistry, registerBuiltinChannels } from '../channels/index.js';
import { consoleChannel, CONSOLE_CHANNEL_NAME, ConsoleChannel } from '../channels/console/index.js';
import { ConfigError } from '../config/load.js';
import type { Config } from '../config/schema.js';
import { createApp, type App } from '../core/app.js';
import { PreflightError } from '../core/preflight.js';
import { noSleep } from '../safety/delay.js';
import { createLogger, type LogLevel } from '../util/logger.js';

/**
 * `npm run dev:console` — the whole bridge, on stdin/stdout.
 *
 * The point: every behaviour that matters (allowlist silence, rate limits,
 * quiet hours, commands, session continuity, chunking, the anti-ban pacing) is
 * exercised end to end **without touching WhatsApp**, so iterating on the
 * pipeline costs nothing and risks no ban.
 *
 * The console channel is registered into a *local* registry here rather than in
 * `src/channels/index.ts`: a production daemon on a real phone number should not
 * be listening on stdin, and that file belongs to the WhatsApp agent.
 */

const USAGE = `cctalk console harness — the pipeline with no chat app attached.

Usage:
  npm run dev:console -- [options]

Options:
  --as <contactId>       Send as this id (default: first enabled contact).
                         Use a real one (whatsapp:919XXXXXXXXX) to test that
                         contact's roots, or anything unknown to watch
                         default-deny answer with silence.
  --conversation <id>    Conversation id (default: "console")
  --group                Pretend it is a group chat
  --markdown <flavor>    whatsapp | markdownv2 | html | none   (default: none)
  --no-delays            Skip the safety delays (fast iteration)
  --fake-agent           Use a built-in echo runner instead of the real one.
                         Lets you exercise routing before/without a runner.
  -c, --config <path>    Config file
  --log-level <lvl>      trace|debug|info|warn|error|fatal|silent (default: warn)
  -h, --help             Show this help

Then just type. /help lists commands, Ctrl-D quits.
`;

const LOG_LEVELS: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];

/**
 * A runner that answers without spending anything. Lives here, not in
 * `src/agent/`, because it is a harness fixture and not a real runner.
 */
class EchoRunner implements AgentRunner {
  readonly name = 'echo';
  #turn = 0;

  async *run(req: AgentRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    this.#turn += 1;
    const sessionId = req.sessionId ?? `echo-session-${Date.now()}`;
    yield { type: 'session', sessionId };
    yield { type: 'tool', name: 'Read', summary: `${req.cwd} (pretend)` };
    if (signal.aborted) {
      yield { type: 'error', message: 'aborted', retryable: false };
      return;
    }
    const digest = req.systemPromptAppend?.includes('Projects this person may ask about')
      ? 'I can see your project index.'
      : 'No project digest was attached.';
    yield {
      type: 'done',
      text:
        `*echo runner* (turn ${this.#turn}, session ${sessionId})\n\n` +
        `You asked: ${req.prompt}\n\n` +
        `cwd: ${req.cwd}\nroots: ${req.roots.join(', ')}\npolicy: ${req.policy}\n${digest}`,
      sessionId,
      costUsd: 0,
      numTurns: 1,
    };
  }
}

interface ConsoleOptions {
  as?: string;
  conversation: string;
  group: boolean;
  markdown: 'whatsapp' | 'markdownv2' | 'html' | 'none';
  delays: boolean;
  fakeAgent: boolean;
  config?: string;
  logLevel: LogLevel;
}

function parseConsoleArgs(argv: string[]): ConsoleOptions | 'help' {
  const { values } = parseArgs({
    args: argv,
    options: {
      as: { type: 'string' },
      conversation: { type: 'string' },
      group: { type: 'boolean', default: false },
      markdown: { type: 'string' },
      'no-delays': { type: 'boolean', default: false },
      'fake-agent': { type: 'boolean', default: false },
      config: { type: 'string', short: 'c' },
      'log-level': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help === true) return 'help';

  const markdown = typeof values.markdown === 'string' ? values.markdown : 'none';
  if (!['whatsapp', 'markdownv2', 'html', 'none'].includes(markdown)) {
    throw new Error(`unknown --markdown "${markdown}"`);
  }
  const rawLevel = typeof values['log-level'] === 'string' ? values['log-level'].toLowerCase() : 'warn';
  if (!LOG_LEVELS.includes(rawLevel as LogLevel)) throw new Error(`unknown --log-level "${rawLevel}"`);

  return {
    ...(typeof values.as === 'string' ? { as: values.as } : {}),
    conversation: typeof values.conversation === 'string' ? values.conversation : 'console',
    group: values.group === true,
    markdown: markdown as ConsoleOptions['markdown'],
    delays: values['no-delays'] !== true,
    fakeAgent: values['fake-agent'] === true,
    ...(typeof values.config === 'string' ? { config: values.config } : {}),
    logLevel: rawLevel as LogLevel,
  };
}

/** First enabled contact, so `--as` is usually unnecessary. */
function defaultSender(config: Config): string {
  return config.contacts.find((c) => c.enabled)?.id ?? 'console:local';
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: ConsoleOptions | 'help';
  try {
    options = parseConsoleArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (options === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  // Bind to a const so closures below keep the narrowed type.
  const opts = options;

  const logger = createLogger({ level: opts.logLevel });

  // Local registry: builtins plus the console channel, which is deliberately
  // absent from `registerBuiltinChannels()`.
  const channels = registerBuiltinChannels(new ChannelRegistry());
  channels.register(consoleChannel);
  const runners = registerBuiltinRunners(new AgentRunnerRegistry());
  const echo = new EchoRunner();
  if (opts.fakeAgent) runners.register({ name: echo.name, create: () => echo });

  let app: App;
  try {
    app = await createApp({
      logger,
      ...(opts.config !== undefined ? { configPath: opts.config } : {}),
      channelRegistry: channels,
      runnerRegistry: runners,
      ...(opts.delays ? {} : { sleep: noSleep }),
      // The harness must still refuse to start on a broken config — that is one
      // of the things it is here to catch — but a fake agent has no binary.
      preflight: {
        ...(opts.fakeAgent ? { skipBinaryCheck: true } : {}),
        // The harness speaks as a contact of *another* channel by design.
        quietChannels: [CONSOLE_CHANNEL_NAME],
      },
      configure: (config) => {
        // Only the console channel runs here: connecting the real WhatsApp
        // session while poking at the pipeline would be a genuinely bad idea.
        for (const block of Object.values(config.channels)) block.enabled = false;
        config.channels[CONSOLE_CHANNEL_NAME] = {
          enabled: true,
          senderId: opts.as ?? defaultSender(config),
          conversationId: opts.conversation,
          markdown: opts.markdown,
          isGroup: opts.group,
        };
        if (opts.fakeAgent) config.agent.runner = echo.name;
      },
    });
  } catch (err) {
    if (err instanceof ConfigError || err instanceof PreflightError) {
      process.stderr.write(`\n${err.message}\n\n`);
    } else {
      process.stderr.write(`\n${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n\n`);
    }
    return 1;
  }

  const channel = app.channels.find((c) => c.name === CONSOLE_CHANNEL_NAME);
  const sender = channel instanceof ConsoleChannel ? channel.senderId : (opts.as ?? '?');
  const known = app.config.contacts.some((c) => c.id === sender && c.enabled);

  process.stdout.write(
    [
      '',
      `cctalk console harness — config ${app.configPath}`,
      `  as:      ${sender}${known ? '' : '   <-- NOT on the allowlist: expect total silence (this is correct)'}`,
      `  runner:  ${app.runner.name}`,
      `  delays:  ${opts.delays ? 'on (real pacing)' : 'off'}`,
      '',
    ].join('\n'),
  );

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) process.exit(1);
    stopping = true;
    void app.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  channel?.onStatus((status) => {
    if (status.kind === 'disconnected') shutdown();
  });

  await app.start();
  return await new Promise<number>(() => undefined);
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    });
}
