import type { AgentEvent } from '../AgentRunner.js';

/**
 * NDJSON -> `AgentEvent` mapping, as pure functions.
 *
 * Everything here is deliberately free of process, timer and filesystem access:
 * the two runners own the messy part (spawning, killing, restarting) and hand
 * this module strings. That is what makes the mapping exhaustively testable
 * against the cases that actually break stream parsers — a line split across
 * two `data` events, a garbage line in the middle, a 20 MB line.
 *
 * ## The event stream (observed live on claude 2.1.220)
 *
 *   {"type":"system","subtype":"init",...}             session_id, tools, model
 *   {"type":"system","subtype":"thinking_tokens",...}
 *   {"type":"rate_limit_event",...}
 *   {"type":"assistant","message":{"content":[...]}}   thinking | text | tool_use
 *   {"type":"user","message":{"content":[...]}}        tool_result
 *   {"type":"system","subtype":"api_retry",...}
 *   {"type":"result",...}                              exactly one, terminal
 *
 * Unknown `type` values map to no events rather than to an error: the CLI adds
 * message kinds between releases (`rate_limit_event` was not in the brief and
 * showed up in the first live run), and a bridge that dies on an unrecognised
 * line would break on a routine `claude` update.
 */

// ---------------------------------------------------------------------------
// line splitting
// ---------------------------------------------------------------------------

/** 32 MiB. A single `result` line with a long answer is comfortably under this. */
export const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;

/**
 * Splits a byte/character stream into complete lines.
 *
 * Chunk boundaries fall wherever the OS pipe decides, which is regularly in the
 * middle of a JSON object, so the partial tail has to be carried to the next
 * chunk. A line that grows past `maxLineBytes` without a newline is abandoned
 * (and counted) rather than allowed to exhaust memory — a runaway line means
 * something is already wrong, and OOM-ing the daemon would be worse.
 */
export class NdjsonSplitter {
  #buffer = '';
  #overflowed = false;
  #dropped = 0;
  readonly #maxLineBytes: number;

  constructor(maxLineBytes: number = DEFAULT_MAX_LINE_BYTES) {
    this.#maxLineBytes = maxLineBytes;
  }

  /** Lines abandoned for exceeding `maxLineBytes`. */
  get droppedLines(): number {
    return this.#dropped;
  }

