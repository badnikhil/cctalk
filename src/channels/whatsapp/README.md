# `src/channels/whatsapp/`

The WhatsApp channel: Baileys, linked to the user's **real personal number** as a
companion device (QR pairing, exactly like WhatsApp Web). See ADR-006 in
`agent-docs/02-decisions.md` for why this is not the official Cloud API and what
the accepted risk is.

## The invariant that matters

**This channel cannot initiate a conversation.**

`send()` resolves its target JID only by looking the `conversationId` up in a
table that is written *exclusively* by inbound messages (plus, across restarts,
by an existing session record in the `Store`). No code path turns a phone number
into a JID. Asking it to message anywhere else throws
`WhatsAppInitiationRefused`, logs at error level, and writes a `send_refused`
audit line.

Also never automated, with no API surface to do it: group adds, status/story
posts, profile changes, broadcast lists, newsletters.

Do not "fix" this by adding a helper that builds a JID from a number.

## The second invariant: the self-chat must not loop

The primary UX is the user's own **"Message yourself"** chat, so a `fromMe`
message *there* is a real request (`config.selfChat`, default `true`). `fromMe`
anywhere else stays dropped — texting a friend from the phone must never trigger
the bot, and must never make that friend's chat repliable.

**The hazard:** our reply into the self-chat comes back as `fromMe` with the
*same* `remoteJid`. Chat, direction and sender are identical to the question;
only the id differs. Answer it once and the bridge answers itself forever, on
the user's real personal number. Four independent defences, so no single mistake
is enough (ADR-029):

1. **Our own sent ids.** Every outbound `key.id` is minted *before* the send
   (`sendMessage(..., { messageId })`) and recorded synchronously, then any
   inbound carrying it is dropped. Pre-generation is the point: `sendMessage()`
   does not resolve until WhatsApp acks, and the echo can arrive first — reading
   `result.key.id` afterwards would leave exactly that window open.
2. **A circuit breaker**, on both the send and the inbound side:
   `selfChatMaxRepliesPerWindow` per `selfChatWindowMs`, then refuse, log at
   `error`, audit, and recover when the window drains.
3. **Timestamps** — self-chat messages older than process start are ignored.
4. **`type !== 'notify'`** already drops Baileys' local `'append'` re-emit.

Do not weaken any of these on the grounds that another one covers it.
Do not add content matching — it is not robust, and it fails open.

## Files

| file | what it holds |
| --- | --- |
| `index.ts` | `WhatsAppChannel` (the `Channel`), `WhatsAppConfigSchema`, the `ChannelRegistration` |
| `auth.ts` | auth state, `0700`/`0600` hardening, `creds.json` presence checks |
| `extract.ts` | message shape -> text (pure); wrapper unwrapping; timestamp normalization |
| `jid.ts` | JID classification and `whatsapp:<digits>` normalization (pure, `@lid`-aware) |
| `lock.ts` | pidfile single-instance guard |
| `reconnect.ts` | close-code classification and backoff (pure) |

Everything except `index.ts` and `auth.ts` is a pure function module, which is
why the tests need no network and no paired account.

## Things that will bite you

- **`printQRInTerminal` is gone in Baileys 7.x** (still in the type, marked
  removed). Render the `qr` field from `connection.update` yourself.
- **Never string-match `@s.whatsapp.net`.** Under phone-number hiding a 1:1 chat
  or a group participant can be a `@lid`. Baileys supplies the counterpart id as
  `key.remoteJidAlt` (1:1) / `key.participantAlt` (group); `jid.ts` prefers the
  phone-number half of that pair so one human always yields one `senderId`.
- **Only act on `messages.upsert` with `type === 'notify'`.** `'append'` is
  history/offline replay — *and* how Baileys re-emits our own sends locally
  (`emitOwnEvents`), which is load-bearing for the self-chat.
- **`sock.user.id` carries a device suffix** (`919XXXXXXXXX:12@s.whatsapp.net`)
  that no `remoteJid` ever has. Normalize before comparing, or self-chat
  detection silently never matches. `sock.user` is also briefly `undefined`, and
  a reconnect **replaces the socket object** — re-derive, never cache globally.
- **Baileys redelivers under the same `key.id`.** Dedupe is via
  `Store.seen()` with a **channel-scoped key** (`whatsapp:recv:<jid>:<id>`) so it
  cannot collide with core's own `store.seen(messageId)`.
- `authDir` **is** a logged-in session. `0700` dir, `0600` files, gitignored.

## Running

```bash
npm run login                                # QR pairing
npm run login -- --pairing-code 919XXXXXXXXX # 8-character code instead
npm test -- src/channels/whatsapp             # no network, no account needed
```
