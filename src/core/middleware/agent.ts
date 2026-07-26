import type { AgentRequest } from '../../agent/AgentRunner.js';
import type { ResolvedContact } from '../../config/resolve.js';
import { Nudge } from '../../safety/nudge.js';
import { TypingKeeper } from '../../safety/typing.js';
import { buildSystemPromptAppend, formatSpeakerTurn } from '../../agent/prompt.js';
import { globalSessionRoster } from '../../config/resolve.js';
import { GLOBAL_SESSION_KEY } from '../session.js';
import { INDEX_DIGEST_KEY } from './projectIndex.js';
import {
  drop,
  handled,
  replyWith,
  requireContact,
  type Middleware,
  type Outcome,
  type PipelineContext,
} from '../types.js';

/**
 * Stage 7 — the agent. Terminal: it never calls `next()`.
 *
 * What happens here beyond "call the runner":
 *
 * - **Session continuity (ADR-004).** The bridge resumes only sessions it
 *   created. The id is persisted the instant the runner reports it, because a
 *   run that fails *after* getting an id would otherwise orphan that session and
 *   silently restart the conversation next time.
 * - **Roots changed ⇒ new session.** A resumed session carries the old working
 *   directory's context; if the contact's roots were edited, that context is
 *   wrong and possibly outside what they may now see.
 * - **Concurrency.** The global `agent.maxConcurrent` permit is held *only*
 *   around the run, so a queued question never blocks `/help` or `/stop`, and
 *   the permit is not held during the anti-ban delivery delays.
 * - **Wall-clock backstop.** The runner owns `agent.timeoutMs`, but core arms
 *   its own abort at the same deadline: a runner that hangs must not pin a
 *   permit and a conversation lane forever.
 * - **It returns a `reply` outcome rather than sending.** Delivery (render,
 *   chunk, pace, audit) belongs to one place — `runPipeline` + `ChannelDeliverer`.
 */
export const AGENT_STAGE = 'agent';

export const NUDGE_TEXT = 'still digging through the code — give me a moment…';
const EMPTY_ANSWER_TEXT = "I came back with nothing usable. Ask me again, maybe with a bit more detail?";

export interface AgentMiddlewareOptions {
  nudgeText?: string;
}

interface RunResult {
  text?: string;
  error?: string;
  retryable?: boolean;
  sessionId?: string;
  costUsd?: number;
  numTurns?: number;
  timedOut: boolean;
  aborted: boolean;
}

export function agentMiddleware(opts: AgentMiddlewareOptions = {}): Middleware {
  const nudgeText = opts.nudgeText ?? NUDGE_TEXT;

  return {
    name: AGENT_STAGE,
    async handle(ctx): Promise<Outcome> {
      const contact = requireContact(ctx, AGENT_STAGE);
      const text = ctx.message.text.trim();

      // Photos, stickers and reactions arrive as empty text. Silence is right:
      // there is no question to answer and a "?" reply would be noise.
      if (text === '') {
        await ctx.store.audit({
          kind: 'ignored',
          channel: ctx.message.channel,
          conversationId: ctx.message.conversationId,
          senderId: contact.id,
          messageId: ctx.message.messageId,
          detail: { reason: 'empty message text' },
        });
        return drop(AGENT_STAGE, 'message has no text');
      }

      // The shared session serves every owner chat, so each turn has to say who
      // is speaking and from where. A session that belongs to one person — every
      // non-owner's, and everybody's in per-chat scope — takes the raw prompt
      // untouched (ADR-030 as revised by ADR-036).
      //
      // The condition is the session *key*, not `session.scope`: the key is
      // what decides whether a transcript is shared, and deriving the same fact
      // twice from two different inputs is how they drift.
      const prompt =
        isSharedSession(ctx)
          ? formatSpeakerTurn(
              {
                name: contact.name,
                role: contact.role,
                channel: channelDisplayName(ctx.message.channel),
              },
              text,
            )
          : text;

      const request = await buildRequest(ctx, contact, prompt);
      const startedAt = ctx.now();

      const result = await ctx.services.semaphore.run(() => runAgent(ctx, contact, request, nudgeText));

      const elapsedMs = ctx.now() - startedAt;

      if (result.error !== undefined) {
        await ctx.store.audit({
          kind: 'agent_error',
          channel: ctx.message.channel,
          conversationId: ctx.message.conversationId,
          senderId: contact.id,
          messageId: ctx.message.messageId,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          detail: { error: result.error, retryable: result.retryable ?? false, elapsedMs },
        });

        // An abort is a user action (/stop) or a shutdown — both already
        // accounted for. Do not apologise for doing what you were told.
        if (result.aborted && !result.timedOut) return handled(AGENT_STAGE, 'aborted');

        const text = result.timedOut
          ? `That one took longer than my ${Math.round(ctx.config.agent.timeoutMs / 1000)}s limit, so I stopped. Try narrowing it down?`
          : `I couldn't finish that: ${truncate(result.error, 300)}`;
        return replyWith(AGENT_STAGE, text, { reason: 'agent error' });
      }

      await ctx.store.audit({
        kind: 'agent_done',
        channel: ctx.message.channel,
        conversationId: ctx.message.conversationId,
        senderId: contact.id,
        messageId: ctx.message.messageId,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        detail: {
          elapsedMs,
          chars: result.text?.length ?? 0,
          ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
          ...(result.numTurns !== undefined ? { numTurns: result.numTurns } : {}),
          resumed: request.sessionId !== undefined,
        },
      });

      const answer = (result.text ?? '').trim();
      return replyWith(AGENT_STAGE, answer === '' ? EMPTY_ANSWER_TEXT : answer, {
        reason: 'agent answer',
        quote: ctx.message.isGroup,
      });
    },
  };
}

