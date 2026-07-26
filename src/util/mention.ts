/**
 * The `@claude` mention trigger — pure text helpers, shared by core and by the
 * channels.
 *
 * ## Why this is not in a channel and not in core
 *
 * Two layers need the *same* answer to "does this text address the bridge?",
 * for two different reasons:
 *
 *  - a **channel** needs it to decide whether one of the owner's own outgoing
 *    messages (WhatsApp `fromMe`, in a chat with somebody else) is a request at
 *    all, or just the owner texting a friend. That decision has to happen
 *    before an `InboundMessage` exists, because emitting one would also record
 *    the chat as "has messaged us" and make it repliable (ADR-010/ADR-029);
 *  - **core** owns the actual policy — who may use the trigger, when it is
 *    required, and stripping it before the model sees it.
 *
 * Two implementations of "contains the trigger" would be a security bug the
 * first time they disagreed, so there is one, here, and it is pure.
 *
 * See ADR-031.
 */

/** Regex-escape a literal so a trigger like `@c++` cannot become a pattern. */
function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Word characters that must not sit directly against the trigger.
 *
 * Without this, `@claude` matches inside `@claudette` and inside
 * `someone@claudelab.example` — a mention the person did not make, which in a
 * group would silently hand their message to the agent.
 */
const WORD = '[\\p{L}\\p{N}_]';

/**
 * Build the matcher for one trigger.
 *
 * Case-insensitive (`@Claude`, `@CLAUDE` and `@claude` are the same token) and
 * global, because the trigger is accepted **anywhere** in the message, not only
 * as a prefix. The trailing `[ \t]*` is what makes stripping produce
 * `what does the router do?` rather than `  what does the router do?` — it eats
 * the space the token was standing in front of, and nothing else. Horizontal
 * whitespace only: a newline after the trigger is part of the message's shape
 * (a pasted snippet on the next line) and is kept.
 */
function matcher(trigger: string): RegExp {
  return new RegExp(`(?<!${WORD})${escapeRegExp(trigger)}(?!${WORD})[ \\t]*`, 'giu');
}

/** Does `text` address the bridge with `trigger`? Case-insensitive. */
export function hasMention(text: string, trigger: string): boolean {
  if (trigger === '') return false;
  return matcher(trigger).test(text);
}

/**
 * Remove every occurrence of the trigger, leaving the rest of the message
 * byte-identical.
 *
 * Only the trigger token itself goes — the rest of the line, its indentation,
 * its punctuation and any newlines are untouched, so a pasted stack trace or a
 * fenced code block survives being addressed to the bridge. Leading/trailing
 * whitespace of the whole message is trimmed, which is what makes
 * `@claude what does the router do?` arrive as `what does the router do?`.
 *
 * Returns `''` when the message was nothing but the trigger; callers treat that
 * as "no question was asked" exactly like an empty message.
 */
export function stripMention(text: string, trigger: string): string {
  if (trigger === '') return text;
  return text.replace(matcher(trigger), '').trim();
}
