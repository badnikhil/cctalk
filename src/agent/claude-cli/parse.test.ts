import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '../AgentRunner.js';
import {
  BILLING_ERROR_MESSAGE,
  NdjsonSplitter,
  classifyResult,
  eventsFromCliMessage,
  eventsFromNdjson,
  isResultMessage,
  parseCliLine,
  summarizeToolUse,
} from './parse.js';

const init = {
  type: 'system',
  subtype: 'init',
  session_id: 'sess-1',
  tools: ['Read', 'Glob', 'Grep'],
  model: 'claude-sonnet-5',
  permissionMode: 'dontAsk',
};

const successResult = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'The magic word is BANANAPHONE.',
  session_id: 'sess-1',
  num_turns: 3,
  total_cost_usd: 0.084,
  api_error_status: null,
  permission_denials: [],
};

function types(events: AgentEvent[]): string[] {
  return events.map((e) => e.type);
}

// ---------------------------------------------------------------------------

describe('NdjsonSplitter', () => {
  it('splits whole lines', () => {
    expect(new NdjsonSplitter().push('{"a":1}\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
  });

  it('carries a partial line across chunk boundaries', () => {
    const s = new NdjsonSplitter();
    expect(s.push('{"ty')).toEqual([]);
    expect(s.push('pe":"res')).toEqual([]);
    expect(s.push('ult"}\n')).toEqual(['{"type":"result"}']);
  });

  it('handles a boundary that falls exactly on the newline', () => {
    const s = new NdjsonSplitter();
    expect(s.push('{"a":1}')).toEqual([]);
    expect(s.push('\n')).toEqual(['{"a":1}']);
  });

  it('handles several lines arriving in one chunk with a partial tail', () => {
    const s = new NdjsonSplitter();
    expect(s.push('{"a":1}\n{"b":2}\n{"c"')).toEqual(['{"a":1}', '{"b":2}']);
    expect(s.push(':3}\n')).toEqual(['{"c":3}']);
  });

  it('skips blank and whitespace-only lines', () => {
    expect(new NdjsonSplitter().push('\n\n  \n{"a":1}\n')).toEqual(['{"a":1}']);
  });

  it('returns an unterminated tail on flush', () => {
    const s = new NdjsonSplitter();
    s.push('{"a":1}');
    expect(s.flush()).toEqual(['{"a":1}']);
    expect(s.flush()).toEqual([]);
  });

  it('handles CRLF by leaving the CR on the line for JSON.parse to ignore', () => {
    const lines = new NdjsonSplitter().push('{"a":1}\r\n');
    expect(parseCliLine(lines[0] ?? '')).toEqual({ a: 1 });
  });

  it('parses a genuinely huge line', () => {
    const big = { type: 'result', subtype: 'success', result: 'x'.repeat(2_000_000) };
    const s = new NdjsonSplitter();
    const lines = s.push(`${JSON.stringify(big)}\n`);
    expect(lines).toHaveLength(1);
    expect(parseCliLine(lines[0] ?? '')?.['result']).toHaveLength(2_000_000);
    expect(s.droppedLines).toBe(0);
  });

  it('abandons a line past the cap instead of growing without bound', () => {
    const s = new NdjsonSplitter(64);
    expect(s.push('x'.repeat(200))).toEqual([]);
    expect(s.droppedLines).toBe(1);
    // ...and recovers cleanly on the next line.
    expect(s.push('tail-of-oversized-line\n{"a":1}\n')).toEqual(['{"a":1}']);
  });

  it('drops an oversized trailing line on flush rather than emitting a fragment', () => {
    const s = new NdjsonSplitter(16);
    s.push('y'.repeat(100));
    expect(s.flush()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('parseCliLine', () => {
  it('parses an object', () => {
    expect(parseCliLine('{"type":"result"}')).toEqual({ type: 'result' });
  });

  it('returns undefined for garbage, empty input and non-objects', () => {
    for (const line of ['', '   ', 'not json', '{"broken":', '[1,2]', '"str"', '42']) {
      expect(parseCliLine(line)).toBeUndefined();
    }
  });

  it('tolerates surrounding whitespace', () => {
    expect(parseCliLine('  {"a":1}  ')).toEqual({ a: 1 });
  });
});

// ---------------------------------------------------------------------------

describe('eventsFromCliMessage', () => {
  it('turns system/init into a session event', () => {
    expect(eventsFromCliMessage(init)).toEqual([{ type: 'session', sessionId: 'sess-1' }]);
  });

  it('ignores telemetry-only system messages', () => {
    expect(eventsFromCliMessage({ type: 'system', subtype: 'thinking_tokens' })).toEqual([]);
  });

  it('reports api_retry as progress', () => {
    expect(eventsFromCliMessage({ type: 'system', subtype: 'api_retry', attempt: 2 })).toEqual([
      { type: 'progress', note: 'retrying (attempt 2)' },
    ]);
  });

  it('extracts assistant text', () => {
    const events = eventsFromCliMessage({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'hello' }] },
    });
    expect(events).toEqual([{ type: 'text', text: 'hello' }]);
  });

  it('drops empty text blocks', () => {
    expect(
      eventsFromCliMessage({ type: 'assistant', message: { content: [{ type: 'text', text: '' }] } }),
    ).toEqual([]);
  });

  it('reports thinking once per message and never relays its content', () => {
    const events = eventsFromCliMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'secret reasoning' },
          { type: 'thinking', thinking: 'more' },
          { type: 'text', text: 'answer' },
        ],
      },
    });
    expect(events).toEqual([
      { type: 'progress', note: 'thinking' },
      { type: 'text', text: 'answer' },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret reasoning');
  });

  it('maps tool_use to a tool event with a summary', () => {
    expect(
      eventsFromCliMessage({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/srv/a/x.ts' } }],
        },
      }),
    ).toEqual([{ type: 'tool', name: 'Read', summary: '/srv/a/x.ts' }]);
  });

  it('handles a string content field', () => {
    expect(eventsFromCliMessage({ type: 'assistant', message: { content: 'plain' } })).toEqual([
      { type: 'text', text: 'plain' },
    ]);
  });

  it('surfaces a refused tool call from the tool_result', () => {
    const events = eventsFromCliMessage({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: true, content: 'Read on /etc/passwd is outside...' },
        ],
      },
    });
    expect(events).toEqual([
      { type: 'progress', note: 'tool call refused: Read on /etc/passwd is outside...' },
    ]);
  });

  it('says nothing about successful tool results', () => {
    expect(
      eventsFromCliMessage({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: 'file contents' }] },
      }),
    ).toEqual([]);
  });

  it('ignores unknown message types instead of failing', () => {
    // The CLI adds message kinds between releases (rate_limit_event appeared
    // in the first live run and was not in the documented list).
    expect(eventsFromCliMessage({ type: 'something_new_in_2_2', payload: {} })).toEqual([]);
    expect(eventsFromCliMessage(null)).toEqual([]);
    expect(eventsFromCliMessage('nope')).toEqual([]);
    expect(eventsFromCliMessage({})).toEqual([]);
  });

  it('only reports a rate limit when it is not "allowed"', () => {
    expect(
      eventsFromCliMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }),
    ).toEqual([]);
    expect(
      eventsFromCliMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }),
    ).toEqual([{ type: 'progress', note: 'account rate limit status: rejected' }]);
  });
});