async function buildRequest(
  ctx: PipelineContext,
  contact: ResolvedContact,
  prompt: string,
): Promise<AgentRequest> {
  const stored = await ctx.store.getSession(ctx.sessionKey);
  let resumeId = stored?.sessionId;

  if (stored && stored.cwd !== undefined && stored.cwd !== contact.cwd) {
    await ctx.store.clearSession(ctx.sessionKey);
    await ctx.store.audit({
      kind: 'session_reset',
      channel: ctx.message.channel,
      conversationId: ctx.message.conversationId,
      senderId: contact.id,
      sessionId: stored.sessionId,
      detail: { reason: 'contact roots changed', was: stored.cwd, now: contact.cwd },
    });
    resumeId = undefined;
  }

  return {
    prompt,
    cwd: contact.cwd,
    roots: contact.roots,
    policy: contact.policy,
    systemPromptAppend: buildAppendFor(ctx, contact),
    ...(resumeId !== undefined ? { sessionId: resumeId } : {}),
    ...(contact.maxTurns !== undefined ? { maxTurns: contact.maxTurns } : {}),
    ...(contact.maxBudgetUsd !== undefined ? { maxBudgetUsd: contact.maxBudgetUsd } : {}),
  };
}

/**
 * Is this turn going to a transcript other people also reach?
 *
 * True only for the one shared owner session. Everything that follows from
 * "shared" — the speaker label, the multi-party prompt — asks this and nothing
 * else, so there is one definition of shared rather than one per feature.
 */
function isSharedSession(ctx: PipelineContext): boolean {
  return ctx.sessionKey === GLOBAL_SESSION_KEY;
}

/** 'whatsapp' -> 'WhatsApp'. Cosmetic: it appears verbatim in the prompt. */
const CHANNEL_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  whatsapp: 'WhatsApp',
  console: 'a terminal console',
};

function channelDisplayName(name: string): string {
  return CHANNEL_DISPLAY_NAMES[name] ?? name;
}

/**
 * Assemble the `--append-system-prompt` text.
 *
 * Uses `src/agent/prompt.ts` — the single builder (ADR-025). It varies its
 * guidance by contact role, sizes the answer to the channel's own message
 * limit, and files the project digest under a heading that marks it as stale-able
 * data rather than instructions. A second, simpler builder used to live in
 * `src/core/prompt.ts`; it was deleted rather than left as a decoy.
 *
 * On the shared owner session it swaps the single-speaker section for the
 * multi-party one. That keeps the text *speaker-independent*, which is not
 * cosmetic: the persistent runner fingerprints `systemPromptAppend`, so a prompt
 * that named the current speaker would evict and respawn the shared `claude`
 * child every time a different person sent a message.
 *
 * The multi-party roster is the **owners**, not everybody: a non-owner cannot
 * reach this session at all since ADR-036, and describing a cast that includes
 * them would be describing a conversation that cannot happen.
 */
