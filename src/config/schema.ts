import path from 'node:path';
import * as z from 'zod';

import { expandHome } from '../util/paths.js';

/**
 * The configuration contract.
 *
 * Two rules drive the shape of this file:
 *
 *  1. **Fail loudly at startup, never at message time.** The predecessor tool
 *     accepted an invalid model id when writing config and only exploded on the
 *     first real message. Everything checkable is checked here.
 *  2. **Core must not know the list of channels or runners.** `channels` is an
 *     open record and `agent.runner` is a plain string; both are cross-checked
 *     against the *registries* at load time (see `load.ts`), so adding a channel
 *     never edits this file.
 */

/** A path string: `~` expanded, whitespace trimmed. */
const PathString = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .transform(expandHome);

/** A path string that must end up absolute. */
const AbsolutePathString = PathString.refine((p) => path.isAbsolute(p), {
  message: 'must be an absolute path (it may start with "~")',
});

export const RateLimitSchema = z.object({
  perMinute: z.number().int().min(1).max(1000),
  perDay: z.number().int().min(1).max(100_000),
});
export type RateLimitConfig = z.infer<typeof RateLimitSchema>;

export const QuietHoursSchema = z
  .object({
    enabled: z.boolean().default(false),
    /** Local-time hour [0,23] when the quiet window opens. */
    startHour: z.number().int().min(0).max(23).default(1),
    /** Local-time hour [0,23] when it closes. Wrapping past midnight is fine. */
    endHour: z.number().int().min(0).max(23).default(7),
  })
  .superRefine((value, ctx) => {
    if (value.enabled && value.startHour === value.endHour) {
      ctx.addIssue({
        code: 'custom',
        message: 'startHour and endHour are equal, which would silence the bot 24/7',
        path: ['endHour'],
      });
    }
  });
export type QuietHoursConfig = z.infer<typeof QuietHoursSchema>;

/**
 * Per-channel config block. Deliberately *loose*: core validates only `enabled`
 * and `authDir`; every other key is handed to the channel's own zod schema
 * (see `ChannelRegistration.configSchema`), which is what keeps channel-specific
 * settings out of core.
 */
export const ChannelConfigSchema = z.looseObject({
  enabled: z.boolean().default(false),
  /** Where the channel keeps its credential/session material. */
  authDir: PathString.optional(),
});
export type ChannelConfig = z.infer<typeof ChannelConfigSchema>;

export const AgentConfigSchema = z.object({
  /** Registry key of the AgentRunner implementation, e.g. 'claude-cli'. */
  runner: z.string().trim().min(1).default('claude-cli'),
  /** Path to the agent binary. Bare names are resolved via PATH by the runner. */
  binary: PathString.default('claude'),
  model: z.string().trim().min(1).default('sonnet'),
  /** Hard wall-clock cap for a single run. */
  timeoutMs: z.number().int().min(1000).max(3_600_000).default(180_000),
  /** Global cap on simultaneous agent runs across all conversations. */
  maxConcurrent: z.number().int().min(1).max(16).default(2),
});
export type AgentConfig = z.infer<typeof AgentConfigSchema>;

/**
 * Permission policy per contact role (ADR-035).
 *
 * Optional, and **absent means every role gets `defaults.policy`** — which is
 * `readonly`. A config that has not opted in must never gain shell access by
 * upgrading the code, so the safe default is expressed by the schema rather
 * than by a table in `resolve.ts` that someone could edit without noticing.
 *
 * A per-contact `policy` still wins over whatever this says.
 */
export const PolicyByRoleSchema = z.object({
  owner: z.string().trim().min(1).optional(),
  trusted: z.string().trim().min(1).optional(),
  limited: z.string().trim().min(1).optional(),
});
export type PolicyByRoleConfig = z.infer<typeof PolicyByRoleSchema>;

