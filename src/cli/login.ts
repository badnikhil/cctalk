/**
 * `npm run login` — pair cctalk with the user's WhatsApp account.
 *
 * This links cctalk as a **companion device**, exactly like WhatsApp Web: the
 * user's own number, the user's own chats. It does not create an account and it
 * does not message anybody — the channel is structurally incapable of that (see
 * the invariant at the top of `src/channels/whatsapp/index.ts`).
 *
 * Two pairing methods, both driven by the same channel:
 *
 *   npm run login                          scan a QR code
 *   npm run login -- --pairing-code 919... type an 8-character code on the phone
 *
 * Re-running when already linked does **not** force a re-pair: it verifies the
 * existing session and says so.
 */

import process from 'node:process';

import QRCode from 'qrcode';

import { WhatsAppChannel, WhatsAppConfigSchema } from '../channels/whatsapp/index.js';
import { hasExistingCreds } from '../channels/whatsapp/auth.js';
import { ConfigError, formatZodIssues, loadConfig } from '../config/load.js';
import type { ChannelConfig } from '../config/schema.js';
import { createJsonFileStore } from '../store/jsonFile.js';
import type { ChannelStatus } from '../types/message.js';
import { createLogger } from '../util/logger.js';
import { cctalkHome } from '../util/paths.js';

const USAGE = `
cctalk — WhatsApp login

  npm run login                             pair by scanning a QR code
  npm run login -- --pairing-code 919XXXXXXXXX
                                            pair by typing an 8-character code
  npm run login -- --config <path>          use a specific config file
  npm run login -- --timeout <seconds>      give up after N seconds (default 180)
  npm run login -- --help

The session is stored in the channel's authDir. That directory IS a logged-in
WhatsApp session: anyone who copies it can read and send as you. Never commit
it, never sync it, never paste it anywhere.
`.trim();

interface Args {
  help: boolean;
  configPath: string | undefined;
  pairingPhone: string | undefined;
  timeoutSec: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { help: false, configPath: undefined, pairingPhone: undefined, timeoutSec: 180 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--config':
        args.configPath = argv[++i];
        break;
      case '--pairing-code':
        args.pairingPhone = argv[++i];
        break;
      case '--timeout':
        args.timeoutSec = Number(argv[++i]);
        break;
      default:
        throw new Error(`unknown argument "${String(arg)}" (try --help)`);
    }
  }
  if (!Number.isFinite(args.timeoutSec) || args.timeoutSec <= 0) {
    throw new Error('--timeout must be a positive number of seconds');
  }
  if (args.configPath !== undefined && args.configPath.trim() === '') {
    throw new Error('--config needs a path');
  }
  if (args.pairingPhone !== undefined && args.pairingPhone.replace(/\D/g, '').length < 8) {
    throw new Error('--pairing-code needs your phone number in international form, digits only, e.g. 919XXXXXXXXX');
  }
  return args;
}

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

/**
 * Read the `channels.whatsapp` block, if there is a config at all.
 *
 * A missing config is fine — pairing before writing config is the natural
 * order, and the channel's own defaults are enough to log in. A config that
 * exists but is broken is a hard error, per ADR-008.
 *
 * Note: no `knownRunners` cross-check here. Login must work before the agent
 * runner exists, and it never touches the runner.
 */