// ---------------------------------------------------------------------------

describe('result mapping', () => {
  it('produces session then done on success', () => {
    const events = eventsFromCliMessage(successResult);
    expect(types(events)).toEqual(['session', 'done']);
    expect(events[1]).toEqual({
      type: 'done',
      text: 'The magic word is BANANAPHONE.',
      sessionId: 'sess-1',
      costUsd: 0.084,
      numTurns: 3,
    });
  });

  it('omits cost and turns when the CLI does not report them', () => {
    const events = eventsFromCliMessage({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      session_id: 's',
    });
    expect(events[1]).toEqual({ type: 'done', text: 'ok', sessionId: 's' });
  });

  it('reports every permission denial as progress before the terminal event', () => {
    const events = eventsFromCliMessage({
      ...successResult,
      permission_denials: [
        { tool_name: 'Read', tool_input: { file_path: '/etc/passwd' } },
        { tool_name: 'Bash', tool_input: { command: 'rm -rf /' } },
      ],
    });
    expect(types(events)).toEqual(['progress', 'progress', 'session', 'done']);
    expect(events[0]).toEqual({ type: 'progress', note: 'denied: Read (/etc/passwd)' });
    expect(events[1]).toEqual({ type: 'progress', note: 'denied: Bash (rm -rf /)' });
  });

  it('emits exactly one terminal event', () => {
    const events = eventsFromCliMessage(successResult);
    expect(events.filter((e) => e.type === 'done' || e.type === 'error')).toHaveLength(1);
  });

  it('identifies the terminal message', () => {
    expect(isResultMessage(successResult)).toBe(true);
    expect(isResultMessage(init)).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('classifyResult — the 402 rule', () => {
  it('maps 402 to a non-retryable error with a message that says nothing was disabled', () => {
    // openclaw responded to a 402 by disabling its auth profile for ~5 hours.
    // Surface it, change no state, move on.
    const events = eventsFromCliMessage({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      api_error_status: 402,
      session_id: 'sess-1',
    });
    expect(events).toContainEqual({
      type: 'error',
      message: BILLING_ERROR_MESSAGE,
      retryable: false,
    });
    expect(BILLING_ERROR_MESSAGE).toMatch(/Nothing has been disabled/);
  });

  it('still emits the session id alongside a 402 so the session is not orphaned', () => {
    const events = eventsFromCliMessage({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      api_error_status: 402,
      session_id: 'sess-1',
    });
    expect(events).toContainEqual({ type: 'session', sessionId: 'sess-1' });
  });

  it('treats auth failures as non-retryable', () => {
    for (const status of [401, 403]) {
      const c = classifyResult({ subtype: 'error_during_execution', api_error_status: status });
      expect(c.retryable).toBe(false);
      expect(c.message).toMatch(/claude auth/);
    }
  });

  it('treats rate limits and server errors as retryable', () => {
    expect(classifyResult({ api_error_status: 429 }).retryable).toBe(true);
    expect(classifyResult({ api_error_status: 500 }).retryable).toBe(true);
    expect(classifyResult({ api_error_status: 503 }).retryable).toBe(true);
  });

  it('treats caps as non-retryable, since a retry hits the same cap', () => {
    expect(classifyResult({ subtype: 'error_max_turns' }).retryable).toBe(false);
    expect(classifyResult({ subtype: 'error_max_budget_usd' }).retryable).toBe(false);
    expect(classifyResult({ subtype: 'error_max_structured_output_retries' }).retryable).toBe(false);
  });

  it('treats a mid-execution failure as retryable and keeps the detail', () => {
    const c = classifyResult({ subtype: 'error_during_execution', result: 'socket hang up' });
    expect(c.retryable).toBe(true);
    expect(c.message).toContain('socket hang up');
  });

  it('never shows the CLI’s internal diagnostic string to a chat user', () => {
    // Killing the process on SIGTERM still emits a final result carrying
    // "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null".
    const c = classifyResult({
      subtype: 'error_during_execution',
      result: '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null',
    });
    expect(c.message).not.toContain('ede_diagnostic');
    expect(c.message).toBe('The run failed part-way through.');
  });

  it('folds errors[] into the message', () => {
    const c = classifyResult({
      subtype: 'error_during_execution',
      errors: [{ message: 'upstream exploded' }],
    });
    expect(c.message).toContain('upstream exploded');
  });
});

// ---------------------------------------------------------------------------

describe('summarizeToolUse', () => {
  it('summarises the common tools', () => {
    expect(summarizeToolUse('Read', { file_path: '/a/b.ts' })).toBe('/a/b.ts');
    expect(summarizeToolUse('Glob', { pattern: '**/*.ts' })).toBe('**/*.ts');
    expect(summarizeToolUse('Grep', { pattern: 'foo', path: '/a' })).toBe('foo in /a');
  });

  it('returns undefined when there is nothing worth showing', () => {
    expect(summarizeToolUse('TodoWrite', { todos: [] })).toBeUndefined();
    expect(summarizeToolUse('Read', null)).toBeUndefined();
  });

  it('clips a long value', () => {
    const summary = summarizeToolUse('Read', { file_path: '/x/'.repeat(200) });
    expect((summary ?? '').length).toBeLessThanOrEqual(121);
  });
});

// ---------------------------------------------------------------------------

describe('a full stream', () => {
  it('maps an interleaved, garbage-laden, chunk-split stream correctly', () => {
    const ndjson = [
      JSON.stringify(init),
      'warning: something on stderr got interleaved',
      '',
      JSON.stringify({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50 }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/a.txt' } }] },
      }),
      '{"truncated": ',
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'The answer.' }] },
      }),
      JSON.stringify(successResult),
    ].join('\n');

    expect(types(eventsFromNdjson(ndjson))).toEqual([
      'session',
      'tool',
      'text',
      'session',
      'done',
    ]);
  });

  it('produces the same events however the bytes are chunked', () => {
    const ndjson = `${JSON.stringify(init)}\n${JSON.stringify(successResult)}\n`;
    const whole = eventsFromNdjson(ndjson);

    const splitter = new NdjsonSplitter();
    const byteAtATime: AgentEvent[] = [];
    for (const ch of ndjson) {
      for (const line of splitter.push(ch)) {
        const parsed = parseCliLine(line);
        if (parsed) byteAtATime.push(...eventsFromCliMessage(parsed));
      }
    }
    expect(byteAtATime).toEqual(whole);
  });
});