export const DefaultsSchema = z.object({
  /**
   * Name of the permission policy preset the runner enforces, for any contact
   * whose role is not named in `policyByRole` and who has no `policy` of their
   * own. The floor: this is what a config that says nothing gets.
   */
  policy: z.string().trim().min(1).default('readonly'),
  /**
   * Policy per role, e.g. `{ "owner": "full" }`. Omit it and every role falls
   * back to `policy` above. See `resolvePolicyName()` for the resolution order.
   */
  policyByRole: PolicyByRoleSchema.optional(),
  /** Globs the agent must never read, on top of whatever the policy denies. */
  denyGlobs: z
    .array(z.string().trim().min(1))
    .default(['**/.env*', '**/*.key', '**/*.pem', '**/id_rsa*', '**/.git/config']),
  rateLimit: RateLimitSchema.default({ perMinute: 4, perDay: 100 }),
  quietHours: QuietHoursSchema.default({ enabled: false, startHour: 1, endHour: 7 }),
  /** Optional ceiling on agent turns per request. */
  maxTurns: z.number().int().min(1).max(200).optional(),
  /** Optional ceiling on USD spend per request. */
  maxBudgetUsd: z.number().positive().max(100).optional(),
});
export type DefaultsConfig = z.infer<typeof DefaultsSchema>;

/**
 * Anti-ban / anti-annoyance knobs. Replies are delayed by a random amount in
 * [minReplyDelayMs, maxReplyDelayMs] so the account does not look like a bot
 * answering in 200 ms; multi-chunk replies pause between chunks.
 */
export const SafetySchema = z
  .object({
    minReplyDelayMs: z.number().int().min(0).max(600_000).default(2000),
    maxReplyDelayMs: z.number().int().min(0).max(600_000).default(6000),
    minChunkDelayMs: z.number().int().min(0).max(600_000).default(1500),
    maxChunkDelayMs: z.number().int().min(0).max(600_000).default(4000),
    /** Ceiling on replies sent per day across every contact and channel. */
    globalDailyCap: z.number().int().min(1).max(100_000).default(300),
  })
  .superRefine((value, ctx) => {
    if (value.minReplyDelayMs > value.maxReplyDelayMs) {
      ctx.addIssue({
        code: 'custom',
        message: `minReplyDelayMs (${value.minReplyDelayMs}) must be <= maxReplyDelayMs (${value.maxReplyDelayMs})`,
        path: ['maxReplyDelayMs'],
      });
    }
    if (value.minChunkDelayMs > value.maxChunkDelayMs) {
      ctx.addIssue({
        code: 'custom',
        message: `minChunkDelayMs (${value.minChunkDelayMs}) must be <= maxChunkDelayMs (${value.maxChunkDelayMs})`,
        path: ['maxChunkDelayMs'],
      });
    }
  });
export type SafetyConfig = z.infer<typeof SafetySchema>;

/**
 * How many Claude sessions the daemon keeps.
 *
 * - `per-chat` — one session per `<channel>:<conversationId>` (the original
 *   behaviour, and the default: it isolates contacts from each other).
 * - `global`   — ONE session for the whole application. Every contact and every
 *   chat share one transcript, so the owner can ask "what has been asked
 *   lately?" and get an answer. See ADR-030 for the consequences, the most
 *   important being that per-contact `roots` stop isolating anyone.
 */
export const SESSION_SCOPES = ['per-chat', 'global'] as const;
export type SessionScope = (typeof SESSION_SCOPES)[number];

export const SessionSchema = z.object({
  scope: z.enum(SESSION_SCOPES).default('per-chat'),
  /**
   * Working directory for the one global session. Only meaningful when
   * `scope` is `global`; defaults to the first root of the first enabled
   * `owner` contact.
   */
  cwd: AbsolutePathString.optional(),
  /**
   * Create the shared session while the daemon boots rather than lazily on the
   * first message. Only meaningful when `scope` is `global`.
   */
  startAtBoot: z.boolean().default(true),
});
export type SessionConfig = z.infer<typeof SessionSchema>;

/**
 * The `@claude` mention trigger (ADR-031).
 *
 * The owner wanted one addressing token that works from *any* chat — a DM with
 * a friend, a group, anywhere — so that `@claude what does the router do?`
 * reaches the bridge and the answer lands in that same chat. The token plus
 * "owner only" IS the gate; there is deliberately no group allowlist.
 *
 * `enabled: false` is the escape hatch and restores the pre-ADR-031 behaviour
 * exactly: `fromMe` messages outside the self-chat are dropped by the channel,
 * and core applies no trigger gating anywhere.
 */