async function loadWhatsAppBlock(configPath: string | undefined): Promise<{
  block: ChannelConfig;
  sourcePath: string | undefined;
}> {
  try {
    const loadOpts = configPath ? { path: configPath } : {};
    const { config, sourcePath } = await loadConfig(loadOpts);
    const block = config.channels['whatsapp'];
    if (!block) {
      out('note: your config has no "channels.whatsapp" block; using defaults for this login.');
      return { block: { enabled: true }, sourcePath };
    }
    return { block, sourcePath };
  } catch (err) {
    if (err instanceof ConfigError && err.message.includes('no cctalk config file found') && !configPath) {
      out('note: no config file found; using defaults for this login.');
      out('      (copy config/cctalk.config.example.jsonc to config/cctalk.config.jsonc afterwards)');
      out();
      return { block: { enabled: true }, sourcePath: undefined };
    }
    throw err;
  }
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    out(USAGE);
    return 0;
  }

  out('cctalk - WhatsApp login');
  out();

  const { block, sourcePath } = await loadWhatsAppBlock(args.configPath);

  const parsed = WhatsAppConfigSchema.safeParse(block);
  if (!parsed.success) {
    throw new ConfigError(
      'the channels.whatsapp config block is invalid',
      formatZodIssues(parsed.error).map((d) => `channels.whatsapp.${d}`),
      sourcePath,
    );
  }
  const config = parsed.data;

  // Keep the terminal readable: the QR is the point, not the log stream.
  const logger = createLogger(process.env['CCTALK_LOG_LEVEL'] ? {} : { level: 'warn' });
  const dataDir = cctalkHome();
  const store = createJsonFileStore({ logger });
  await store.init();

  const channel = new WhatsAppChannel(config, { logger, store, dataDir });
  const alreadyLinked = await hasExistingCreds(channel.authDir);

  out(`  session directory   ${channel.authDir}`);
  out(`  single-instance     ${channel.lockPath}`);
  out(`  device name         ${config.deviceName} (shown in Linked Devices)`);
  if (sourcePath) out(`  config              ${sourcePath}`);
  out();

  if (alreadyLinked) {
    out('This machine already has a WhatsApp session. Verifying it is still valid...');
    out('(nothing will be re-paired; delete the session directory above if you want a fresh pairing)');
  } else if (args.pairingPhone) {
    out(`Requesting a pairing code for +${args.pairingPhone.replace(/\D/g, '')}...`);
  } else {
    out('Waiting for a QR code from WhatsApp...');
  }
  out();

  let settled = false;
  let exitCode = 1;
  let pairingCodeRequested = false;
  let qrCount = 0;

  const done = new Promise<void>((resolve) => {
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      exitCode = code;
      resolve();
    };

    channel.onStatus((status: ChannelStatus) => {
      void (async () => {
        switch (status.kind) {
          case 'qr': {
            // In pairing-code mode the QR event is simply our signal that the
            // socket is up and unregistered — that is when requestPairingCode()
            // can actually be sent.
            if (args.pairingPhone) {
              if (pairingCodeRequested) return;
              pairingCodeRequested = true;
              try {
                const code = await channel.requestPairingCode(args.pairingPhone);
                out('  Pairing code:  ' + code.match(/.{1,4}/g)?.join('-'));
                out();
                out('  On your phone:  WhatsApp -> Settings -> Linked Devices -> Link a Device');
                out('                  -> "Link with phone number instead", then type the code above.');
                out();
              } catch (err) {
                out(`  Could not request a pairing code: ${String(err)}`);
                out('  Falling back is not automatic — re-run without --pairing-code to use a QR.');
                finish(1);
              }
              return;
            }

            qrCount += 1;
            const rendered = await QRCode.toString(status.data, { type: 'terminal', small: true });
            if (qrCount === 1) {
              out('Scan this with your phone:');
            } else {
              out(`The previous code expired. Scan this one (#${qrCount}):`);
            }
            out();
            out(rendered);
            out('  On your phone:  WhatsApp -> Settings -> Linked Devices -> Link a Device');
            out('                  then point the camera at the code above.');
            out();
            return;
          }

          case 'connecting':
            return;

          case 'connected':
            out('  [ok] Linked.');
            if (status.selfId) {
              out(`       Account: ${status.selfId}`);
              out();
              out('       Put exactly that id in your allowlist:');
              out(`         "contacts": [{ "id": "${status.selfId}", "name": "me", "role": "owner", "roots": ["/path/to/project"] }]`);
            }
            out();
            out('  Next: npm run dev');
            finish(0);
            return;

          case 'disconnected':
            if (!status.willReconnect) {
              out(`  [!!] Disconnected: ${status.reason ?? 'unknown reason'}`);
            }
            return;

          case 'logged_out':
            out(`  [!!] ${status.reason ?? 'this device was logged out'}`);
            out(`       Delete ${channel.authDir} and run this again to pair from scratch.`);
            finish(1);
            return;

          case 'fatal':
            out(`  [!!] ${status.error}`);
            finish(1);
            return;
        }
      })().catch((err: unknown) => {
        out(`  [!!] ${String(err)}`);
        finish(1);
      });
    });

    const timeout = setTimeout(() => {
      out();
      out(`  [!!] Gave up after ${args.timeoutSec}s without completing the pairing.`);
      finish(1);
    }, args.timeoutSec * 1000);
    timeout.unref();

    const onSignal = (): void => {
      out();
      out('  Cancelled.');
      finish(130);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });

  try {
    await channel.start();
  } catch (err) {
    out(`  [!!] ${err instanceof Error ? err.message : String(err)}`);
    await store.close();
    return 1;
  }

  await done;
  await channel.stop();
  await store.close();
  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    // ConfigError already renders its bullet list into `message` (ADR-008).
    out(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
