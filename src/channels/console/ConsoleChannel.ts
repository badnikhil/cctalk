import readline from 'node:readline';

import type { Store } from '../../store/Store.js';
import type { ChannelStatus, InboundMessage, OutboundMessage } from '../../types/message.js';
import type { Logger } from '../../util/logger.js';
import type { Channel, ChannelCapabilities } from '../Channel.js';
import type { ConsoleChannelConfig } from './config.js';

/**
 * A `Channel` over stdin/stdout.
 *
 * This is the proof that the channel abstraction is real: the entire bridge —
 * allowlist, rate limits, quiet hours, commands, sessions, the agent, the
 * anti-ban pacing — runs end to end with **zero WhatsApp involvement**, no QR
 * code, and no ban risk. If a behaviour cannot be reproduced here, it is
 * WhatsApp-specific and does not belong in core.
 *
 * It also impersonates: `senderId` comes from config (`--as`), so you can test
 * as the owner, as a trusted contact, or as a complete stranger and watch the
 * allowlist do nothing at all (ADR-002), which is the correct behaviour and
 * impossible to verify safely on a real number.
 */
export const CONSOLE_CHANNEL_NAME = 'console';

export interface ConsoleChannelDeps {
  logger: Logger;
  store: Store;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

const ESC = '\u001b';
const DIM = `${ESC}[2m`;
const BOLD = `${ESC}[1m`;
const CYAN = `${ESC}[36m`;
const GREEN = `${ESC}[32m`;
const RESET = `${ESC}[0m`;
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

export class ConsoleChannel implements Channel {
  readonly name = CONSOLE_CHANNEL_NAME;
  readonly capabilities: ChannelCapabilities;

  readonly #config: ConsoleChannelConfig;
  readonly #logger: Logger;
  readonly #input: NodeJS.ReadableStream;
  readonly #output: NodeJS.WritableStream;
  readonly #messageHandlers: Array<(m: InboundMessage) => void> = [];
  readonly #statusHandlers: Array<(s: ChannelStatus) => void> = [];

  #rl: readline.Interface | undefined;
  #seq = 0;
  #typing = false;
  #started = false;
  #stopped = false;
  #color: boolean;

  constructor(config: ConsoleChannelConfig, deps: ConsoleChannelDeps) {
    this.#config = config;
    this.#logger = deps.logger;
    this.#input = deps.input ?? process.stdin;
    this.#output = deps.output ?? process.stdout;
    this.#color = config.color && Boolean((this.#output as NodeJS.WriteStream).isTTY);
    this.capabilities = {
      typing: true,
      readReceipts: true,
      quotedReplies: false,
      markdown: config.markdown,
      maxMessageLength: config.maxMessageLength,
    };
  }

  /** The identity messages are sent as. Shown in the banner. */
  get senderId(): string {
    return this.#config.senderId;
  }

  get conversationId(): string {
    return this.#config.conversationId;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    this.#rl = readline.createInterface({
      input: this.#input,
      output: this.#output,
      prompt: this.#paint(`${CYAN}you>${RESET} `),
      terminal: Boolean((this.#output as NodeJS.WriteStream).isTTY),
    });

    this.#rl.on('line', (line: string) => {
      const text = line.trim();
      if (text !== '') this.#emit(text);
      this.#showPrompt();
    });

    this.#rl.on('close', () => {
      this.#status({ kind: 'disconnected', willReconnect: false, reason: 'stdin closed' });
    });

    this.#status({ kind: 'connected', selfId: this.#config.senderId });
    this.print(
      `${DIM}connected as ${RESET}${BOLD}${this.#config.senderId}${RESET}${DIM} in conversation ${
        this.#config.conversationId
      }. Ctrl-D to quit, /help for commands.${RESET}`,
    );
    this.#showPrompt();
  }

  /** The prompt is a TTY affordance; piped input must not be littered with it. */
  #showPrompt(): void {
    if ((this.#output as NodeJS.WriteStream).isTTY) this.#rl?.prompt(true);
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#rl?.close();
    this.#rl = undefined;
  }

  async send(msg: OutboundMessage): Promise<void> {
    this.print(`${GREEN}cctalk>${RESET} ${msg.text}`);
  }

  async setTyping(_conversationId: string, on: boolean): Promise<void> {
    if (!this.#config.showTyping || on === this.#typing) return;
    this.#typing = on;
    if (on) this.print(`${DIM}· typing…${RESET}`);
  }

  async markRead(_msg: InboundMessage): Promise<void> {
    /* Nothing meaningful to show for a terminal; exists to exercise the port. */
  }

  onMessage(handler: (m: InboundMessage) => void): void {
    this.#messageHandlers.push(handler);
  }

  onStatus(handler: (s: ChannelStatus) => void): void {
    this.#statusHandlers.push(handler);
  }

  /** Feed a line as if it had been typed. Used by tests. */
  submit(text: string): InboundMessage {
    return this.#emit(text);
  }

  #emit(text: string): InboundMessage {
    this.#seq += 1;
    const message: InboundMessage = {
      channel: this.name,
      conversationId: this.#config.conversationId,
      senderId: this.#config.senderId,
      ...(this.#config.senderDisplay !== undefined ? { senderDisplay: this.#config.senderDisplay } : {}),
      text,
      isGroup: this.#config.isGroup,
      // Unique per line: replaying the same question must actually re-run, or
      // the harness would be useless for iterating on a prompt.
      messageId: `console-${process.pid}-${this.#seq}`,
      timestamp: Date.now(),
      raw: { source: 'console', seq: this.#seq },
    };
    for (const handler of this.#messageHandlers) {
      try {
        handler(message);
      } catch (err) {
        this.#logger.error({ err }, 'console message handler threw');
      }
    }
    return message;
  }

  #status(status: ChannelStatus): void {
    for (const handler of this.#statusHandlers) {
      try {
        handler(status);
      } catch (err) {
        this.#logger.error({ err }, 'console status handler threw');
      }
    }
  }

  /** Write a line without eating the prompt the user is typing into. */
  print(text: string): void {
    const out = this.#output as NodeJS.WriteStream;
    if (this.#rl && out.isTTY) {
      readline.cursorTo(out, 0);
      readline.clearLine(out, 0);
    }
    out.write(`${this.#paint(text)}\n`);
    this.#showPrompt();
  }

  #paint(text: string): string {
    return this.#color ? text : text.replace(ANSI_RE, '');
  }
}
