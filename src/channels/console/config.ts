import * as z from 'zod';

import { ChannelConfigSchema } from '../../config/schema.js';

/**
 * Console channel config.
 *
 * Validated by the registry at startup like any other channel's block
 * (ADR-008) — the harness is not exempt from the rules it exists to prove.
 *
 * `senderId` is the interesting one: it is the identity the harness *speaks as*,
 * so it can be a `whatsapp:` id to exercise a real contact's allowlist entry and
 * roots without WhatsApp being involved, or a nonsense id to watch default-deny
 * produce exactly nothing.
 */
export const ConsoleChannelConfigSchema = ChannelConfigSchema.extend({
  /** Identity to send as. Must match a `contacts[].id` to get an answer. */
  senderId: z.string().trim().min(1).default('console:local'),
  senderDisplay: z.string().trim().min(1).optional(),
  conversationId: z.string().trim().min(1).default('console'),
  /** Which dialect to render in. 'none' reads best in a terminal. */
  markdown: z.enum(['whatsapp', 'markdownv2', 'html', 'none']).default('none'),
  maxMessageLength: z.number().int().min(64).max(100_000).default(3500),
  /** Simulate a group chat (changes trust posture and quoting). */
  isGroup: z.boolean().default(false),
  showTyping: z.boolean().default(true),
  color: z.boolean().default(true),
});

export type ConsoleChannelConfig = z.infer<typeof ConsoleChannelConfigSchema>;
