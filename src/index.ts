import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { ConfigError } from './config/load.js';
import { createApp, type App } from './core/app.js';
import { PreflightError } from './core/preflight.js';
import { createLogger, type LogLevel } from './util/logger.js';

const LOG_LEVELS: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];

function toLogLevel(value: string | undefined): LogLevel | undefined {
  if (value === undefined) return undefined;
  const lower = value.toLowerCase() as LogLevel;
  return LOG_LEVELS.includes(lower) ? lower : undefined;
}

/**
 * The daemon entry point (`npm run dev`, `npm start`).
 *
 * Responsibilities, and nothing else: parse a couple of flags, build the app
 * (`core/app.ts` does the actual composition), and own the process lifecycle —
 * signals, exit codes, and the last-resort error printer.
 *
 * Failure is loud and early by design (ADR-008): a bad config or a missing
 * `claude` binary stops the process here with a message you can act on, rather
 * than surfacing as silence the first time someone messages from their phone.
 */

const USAGE = `cctalk — bridge chat apps to the Claude Code CLI (read-only).

Usage:
  npm run dev -- [options]
  node dist/index.js [options]

Options:
  -c, --config <path>   Config file (default: $CCTALK_CONFIG, ./config/cctalk.config.jsonc, ...)
      --check           Validate config + preflight, print a summary, exit
      --log-level <lvl> trace|debug|info|warn|error|fatal|silent
  -h, --help            Show this help

Console harness (no WhatsApp involved):
  npm run dev:console -- --as whatsapp:919XXXXXXXXX
`;

interface CliOptions {
  config?: string;
  check: boolean;
  logLevel?: string;
}

function parseCliArgs(argv: string[]): CliOptions | 'help' {
  const { values } = parseArgs({
    args: argv,
    options: {
      config: { type: 'string', short: 'c' },
      check: { type: 'boolean', default: false },
      'log-level': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.help === true) return 'help';
  return {
    ...(typeof values.config === 'string' ? { config: values.config } : {}),
    check: values.check === true,
    ...(typeof values['log-level'] === 'string' ? { logLevel: values['log-level'] } : {}),
  };
}

/** Print the human-readable form of a startup failure. */
function reportStartupError(err: unknown): void {
  if (err instanceof ConfigError || err instanceof PreflightError) {
    process.stderr.write(`\n${err.message}\n\n`);
    return;
  }
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
  process.stderr.write(`\ncctalk failed to start:\n${message}\n\n`);
}

/**
 * Graceful shutdown: stop accepting, let in-flight replies finish, close the
 * store cleanly. A second signal means the user is done being patient.
 */
function installSignalHandlers(app: App): void {
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      app.logger.warn({ signal }, 'second signal — exiting immediately');
      process.exit(1);
    }
    shuttingDown = true;
    app.logger.info({ signal }, 'shutdown requested');
    void app
      .stop()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        app.logger.error({ err }, 'shutdown failed');
        process.exit(1);
      });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  process.on('unhandledRejection', (reason) => {
    app.logger.error({ reason }, 'unhandled rejection');
  });
  process.on('uncaughtException', (err) => {
    app.logger.fatal({ err }, 'uncaught exception — shutting down');
    void app.stop().finally(() => process.exit(1));
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let options: CliOptions | 'help';
  try {
    options = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (options === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  const level = toLogLevel(options.logLevel);
  if (options.logLevel !== undefined && level === undefined) {
    process.stderr.write(`unknown --log-level "${options.logLevel}"\n\n${USAGE}`);
    return 2;
  }
  const logger = createLogger(level ? { level } : {});

  let app: App;
  try {
    app = await createApp({
      logger,
      ...(options.config !== undefined ? { configPath: options.config } : {}),
    });
  } catch (err) {
    reportStartupError(err);
    return 1;
  }

  if (options.check) {
    process.stdout.write(
      [
        'cctalk config OK',
        `  file:      ${app.configPath}`,
        `  channels:  ${app.channels.map((c) => c.name).join(', ') || '(none enabled)'}`,
        `  runner:    ${app.runner.name} (${app.config.agent.model})`,
        `  binary:    ${app.preflight?.binaryPath ?? app.config.agent.binary}`,
        `  contacts:  ${app.config.contacts.filter((c) => c.enabled).length} enabled`,
        `  commands:  ${app.commands.list().map((c) => `/${c.name}`).join(' ')}`,
        '',
      ].join('\n'),
    );
    await app.store.close();
    return 0;
  }

  installSignalHandlers(app);

  try {
    await app.start();
  } catch (err) {
    reportStartupError(err);
    await app.stop().catch(() => undefined);
    return 1;
  }

  // Stay alive until a signal arrives; the channels hold the event loop open.
  return await new Promise<number>(() => undefined);
}

// Run only when executed directly, so tests can import `main`.
const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main()
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err: unknown) => {
      reportStartupError(err);
      process.exit(1);
    });
}