export const MentionSchema = z.object({
  enabled: z.boolean().default(true),
  /**
   * The token, matched case-insensitively and stripped before the model sees
   * the message. No whitespace: it has to be one token so that "strip only the
   * trigger" is a well-defined operation.
   */
  trigger: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine((value) => !/\s/.test(value), { message: 'must not contain whitespace' })
    .default('@claude'),
});
export type MentionConfig = z.infer<typeof MentionSchema>;

/** What a channel is told about the trigger. Fail-closed when absent. */
export const MENTION_DISABLED: MentionConfig = { enabled: false, trigger: '@claude' };

export const CONTACT_ROLES = ['owner', 'trusted', 'limited'] as const;
export type ContactRole = (typeof CONTACT_ROLES)[number];

/** `<channel>:<channel-native id>` — must match `InboundMessage.senderId`. */
export const CONTACT_ID_PATTERN = /^[a-z][a-z0-9_-]*:.+$/;

export const ContactSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(
      CONTACT_ID_PATTERN,
      'must be "<channel>:<id>" with a lowercase channel prefix, e.g. "whatsapp:919XXXXXXXXX"',
    ),
  name: z.string().trim().min(1),
  role: z.enum(CONTACT_ROLES).default('trusted'),
  /** Project directories this contact may ask about. The first is the agent cwd. */
  roots: z.array(AbsolutePathString).min(1, 'give the contact at least one root directory'),
  /** Set false to keep the entry but stop answering it. */
  enabled: z.boolean().default(true),
  // --- optional per-contact overrides of `defaults` ---
  /**
   * Permission policy preset for this contact specifically. **Authoritative**:
   * it beats `defaults.policyByRole` and `defaults.policy` both (ADR-035).
   */
  policy: z.string().trim().min(1).optional(),
  denyGlobs: z.array(z.string().trim().min(1)).optional(),
  rateLimit: RateLimitSchema.optional(),
  notes: z.string().optional(),
});
export type ContactConfig = z.infer<typeof ContactSchema>;

export const ConfigSchema = z
  .object({
    channels: z.record(z.string().trim().min(1), ChannelConfigSchema).default({}),
    agent: AgentConfigSchema.prefault({}),
    defaults: DefaultsSchema.prefault({}),
    safety: SafetySchema.prefault({}),
    session: SessionSchema.prefault({}),
    mention: MentionSchema.prefault({}),
    /** Allowlist. Default-deny: a sender absent from this list is silently ignored. */
    contacts: z.array(ContactSchema).default([]),
  })
  .superRefine((value, ctx) => {
    // `session.scope: "global"` needs a working directory for the one shared
    // session. Resolve it now so the failure is a config error at startup and
    // never a mystery at message time (ADR-008).
    if (value.session.scope === 'global' && value.session.cwd === undefined) {
      const owner = value.contacts.find((c) => c.enabled && c.role === 'owner' && c.roots.length > 0);
      if (owner === undefined) {
        ctx.addIssue({
          code: 'custom',
          message:
            'session.scope is "global" but there is no enabled contact with role "owner" to take the working directory from. ' +
            'Set "session": { "cwd": "/absolute/path" } explicitly, or give one contact `"role": "owner"`.',
          path: ['session', 'cwd'],
        });
      }
    }

    const seen = new Set<string>();
    value.contacts.forEach((contact, index) => {
      if (seen.has(contact.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `duplicate contact id "${contact.id}"`,
          path: ['contacts', index, 'id'],
        });
      }
      seen.add(contact.id);

      const channel = contact.id.slice(0, contact.id.indexOf(':'));
      if (!Object.prototype.hasOwnProperty.call(value.channels, channel)) {
        ctx.addIssue({
          code: 'custom',
          message:
            `contact "${contact.id}" targets channel "${channel}", which has no block under "channels". ` +
            `Add \`"${channel}": { "enabled": true }\` or fix the prefix.`,
          path: ['contacts', index, 'id'],
        });
      }
    });
  });

export type Config = z.infer<typeof ConfigSchema>;

/** The raw (pre-defaults) input shape, useful for writing config programmatically. */
export type ConfigInput = z.input<typeof ConfigSchema>;