function buildAppendFor(ctx: PipelineContext, contact: ResolvedContact): string {
  const digest = ctx.state.get(INDEX_DIGEST_KEY);
  return buildSystemPromptAppend({
    ...(isSharedSession(ctx)
      ? { multiParty: { roster: globalSessionRoster(ctx.config) } }
      : { contact: { name: contact.name, role: contact.role } }),
    channel: channelDisplayName(ctx.message.channel),
    messageLimit: ctx.channel.capabilities.maxMessageLength,
    roots: contact.roots,
    readOnly: contact.policy === 'readonly',
    ...(typeof digest === 'string' && digest !== '' ? { projectIndex: digest } : {}),
    ...(ctx.systemPromptParts.length > 0 ? { extraNotes: ctx.systemPromptParts } : {}),
  });
}

async function runAgent(
  ctx: PipelineContext,
  contact: ResolvedContact,
  request: AgentRequest,
  nudgeText: string,
): Promise<RunResult> {
  const { runs, scheduler } = ctx.services;

  const run = runs.begin(
    ctx.sessionKey,
    {
      channel: ctx.message.channel,
      conversationId: ctx.message.conversationId,
      contactId: contact.id,
      ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    },
    ctx.signal,
  );

  const typing = new TypingKeeper({
    channel: ctx.channel,
    conversationId: ctx.message.conversationId,
    refreshMs: ctx.services.typingRefreshMs,
    scheduler,
    logger: ctx.logger,
  });

  const nudge = new Nudge({
    afterMs: ctx.services.nudgeAfterMs,
    scheduler,
    onFire: () => {
      // Unpaced on purpose: a "still working" ping that itself waits 4 seconds
      // is a contradiction. Failures here are swallowed — it is a courtesy.
      void ctx.deliver.reply(nudgeText, { paced: false, auditKind: 'progress' }).catch(() => undefined);
    },
  });

  let timedOut = false;
  const timeout = scheduler.setTimer(ctx.config.agent.timeoutMs, () => {
    timedOut = true;
    runs.abort(ctx.sessionKey, 'wall-clock timeout');
  });

  const result: RunResult = { timedOut: false, aborted: false };
  const streamed: string[] = [];
  let persistedSessionId: string | undefined;

  const persistSession = async (sessionId: string): Promise<void> => {
    if (sessionId === '' || sessionId === persistedSessionId) return;
    persistedSessionId = sessionId;
    run.setSessionId(sessionId);
    // Exactly one `saveSession` per run: it increments `turns`.
    await ctx.store.saveSession(ctx.sessionKey, sessionId, { cwd: contact.cwd });
  };

  await ctx.store.audit({
    kind: 'agent_start',
    channel: ctx.message.channel,
    conversationId: ctx.message.conversationId,
    senderId: contact.id,
    messageId: ctx.message.messageId,
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    detail: { cwd: request.cwd, policy: request.policy, promptChars: request.prompt.length },
  });

  typing.start();
  nudge.start();

  try {
    for await (const event of ctx.services.runner.run(request, run.signal)) {
      switch (event.type) {
        case 'session':
          await persistSession(event.sessionId);
          break;
        case 'text':
          streamed.push(event.text);
          break;
        case 'tool':
          ctx.logger.debug({ tool: event.name, summary: event.summary }, 'agent tool');
          break;
        case 'progress':
          ctx.logger.debug({ note: event.note }, 'agent progress');
          break;
        case 'done':
          await persistSession(event.sessionId);
          result.text = event.text !== '' ? event.text : streamed.join('');
          if (event.costUsd !== undefined) result.costUsd = event.costUsd;
          if (event.numTurns !== undefined) result.numTurns = event.numTurns;
          break;
        case 'error':
          result.error = event.message;
          result.retryable = event.retryable;
          break;
      }
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
  } finally {
    scheduler.clearTimer(timeout);
    nudge.cancel();
    await typing.stop();
    result.aborted = run.aborted;
    run.end();
  }

  result.timedOut = timedOut;
  if (persistedSessionId !== undefined) result.sessionId = persistedSessionId;

  if (result.error === undefined && result.text === undefined) {
    result.error = result.aborted
      ? 'the run was cancelled'
      : 'the agent finished without producing an answer';
  }

  return result;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}
