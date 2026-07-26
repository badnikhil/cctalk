import pino from 'pino';

/**
 * The logger port. Every module takes a `Logger` via its dependencies instead of
 * importing pino directly, so the logging backend stays swappable.
 */
export type Logger = pino.Logger;

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'silent';

export interface LoggerOptions {
  /** Explicit level. Defaults to `$CCTALK_LOG_LEVEL` / `$LOG_LEVEL`, else info (prod) / debug (dev). */
  level?: LogLevel;
  /** Force pretty output on/off. Defaults to pretty whenever NODE_ENV !== 'production'. */
  pretty?: boolean;
  /** Static fields merged into every line. */
  base?: Record<string, unknown>;
}

function envLevel(): LogLevel | undefined {
  const raw = process.env['CCTALK_LOG_LEVEL'] ?? process.env['LOG_LEVEL'];
  if (!raw) return undefined;
  const level = raw.toLowerCase() as LogLevel;
  const allowed: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'];
  return allowed.includes(level) ? level : undefined;
}

function isProduction(): boolean {
  return process.env['NODE_ENV'] === 'production';
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const level = opts.level ?? envLevel() ?? (isProduction() ? 'info' : 'debug');
  const pretty = opts.pretty ?? !isProduction();

  return pino({
    level,
    base: opts.base ?? {},
    // `raw` is the channel-specific escape hatch on InboundMessage and can be a
    // huge library object (e.g. a full Baileys payload). Never let it reach the
    // log stream by accident.
    redact: {
      paths: ['raw', '*.raw', 'msg.raw', 'message.raw', 'inbound.raw'],
      remove: true,
    },
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'HH:MM:ss.l',
              ignore: 'pid,hostname',
              singleLine: false,
            },
          },
        }
      : {}),
  });
}

/** Process-wide default logger. Prefer a child logger per module. */
export const logger: Logger = createLogger();

/** `moduleLogger('whatsapp')` -> logger tagged with `{ mod: 'whatsapp' }`. */
export function moduleLogger(mod: string, parent: Logger = logger): Logger {
  return parent.child({ mod });
}