  /** Feed a chunk; get back every line completed by it. */
  push(chunk: string): string[] {
    const lines: string[] = [];
    let rest = chunk;

    while (rest.length > 0) {
      const nl = rest.indexOf('\n');
      if (nl === -1) {
        if (this.#overflowed) return lines;
        this.#buffer += rest;
        if (this.#buffer.length > this.#maxLineBytes) {
          this.#overflowed = true;
          this.#buffer = '';
          this.#dropped += 1;
        }
        return lines;
      }

      const piece = rest.slice(0, nl);
      rest = rest.slice(nl + 1);

      if (this.#overflowed) {
        // The newline ends the oversized line; resume with the next one.
        this.#overflowed = false;
        this.#buffer = '';
        continue;
      }

      const line = this.#buffer + piece;
      this.#buffer = '';
      if (line.trim() !== '') lines.push(line);
    }

    return lines;
  }

  /** Any trailing line not terminated by a newline. Call once at stream end. */
  flush(): string[] {
    if (this.#overflowed) {
      this.#overflowed = false;
      this.#buffer = '';
      return [];
    }
    const line = this.#buffer;
    this.#buffer = '';
    return line.trim() === '' ? [] : [line];
  }
}

// ---------------------------------------------------------------------------
// narrowing helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** Parse one NDJSON line. Returns `undefined` for anything unparseable. */
export function parseCliLine(line: string): Record<string, unknown> | undefined {
  const trimmed = line.trim();
  if (trimmed === '') return undefined;
  // Cheap rejection of the non-JSON noise a CLI can interleave (warnings,
  // progress bars, ANSI). Saves a throw on every such line.
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// error classification
// ---------------------------------------------------------------------------

export interface ErrorClassification {
  message: string;
  retryable: boolean;
}

/**
 * The single most important line in this file.
 *
 * HTTP 402 means the account cannot pay for this request right now. The
 * predecessor tool (openclaw) reacted to a 402 by disabling its auth profile
 * for ~five hours with no fallback — one refused request cost the user most of
 * a day, and that is the worst failure this project exists to avoid.
 *
 * So: 402 is surfaced as a plain, non-retryable error and **nothing is
 * disabled, cached, backed off, or remembered**. The next message tries again
 * from scratch. If the limit is still there the user gets told again, which is
 * strictly better than silence. Grep for `402` before adding any state here.
 */
export const BILLING_ERROR_MESSAGE =
  "Claude's API refused this request with HTTP 402 (usage/billing limit). " +
  'Nothing has been disabled — just ask again in a bit, or check the plan usage.';

/** Classify a terminal `result` object into a human message + retryability. */
/**
 * The CLI's internal diagnostic marker. It appears in `result` when a run is
 * interrupted — notably, killing the process on SIGTERM still produces a final
 * `result` line reading `[ede_diagnostic] result_type=user last_content_type=...`.
 * Useful in a log, meaningless in a WhatsApp message, so it never becomes one.
 */
const INTERNAL_DIAGNOSTIC = /^\[ede_diagnostic\]/;

export function classifyResult(result: Record<string, unknown>): ErrorClassification {
  const subtype = str(result['subtype']);
  const status = num(result['api_error_status']);
  const rawDetail =
    str(result['result']) ??
    arr(result['errors'])
      .map((e) => (isRecord(e) ? (str(e['message']) ?? JSON.stringify(e)) : String(e)))
      .filter((s) => s !== '')
      .join('; ');
  const detail = INTERNAL_DIAGNOSTIC.test(rawDetail.trim()) ? '' : rawDetail;

  if (status === 402) {
    return { message: BILLING_ERROR_MESSAGE, retryable: false };
  }
  if (status === 401 || status === 403) {
    return {
      message: `Claude's API rejected the credentials (HTTP ${status}). Re-authenticate the CLI on the host with \`claude auth\`.`,
      retryable: false,
    };
  }
  if (status === 429) {
    return { message: 'Claude\'s API is rate-limiting this account (HTTP 429).', retryable: true };
  }
  if (status !== undefined && status >= 500) {
    return { message: `Claude's API returned HTTP ${status}.`, retryable: true };
  }
  if (status !== undefined && status >= 400) {
    return {
      message: `Claude's API returned HTTP ${status}${detail ? `: ${clip(detail, 300)}` : ''}.`,
      retryable: false,
    };
  }

  switch (subtype) {
    case 'error_max_turns':
      return {
        message: 'The run hit its maximum number of turns before finishing.',
        // Retrying the identical request hits the identical cap.
        retryable: false,
      };
    case 'error_max_budget_usd':
      return { message: 'The run hit its spend cap before finishing.', retryable: false };
    case 'error_max_structured_output_retries':
      return { message: 'The run could not produce a valid structured response.', retryable: false };
    case 'error_during_execution':
      return {
        message: detail ? `The run failed: ${clip(detail, 300)}` : 'The run failed part-way through.',
        retryable: true,
      };
    default:
      return {
        message: detail
          ? `The run ended with "${subtype ?? 'unknown'}": ${clip(detail, 300)}`
          : `The run ended with "${subtype ?? 'unknown'}".`,
        retryable: true,
      };
  }
}

// ---------------------------------------------------------------------------
// message -> events
// ---------------------------------------------------------------------------

/** A short human label for a tool call, for `progress`/`tool` events. */
export function summarizeToolUse(name: string, input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const first =
    str(input['file_path']) ??
    str(input['notebook_path']) ??
    str(input['pattern']) ??
    str(input['path']) ??
    str(input['command']) ??
    str(input['url']);
  if (first === undefined) return undefined;
  const where = str(input['path']);
  if (name === 'Grep' && where !== undefined && str(input['pattern']) !== undefined) {
    return clip(`${String(input['pattern'])} in ${where}`, 120);
  }
  return clip(first, 120);
}

function contentBlocks(message: unknown): unknown[] {
  if (!isRecord(message)) return [];
  const content = message['content'];
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return arr(content);
}

/**
 * Map one parsed CLI message to zero or more `AgentEvent`s.
 *
 * Terminal-ness is the caller's business: this returns whatever the message
 * implies, and the runner enforces the "exactly one `done` or `error`"
 * invariant from `AgentRunner.ts`.
 */
export function eventsFromCliMessage(message: unknown): AgentEvent[] {
  if (!isRecord(message)) return [];
  const type = str(message['type']);
  if (type === undefined) return [];

  switch (type) {
    case 'system':
      return systemEvents(message);
    case 'assistant':
      return assistantEvents(message);
    case 'user':
      return userEvents(message);
    case 'result':
      return resultEvents(message);
    case 'rate_limit_event':
      return rateLimitEvents(message);
    default:
      return [];
  }
}

function systemEvents(message: Record<string, unknown>): AgentEvent[] {
  const subtype = str(message['subtype']);
  if (subtype === 'init') {
    const sessionId = str(message['session_id']);
    return sessionId ? [{ type: 'session', sessionId }] : [];
  }
  if (subtype === 'api_retry') {
    const attempt = num(message['attempt']);
    return [
      {
        type: 'progress',
        note: attempt === undefined ? 'retrying after an API error' : `retrying (attempt ${attempt})`,
      },
    ];
  }
  // thinking_tokens and friends are pure telemetry.
  return [];
}

function assistantEvents(message: Record<string, unknown>): AgentEvent[] {
  const events: AgentEvent[] = [];
  let sawThinking = false;

  for (const block of contentBlocks(message['message'])) {
    if (!isRecord(block)) continue;
    const blockType = str(block['type']);

    if (blockType === 'text') {
      const text = str(block['text']);
      if (text !== undefined && text !== '') events.push({ type: 'text', text });
      continue;
    }
    if (blockType === 'thinking') {
      // Emitted once per message, never with the thinking content itself: it is
      // often redacted, and it is not something to relay into a chat.
      if (!sawThinking) {
        sawThinking = true;
        events.push({ type: 'progress', note: 'thinking' });
      }
      continue;
    }
    if (blockType === 'tool_use') {
      const name = str(block['name']);
      if (name === undefined) continue;
      const summary = summarizeToolUse(name, block['input']);
      events.push(summary === undefined ? { type: 'tool', name } : { type: 'tool', name, summary });
    }
  }

  return events;
}

function userEvents(message: Record<string, unknown>): AgentEvent[] {
  const events: AgentEvent[] = [];

  for (const block of contentBlocks(message['message'])) {
    if (!isRecord(block)) continue;
    if (str(block['type']) !== 'tool_result') continue;
    if (block['is_error'] !== true) continue;

    // A blocked tool call lands here — this is how a guard denial becomes
    // visible to core's audit trail while the run is still going.
    const content = block['content'];
    const text =
      typeof content === 'string'
        ? content
        : arr(content)
            .map((c) => (isRecord(c) ? (str(c['text']) ?? '') : ''))
            .filter((s) => s !== '')
            .join(' ');
    events.push({ type: 'progress', note: `tool call refused: ${clip(text || 'no detail', 200)}` });
  }

  return events;
}

function rateLimitEvents(message: Record<string, unknown>): AgentEvent[] {
  const info = message['rate_limit_info'];
  if (!isRecord(info)) return [];
  const status = str(info['status']);
  if (status === undefined || status === 'allowed') return [];
  return [{ type: 'progress', note: `account rate limit status: ${status}` }];
}

function resultEvents(message: Record<string, unknown>): AgentEvent[] {
  const events: AgentEvent[] = [];

  // Surface every permission denial before the terminal event so core can audit
  // exactly what the guard refused, even on an otherwise successful run.
  for (const denial of arr(message['permission_denials'])) {
    if (!isRecord(denial)) continue;
    const name = str(denial['tool_name']) ?? 'a tool';
    const summary = summarizeToolUse(name, denial['tool_input']);
    events.push({
      type: 'progress',
      note: summary === undefined ? `denied: ${name}` : `denied: ${name} (${summary})`,
    });
  }

  const sessionId = str(message['session_id']);
  if (sessionId !== undefined) events.push({ type: 'session', sessionId });

  const isError = message['is_error'] === true;
  const subtype = str(message['subtype']);
  const text = str(message['result']) ?? '';

  if (!isError && subtype === 'success') {
    const costUsd = num(message['total_cost_usd']);
    const numTurns = num(message['num_turns']);
    events.push({
      type: 'done',
      text,
      sessionId: sessionId ?? '',
      ...(costUsd === undefined ? {} : { costUsd }),
      ...(numTurns === undefined ? {} : { numTurns }),
    });
    return events;
  }

  const { message: errMessage, retryable } = classifyResult(message);
  events.push({ type: 'error', message: errMessage, retryable });
  return events;
}

/** Is this message the terminal `result` object? */
export function isResultMessage(message: unknown): boolean {
  return isRecord(message) && str(message['type']) === 'result';
}

/** Convenience: raw NDJSON text -> events. Used by tests and one-shot replay. */
export function eventsFromNdjson(text: string): AgentEvent[] {
  const splitter = new NdjsonSplitter();
  const lines = [...splitter.push(text), ...splitter.flush()];
  const events: AgentEvent[] = [];
  for (const line of lines) {
    const parsed = parseCliLine(line);
    if (parsed === undefined) continue;
    events.push(...eventsFromCliMessage(parsed));
  }
  return events;
}
